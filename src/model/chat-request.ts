import type { AssistantMessage, Context, Model, StreamOptions } from '@earendil-works/pi-ai';
import { CapyAgentError, ERROR, type ErrorCode } from '../contracts/errors.js';
import { createReasonPreview, publicModelText } from './chat-preview.js';
import { fetchModelEndpoint } from './endpoint-fetch.js';
import { classifyProviderFailure, type ProviderFailure } from './retry.js';
import type { ModelRuntime } from './runtime.js';

const MAX_REPLY_BYTES = 2 * 1024 * 1024;

export type ChatCompletion = {
  message: AssistantMessage;
  usageReported: boolean;
  /** Exact values on this request only; never returned by ModelPort. */
  reflected?: ReadonlySet<string>;
};

/** The provider body is never part of an externally visible error or cause. */
export class ChatRequestError extends CapyAgentError {
  constructor(
    readonly failure: ProviderFailure,
    detail: string,
    readonly completion?: ChatCompletion,
  ) {
    super(failure.code, failure.message, { detail, retryable: failure.retryable });
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstChoice(
  doc: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return Array.isArray(doc?.choices) ? record(doc.choices[0]) : undefined;
}

function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function reportedUsage(raw: unknown): boolean {
  const usage = record(raw);
  return count(usage?.prompt_tokens) && count(usage?.completion_tokens);
}

export async function requestChatCompletion(options: {
  models: ModelRuntime['models'];
  model: Model<'openai-completions'>;
  context: Context;
  wire: StreamOptions;
  preview?: { emit: (delta: string) => void; tools: readonly string[] };
}): Promise<ChatCompletion> {
  let http: { status: number; headers: Headers } | undefined;
  let buffered = false;
  let requested = false;
  let networkFailure = false;
  let tooLarge = false;
  let malformedJson = false;
  let contextOverflow = false;
  let usageReported = false;
  const signal = options.wire.signal;
  const reflected = new Set<string>();
  const user = options.context.messages.at(-1);
  if (user?.role === 'user' && typeof user.content !== 'string') {
    for (const part of user.content)
      if (part.type === 'image' && part.data !== '') reflected.add(part.data);
  }
  const { preview } = options;
  const observe =
    preview === undefined ? undefined : createReasonPreview(preview.emit, reflected, preview.tools);
  const request = options.models.stream(options.model, options.context, {
    ...options.wire,
    fetch: async (input, init) => {
      requested = true;
      // Use only the already-resolved credential on the outgoing SDK request.
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const credential = headers.get('authorization')?.match(/^Bearer\s+(.+)$/iu)?.[1];
      if (credential !== undefined && credential !== '') reflected.add(credential);
      let response: Response;
      try {
        // Following even a same-origin redirect could forward an attached image
        // or the key to a different app than the configured endpoint.
        response = await fetchModelEndpoint(input, init);
      } catch (error) {
        networkFailure = signal?.aborted !== true;
        throw error;
      }
      http = { status: response.status, headers: response.headers };
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        // The HTTP status is handled below; this response never reaches the SDK.
        throw new Error('redirect blocked');
      }
      let total = 0;
      const limited = new Response(
        response.body?.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(bytes, controller) {
              total += bytes.byteLength;
              if (total > MAX_REPLY_BYTES) {
                tooLarge = true;
                controller.error(new Error('reply too large'));
              } else {
                controller.enqueue(bytes);
              }
            },
          }),
        ) ?? null,
        { status: response.status, headers: response.headers },
      );
      if (
        !response.ok ||
        !/^application\/(?:json|[^;]+\+json)(?:;|$)/iu.test(
          response.headers.get('content-type') ?? '',
        )
      ) {
        return limited;
      }

      buffered = true;
      let doc: Record<string, unknown> | undefined;
      try {
        doc = record(await limited.json());
      } catch (error) {
        malformedJson = error instanceof SyntaxError;
        throw error;
      }
      const providerError = record(doc?.error);
      contextOverflow =
        providerError?.code === 'context_length_exceeded' ||
        providerError?.type === 'context_length_exceeded';
      const choice = firstChoice(doc);
      const assistant = record(choice?.message);
      if (
        typeof assistant?.content !== 'string' ||
        typeof choice?.finish_reason !== 'string' ||
        (assistant.role !== undefined && assistant.role !== 'assistant') ||
        (assistant.tool_calls !== undefined && assistant.tool_calls !== null) ||
        (assistant.function_call !== undefined && assistant.function_call !== null)
      ) {
        malformedJson = true;
        throw new Error('invalid buffered completion');
      }
      // A compatible endpoint may return a single JSON completion even when
      // stream:true was requested. Reuse pi-ai's usage and finish normalization
      // on that exact response; `buffered` forbids any corresponding preview.
      const completed = {
        id: doc?.id,
        model: doc?.model,
        choices: [{ delta: { content: assistant.content }, finish_reason: choice.finish_reason }],
        usage: doc?.usage ?? choice.usage,
      };
      return new Response(`data: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    onProviderStreamEvent(event) {
      const doc = record(event);
      const usage = doc?.usage ?? firstChoice(doc)?.usage;
      if (usage != null) usageReported = reportedUsage(usage);
    },
  });

  for await (const event of request) {
    if (event.type === 'text_delta' && !buffered && !signal?.aborted) observe?.(event.delta);
  }
  const message = await request.result();
  if (
    message.responseId !== undefined &&
    (typeof message.responseId !== 'string' ||
      !/^[\w.:-]{1,160}$/u.test(message.responseId) ||
      publicModelText(message.responseId, reflected) !== message.responseId)
  )
    delete message.responseId;
  const usage = message.usage;
  const completion = {
    message,
    reflected,
    usageReported:
      usageReported &&
      count(usage.input) &&
      count(usage.output) &&
      count(usage.cacheRead) &&
      count(usage.cacheWrite),
  };
  if (
    message.errorMessage === undefined &&
    message.stopReason !== 'error' &&
    message.stopReason !== 'aborted'
  ) {
    return completion;
  }

  const status = http?.status;
  const rawError = message.errorMessage ?? '';
  const raise = (
    text: string,
    detail: string,
    code: ErrorCode = ERROR.MODEL_REQUEST_FAILED,
  ): never => {
    const classified = classifyProviderFailure(
      Object.assign(new Error(networkFailure ? 'network error' : text), http),
    );
    throw new ChatRequestError({ ...classified, code, message: text }, detail, completion);
  };
  if (signal?.aborted) raise('模型请求已中断', 'aborted');
  if (status === 401)
    raise(
      '模型端点拒绝了凭据（HTTP 401），请检查当前端点的凭据。',
      'credential_rejected',
      ERROR.MODEL_AUTH_FAILED,
    );
  if (status === 403)
    raise(
      '模型端点拒绝访问（HTTP 403），请检查凭据权限。',
      'access_denied',
      ERROR.MODEL_AUTH_FAILED,
    );
  if (status !== undefined && status >= 300 && status < 400)
    raise('模型端点重定向已拒绝，请检查配置的地址。', 'redirect_blocked');
  if (
    contextOverflow ||
    ((status === 400 || status === 413 || status === 422 || status === 200) &&
      /"(?:code|type)"\s*:\s*"context_length_exceeded"/u.test(rawError))
  )
    raise('模型端点拒绝了过长的上下文。', 'context_length_exceeded');
  if (tooLarge && (status === undefined || status < 400))
    raise('模型端点响应超过大小上限。', 'response_too_large');
  if (malformedJson) raise('模型端点没有返回有效的聊天回复。', 'invalid_completion');
  if (!requested && /api key|credential|auth|凭据/iu.test(rawError)) {
    raise('没有可用的模型凭据；本次请求未发送。', 'credential_missing', ERROR.MODEL_AUTH_FAILED);
  }
  if (status === 429) raise('模型端点返回限流（HTTP 429）。', 'rate_limited');
  if (status !== undefined && status >= 400)
    raise(`模型请求失败（HTTP ${status}）。`, 'provider_rejected');
  if (networkFailure || classifyProviderFailure(new Error(rawError)).retryable) {
    networkFailure = true;
    raise('与模型端点的连接中断，请检查网络与端点。', 'network_error');
  }
  return raise('模型端点没有返回完整的聊天回复。', 'invalid_completion');
}
