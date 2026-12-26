import assert from 'node:assert/strict';
import test from 'node:test';
import { goalSubmitRequestSchema, workspaceCheckResponseSchema } from '../../src/contracts/ipc.js';

/**
 * GUI 工作入口的载荷契约（Issue #44）：工作区路径只出现在 IPC 提交里，由主进程
 * 组装 `WorkspaceContext`；`RunRequest` 不变。work 必须带路径，其他模式不得带。
 */

test('work 提交必须带 workspaceRoot，其他模式不得带', () => {
  const work = goalSubmitRequestSchema.safeParse({
    text: '修好测试',
    mode: 'work',
    workspaceRoot: 'C:/projects/capyagent',
  });
  assert.equal(work.success, true);

  const missing = goalSubmitRequestSchema.safeParse({ text: '修好测试', mode: 'work' });
  assert.equal(missing.success, false);
  assert.equal(
    missing.success ? undefined : missing.error.issues[0]?.path.join('.'),
    'workspaceRoot',
  );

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
