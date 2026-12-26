import { createHash } from 'node:crypto';
import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  StreamOptions,
  UserMessage,
} from '@earendil-works/pi-ai';
import { hasApi } from '@earendil-works/pi-ai';
import type { FrameRef } from '../contracts/common.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../contracts/errors.js';
import type {
  ActOutput,
  AgentAction,
  CacheObservation,
  CallOptions,
  DecisionInput,
  ModelAttemptLedger,
  ModelAttemptOutcome,
  ModelAttemptStatus,
  ModelAttemptTokenUsage,
  ModelCallAccounting,
  ModelPort,
  ModelProfile,
  SummaryInput,
  SummaryOutput,
  TokenEstimate,
  Usage,
  UsageInputRelation,
} from '../contracts/model.js';
import { agentActionSchema } from '../contracts/model.js';
import { estimateImageTokens } from '../contracts/tokens.js';
import { publicModelText } from './chat-preview.js';
import { buildChatSystemPrompt } from './chat-prompt.js';
import { type ChatCompletion, ChatRequestError, requestChatCompletion } from './chat-request.js';
import { factsOfChoice } from './discovery.js';
import {
  buildHistoryMessages,
  buildSummaryText,
  buildSystemPrompt,
  buildUserText,
} from './prompt.js';
import {
  classifyProviderFailure,
  DEFAULT_RETRY_POLICY,
  type RetryPolicy,
  retryDelayMs,
} from './retry.js';
import type { ModelChoice, ModelRuntime } from './runtime.js';
import { estimateContextTokens, TokenCalibration } from './tokens.js';

/**
 * `ModelPort` 的真实实现（TRD §5.7）：走标准 OpenAI 兼容协议。
 *
 * 端点形状：`POST {base}/chat/completions`，`messages` 里 user 的 content 是
 * 「文本 + 一张 `data:<mime>;base64,...` 图片」的 parts。解析失败只重试一次
 * （TRD §4.8），第二次仍失败就报 `MODEL_PARSE_FAILED`，不静默降级。
 *
 * Issue #47 补三层成本与可靠性能力：
 *   1. prompt cache：静态 system 在前，按 pi-ai 的端点能力传 `cache_control`
 *      或 `prompt_cache_key`；命中只认 provider 的 `cacheRead`，不伪造。
 *   2. token 校准：每次请求前记下确定性估算，收到 usage 后按模型修正系数。
 *   3. 网络重试：429/5xx/网络错误指数退避 + 抖动，尊重 Retry-After；
 *      401/403 立即失败，abort 立即中断。
 *
 * 密钥只在这个类里被读取；`profile` 里只有引用名，没有值。
 */

export type ChatImage = { content: ImageContent; tokens: number };

export type PiModelPortOptions = {
  runtime: ModelRuntime;
  choice: ModelChoice;
  /** 取最新一帧的字节；由组合根注入，避免适配层依赖帧存储。 */
  frameBytes: (ref: FrameRef) => Promise<Uint8Array | undefined>;
  /** Read a current, main-agent-only observation again for each transmission attempt. */
  leaseBoundFrames?: boolean;
  /** 生成稳定的调用 id；注入以便测试确定。 */
  nextCallId: () => string;
  /** 估算成本用；缺省不报成本（`costUsd: null`，不伪造 0）。 */
  pricing?: {
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
  };
  /** Test seam: override retry policy (delays, attempts, jitter). */
  retry?: Partial<RetryPolicy>;
  /** Test seam: share a calibration across ports of the same model. */
  calibration?: TokenCalibration;
  /** Linux chat only: provisional decision previews and explicitly attached images. */
  chat?: { stream: (delta: string) => void; images?: readonly ChatImage[] };
  /**
   * Default attempt accounting ledger/version; each call still supplies its
   * `ExecutionRef`, purpose and ceiling through `CallOptions.accounting`.
   */
  accounting?: {
    ledger: ModelAttemptLedger;
    modelVersion?: string;
  };
};

type ResolvedAccounting = {
  ledger: ModelAttemptLedger;
  ref: ModelCallAccounting['ref'];
  purpose: string;
  ceiling: ModelCallAccounting['ceiling'];
  modelVersion: string;
  usageRelation: UsageInputRelation | null;
  costSource: 'provider' | 'pricing';
  usageReporting: 'reported' | 'unreported';
};

type RecordedAttempt = {
  attemptId: string;
  accounting: ResolvedAccounting;
  durationMs: number;
};

type CompleteResult = ChatCompletion & {
  attempt: RecordedAttempt | undefined;
  includedFrame: boolean;
};

type AttemptResult = CompleteResult & {
  cache?: CacheObservation;
  estimate: TokenEstimate;
  imageCount: number;
};

type RequestImages = { tokens: number; count: number };
type LeasedFrame = { ref: FrameRef; user: UserMessage; tokens: number };
type AttemptFrame = { source: LeasedFrame; bytes: Uint8Array; baseContent: UserMessage['content'] };
const NO_IMAGES: RequestImages = { tokens: 0, count: 0 };

function frameImage(bytes: Uint8Array): ImageContent {
  return {
    type: 'image',
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
    mimeType: 'image/png',
  };
}

function withFrame(content: UserMessage['content'], image: ImageContent): UserMessage['content'] {
  return typeof content === 'string'
    ? [{ type: 'text', text: content }, image]
    : [...content, image];
}

type OpenAIContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

function dropPayloadFrame(payload: unknown, image: ImageContent): void {
  // The OpenAI adapter appends this decision's frame after its explicit attachments.
  const { messages } = payload as {
    messages: { role: string; content: string | OpenAIContentPart[] }[];
  };
  const user = messages.at(-1);
  const parts = user?.content;
  const frame = Array.isArray(parts) ? parts.at(-1) : undefined;
  if (
    user?.role !== 'user' ||
    !Array.isArray(parts) ||
    frame?.type !== 'image_url' ||
    !frame.image_url.url.endsWith(image.data)
  ) {
    throw new CapyAgentError(
      ERROR.MODEL_REQUEST_FAILED,
      'unexpected frame payload; request not sent',
    );
  }
  parts.pop();
  const text = parts[0];
  if (parts.length === 1 && text?.type === 'text' && !('cache_control' in text)) {
    user.content = text.text;
  }
}

const PROVIDER_ERROR_CODES: Readonly<Partial<Record<ErrorCode, true>>> = {
  MODEL_REQUEST_FAILED: true,
  MODEL_AUTH_FAILED: true,
  MODEL_TIMEOUT: true,
  MODEL_CAPABILITY_UNSUPPORTED: true,
};

function deadlineReasonOf(signal: AbortSignal): CapyAgentError | undefined {
  const reason: unknown = signal.reason;
  return reason instanceof CapyAgentError && reason.code === ERROR.MODEL_TIMEOUT
    ? reason
    : undefined;
}

function failureStatusOf(error: unknown, signal: AbortSignal): ModelAttemptStatus {
  if (signal.aborted) return deadlineReasonOf(signal) === undefined ? 'aborted' : 'timeout';
  const failure = classifyProviderFailure(error);
  if (failure.code === ERROR.MODEL_TIMEOUT) return 'timeout';
  if (failure.code === ERROR.MODEL_AUTH_FAILED) return 'auth_failed';
  if (failure.code === ERROR.MODEL_CAPABILITY_UNSUPPORTED) return 'capability_unsupported';
  return 'request_failed';
}

type CacheMode = CacheObservation['mode'];

/** What this endpoint/model can actually use; `none` means nothing was configured. */
function cacheModeOf(model: Model<'openai-completions'>): CacheMode {
  const compat = model.compat;
  // pi-ai's compat flags are the endpoint's own declaration; the port does not
  // guess a provider capability from its host or model id.
  if (compat?.cacheControlFormat !== undefined) return 'cache_control';
  if (compat?.promptCacheKeyMode === 'enabled') return 'prompt_cache_key';
  return 'none';
}

/** Cache evidence is provider-reported. Nothing is inferred from configuration. */
function cacheObservationOf(mode: CacheMode, usage: AssistantMessage['usage']): CacheObservation {
  if (usage.cacheRead > 0) return { mode, status: 'hit' };
  return { mode, status: mode === 'none' ? 'unsupported' : 'miss' };
}

function toUsage(
  message: AssistantMessage,
  pricing?: PiModelPortOptions['pricing'],
  usageReported = true,
  imageCount: number | null = null,
): Usage {
  if (!usageReported) return { inputTokens: null, outputTokens: null, imageCount, costUsd: null };
  const usage = message.usage;
  let costUsd: number | null = null;
  if (pricing !== undefined) {
    const readRate = pricing.cacheReadPerMTok;
    const writeRate = pricing.cacheWritePerMTok;
    // A cache token without its price would make the cost a fabricated number.
    if (
      (usage.cacheRead === 0 || readRate !== undefined) &&
      (usage.cacheWrite === 0 || writeRate !== undefined)
    ) {
      costUsd =
        (usage.input / 1_000_000) * pricing.inputPerMTok +
        (usage.output / 1_000_000) * pricing.outputPerMTok +
        (usage.cacheRead / 1_000_000) * (readRate ?? 0) +
        (usage.cacheWrite / 1_000_000) * (writeRate ?? 0);
    }
  }
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    imageCount,
    costUsd,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
  };
}

/** 取出助手回复里的纯文本；思考块与工具调用不算正文。 */
function textOf(message: AssistantMessage, separator: string): string {
  let text = '';
  let seen = false;
  for (const part of message.content) {
    if (part.type !== 'text') continue;
    if (seen) text += separator;
    text += part.text;
    seen = true;
  }
  return text.trim();
}

function reflectsRequestData(action: AgentAction, reflected: ReadonlySet<string>): boolean {
  // Reject the whole action rather than silently editing effect parameters.
  const objects: object[] = [action];
  while (objects.length > 0) {
    const current = objects.pop() as Record<string, unknown>;
    for (const key in current) {
      if (!Object.hasOwn(current, key) || (current === action && key === 'reason')) continue;
      const value = current[key];
      for (const item of reflected) {
        if (key.includes(item) || (typeof value === 'string' && value.includes(item))) return true;
      }
      if (typeof value === 'object' && value !== null) objects.push(value);
    }
  }
  return false;
}

const READ_ONLY_CHAT_KINDS: Readonly<Record<string, true>> = {
  done: true,
  readFile: true,
  searchFiles: true,
  listDir: true,
  screenshot: true,
  observe: true,
  discoverTargets: true,
  queryState: true,
  fetchEvidence: true,
};

function normalizeChatRecord(raw: Record<string, unknown>): Record<string, unknown> {
  // Models name the action and its parameters many ways: kind/action/tool,
  // flat fields or nested args/arguments/params. Normalize before the
  // strict schema check; unknown extra fields are dropped by the caller
  // only when the schema names them unrecognized.
  const nested = [raw.args, raw.arguments, raw.params, raw.input, raw.parameters].find(
    (v): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v),
  );
  const record: Record<string, unknown> = { ...(nested ?? {}), ...raw };
  for (const key of ['args', 'arguments', 'params', 'input', 'parameters']) delete record[key];
  const kind = [raw.kind, raw.action, raw.tool, raw.name, raw.type].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  );
  if (kind !== undefined) record.kind = kind.trim();
  for (const key of ['action', 'tool', 'name', 'type']) delete record[key];
  if (record.command === undefined) {
    const cmd = [record.cmd, record.script, record.shell].find(
      (v): v is string => typeof v === 'string' && v.trim() !== '',
    );
    if (cmd !== undefined) record.command = cmd;
  }
  for (const key of ['cmd', 'script']) delete record[key];
  if (record.timeoutMs === undefined && typeof record.timeout_ms === 'number') {
    record.timeoutMs = record.timeout_ms;
  }
  delete record.timeout_ms;
  return record;
}

/**
 * Some DeepSeek endpoints emit their native tool-call markup as plain text
 * (DSML invoke/parameter tags) instead of structured toolCall parts or the
 * JSON action we asked for. That is a tool call, not a final answer:
 * parse it into the same record shape, and never let leftover markup fall
 * through to the done fallback below.
 */
export function parseDsmlToolCall(text: string): Record<string, unknown> | undefined {
  const invoke = /invoke\s+name="([^"]+)"\s*>([\s\S]*?)(?:<\/[^>]*invoke\s*>|$)/.exec(text);
  if (invoke === null) return undefined;
  const record: Record<string, unknown> = { kind: invoke[1] };
  const paramRe =
    /parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?\s*>([\s\S]*?)<\/[^>]*parameter\s*>/g;
  for (const match of (invoke[2] ?? '').matchAll(paramRe)) {
    const [, name, isString, raw] = match;
    if (name === undefined || raw === undefined) continue;
    if (isString === 'false') {
      try {
        record[name] = JSON.parse(raw.trim());
        continue;
      } catch {
        /* keep raw text */
      }
    }
    record[name] = raw;
  }
  return record;
}

function chatAction(
  text: string,
  { message, reflected }: ChatCompletion,
  tools: DecisionInput['tools'],
): AgentAction | 'tool_not_allowed' | undefined {
  if (message.stopReason !== 'stop' && message.stopReason !== 'toolUse') {
    return undefined;
  }
  // Native tool calls are a valid action shape, not a parse failure:
  // some endpoints return function calling even when asked for JSON text.
  let record: Record<string, unknown> | undefined;
  for (const part of message.content) {
    if (part.type !== 'toolCall') continue;
    const args =
      typeof part.arguments === 'object' && part.arguments !== null
        ? (part.arguments as Record<string, unknown>)
        : {};
    record = normalizeChatRecord({ ...args, kind: part.name });
    break;
  }
  if (record === undefined) {
    const dsml = parseDsmlToolCall(text);
    if (dsml !== undefined) record = normalizeChatRecord(dsml);
  }
  if (record === undefined) {
    const extracted = extractJsonObject(text);
    record =
      typeof extracted === 'object' && extracted !== null && !Array.isArray(extracted)
        ? normalizeChatRecord(extracted as Record<string, unknown>)
        : undefined;
  }
  if (record === undefined || typeof record.kind !== 'string') {
    // Tool-call markup we could not parse is a parse failure to retry,
    // never a final answer to hand back as done.
    if (/invoke\s+name=|DSML/.test(text)) return undefined;
    if (!tools.includes('done')) return undefined;
    const reason = publicModelText(text, reflected).trim();
    return reason === ''
      ? undefined
      : { kind: 'done', expectedPost: [], sideEffect: 'readOnly', reason };
  }
  const kind = record.kind;
  const aliasReason = [
    record.reason,
    record.answer,
    record.text,
    record.summary,
    record.message,
  ].find((value): value is string => typeof value === 'string' && value.trim() !== '');
  const value: Record<string, unknown> =
    kind === 'done'
      ? {
          kind,
          expectedPost: record.expectedPost ?? [],
          sideEffect: record.sideEffect ?? 'readOnly',
          reason: aliasReason ?? '',
        }
      : {
          ...record,
          expectedPost: record.expectedPost ?? [],
          sideEffect:
            record.sideEffect ?? (READ_ONLY_CHAT_KINDS[kind] === true ? 'readOnly' : 'dangerous'),
          reason: aliasReason ?? (kind === 'shell' ? '执行 shell 命令' : `执行 ${kind}`),
        };
  delete value.answer;
  delete value.text;
  delete value.summary;
  delete value.message;
  let parsed = agentActionSchema.safeParse(value);
  if (!parsed.success) {
    // Drop fields the strict schema calls unrecognized and retry once:
    // a chatty model adding "thought"/"note" must not kill the action.
    const cleaned = { ...value };
    let dropped = false;
    for (const issue of parsed.error.issues) {
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          delete cleaned[key];
          dropped = true;
        }
      }
    }
    if (dropped) parsed = agentActionSchema.safeParse(cleaned);
  }
  if (!parsed.success) return undefined;
  if (!tools.includes(parsed.data.kind)) return 'tool_not_allowed';
  if (reflected !== undefined && reflected.size > 0 && reflectsRequestData(parsed.data, reflected))
    return undefined;
  const reason = publicModelText(parsed.data.reason, reflected).trim();
  return reason === '' ? undefined : { ...parsed.data, reason };
}

/**
 * 从模型输出里抽出 JSON 对象。
 *
 * 模型常把 JSON 包在 markdown 代码块里，或前后带一句说明。这里只做「找第一个
 * 平衡的花括号对象」，不做宽容解析：抽不出来就是解析失败，由上层重试一次。
 */
export function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced === null ? text : (fenced[1] ?? text);
  // Scan every balanced object: models often emit an example/params object
  // before the real action. Prefer the first object naming an action.
  let first: unknown;
  for (let start = body.indexOf('{'); start >= 0; start = body.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < body.length; index += 1) {
      const char = body[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
        continue;
      }
      if (char === '{') depth += 1;
      else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            const value: unknown = JSON.parse(body.slice(start, index + 1));
            if (first === undefined) first = value;
            if (typeof value === 'object' && value !== null) {
              const r = value as Record<string, unknown>;
              if (
                typeof r.kind === 'string' ||
                typeof r.action === 'string' ||
                typeof r.tool === 'string'
              )
                return value;
            }
          } catch {
            /* keep scanning */
          }
          break;
        }
      }
    }
  }
  return first;
}

/** 把 `AgentAction` 校验交回契约；这里只确认「拿到的是对象」。 */
function asActionObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * A history turn rendered as an assistant message. It is not a real prior model
 * reply: the fields are placeholders so the endpoint sees the standard shape,
 * and the text says it was organized from that round's Trace.
 */
function historyAssistantMessage(text: string, timestamp: number): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'history',
    model: 'history',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp,
  };
}

/** Session ids are provider-scoped routing hints, not secrets; clamp to 64 chars. */
function cacheKeyOf(sessionId: string): string {
  return `capyagent-${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}`;
}

export class PiModelPort implements ModelPort {
  readonly profile: ModelProfile;
  /** Fixed input cost for root chat decisions; workers and summaries do not send these images. */
  readonly explicitImageTokens: number;
  private readonly runtime: ModelRuntime;
  private readonly choice: ModelChoice;
  private readonly supportsImage: boolean;
  private readonly frameBytes: PiModelPortOptions['frameBytes'];
  private readonly leaseBoundFrames: boolean;
  private readonly nextCallId: () => string;
  private readonly pricing: PiModelPortOptions['pricing'];
  private readonly retry: RetryPolicy;
  private readonly calibration: TokenCalibration;
  private readonly chat: PiModelPortOptions['chat'];
  private readonly accountingLedger: ModelAttemptLedger | undefined;
  private readonly accountingModelVersion: string | undefined;

  constructor(options: PiModelPortOptions) {
    this.runtime = options.runtime;
    this.choice = options.choice;
    const facts = factsOfChoice(options.choice);
    const imageInput =
      options.chat === undefined
        ? (facts.imageInput.value ?? options.choice.imageInput)
        : facts.imageInput.value === true;
    this.supportsImage = imageInput;
    const contextWindowTokens = Math.max(
      1,
      Math.floor(facts.contextWindow.value ?? options.choice.contextWindow),
    );
    const maxOutputTokens = Math.max(
      1,
      Math.floor(facts.maxOutputTokens.value ?? options.choice.maxOutputTokens),
    );
    this.frameBytes = options.frameBytes;
    this.leaseBoundFrames = options.chat !== undefined || options.leaseBoundFrames === true;
    this.nextCallId = options.nextCallId;
    this.pricing = options.pricing;
    this.retry = { ...DEFAULT_RETRY_POLICY, ...options.retry };
    this.calibration = options.calibration ?? new TokenCalibration();
    this.chat = options.chat;
    this.explicitImageTokens =
      options.chat?.images?.reduce((sum, image) => sum + image.tokens, 0) ?? 0;
    this.accountingLedger = options.accounting?.ledger;
    this.accountingModelVersion = options.accounting?.modelVersion;
    this.profile = {
      id: `${options.runtime.config.endpointId}:${options.choice.id}`,
      endpointId: options.runtime.config.endpointId,
      modelId: options.choice.id,
      credentialRef: options.runtime.config.credentialRef,
      capabilities: {
        imageInput,
        structuredOutput: 'text_only',
        portableSchema: false,
        contextWindowTokens,
        maxOutputTokens,
        streaming: options.chat !== undefined,
      },
      ...(options.pricing === undefined
        ? {}
        : {
            pricing: {
              inputPerMTok: options.pricing.inputPerMTok,
              outputPerMTok: options.pricing.outputPerMTok,
              ...(options.pricing.cacheReadPerMTok === undefined
                ? {}
                : { cacheReadPerMTok: options.pricing.cacheReadPerMTok }),
              ...(options.pricing.cacheWritePerMTok === undefined
                ? {}
                : { cacheWritePerMTok: options.pricing.cacheWritePerMTok }),
              currency: 'USD' as const,
            },
          }),
    };
  }

  async act(input: DecisionInput, opts: CallOptions): Promise<ActOutput> {
    this.throwIfAborted(opts.signal);
    const callId = this.nextCallId();
    const text = buildUserText(input);
    // 没有图时用纯字符串 content：那是 OpenAI 兼容端点最普遍的形态，少一层
    // parts 解析的歧义。有图才升级成 parts 数组。
    let userContent: UserMessage['content'] = text;
    let imageTokens = 0;
    let imageCount = 0;
    const agentId = opts.accounting?.ref.agentId;
    const workerId = agentId === 'main' ? undefined : agentId;
    const attachments = workerId === undefined ? this.chat?.images : undefined;
    if (attachments !== undefined && attachments.length > 0) {
      userContent = [{ type: 'text', text }];
      for (const image of attachments) userContent.push(image.content);
      imageTokens = this.explicitImageTokens;
      imageCount = attachments.length;
    }

    const frame =
      this.supportsImage && (!this.leaseBoundFrames || workerId === undefined)
        ? input.package.observation.frame
        : null;
    if (frame !== null && !this.leaseBoundFrames) {
      const bytes = await this.frameBytes(frame);
      this.throwIfAborted(opts.signal);
      if (bytes !== undefined) {
        userContent = withFrame(userContent, frameImage(bytes));
        imageTokens += estimateImageTokens(frame.width, frame.height);
        imageCount++;
      }
    }

    const now = Date.now();
    const historyMessages: Message[] = [];
    buildHistoryMessages(input.package.history).forEach((message, index) => {
      historyMessages.push(
        message.role === 'user'
          ? { role: 'user', content: message.text, timestamp: now + index }
          : historyAssistantMessage(message.text, now + index),
      );
    });
    const currentUser: UserMessage = {
      role: 'user',
      content: userContent,
      timestamp: now + historyMessages.length,
    };
    const baseImages = { tokens: imageTokens, count: imageCount };
    const leasedFrame =
      frame !== null && this.leaseBoundFrames
        ? { ref: frame, user: currentUser, tokens: estimateImageTokens(frame.width, frame.height) }
        : undefined;
    const systemPolicy = input.package.constraints.systemPolicy;
    const context: Context = {
      systemPrompt:
        this.chat === undefined
          ? buildSystemPrompt(input.tools, { mode: input.mode, systemPolicy })
          : buildChatSystemPrompt(input.tools, systemPolicy, workerId),
      messages: [...historyMessages, currentUser],
    };

    const attempts = 1 + opts.parseRetries;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await this.callOnce(context, opts, baseImages, input.tools, leasedFrame);
      const { message, cache, usageReported, estimate } = result;
      const lastText = textOf(message, this.chat === undefined ? '\n' : '');

      if (message.errorMessage !== undefined) {
        await this.settleRecorded(result.attempt, 'request_failed', message);
        throw new CapyAgentError(ERROR.MODEL_REQUEST_FAILED, message.errorMessage);
      }

      const parsed =
        this.chat === undefined
          ? (asActionObject(extractJsonObject(lastText)) as AgentAction | undefined)
          : chatAction(lastText, result, input.tools);
      if (parsed === 'tool_not_allowed') {
        await this.settleRecorded(result.attempt, 'request_failed', message, usageReported);
        throw new CapyAgentError(
          ERROR.MODEL_TOOL_NOT_ALLOWED,
          '模型返回了未列入本次工具范围的动作；未执行该回复。',
        );
      }
      if (parsed !== undefined) {
        await this.settleRecorded(result.attempt, 'ok', message, usageReported);
        this.throwIfAborted(opts.signal);
        return {
          action: parsed,
          rawText: this.chat === undefined ? lastText : '',
          usage: toUsage(
            message,
            this.pricing,
            usageReported,
            this.chat === undefined ? null : result.imageCount,
          ),
          callId,
          ...(cache === undefined ? {} : { cache }),
          estimate,
          ...(result.attempt === undefined ? {} : { attemptId: result.attempt.attemptId }),
          ...(message.responseId === undefined ? {} : { providerRequestId: message.responseId }),
        };
      }
      await this.settleRecorded(result.attempt, 'parse_failed', message, usageReported);
      this.throwIfAborted(opts.signal);
      if (attempt + 1 === attempts) {
        throw new CapyAgentError(
          ERROR.MODEL_PARSE_FAILED,
          this.chat === undefined
            ? `model did not return a JSON action after ${attempts} attempt(s)`
            : `模型尝试 ${attempts} 次仍未返回符合要求的单个动作；未执行该回复。`,
          { detail: 'structured_output_unsupported' },
        );
      }
      // 重试时明确要求只输出 JSON（只改当前 user，历史消息保持原样）。
      const retryText = `${text}\n\n${
        this.chat === undefined
          ? 'Your previous reply was not valid JSON. Reply with the JSON object only.'
          : '上一步的回复未通过检查。只返回一个 JSON 对象，不要解释。示例：{"kind":"shell","command":"ls","reason":"查看文件","sideEffect":"dangerous","expectedPost":[]} 或 {"kind":"done","reason":"答复内容","sideEffect":"readOnly","expectedPost":[]}'
      }`;
      userContent =
        typeof userContent === 'string'
          ? retryText
          : [{ type: 'text', text: retryText }, ...userContent.slice(1)];
      currentUser.content = userContent;
      currentUser.timestamp = Date.now();
    }

    throw new CapyAgentError(ERROR.MODEL_PARSE_FAILED, 'model did not return a JSON action');
  }

  async summarize(input: SummaryInput, opts: CallOptions): Promise<SummaryOutput> {
    const context: Context = {
      messages: [{ role: 'user', content: buildSummaryText(input), timestamp: Date.now() }],
    };
    const result = await this.callOnce(context, opts);
    const { message, cache, usageReported, reflected, estimate } = result;
    const response = textOf(message, this.chat === undefined ? '\n' : '');
    const text = this.chat === undefined ? response : publicModelText(response, reflected);
    await this.settleRecorded(
      result.attempt,
      message.errorMessage === undefined ? 'ok' : 'request_failed',
      message,
      usageReported,
    );
    this.throwIfAborted(opts.signal);
    return {
      text,
      usage: toUsage(message, this.pricing, usageReported),
      callId: this.nextCallId(),
      // 空摘要等于没压缩：调用方应退化为确定性裁剪（§4.9）。
      degraded: text.length === 0,
      ...(cache === undefined ? {} : { cache }),
      estimate,
      ...(result.attempt === undefined ? {} : { attemptId: result.attempt.attemptId }),
      ...(message.responseId === undefined ? {} : { providerRequestId: message.responseId }),
    };
  }

  private estimateOf(raw: number): TokenEstimate {
    return {
      rawInputTokens: raw,
      inputTokens: this.calibration.estimate(raw),
      factor: this.calibration.current,
    };
  }

  private cancellationError(signal: AbortSignal): CapyAgentError {
    return (
      deadlineReasonOf(signal) ??
      new CapyAgentError(
        ERROR.MODEL_REQUEST_FAILED,
        this.chat === undefined ? 'model call aborted' : '模型请求已中断',
        { detail: 'aborted' },
      )
    );
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw this.cancellationError(signal);
  }

  private resolveAccounting(opts: CallOptions): ResolvedAccounting | undefined {
    const call = opts.accounting;
    if (call === undefined) return undefined;
    const ledger = call.ledger ?? this.accountingLedger;
    if (ledger === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'model call accounting requires an attempt ledger',
      );
    }
    return {
      ledger,
      ref: call.ref,
      purpose: call.purpose,
      ceiling: call.ceiling,
      modelVersion: call.modelVersion ?? this.accountingModelVersion ?? this.profile.modelId,
      usageRelation: call.usageRelation === undefined ? 'exclusive' : call.usageRelation,
      costSource: call.costSource ?? 'pricing',
      usageReporting:
        call.usageReporting ?? (call.purpose === 'directory' ? 'unreported' : 'reported'),
    };
  }

  private reserveAttempt(accounting: ResolvedAccounting, estimate: TokenEstimate): Promise<string> {
    const ceiling =
      typeof accounting.ceiling === 'function' ? accounting.ceiling(estimate) : accounting.ceiling;
    return accounting.ledger.reserve(accounting.ref, ceiling);
  }

  private outcomeOf(
    accounting: ResolvedAccounting,
    durationMs: number,
    status: ModelAttemptStatus,
    message: AssistantMessage | undefined,
    usageReported: boolean,
  ): ModelAttemptOutcome {
    let usage: ModelAttemptTokenUsage | null = null;
    let cost: ModelAttemptOutcome['cost'] = null;
    if (message !== undefined && usageReported && accounting.usageReporting !== 'unreported') {
      const converted = toUsage(message, this.pricing);
      usage = {
        inputTokens: converted.inputTokens,
        outputTokens: converted.outputTokens,
        cacheReadTokens: converted.cacheReadTokens ?? null,
        cacheWriteTokens: converted.cacheWriteTokens ?? null,
        ...(accounting.usageRelation === null ? {} : { inputRelation: accounting.usageRelation }),
      };
      cost =
        converted.costUsd === null
          ? null
          : { amount: converted.costUsd, currency: 'USD', source: accounting.costSource };
    }
    return {
      purpose: accounting.purpose,
      modelVersion: accounting.modelVersion,
      providerRequestId: message?.responseId ?? null,
      status,
      usage,
      cost,
      durationMs,
    };
  }

  private async settleRecorded(
    attempt: RecordedAttempt | undefined,
    status: ModelAttemptStatus,
    message?: AssistantMessage,
    usageReported = true,
  ): Promise<void> {
    if (attempt === undefined) return;
    await attempt.accounting.ledger.settle(
      attempt.attemptId,
      this.outcomeOf(attempt.accounting, attempt.durationMs, status, message, usageReported),
    );
  }

  private async settleUnsent(
    attemptId: string | undefined,
    accounting: ResolvedAccounting | undefined,
    status: ModelAttemptStatus,
  ): Promise<void> {
    if (attemptId === undefined || accounting === undefined) return;
    await accounting.ledger.settle(attemptId, {
      purpose: accounting.purpose,
      modelVersion: accounting.modelVersion,
      status,
      providerRequestId: null,
      usage: { inputTokens: 0, outputTokens: 0, inputRelation: 'exclusive' },
      cost: { amount: 0, currency: 'USD', source: 'pricing' },
      durationMs: 0,
    });
  }

  private async callOnce(
    context: Context,
    opts: CallOptions,
    images: RequestImages = NO_IMAGES,
    previewTools?: DecisionInput['tools'],
    frame?: LeasedFrame,
  ): Promise<AttemptResult> {
    this.throwIfAborted(opts.signal);
    const accounting = this.resolveAccounting(opts);
    const model = this.runtime.modelFor(this.choice);
    // AnyModel 里还可能是图像/分类模型；会话模型必须走 chat API。
    if (!hasApi(model, 'openai-completions')) {
      throw new CapyAgentError(
        ERROR.MODEL_CAPABILITY_UNSUPPORTED,
        `model ${this.choice.id} is not an OpenAI-completions chat model`,
      );
    }
    const cacheMode = cacheModeOf(model);
    const wireOptions: StreamOptions = {
      maxTokens: model.maxTokens,
      // The provider SDK's own retries are unobservable attempts; the port retry
      // loop above is the single place each actual send is reserved and settled.
      maxRetries: 0,
      ...(cacheMode === 'none'
        ? {}
        : {
            cacheRetention: 'short' as const,
            ...(opts.sessionId === undefined ? {} : { sessionId: cacheKeyOf(opts.sessionId) }),
          }),
    };

    for (let attempt = 0; ; attempt += 1) {
      this.throwIfAborted(opts.signal);
      // A previous attempt's frame is not an authorization to send it again.
      const bytes = frame === undefined ? undefined : await this.frameBytes(frame.ref);
      if (frame !== undefined) this.throwIfAborted(opts.signal);
      const candidate =
        frame === undefined || bytes === undefined
          ? undefined
          : { source: frame, bytes, baseContent: frame.user.content };
      const raw = estimateContextTokens(context, images.tokens);
      const baseEstimate = this.estimateOf(raw);
      const ceilingEstimate =
        candidate === undefined ? baseEstimate : this.estimateOf(raw + candidate.source.tokens);
      // Calibration and accounting ceilings are estimates of billing, not permission to exceed the window.
      const required = ceilingEstimate.rawInputTokens + model.maxTokens;
      if (required > model.contextWindow) {
        throw new CapyAgentError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          this.chat === undefined
            ? `model request needs ${required} tokens including reserved output; context window is ${model.contextWindow}`
            : `模型请求的输入和预留输出共需 ${required} 个令牌，超过 ${model.contextWindow} 个令牌的上下文窗口；请求未发送。`,
          { detail: 'context_window_exceeded' },
        );
      }
      let result: CompleteResult;
      try {
        result = await this.attemptComplete(
          model,
          context,
          wireOptions,
          opts,
          ceilingEstimate,
          accounting,
          previewTools,
          candidate,
        );
      } catch (error) {
        if (error instanceof CapyAgentError && PROVIDER_ERROR_CODES[error.code] !== true) {
          throw error;
        }
        this.throwIfAborted(opts.signal);
        const failure =
          error instanceof ChatRequestError ? error.failure : classifyProviderFailure(error);
        const detail = error instanceof CapyAgentError ? error.detail : undefined;
        const metadata = {
          ...(this.chat === undefined ? { cause: error } : {}),
          ...(detail === undefined ? {} : { detail }),
        };
        if (!failure.retryable || attempt >= this.retry.maxRetries) {
          throw new CapyAgentError(failure.code, failure.message, {
            ...metadata,
            retryable: failure.retryable,
          });
        }
        const delay = retryDelayMs(failure, attempt, this.retry);
        if (delay === undefined) {
          const limit = this.retry.maxRetryAfterMs;
          throw new CapyAgentError(
            failure.code,
            this.chat === undefined
              ? `${failure.message}; server-requested retry delay exceeds ${limit}ms`
              : `${failure.message} 端点建议的重试等待时间超过 ${limit} 毫秒上限。`,
            metadata,
          );
        }
        try {
          await this.retry.sleep(delay, opts.signal);
        } catch (sleepError) {
          this.throwIfAborted(opts.signal);
          throw sleepError;
        }
        continue;
      }

      const estimate = result.includedFrame ? ceilingEstimate : baseEstimate;
      const usage = result.message.usage;
      if (result.usageReported) {
        this.calibration.observe(
          estimate.rawInputTokens,
          usage.input + usage.cacheRead + usage.cacheWrite,
        );
      }
      return {
        ...result,
        estimate,
        imageCount: images.count + (result.includedFrame ? 1 : 0),
        ...(result.usageReported ? { cache: cacheObservationOf(cacheMode, usage) } : {}),
      };
    }
  }

  private async attemptComplete(
    model: Model<'openai-completions'>,
    context: Context,
    wireOptions: StreamOptions,
    opts: CallOptions,
    estimate: TokenEstimate,
    accounting: ResolvedAccounting | undefined,
    previewTools: DecisionInput['tools'] | undefined,
    frame: AttemptFrame | undefined,
  ): Promise<CompleteResult> {
    const chat = this.chat;
    const { signal } = opts;
    this.throwIfAborted(signal);
    const attemptId =
      accounting === undefined ? undefined : await this.reserveAttempt(accounting, estimate);
    try {
      this.throwIfAborted(signal);
      if (frame !== undefined && attemptId !== undefined) {
        // Persistence can outlast the observation. Keep the same conservative reservation,
        // but do not encode or send a frame that is no longer current.
        const current = await this.frameBytes(frame.source.ref);
        this.throwIfAborted(signal);
        if (current === undefined) frame = undefined;
        else frame.bytes = current;
      }
    } catch (error) {
      await this.settleUnsent(attemptId, accounting, failureStatusOf(error, signal));
      throw error;
    }
    const startedAt = Date.now();
    const attemptRecord = (): RecordedAttempt | undefined =>
      attemptId === undefined || accounting === undefined
        ? undefined
        : { attemptId, accounting, durationMs: Math.max(0, Math.round(Date.now() - startedAt)) };
    const deadline = new AbortController();
    const wireSignal = AbortSignal.any([signal, deadline.signal]);
    const wire: StreamOptions = { ...wireOptions, signal: wireSignal };
    const { promise: interrupted, reject: interrupt } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const error = new CapyAgentError(
        ERROR.MODEL_TIMEOUT,
        chat === undefined
          ? `model call exceeded ${opts.timeoutMs}ms`
          : `模型请求超过 ${opts.timeoutMs} 毫秒未完成。`,
      );
      interrupt(error);
      deadline.abort(error);
    }, opts.timeoutMs);
    const onAbort = (): void => interrupt(this.cancellationError(signal));
    signal.addEventListener('abort', onAbort, { once: true });

    let includedFrame = false;
    let validatingPayload = false;
    let payloadFailure: { error: unknown } | undefined;
    try {
      if (frame !== undefined) {
        const { source, bytes, baseContent } = frame;
        const image = frameImage(bytes);
        source.user.content = withFrame(baseContent, image);
        includedFrame = true;
        // The SDK can await credentials before preparing the actual provider payload.
        wire.onPayload = async (payload) => {
          validatingPayload = true;
          try {
            const current = await this.frameBytes(source.ref);
            this.throwIfAborted(wireSignal);
            if (
              current !== bytes &&
              (current === undefined || Buffer.compare(current, bytes) !== 0)
            ) {
              dropPayloadFrame(payload, image);
              includedFrame = false;
            }
            validatingPayload = false;
          } catch (error) {
            payloadFailure = { error };
            throw error;
          }
        };
      }
      let call: Promise<ChatCompletion>;
      if (chat === undefined) {
        call = this.runtime.models
          .complete(model, context, wire)
          .then((message) => ({ message, usageReported: true }));
      } else {
        const agentId = opts.accounting?.ref.agentId;
        let first = true;
        call = requestChatCompletion({
          models: this.runtime.models,
          model,
          context,
          wire,
          ...(previewTools === undefined
            ? {}
            : {
                preview: {
                  tools: previewTools,
                  emit(delta) {
                    if (first) {
                      first = false;
                      const agent =
                        agentId === undefined || agentId === 'main'
                          ? ''
                          : `子代理 ${publicModelText(agentId)} · `;
                      chat.stream(`${agent}模型预览（未验证） · ${delta}`);
                    } else chat.stream(delta);
                  },
                },
              }),
        });
      }
      const completion = await Promise.race([call, interrupted]);
      if (payloadFailure !== undefined) throw payloadFailure.error;
      return { ...completion, attempt: attemptRecord(), includedFrame };
    } catch (error) {
      if (payloadFailure !== undefined) error = payloadFailure.error;
      const status = failureStatusOf(error, signal);
      if (validatingPayload) {
        await this.settleUnsent(attemptId, accounting, status);
      } else {
        const completion = error instanceof ChatRequestError ? error.completion : undefined;
        await this.settleRecorded(
          attemptRecord(),
          status,
          completion?.message,
          completion?.usageReported,
        );
      }
      throw error;
    } finally {
      if (frame !== undefined) frame.source.user.content = frame.baseContent;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      deadline.abort();
    }
  }
}
