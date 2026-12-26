import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeProcessEnv } from '../../contracts/host.js';

// Electron bundles this module into main.js or main/chunks; CLI keeps its native/ layout.
export const x11HelperPath = fileURLToPath(
  new URL(
    process.versions.electron
      ? import.meta.dirname.endsWith('/chunks')
        ? '../../shared/capyagent-x11'
        : '../shared/capyagent-x11'
      : './native/capyagent-x11',
    import.meta.url,
  ),
);
export const X11_OUTPUT_LIMIT = 40 * 1024 * 1024;

export type LinuxEnv = Readonly<Record<string, string | undefined>>;

export type NativeResult = {
  stdout: Buffer<ArrayBuffer>;
  stderr: string;
  code: number | null;
  spawnError: boolean;
  aborted: boolean;
};

export function nativeEnv(source: LinuxEnv, display?: string): Record<string, string> {
  const env = sanitizeProcessEnv(source);
  if (display !== undefined) {
    env.DISPLAY = display;
    if (source.XAUTHORITY !== undefined) env.XAUTHORITY = source.XAUTHORITY;
  }
  return env;
}

/** Terminate cooperatively first so a helper holding inputs can release them. */
export function startNative(
  exe: string,
  args: readonly string[],
  options: {
    env: Record<string, string>;
    signal?: AbortSignal | undefined;
    timeoutMs: number;
    limit: number;
    stdin?: Uint8Array;
    stream?: (chunk: Buffer) => void;
  },
) {
  options.signal?.throwIfAborted();
  const child = spawn(exe, args, { env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const result = Promise.withResolvers<NativeResult>();
  const stdout: Buffer[] = [];
  let stderr = '';
  let size = 0;
  let retained = 0;
  let aborted = false;
  let spawnError = false;
  let escalation: NodeJS.Timeout | undefined;
  const abort = (): void => {
    if (aborted || child.exitCode !== null || child.signalCode !== null) return;
    aborted = true;
    child.kill('SIGTERM');
    escalation = setTimeout(() => child.kill('SIGKILL'), 500);
    escalation.unref();
  };
  const timeout = setTimeout(abort, options.timeoutMs);
  timeout.unref();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  child.once('error', () => {
    spawnError = true;
  });
  child.stdin.on('error', () => {});
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > options.limit) abort();
    else if (options.stream !== undefined) options.stream(chunk);
    else {
      stdout.push(chunk);
      retained += chunk.length;
    }
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 512) stderr += chunk.toString('utf8', 0, 512 - stderr.length);
  });
  child.once('close', (code) => {
    clearTimeout(timeout);
    clearTimeout(escalation);
    options.signal?.removeEventListener('abort', abort);
    result.resolve({
      stdout: Buffer.concat(stdout, retained),
      stderr: stderr.trim(),
      code,
      spawnError,
      aborted,
    });
  });
  if (options.stream === undefined) child.stdin.end(options.stdin);
  return { done: result.promise, stop: () => child.stdin.end(), abort };
}
