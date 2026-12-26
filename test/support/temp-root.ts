import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

/**
 * Temporary test roots whose cleanup closes registered resources first.
 *
 * Node test `after` hooks run in registration order, so the usual pattern
 * "tempRoot registers rm, then the test registers store.close()" deletes the
 * directory while SQLite files are still open. POSIX allows unlinking open
 * files; Windows fails with EBUSY. Registering closers against the root lets
 * the single cleanup hook close everything (in reverse order) before rm.
 */
const closersByRoot = new Map<string, Array<() => void | Promise<void>>>();

export async function tempRoot(t: TestContext, prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const closers: Array<() => void | Promise<void>> = [];
  closersByRoot.set(root, closers);
  t.after(async () => {
    closersByRoot.delete(root);
    for (const close of closers.reverse()) {
      await close();
    }
    // maxRetries covers transient Windows locks (antivirus/indexer, a child
    // process still exiting) after the real closers have run.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return root;
}

/** Close `close` before the temp root that owns it is removed. */
export function closeBeforeCleanup(root: string, close: () => void | Promise<void>): void {
  const closers = closersByRoot.get(root);
  if (closers === undefined) {
    throw new Error(`closeBeforeCleanup: ${root} was not created by tempRoot`);
  }
  closers.push(close);
}
