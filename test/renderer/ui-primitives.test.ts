import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Badge, Button, StatusDot } from '../../src/renderer/components/ui.js';

test('primary button uses the accessible deep orange action styling', () => {
  const html = renderToStaticMarkup(Button({ variant: 'primary', children: '保存设置' }));
  assert.match(html, /data-variant="primary"/);
  assert.match(html, /bg-\[var\(--primary\)\]/);
  assert.match(html, /text-\[var\(--primary-fg\)\]/);
  assert.doesNotMatch(html, /bg-\[var\(--text-1\)\]/);
});

test('danger button remains a light surface with restrained danger treatment', () => {
  const html = renderToStaticMarkup(Button({ variant: 'danger', children: '删除计划' }));
  assert.match(html, /data-variant="danger"/);
  assert.match(html, /bg-\[var\(--surface\)\]/);
  assert.match(html, /text-\[var\(--red\)\]/);
});

test('accent and info badges use warm accent and neutral information surfaces', () => {
  const accent = renderToStaticMarkup(Badge({ tone: 'accent', children: '当前' }));
  const info = renderToStaticMarkup(Badge({ tone: 'info', children: '信息' }));

  assert.match(accent, /data-tone="accent"/);
  assert.match(accent, /bg-\[var\(--accent-soft\)\]/);
  assert.match(accent, /text-\[var\(--accent\)\]/);

  assert.match(info, /data-tone="info"/);
  assert.match(info, /bg-\[var\(--info-soft\)\]/);
  assert.match(info, /text-\[var\(--info\)\]/);
  assert.doesNotMatch(info, /var\(--blue\)/);
});

test('accent status dot uses the brand accent color', () => {
  const html = renderToStaticMarkup(createElement(StatusDot, { tone: 'accent' }));
  assert.match(html, /background:var\(--accent\)/);
});
