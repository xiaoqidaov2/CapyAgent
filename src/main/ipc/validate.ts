import { ERROR } from '../../contracts/errors.js';
import {
  type InvokeChannelName,
  type InvokeRequestOf,
  type InvokeResponseOf,
  IPC_INVOKE_CHANNELS,
  type IpcFailure,
  ipcRequestSchema,
  ipcResultSchema,
} from '../../contracts/ipc.js';

/**
 * 主进程侧 IPC 校验（TRD §7.2）：入口校验请求信封 + 载荷，出口校验响应信封 + 载荷。
 *
 * 契约文件只导出 schema 与 `parseInvokeRequest`/`parseInvokeResult`；主进程需要「按通道
 * 校验完整信封」，因此这里在契约之上包一层，不复制任何 schema。
 */

export type ValidatedRequest<C extends InvokeChannelName> = {
  channel: C;
  requestId: string;
  payload: InvokeRequestOf<C>;
};

function issuesOf(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }) {
  return error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
}

/** 入口：通道必须来自 `IPC_INVOKE_CHANNELS`，载荷必须过该通道的 request schema。 */
export function validateInvokeRequest<C extends InvokeChannelName>(
  channel: C,
  raw: unknown,
): ({ ok: true } & ValidatedRequest<C>) | IpcFailure;
export function validateInvokeRequest(
  channel: string,
  raw: unknown,
): ({ ok: true } & ValidatedRequest<InvokeChannelName>) | IpcFailure;
export function validateInvokeRequest(
  channel: string,
  raw: unknown,
): ({ ok: true } & ValidatedRequest<InvokeChannelName>) | IpcFailure {
  if (!Object.hasOwn(IPC_INVOKE_CHANNELS, channel)) {
    return { ok: false, code: ERROR.IPC_CHANNEL_UNKNOWN, message: `未知通道：${channel}` };
  }
  const name = channel as InvokeChannelName;
  const envelope = ipcRequestSchema(IPC_INVOKE_CHANNELS[name].request).safeParse(raw);
  if (!envelope.success) {
    return {
      ok: false,
      code: ERROR.IPC_PAYLOAD_INVALID,
      message: `${channel} 的请求载荷不合法`,
      issues: issuesOf(envelope.error),
    };
  }
  return {
    ok: true,
    channel: name,
    requestId: envelope.data.requestId,
    payload: envelope.data.payload as InvokeRequestOf<InvokeChannelName>,
  };
}

/** 出口：响应必须过该通道的 response schema（含失败信封）。 */
export function validateInvokeResponse<C extends InvokeChannelName>(
  channel: C,
  raw: unknown,
): { ok: true; data: InvokeResponseOf<C> } | IpcFailure {
  const envelope = ipcResultSchema(IPC_INVOKE_CHANNELS[channel].response).safeParse(raw);
  if (!envelope.success) {
    return {
      ok: false,
      code: ERROR.IPC_RESPONSE_INVALID,
      message: `${channel} 的响应不合法`,
      issues: issuesOf(envelope.error),
    };
  }
  if (!envelope.data.ok) {
    return {
      ok: false,
      code: ERROR.IPC_RESPONSE_INVALID,
      message: `${channel} 返回错误信封：${envelope.data.message}`,
    };
  }
  return { ok: true, data: envelope.data.data as InvokeResponseOf<C> };
}
