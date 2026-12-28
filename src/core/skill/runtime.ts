import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { SkillLayer } from '../../contracts/model.js';
import type {
  RelevanceDecision,
  SkillManifest,
  SkillQuery,
  SkillSelectionAudit,
} from '../../contracts/skill.js';
import { skillManifestSchema, skillSelectionAuditSchema } from '../../contracts/skill.js';
import { sha256Hex } from '../compiler/canonical.js';
import { estimateTextTokens } from '../loop/context.js';
import type { Clock } from '../loop/ports.js';
import { AssetStore } from '../store/asset-store.js';
import { appendLineDurable } from '../trace/fs-utils.js';
import { type SkillSelectionInput, selectSkill } from './relevance.js';

/**
 * 运行期 Skill 加载（LY-09；PRD §9.3；TRD §5.9、§5.10A）。
 *
 * 组合根在每次运行开始前调用一次 `selectSkillForRun`：
 *
 * 1. 从本地资产库枚举「当前版本已发布」的 Skill（`<root>/assets/<id>/CURRENT` +
 *    `index/versions.json` 的状态），只读它们的 `manifest.json`；
 * 2. 用 `DeterministicRelevanceSelector` 按游戏档案、任务类型、目标文本排序，
 *    取总分最高且 ≥ 0.30 的一份；
 * 3. 只读取**被选中**那一份的 `SKILL.md`，按二级标题切成 section，交给决策包；
 *    未选中的正文不读取，也不进入 `DecisionPackage.skill`；
 * 4. 把查询、全部候选、分项得分、平局路径、最终选择与选中 section 追加写入
 *    `<dataRoot>/skill-selection.jsonl`（一行一次选择，永不改写）。
 *
 * 首版 strength 只记录、不决策：没有持久化的强度证据时按 0 写入快照。
 * 长度上限与裁剪不属于这里——`assembleDecisionPackage` 仍按 skill 层 20% 预算
 * 裁剪这一层，选择器不预裁，审计才看得到完整正文的分量。
 */

export const SKILL_AUDIT_FILE = 'skill-selection.jsonl';
/** Human-readable, deterministic reason for an audit record. */
function selectionHitReason(decision: RelevanceDecision): string {
  const threshold = decision.threshold.toFixed(2);
  if (decision.selectedSkillId !== null) {
    const selected = decision.candidates.find(
      (candidate) => candidate.skillId === decision.selectedSkillId,
    );
    const detail =
      selected === undefined
        ? decision.selectedSkillId
        : `${selected.skillId}@${selected.version} total=${selected.total.toFixed(4)}`;
    return `${decision.userOverride ? 'explicit_override' : 'selected'}:${detail} threshold=${threshold}`;
  }
  if (decision.candidates.length === 0) return 'no_published_candidates';
  const passed = decision.candidates.filter((candidate) => candidate.hardFilter === 'passed');
  if (passed.length === 0) {
    const filtered = [...decision.candidates]
      .sort((left, right) => (left.skillId < right.skillId ? -1 : 1))
      .map((candidate) => `${candidate.skillId}=${candidate.hardFilter}`)
      .join(',');
    return `all_candidates_filtered:${filtered}`;
  }
  const top = [...passed].sort((left, right) =>
    right.total !== left.total ? right.total - left.total : left.skillId < right.skillId ? -1 : 1,
  )[0];
  return `below_threshold:top=${top?.skillId ?? 'none'}@${top?.version ?? 'unknown'} total=${(top?.total ?? 0).toFixed(4)} threshold=${threshold}`;
}

export const SKILL_MANIFEST_PATH = 'manifest.json';
export const SKILL_BODY_PATH = 'SKILL.md';

/** 已切分的 section：决策包只拿 `content`，审计还要 id 与哈希。 */
export type LoadedSkillSection = {
  readonly sectionId: string;
  readonly skillId: string;
  readonly version: string;
  readonly title: string;
  readonly content: string;
  readonly contentHash: string;
  readonly estimatedTokens: number;
};

export type SkillRunSelection = {
  readonly decision: RelevanceDecision;
  readonly layer: SkillLayer;
  readonly sections: readonly LoadedSkillSection[];
  readonly audit: SkillSelectionAudit;
  readonly auditPath: string;
};

const FENCE = /^\s*(```|~~~)/;
const H2 = /^##\s+/;

function trimBlankEdges(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && (lines[start] ?? '').trim() === '') start += 1;
  while (end > start && (lines[end - 1] ?? '').trim() === '') end -= 1;
  return lines.slice(start, end);
}

/**
 * 确定性切分 Skill 正文：二级标题（行首 `## `）为 section 边界，代码围栏里的
 * `## ` 不是标题。第一个标题之前的正文作为以清单名称为标题的首个 section。
 *
 * `sectionId` 用 `<skillId>@<version>#<序号>`：版本内容不可变，序号来自本函数
 * 的固定扫描顺序，同一版本同一正文永远得到同一串 id（审计可复算）。
 */
export function splitSkillBody(input: {
  readonly skillId: string;
  readonly version: string;
  readonly name: string;
  readonly body: string;
}): LoadedSkillSection[] {
  const lines = input.body.replace(/\r\n?/g, '\n').split('\n');
  const blocks: { title: string; lines: string[] }[] = [];
  let current = { title: input.name, lines: [] as string[] };
  let inFence = false;

  for (const line of lines) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      current.lines.push(line);
      continue;
    }
    if (!inFence && H2.test(line)) {
      if (current.lines.some((item) => item.trim() !== '')) blocks.push(current);
      current = { title: line.replace(H2, '').trim(), lines: [] };
      continue;
    }
    current.lines.push(line);
  }
  if (current.lines.some((item) => item.trim() !== '')) blocks.push(current);
  const chosen = blocks.length > 0 ? blocks : [{ title: input.name, lines }];

  return chosen.map((block, index) => {
    const content = trimBlankEdges(block.lines).join('\n');
    return {
      sectionId: `${input.skillId}@${input.version}#${String(index + 1)}`,
      skillId: input.skillId,
      version: input.version,
      title: block.title,
      content,
      contentHash: sha256Hex(content),
      estimatedTokens: estimateTextTokens(block.title) + estimateTextTokens(content) + 4,
    };
  });
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * 资产库里参与排序的候选：只取「当前版本且状态 published」的 Skill。
 *
 * 非当前版本、candidate、stale、archived 都不参与——它们不是可加载的正文。
 * 这也是 `hardFilter` 里 `unpublished`/`archived` 分支在生产路径上的保证：
 * 候选集合里出现这些状态只可能来自注入测试。
 */
export async function publishedSkillInputs(
  store: AssetStore,
  options: { readonly now?: number } = {},
): Promise<SkillSelectionInput[]> {
  const summaries = await store.list({ kind: 'skill' });
  const inputs: SkillSelectionInput[] = [];

  for (const summary of summaries) {
    if (summary.currentVersion === undefined || summary.currentStatus !== 'published') continue;
    const version = summary.currentVersion;
    const manifestBytes = await store.readVersionFile(summary.id, version, SKILL_MANIFEST_PATH);
    let manifest: SkillManifest;
    try {
      manifest = skillManifestSchema.parse(JSON.parse(decode(manifestBytes)) as unknown);
    } catch (error) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `skill manifest is unreadable: ${summary.id}@${version}/${SKILL_MANIFEST_PATH}`,
        { cause: error },
      );
    }
    if (manifest.id !== summary.id || manifest.version !== version) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `skill manifest identity ${manifest.id}@${manifest.version} does not match the stored ` +
          `version ${summary.id}@${version}`,
      );
    }
    inputs.push({
      manifest,
      status: 'published',
      ...(manifest.disabled === undefined ? {} : { disabled: manifest.disabled }),
      ...(manifest.expiresAt === undefined ? {} : { expiresAt: manifest.expiresAt }),
      ...(manifest.accountAliases === undefined ? {} : { accountAliases: manifest.accountAliases }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  }

  return inputs;
}

/**
 * 为一次运行选择 Skill 并写审计。无候选达到阈值时返回空层（不加载任何正文），
 * 审计仍会落一行，记录每个候选为什么没被选中。
 */
export async function selectSkillForRun(args: {
  readonly dataRoot: string;
  readonly query: SkillQuery;
  readonly runId: string;
  readonly mode: string;
  readonly clock: Clock;
  /** 测试注入；缺省按 `dataRoot` 打开真实资产库。 */
  readonly store?: AssetStore;
}): Promise<SkillRunSelection> {
  const store = args.store ?? new AssetStore(args.dataRoot, { clock: args.clock });
  const now = args.clock.now();
  const inputs = await publishedSkillInputs(store, { now });
  const decision = selectSkill(inputs, args.query);

  const sections: LoadedSkillSection[] = [];
  const bodiesLoaded: string[] = [];
  let loadedBodyBytes = 0;
  const selected = inputs.find((input) => input.manifest.id === decision.selectedSkillId);
  if (decision.selectedSkillId !== null && selected === undefined) {
    // 选择器只从 inputs 里挑，选中却找不到说明实现被改坏了。
    throw new CapyAgentError(
      ERROR.CONTRACT_VALIDATION_FAILED,
      `relevance selected ${decision.selectedSkillId} but it is not a published candidate`,
    );
  }
  if (selected !== undefined) {
    const bodyBytes = await store.readVersionFile(
      selected.manifest.id,
      selected.manifest.version,
      SKILL_BODY_PATH,
    );
    bodiesLoaded.push(selected.manifest.id);
    loadedBodyBytes = bodyBytes.byteLength;
    sections.push(
      ...splitSkillBody({
        skillId: selected.manifest.id,
        version: selected.manifest.version,
        name: selected.manifest.name,
        body: decode(bodyBytes),
      }),
    );
  }

  const layer: SkillLayer = {
    sections: sections.map((section) => ({
      skillId: section.skillId,
      version: section.version,
      title: section.title,
      content: section.content,
      truncated: false,
    })),
  };

  const auditPath = join(resolve(args.dataRoot), SKILL_AUDIT_FILE);
  const audit = skillSelectionAuditSchema.parse({
    schemaVersion: 1,
    at: new Date(now).toISOString(),
    runId: args.runId,
    mode: args.mode,
    goal: {
      text: args.query.userGoalText,
      taskGoalType: args.query.taskGoalType,
    },
    gameProfileRef: args.query.gameProfileRef,
    decision,
    selectedSections: sections.map((section) => ({
      sectionId: section.sectionId,
      skillId: section.skillId,
      version: section.version,
      title: section.title,
      contentHash: section.contentHash,
      estimatedTokens: section.estimatedTokens,
    })),
    bodiesLoaded,
    selectedVersion: selected === undefined ? null : selected.manifest.version,
    hitReason: selectionHitReason(decision),
    result: selected === undefined ? 'no_match' : 'selected',
    consumption: {
      sections: sections.length,
      estimatedTokens: sections.reduce((sum, section) => sum + section.estimatedTokens, 0),
      bodyBytes: loadedBodyBytes,
    },
  });
  await mkdir(dirname(auditPath), { recursive: true });
  await appendLineDurable(auditPath, `${JSON.stringify(audit)}\n`);

  return { decision, layer, sections, audit, auditPath };
}
