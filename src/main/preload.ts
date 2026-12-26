import { contextBridge, ipcRenderer } from 'electron';
import type { EventChannelName, InvokeChannelName } from '../contracts/ipc.js';
import { PRELOAD_EVENT_CHANNELS, PRELOAD_INVOKE_CHANNELS } from '../contracts/ipc-channel-lists.js';

/**
 * 预加载（TRD §7.1、§7.2）：只暴露白名单 invoke 与两个事件订阅。
 *
 * 沙箱内（`sandbox: true`）preload 不能 `require` npm 模块，因此这里冻结一份通道清单而
 * 不是 import 契约实现；清单用 type-only 的通道名类型做双向穷尽检查，契约增删通道会编译
 * 失败，不会悄悄漂移。通道名与载荷类型仍来自 contracts（type-only）。
 *
 * - 不暴露 `ipcRenderer` 本身，也不提供「任意通道」调用。
 * - 每次 invoke 生成 `requestId` 并包成 `IpcRequest<payload>`；白名单外直接拒绝。
 * - 事件监听只允许两个事件通道，返回取消订阅函数。
 */

const INVOKE_CHANNELS = PRELOAD_INVOKE_CHANNELS;
const EVENT_CHANNELS = PRELOAD_EVENT_CHANNELS;

/** 契约新增通道但清单没跟上时，这里编译失败。 */
type MissingInvoke = Exclude<InvokeChannelName, (typeof INVOKE_CHANNELS)[number]>;
type MissingEvent = Exclude<EventChannelName, (typeof EVENT_CHANNELS)[number]>;
const INVOKE_LIST_IS_COMPLETE: MissingInvoke extends never ? true : MissingInvoke = true;
const EVENT_LIST_IS_COMPLETE: MissingEvent extends never ? true : MissingEvent = true;
void INVOKE_LIST_IS_COMPLETE;
void EVENT_LIST_IS_COMPLETE;

let counter = 0;

const bridge = {
  invoke(channel: string, payload: unknown): Promise<unknown> {
    if (!(INVOKE_CHANNELS as readonly string[]).includes(channel)) {
      return Promise.resolve({
        ok: false,
        code: 'IPC_CHANNEL_UNKNOWN',
        message: `未知通道：${channel}`,
      });
    }
    counter += 1;
    return ipcRenderer.invoke(channel, { requestId: `${channel}#${counter}`, payload });
  },
  on(channel: string, listener: (payload: unknown) => void): () => void {
    if (!(EVENT_CHANNELS as readonly string[]).includes(channel)) return () => undefined;
    const handler = (_event: unknown, payload: unknown): void => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  },
  channels: { invoke: INVOKE_CHANNELS, event: EVENT_CHANNELS },
};

contextBridge.exposeInMainWorld('capyagent', bridge);
