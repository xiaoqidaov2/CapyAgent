import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { redactSensitiveText } from '../contracts/host.js';
import { knowledgeId, type SkillSource, skillSourceSchema } from '../contracts/skill-trial.js';
import type { Trace, TraceStep } from '../contracts/trace.js';
import type { LoopResult } from '../core/loop/loop.js';
import { canonicalJson } from '../core/store/asset-store.js';
import { withDataRootLock, writeFileAtomic } from '../core/trace/fs-utils.js';
import type { ChatContext } from './chat-context.js';
import {
  committedKnowledgeRead,
  goalIdentity,
  KnowledgeRefusal,
  knowledgeDigest,
  readKnowledgeFile,
  readKnowledgeTrace,
} from './knowledge-trace.js';

export const knowledgeClock = { now: Date.now };

export function knowledgeRoot(ctx: ChatContext): string {
  return join(ctx.dataRoot, 'work', 'knowledge');
}

export function workspaceOf(ctx: ChatContext): string {
  return realpathSync(ctx.workspaceRoot);
}

export function knowledgeAlias(ctx: ChatContext, workspace = workspaceOf(ctx)): string {
  return `cli-work-${knowledgeDigest(canonicalJson([workspace, ctx.sessionId])).slice(0, 32)}`;
}

export async function confirmKnowledge(ctx: ChatContext, message: string): Promise<void> {
  if (!ctx.interactive) throw new KnowledgeRefusal('此操作需要前台交互确认。');
  ctx.signal.throwIfAborted();
  const confirmed = await ctx.confirm(message, ctx.signal);
  ctx.signal.throwIfAborted();
  if (!confirmed) throw new KnowledgeRefusal('未确认，未作更改。');
}

export function safeKnowledgeText(text: string): string {
  return stripVTControlCharacters(redactSensitiveText(text)).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

export function mutateKnowledge<T>(ctx: ChatContext, action: () => Promise<T>): Promise<T> {
  return withDataRootLock(
    knowledgeRoot(ctx),
    () => {
      ctx.signal.throwIfAborted();
      return action();
    },
    { lockName: '.cli-knowledge.lock' },
  );
}

export async function writeKnowledgeRecord(
  root: string,
  path: string,
  value: unknown,
): Promise<void> {
  await writeFileAtomic(join(root, path), `${canonicalJson(value)}\n`, 0o600);
}

export function readKnowledgeRecord<T>(
  root: string,
  path: string,
  schema: { parse(input: unknown): T },
  maxBytes: number,
): Promise<T> {
  return readKnowledgeFile(root, path, maxBytes, (bytes) =>
    schema.parse(JSON.parse(bytes.toString('utf8'))),
  );
}

// Only called by chat after the run's session record has been committed. The
// evidence index stores no task text, answer, tool output, or workspace path.
export async function recordChatKnowledgeRun(
  ctx: ChatContext,
  input: { readonly goal: string; readonly result: LoopResult },
): Promise<void> {
  const { result } = input;
  if (
    result.terminal !== 'Done' ||
    result.pendingSideEffects.length > 0 ||
    !knowledgeId.test(result.runId)
  ) {
    return;
  }
  let trace: Awaited<ReturnType<typeof readKnowledgeTrace>>;
  try {
    trace = await readKnowledgeTrace(ctx.dataRoot, result.runId);
  } catch (error) {
    if (!(error instanceof KnowledgeRefusal)) throw error;
    ctx.print(`跳过技能证据索引：${error.message}`);
    return;
  }
  if (trace.steps.length !== result.steps || !isLearningTrace(trace.steps)) return;
  const source: SkillSource = {
    schemaVersion: 1,
    runId: result.runId,
    scope: knowledgeAlias(ctx),
    goalHash: goalIdentity(input.goal),
    traceSha256: trace.sha256,
    seq: result.steps,
  };
  await writeKnowledgeRecord(knowledgeRoot(ctx), sourcePath(result.runId), source);
}

function sourcePath(runId: string): string {
  return join('sources', `${runId}.json`);
}

function isLearningTrace(steps: readonly TraceStep[]): boolean {
  const done = steps.at(-1);
  return (
    steps.length > 1 &&
    done?.action.kind === 'done' &&
    steps.every((step) => {
      if (
        step.status !== 'success' ||
        step.action.sideEffect !== 'readOnly' ||
        step.beforeFrame !== undefined ||
        step.afterFrame !== undefined ||
        step.action.target !== undefined ||
        step.action.to !== undefined ||
        step.action.keys !== undefined ||
        step.action.until !== undefined ||
        step.ledgerDiff !== undefined ||
        step.correction !== undefined ||
        step.assertionResults.length !== 0
      ) {
        return false;
      }
      if (step === done) return step.hostAction === undefined && step.toolResult === undefined;
      return committedKnowledgeRead(step);
    })
  );
}

export async function readSkillSource(ctx: ChatContext, runId: string): Promise<SkillSource> {
  if (!knowledgeId.test(runId)) throw new KnowledgeRefusal('运行 ID 无效。');
  const source = await readKnowledgeRecord(
    knowledgeRoot(ctx),
    sourcePath(runId),
    skillSourceSchema,
    4096,
  );
  if (source.runId !== runId || source.scope !== knowledgeAlias(ctx)) {
    throw new KnowledgeRefusal('只能引用当前工作区及会话的已提交运行。');
  }
  return source;
}

export async function projectSkillSource(ctx: ChatContext, source: SkillSource): Promise<Trace> {
  const { steps, sha256 } = await readKnowledgeTrace(ctx.dataRoot, source.runId);
  const first = steps[0];
  const last = steps.at(-1);
  if (
    first === undefined ||
    last === undefined ||
    sha256 !== source.traceSha256 ||
    steps.length !== source.seq ||
    !isLearningTrace(steps)
  ) {
    throw new KnowledgeRefusal('来源轨迹不完整、已变更或不是纯只读运行。');
  }
  // The shared evolution service treats host audits as potential effects. Admit
  // only proven read actions above, then pass strictly advisory action kinds.
  const workspace = { root: '/workspace', cwd: '/workspace', allowedRoots: ['/workspace'] };
  return {
    schemaVersion: 2,
    traceId: source.runId,
    source: 'exploration',
    workspace,
    goal: { text: '读取并核对工作区文件', taskGoalType: 'work', goalAssertions: [] },
    startedAt: first.startedAt,
    endedAt: new Date(Date.parse(last.startedAt) + last.durationMs).toISOString(),
    result: 'success',
    steps: steps.map(({ seq, startedAt, durationMs, action, status }) => ({
      seq,
      startedAt,
      durationMs,
      action: { kind: action.kind, sideEffect: 'readOnly' },
      assertionResults: [],
      status,
    })),
    modelCalls: [],
    userMarks: [{ seq: last.seq, mark: 'success' }],
    retention: { pinned: false, referencePins: [] },
  };
}
