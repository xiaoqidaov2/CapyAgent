import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Badge, Button, StatusDot } from '../../src/renderer/components/ui.js';

test('primary button uses neutral dark action styling instead of accent branding', () => {
  const html = renderToStaticMarkup(createElement(Button, { variant: 'primary', children: '保存设置' }));
  assert.match(html, /data-variant="primary"/);
  assert.match(html, /bg-\[var\(--text-1\)\]/);
  assert.doesNotMatch(html, /bg-\[var\(--accent\)\]/);
});

test('danger button remains a light surface with restrained danger treatment', () => {
  const html = renderToStaticMarkup(createElement(Button, { variant: 'danger', children: '删除计划' }));
  assert.match(html, /data-variant="danger"/);
  assert.match(html, /bg-\[var\(--surface\)\]/);
  assert.match(html, /text-\[var\(--red\)\]/);
});

test('accent and info badges use grayscale and neutral information surfaces', () => {
  const accent = renderToStaticMarkup(createElement(Badge, { tone: 'accent', children: '当前' }));
  const info = renderToStaticMarkup(createElement(Badge, { tone: 'info', children: '信息' }));

  assert.match(accent, /data-tone="accent"/);
  assert.match(accent, /bg-\[var\(--selected-bg\)\]/);
  assert.match(accent, /text-\[var\(--text-1\)\]/);
  assert.doesNotMatch(accent, /var\(--accent\)/);

  assert.match(info, /data-tone="info"/);
  assert.match(info, /bg-\[var\(--info-soft\)\]/);
  assert.match(info, /text-\[var\(--info\)\]/);
  assert.doesNotMatch(info, /var\(--blue\)/);
});

test('accent status dot is neutral rather than brand-colored', () => {
  const html = renderToStaticMarkup(createElement(StatusDot, { tone: 'accent' }));
  assert.match(html, /background:var\(--text-3\)/);
  assert.doesNotMatch(html, /background:var\(--accent\)/);
});
