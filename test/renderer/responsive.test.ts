import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutForWidth } from '../../src/renderer/state/responsive.js';

test('宽度断点：1440 三栏、1100 中屏图标条、850 窄屏抽屉', () => {
  assert.equal(layoutForWidth(1440), 'wide');
  assert.equal(layoutForWidth(1200), 'wide');
  assert.equal(layoutForWidth(1199), 'medium');
  assert.equal(layoutForWidth(900), 'medium');
  assert.equal(layoutForWidth(899), 'narrow');
  assert.equal(layoutForWidth(850), 'narrow');
});
