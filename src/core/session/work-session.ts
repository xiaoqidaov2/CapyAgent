import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { TerminalState } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { isErrnoCode, mutate, writeFileAtomic } from '../trace/fs-utils.js';

/**
 * The CLI's work-session record (TRD §3.9A rule 9): each run is one round of the
 * same session, stored so the next round can derive history from it.
 *
 * It mirrors the GUI session shape (`items` / `runExtras`) without depending on
 * the main process; the GUI keeps its own `sessions.json`.
 */

export const WORK_SESSION_SCHEMA_VERSION = 1;

/** Start one round: a `user_goal` item opens it; history is derived up to this id. */
export function beginWorkRound(
  session: WorkSession,
  args: { goal: string; itemId: string; at: string },
): WorkSession {
  return {
    ...session,
    items: [
      ...session.items,
      { kind: 'user_goal', itemId: args.itemId, text: args.goal, at: args.at },
    ],
    updatedAt: args.at,
  };
}

/**
 * Close one round: append the conclusion and the Trace pointer history reads.
 *
 * Idempotent by `runId`: a retry after a failed/duplicated save reuses the
 * first conclusion and terminal, so RF5 never produces a second terminal item
 * or run record.
 */
export function finishWorkRound(
  session: WorkSession,
  args: {
    runId: string;
    startedAt: string;
    terminal: TerminalState;
    summary: string;
    tracePath?: string;
    endedAt: string;
  },
): WorkSession {
  const existingConclusion = session.items.find(
    (item): item is Extract<WorkSessionItem, { kind: 'agent_conclusion' }> =>
      item.kind === 'agent_conclusion' && item.runId === args.runId,
  );
  if (existingConclusion !== undefined) return session;
  const existingRun = session.runs.find((run) => run.runId === args.runId);
  const terminal = existingRun?.terminal ?? args.terminal;
  const tracePath = existingRun?.tracePath ?? args.tracePath;
  const runs =
    existingRun === undefined
      ? [
          ...session.runs,
          {
            runId: args.runId,
            startedAt: args.startedAt,
            terminal,
            ...(tracePath === undefined ? {} : { tracePath }),
          },
        ]
      : session.runs.map((run) =>
          run.runId === args.runId && run.terminal === undefined
            ? { ...run, terminal, ...(tracePath === undefined ? {} : { tracePath }) }
            : run,
        );
  const priorExtras = session.runExtras[args.runId];
  return {
    ...session,
    items: [
      ...session.items,
      {
        kind: 'agent_conclusion',
        itemId: `work-concl-${args.runId}`,
        runId: args.runId,
        terminal,
        summary: args.summary,
        at: args.endedAt,
      },
    ],
    runs,
    runExtras: {
      ...session.runExtras,
      [args.runId]: {
        ...(priorExtras ?? { startedAt: args.startedAt }),
        ...(tracePath === undefined ? {} : { terminated: { tracePath } }),
      },
    },
    updatedAt: args.endedAt,
  };
}

export type WorkSessionItem =
  | { kind: 'user_goal'; itemId: string; text: string; at: string }
  | {
      kind: 'agent_conclusion';
      itemId: string;
      runId: string;
      terminal: TerminalState;
      summary: string;
      at: string;
    }
  | {
      kind: 'system_notice';
      itemId: string;
      severity: 'info' | 'warning' | 'error';
      text: string;
      at: string;
    };

export type WorkSessionRun = {
  runId: string;
  startedAt: string;
  terminal?: TerminalState;
  tracePath?: string;
};

export type WorkSessionRunExtras = {
  startedAt: string;
  /** The round's Trace location; history evidence derives from it. */
  terminated?: { tracePath?: string };
};

export type WorkSession = {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  items: WorkSessionItem[];
  runs: WorkSessionRun[];
  runExtras: Record<string, WorkSessionRunExtras>;
};

type WorkSessionsFile = {
  schemaVersion: typeof WORK_SESSION_SCHEMA_VERSION;
  updatedAt: string;
  sessions: WorkSession[];
};

export class WorkSessionStore {
  readonly filePath: string;

  constructor(dataRoot: string) {
    this.filePath = path.join(path.resolve(dataRoot), 'work', 'sessions.json');
  }

  /** Every stored session, newest update first. Missing file means empty. */
  async list(): Promise<WorkSession[]> {
    const sessions = await this.loadAll();
    return [...sessions].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  /** One session by id, or `undefined` when the file or the session is absent. */
  async load(sessionId: string): Promise<WorkSession | undefined> {
    const sessions = await this.loadAll();
    return sessions.find((session) => session.sessionId === sessionId);
  }

  /**
   * Insert or replace one session, preserving the others. Serialized per file
   * and written through the atomic temp+fsync+rename protocol: a crash leaves
   * either the previous complete document or the new one.
   */
  async save(session: WorkSession): Promise<void> {
    await mutate(this.filePath, async () => {
      const sessions = await this.loadAll();
      const index = sessions.findIndex((entry) => entry.sessionId === session.sessionId);
      if (index >= 0) sessions[index] = session;
      else sessions.push(session);
      await this.writeAll(sessions, session.updatedAt);
    });
  }

  /**
   * Read-modify-write under the per-file lock, so concurrent rounds cannot
   * drop each other's updates. The updater receives the current session (or
   * `undefined` when it does not exist yet).
   */
  async update(
    sessionId: string,
    updater: (current: WorkSession | undefined) => WorkSession,
  ): Promise<WorkSession> {
    return mutate(this.filePath, async () => {
      const sessions = await this.loadAll();
      const index = sessions.findIndex((entry) => entry.sessionId === sessionId);
      const current = index >= 0 ? sessions[index] : undefined;
      const next = updater(current);
      if (index >= 0) sessions[index] = next;
      else sessions.push(next);
      await this.writeAll(sessions, next.updatedAt);
      return next;
    });
  }

  private async writeAll(sessions: readonly WorkSession[], updatedAt: string): Promise<void> {
    const file: WorkSessionsFile = {
      schemaVersion: WORK_SESSION_SCHEMA_VERSION,
      updatedAt,
      sessions: [...sessions],
    };
    await mkdir(path.dirname(this.filePath), { recursive: true });
    await writeFileAtomic(this.filePath, `${JSON.stringify(file, null, 2)}\n`);
  }

  private async loadAll(): Promise<WorkSession[]> {
    let text: string;
    try {
      text = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `work session file ${this.filePath} is not valid JSON`,
        { cause },
      );
    }
    if (
      typeof raw !== 'object' ||
      raw === null ||
      (raw as WorkSessionsFile).schemaVersion !== WORK_SESSION_SCHEMA_VERSION ||
      !Array.isArray((raw as WorkSessionsFile).sessions)
    ) {
      throw new CapyAgentError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `work session file ${this.filePath} has an unsupported shape or version`,
      );
    }
    return (raw as WorkSessionsFile).sessions;
  }
}
