import './dom-setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import type { CapabilitySnapshot } from '../../src/contracts/ipc.js';
import {
  WindowPicker,
  type WindowPickerProps,
} from '../../src/renderer/components/WindowPicker.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import { windowCapabilities } from '../../src/renderer/state/window-picker.js';
import { renderMarkup } from './dom.js';

const BINDING = {
  windowTitle: '杀戮尖塔 2',
  windowClass: 'UnityWndClass',
  clientArea: { width: 960, height: 540 },
  dpi: 96,
  windowMode: 'windowed',
} satisfies NonNullable<CapabilitySnapshot['binding']>;

function render(overrides: Partial<WindowPickerProps> = {}): Promise<string> {
  return renderMarkup(
    createElement(WindowPicker, {
      binding: undefined,
      error: undefined,
      probing: false,
      capabilities: windowCapabilities(undefined),
      onClose: () => undefined,
      ...overrides,
    }),
  );
}

test('an unbound window task directs the user to the conversation, not to a second input or a manual bind', async () => {
  const html = await render();
  assert.match(html, new RegExp(T.windowPicker.targetTitle));
  assert.match(html, new RegExp(T.windowPicker.pendingIntent));
  assert.match(html, new RegExp(T.windowPicker.noManualBind));
  assert.doesNotMatch(html, /<(?:input|textarea)|listWindows|bindWindow|data-action="bind"/);
  assert.doesNotMatch(html, /data-target-status="bound"/);
});

test('a known binding and a capture mode do not imply verified input or captured frames', async () => {
  const capabilities = windowCapabilities({
    binding: BINDING,
    probe: {
      status: 'unverified',
      inputMode: 'unverified',
      keyMode: 'unverified',
      captureMode: 'x11_xgetimage',
      cacheHit: false,
      cacheKeyHash: 'a'.repeat(64),
      anchoredTouch: 'unavailable',
      attempts: [],
      decidedAt: '2026-12-01T00:00:00.000Z',
    },
  });
  const html = await render({ binding: BINDING, capabilities, probing: true });
  assert.match(html, /杀戮尖塔 2/);
  assert.match(html, /UnityWndClass/);
  assert.match(html, new RegExp(T.windowPicker.probing));
  assert.match(html, /data-capability="input"><span>输入<\/span><span>未验证<\/span>/);
  assert.match(html, /data-capability="capture"><span>捕获\/截图<\/span><span>未验证<\/span>/);
  assert.match(html, /data-capability="evidence"><span>证据<\/span><span>未验证<\/span>/);
  assert.doesNotMatch(html, /<button[^>]*>\s*杀戮尖塔 2/);
});

test('a lost window keeps its stable error code without claiming success', async () => {
  const html = await render({ error: { kind: 'lost', code: 'DEVICE_WINDOW_LOST' } });
  assert.match(html, new RegExp(T.windowPicker.windowLost));
  assert.match(html, /DEVICE_WINDOW_LOST/);
  assert.doesNotMatch(html, /data-target-status="bound"/);
});
