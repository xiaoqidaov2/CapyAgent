import path from 'node:path';
import process from 'node:process';
import type { EvidenceRef } from '../contracts/common.js';
import { ERROR } from '../contracts/errors.js';
import {
  type WorkerBootstrap,
  type WorkerChildMessage,
  type WorkerDecision,
  type WorkerEffectResult,
  type WorkerHistoryEntry,
  type WorkerParentMessage,
  type WorkerRpcRequest,
  type WorkerRpcResponse,
  workerDecisionSchema,
  workerEffectResultSchema,
  workerParentMessageSchema,
  workerResultSchema,
} from '../contracts/worker.js';

/**
 * Trusted subagent entry (0.2.0, T19).
 *
 * The same file runs under Node fork (CLI) and Electron utilityProcess (GUI).
 * It holds no model credentials, device handles, root permissions or prior
 * approvals: every decision and effect is requested from the parent host
 * broker over schema-validated IPC. The bootstrap carries only the derived
 * grant, task and isolated working directory.
 */

const WORKER_IPC_SEND_TIMEOUT_MS = 30_000;

export type WorkerEntryChannel = {
  send(message: WorkerChildMessage): Promise<void>;
  onMessage(handler: (raw: unknown) => void): void;
  onDisconnect(handler: () => void): void;
  exit(code: number): void;
  readonly pid: number;
};

type ParentPortLike = {
  postMessage(message: unknown): void;
  on(event: string, listener: (value: unknown) => void): void;
  close?(): void;
};

class WorkerRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorkerRpcError';
    this.code = code;
  }
}

class WorkerCancelledError extends Error {
  constructor() {
    super('worker cancelled');
    this.name = 'WorkerCancelledError';
  }
}

function createProcessChannel(): WorkerEntryChannel {
  const port = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
  if (port !== undefined) {
    return {
      pid: process.pid,
      send: async (message) => {
        port.postMessage(message);
      },
      onMessage: (handler) => {
        port.on('message', (event) => {
          if (typeof event === 'object' && event !== null && 'data' in event) {
            handler((event as { data: unknown }).data);
          } else {
            handler(event);
          }
        });
      },
      onDisconnect: (handler) => {
        port.on('close', () => handler());
      },
      exit: (code) => {
        process.exit(code);
      },
    };
  }
  return {
    pid: process.pid,
    send: (message) =>
      new Promise<void>((resolve, reject) => {
        if (typeof process.send !== 'function' || !process.connected) {
          reject(new Error('worker IPC channel is not connected'));
          return;
        }
        process.send(message, (error) => {
          if (error !== null && error !== undefined) reject(error);
          else resolve();
        });
      }),
    onMessage: (handler) => {
      process.on('message', (message) => handler(message));
    },
    onDisconnect: (handler) => {
      process.on('disconnect', handler);
    },
    exit: (code) => {
      process.exit(code);
    },
  };
}

function mergeEvidence(left: readonly EvidenceRef[], right: readonly EvidenceRef[]): EvidenceRef[] {
  const seen = new Set<string>();
  const merged: EvidenceRef[] = [];
  for (const ref of [...left, ...right]) {
    const key = JSON.stringify(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}

function mergeStrings(left: readonly string[], right: readonly string[]): string[] {
  const seen = new Set(left);
  const merged = [...left];
  for (const value of right) {
    if (seen.has(value)) continue;
    seen.add(value);
    merged.push(value);
  }
  return merged;
}

type PendingRpc = {
  readonly method: 'task.decide' | 'effect.execute';
  resolve(value: WorkerDecision | WorkerEffectResult): void;
  reject(error: Error): void;
  readonly sendTimer: NodeJS.Timeout;
};

export async function runWorkerEntry(
  options: { channel?: WorkerEntryChannel; exitProcessOnFinish?: boolean } = {},
): Promise<number> {
  const channel = options.channel ?? createProcessChannel();
  let cancelled = false;
  const {
    promise: bootstrapPromise,
    resolve: bootstrapResolve,
    reject: bootstrapReject,
  } = Promise.withResolvers<WorkerBootstrap>();
  bootstrapPromise.catch(() => undefined);
  const pending = new Map<string, PendingRpc>();
  let rpcSeq = 0;
  let ready = false;
  let runtimeHandler: ((message: WorkerParentMessage) => void) | undefined;

  const failPending = (error: Error): void => {
    for (const [requestId, entry] of pending) {
      pending.delete(requestId);
      clearTimeout(entry.sendTimer);
      entry.reject(error);
    }
  };

  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    failPending(new WorkerCancelledError());
    if (!ready) bootstrapReject(new WorkerCancelledError());
  };

  channel.onMessage((raw) => {
    const parsed = workerParentMessageSchema.safeParse(raw);
    if (!parsed.success) {
      if (!ready) bootstrapReject(new Error('invalid bootstrap message'));
      failPending(new WorkerRpcError(ERROR.CONTRACT_VALIDATION_FAILED, 'invalid parent message'));
      return;
    }
    const message = parsed.data;
    if (!ready) {
      if (message.type === 'worker.bootstrap') {
        bootstrapResolve(message);
      } else if (message.type === 'worker.cancel') {
        cancel();
      } else {
        bootstrapReject(new Error('worker expected bootstrap first'));
      }
      return;
    }
    runtimeHandler?.(message);
  });
  channel.onDisconnect(() => {
    cancel();
  });

  let bootstrap: WorkerBootstrap;
  try {
    bootstrap = await bootstrapPromise;
  } catch (error) {
    if (cancelled) return 0;
    throw error;
  }
  ready = true;
  const { worker } = bootstrap;

  runtimeHandler = (message: WorkerParentMessage): void => {
    if (message.type === 'worker.cancel') {
      cancel();
      return;
    }
    if (message.type !== 'worker.rpc.response') return;
    const entry = pending.get(message.requestId);
    if (entry === undefined) return;
    pending.delete(message.requestId);
    clearTimeout(entry.sendTimer);
    const response: WorkerRpcResponse = message;
    if (!response.ok) {
      entry.reject(new WorkerRpcError(response.code, response.message));
      return;
    }
    if (response.method !== entry.method) {
      entry.reject(
        new WorkerRpcError(ERROR.IPC_RESPONSE_INVALID, 'worker RPC response method mismatch'),
      );
      return;
    }
    entry.resolve(response.result);
  };

  const request = (
    method: 'task.decide' | 'effect.execute',
    payload: WorkerRpcRequest['payload'],
  ): Promise<WorkerDecision | WorkerEffectResult> => {
    const requestId = `worker-rpc-${++rpcSeq}`;
    const { promise, resolve, reject } = Promise.withResolvers<
      WorkerDecision | WorkerEffectResult
    >();
    const sendTimer = setTimeout(() => {
      if (!pending.delete(requestId)) return;
      reject(new WorkerRpcError('worker_ipc_send_timeout', 'worker IPC send did not complete'));
    }, WORKER_IPC_SEND_TIMEOUT_MS);
    sendTimer.unref?.();
    pending.set(requestId, { method, resolve, reject, sendTimer });
    const outgoing: WorkerRpcRequest =
      method === 'task.decide'
        ? {
            type: 'worker.rpc',
            requestId,
            method: 'task.decide',
            payload: payload as Extract<WorkerRpcRequest, { method: 'task.decide' }>['payload'],
          }
        : {
            type: 'worker.rpc',
            requestId,
            method: 'effect.execute',
            payload: payload as Extract<WorkerRpcRequest, { method: 'effect.execute' }>['payload'],
          };
    // Broker operations have their own I/O timeouts and may wait for authorization.
    void channel.send(outgoing).then(
      () => clearTimeout(sendTimer),
      (error: unknown) => {
        if (!pending.delete(requestId)) return;
        clearTimeout(sendTimer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
    return promise;
  };

  let evidenceRefs: EvidenceRef[] = [];
  let attemptIds: string[] = [];
  let unresolved: string[] = [];
  const history: WorkerHistoryEntry[] = [];

  try {
    await channel.send({ type: 'worker.ready', agentId: worker.agentId, pid: channel.pid });
    for (let step = 1; ; step += 1) {
      if (cancelled) return 0;
      const decision = workerDecisionSchema.parse(await request('task.decide', { step, history }));
      if (cancelled) return 0;
      if (decision.kind === 'done') {
        const result = workerResultSchema.parse({
          agentId: worker.agentId,
          status: 'completed',
          summary: decision.summary,
          evidenceRefs: mergeEvidence(evidenceRefs, decision.evidenceRefs),
          attemptIds,
          unresolved: mergeStrings(unresolved, decision.unresolved),
        });
        await channel.send({ type: 'worker.result', result });
        return 0;
      }
      const effectResult = workerEffectResultSchema.parse(
        await request('effect.execute', { step, effect: decision.effect }),
      );
      if (cancelled) return 0;
      evidenceRefs = mergeEvidence(evidenceRefs, effectResult.evidenceRefs);
      attemptIds = mergeStrings(attemptIds, effectResult.attemptIds);
      if (!effectResult.ok) {
        unresolved = mergeStrings(unresolved, [
          effectResult.errorCode ?? `effect_failed:${decision.effect.kind}`,
        ]);
      }
      history.push({
        step,
        effectId: decision.effect.id,
        ok: effectResult.ok,
        summary: effectResult.summary ?? '',
        evidenceRefs: effectResult.evidenceRefs,
        attemptIds: effectResult.attemptIds,
      });
      await channel.send({
        type: 'worker.progress',
        agentId: worker.agentId,
        step,
        summary: effectResult.summary ?? '',
        evidenceRefs,
        attemptIds,
      });
    }
  } catch (error) {
    if (cancelled || error instanceof WorkerCancelledError) return 0;
    const code = error instanceof WorkerRpcError ? error.code : 'worker_entry_error';
    const message = error instanceof Error ? error.message : String(error);
    const result = workerResultSchema.parse({
      agentId: worker.agentId,
      status: 'failed',
      summary: `${code}: ${message}`,
      evidenceRefs,
      attemptIds,
      unresolved: mergeStrings(unresolved, [code]),
    });
    try {
      await channel.send({ type: 'worker.result', result });
    } catch {
      // parent is gone
    }
    return 0;
  } finally {
    for (const entry of pending.values()) clearTimeout(entry.sendTimer);
    pending.clear();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function main(): Promise<void> {
  const channel = createProcessChannel();
  let code = 1;
  try {
    code = await runWorkerEntry({ channel });
  } catch (error) {
    try {
      await channel.send({
        type: 'worker.error',
        agentId: 'unknown',
        code: ERROR.CONTRACT_VALIDATION_FAILED,
        message: error instanceof Error ? error.message : String(error),
      });
    } catch {
      // parent is gone
    }
  }
  await delay(20);
  channel.exit(code);
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && /worker-entry\.(?:js|ts)$/.test(path.resolve(invokedPath))) {
  void main();
}

export { main as workerEntryMain };
