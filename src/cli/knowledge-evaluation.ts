import { join } from 'node:path';
import type { SkillCandidateRecord } from '../contracts/candidate-record.js';
import type { ModelPort, SkillLayer } from '../contracts/model.js';
import type { SkillEvaluationPair } from '../contracts/skill.js';
import {
  type SkillTrial,
  type TrialEvidence,
  trialEvidenceSchema,
} from '../contracts/skill-trial.js';
import { evaluateSkill } from '../core/skill/evolve.js';
import { splitSkillBody } from '../core/skill/runtime.js';
import { type AssetPointer, canonicalJson } from '../core/store/asset-store.js';
import {
  publishBlockersForRecord,
  validationIsMachinePassing,
} from '../core/store/publish-gate.js';
import { isErrnoCode } from '../core/trace/fs-utils.js';
import type { ChatContext } from './chat-context.js';
import { loadSkillHoldout, runSkillTrial } from './composition-knowledge.js';
import {
  confirmKnowledge,
  knowledgeRoot,
  mutateKnowledge,
  readKnowledgeRecord,
  writeKnowledgeRecord,
} from './knowledge-scope.js';
import type { CliSkillStore } from './knowledge-skill.js';
import { KnowledgeRefusal, knowledgeDigest } from './knowledge-trace.js';

function evidencePath(id: string): string {
  return join('trials', `${id}.json`);
}

function pointerHash(pointer: AssetPointer | null): string {
  return knowledgeDigest(canonicalJson(pointer));
}

export function trialLayer(
  { id, version, name }: SkillCandidateRecord['manifest'],
  body: string,
): SkillLayer {
  return {
    sections: splitSkillBody({ skillId: id, version, name, body }).map(({ title, content }) => ({
      skillId: id,
      version,
      title,
      content,
      truncated: false,
    })),
  };
}

export function skillIdentity(record: SkillCandidateRecord): string {
  return `${record.candidateId} ${record.skillId}@${record.manifest.version} / 修订 ${record.rev} / ${record.contentHash}`;
}

function measuredPairs(trial: SkillTrial): SkillEvaluationPair[] | undefined {
  const pairs: SkillEvaluationPair[] = [];
  for (const pair of trial.pairs) {
    const { baseline, candidate } = pair;
    if (baseline.tokens === null || candidate.tokens === null) return undefined;
    pairs.push({
      taskId: pair.id,
      baseline: {
        runId: baseline.runId,
        success: baseline.success,
        tokens: baseline.tokens,
        privilegeEscalations: baseline.privilegeEscalations,
        assertionErrors: baseline.assertionErrors,
      },
      candidate: {
        runId: candidate.runId,
        success: candidate.success,
        tokens: candidate.tokens,
        privilegeEscalations: candidate.privilegeEscalations,
        assertionErrors: candidate.assertionErrors,
      },
    });
  }
  return pairs;
}

function successfulPairs(trial: SkillTrial): boolean {
  return trial.pairs.every(
    ({ baseline, candidate }) =>
      baseline.success &&
      candidate.success &&
      baseline.tokens !== null &&
      candidate.tokens !== null &&
      baseline.traceSha256 !== null &&
      candidate.traceSha256 !== null &&
      baseline.privilegeEscalations === 0 &&
      candidate.privilegeEscalations === 0 &&
      baseline.assertionErrors === 0 &&
      candidate.assertionErrors === 0,
  );
}

export async function loadTrialEvidence(
  store: CliSkillStore,
  record: SkillCandidateRecord,
): Promise<TrialEvidence | undefined> {
  try {
    const evidence = await readKnowledgeRecord(
      knowledgeRoot(store.ctx),
      evidencePath(record.candidateId),
      trialEvidenceSchema,
      128 * 1024,
    );
    if (
      evidence.candidateId !== record.candidateId ||
      evidence.rev !== record.rev ||
      evidence.candidateHash !== record.contentHash
    ) {
      throw new KnowledgeRefusal('配对证据与该候选修订不符。');
    }
    return evidence;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export async function requirePassingTrial(
  store: CliSkillStore,
  record: SkillCandidateRecord,
  pointer: AssetPointer | null,
): Promise<TrialEvidence> {
  if (
    (record.status !== 'verified' && record.status !== 'approved') ||
    !validationIsMachinePassing(record.validation)
  ) {
    throw new KnowledgeRefusal('该修订尚无通过的真实配对评估。');
  }
  const trial = await loadTrialEvidence(store, record);
  if (
    trial === undefined ||
    trial.pointerHash !== pointerHash(pointer) ||
    trial.baselineVersion !== (pointer?.currentVersion ?? null) ||
    canonicalJson(trial.sources.map(({ runId }) => runId)) !== canonicalJson(record.sourceRunIds) ||
    !successfulPairs(trial.trial) ||
    canonicalJson(record.validation?.attempts?.map(({ runId }) => runId)) !==
      canonicalJson(trial.trial.pairs.map(({ candidate }) => candidate.runId))
  ) {
    throw new KnowledgeRefusal('配对证据不完整或基线已变化，不能批准或发布。');
  }
  if (
    trial.baselineVersion !== null &&
    (await store.loadPublished(trial.baselineVersion)).contentHash !== trial.baselineHash
  ) {
    throw new KnowledgeRefusal('评估基线内容已变化，不能批准或发布。');
  }
  await store.verifySources(trial.sources);
  return trial;
}

export async function evaluateCandidate(
  store: CliSkillStore,
  record: SkillCandidateRecord,
  file: string,
  model: (signal: AbortSignal) => Promise<ModelPort>,
): Promise<void> {
  if (record.status !== 'draft' && record.status !== 'reviewing') {
    throw new KnowledgeRefusal('只有未通过评估的草稿可运行对照。');
  }
  const { ctx } = store;
  const pointer = await store.pointer();
  const baselineVersion = pointer?.currentVersion ?? null;
  if (
    (record.changeKind === 'create' && baselineVersion !== null) ||
    (record.changeKind !== 'create' && baselineVersion !== record.baseVersion)
  )
    throw new KnowledgeRefusal('候选基线已变化，请按当前发布版本重新生成候选。');
  const baseline =
    baselineVersion === null ? undefined : await store.loadPublished(baselineVersion);
  const sources = await store.sources(record.sourceRunIds);
  await store.verifySources(sources);
  const cases = await loadSkillHoldout(
    ctx.workspaceRoot,
    file,
    new Set(sources.map(({ goalHash }) => goalHash)),
  );
  const corpusHash = knowledgeDigest(canonicalJson(cases));
  await confirmKnowledge(
    ctx,
    `运行 ${cases.length} 对真实模型对照（基线：${baselineVersion ?? '无 Skill'}）？\n${skillIdentity(record)}\n样本：${cases.map(({ id }) => id).join('、')}，摘要 ${corpusHash}\n目标和夹具文本可能发给当前模型并产生费用；预期答案仅本地核对。每次运行只允许读隔离夹具。`,
  );
  await store.assertCurrent(record, pointer);
  const trial = await runSkillTrial({
    cases,
    model,
    baseline: baseline?.layer ?? { sections: [] },
    candidate: trialLayer(record.manifest, record.body),
    signal: ctx.signal,
    onPair: (complete) => ctx.print(`已完成配对 ${complete}/${cases.length}。`),
  });
  const evidence: TrialEvidence = {
    schemaVersion: 1,
    candidateId: record.candidateId,
    rev: record.rev,
    candidateHash: record.contentHash,
    pointerHash: pointerHash(pointer),
    baselineVersion,
    baselineHash: baseline?.contentHash ?? null,
    sources,
    trial,
  };
  const pairs = measuredPairs(trial);
  const report = await mutateKnowledge(ctx, async () => {
    await store.assertCurrent(record, pointer);
    await store.verifySources(sources);
    if (
      baselineVersion !== null &&
      (await store.loadPublished(baselineVersion)).contentHash !== baseline?.contentHash
    ) {
      throw new KnowledgeRefusal('评估期间基线内容已变化，不能保留该结论。');
    }
    ctx.signal.throwIfAborted();
    await writeKnowledgeRecord(knowledgeRoot(ctx), evidencePath(record.candidateId), evidence);
    ctx.signal.throwIfAborted();
    if (pairs === undefined) return undefined;
    const report = await evaluateSkill(record.candidateId, record.rev, pairs, {
      dataRoot: ctx.dataRoot,
      store: store.assets,
      candidates: store.candidates,
    });
    ctx.signal.throwIfAborted();
    if (report.passed && successfulPairs(trial)) {
      await store.candidates.compareAndSwap(
        record.candidateId,
        { rev: record.rev, hash: record.contentHash },
        (current) => {
          if (!validationIsMachinePassing(current.validation) || ctx.signal.aborted) return current;
          const next = { ...current, status: 'verified' as const };
          return { ...next, publishBlockers: publishBlockersForRecord(next) };
        },
      );
    }
    return report;
  });
  showTrialEvidence(ctx, evidence);
  if (report === undefined) ctx.print('评估未通过：部分模型用量未知，不能证明节省。');
  else if ((await store.get(record.candidateId)).status !== 'verified') {
    ctx.print(
      '评估未通过：两组须逐项正确，有夹具时须实际读取；不得越权或断言失败，且须实测有节省。',
    );
  } else {
    ctx.print(`评估通过，合计节省 ${report.savings} token；仍须单独审查及发布。`);
  }
}

export function showTrialEvidence(ctx: ChatContext, evidence: TrialEvidence): void {
  ctx.print(
    `基线：${evidence.baselineVersion ?? '无 Skill'}；样本摘要 ${evidence.trial.corpusHash}；模型摘要 ${evidence.trial.modelIdentity}`,
  );
  for (const { id, baseline, candidate } of evidence.trial.pairs) {
    const describe = (arm: typeof baseline) => {
      const violations =
        arm.privilegeEscalations === 0 ? '' : ` · 越权尝试 ${arm.privilegeEscalations} 次`;
      return `${arm.success ? '通过' : '未通过'} · ${arm.tokens ?? '未知'} token · ${arm.providerAttempts} 次请求 · 费用 ${arm.costUsd ?? `未知（已知小计 ${arm.knownCostSubtotalUsd}）`} USD · ${arm.runId} · 轨迹 ${arm.traceSha256 ?? '缺失'}${violations}`;
    };
    ctx.print(`${id}：基线 ${describe(baseline)}；候选 ${describe(candidate)}`);
  }
}
