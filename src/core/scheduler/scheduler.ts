/**
 * 本地定时调度（TRD §9.7、LY-13）。
 *
 * 职责边界：
 *   - 只消费 `RunController`，不碰 `core/loop` 内部，也不直接操作设备；
 *   - 到点触发前先让控制器取锁；锁被占时后到者收到 `RUN_ALREADY_ACTIVE` 并留历史；
 *   - 含 `dangerous` 或不允许无人值守步骤的 Workflow 一律不启动，并在入队/触发记录里留证；
 *   - 所有“现在几点”都来自注入的 `Clock`，不读系统时钟。
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import type { TerminalState } from '../../contracts/common.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../../contracts/errors.js';
import type { Notice, ScheduleSummary } from '../../contracts/ipc.js';
import type { RunRequest } from '../../contracts/run.js';
import type { WorkflowStep } from '../../contracts/workflow.js';
import type {
  ControlledTask,
  RunController,
  RunControlState,
  RunHandle,
} from '../loop/controller.js';
import type { LoopResult, LoopRunOptions } from '../loop/loop.js';
import { type CronSpec, nextCronOccurrence, parseCron } from './cron.js';
import {
  ScheduleHistory,
  type ScheduleHistoryEntry,
  type ScheduleOutcome,
  type ScheduleTrigger,
} from './history.js';

export type SchedulerClock = { now(): number };

export type MissedPolicy = 'skip' | 'run_once' | 'fail';

/** 调度只关心步骤的副作用与无人值守资格，因此接受任意 Workflow 的 steps。 */
export type ScheduledWorkflow = { readonly steps: readonly WorkflowStep[] };

type ScheduleTiming = {
  readonly id: string;
  readonly name: string;
  /** 五段式 cron（分 时 日 月 周）。 */
  readonly cron: string;
  /** 显式 IANA 时区；例如 `Asia/Hong_Kong`。 */
  readonly timeZone: string;
  /** 传给 `RunController` 的选项；`signal` 与 `runId` 由调度器补。 */
  readonly runOptions?: Omit<LoopRunOptions, 'signal' | 'runId'>;
  readonly enabled?: boolean;
  /** 应用离线错过计划时间后的处理；默认 `skip`。 */
  readonly missedPolicy?: MissedPolicy;
};

export type ScheduleJob = ScheduleTiming & {
  readonly workflow: ScheduledWorkflow;
  readonly request: RunRequest;
  readonly state: RunControlState;
};

/** The task must resolve its pinned workflow and check unattended eligibility at dispatch. */
export type DeferredScheduleJob = ScheduleTiming & { readonly task: ControlledTask };

export type SchedulerOptions = {
  readonly controller: RunController;
  readonly clock: SchedulerClock;
  readonly history?: ScheduleHistory;
  /** 迟到多少毫秒以上算“错过”；默认 60 000。 */
  readonly missedGraceMs?: number;
  /** 持久认领存储；缺省为内存认领（同一进程内也不重复触发同一计划时间）。 */
  readonly claims?: Pick<ScheduleClaims, 'claim'>;
  /** 持久认领 JSONL 路径；与 `claims` 二选一。 */
  readonly claimFile?: string;
  /** 重启后启动前核对未决副作用；返回 true 时阻断本次触发。 */
  readonly pendingSideEffects?: (scheduleId: string) => boolean;
  /** Opt in to storing sanitized terminal details and classifying preflight rejection. */
  readonly resultDetail?: (reason: string) => string;
  readonly isBlockedError?: (code: ErrorCode) => boolean;
  readonly onRecord?: (entry: ScheduleHistoryEntry) => void;
};

export type ScheduleClaim = {
  readonly schemaVersion: 1;
  readonly scheduleId: string;
  readonly scheduledAt: number;
  readonly trigger: ScheduleTrigger;
  readonly runId: string;
  readonly claimedAt: number;
};

export type TriggerResult = {
  readonly scheduleId: string;
  readonly trigger: ScheduleTrigger;
  readonly scheduledFor: number;
  readonly started: boolean;
  readonly runId?: string;
  readonly outcome?: 'running' | 'missed' | 'blocked';
  readonly errorCode?: ErrorCode;
};

type Entry = {
  readonly job: ScheduleJob | DeferredScheduleJob;
  readonly spec: CronSpec;
  readonly enabled: boolean;
  nextRunAt: number;
};

const DEFAULT_MISSED_GRACE_MS = 60_000;
const CLAIM_LOCK_TIMEOUT_MS = 5_000;
const CLAIM_LOCK_STALE_MS = 30_000;

function sleepSync(ms: number): void {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * Durable schedule trigger claims (`scheduleId + scheduledAt`). A claim is
 * appended and fsynced under a small cross-process lock before the run starts,
 * so a restart or concurrent tick cannot launch the same scheduled occurrence
 * twice. Corrupt/torn claim lines are skipped rather than aborting recovery.
 */
export class ScheduleClaims {
  readonly filePath: string | undefined;
  private readonly claims = new Map<string, ScheduleClaim>();

  constructor(options: { readonly filePath?: string } = {}) {
    this.filePath = options.filePath === undefined ? undefined : path.resolve(options.filePath);
    if (this.filePath !== undefined) this.load();
  }

  get size(): number {
    return this.claims.size;
  }

  list(): readonly ScheduleClaim[] {
    return [...this.claims.values()];
  }

  has(scheduleId: string, scheduledAt: number): boolean {
    return this.claims.has(claimKey(scheduleId, scheduledAt));
  }

  claim(input: {
    readonly scheduleId: string;
    readonly scheduledAt: number;
    readonly trigger: ScheduleTrigger;
    readonly runId: string;
    readonly claimedAt: number;
  }): { readonly claimed: boolean; readonly existing?: ScheduleClaim } {
    const key = claimKey(input.scheduleId, input.scheduledAt);
    if (this.filePath === undefined) {
      const existing = this.claims.get(key);
      if (existing !== undefined) return { claimed: false, existing };
      const record: ScheduleClaim = {
        schemaVersion: 1,
        scheduleId: input.scheduleId,
        scheduledAt: input.scheduledAt,
        trigger: input.trigger,
        runId: input.runId,
        claimedAt: input.claimedAt,
      };
      this.claims.set(key, record);
      return { claimed: true };
    }

    return withSyncLock(this.filePath, () => {
      this.reloadUnlocked();
      const existing = this.claims.get(key);
      if (existing !== undefined) return { claimed: false, existing };
      const record: ScheduleClaim = {
        schemaVersion: 1,
        scheduleId: input.scheduleId,
        scheduledAt: input.scheduledAt,
        trigger: input.trigger,
        runId: input.runId,
        claimedAt: input.claimedAt,
      };
      mkdirSync(path.dirname(this.filePath as string), { recursive: true });
      const fd = openSync(this.filePath as string, 'a');
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.claims.set(key, record);
      return { claimed: true };
    });
  }

  private load(): void {
    if (this.filePath === undefined) return;
    try {
      this.reloadUnlocked();
    } catch {
      // A missing or unreadable claim file starts empty; launching is still
      // gated by the in-memory claim written before the next start.
    }
  }

  private reloadUnlocked(): void {
    if (this.filePath === undefined) return;
    if (!existsSync(this.filePath)) return;
    let text: string;
    try {
      text = readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof raw !== 'object' || raw === null) continue;
      const record = raw as Partial<ScheduleClaim>;
      if (
        record.schemaVersion !== 1 ||
        typeof record.scheduleId !== 'string' ||
        typeof record.scheduledAt !== 'number' ||
        (record.trigger !== 'scheduled' && record.trigger !== 'manual') ||
        typeof record.runId !== 'string' ||
        typeof record.claimedAt !== 'number'
      ) {
        continue;
      }
      this.claims.set(claimKey(record.scheduleId, record.scheduledAt), record as ScheduleClaim);
    }
  }
}

function claimKey(scheduleId: string, scheduledAt: number): string {
  return `${scheduleId}:${scheduledAt}`;
}

function withSyncLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + CLAIM_LOCK_TIMEOUT_MS;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
      fsyncSync(fd);
    } catch (error) {
      if (
        typeof error !== 'object' ||
        error === null ||
        !('code' in error) ||
        error.code !== 'EEXIST'
      ) {
        throw error;
      }
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number; at?: number };
        stale =
          (typeof info.pid === 'number' && !pidAlive(info.pid)) ||
          (typeof info.at === 'number' && Date.now() - info.at > CLAIM_LOCK_STALE_MS);
      } catch {
        stale = true;
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another process released/reclaimed it first.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'schedule claim lock timeout', {
          detail: 'lock_timeout',
        });
      }
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      // Best-effort release; stale locks are reclaimed by age/pid checks.
    }
  }
}

export class Scheduler {
  private readonly entries = new Map<string, Entry>();
  private readonly controller: RunController;
  private readonly clock: SchedulerClock;
  private readonly history: ScheduleHistory;
  private readonly missedGraceMs: number;
  private readonly claims: Pick<ScheduleClaims, 'claim'>;
  private readonly pendingSideEffects: ((scheduleId: string) => boolean) | undefined;
  private readonly resultDetail: SchedulerOptions['resultDetail'];
  private readonly isBlockedError: SchedulerOptions['isBlockedError'];
  private readonly onRecord: SchedulerOptions['onRecord'];

  constructor(options: SchedulerOptions) {
    this.controller = options.controller;
    this.clock = options.clock;
    this.history = options.history ?? new ScheduleHistory();
    this.missedGraceMs = options.missedGraceMs ?? DEFAULT_MISSED_GRACE_MS;
    this.claims =
      options.claims ??
      new ScheduleClaims(options.claimFile === undefined ? {} : { filePath: options.claimFile });
    this.pendingSideEffects = options.pendingSideEffects;
    this.resultDetail = options.resultDetail;
    this.isBlockedError = options.isBlockedError;
    this.onRecord = options.onRecord;
    if (!Number.isFinite(this.missedGraceMs) || this.missedGraceMs < 0) {
      throw new RangeError(
        `missedGraceMs must be a non-negative number, got ${this.missedGraceMs}`,
      );
    }
  }

  get historyLog(): ScheduleHistory {
    return this.history;
  }

  get claimsLog(): Pick<ScheduleClaims, 'claim'> {
    return this.claims;
  }

  /** 加入任务并立即算出下一次触发；重复 id 或非法 cron/时区直接拒绝。 */
  add(job: ScheduleJob | DeferredScheduleJob): ScheduleSummary {
    if (this.entries.has(job.id)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `schedule already exists: ${job.id}`);
    }
    const spec = parseCron(job.cron);
    const nextRunAt = nextCronOccurrence(spec, job.timeZone, this.clock.now());
    this.entries.set(job.id, {
      job,
      spec,
      enabled: job.enabled ?? true,
      nextRunAt,
    });
    return this.summaryOf(job.id);
  }

  remove(id: string): boolean {
    return this.entries.delete(id);
  }

  /** 按下次触发时间排序；`lastResult` 取自历史中最新的那次尝试。 */
  list(): readonly ScheduleSummary[] {
    return [...this.entries.keys()]
      .map((id) => this.summaryOf(id))
      .sort((left, right) => (left.nextRunAt ?? '').localeCompare(right.nextRunAt ?? ''));
  }

  /** 已到期且启用的任务，按计划时间正序；不改变调度状态。 */
  dueAt(now: number): readonly (ScheduleJob | DeferredScheduleJob)[] {
    return [...this.entries.values()]
      .filter((entry) => entry.enabled && entry.nextRunAt <= now)
      .sort((left, right) => left.nextRunAt - right.nextRunAt)
      .map((entry) => entry.job);
  }

  /** 从 `now` 起算的下一次触发（纯计算，不受 tick 已推进的状态影响）。 */
  nextRunAt(id: string, now: number): number {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    return nextCronOccurrence(entry.spec, entry.job.timeZone, now);
  }

  /**
   * 触发所有到期任务。每个任务先推进下一次触发，再尝试启动，避免一次失败后每个 tick
   * 都重试同一分钟。锁冲突不排队：写历史并返回拒绝，其余到期任务继续处理。
   */
  tick(now: number): readonly TriggerResult[] {
    const due = [...this.entries.values()]
      .filter((entry) => entry.enabled && entry.nextRunAt <= now)
      .sort((left, right) => left.nextRunAt - right.nextRunAt);

    const results: TriggerResult[] = [];
    for (const entry of due) {
      const scheduledFor = entry.nextRunAt;
      entry.nextRunAt = nextCronOccurrence(entry.spec, entry.job.timeZone, now);
      results.push(this.launch(entry, 'scheduled', now, scheduledFor));
    }
    return results;
  }

  /** 手动“立即运行”也走同一把锁，因此与定时触发天然互斥。 */
  runNow(id: string): TriggerResult {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    const now = this.clock.now();
    return this.launch(entry, 'manual', now, now);
  }

  private launch(
    entry: Entry,
    trigger: ScheduleTrigger,
    startedAt: number,
    scheduledFor: number,
  ): TriggerResult {
    const violation =
      'workflow' in entry.job ? findUnattendedViolation(entry.job.workflow.steps) : undefined;
    if (violation !== undefined) {
      const record = this.record(entry, {
        trigger,
        startedAt,
        scheduledFor,
        endedAt: startedAt,
        outcome: 'blocked',
        errorCode: ERROR.AUTHORIZATION_REQUIRED,
        detail: violation,
      });
      this.notify(
        'error',
        `定时任务「${entry.job.name}」未启动：${violation}`,
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.resultOf(record);
    }

    if (trigger === 'scheduled' && startedAt - scheduledFor > this.missedGraceMs) {
      const policy = entry.job.missedPolicy ?? 'skip';
      if (policy !== 'run_once') {
        const errorCode = policy === 'fail' ? ERROR.SCHED_MISSED_POLICY_REJECTED : undefined;
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: policy === 'fail' ? 'failed' : 'missed',
          ...(errorCode === undefined ? {} : { errorCode }),
          detail: `missed by ${startedAt - scheduledFor}ms`,
        });
        if (errorCode !== undefined) {
          this.notify(
            'warning',
            `定时任务「${entry.job.name}」错过计划时间，按 missedPolicy=fail 记为失败`,
            errorCode,
          );
        }
        return this.resultOf(record);
      }
      // run_once：补跑一次，随后照常推进到 now 之后的下一次。
    }

    if (this.pendingSideEffects?.(entry.job.id) === true) {
      const record = this.record(entry, {
        trigger,
        startedAt,
        scheduledFor,
        endedAt: startedAt,
        outcome: 'blocked',
        errorCode: ERROR.AUTHORIZATION_REQUIRED,
        detail: 'pending_side_effect_unreconciled',
      });
      this.notify(
        'error',
        `定时任务「${entry.job.name}」未启动：存在未核对的副作用`,
        ERROR.AUTHORIZATION_REQUIRED,
      );
      return this.resultOf(record);
    }

    const runId = `${entry.job.id}-${startedAt.toString(36)}`;
    if (trigger === 'scheduled') {
      let claimed: { readonly claimed: boolean; readonly existing?: ScheduleClaim };
      try {
        claimed = this.claims.claim({
          scheduleId: entry.job.id,
          scheduledAt: scheduledFor,
          trigger,
          runId,
          claimedAt: startedAt,
        });
      } catch (error) {
        const code = error instanceof CapyAgentError ? error.code : ERROR.STORE_ATOMIC_WRITE_FAILED;
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: 'blocked',
          errorCode: code,
          detail: 'scheduled_claim_write_failed',
        });
        this.notify('error', `定时任务「${entry.job.name}」未启动：无法持久化触发认领`, code);
        return this.resultOf(record);
      }
      if (!claimed.claimed) {
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: 'blocked',
          errorCode: ERROR.SCHED_LOCK_CONFLICT,
          detail: 'scheduled_claim_exists',
        });
        this.notify(
          'warning',
          `定时任务「${entry.job.name}」同一计划时间已触发过，跳过重复触发`,
          ERROR.SCHED_LOCK_CONFLICT,
        );
        return this.resultOf(record);
      }
    }

    const abort = new AbortController();
    let handle: RunHandle;
    try {
      const options = { ...entry.job.runOptions, runId, signal: abort.signal };
      handle =
        'task' in entry.job
          ? this.controller.startTask({ options, task: entry.job.task })
          : this.controller.start({ options, request: entry.job.request, state: entry.job.state });
    } catch (error) {
      if (error instanceof CapyAgentError && error.code === ERROR.RUN_ALREADY_ACTIVE) {
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: startedAt,
          outcome: 'blocked',
          errorCode: ERROR.RUN_ALREADY_ACTIVE,
          detail: 'run controller already has an active run',
        });
        this.notify(
          'warning',
          `定时任务「${entry.job.name}」未启动：已有运行在继续`,
          ERROR.RUN_ALREADY_ACTIVE,
        );
        return this.resultOf(record);
      }
      throw error;
    }

    void handle.done.then(
      (result) => {
        this.finish(entry, runId, trigger, startedAt, scheduledFor, result);
      },
      (error: unknown) => {
        const code = error instanceof CapyAgentError ? error.code : undefined;
        const message = error instanceof Error ? error.message : String(error);
        const cancelled =
          'task' in entry.job && error instanceof Error && error.name === 'AbortError';
        const record = this.record(entry, {
          trigger,
          startedAt,
          scheduledFor,
          endedAt: Math.max(startedAt, this.clock.now()),
          runId,
          outcome: cancelled
            ? 'stopped'
            : code !== undefined && this.isBlockedError?.(code)
              ? 'blocked'
              : 'failed',
          ...(code === undefined ? {} : { errorCode: code }),
          detail: this.resultDetail?.(message) ?? message,
        });
        if (!cancelled) this.notifyFailure(entry, record);
      },
    );

    return {
      scheduleId: entry.job.id,
      trigger,
      scheduledFor,
      started: true,
      runId,
      outcome: 'running',
    };
  }

  private finish(
    entry: Entry,
    runId: string,
    trigger: ScheduleTrigger,
    startedAt: number,
    scheduledFor: number,
    result: LoopResult,
  ): void {
    const record = this.record(entry, {
      trigger,
      startedAt,
      scheduledFor,
      endedAt: Math.max(startedAt, this.clock.now()),
      runId,
      outcome:
        result.terminal === 'Failed' &&
        result.errorCode !== undefined &&
        this.isBlockedError?.(result.errorCode)
          ? 'blocked'
          : outcomeOf(result.terminal),
      terminal: result.terminal,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(this.resultDetail === undefined || result.reason === undefined
        ? {}
        : { detail: this.resultDetail(result.reason) }),
    });
    if (record.outcome === 'failed') {
      this.notifyFailure(entry, record);
    }
  }

  private record(
    entry: Entry,
    fields: {
      readonly trigger: ScheduleTrigger;
      readonly startedAt: number;
      readonly scheduledFor: number;
      readonly endedAt: number;
      readonly outcome: ScheduleOutcome;
      readonly runId?: string;
      readonly terminal?: TerminalState;
      readonly errorCode?: ErrorCode;
      readonly detail?: string;
    },
  ): ScheduleHistoryEntry {
    const record = this.history.record({
      scheduleId: entry.job.id,
      trigger: fields.trigger,
      scheduledFor: fields.scheduledFor,
      startedAt: fields.startedAt,
      endedAt: fields.endedAt,
      outcome: fields.outcome,
      ...(fields.runId === undefined ? {} : { runId: fields.runId }),
      ...(fields.terminal === undefined ? {} : { terminal: fields.terminal }),
      ...(fields.errorCode === undefined ? {} : { errorCode: fields.errorCode }),
      ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    });
    this.onRecord?.(record);
    return record;
  }

  private resultOf(record: ScheduleHistoryEntry): TriggerResult {
    return {
      scheduleId: record.scheduleId,
      trigger: record.trigger,
      scheduledFor: record.scheduledFor,
      started: false,
      ...(record.runId === undefined ? {} : { runId: record.runId }),
      outcome: record.outcome === 'missed' ? 'missed' : 'blocked',
      ...(record.errorCode === undefined ? {} : { errorCode: record.errorCode }),
    };
  }

  private notifyFailure(entry: Entry, record: ScheduleHistoryEntry): void {
    const suffix = record.errorCode === undefined ? '' : `（${record.errorCode}）`;
    this.notify(
      'error',
      `定时任务「${entry.job.name}」执行失败：${record.terminal ?? 'Failed'}${suffix}`,
      record.errorCode,
    );
  }

  private notify(severity: Notice['severity'], text: string, code: ErrorCode | undefined): void {
    this.history.notify(code === undefined ? { severity, text } : { severity, code, text });
  }

  private summaryOf(id: string): ScheduleSummary {
    const entry = this.entries.get(id);
    if (entry === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown schedule: ${id}`);
    }
    const outcome = this.history.lastOutcome(id);
    const lastResult = outcome === undefined ? undefined : summaryOutcome(outcome);
    return {
      scheduleId: entry.job.id,
      name: entry.job.name,
      enabled: entry.enabled,
      nextRunAt: new Date(entry.nextRunAt).toISOString(),
      ...(lastResult === undefined ? {} : { lastResult }),
    };
  }
}

/** 递归查找不允许无人值守执行的步骤（含 failureHandler 子树）。 */
export function findUnattendedViolation(
  steps: readonly WorkflowStep[],
  includeContainers = false,
): string | undefined {
  for (const step of steps) {
    if (step.sideEffect === 'dangerous') {
      return `步骤 ${step.stepId} 的副作用为 dangerous`;
    }
    if (!step.unattendedAllowed) {
      return `步骤 ${step.stepId} 不允许无人值守`;
    }
    const nested =
      step.failureHandler === undefined
        ? undefined
        : findUnattendedViolation(step.failureHandler, includeContainers);
    if (nested !== undefined) return nested;
    if (!includeContainers) continue;
    if (step.action.kind === 'repeat') {
      const violation = findUnattendedViolation(step.action.body, includeContainers);
      if (violation !== undefined) return violation;
    } else if (step.action.kind === 'branch') {
      for (const branch of step.action.cases) {
        const violation = findUnattendedViolation(branch.steps, includeContainers);
        if (violation !== undefined) return violation;
      }
    }
  }
  return undefined;
}

function outcomeOf(terminal: TerminalState): ScheduleOutcome {
  switch (terminal) {
    case 'Done':
      return 'succeeded';
    case 'Aborted':
      return 'stopped';
    case 'Failed':
    case 'BudgetExhausted':
      return 'failed';
  }
}

function summaryOutcome(outcome: ScheduleOutcome): 'succeeded' | 'failed' | 'stopped' | 'missed' {
  if (outcome === 'blocked') return 'failed';
  return outcome;
}
