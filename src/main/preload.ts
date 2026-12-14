import { contextBridge, ipcRenderer } from 'electron';
import type { EventChannelName, InvokeChannelName } from '../contracts/ipc.js';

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

const INVOKE_CHANNELS = [
  'lingyi:session:list',
  'lingyi:session:open',
  'lingyi:goal:submit',
  'lingyi:workspace:check',
  'lingyi:workspace:choose',
  'lingyi:path:choose',
  'lingyi:record:start',
  'lingyi:record:stop',
  'lingyi:record:status',
  'lingyi:run:subscribe',
  'lingyi:run:snapshot',
  'lingyi:run:evidence',
  'lingyi:run:correct',
  'lingyi:run:stop',
  'lingyi:run:interruptStep',
  'lingyi:run:pause',
  'lingyi:run:resume',
  'lingyi:candidate:get',
  'lingyi:candidate:edit',
  'lingyi:candidate:publish',
  'lingyi:candidate:validate',
  'lingyi:candidate:validate:cancel',
  'lingyi:candidate:reject',
  'lingyi:auth:respond',
  'lingyi:capability:get',
  'lingyi:capability:listWindows',
  'lingyi:capability:bind',
  'lingyi:capability:reprobe',
  'lingyi:budget:get',
  'lingyi:schedule:list',
  'lingyi:schedule:create',
  'lingyi:schedule:cancel',
  'lingyi:activity:today',
  'lingyi:runtime-config:get',
  'lingyi:runtime-config:save',
  'lingyi:runtime-config:open',
  'lingyi:asset:list',
  'lingyi:asset:get',
  'lingyi:asset:versions',
  'lingyi:settings:get',
  'lingyi:settings:set',
  'lingyi:logs:list',
  'lingyi:logs:read',
] as const satisfies readonly InvokeChannelName[];

const EVENT_CHANNELS = [
  'lingyi:run:event',
  'lingyi:capability:event',
] as const satisfies readonly EventChannelName[];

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

contextBridge.exposeInMainWorld('lingyi', bridge);
