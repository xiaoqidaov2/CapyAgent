import assert from 'node:assert/strict';
import test from 'node:test';
import { externalUrlHost, isAllowedExternalUrl } from '../../src/main/external-links.js';

/**
 * `setWindowOpenHandler` 的外链白名单：只放行 GitHub 的两个精确主机。
 * 纯函数，不需要 Electron。
 */

test('白名单主机放行', () => {
  for (const url of [
    'https://github.com/xiaoqidaov2/capyagent',
    'https://www.github.com/xiaoqidaov2/capyagent',
    'https://github.com/xiaoqidaov2/capyagent/issues/27?tab=readme#top',
    'https://github.com:443/xiaoqidaov2/capyagent',
    'https://GitHub.COM/xiaoqidaov2/capyagent',
  ]) {
    assert.equal(isAllowedExternalUrl(url), true, url);
  }
});

test('非 https 协议拒绝', () => {
  for (const url of [
    'http://github.com/xiaoqidaov2/capyagent',
    'http://www.github.com/xiaoqidaov2/capyagent',
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
  ]) {
    assert.equal(isAllowedExternalUrl(url), false, url);
  }
});

test('伪装主机拒绝：后缀、子域、前缀、末尾点', () => {
  for (const url of [
    'https://evilgithub.com/xiaoqidaov2/capyagent',
    'https://github.com.evil.com/xiaoqidaov2/capyagent',
    'https://github.com%2eevil.com/xiaoqidaov2/capyagent',
    'https://api.github.com/xiaoqidaov2/capyagent',
    'https://github.com./xiaoqidaov2/capyagent',
    'https://github.com.:443/xiaoqidaov2/capyagent',
  ]) {
    assert.equal(isAllowedExternalUrl(url), false, url);
  }
});

test('凭据与非默认端口拒绝', () => {
  for (const url of [
    'https://user:pass@github.com/xiaoqidaov2/capyagent',
    'https://user@github.com/xiaoqidaov2/capyagent',
    'https://github.com@evil.com/xiaoqidaov2/capyagent',
    'https://github.com:8443/xiaoqidaov2/capyagent',
    'https://github.com:80/xiaoqidaov2/capyagent',
  ]) {
    assert.equal(isAllowedExternalUrl(url), false, url);
  }
});

test('畸形与空 URL 拒绝', () => {
  for (const url of ['', 'not a url', 'https://', 'https://github.com ../x', '//github.com/x']) {
    assert.equal(isAllowedExternalUrl(url), false, JSON.stringify(url));
  }
});

test('拒绝日志只用主机名，不带查询串与凭据', () => {
  assert.equal(externalUrlHost('https://evil.com/steal?token=secret#frag'), 'evil.com');
  assert.equal(externalUrlHost('https://user:pass@evil.com/x'), 'evil.com');
  assert.equal(externalUrlHost('https://github.com:8443/x'), 'github.com');
  assert.equal(externalUrlHost('javascript:alert(1)'), '(no-host)');
  assert.equal(externalUrlHost('not a url'), '(unparseable)');
});
