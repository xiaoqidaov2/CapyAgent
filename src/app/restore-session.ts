import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { RunMode, TerminalState } from '../contracts/common.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { HistoryLayer } from '../contracts/model.js';
import type {
  BudgetSnapshot,
  PendingSideEffect,
  RunCheckpoint,
  WorkspaceContext,
} from '../contracts/run.js';
import type { WorkflowRef } from '../contracts/workflow.js';
import { AttemptLedger, projectBudgetSnapshot } from '../core/loop/attempt-ledger.js';
import { sha256, stableStringify } from '../core/loop/integrity.js';
import {
  deriveHistoryLayerWithProvenance,
  type HistorySummarySource,
} from '../core/session/history.js';
import type { WorkSession } from '../core/session/work-session.js';
import { WorkSessionStore } from '../core/session/work-session.js';
import {
  type ActionJournalEntry,
  FileActionJournal,
  FileCheckpointStore,
  pendingJournalActions,
  provablyNotSentActions,
  readTraceTail,
  repairTraceTail,
  type TraceTail,
} from '../core/trace/checkpoint.js';
import { isRecord } from '../core/trace/json.js';
import { assertCheckpointResumable, pendingSideEffectsOf } from '../core/trace/resume.js';
import { resolveDefaultDataRoot } from './migrate-data.js';

/** T16 durable session restore (GUI/Work) from disk session, checkpoint, Trace and action journal. */

export const RESUME_VIEW_SCHEMA_VERSION = 1 as const;

export type RestoreSource = 'gui' | 'work';

export type RestoreBlockedReason =
  | 'session_invalid'
  | 'session_missing'
  | 'run_missing'
  | 'checkpoint_missing'
  | 'checkpoint_invalid'
  | 'journal_invalid'
  | 'pending_side_effect'
  | 'action_outcome_unknown'
  | 'trace_invalid'
  | 'trace_mismatch'
  | 'ledger_invalid'
  | 'workspace_mismatch';

export type RestoreSessionOptions = {
  dataRoot?: string;
  clock?: { now(): number };
  workspace?: WorkspaceContext;
  probe?: { run(args: { workspace: WorkspaceContext; signal: AbortSignal }): Promise<void> };
  signal?: AbortSignal;
};

export type ResumeView = {
  readonly schemaVersion: typeof RESUME_VIEW_SCHEMA_VERSION;
  readonly sessionId: string;
  readonly runId: string;
  readonly source?: RestoreSource;
  readonly mode?: RunMode;
  readonly status: 'ready' | 'blocked' | 'terminal' | 'missing';
  readonly available: boolean;
  readonly readOnly: boolean;
  readonly resumedFrom?: number;
  readonly checkpoint?: RunCheckpoint;
  readonly traceSeq?: number;
  readonly traceIntegrity?: { seq: number; bytes: number; sha256: string; tornBytes: number };
  readonly tailRepaired: boolean;
  readonly workflowRef?: WorkflowRef;
  readonly budget?: BudgetSnapshot;
  readonly ledgerSpend?: BudgetSnapshot;
  readonly restoredSpend?: BudgetSnapshot;
  readonly pendingSideEffects: readonly PendingSideEffect[];
  readonly pendingActions: readonly ActionJournalEntry[];
  readonly recoveredNotSent: readonly ActionJournalEntry[];
  readonly blockedReason?: RestoreBlockedReason;
  readonly detail?: string;
  readonly terminal?: TerminalState;
  readonly terminalReason?: string;
  readonly items: readonly unknown[];
  readonly history?: HistoryLayer;
  readonly summarySource?: HistorySummarySource;
  readonly requiresProbe: boolean;
  readonly discarded: { readonly leases: true; readonly handles: true; readonly approvals: true };
  readonly checkpointPreserved: boolean;
  readonly sessionUpdatedAt?: string;
};

type StoredRun = {
  runId: string;
  mode?: RunMode;
  startedAt?: string;
  terminal?: TerminalState;
  reportRef?: string;
};

type StoredRunExtras = {
  startedAt?: string;
  goalText?: string;
  resumedFrom?: number;
  terminated?: {
    terminal?: TerminalState;
    reason?: string;
    tracePath?: string;
    budget?: BudgetSnapshot;
    endedAt?: string;
  };
};

type StoredSession = {
  sessionId: string;
  title?: string;
  mode?: RunMode;
  createdAt?: string;
  updatedAt?: string;
  items: readonly unknown[];
  runs: readonly StoredRun[];
  runExtras: Record<string, StoredRunExtras>;
};

const DISCARDED = { leases: true, handles: true, approvals: true } as const;
const TERMINALS: readonly TerminalState[] = ['Done', 'Failed', 'Aborted', 'BudgetExhausted'];
const MODES: readonly RunMode[] = ['explore', 'record', 'rerun', 'replay', 'work'];

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function terminalOf(value: unknown): TerminalState | undefined {
  return TERMINALS.find((terminal) => terminal === value);
}

function modeOf(value: unknown): RunMode | undefined {
  return MODES.find((mode) => mode === value);
}

function parseRun(raw: unknown): StoredRun | undefined {
  if (!isRecord(raw)) return undefined;
  const runId = stringOf(raw.runId);
  if (runId === undefined) return undefined;
  const mode = modeOf(raw.mode);
  const terminal = terminalOf(raw.terminal);
  const startedAt = stringOf(raw.startedAt);
  const reportRef = stringOf(raw.reportRef);
  return {
    runId,
    ...(mode === undefined ? {} : { mode }),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(reportRef === undefined ? {} : { reportRef }),
  };
}

function parseExtras(extra: unknown): StoredRunExtras {
  if (!isRecord(extra)) return {};
  const startedAt = stringOf(extra.startedAt);
  const goalText = stringOf(extra.goalText);
  const terminatedRaw = isRecord(extra.terminated) ? extra.terminated : undefined;
  const terminated = (() => {
    if (terminatedRaw === undefined) return undefined;
    const terminal = terminalOf(terminatedRaw.terminal);
    const reason = stringOf(terminatedRaw.reason);
    const tracePath = stringOf(terminatedRaw.tracePath);
    const endedAt = stringOf(terminatedRaw.endedAt);
    if (
      terminal === undefined &&
      reason === undefined &&
      tracePath === undefined &&
      endedAt === undefined
    ) {
      return undefined;
    }
    return {
      ...(terminal === undefined ? {} : { terminal }),
      ...(reason === undefined ? {} : { reason }),
      ...(tracePath === undefined ? {} : { tracePath }),
      ...(endedAt === undefined ? {} : { endedAt }),
    };
  })();
  return {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(goalText === undefined ? {} : { goalText }),
    ...(typeof extra.resumedFrom === 'number' ? { resumedFrom: extra.resumedFrom } : {}),
    ...(terminated === undefined ? {} : { terminated }),
  };
}

async function readStoredSessions(
  dataRoot: string,
): Promise<{ gui: StoredSession[]; work: WorkSession[] }> {
  const guiFile = path.join(dataRoot, 'gui', 'sessions.json');
  const gui: StoredSession[] = [];
  let text: string | undefined;
  try {
    text = await readFile(guiFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (text !== undefined) {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.sessions)) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `GUI session file ${guiFile} has an unsupported shape or version`,
      );
    }
    for (const entry of raw.sessions) {
      if (!isRecord(entry) || typeof entry.sessionId !== 'string' || !Array.isArray(entry.items)) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `GUI session entry in ${guiFile} is malformed`,
        );
      }
      const runsRaw = Array.isArray(entry.runs) ? entry.runs : [];
      const runs = runsRaw.map(parseRun).filter((run): run is StoredRun => run !== undefined);
      const runExtras: Record<string, StoredRunExtras> = {};
      if (isRecord(entry.runExtras)) {
        for (const [runId, extra] of Object.entries(entry.runExtras)) {
          runExtras[runId] = parseExtras(extra);
        }
      }
      const mode = modeOf(entry.mode);
      const title = stringOf(entry.title);
      const createdAt = stringOf(entry.createdAt);
      const updatedAt = stringOf(entry.updatedAt);
      gui.push({
        sessionId: entry.sessionId,
        ...(title === undefined ? {} : { title }),
        ...(mode === undefined ? {} : { mode }),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(updatedAt === undefined ? {} : { updatedAt }),
        items: entry.items,
        runs,
        runExtras,
      });
    }
  }
  const workStore = new WorkSessionStore(dataRoot);
  const work = await workStore.list();
  return { gui, work };
}

async function fileExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

async function historyOf(session: StoredSession | WorkSession): Promise<{
  history?: HistoryLayer;
  summarySource?: HistorySummarySource;
}> {
  try {
    const derived = await deriveHistoryLayerWithProvenance({
      session: {
        items: session.items as readonly {
          kind: string;
          itemId?: string;
          text?: string;
          runId?: string;
          terminal?: TerminalState;
          summary?: string;
          at?: string;
        }[],
        runExtras: session.runExtras as Readonly<
          Record<string, { terminated?: { tracePath?: string } }>
        >,
      },
    });
    return {
      history: derived.layer,
      ...(derived.summarySource === undefined ? {} : { summarySource: derived.summarySource }),
    };
  } catch {
    return {};
  }
}

function baseView(
  sessionId: string,
  runId: string,
  items: readonly unknown[],
  readOnly: boolean,
): ResumeView {
  return {
    schemaVersion: RESUME_VIEW_SCHEMA_VERSION,
    sessionId,
    runId,
    status: readOnly ? 'blocked' : 'ready',
    available: false,
    readOnly,
    tailRepaired: false,
    pendingSideEffects: [],
    pendingActions: [],
    recoveredNotSent: [],
    items,
    requiresProbe: true,
    discarded: DISCARDED,
    checkpointPreserved: false,
  };
}

/**
 * Restore one persisted session run from disk and classify its resume state.
 *
 * Reads stored GUI/Work session data, the newest checkpoint, the committed
 * Trace prefix and the durable action journal. A corrupt checkpoint or an
 * unresolved external effect produces a read-only view and preserves the
 * original files: callers may display history/pending items but must not
 * dispatch or rewrite. A ready view still requires a fresh identity,
 * capability probe, leases and approvals; old handles are never reused.
 */
export async function restoreSession(
  sessionId: string,
  runId: string,
  options: RestoreSessionOptions = {},
): Promise<ResumeView> {
  const dataRoot = path.resolve(options.dataRoot ?? resolveDefaultDataRoot());
  let stored: { gui: StoredSession[]; work: WorkSession[] };
  try {
    stored = await readStoredSessions(dataRoot);
  } catch (error) {
    return {
      ...baseView(sessionId, runId, [], true),
      blockedReason: 'session_invalid',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  type Found =
    | {
        source: 'gui';
        session: StoredSession;
        run: StoredRun | undefined;
        mode: RunMode | undefined;
        extras: StoredRunExtras | undefined;
      }
    | {
        source: 'work';
        session: WorkSession;
        run: WorkSession['runs'][number] | undefined;
        mode: RunMode;
        extras: StoredRunExtras | undefined;
      };
  const candidates: Found[] = [];
  const guiSession = stored.gui.find((entry) => entry.sessionId === sessionId);
  if (guiSession !== undefined) {
    const run = guiSession.runs.find((entry) => entry.runId === runId);
    const extras = guiSession.runExtras[runId];
    if (run !== undefined || extras !== undefined) {
      candidates.push({
        source: 'gui',
        session: guiSession,
        run,
        mode: run?.mode ?? guiSession.mode,
        extras,
      });
    }
  }
  const workSession = stored.work.find((entry) => entry.sessionId === sessionId);
  if (workSession !== undefined) {
    const run = workSession.runs.find((entry) => entry.runId === runId);
    const extras = workSession.runExtras[runId];
    if (run !== undefined || extras !== undefined) {
      const normalized: StoredRunExtras | undefined =
        extras === undefined
          ? undefined
          : {
              startedAt: extras.startedAt,
              ...(extras.terminated?.tracePath === undefined
                ? {}
                : { terminated: { tracePath: extras.terminated.tracePath } }),
            };
      candidates.push({
        source: 'work',
        session: workSession,
        run,
        mode: 'work',
        extras: normalized,
      });
    }
  }
  const found = candidates.find((entry) => entry.source === 'gui') ?? candidates[0];
  if (found === undefined) {
    const sessionExists = guiSession !== undefined || workSession !== undefined;
    return {
      ...baseView(sessionId, runId, [], true),
      blockedReason: sessionExists ? 'run_missing' : 'session_missing',
      status: 'missing',
    };
  }

  const items = found.session.items;
  const terminal = found.extras?.terminated?.terminal ?? found.run?.terminal;
  const terminalReason = found.extras?.terminated?.reason;
  const history = await historyOf(found.session);
  if (terminal !== undefined) {
    return {
      ...baseView(sessionId, runId, items, true),
      source: found.source,
      ...(found.mode === undefined ? {} : { mode: found.mode }),
      status: 'terminal',
      terminal,
      ...(terminalReason === undefined ? {} : { terminalReason }),
      ...(found.extras?.terminated?.budget === undefined
        ? {}
        : { budget: found.extras.terminated.budget }),
      ...(found.session.updatedAt === undefined
        ? {}
        : { sessionUpdatedAt: found.session.updatedAt }),
      ...history,
    };
  }

  const base = {
    ...baseView(sessionId, runId, items, true),
    source: found.source,
    ...(found.mode === undefined ? {} : { mode: found.mode }),
    ...(found.session.updatedAt === undefined ? {} : { sessionUpdatedAt: found.session.updatedAt }),
    ...history,
  };

  let checkpoint: RunCheckpoint | null;
  try {
    checkpoint = await new FileCheckpointStore(dataRoot).read(runId);
  } catch (error) {
    return {
      ...base,
      blockedReason: 'checkpoint_invalid',
      checkpointPreserved: true,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (checkpoint === null) {
    return { ...base, blockedReason: 'checkpoint_missing' };
  }

  const pendingSideEffects = pendingSideEffectsOf(checkpoint);
  const withCheckpoint = {
    ...base,
    checkpoint,
    ...(checkpoint.workflowRef === undefined ? {} : { workflowRef: checkpoint.workflowRef }),
    budget: checkpoint.budget,
    pendingSideEffects,
  };
  const journal = new FileActionJournal(dataRoot);
  let entries: ActionJournalEntry[];
  try {
    entries = await journal.read(runId);
  } catch (error) {
    return {
      ...withCheckpoint,
      checkpointPreserved: true,
      blockedReason: 'journal_invalid',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const pendingActions = pendingJournalActions(entries);
  const recoveredNotSent = provablyNotSentActions(entries);

  const tracePath = path.join(dataRoot, 'traces', runId, 'trace.jsonl');
  let tail: TraceTail;
  try {
    tail = await readTraceTail(tracePath);
  } catch (error) {
    return {
      ...withCheckpoint,
      pendingActions,
      recoveredNotSent,
      blockedReason: 'trace_invalid',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const traceView = { traceSeq: tail.seq, traceIntegrity: tail };

  try {
    assertCheckpointResumable(checkpoint, {
      ...(found.mode === undefined ? {} : { mode: found.mode }),
      ...(checkpoint.workflowRef === undefined ? {} : { workflowRef: checkpoint.workflowRef }),
      traceSeq: tail.seq,
      traceIntegrity: { seq: tail.seq, bytes: tail.bytes, sha256: tail.sha256 },
      pendingActions: entries,
    });
  } catch (error) {
    if (error instanceof CapyAgentError) {
      const actionBlocked = error.code === ERROR.RUN_RESUME_BLOCKED && pendingActions.length > 0;
      const sideEffectBlocked =
        error.code === ERROR.RUN_RESUME_BLOCKED && pendingSideEffects.length > 0;
      const traceMismatch =
        error.code === ERROR.STORE_CHECKSUM_MISMATCH && /trace/i.test(error.message);
      return {
        ...withCheckpoint,
        ...traceView,
        pendingActions,
        recoveredNotSent,
        blockedReason: actionBlocked
          ? 'action_outcome_unknown'
          : sideEffectBlocked
            ? 'pending_side_effect'
            : traceMismatch
              ? 'trace_mismatch'
              : 'checkpoint_invalid',
        detail: error.message,
      };
    }
    throw error;
  }

  if (found.mode === 'work' && options.workspace !== undefined) {
    const digest = sha256(stableStringify(options.workspace));
    if (checkpoint.envFingerprint !== digest) {
      return {
        ...withCheckpoint,
        ...traceView,
        pendingActions,
        recoveredNotSent,
        blockedReason: 'workspace_mismatch',
        detail: `workspace digest ${digest} does not match checkpoint ${checkpoint.envFingerprint}`,
      };
    }
    if (options.probe !== undefined) {
      try {
        await options.probe.run({
          workspace: options.workspace,
          signal: options.signal ?? new AbortController().signal,
        });
      } catch (error) {
        return {
          ...withCheckpoint,
          ...traceView,
          pendingActions,
          recoveredNotSent,
          blockedReason: 'workspace_mismatch',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  let ledgerSpend: BudgetSnapshot | undefined;
  const runDir = path.join(dataRoot, 'runs', runId);
  const hasLedger =
    (await fileExists(path.join(runDir, 'budget.json'))) ||
    (await fileExists(path.join(runDir, 'attempts.jsonl')));
  if (hasLedger) {
    try {
      const ledger = await AttemptLedger.open({
        runDir,
        clock: options.clock ?? { now: () => Date.now() },
        runId,
      });
      ledgerSpend = projectBudgetSnapshot(await ledger.snapshot());
    } catch (error) {
      return {
        ...withCheckpoint,
        ...traceView,
        pendingActions,
        recoveredNotSent,
        blockedReason: 'ledger_invalid',
        checkpointPreserved: true,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  let tailRepaired = false;
  if (tail.tornBytes > 0) {
    try {
      tailRepaired = await repairTraceTail(tracePath);
    } catch (error) {
      return {
        ...withCheckpoint,
        ...traceView,
        pendingActions,
        recoveredNotSent,
        blockedReason: 'trace_invalid',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  if (recoveredNotSent.length > 0) {
    const now = new Date((options.clock ?? { now: () => Date.now() }).now()).toISOString();
    for (const action of recoveredNotSent) {
      try {
        await journal.recordDispatch(runId, action.actionId, 'not_sent', {
          recordedAt: now,
          detail: 'recovered_intent_before_dispatch',
        });
      } catch {
        // Deterministic on every read: an intent-only record is still provably not sent.
      }
    }
  }
  const spend = ledgerSpend ?? checkpoint.budget;
  return {
    ...base,
    ...traceView,
    checkpoint,
    ...(checkpoint.workflowRef === undefined ? {} : { workflowRef: checkpoint.workflowRef }),
    status: 'ready',
    available: true,
    readOnly: false,
    resumedFrom: checkpoint.traceSeq,
    budget: checkpoint.budget,
    ledgerSpend: spend,
    restoredSpend: spend,
    pendingSideEffects,
    pendingActions,
    recoveredNotSent,
    tailRepaired,
    requiresProbe: true,
    discarded: DISCARDED,
  };
}

/** List stored sessions (GUI + Work) for restart/restore UI; read-only. */
export async function listStoredSessions(
  options: { dataRoot?: string } = {},
): Promise<
  { sessionId: string; title?: string; mode?: RunMode; updatedAt?: string; source: RestoreSource }[]
> {
  const dataRoot = path.resolve(options.dataRoot ?? resolveDefaultDataRoot());
  const stored = await readStoredSessions(dataRoot);
  const rows: {
    sessionId: string;
    title?: string;
    mode?: RunMode;
    updatedAt?: string;
    source: RestoreSource;
  }[] = [];
  for (const session of stored.gui) {
    rows.push({
      sessionId: session.sessionId,
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.mode === undefined ? {} : { mode: session.mode }),
      ...(session.updatedAt === undefined ? {} : { updatedAt: session.updatedAt }),
      source: 'gui',
    });
  }
  for (const session of stored.work) {
    rows.push({
      sessionId: session.sessionId,
      title: session.title,
      mode: 'work',
      updatedAt: session.updatedAt,
      source: 'work',
    });
  }
  return rows.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
}
