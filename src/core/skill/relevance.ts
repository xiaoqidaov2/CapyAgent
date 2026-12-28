import type {
  HardFilterResult,
  RelevanceCandidate,
  RelevanceDecision,
  SkillManifest,
  SkillQuery,
  SkillStatus,
} from '../../contracts/skill.js';
import { relevanceDecisionSchema } from '../../contracts/skill.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';

/**
 * Skill 相关性选择（TRD §5.9、§5.10A；PRD §9.3；LY-09）。
 *
 * 设计要点：
 * - 选择是确定性的：不调用模型、不做向量相似度、不读系统时钟。
 * - `strength` 只写入 `strengthSnapshot`，不参与总分、平局或阈值判断（首版只记录）。
 * - 每个候选的 `manifestHash` 与规范化词项一并写进决策，审计者可离线复算三项分量、
 *   总分、排序与 `auditId`（§5.10A）。
 * - 平局比较用**精确浮点比较**（不做 epsilon 容差）：容差比较不是传递关系，会让排序
 *   依赖比较顺序，破坏确定性。所有分数都由同一批确定性函数算出，相同输入得到相同的
 *   double 值。
 */

/** 选择阈值（契约 `threshold: z.literal(0.3)`）。 */
export const RELEVANCE_THRESHOLD = 0.3;

/** 游戏精确匹配的分量分（§5.9）。 */
export const GAME_EXACT_SCORE = 0.35;
/** 游戏声明为通用的分量分（§5.9）。 */
export const GAME_GENERIC_SCORE = 0.15;
/** 任务类型精确匹配的分量分（§5.9）。 */
export const TASK_EXACT_SCORE = 0.3;
/** 任务类型通用或未声明的分量分（§5.9）。 */
export const TASK_GENERIC_SCORE = 0.1;
/** 词项分权重：`0.35 × 命中率`（§5.9）。 */
export const TERM_WEIGHT = 0.35;

/** 通用声明：空数组或含 `*`（`skillManifestSchema` 注释）。 */
const WILDCARD = '*';

/** CJK 字符（Han / Hiragana / Katakana / Hangul）。 */
const CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** ASCII 字母数字（小写化之后）。 */
const ASCII_ALNUM_PATTERN = /[0-9a-z]/;

/**
 * 确定性词项切分（§5.9、§5.10A）：
 *
 * 1. Unicode 小写化；
 * 2. CJK 连续串生成全部相邻二字组，单字串生成自身；
 * 3. ASCII 字母数字连续串为一个词项；
 * 4. 其余字符（标点、符号、空白、非 ASCII 非 CJK 文字）一律视为分隔符；
 * 5. 去重后按码元字典序升序。
 *
 * 同一规则用于用户目标文本与 Skill 的 name/description/tags/keywords。
 */
export function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  let ascii = '';
  let cjk = '';

  const flushAscii = (): void => {
    if (ascii === '') return;
    tokens.push(ascii);
    ascii = '';
  };
  const flushCjk = (): void => {
    if (cjk === '') return;
    const chars = [...cjk];
    if (chars.length === 1) {
      const single = chars[0];
      if (single !== undefined) tokens.push(single);
    } else {
      for (let index = 0; index + 1 < chars.length; index += 1) {
        const head = chars[index];
        const tail = chars[index + 1];
        if (head !== undefined && tail !== undefined) tokens.push(head + tail);
      }
    }
    cjk = '';
  };

  for (const char of lower) {
    if (CJK_PATTERN.test(char)) {
      flushAscii();
      cjk += char;
    } else if (ASCII_ALNUM_PATTERN.test(char)) {
      flushCjk();
      ascii += char;
    } else {
      flushAscii();
      flushCjk();
    }
  }
  flushAscii();
  flushCjk();

  return [...new Set(tokens)].sort();
}

/** Skill 侧词项集合：keywords + name + description + tags，同一规则切分。 */
export function skillTokens(manifest: SkillManifest): Set<string> {
  const parts = [...manifest.keywords, manifest.name, manifest.description, ...manifest.tags];
  const tokens = new Set<string>();
  for (const part of parts) {
    for (const token of tokenize(part)) tokens.add(token);
  }
  return tokens;
}

/** 词项分：`0.35 × |命中| / |用户词项|`，用户词项为空时为 0（§5.9）。 */
export function computeTermScore(matchedCount: number, userTokenCount: number): number {
  if (userTokenCount <= 0 || matchedCount <= 0) return 0;
  return (TERM_WEIGHT * matchedCount) / userTokenCount;
}

/** 候选输入：清单 + 发布状态 + 已记录的 strength（只记录，不决策）。 */
export type SkillSelectionInput = {
  manifest: SkillManifest;
  status: SkillStatus;
  /** 已记录的 strength；缺省取 0（只写入快照）。 */
  strength?: number;
  /** 0.2.0 T24: explicit disable, expiry and account scope filters. */
  disabled?: boolean;
  expiresAt?: string;
  accountAliases?: readonly string[];
  now?: number;
};

export type RelevanceOptions = {
  /** 当前运行允许的权限集合；首版唯一合法值为 `readOnlyText`。 */
  allowedPermissions?: readonly string[];
};

/** `RelevanceSelector`：确定性相关性选择接口，输入与输出由 `RelevanceDecision` 契约约束。 */
export interface RelevanceSelector {
  select(query: SkillQuery): RelevanceDecision;
}

/** 通用声明：空数组或含 `*`。 */
function isGenericScope(scope: readonly string[]): boolean {
  return scope.length === 0 || scope.includes(WILDCARD);
}

/** 审计载荷：`auditId` 之外的全部字段。 */
export type RelevanceAuditPayload = Omit<RelevanceDecision, 'auditId'>;

/**
 * 审计 ID：`sha256(canonical JSON of 决策载荷)`。相同输入得到相同 ID，审计者可离线重算
 * 并与日志比对（§5.10A）。
 */
export function computeAuditId(payload: RelevanceAuditPayload): string {
  return sha256Hex(canonicalJson(payload));
}

/** 清单哈希：`sha256(canonical JSON of manifest)`（§5.10A 候选词项集合或清单哈希）。 */
export function manifestHashOf(manifest: SkillManifest): string {
  return sha256Hex(canonicalJson(manifest));
}

/** 分数键的平局比较顺序（§5.9）。 */
const SCORE_KEYS = ['gameScore', 'taskScore', 'termScore'] as const;

type Ranked = RelevanceCandidate & { readonly hardFilter: 'passed' };

/**
 * 平局比较：总分降序 → 游戏分 → 任务分 → 词项分 → skillId 字典序升序。
 *
 * 每一步比较都追加到 `path`；只有参与平局判定（总分相等）的比较才记录，普通的高低
 * 比较不写路径，避免路径随候选数量线性膨胀。
 */
function compareRanked(a: Ranked, b: Ranked, path: string[]): number {
  if (a.total !== b.total) return b.total - a.total;
  path.push(`tie:total ${String(a.total)} = ${String(b.total)} ${a.skillId} vs ${b.skillId}`);
  for (const key of SCORE_KEYS) {
    const left = a[key];
    const right = b[key];
    if (left !== right) {
      const winner = left > right ? a.skillId : b.skillId;
      path.push(`tie:${key} ${String(left)} vs ${String(right)} -> ${winner}`);
      return right - left;
    }
  }
  const aFirst = a.skillId < b.skillId;
  path.push(`tie:skillId ${a.skillId} vs ${b.skillId} -> ${aFirst ? a.skillId : b.skillId}`);
  return aFirst ? -1 : 1;
}

/**
 * 确定性排序：先按 skillId 升序固定输入顺序，再做插入排序。
 *
 * 不用 `Array.prototype.sort`：其比较序列由引擎实现决定，`tieBreakPath` 会随实现漂移。
 * 插入排序的比较次数与顺序完全由候选集合决定，同一集合得到同一路径。
 */
function rankCandidates(candidates: readonly Ranked[], path: string[]): Ranked[] {
  const ordered = [...candidates].sort((a, b) => (a.skillId < b.skillId ? -1 : 1));
  const ranked: Ranked[] = [];
  for (const candidate of ordered) {
    let position = ranked.length;
    while (position > 0) {
      const previous = ranked[position - 1];
      if (previous === undefined) break;
      if (compareRanked(candidate, previous, path) < 0) position -= 1;
      else break;
    }
    ranked.splice(position, 0, candidate);
  }
  return ranked;
}

/**
 * 硬过滤（§5.9 表）。判定顺序固定：archived → unpublished → permission →
 * game_mismatch → task_mismatch → passed；同时命中多个时取第一个命中的原因，保证
 * 审计可复现。
 */
export function hardFilterOf(
  input: SkillSelectionInput,
  query: SkillQuery,
  allowedPermissions: readonly string[],
): HardFilterResult {
  if (input.status === 'archived') return 'archived';
  if (input.status !== 'published') return 'unpublished';
  if (input.disabled === true || input.manifest.disabled === true) return 'disabled';
  if (
    input.expiresAt !== undefined &&
    input.now !== undefined &&
    input.now > Date.parse(input.expiresAt)
  ) {
    return 'expired';
  }
  if (input.accountAliases !== undefined && !isGenericScope(input.accountAliases)) {
    if (query.accountAlias === undefined || !input.accountAliases.includes(query.accountAlias)) {
      return 'account_mismatch';
    }
  }
  if (!allowedPermissions.includes(input.manifest.permissions)) return 'permission';
  if (!isGenericScope(input.manifest.applicableGames)) {
    if (!input.manifest.applicableGames.includes(query.gameProfileRef.id)) return 'game_mismatch';
  }
  if (!isGenericScope(input.manifest.taskGoalTypes)) {
    if (!input.manifest.taskGoalTypes.includes(query.taskGoalType)) return 'task_mismatch';
  }
  return 'passed';
}

function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 构造候选审计记录。未通过硬过滤的候选不计分：三项分量与总分为 0，`matchedTerms`
 * 为空（排除原因已经说明它为什么没有参与排序）。
 */
function buildCandidate(
  input: SkillSelectionInput,
  query: SkillQuery,
  userTokens: readonly string[],
  allowedPermissions: readonly string[],
): RelevanceCandidate {
  const hardFilter = hardFilterOf(input, query, allowedPermissions);
  const manifestHash = manifestHashOf(input.manifest);
  const strengthSnapshot = clampStrength(input.strength ?? 0);

  if (hardFilter !== 'passed') {
    return {
      skillId: input.manifest.id,
      version: input.manifest.version,
      hardFilter,
      gameScore: 0,
      taskScore: 0,
      termScore: 0,
      total: 0,
      matchedTerms: [],
      userTokenCount: userTokens.length,
      strengthSnapshot,
      manifestHash,
    };
  }

  const games = input.manifest.applicableGames;
  const gameScore = isGenericScope(games) ? GAME_GENERIC_SCORE : GAME_EXACT_SCORE;
  const tasks = input.manifest.taskGoalTypes;
  const taskScore = isGenericScope(tasks) ? TASK_GENERIC_SCORE : TASK_EXACT_SCORE;

  const skillSet = skillTokens(input.manifest);
  const matchedTerms = userTokens.filter((token) => skillSet.has(token));
  const termScore = computeTermScore(matchedTerms.length, userTokens.length);
  const total = gameScore + taskScore + termScore;

  return {
    skillId: input.manifest.id,
    version: input.manifest.version,
    hardFilter,
    gameScore,
    taskScore,
    termScore,
    total,
    matchedTerms,
    userTokenCount: userTokens.length,
    strengthSnapshot,
    manifestHash,
  };
}

/**
 * 确定性相关性选择器（`RelevanceSelector` 的实现）。
 *
 * 用户覆盖：`query.explicitSkillId` 命中一个硬过滤 `passed` 且总分 ≥ 阈值的候选时记为
 * 覆盖并选中它；未命中、被过滤或低于阈值时记为“覆盖被拒绝”，退回普通排序结果——契约
 * 的 refine 要求被选中的候选必须 `passed` 且 `total >= threshold`，因此低于阈值的覆盖
 * 无法被合法表达为选中。
 */
export class DeterministicRelevanceSelector implements RelevanceSelector {
  private readonly skills: readonly SkillSelectionInput[];
  private readonly allowedPermissions: readonly string[];

  constructor(skills: readonly SkillSelectionInput[], options: RelevanceOptions = {}) {
    this.skills = skills;
    this.allowedPermissions = options.allowedPermissions ?? ['readOnlyText'];
  }

  select(query: SkillQuery): RelevanceDecision {
    const userTokens = tokenize(query.userGoalText);

    const seen = new Set<string>();
    const candidates: RelevanceCandidate[] = [];
    for (const input of this.skills) {
      const skillId = input.manifest.id;
      if (seen.has(skillId)) {
        throw new Error(
          `relevance: duplicate skillId "${skillId}"; only the current published version may be ranked`,
        );
      }
      seen.add(skillId);
      candidates.push(buildCandidate(input, query, userTokens, this.allowedPermissions));
    }

    const tieBreakPath: string[] = [];
    const passed = candidates.filter(
      (candidate): candidate is Ranked => candidate.hardFilter === 'passed',
    );
    const ranked = rankCandidates(passed, tieBreakPath);
    const filtered = candidates
      .filter((candidate) => candidate.hardFilter !== 'passed')
      .sort((a, b) => (a.skillId < b.skillId ? -1 : 1));

    const top = ranked[0];
    let selectedSkillId: string | null =
      top !== undefined && top.total >= RELEVANCE_THRESHOLD ? top.skillId : null;
    let userOverride = false;

    const explicit = query.explicitSkillId;
    if (explicit !== undefined) {
      const requested = candidates.find((candidate) => candidate.skillId === explicit);
      if (requested === undefined) {
        tieBreakPath.push(`override:rejected:${explicit}:unknown_skill`);
      } else if (requested.hardFilter !== 'passed') {
        tieBreakPath.push(`override:rejected:${explicit}:${requested.hardFilter}`);
      } else if (requested.total < RELEVANCE_THRESHOLD) {
        tieBreakPath.push(`override:rejected:${explicit}:below_threshold`);
      } else {
        selectedSkillId = requested.skillId;
        userOverride = true;
        tieBreakPath.push(`override:selected:${explicit}`);
      }
    }

    const payload: RelevanceAuditPayload = {
      selectedSkillId,
      candidates: [...ranked, ...filtered],
      threshold: RELEVANCE_THRESHOLD,
      tieBreakPath,
      userOverride,
      query,
      userTokens,
    };

    return relevanceDecisionSchema.parse({
      ...payload,
      auditId: computeAuditId(payload),
    });
  }
}

/** 一次性选择：等价于构造选择器后立即 `select`。 */
export function selectSkill(
  skills: readonly SkillSelectionInput[],
  query: SkillQuery,
  options: RelevanceOptions = {},
): RelevanceDecision {
  return new DeterministicRelevanceSelector(skills, options).select(query);
}
