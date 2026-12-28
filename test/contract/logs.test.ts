import assert from 'node:assert/strict';
import test from 'node:test';
import {
  IPC_INVOKE_CHANNELS,
  logFileSummarySchema,
  logReadResponseSchema,
  parseInvokeRequest,
} from '../../src/contracts/ipc.js';

/**
 * 日志只读通道（Issue #42、TRD §7.10A）。
 *
 * 只登记 list/read；请求严格、行数有上限、响应不含绝对路径字段；不提供清空或写入。
 */

const AT = '2026-12-10T10:00:00.000Z';

test('logs:list/read 在白名单内，且没有清空/写入通道', () => {
  const channels = Object.keys(IPC_INVOKE_CHANNELS);
  assert.ok(channels.includes('capyagent:logs:list'));
  assert.ok(channels.includes('capyagent:logs:read'));
  assert.deepEqual(
    channels.filter((channel) => channel.startsWith('capyagent:logs:')),
    ['capyagent:logs:list', 'capyagent:logs:read'],
  );
});

test('logs:list 只接受登记 area，拒绝多余字段', () => {
  assert.equal(parseInvokeRequest('capyagent:logs:list', {}).ok, true);
  assert.equal(parseInvokeRequest('capyagent:logs:list', { area: 'trace' }).ok, true);
  assert.equal(parseInvokeRequest('capyagent:logs:list', { area: 'password' }).ok, false);
  assert.equal(parseInvokeRequest('capyagent:logs:list', { path: 'C:/secret' }).ok, false);
});

test('logs:read 必须带 fileId，maxLines 限于 1..1000', () => {
  assert.equal(
    parseInvokeRequest('capyagent:logs:read', { fileId: 'settings-audit.jsonl' }).ok,
    true,
  );
  assert.equal(
    parseInvokeRequest('capyagent:logs:read', {
      fileId: 'traces/run-1/trace.jsonl',
      maxLines: 1000,
    }).ok,
    true,
  );
  assert.equal(parseInvokeRequest('capyagent:logs:read', {}).ok, false);
  assert.equal(
    parseInvokeRequest('capyagent:logs:read', { fileId: 'settings-audit.jsonl', maxLines: 0 }).ok,
    false,
  );
  assert.equal(
    parseInvokeRequest('capyagent:logs:read', { fileId: 'settings-audit.jsonl', maxLines: 1001 })
      .ok,
    false,
  );
  assert.equal(
    parseInvokeRequest('capyagent:logs:read', {
      fileId: 'settings-audit.jsonl',
      dataRoot: 'C:/elsewhere',
    }).ok,
    false,
  );
});

test('日志视图不携带绝对路径或文件正文', () => {
  const summary = {
    fileId: 'settings-audit.jsonl',
    area: 'settings',
    bytes: 120,
    modifiedAt: AT,
  };
  assert.equal(logFileSummarySchema.safeParse(summary).success, true);
  assert.equal(
    logFileSummarySchema.safeParse({ ...summary, absolutePath: 'C:/Users/me/data' }).success,
    false,
  );

  const read = {
    fileId: summary.fileId,
    area: 'settings',
    lines: ['{"who":"gui"}'],
    truncated: false,
    bytes: summary.bytes,
    modifiedAt: AT,
  };
  assert.equal(logReadResponseSchema.safeParse(read).success, true);
  assert.equal(
    logReadResponseSchema.safeParse({
      ...read,
      lines: ['x'.repeat(2049)],
    }).success,
    false,
  );
  assert.equal(
    logReadResponseSchema.safeParse({
      ...read,
      lines: Array.from({ length: 1001 }, () => 'line'),
    }).success,
    false,
  );
});
