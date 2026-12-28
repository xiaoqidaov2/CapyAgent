import { fileURLToPath } from 'node:url';
import { createNodeForkTransport, WorkerPool, type WorkerPoolOptions } from '../app/worker-pool.js';

/**
 * CLI-side worker wiring (0.2.0, T19).
 *
 * The CLI uses a Node child-process fork over IPC to run the same trusted
 * `worker-entry.js` the GUI starts through Electron `utilityProcess`. Only the
 * transport differs; admission, grants and root usage accounting stay in
 * `WorkerPool` on the main process side.
 */

export const CLI_WORKER_ENTRY_PATH = fileURLToPath(
  new URL('../app/worker-entry.js', import.meta.url),
);

export type CliWorkerPoolOptions = Omit<WorkerPoolOptions, 'processFactory' | 'workerEntryPath'> & {
  readonly workerEntryPath?: string;
};

export function resolveCliWorkerEntryPath(): string {
  return CLI_WORKER_ENTRY_PATH;
}

export function createCliWorkerPool(options: CliWorkerPoolOptions): WorkerPool {
  const { workerEntryPath, ...rest } = options;
  return new WorkerPool({
    ...rest,
    workerEntryPath: workerEntryPath ?? CLI_WORKER_ENTRY_PATH,
    processFactory: createNodeForkTransport,
  });
}
