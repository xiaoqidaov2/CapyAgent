import { CandidateReviewService } from '../app/candidate-review.js';
import {
  type SkillCandidateRecord,
  skillCandidateRecordSchema,
} from '../contracts/candidate-record.js';
import type { ModelPort, SkillLayer } from '../contracts/model.js';
import { skillManifestSchema } from '../contracts/skill.js';
import { CANDIDATE_ID, knowledgeId, type SkillSource } from '../contracts/skill-trial.js';
import { proposeSkill } from '../core/skill/evolve.js';
import { SKILL_BODY_PATH, SKILL_MANIFEST_PATH } from '../core/skill/runtime.js';
import { type AssetPointer, AssetStore, canonicalJson } from '../core/store/asset-store.js';
import { CandidateStore, skillContentHash } from '../core/store/candidate-store.js';
import type { ChatContext } from './chat-context.js';
import {
  evaluateCandidate,
  loadTrialEvidence,
  requirePassingTrial,
  showTrialEvidence,
  skillIdentity,
  trialLayer,
} from './knowledge-evaluation.js';
import {
  confirmKnowledge,
  knowledgeAlias,
  knowledgeRoot,
  mutateKnowledge,
  projectSkillSource,
  readSkillSource,
  safeKnowledgeText,
} from './knowledge-scope.js';
import { KnowledgeRefusal } from './knowledge-trace.js';

const HELP =
  '用法：/skill list · /skill propose <运行ID> <运行ID>… · /skill show <候选ID> · /skill evaluate <候选ID> <对照.json> · /skill review <候选ID> approve|reject · /skill publish <候选ID> · /skill rollback <候选ID>';

export class CliSkillStore {
  readonly assets: AssetStore;
  readonly candidates: CandidateStore;

  constructor(readonly ctx: ChatContext) {
    this.assets = new AssetStore(ctx.dataRoot);
    this.candidates = new CandidateStore(knowledgeRoot(ctx));
  }

  get skillId(): string {
    return knowledgeAlias(this.ctx);
  }

  async get(id: string): Promise<SkillCandidateRecord> {
    if (!CANDIDATE_ID.test(id)) throw new KnowledgeRefusal('候选 ID 无效。');
    const candidate = skillCandidateRecordSchema.parse(await this.candidates.get(id));
    if (
      candidate.skillId !== this.skillId ||
      candidate.manifest.accountAliases?.includes(this.skillId) !== true ||
      candidate.contentHash !== skillContentHash(candidate.manifest, candidate.body)
    ) {
      throw new KnowledgeRefusal('候选不属于本工作区及会话，或其内容已变化。');
    }
    return candidate;
  }

  pointer(): Promise<AssetPointer | null> {
    return this.assets.readPointer(this.skillId);
  }

  async assertCurrent(record: SkillCandidateRecord, pointer: AssetPointer | null): Promise<void> {
    if (
      canonicalJson(await this.get(record.candidateId)) !== canonicalJson(record) ||
      canonicalJson(await this.pointer()) !== canonicalJson(pointer)
    ) {
      throw new KnowledgeRefusal('候选或已发布版本已变化，请重新查看并确认。');
    }
    this.ctx.signal.throwIfAborted();
  }

  async sources(runIds: readonly string[]): Promise<SkillSource[]> {
    return Promise.all(runIds.map((runId) => readSkillSource(this.ctx, runId)));
  }

  async verifySources(sources: readonly SkillSource[]): Promise<void> {
    const current = await this.sources(sources.map(({ runId }) => runId));
    if (canonicalJson(current) !== canonicalJson(sources)) {
      throw new KnowledgeRefusal('来源凭证已变化，请重新生成候选。');
    }
    await Promise.all(sources.map((source) => projectSkillSource(this.ctx, source)));
  }

  async loadPublished(version: string): Promise<{ layer: SkillLayer; contentHash: string }> {
    const id = this.skillId;
    const descriptor = await this.assets.describe(id, version);
    if (descriptor.kind !== 'skill' || descriptor.status !== 'published') {
      throw new KnowledgeRefusal('目标不是已发布的 Skill 版本。');
    }
    const manifest = skillManifestSchema.parse(
      JSON.parse(
        Buffer.from(await this.assets.readVersionFile(id, version, SKILL_MANIFEST_PATH)).toString(
          'utf8',
        ),
      ),
    );
    if (manifest.accountAliases?.includes(id) !== true || manifest.permissions !== 'readOnlyText') {
      throw new KnowledgeRefusal('已发布版本不属于本工作区及会话的只读 Skill。');
    }
    const body = Buffer.from(
      await this.assets.readVersionFile(id, version, SKILL_BODY_PATH),
    ).toString('utf8');
    return { layer: trialLayer(manifest, body), contentHash: descriptor.contentHash };
  }
}

export async function skillCommand(
  ctx: ChatContext,
  command: string,
  args: string,
  model?: (signal: AbortSignal) => Promise<ModelPort>,
): Promise<void> {
  const store = new CliSkillStore(ctx);
  const words = args === '' ? [] : args.split(/\s+/u);
  const [id, decision] = words;
  switch (command) {
    case '':
    case 'list':
      if (args !== '') break;
      await listSkills(store);
      return;
    case 'propose':
      if (
        words.length < 2 ||
        words.length > 8 ||
        new Set(words).size !== words.length ||
        !words.every((runId) => knowledgeId.test(runId))
      )
        break;
      await proposeCandidate(store, words);
      return;
    case 'show':
      if (id === undefined || words.length !== 1) break;
      await showCandidate(store, await store.get(id));
      return;
    case 'evaluate':
      if (id === undefined || words.length < 2) break;
      if (!ctx.interactive) throw new KnowledgeRefusal('对照评估需要前台确认，不在管道中运行。');
      if (model === undefined) throw new KnowledgeRefusal('当前未接入模型，无法运行对照评估。');
      await evaluateCandidate(store, await store.get(id), args.slice(id.length).trim(), model);
      return;
    case 'review':
      if (
        id === undefined ||
        words.length !== 2 ||
        (decision !== 'approve' && decision !== 'reject')
      )
        break;
      await decide(store, await store.get(id), decision);
      return;
    case 'publish':
    case 'rollback':
      if (id === undefined || words.length !== 1) break;
      await decide(store, await store.get(id), command);
      return;
  }
  ctx.print(HELP);
}

async function listSkills(store: CliSkillStore): Promise<void> {
  const { ctx, skillId } = store;
  const active = await store.pointer();
  const drafts = (await store.candidates.list()).filter(
    (row) => row.kind === 'skill' && row.proposed.id === skillId,
  );
  ctx.print(
    active === null
      ? '本会话没有已发布 Skill。'
      : `当前已发布：${skillId}@${safeKnowledgeText(active.currentVersion)}`,
  );
  for (const row of drafts)
    ctx.print(`${row.candidateId}  ${safeKnowledgeText(row.proposed.version)}  ${row.status}`);
  ctx.print(HELP);
}

async function proposeCandidate(store: CliSkillStore, runIds: readonly string[]): Promise<void> {
  const { ctx } = store;
  if (!ctx.interactive) throw new KnowledgeRefusal('生成候选需要前台确认。');
  const sources = await store.sources(runIds);
  // Validate before asking and repeat after the wait; only the latter confirmed
  // snapshots become proposal input.
  await store.verifySources(sources);
  await confirmKnowledge(
    ctx,
    `确认这些纯只读运行确实完成了目标，并提取去敏 Skill 草稿？\n${sources.map((item) => `${item.runId} · ${item.seq} 步 · ${item.traceSha256}`).join('\n')}`,
  );
  const draft = await mutateKnowledge(ctx, async () => {
    const current = await store.sources(runIds);
    if (canonicalJson(current) !== canonicalJson(sources))
      throw new KnowledgeRefusal('来源凭证已变化，请重新确认。');
    const traces = await Promise.all(sources.map((source) => projectSkillSource(ctx, source)));
    ctx.signal.throwIfAborted();
    return proposeSkill(runIds, undefined, {
      dataRoot: ctx.dataRoot,
      candidates: store.candidates,
      store: store.assets,
      traces,
      skillId: store.skillId,
      accountAliases: [store.skillId],
    });
  });
  if (draft === null) throw new KnowledgeRefusal('没有可提炼的共同只读步骤，未生成 Skill。');
  ctx.print(`已生成草稿 ${draft.candidateId}。草稿不会加入对话，请先用 /skill show 查看来源。`);
}

async function showCandidate(store: CliSkillStore, record: SkillCandidateRecord): Promise<void> {
  const { ctx } = store;
  ctx.print(`${skillIdentity(record)} · ${record.status}`);
  for (const source of await store.sources(record.sourceRunIds)) {
    ctx.print(`来源 ${source.runId} · ${source.seq} 步 · ${source.traceSha256}`);
  }
  for (const line of record.body.split('\n')) ctx.print(safeKnowledgeText(line));
  const evidence = await loadTrialEvidence(store, record);
  if (evidence === undefined) ctx.print('暂无配对评估证据。');
  else showTrialEvidence(ctx, evidence);
}

async function decide(
  store: CliSkillStore,
  record: SkillCandidateRecord,
  action: 'approve' | 'reject' | 'publish' | 'rollback',
): Promise<void> {
  const { ctx } = store;
  if (!ctx.interactive) throw new KnowledgeRefusal('候选决定需要前台确认。');
  const pointer = await store.pointer();
  const needsTrial = action === 'approve' || action === 'publish';
  const trial = needsTrial ? await requirePassingTrial(store, record, pointer) : undefined;
  const toVersion = action === 'rollback' ? pointer?.previousVersion : undefined;
  if (
    action === 'rollback' &&
    (record.status !== 'published' ||
      pointer?.currentVersion !== record.manifest.version ||
      toVersion === undefined)
  ) {
    throw new KnowledgeRefusal('该候选不是当前发布版本，或没有可回滚的已发布前版。');
  }
  if (
    action === 'publish' &&
    (record.status !== 'approved' || record.review?.decision !== 'approved')
  ) {
    throw new KnowledgeRefusal('请先单独审查并批准该修订。');
  }
  const restore = toVersion === undefined ? undefined : await store.loadPublished(toVersion);
  const labels = {
    approve: '批准审查',
    reject: '拒绝候选',
    publish: '发布 Skill',
    rollback: '回滚 Skill',
  };
  if (trial !== undefined) {
    for (const source of trial.sources) ctx.print(`来源 ${source.runId} · ${source.traceSha256}`);
    showTrialEvidence(ctx, trial);
  }
  await confirmKnowledge(
    ctx,
    `${labels[action]} ${skillIdentity(record)}${restore === undefined ? '' : ` → ${toVersion}（${restore.contentHash}）`}？`,
  );
  await mutateKnowledge(ctx, async () => {
    await store.assertCurrent(record, pointer);
    if (trial !== undefined) {
      const current = await requirePassingTrial(store, record, pointer);
      if (canonicalJson(current) !== canonicalJson(trial))
        throw new KnowledgeRefusal('配对证据已变化，请重新确认。');
    }
    if (
      toVersion !== undefined &&
      (await store.loadPublished(toVersion)).contentHash !== restore?.contentHash
    ) {
      throw new KnowledgeRefusal('回滚目标内容已变化，请重新确认。');
    }
    ctx.signal.throwIfAborted();
    const reviewer = new CandidateReviewService({
      store: store.assets,
      candidates: store.candidates,
      authorize: () => !ctx.signal.aborted,
    });
    const receipt = await reviewer.reviewCandidate(
      record.candidateId,
      record.rev,
      record.contentHash,
      {
        action,
        actor: `human:${store.skillId}`,
        authorized: true,
        ...(toVersion === undefined ? {} : { toVersion }),
      },
    );
    if (receipt.status !== 'accepted')
      throw new KnowledgeRefusal(`未${labels[action]}（${receipt.code}）。`);
    if (action === 'publish' || action === 'rollback') {
      const expected = toVersion ?? record.manifest.version;
      if ((await store.pointer())?.currentVersion !== expected) {
        throw new KnowledgeRefusal('发布指针未达到预期版本，请检查 Skill 状态。');
      }
    }
  });
  ctx.print(
    `已${labels[action]}：${record.candidateId}${toVersion === undefined ? '' : ` → ${toVersion}`}。`,
  );
}
