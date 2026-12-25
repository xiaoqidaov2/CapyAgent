import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { RunEventBatch } from '../../src/contracts/ipc.js';
import { connectRendererIpc } from '../../src/main/ipc/renderer-ipc.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import type { EventSink } from '../../src/main/services/gui-service.js';

class Renderer extends EventEmitter {
  private closed = false;
  readonly deliveries: string[] = [];

  constructor(private readonly contentsId: number) {
    super();
  }

  get id(): number {
    if (this.closed) throw new Error('Object has been destroyed');
    return this.contentsId;
  }

  isDestroyed(): boolean {
    return this.closed;
  }

  send(channel: string): void {
    if (this.closed) throw new Error('Object has been destroyed');
    this.deliveries.push(channel);
  }

  close(): void {
    this.closed = true;
    this.emit('destroyed');
  }
}

test('renderer close revokes its sender without touching destroyed objects; a replacement can invoke IPC', async () => {
  type Sender = Pick<Renderer, 'id' | 'isDestroyed' | 'once' | 'removeListener' | 'send'>;
  type Handler = (event: { sender: Sender }, raw: unknown) => unknown;
  const handlers = new Map<string, Handler>();
  const ipc = {
    handle(channel: string, handler: Handler) {
      if (handlers.has(channel)) throw new Error(`Duplicate handler: ${channel}`);
      handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  };
  const revoked: string[] = [];
  let sink!: EventSink;
  const connection = connectRendererIpc(ipc, (events) => {
    sink = events;
    const service = new DemoGuiService(events);
    service.releaseModelSender = (id) => {
      revoked.push(id);
    };
    return service;
  });
  const publish = () => {
    const timestamp = '2026-12-01T00:00:00.000Z';
    const event = {
      type: 'run.ended' as const,
      runId: 'run-1',
      stepId: '',
      state: 'Done' as const,
      terminal: 'Done' as const,
      timestamp,
    };
    const batch: RunEventBatch = {
      runId: event.runId,
      seqFrom: 1,
      seqTo: 1,
      events: [{ seq: 1, event }],
      emittedAt: timestamp,
    };
    sink.runEvent(batch);
  };

  const first = new Renderer(11);
  connection.attach(first);
  publish();
  first.close();
  publish();
  assert.deepEqual(revoked, ['webcontents:11']);
  assert.deepEqual(first.deliveries, ['capyagent:run:event']);

  const next = new Renderer(12);
  connection.attach(next);
  const list = handlers.get('capyagent:session:list');
  assert.ok(list);
  const request = { requestId: 'request-1', payload: {} };
  assert.throws(() => list({ sender: first }, request), /Renderer is detached/);
  assert.equal(((await list({ sender: next }, request)) as { ok: boolean }).ok, true);
  publish();
  assert.deepEqual(next.deliveries, ['capyagent:run:event']);

  connection.dispose();
  next.close();
  publish();
  assert.deepEqual(next.deliveries, ['capyagent:run:event']);
  assert.deepEqual(revoked, ['webcontents:11', 'webcontents:12']);
  assert.equal(handlers.has('capyagent:session:list'), false);
});
