import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  INVOKE_CHANNELS,
  type InvokeChannelName,
  IPC_INVOKE_CHANNELS,
} from '../../contracts/ipc.js';
import { CHANNEL_METHOD, type GuiService } from '../services/gui-service.js';
import { validateInvokeRequest, validateInvokeResponse } from './validate.js';

/**
 * 主进程路由（TRD §7.2）：白名单通道逐个注册，入口与出口各过一次 Zod。
 *
 * 失败一律返回契约错误信封，不透传堆栈、绝对路径或提示词（NFR-06）；未知异常统一
 * `IPC_INTERNAL_ERROR`，详情只进主进程日志。
 */

type Handler = (payload: unknown, senderId?: string) => unknown;

/** Trusted invocation metadata supplied by the main process, never by renderer payloads. */
export type InvokeContext = { readonly senderId?: string };
export type DispatchContext = InvokeContext | string | undefined;
export type RouterHandler = (raw: unknown, context: InvokeContext) => Promise<unknown>;

export type RegisterChannel = (channel: string, handler: RouterHandler) => void;

export type RouterOptions = {
  service: GuiService;
  /** 主进程传 `ipcMain.handle` 适配器；测试传空实现。 */
  register?: RegisterChannel;
  log?: (message: string) => void;
};

export type Router = {
  channels: readonly InvokeChannelName[];
  /** Channels actually passed to the injected `register` callback. */
  registered: readonly InvokeChannelName[];
  /** 直接调用某通道，供集成测试与主进程内部使用；sender 只来自受信上下文。 */
  dispatch(channel: string, raw: unknown, context?: DispatchContext): Promise<unknown>;
};

function errorEnvelope(requestId: string, code: string, message: string, detail?: string): unknown {
  return {
    requestId,
    ok: false,
    code,
    message,
    ...(detail === undefined ? {} : { detail }),
  };
}

function requestIdOf(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || !('requestId' in raw)) return 'unknown';
  return typeof raw.requestId === 'string' ? raw.requestId : 'unknown';
}

function errorCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return ERROR.IPC_INTERNAL_ERROR;
  }
  return typeof error.code === 'string' ? error.code : ERROR.IPC_INTERNAL_ERROR;
}

export function createRouter(options: RouterOptions): Router {
  const { service } = options;
  const log = options.log ?? ((message: string) => console.error(message));

  const dispatch = async (
    channel: string,
    raw: unknown,
    context?: DispatchContext,
  ): Promise<unknown> => {
    const parsed = validateInvokeRequest(channel, raw);
    if (!parsed.ok) {
      return errorEnvelope(requestIdOf(raw), parsed.code, parsed.message);
    }

    const name = parsed.channel;
    const method = CHANNEL_METHOD[name];
    let data: unknown;
    try {
      const call = service[method] as Handler;
      const senderId = typeof context === 'string' ? context : context?.senderId;
      data = await call.call(service, parsed.payload, senderId);
    } catch (error) {
      log(`[ipc] ${name} 失败：${error instanceof Error ? error.message : String(error)}`);
      // 只有显式标记的「未接线」错误把中文说明带回渲染进程；其余错误保留通用文案，
      // 避免把绝对路径、堆栈或提示词带进 IPC（NFR-06）。detail 是契约内的诊断码。
      const unwired = error instanceof CapyAgentError && error.detail === 'unwired';
      return errorEnvelope(
        parsed.requestId,
        errorCodeOf(error),
        unwired ? error.message : '处理请求时出错，请打开日志',
        error instanceof CapyAgentError ? error.detail : undefined,
      );
    }

    const envelope = { requestId: parsed.requestId, ok: true as const, data };
    const checked = validateInvokeResponse(name, envelope);
    if (!checked.ok) {
      log(`[ipc] ${name} 响应不合法：${checked.message}`);
      return errorEnvelope(
        parsed.requestId,
        ERROR.IPC_RESPONSE_INVALID,
        '主进程返回了不合法的响应',
      );
    }
    return envelope;
  };

  // 注册函数由调用方注入：主进程传 `ipcMain.handle`，测试传空实现。
  const register = options.register ?? ((_channel: string, _handler: RouterHandler) => {});

  const registered: InvokeChannelName[] = [];
  for (const channel of INVOKE_CHANNELS) {
    register(channel, (raw: unknown, context: InvokeContext) => dispatch(channel, raw, context));
    registered.push(channel);
  }

  return { channels: INVOKE_CHANNELS, registered, dispatch };
}

function assertExactChannelSet(
  label: string,
  actual: readonly string[],
  expected: readonly string[],
): void {
  const expectedSet = new Set(expected);
  const seen = new Set<string>();
  for (const channel of actual) {
    if (seen.has(channel)) {
      throw new Error(`${label} 存在重复通道：${channel}`);
    }
    seen.add(channel);
    if (!expectedSet.has(channel)) {
      throw new Error(`${label} 存在未登记通道：${channel}`);
    }
  }
  for (const channel of expected) {
    if (!seen.has(channel)) {
      throw new Error(`${label} 缺少通道：${channel}`);
    }
  }
  if (actual.length !== expected.length) {
    throw new Error(`${label} 通道数量不一致：${actual.length} / ${expected.length}`);
  }
}

/** 通道清单自检：路由、注册回调与处理函数表必须逐项对齐契约白名单。 */
export function assertChannelCoverage(router: Router): void {
  const expected = Object.keys(IPC_INVOKE_CHANNELS);
  assertExactChannelSet('路由', router.channels, expected);
  assertExactChannelSet('注册', router.registered, expected);
  const mapped = Object.keys(CHANNEL_METHOD);
  assertExactChannelSet('处理函数表', mapped, expected);
  const methods = new Set<string>();
  for (const channel of expected) {
    const method = CHANNEL_METHOD[channel as InvokeChannelName];
    if (typeof method !== 'string' || method.length === 0) {
      throw new Error(`处理函数表缺少方法：${channel}`);
    }
    if (methods.has(method)) {
      throw new Error(`处理函数表重复绑定方法：${method}`);
    }
    methods.add(method);
  }
}
