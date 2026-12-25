import { readFile } from 'node:fs/promises';
import {
  type ActivityBudget,
  activityBudgetSchema,
  activityTimestampSchema,
} from '../contracts/cli-state.js';
import type { EvidenceRef } from '../contracts/common.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { ModelCallRecord, TraceStep } from '../contracts/trace.js';
import {
  LocalLogReader,
  MAX_LOG_FILE_BYTES,
  RUNTIME_LOG_DIR,
  RUNTIME_LOG_FILE,
  RUNTIME_LOG_KEEP,
  RuntimeLogReader,
} from '../core/logs/log-reader.js';
import { BUDGET_FILE } from '../core/loop/attempt-ledger.js';
import { WorkSessionStore } from '../core/session/work-session.js';
import { AssetStore } from '../core/store/asset-store.js';
import { CandidateStore } from '../core/store/candidate-store.js';
import { readTrace } from '../core/trace/trace-sink.js';
import type { ChatContext } from './chat-context.js';
import {
  artifactId,
  localArtifact,
  localDirectories,
  noticeLabel,
  parseJson,
  usage,
} from './operations-common.js';
import { fenceCandidateRecords, readRecording } from './operations-replay.js';
import { readOperationsScheduleHistory } from './operations-schedule.js';

const traceViewLimit = 200;
const traceBytesLimit = 16 * MAX_LOG_FILE_BYTES;
const knownCodes = new Set<string>(Object.values(ERROR));

async function traceJournal(dataRoot: string, id: string) {
  const file = await localArtifact(dataRoot, ['traces', id, 'trace.jsonl'], 'file');
  if (file !== undefined && file.bytes > traceBytesLimit) {
    throw new CapyAgentError(ERROR.LOG_FILE_TOO_LARGE, 'Trace 日志超过 16 MiB 读取上限');
  }
  return file;
}

function stepLine(step: TraceStep): string {
  const { seq, startedAt, durationMs, status, action, hostAction, toolResult, assertionResults } =
    step;
  const exit = hostAction?.exitCode === undefined ? '' : ` 退出码 ${hostAction.exitCode}`;
  const code = toolResult?.errorCode;
  const tool =
    toolResult === undefined
      ? ''
      : ` · 工具结果 ${toolResult.ok ? '成功' : '失败'}${code === undefined || !knownCodes.has(code) ? '' : ` ${code}`}`;
  const assertions =
    assertionResults.length === 0
      ? ''
      : ` · 断言 ${assertionResults.filter(({ passed }) => passed).length}/${assertionResults.length}`;
  return `#${seq} ${startedAt} ${action.kind} · ${status}${exit} · ${durationMs} ms${tool}${assertions}`;
}

export async function showTrace(ctx: ChatContext, id: string, evidence: boolean): Promise<void> {
  const trace = await readRecording(ctx.dataRoot, id);
  const file = trace === undefined ? await traceJournal(ctx.dataRoot, id) : undefined;
  const steps = trace?.steps ?? (file === undefined ? undefined : await readTrace(file.path));
  if (steps === undefined)
    throw new CapyAgentError(ERROR.LOG_FILE_NOT_FOUND, '找不到该 run 或 Trace 的只读记录');
  ctx.print(
    `${noticeLabel(id)} · ${trace === undefined ? '已提交日志（不是完整录制）' : `${trace.source} · ${trace.result}`} · ${steps.length} 步 · 只读`,
  );
  if (steps.length > traceViewLimit) ctx.print(`仅展示最后 ${traceViewLimit} 步；未更改原始证据。`);
  let evidenceCount = 0;
  for (const step of steps.slice(-traceViewLimit)) {
    if (!evidence) {
      ctx.print(stepLine(step));
      continue;
    }
    const { beforeFrame, afterFrame, toolResult, assertionResults } = step;
    if (beforeFrame !== undefined) {
      ctx.print(
        `#${step.seq} 前帧 sha256:${beforeFrame.sha256} · ${beforeFrame.width}×${beforeFrame.height}`,
      );
      evidenceCount += 1;
    }
    if (afterFrame !== undefined) {
      ctx.print(
        `#${step.seq} 后帧 sha256:${afterFrame.sha256} · ${afterFrame.width}×${afterFrame.height}`,
      );
      evidenceCount += 1;
    }
    if (toolResult?.artifact !== undefined) {
      ctx.print(
        `#${step.seq} 工具证据 sha256:${toolResult.artifact.sha256} · ${toolResult.artifact.bytes} 字节`,
      );
      evidenceCount += 1;
    }
    if (assertionResults.length !== 0) {
      ctx.print(
        `#${step.seq} 断言通过 ${assertionResults.filter(({ passed }) => passed).length}/${assertionResults.length}`,
      );
      evidenceCount += 1;
    }
  }
  if (evidence && evidenceCount === 0) ctx.print('所展示步骤没有帧、工具文件或断言证据。');
  else if (evidence) ctx.print('以上为记录中的证据定位，不表示文件仍在或动作已再次执行。');
}

function auditLine(line: string): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const fields = raw as Record<string, unknown>;
  const date = activityTimestampSchema.safeParse(fields.ts ?? fields.at ?? fields.publishedAt);
  const seq =
    typeof fields.seq === 'number' && Number.isSafeInteger(fields.seq) && fields.seq > 0
      ? `#${fields.seq}`
      : undefined;
  const code =
    typeof fields.code === 'string' && knownCodes.has(fields.code) ? fields.code : undefined;
  const duration =
    typeof fields.durationMs === 'number' &&
    Number.isSafeInteger(fields.durationMs) &&
    fields.durationMs >= 0
      ? `${fields.durationMs} ms`
      : undefined;
  const summary = [seq, date.success ? date.data : undefined, code, duration]
    .filter((value) => value !== undefined)
    .join(' · ');
  return summary || undefined;
}

export async function showLogs(ctx: ChatContext, words: readonly string[]): Promise<void> {
  const [id, fileId, extra] = words;
  const reader = new LocalLogReader(ctx.dataRoot);
  if (id === undefined) {
    for (const area of ['traces', 'candidates', 'publish-audits'])
      await localArtifact(ctx.dataRoot, [area], 'directory');
    const files = await reader.list();
    if (files.length === 0) ctx.print('没有登记的日志文件。');
    for (const file of files) {
      await localArtifact(ctx.dataRoot, file.fileId.split('/'), 'file');
      ctx.print(
        `${file.fileId.split('/').map(noticeLabel).join('/')} · ${file.area} · ${file.bytes} 字节 · ${file.modifiedAt}`,
      );
    }
    return;
  }
  if (id === '--file') {
    if (fileId === undefined || extra !== undefined) usage('/logs --file <登记的日志 ID>');
    await localArtifact(ctx.dataRoot, fileId.split('/'), 'file');
    const log = await reader.read({ fileId });
    ctx.print(
      `${log.area} · ${log.bytes} 字节 · ${log.modifiedAt}${log.truncated ? ' · 仅最近片段' : ''}`,
    );
    let kept = 0;
    for (const line of log.lines) {
      const summary = auditLine(line);
      if (summary !== undefined) {
        kept += 1;
        ctx.print(summary);
      }
    }
    if (kept === 0) ctx.print('此片段没有可显示的结构化元数据；不展示原始正文。');
    return;
  }
  if (fileId !== undefined) usage('/logs [run ID | --file <登记的日志 ID>]');
  artifactId(id);
  const trace = await traceJournal(ctx.dataRoot, id);
  for (let index = 0; index <= RUNTIME_LOG_KEEP; index += 1) {
    const file = index === 0 ? RUNTIME_LOG_FILE : `runtime.${index}.jsonl`;
    const entry = await localArtifact(ctx.dataRoot, [RUNTIME_LOG_DIR, file], 'file');
    if (entry !== undefined && entry.bytes > traceBytesLimit) {
      throw new CapyAgentError(ERROR.LOG_FILE_TOO_LARGE, '运行日志超过 16 MiB 读取上限');
    }
  }
  const events = await new RuntimeLogReader(ctx.dataRoot).query({
    runId: id,
    limit: traceViewLimit,
  });
  const steps = trace === undefined ? [] : await readTrace(trace.path);
  ctx.print(
    `运行 ${noticeLabel(id)} · ${events.length} 条运行日志 · ${steps.length} 条已提交动作 · 只读`,
  );
  for (const event of events) {
    const code = event.code === undefined || !knownCodes.has(event.code) ? '' : ` · ${event.code}`;
    ctx.print(
      `${event.ts} ${event.source}/${event.level}${code}${event.durationMs === undefined ? '' : ` · ${event.durationMs} ms`}`,
    );
  }
  if (steps.length > traceViewLimit) ctx.print(`仅展示最后 ${traceViewLimit} 步。`);
  for (const step of steps.slice(-traceViewLimit)) ctx.print(stepLine(step));
}

function printEvidence(ctx: ChatContext, refs: readonly EvidenceRef[]): void {
  for (const ref of refs.slice(0, traceViewLimit)) {
    const fields = [
      ref.traceId === undefined ? undefined : `Trace ${noticeLabel(ref.traceId)}`,
      ref.stepId === undefined ? undefined : `步骤 ${noticeLabel(ref.stepId)}`,
      ref.seq === undefined ? undefined : `#${ref.seq}`,
      ref.frameSha256 === undefined ? undefined : `sha256:${ref.frameSha256}`,
      ref.feedbackId === undefined ? undefined : `反馈 ${noticeLabel(ref.feedbackId)}`,
    ];
    ctx.print(`证据定位：${fields.filter((field) => field !== undefined).join(' · ')}`);
  }
  if (refs.length > traceViewLimit) ctx.print(`仅展示前 ${traceViewLimit} 个证据定位。`);
}

export async function showCandidates(ctx: ChatContext, id: string | undefined): Promise<void> {
  const store = new CandidateStore(ctx.dataRoot);
  if (id === undefined) {
    await fenceCandidateRecords(ctx.dataRoot);
    const candidates = await store.list();
    if (candidates.length === 0) ctx.print('没有候选。');
    for (const candidate of candidates) {
      ctx.print(
        `${noticeLabel(candidate.candidateId)} · ${candidate.status} · ${noticeLabel(candidate.proposed.id)}@${candidate.proposed.version} · ${candidate.blockerCount} 项发布阻塞`,
      );
    }
    return;
  }
  await localArtifact(ctx.dataRoot, ['candidates', id, 'candidate.json'], 'file');
  await localArtifact(ctx.dataRoot, ['candidates', id, 'audit.jsonl'], 'file');
  const record = await store.get(id);
  ctx.print(
    `${noticeLabel(id)} · ${record.candidateType === 'skill' ? 'Skill' : 'Workflow'} · ${record.status} · 只读`,
  );
  if (record.contentHash !== undefined) ctx.print(`内容 sha256:${record.contentHash}`);
  for (const blocker of record.publishBlockers) ctx.print(`发布阻塞：${blocker.code}`);
  printEvidence(ctx, record.evidenceRefs ?? record.evidence);
  for (const entry of (await store.audit(id)).slice(-traceViewLimit))
    ctx.print(`${entry.at} · ${entry.action} · ${entry.status}`);
}

export async function showAssets(ctx: ChatContext, id: string | undefined): Promise<void> {
  await localArtifact(ctx.dataRoot, ['index', 'versions.json'], 'file');
  const store = new AssetStore(ctx.dataRoot);
  if (id === undefined) {
    for (const asset of await localDirectories(ctx.dataRoot, ['assets'])) {
      await localArtifact(ctx.dataRoot, ['assets', asset, 'CURRENT'], 'file');
      for (const version of await localDirectories(ctx.dataRoot, ['assets', asset])) {
        await localArtifact(ctx.dataRoot, ['assets', asset, version, 'meta.json'], 'file');
      }
    }
    const assets = await store.list();
    if (assets.length === 0) ctx.print('没有资产。');
    for (const asset of assets)
      ctx.print(
        `${noticeLabel(asset.id)} · ${asset.kind} · ${asset.versions.length} 个版本 · 当前 ${asset.currentVersion === undefined ? '无' : noticeLabel(asset.currentVersion)}`,
      );
    return;
  }
  await localArtifact(ctx.dataRoot, ['assets', id, 'CURRENT'], 'file');
  for (const version of await localDirectories(ctx.dataRoot, ['assets', id])) {
    await localArtifact(ctx.dataRoot, ['assets', id, version, 'meta.json'], 'file');
  }
  const versions = await store.versions(id);
  const pointer = await store.readPointer(id);
  for (const version of versions) {
    ctx.print(
      `${noticeLabel(id)}@${version.version} · ${version.status}${pointer?.currentVersion === version.version ? ' · CURRENT' : ''} · sha256:${version.contentHash}`,
    );
  }
}

async function runBudget(dataRoot: string, runId: string): Promise<ActivityBudget | undefined> {
  const file = await localArtifact(dataRoot, ['runs', runId, BUDGET_FILE], 'file');
  if (file === undefined) return undefined;
  if (file.bytes > traceBytesLimit)
    throw new CapyAgentError(ERROR.LOG_FILE_TOO_LARGE, '用量记录超过 16 MiB 读取上限');
  const parsed = activityBudgetSchema.safeParse(
    parseJson(await readFile(file.path, 'utf8'), '用量记录损坏'),
  );
  if (!parsed.success || (parsed.data.runId !== undefined && parsed.data.runId !== runId)) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, '用量记录身份不匹配');
  }
  return parsed.data;
}

export async function showActivity(ctx: ChatContext): Promise<void> {
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  const until = new Date(from);
  until.setDate(until.getDate() + 1);
  const start = from.getTime();
  const end = until.getTime();
  const runs = new Map<string, 'done' | 'failed' | 'stopped' | 'unknown'>();
  if (await localArtifact(ctx.dataRoot, ['work', 'sessions.json'], 'file')) {
    for (const session of await new WorkSessionStore(ctx.dataRoot).list()) {
      for (const run of session.runs) {
        const started = Date.parse(run.startedAt);
        if (started < start || started >= end) continue;
        runs.set(
          run.runId,
          run.terminal === 'Done'
            ? 'done'
            : run.terminal === 'Aborted'
              ? 'stopped'
              : run.terminal !== undefined
                ? 'failed'
                : 'unknown',
        );
      }
    }
  }
  const schedule = (await readOperationsScheduleHistory(ctx.dataRoot)).filter(
    ({ startedAt }) => startedAt >= start && startedAt < end,
  );
  for (const entry of schedule) {
    if (entry.runId === undefined || entry.terminal === undefined) continue;
    runs.set(
      entry.runId,
      entry.outcome === 'succeeded' ? 'done' : entry.outcome === 'stopped' ? 'stopped' : 'failed',
    );
  }
  let tokens = 0;
  let subtotal = 0;
  let ledgerAttempts = 0;
  let journalCalls = 0;
  let tokensUnknown = false;
  let costUnknown = false;
  const budgets = new Map<string, ActivityBudget>();
  for (const id of await localDirectories(ctx.dataRoot, ['runs'])) {
    const budget = await runBudget(ctx.dataRoot, id);
    if (budget === undefined || budget.startedAt < start || budget.startedAt >= end) continue;
    if (!runs.has(id)) runs.set(id, 'unknown');
    budgets.set(id, budget);
  }
  for (const id of runs.keys()) {
    const budget = budgets.get(id);
    if (budget !== undefined) {
      const { snapshot } = budget;
      tokens += snapshot.tokensUsed;
      subtotal += snapshot.knownSubtotal;
      ledgerAttempts += snapshot.attempts;
      tokensUnknown ||= snapshot.unknownTokenAttempts > 0;
      costUnknown ||= snapshot.costUsed === null;
      continue;
    }
    const trace = await traceJournal(ctx.dataRoot, id);
    if (trace === undefined || runs.get(id) === 'unknown') {
      tokensUnknown = true;
      costUnknown = true;
    }
    if (trace === undefined) continue;
    const count = (record: ModelCallRecord): void => {
      journalCalls += 1;
      tokens +=
        record.usage.inputTokens +
        record.usage.outputTokens +
        (record.usage.cacheReadTokens ?? 0) +
        (record.usage.cacheWriteTokens ?? 0);
      if (record.cost == null) costUnknown = true;
      else subtotal += record.cost;
    };
    await readTrace(trace.path, count);
  }
  const outcomes = [...runs.values()];
  ctx.print(
    `今日（本地时区）${runs.size} 次运行 · 成功 ${outcomes.filter((value) => value === 'done').length} · 失败 ${outcomes.filter((value) => value === 'failed').length} · 停止 ${outcomes.filter((value) => value === 'stopped').length} · 终态未知 ${outcomes.filter((value) => value === 'unknown').length}`,
  );
  ctx.print(
    `模型发送：账本尝试 ${ledgerAttempts} · 旧日志调用 ${journalCalls} · token ${tokens}${tokensUnknown ? '（已记账部分）' : ''} · 费用 ${costUnknown ? '未知，已知小计 ' : ''}USD ${subtotal.toFixed(6)}`,
  );
  ctx.print(
    `调度：${schedule.length} 次触发记录（含 ${schedule.filter(({ outcome }) => outcome === 'blocked').length} 次阻止）`,
  );
}
