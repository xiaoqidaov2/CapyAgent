import assert from 'node:assert/strict';
import test from 'node:test';
import { goalSubmitRequestSchema, workspaceCheckResponseSchema } from '../../src/contracts/ipc.js';

/**
 * GUI 工作入口的载荷契约（Issue #44）：工作区路径只出现在 IPC 提交里，由主进程
 * 组装 `WorkspaceContext`；`RunRequest` 不变。未选目录时由主进程分配会话目录。
 */

test('work 可省略 workspaceRoot，不能显式传空白，其他模式不得带', () => {
  const work = goalSubmitRequestSchema.safeParse({
    text: '修好测试',
    mode: 'work',
    workspaceRoot: 'C:/projects/capyagent',
  });
  assert.equal(work.success, true);

  const greeting = { text: '你好', mode: 'work' };
  assert.deepEqual(goalSubmitRequestSchema.parse(greeting), greeting);
  for (const workspaceRoot of ['', '  ']) {
    assert.equal(goalSubmitRequestSchema.safeParse({ ...greeting, workspaceRoot }).success, false);
  }

  const explore = goalSubmitRequestSchema.safeParse({
    text: '打一局',
    mode: 'explore',
    workspaceRoot: 'C:/projects/capyagent',
  });
  assert.equal(explore.success, false);
  assert.equal(
    explore.success ? undefined : explore.error.issues[0]?.path.join('.'),
    'workspaceRoot',
  );
});

test('工作区校验响应只允许四个原因码', () => {
  assert.equal(workspaceCheckResponseSchema.safeParse({ ok: true, path: 'C:/ws' }).success, true);
  assert.equal(
    workspaceCheckResponseSchema.safeParse({ ok: false, reason: 'not_writable' }).success,
    true,
  );
  assert.equal(
    workspaceCheckResponseSchema.safeParse({ ok: false, reason: 'permission_denied' }).success,
    false,
  );
});
