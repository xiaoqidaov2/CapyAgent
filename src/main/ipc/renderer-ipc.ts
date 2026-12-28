import type { EventSink, GuiService } from '../services/gui-service.js';
import { createRouter } from './router.js';

type RendererSender = {
  readonly id: number;
  isDestroyed(): boolean;
};

type RendererContents = RendererSender & {
  once(event: 'destroyed', listener: () => void): void;
  removeListener(event: 'destroyed', listener: () => void): void;
  send(channel: string, payload: unknown): void;
};

type RendererIpc = {
  handle(
    channel: string,
    listener: (event: { sender: RendererContents }, raw: unknown) => unknown,
  ): void;
  removeHandler(channel: string): void;
};

export type RendererIpcConnection = {
  readonly service: GuiService;
  attach(contents: RendererContents): void;
  dispose(): void;
};

/** The IPC channels belong to the app, while event delivery and credential handles belong to each renderer. */
export function connectRendererIpc(
  ipc: RendererIpc,
  createService: (sink: EventSink) => GuiService,
): RendererIpcConnection {
  const renderers = new Map<RendererContents, { senderId: string; detach: () => void }>();
  const send = (channel: string, payload: unknown): void => {
    for (const contents of renderers.keys()) {
      if (!contents.isDestroyed()) contents.send(channel, payload);
    }
  };
  const service = createService({
    runEvent: (batch) => send('capyagent:run:event', batch),
    capabilityEvent: (event) => send('capyagent:capability:event', event),
  });
  const router = createRouter({
    service,
    register: (channel, handler) => {
      ipc.handle(channel, ({ sender }, raw) => {
        const attached = renderers.get(sender);
        if (attached === undefined || sender.isDestroyed()) throw new Error('Renderer is detached');
        return handler(raw, { senderId: attached.senderId });
      });
    },
  });
  let disposed = false;

  return {
    service,
    attach(contents: RendererContents): void {
      if (disposed || renderers.has(contents) || contents.isDestroyed()) return;
      // Electron no longer permits reading id once the WebContents has been destroyed.
      const senderId = `webcontents:${contents.id}`;
      const detach = (): void => {
        if (!renderers.delete(contents)) return;
        if (!contents.isDestroyed()) contents.removeListener('destroyed', detach);
        void service.releaseModelSender(senderId);
      };
      renderers.set(contents, { senderId, detach });
      contents.once('destroyed', detach);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const channel of router.registered) ipc.removeHandler(channel);
      for (const { detach } of renderers.values()) detach();
    },
  };
}
