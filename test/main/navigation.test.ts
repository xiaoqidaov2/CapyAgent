import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isAllowedRendererNavigation } from '../../src/main/navigation.js';

/**
 * `will-navigate` 的 file:// 围栏：只放行 renderer 根目录内的本机文件。
 * 纯函数，不需要 Electron，也不触碰磁盘。
 */

const rendererRoot = path.resolve('capyagent-nav-renderer');

test('renderer 根目录内的页面与资源允许导航', () => {
  const index = pathToFileURL(path.join(rendererRoot, 'index.html')).href;
  const asset = pathToFileURL(path.join(rendererRoot, 'assets', 'app.js')).href;

  assert.equal(isAllowedRendererNavigation(index, rendererRoot), true);
  assert.equal(isAllowedRendererNavigation(asset, rendererRoot), true);
});

test('root 之外的文件、父目录与 .. 穿越拒绝', () => {
  const sibling = path.resolve(rendererRoot, '..', 'renderer-evil', 'index.html');
  const parent = path.resolve(rendererRoot, '..', 'index.html');
  const traversal = path.join(rendererRoot, 'assets', '..', '..', 'secret.html');

  assert.equal(isAllowedRendererNavigation(pathToFileURL(sibling).href, rendererRoot), false);
  assert.equal(isAllowedRendererNavigation(pathToFileURL(parent).href, rendererRoot), false);
  assert.equal(isAllowedRendererNavigation(pathToFileURL(traversal).href, rendererRoot), false);
});

test('非 file 协议拒绝', () => {
  for (const url of [
    'http://example.com/index.html',
    'https://example.com/index.html',
    `capyagent-frame://sha256/${'a'.repeat(64)}`,
  ]) {
    assert.equal(isAllowedRendererNavigation(url, rendererRoot), false, url);
  }
});

test('带 host 的 file URL 拒绝', () => {
  for (const url of ['file://server/share/index.html', 'file://server/index.html']) {
    assert.equal(isAllowedRendererNavigation(url, rendererRoot), false, url);
  }
});

test('畸形 URL 与非法转义拒绝', () => {
  for (const url of ['not a url', 'file:///%zz', 'file:///%2F..%2Fsecret']) {
    assert.equal(isAllowedRendererNavigation(url, rendererRoot), false, url);
  }
});
