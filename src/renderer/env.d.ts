import type { EventChannelName, InvokeChannelName } from '../contracts/ipc.js';

/**
 * preload 暴露的渲染进程 API（TRD §7.1）：只有白名单 invoke 与两个事件订阅，
 * 不暴露 `ipcRenderer` 本身，也不提供任意通道调用。
 */
export type CapyAgentBridge = {
  invoke<C extends InvokeChannelName>(
    channel: C,
    payload: unknown,
  ): Promise<
    { ok: true; data: unknown } | { ok: false; code: string; message: string; detail?: string }
  >;
  on(channel: EventChannelName, listener: (payload: unknown) => void): () => void;
  channels: { invoke: readonly InvokeChannelName[]; event: readonly EventChannelName[] };
};

declare global {
  interface Window {
    capyagent: CapyAgentBridge;
  }
}
