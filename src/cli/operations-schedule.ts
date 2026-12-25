import { randomUUID } from 'node:crypto';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { type LocalSchedule, scheduleSchema } from '../contracts/cli-state.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { RunController } from '../core/loop/controller.js';
import type { LoopResult } from '../core/loop/loop.js';
import { nextCronOccurrence, parseCron } from '../core/scheduler/cron.js';
import { ScheduleHistory, type ScheduleHistoryEntry } from '../core/scheduler/history.js';
import { type ScheduleClaim, type ScheduleClaims, Scheduler } from '../core/scheduler/scheduler.js';
import { isErrnoCode } from '../core/trace/fs-utils.js';
import type { ChatContext } from './chat-context.js';
import {
  commandOptions,
  localArtifact,
  noticeLabel,
  safeOperationText,
  usage,
} from './operations-common.js';
import {
  assertUnattendedWorkflow,
  currentWorkflow,
  type OperationsExecute,
  operationParams,
  operationTarget,
} from './operations-replay.js';

const directory = ['linux-cli', 'schedule'];

async function workspaceFact(root: string): Promise<{ root: string; identity: string }> {
  try {
    const canonical = await realpath(root);
    const info = await stat(canonical, { bigint: true });
    if (info.isDirectory()) return { root: canonical, identity: `${info.dev}:${info.ino}` };
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT') && !isErrnoCode(error, 'ENOTDIR')) throw error;
  }
  throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '定时任务的工作区已消失或不是目录');
}

async function scheduleDirectory(dataRoot: string, create: boolean): Promise<string | undefined> {
  const existing = await localArtifact(dataRoot, directory, 'directory');
  if (existing !== undefined || !create) return existing?.path;
  await mkdir(path.resolve(dataRoot, ...directory), { recursive: true, mode: 0o700 });
  return (await localArtifact(dataRoot, directory, 'directory'))?.path;
}

async function scheduleFile(root: string, file: string): Promise<string> {
  for (const name of [file, `${file}-journal`, `${file}-shm`, `${file}-wal`]) {
    await localArtifact(root, [name], 'file');
  }
  return path.join(root, file);
}

async function openStore(root: string, write: boolean): Promise<DatabaseSync | undefined> {
  const file = await scheduleFile(root, 'jobs.sqlite');
  if (!write && (await localArtifact(root, ['jobs.sqlite'], 'file')) === undefined)
    return undefined;
  const database = new DatabaseSync(file, { readOnly: !write });
  try {
    database.exec('PRAGMA busy_timeout=1000');
    if (write) {
      database.exec(`
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, document TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending (id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS claims (
          schedule_id TEXT NOT NULL, scheduled_at INTEGER NOT NULL, trigger TEXT NOT NULL,
          run_id TEXT NOT NULL, claimed_at INTEGER NOT NULL, PRIMARY KEY (schedule_id, scheduled_at)
        );
      `);
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

function schedules(database: DatabaseSync): LocalSchedule[] {
  return database
    .prepare('SELECT document FROM jobs ORDER BY id')
    .all()
    .map(({ document }) => {
      if (typeof document !== 'string')
        throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, '本地调度记录损坏');
      return scheduleSchema.parse(JSON.parse(document));
    });
}

function durableClaims(db: DatabaseSync): Pick<ScheduleClaims, 'claim'> {
  const claim = db.prepare(
    'INSERT INTO claims VALUES (?, ?, ?, ?, ?) ON CONFLICT(schedule_id, scheduled_at) DO NOTHING',
  );
  const previous = db.prepare(
    'SELECT run_id, trigger, claimed_at FROM claims WHERE schedule_id = ? AND scheduled_at = ?',
  );
  return {
    claim: ({ scheduleId, scheduledAt, trigger, runId, claimedAt }) => {
      const result = claim.run(scheduleId, scheduledAt, trigger, runId, claimedAt);
      if (result.changes !== 0) return { claimed: true };
      const row = previous.get(scheduleId, scheduledAt);
      const existing: ScheduleClaim | undefined =
        row === undefined
          ? undefined
          : {
              schemaVersion: 1,
              scheduleId,
              scheduledAt,
              runId: String(row.run_id),
              trigger: row.trigger === 'manual' ? 'manual' : 'scheduled',
              claimedAt: Number(row.claimed_at),
            };
      return { claimed: false, ...(existing === undefined ? {} : { existing }) };
    },
  };
}

async function acquireForeground(root: string): Promise<DatabaseSync> {
  const database = new DatabaseSync(await scheduleFile(root, 'foreground.sqlite'));
  try {
    // One OS-released SQLite write lock; do not reclaim a sleeping/live ticker by age.
    database.exec('BEGIN IMMEDIATE');
    return database;
  } catch (error) {
    database.close();
    if (
      typeof error === 'object' &&
      error !== null &&
      'errcode' in error &&
      (error.errcode === 5 || error.errcode === 6)
    ) {
      throw new CapyAgentError(ERROR.SCHED_LOCK_CONFLICT, '这个数据根已有前台调度进程');
    }
    throw error;
  }
}

async function historyFor(root: string): Promise<ScheduleHistory> {
  await localArtifact(root, ['history.jsonl'], 'file');
  return new ScheduleHistory({ filePath: path.join(root, 'history.jsonl') });
}

function historyLine(entry: ScheduleHistoryEntry): string {
  return `${new Date(entry.scheduledFor).toISOString()} ${noticeLabel(entry.scheduleId)} ${entry.outcome}${entry.runId === undefined ? '' : ` ${noticeLabel(entry.runId)}`}${entry.errorCode === undefined ? '' : ` ${noticeLabel(entry.errorCode)}`}${entry.detail === undefined ? '' : ` · ${safeOperationText(entry.detail)}`}`;
}

export async function readOperationsScheduleHistory(
  dataRoot: string,
): Promise<readonly ScheduleHistoryEntry[]> {
  const root = await scheduleDirectory(dataRoot, false);
  return root === undefined ? [] : (await historyFor(root)).list();
}

const activeTickers = new Map<string, { cancel(id: string): void }>();
const blockedErrors = {
  [ERROR.AUTHORIZATION_REQUIRED]: true,
  [ERROR.WORKFLOW_CHECKPOINT_MISMATCH]: true,
  [ERROR.STORE_VERSION_NOT_FOUND]: true,
  [ERROR.STORE_CHECKSUM_MISMATCH]: true,
  [ERROR.CANDIDATE_INVALID]: true,
  [ERROR.DEVICE_BINDING_MISMATCH]: true,
  [ERROR.DEVICE_WINDOW_NOT_FOUND]: true,
  [ERROR.DEVICE_FOREGROUND_NOT_ALLOWED]: true,
  [ERROR.DEVICE_INPUT_UNAVAILABLE]: true,
  [ERROR.DEVICE_GEOMETRY_UNSUPPORTED]: true,
  [ERROR.ENVIRONMENT_UNSUPPORTED]: true,
};

export async function runScheduleForeground(
  ctx: ChatContext,
  execute: OperationsExecute,
  options: { clock?: { now(): number }; wait?: (signal: AbortSignal) => Promise<void> } = {},
): Promise<void> {
  const root = await scheduleDirectory(ctx.dataRoot, true);
  if (root === undefined)
    throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, '无法打开调度目录');
  const lock = await acquireForeground(root);
  const clock = options.clock ?? { now: Date.now };
  const wait = options.wait ?? ((signal) => delay(1000, undefined, { signal }));
  const controller = new RunController({ clock });
  let activeId: string | undefined;
  let lastRun: Promise<LoopResult> | undefined;
  const stop = (): void => {
    controller.cancel();
  };
  ctx.signal.addEventListener('abort', stop);
  let database: DatabaseSync | undefined;
  try {
    const db = await openStore(root, true);
    database = db;
    if (db === undefined)
      throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, '无法打开调度库');
    const history = await historyFor(root);
    const scheduler = new Scheduler({
      controller,
      clock,
      history,
      claims: durableClaims(db),
      pendingSideEffects: (id) =>
        db.prepare('SELECT 1 AS pending FROM pending WHERE id = ?').get(id) !== undefined,
      resultDetail: safeOperationText,
      isBlockedError: (code) => Object.hasOwn(blockedErrors, code),
      onRecord: (entry) => ctx.print(historyLine(entry)),
    });
    activeTickers.set(root, {
      cancel: (id) => {
        if (activeId === id) controller.cancel();
      },
    });
    const ids = new Set<string>();
    const enabled = db.prepare('SELECT 1 AS enabled FROM jobs WHERE id = ?');
    const markPending = db.prepare(
      'INSERT INTO pending SELECT ?, ? WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ?)',
    );
    const clearPending = db.prepare('DELETE FROM pending WHERE id = ? AND run_id = ?');
    ctx.print('前台调度已启动；不会批准任何提示。Ctrl+C 停止并取消当前运行。');
    while (!ctx.signal.aborted) {
      const rows = schedules(db);
      const currentIds = new Set(rows.map(({ schedule }) => schedule.scheduleId));
      for (const id of ids) {
        if (currentIds.has(id)) continue;
        scheduler.remove(id);
        ids.delete(id);
        if (activeId === id) controller.cancel();
      }
      for (const record of rows) {
        const { schedule, workspaceRoot, workspaceIdentity, target, params } = record;
        const id = schedule.scheduleId;
        if (ids.has(id)) continue;
        scheduler.add({
          id,
          name: schedule.name,
          cron: schedule.cron,
          timeZone: schedule.timeZone,
          task: ({ runId, options: { signal } }) => {
            activeId = id;
            let marked = false;
            const ensureEnabled = (): void => {
              signal.throwIfAborted();
              ctx.signal.throwIfAborted();
              if (enabled.get(id) === undefined)
                throw new DOMException('定时任务已取消', 'AbortError');
            };
            const run = async (): Promise<LoopResult> => {
              ensureEnabled();
              const latest = await currentWorkflow(
                ctx.dataRoot,
                schedule.workflowRef.id,
                target,
                params,
                schedule.workflowRef,
              );
              assertUnattendedWorkflow(latest.workflow);
              const workspace = await workspaceFact(workspaceRoot);
              if (workspace.root !== workspaceRoot || workspace.identity !== workspaceIdentity) {
                throw new CapyAgentError(
                  ERROR.DEVICE_BINDING_MISMATCH,
                  '定时任务的工作区目录身份已变更',
                );
              }
              ensureEnabled();
              const result = await execute(
                {
                  ...ctx,
                  workspaceRoot,
                  sessionId: id,
                  signal,
                  interactive: false,
                  confirm: async () => false,
                },
                {
                  kind: 'workflow',
                  workflow: latest.workflow,
                  workflowRef: latest.workflowRef,
                  params: latest.params,
                  target,
                  runId,
                  unattended: true,
                  beforeDispatch: () => {
                    ensureEnabled();
                    if (marked) return;
                    // A surviving intent is ambiguous even if the bounded history has rotated.
                    if (markPending.run(id, runId, id).changes === 0)
                      throw new DOMException('定时任务已取消', 'AbortError');
                    marked = true;
                  },
                },
              );
              if (
                marked &&
                result.terminal !== 'Aborted' &&
                result.pendingSideEffects.length === 0
              ) {
                clearPending.run(id, runId);
              }
              return result;
            };
            lastRun = run().finally(() => {
              activeId = undefined;
            });
            return lastRun;
          },
        });
        ids.add(id);
      }
      scheduler.tick(clock.now());
      try {
        await wait(ctx.signal);
      } catch (error) {
        if (!ctx.signal.aborted) throw error;
      }
    }
  } finally {
    controller.cancel();
    // Do not release the singleton before the active effect and history settle.
    await lastRun?.catch(() => undefined);
    activeTickers.delete(root);
    ctx.signal.removeEventListener('abort', stop);
    database?.close();
    lock.close();
  }
}

const addUsage =
  '/schedule add <已发布资产> --target <绝对路径> --cron "分 时 日 月 周" --tz <IANA 时区> [--params <JSON>]';

export async function scheduleCommand(
  ctx: ChatContext,
  words: readonly string[],
  execute?: OperationsExecute,
): Promise<void> {
  const [verb = 'list', id, ...args] = words;
  switch (verb) {
    case 'start':
      if (id !== undefined) usage('/schedule start');
      if (execute === undefined)
        throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '此入口没有连接 Linux 复演运行时');
      await runScheduleForeground(ctx, execute);
      return;
    case 'history': {
      if (args.length !== 0) usage('/schedule history [任务 ID]');
      const entries = (await readOperationsScheduleHistory(ctx.dataRoot)).filter(
        (entry) => id === undefined || entry.scheduleId === id,
      );
      if (entries.length === 0) ctx.print('没有调度记录。');
      for (const entry of entries) ctx.print(historyLine(entry));
      return;
    }
    case 'add': {
      if (id === undefined) usage(addUsage);
      const parsed = commandOptions(args, ['--target', '--cron', '--tz', '--params'], addUsage);
      const rawTarget = parsed.get('--target');
      const cron = parsed.get('--cron');
      const timeZone = parsed.get('--tz');
      if (rawTarget === undefined || cron === undefined || timeZone === undefined) usage(addUsage);
      const target = operationTarget(rawTarget);
      const now = Date.now();
      const next = nextCronOccurrence(parseCron(cron), timeZone, now);
      const selection = await currentWorkflow(
        ctx.dataRoot,
        id,
        target,
        operationParams(parsed.get('--params')),
      );
      assertUnattendedWorkflow(selection.workflow);
      const workspace = await workspaceFact(ctx.workspaceRoot);
      const scheduleId = `schedule-${randomUUID()}`;
      const record = scheduleSchema.parse({
        schedule: {
          scheduleId,
          name: id.slice(0, 80),
          cron,
          timeZone,
          goalText: id,
          workflowRef: selection.workflowRef,
          createdAt: new Date(now).toISOString(),
        },
        workspaceRoot: workspace.root,
        workspaceIdentity: workspace.identity,
        target,
        params: selection.params,
      });
      const root = await scheduleDirectory(ctx.dataRoot, true);
      const store = root === undefined ? undefined : await openStore(root, true);
      if (store === undefined)
        throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, '无法打开调度库');
      try {
        store.prepare('INSERT INTO jobs VALUES (?, ?)').run(scheduleId, JSON.stringify(record));
      } finally {
        store.close();
      }
      ctx.print(
        `已添加 ${scheduleId} · ${noticeLabel(id)}@${selection.workflowRef.version} · 下次 ${new Date(next).toISOString()}（须显式启动前台调度）`,
      );
      return;
    }
    case 'list':
    case 'cancel': {
      if (args.length !== 0 || (verb === 'cancel' ? id === undefined : id !== undefined))
        usage('/schedule list | /schedule cancel <任务 ID>');
      const root = await scheduleDirectory(ctx.dataRoot, false);
      const store = root === undefined ? undefined : await openStore(root, verb === 'cancel');
      try {
        if (verb === 'cancel') {
          const removed = store?.prepare('DELETE FROM jobs WHERE id = ?').run(id ?? '').changes;
          if (!removed) throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '找不到定时任务');
          if (root !== undefined && id !== undefined) activeTickers.get(root)?.cancel(id);
          ctx.print(`已取消 ${noticeLabel(id ?? '')}`);
        } else {
          const rows = store === undefined ? [] : schedules(store);
          if (rows.length === 0) ctx.print('没有定时任务。');
          const pending = store?.prepare('SELECT run_id FROM pending WHERE id = ?');
          for (const { schedule } of rows) {
            const next = nextCronOccurrence(
              parseCron(schedule.cron),
              schedule.timeZone,
              Date.now(),
            );
            const previous = pending?.get(schedule.scheduleId)?.run_id;
            const blocked =
              typeof previous === 'string' ? ` · 待核对副作用 ${noticeLabel(previous)}` : '';
            ctx.print(
              `${noticeLabel(schedule.scheduleId)} · ${noticeLabel(schedule.workflowRef.id)}@${schedule.workflowRef.version} · ${schedule.cron} (${noticeLabel(schedule.timeZone)}) · 下次 ${new Date(next).toISOString()}${blocked}`,
            );
          }
        }
      } finally {
        store?.close();
      }
      return;
    }
    default:
      usage('/schedule list | add | cancel | history | start');
  }
}
