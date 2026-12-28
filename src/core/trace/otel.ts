import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isAbsolute } from 'node:path';
import { env, hrtime, platform } from 'node:process';

const spanNames = {
  run: 'capyagent.run',
  act: 'capyagent.model.act',
  summarize: 'capyagent.model.summarize',
  tool: 'capyagent.tool',
  worker: 'capyagent.worker',
  plugin: 'capyagent.plugin',
} as const;
type Operation = keyof typeof spanNames;

type SpanIds = { readonly traceId: string; readonly spanId: string };
type SpanContext = SpanIds & { readonly operation: Operation; toolFailed?: true };
export type OtelSpan = { readonly context: SpanContext; end(ok: boolean): void };
type FinishedSpan = SpanIds & {
  readonly parentSpanId?: string;
  readonly name: (typeof spanNames)[Operation];
  readonly kind: 1;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: { readonly code: 1 | 2 };
};

type Sink = { readonly file: string } | { readonly endpoint: URL };

function configureSink(): Sink | undefined {
  if (env.CAPYAGENT_OTEL_ENABLED !== '1') return undefined;
  const file = env.CAPYAGENT_OTEL_FILE;
  if (file !== undefined) {
    // An explicit file opts out of the collector, even when its path is invalid.
    // Windows UNC/device paths are not local trace files.
    if (!isAbsolute(file) || (platform === 'win32' && !/^[a-z]:[\\/]/iu.test(file))) {
      return undefined;
    }
    return { file };
  }
  const value = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  // Require an explicit HTTP(S) authority; do not normalize whitespace, empty
  // userinfo, backslashes, or drop a query/fragment that may contain credentials.
  if (
    value === undefined ||
    !/^https?:\/\/[^/@]+(?:\/|$)/iu.test(value) ||
    /[\\?#\s]/u.test(value)
  ) {
    return undefined;
  }
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charCodeAt(i);
    if (char < 0x20 || char === 0x7f) return undefined;
  }
  const endpoint = URL.parse(value);
  if (endpoint === null || endpoint.username !== '' || endpoint.password !== '') return undefined;
  return { endpoint };
}

const sink = configureSink();
const active = sink === undefined ? undefined : new AsyncLocalStorage<SpanContext>();
const epochOffsetNs = sink === undefined ? 0n : BigInt(Date.now()) * 1_000_000n - hrtime.bigint();
const MAX_PENDING_SPANS = 128;
const REQUEST_TIMEOUT_MS = 1_000;
let pending: FinishedSpan[] = [];
let draining = false;

function newId(bytes: number): string {
  let buffer: Buffer;
  do {
    buffer = randomBytes(bytes);
  } while (buffer.every((byte) => byte === 0));
  return buffer.toString('hex');
}

// Only operation names and timing/status/parentage reach the wire. The caller
// has no attribute, baggage, exception or business-payload parameter.
export function startOtelSpan(operation: Operation): OtelSpan | undefined {
  if (sink === undefined || active === undefined) return undefined;
  const parent = operation === 'run' ? undefined : active.getStore();
  let context: SpanContext;
  try {
    context = { traceId: parent?.traceId ?? newId(16), spanId: newId(8), operation };
  } catch {
    // Failure to allocate trace IDs must not prevent the operation.
    return undefined;
  }
  const startedAt = (epochOffsetNs + hrtime.bigint()).toString();
  let ended = false;
  return {
    context,
    end(ok) {
      if (ended) return;
      ended = true;
      if (pending.length >= MAX_PENDING_SPANS) return;
      pending.push({
        traceId: context.traceId,
        spanId: context.spanId,
        ...(parent === undefined ? {} : { parentSpanId: parent.spanId }),
        name: spanNames[operation],
        kind: 1,
        startTimeUnixNano: startedAt,
        endTimeUnixNano: (epochOffsetNs + hrtime.bigint()).toString(),
        status: { code: ok && !context.toolFailed ? 1 : 2 },
      });
      if (!draining) {
        draining = true;
        // Do not retain the originating trace context in the exporter.
        active.exit(() => setImmediate(() => void drain(sink)));
      }
    },
  };
}

/** Record a tool failure that the workflow may still treat as a delivered result. */
export function markOtelToolSpanFailed(): void {
  const context = active?.getStore();
  if (context?.operation === 'tool') context.toolFailed = true;
}

export function inOtelSpan<T>(span: OtelSpan | undefined, run: () => T): T {
  return span === undefined || active === undefined ? run() : active.run(span.context, run);
}

export function withOtelSpan<T>(
  operation: Operation,
  run: () => Promise<T>,
  succeeded?: (result: T) => boolean,
): Promise<T> {
  const span = startOtelSpan(operation);
  if (span === undefined) return run();
  return inOtelSpan(span, async () => {
    try {
      const result = await run();
      span.end(succeeded === undefined || succeeded(result));
      return result;
    } catch (error) {
      span.end(false);
      throw error;
    }
  });
}

async function append(file: string, body: string): Promise<boolean> {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await handle.stat()).isFile()) return false;
    await handle.appendFile(`${body}\n`, 'utf8');
    return true;
  } finally {
    await handle.close();
  }
}

function post(endpoint: URL, body: string): Promise<boolean> {
  const result = Promise.withResolvers<boolean>();
  const request = (endpoint.protocol === 'https:' ? httpsRequest : httpRequest)(
    endpoint,
    {
      agent: false,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    },
    (response) => {
      const status = response.statusCode ?? 0;
      result.resolve(status >= 200 && status < 300);
      // Never follow redirects or buffer a collector response body.
      request.destroy();
    },
  );
  // A wall-clock ceiling also covers stalled DNS/connect and response headers.
  const timeout = setTimeout(() => request.destroy(), REQUEST_TIMEOUT_MS).unref();
  request.once('error', () => result.resolve(false));
  request.once('close', () => {
    clearTimeout(timeout);
    result.resolve(false);
  });
  request.end(body);
  return result.promise;
}

async function drain(destination: Sink): Promise<void> {
  try {
    while (pending.length > 0) {
      const spans = pending;
      pending = [];
      const body = JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'capyagent' } }],
            },
            scopeSpans: [{ scope: { name: 'capyagent' }, spans }],
          },
        ],
      });
      const delivered =
        'file' in destination
          ? await append(destination.file, body)
          : await post(destination.endpoint, body);
      if (!delivered) break;
    }
  } catch {
    // Telemetry is best-effort; even sink errors may contain private details.
  } finally {
    // Drop queued work on failure as well; never retry or block the application.
    pending.length = 0;
    draining = false;
  }
}
