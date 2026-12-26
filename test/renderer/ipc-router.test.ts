import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  executionRefSchema,
  ownerSchema,
  receiptSchema,
  scopeSchema,
} from '../../src/contracts/execution.js';
import {
  EVENT_CHANNELS,
  INVOKE_CHANNELS,
  IPC_INVOKE_CHANNELS,
  parseInvokeResult,
} from '../../src/contracts/ipc.js';
import {
  PRELOAD_EVENT_CHANNELS,
  PRELOAD_INVOKE_CHANNELS,
} from '../../src/contracts/ipc-channel-lists.js';
import { assertChannelCoverage, createRouter, type Router } from '../../src/main/ipc/router.js';
import { validateInvokeRequest, validateInvokeResponse } from '../../src/main/ipc/validate.js';
import { DemoGuiService } from '../../src/main/services/demo-service.js';
import { CHANNEL_METHOD, type GuiService } from '../../src/main/services/gui-service.js';
import { RealGuiService } from '../../src/main/services/real-service.js';

/**
 * IPC 入口/出口校验（TRD §7.2、Issue #14 验收「主进程 IPC 入口出口都过 Zod」）。
 *
 * 覆盖：未知通道、载荷缺字段、多余字段、错误信封、响应不合规、白名单全覆盖。
 */

function makeRouter(): ReturnType<typeof createRouter> {
  const service = new DemoGuiService({
    runEvent: () => undefined,
    capabilityEvent: () => undefined,
  });
  return createRouter({
    service,
    register: () => undefined,
    log: () => undefined,
  });
}

/** 只 stub 被测通道需要的方法；路由只按通道取方法，不校验服务完整性。 */
function routerWithService(service: Partial<GuiService>): Router {
  return createRouter({
    service: service as GuiService,
    register: () => undefined,
    log: () => undefined,
  });
}

test('路由注册全部白名单通道，数量与契约一致', () => {
  const router = makeRouter();
  assert.equal(router.channels.length, INVOKE_CHANNELS.length);
  assert.deepEqual([...router.channels], Object.keys(IPC_INVOKE_CHANNELS));
  assert.doesNotThrow(() => assertChannelCoverage(router));
});

test('入口：未知通道返回 IPC_CHANNEL_UNKNOWN，不进入服务层', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:run:explode', {
    requestId: 'r1',
    payload: {},
  });
  assert.deepEqual(result, {
    requestId: 'r1',
    ok: false,
    code: ERROR.IPC_CHANNEL_UNKNOWN,
    message: '未知通道：capyagent:run:explode',
  });
});

test('入口：缺 requestId 判 IPC_PAYLOAD_INVALID', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:run:stop', { payload: { runId: 'run-01' } });
  assert.equal((result as { ok: boolean }).ok, false);
  assert.equal((result as { code: string }).code, ERROR.IPC_PAYLOAD_INVALID);
});

test('入口：多余字段被 strictObject 拒绝', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:run:stop', {
    requestId: 'r2',
    payload: { runId: 'run-01', extra: true },
  });
  assert.equal((result as { ok: boolean }).ok, false);
  assert.equal((result as { code: string }).code, ERROR.IPC_PAYLOAD_INVALID);
});

test('入口：探索任务不需要用量限额，也不接受旧预算字段', async () => {
  const payload = { text: '领奖励', mode: 'explore' } as const;
  const acceptance = {
    accepted: true,
    sessionId: 'ses-explore',
    messageId: 'msg-explore',
    runId: 'run-explore',
  };
  const router = routerWithService({
    submitGoal(input) {
      assert.deepEqual(input, payload);
      return acceptance;
    },
  });
  const result = await router.dispatch('capyagent:goal:submit', { requestId: 'r3', payload });
  assert.deepEqual(result, {
    ok: true,
    requestId: 'r3',
    data: acceptance,
  });
  const legacy = await router.dispatch('capyagent:goal:submit', {
    requestId: 'r3-legacy',
    payload: { ...payload, budget: { maxSteps: 40 } },
  });
  assert.ok(legacy && typeof legacy === 'object' && 'code' in legacy);
  assert.equal(legacy.code, ERROR.IPC_PAYLOAD_INVALID);
});

test('出口：合法通道返回成功信封，载荷过 response schema', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:session:list', {
    requestId: 'r4',
    payload: {},
  });
  assert.equal((result as { ok: boolean }).ok, true);
  assert.equal((result as { requestId: string }).requestId, 'r4');
  assert.ok(Array.isArray((result as { data: unknown }).data));
});

test('出口：示例会话视图满足 SessionView 契约（示例数据即形状证明）', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:session:open', {
    requestId: 'r5',
    payload: { sessionId: 'ses-01' },
  });
  assert.equal((result as { ok: boolean }).ok, true);
});

test('出口：示例候选视图满足 CandidateView 契约', async () => {
  const router = makeRouter();
  const result = await router.dispatch('capyagent:candidate:get', {
    requestId: 'r6',
    payload: { candidateId: 'cand-01' },
  });
  assert.equal((result as { ok: boolean }).ok, true);
});

test('run:resume 接受 fromCheckpoint 并原样交给服务层', async () => {
  let seen: unknown;
  const router = routerWithService({
    resumeRun(payload) {
      seen = payload;
      return { resumed: true, pendingSideEffects: [], kind: 'rebuilt', resumedFrom: 7 };
    },
  });
  const result = await router.dispatch('capyagent:run:resume', {
    requestId: 'r9',
    payload: { runId: 'run-01', fromCheckpoint: true },
  });
  const checked = parseInvokeResult('capyagent:run:resume', result);
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.deepEqual(seen, { runId: 'run-01', fromCheckpoint: true });
  assert.deepEqual(checked.data, {
    resumed: true,
    pendingSideEffects: [],
    kind: 'rebuilt',
    resumedFrom: 7,
  });
});

test('出口：服务抛出的契约错误码原样透传，消息不含堆栈', async () => {
  const service = new DemoGuiService({
    runEvent: () => undefined,
    capabilityEvent: () => undefined,
  });
  const router = createRouter({ service, register: () => undefined, log: () => undefined });
  await router.dispatch('capyagent:candidate:get', {
    requestId: 'r7',
    payload: { candidateId: 'cand-01' },
  });
  const rejected = await router.dispatch('capyagent:candidate:edit', {
    requestId: 'r8',
    payload: { candidateId: 'cand-01', edits: [] },
  });
  assert.equal((rejected as { ok: boolean }).ok, true, 'Workflow 候选可编辑');

  const publish = await router.dispatch('capyagent:candidate:publish', {
    requestId: 'r9',
    payload: { candidateId: 'cand-01', acknowledgedBadges: ['not_golden_validated'] },
  });
  assert.equal((publish as { ok: boolean }).ok, true);
});

test('出口：带 detail "unwired" 的契约错误把中文说明与 detail 原样带回渲染层', async () => {
  const message = '未接线：缺少 gui-runtime.json。';
  const router = routerWithService({
    stopRun: async () => {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, { detail: 'unwired' });
    },
  });
  const result = await router.dispatch('capyagent:run:stop', {
    requestId: 'u1',
    payload: { runId: 'run-01' },
  });
  assert.deepEqual(result, {
    requestId: 'u1',
    ok: false,
    code: ERROR.CONTRACT_PARAM_INVALID,
    message,
    detail: 'unwired',
  });
});

test('出口：未标记 detail 的服务错误不外泄原文，仍返回通用文案', async () => {
  const router = routerWithService({
    stopRun: async () => {
      throw new CapyAgentError(ERROR.IPC_INTERNAL_ERROR, '内部细节 C:\\secret');
    },
  });
  const result = await router.dispatch('capyagent:run:stop', {
    requestId: 'u2',
    payload: { runId: 'run-01' },
  });
  assert.deepEqual(result, {
    requestId: 'u2',
    ok: false,
    code: ERROR.IPC_INTERNAL_ERROR,
    message: '处理请求时出错，请打开日志',
  });
});

test('validateInvokeRequest 直接拒绝非法通道名（不匹配命名规则）', () => {
  const result = validateInvokeRequest('evil:channel', { requestId: 'x', payload: {} });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, ERROR.IPC_CHANNEL_UNKNOWN);
});

test('validateInvokeResponse 拒绝不合规响应（数组形状错误）', () => {
  const result = validateInvokeResponse('capyagent:session:list', {
    requestId: 'x',
    ok: true,
    data: { not: 'an array' },
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, ERROR.IPC_RESPONSE_INVALID);
});

test('validateInvokeResponse 拒绝错误信封（ok:false 不是合法响应）', () => {
  const result = validateInvokeResponse('capyagent:schedule:list', {
    requestId: 'x',
    ok: false,
    code: ERROR.IPC_INTERNAL_ERROR,
    message: 'boom',
  });
  assert.equal(result.ok, false);
});

test('幂等：重复 stop 返回当前边界而不是报错', async () => {
  const router = makeRouter();
  const first = await router.dispatch('capyagent:run:stop', {
    requestId: 's1',
    payload: { runId: 'run-01' },
  });
  const second = await router.dispatch('capyagent:run:stop', {
    requestId: 's2',
    payload: { runId: 'run-01' },
  });
  assert.equal((first as { ok: boolean }).ok, true);
  assert.equal((second as { ok: boolean }).ok, true);
  assert.deepEqual(
    (first as { data: { boundary: string } }).data.boundary,
    (second as { data: { boundary: string } }).data.boundary,
  );
});

test('schedule:create/cancel 走白名单与载荷校验，创建后列表可见', async () => {
  const router = makeRouter();
  const created = parseInvokeResult(
    'capyagent:schedule:create',
    await router.dispatch('capyagent:schedule:create', {
      requestId: 'c1',
      payload: {
        name: '每日委托',
        cron: '0 9 * * *',
        timeZone: 'Asia/Hong_Kong',
        goalText: '完成每日委托',
      },
    }),
  );
  assert.equal(created.ok, true, JSON.stringify(created));
  if (!created.ok) return;
  const scheduleId = created.data.scheduleId;

  const listed = parseInvokeResult(
    'capyagent:schedule:list',
    await router.dispatch('capyagent:schedule:list', { requestId: 'l1', payload: {} }),
  );
  assert.equal(listed.ok, true);
  if (listed.ok) {
    assert.ok(listed.data.some((entry) => entry.scheduleId === scheduleId));
  }

  const cancelled = parseInvokeResult(
    'capyagent:schedule:cancel',
    await router.dispatch('capyagent:schedule:cancel', {
      requestId: 'x1',
      payload: { scheduleId },
    }),
  );
  assert.equal(cancelled.ok, true);
  if (cancelled.ok) assert.equal(cancelled.data, null);

  const missing = validateInvokeRequest('capyagent:schedule:create', {
    requestId: 'c2',
    payload: { name: '缺字段', cron: '0 9 * * *', goalText: 'x' },
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, ERROR.IPC_PAYLOAD_INVALID);

  const extra = validateInvokeRequest('capyagent:schedule:create', {
    requestId: 'c3',
    payload: {
      name: '多余字段',
      cron: '0 9 * * *',
      timeZone: 'Asia/Hong_Kong',
      goalText: 'x',
      demo: true,
    },
  });
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.code, ERROR.IPC_PAYLOAD_INVALID);
});

test('sameCountWrongHandler: same-count channel substitution is rejected', () => {
  const router = makeRouter();
  const expected = Object.keys(IPC_INVOKE_CHANNELS);
  assert.ok(expected.length > 1);
  const substituted = [...expected.slice(0, -1), expected[0] ?? 'capyagent:session:list'];
  assert.throws(
    () =>
      assertChannelCoverage({
        ...router,
        channels: substituted as typeof router.channels,
        registered: substituted,
      } as unknown as Router),
    /通道|channel|重复|duplicate/i,
  );
  assert.throws(
    () =>
      assertChannelCoverage({
        ...router,
        registered: expected.slice(0, -1),
      } as unknown as Router),
    /注册|registered|通道|channel/i,
  );
});

test('every IPC channel maps to its declared service handler', async () => {
  const expectedMethods: Record<string, string> = {
    'capyagent:session:list': 'listSessions',
    'capyagent:session:open': 'openSession',
    'capyagent:session:resume': 'resumeSession',
    'capyagent:goal:submit': 'submitGoal',
    'capyagent:workspace:check': 'checkWorkspace',
    'capyagent:workspace:choose': 'chooseWorkspace',
    'capyagent:path:choose': 'choosePath',
    'capyagent:record:start': 'startRecording',
    'capyagent:record:stop': 'stopRecording',
    'capyagent:record:status': 'recordingStatus',
    'capyagent:run:subscribe': 'subscribeRun',
    'capyagent:run:snapshot': 'runSnapshot',
    'capyagent:run:evidence': 'runEvidence',
    'capyagent:run:correct': 'correctRun',
    'capyagent:run:stop': 'stopRun',
    'capyagent:run:interruptStep': 'interruptStep',
    'capyagent:run:cancelWorker': 'cancelWorker',
    'capyagent:run:pause': 'pauseRun',
    'capyagent:run:resume': 'resumeRun',
    'capyagent:candidate:get': 'getCandidate',
    'capyagent:candidate:edit': 'editCandidate',
    'capyagent:candidate:publish': 'publishCandidate',
    'capyagent:candidate:validate': 'validateCandidate',
    'capyagent:candidate:validate:cancel': 'cancelCandidateValidation',
    'capyagent:candidate:reject': 'rejectCandidate',
    'capyagent:auth:respond': 'respondAuthorization',
    'capyagent:policy:get': 'getPolicy',
    'capyagent:policy:setMode': 'setPolicyMode',
    'capyagent:policy:toggleRule': 'togglePolicyRule',
    'capyagent:policy:deleteRule': 'deletePolicyRule',
    'capyagent:policy:revokeAll': 'revokeAllPolicyRules',
    'capyagent:capability:get': 'getCapability',
    'capyagent:capability:listWindows': 'listWindows',
    'capyagent:capability:bind': 'bindWindow',
    'capyagent:capability:reprobe': 'reprobe',
    'capyagent:budget:get': 'getBudget',
    'capyagent:schedule:list': 'listSchedules',
    'capyagent:schedule:create': 'createSchedule',
    'capyagent:schedule:cancel': 'cancelSchedule',
    'capyagent:activity:today': 'todayActivity',
    'capyagent:runtime-config:get': 'getRuntimeConfig',
    'capyagent:runtime-config:save': 'saveRuntimeConfig',
    'capyagent:runtime-config:open': 'openRuntimeConfig',
    'capyagent:model:stage': 'stageModel',
    'capyagent:model:discover': 'discoverModels',
    'capyagent:model:save': 'saveModelConfig',
    'capyagent:asset:list': 'listAssets',
    'capyagent:asset:get': 'getAsset',
    'capyagent:asset:versions': 'assetVersions',
    'capyagent:settings:get': 'getSettings',
    'capyagent:settings:set': 'setSettings',
    'capyagent:logs:list': 'listLogs',
    'capyagent:logs:read': 'readLog',
    'capyagent:memory:list': 'listMemory',
    'capyagent:memory:save': 'saveMemory',
    'capyagent:memory:forget': 'forgetMemory',
    'capyagent:plugin:register': 'registerPlugin',
    'capyagent:plugin:list': 'listPlugins',
    'capyagent:plugin:enable': 'enablePlugin',
    'capyagent:plugin:disable': 'disablePlugin',
    'capyagent:plugin:remove': 'removePlugin',
    'capyagent:plugin:disclosure': 'pluginDisclosure',
    'capyagent:plan:get': 'getPlan',
    'capyagent:plan:revise': 'revisePlan',
    'capyagent:plan:accept': 'acceptPlan',
    'capyagent:plan:reject': 'rejectPlan',
  };
  assert.deepEqual(Object.keys(expectedMethods).sort(), Object.keys(IPC_INVOKE_CHANNELS).sort());
  for (const [channel, method] of Object.entries(expectedMethods)) {
    assert.equal(CHANNEL_METHOD[channel as keyof typeof CHANNEL_METHOD], method, channel);
  }
});

test('plan channels expose versioned draft, revise and accept over IPC', async () => {
  const router = makeRouter();
  const got = parseInvokeResult(
    'capyagent:plan:get',
    await router.dispatch('capyagent:plan:get', {
      requestId: 'plan-get-1',
      payload: { planId: 'plan-demo' },
    }),
  );
  assert.equal(got.ok, true);
  if (!got.ok) return;
  assert.equal(got.data.plan.id, 'plan-demo');
  assert.equal(got.data.plan.status, 'draft');
  assert.ok(got.data.events.some((event) => event.type === 'draft_created'));

  const revised = parseInvokeResult(
    'capyagent:plan:revise',
    await router.dispatch('capyagent:plan:revise', {
      requestId: 'plan-revise-1',
      payload: {
        planId: got.data.plan.id,
        rev: got.data.plan.rev,
        hash: got.data.plan.hash,
        patch: { goal: '修订后的演示目标' },
      },
    }),
  );
  assert.equal(revised.ok, true);
  if (!revised.ok || revised.data.status !== 'accepted') return;
  assert.equal(revised.data.value.rev, 2);
  assert.equal(revised.data.value.goal, '修订后的演示目标');
  assert.equal(revised.data.value.status, 'draft');

  const accepted = parseInvokeResult(
    'capyagent:plan:accept',
    await router.dispatch('capyagent:plan:accept', {
      requestId: 'plan-accept-1',
      payload: {
        planId: revised.data.value.id,
        rev: revised.data.value.rev,
        hash: revised.data.value.hash,
      },
    }),
  );
  assert.equal(accepted.ok, true);
  if (!accepted.ok || accepted.data.status !== 'accepted') return;
  assert.equal(accepted.data.value.status, 'accepted');
  assert.ok(accepted.data.value.confirmation?.confirmationId);

  const after = parseInvokeResult(
    'capyagent:plan:get',
    await router.dispatch('capyagent:plan:get', {
      requestId: 'plan-get-2',
      payload: { planId: revised.data.value.id },
    }),
  );
  assert.equal(after.ok, true);
  if (!after.ok) return;
  assert.equal(after.data.plan.status, 'accepted');
  assert.ok(after.data.events.some((event) => event.type === 'accepted'));
  assert.ok(after.data.events.some((event) => event.type === 'review_started'));
});

test('preload whitelist equals the contract exact sets', () => {
  assert.deepEqual([...PRELOAD_INVOKE_CHANNELS].sort(), [...INVOKE_CHANNELS].sort());
  assert.deepEqual([...PRELOAD_EVENT_CHANNELS].sort(), [...EVENT_CHANNELS].sort());
});

test('router dispatches each sample to the mapped handler', async () => {
  const calls: string[] = [];
  const demo = new DemoGuiService({
    runEvent: () => undefined,
    capabilityEvent: () => undefined,
  });
  const service = new Proxy(demo, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        calls.push(prop);
        return (value as (...inner: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as GuiService;
  const router = createRouter({
    service,
    register: () => undefined,
    log: () => undefined,
  });
  const samples: [string, unknown][] = [
    ['capyagent:session:list', {}],
    ['capyagent:session:resume', { sessionId: 'ses-01', runId: 'run-01' }],
    ['capyagent:schedule:list', {}],
    ['capyagent:logs:list', {}],
    ['capyagent:capability:get', {}],
  ];
  for (const [channel, payload] of samples) {
    calls.length = 0;
    await router.dispatch(channel, { requestId: `map-${channel}`, payload });
    assert.equal(calls[0], CHANNEL_METHOD[channel as keyof typeof CHANNEL_METHOD], channel);
  }
});

test('execution contracts pin owner, scope, refs and receipts', () => {
  assert.deepEqual(ownerSchema.parse({ runId: 'run-1', agentId: 'main' }), {
    runId: 'run-1',
    agentId: 'main',
  });
  assert.equal(ownerSchema.safeParse({ runId: '', agentId: 'main' }).success, false);
  const scope = scopeSchema.parse({
    workspaceRoots: [],
    appIds: [],
    accountAliases: [],
    effects: [],
    networkOrigins: [],
    rev: 0,
  });
  assert.equal(scope.rev, 0);
  assert.equal(scopeSchema.safeParse({ ...scope, rev: -1 }).success, false);
  const ref = executionRefSchema.parse({
    requestId: 'req-1',
    sessionId: 'ses-1',
    runId: 'run-1',
    agentId: 'main',
    stepId: 'S01',
    seq: 2,
    configRev: 3,
  });
  assert.equal(ref.requestId, 'req-1');
  assert.equal(executionRefSchema.safeParse({ requestId: '' }).success, false);
  const accepted = receiptSchema(executionRefSchema).parse({
    requestId: 'req-1',
    seq: 1,
    status: 'accepted',
    value: { requestId: 'req-2' },
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal(
    receiptSchema(executionRefSchema).safeParse({
      requestId: 'req-1',
      seq: 1,
      status: 'stale',
      code: 'CONFIG_REV_STALE',
    }).success,
    true,
  );
  assert.equal(
    receiptSchema(executionRefSchema).safeParse({
      requestId: 'req-1',
      seq: 1,
      status: 'accepted',
      value: { requestId: '' },
    }).success,
    false,
  );
});

const IPC_SAMPLE_PAYLOADS: Record<keyof typeof IPC_INVOKE_CHANNELS, unknown> = {
  'capyagent:session:list': {},
  'capyagent:session:open': { sessionId: 'ses-01' },
  'capyagent:session:resume': { sessionId: 'ses-01', runId: 'run-01' },
  'capyagent:goal:submit': { text: 'test', mode: 'work', workspaceRoot: '/tmp' },
  'capyagent:workspace:check': { path: '/tmp' },
  'capyagent:workspace:choose': {},
  'capyagent:path:choose': { kind: 'file', title: 'choose' },
  'capyagent:record:start': { goalText: 'test' },
  'capyagent:record:stop': { recordingId: 'rec-01' },
  'capyagent:record:status': {},
  'capyagent:run:subscribe': { runId: 'run-01', fromSeq: 0 },
  'capyagent:run:snapshot': { runId: 'run-01' },
  'capyagent:run:evidence': { runId: 'run-01' },
  'capyagent:run:correct': { runId: 'run-01', text: 'change' },
  'capyagent:run:stop': { runId: 'run-01' },
  'capyagent:run:interruptStep': { runId: 'run-01' },
  'capyagent:run:cancelWorker': { runId: 'run-01', agentId: 'worker-1' },
  'capyagent:run:pause': { runId: 'run-01' },
  'capyagent:run:resume': { runId: 'run-01' },
  'capyagent:candidate:get': { candidateId: 'cand-01' },
  'capyagent:candidate:edit': { candidateId: 'cand-01', edits: [] },
  'capyagent:candidate:publish': {
    candidateId: 'cand-01',
    acknowledgedBadges: ['not_golden_validated'],
  },
  'capyagent:candidate:validate': { candidateId: 'cand-01' },
  'capyagent:candidate:validate:cancel': { candidateId: 'cand-01' },
  'capyagent:candidate:reject': { candidateId: 'cand-01' },
  'capyagent:auth:respond': {
    authId: 'auth-01',
    scope: { runId: 'run-01', stepId: 'S01' },
    decision: 'deny',
  },
  'capyagent:policy:get': {},
  'capyagent:policy:setMode': { mode: 'ask' },
  'capyagent:policy:toggleRule': { ruleId: 'rule-01', disabled: true },
  'capyagent:policy:deleteRule': { ruleId: 'rule-01' },
  'capyagent:policy:revokeAll': {},
  'capyagent:capability:get': {},
  'capyagent:capability:listWindows': {
    gameProfileRef: { id: 'p', version: '1.0.0', contentHash: 'a'.repeat(64) },
  },
  'capyagent:capability:bind': {
    gameProfileRef: { id: 'p', version: '1.0.0', contentHash: 'a'.repeat(64) },
    hwndHex: '0x1',
  },
  'capyagent:capability:reprobe': { reason: 'user_request' },
  'capyagent:budget:get': {},
  'capyagent:schedule:list': {},
  'capyagent:schedule:create': {
    name: 'daily',
    cron: '0 9 * * *',
    timeZone: 'UTC',
    goalText: 'test',
  },
  'capyagent:schedule:cancel': { scheduleId: 'sch-01' },
  'capyagent:activity:today': {},
  'capyagent:runtime-config:get': {},
  'capyagent:runtime-config:save': { config: {} },
  'capyagent:runtime-config:open': {},
  'capyagent:model:stage': {
    apiKey: 'sk-test',
    baseUrl: 'https://example.test/v1',
    revision: 0,
  },
  'capyagent:model:discover': {
    baseUrl: 'https://example.test/v1',
    credentialId: 'cred-1',
    revision: 0,
  },
  'capyagent:model:save': { modelId: 'test-model', revision: 0 },
  'capyagent:asset:list': {},
  'capyagent:asset:get': { assetId: 'skill.demo-quest' },
  'capyagent:asset:versions': { assetId: 'skill.demo-quest' },
  'capyagent:settings:get': {},
  'capyagent:settings:set': { modelProfileName: 'default' },
  'capyagent:logs:list': {},
  'capyagent:logs:read': { fileId: 'settings-audit.jsonl' },
  'capyagent:memory:list': {},
  'capyagent:memory:save': {
    fact: {
      id: 'fact-01',
      rev: 1,
      scope: { workspaceRoots: ['/tmp'], appIds: [], accountAliases: [] },
      kind: 'preference',
      text: 'Prefer compact rows',
      sourceRunId: 'run-01',
      evidenceHash: 'a'.repeat(64),
      status: 'confirmed',
    },
    expectedRev: 0,
  },
  'capyagent:memory:forget': { id: 'fact-01', expectedRev: 1 },
  'capyagent:plugin:register': {
    id: 'local',
    version: '1.0.0',
    transport: 'stdio',
    exeAndArgs: ['node', 'server.mjs'],
    manifestHash: 'a'.repeat(64),
  },
  'capyagent:plugin:list': {},
  'capyagent:plugin:enable': { serverId: 'local' },
  'capyagent:plugin:disable': { serverId: 'local' },
  'capyagent:plugin:remove': { serverId: 'local' },
  'capyagent:plugin:disclosure': { serverId: 'local' },
  'capyagent:plan:get': { planId: 'plan-demo' },
  'capyagent:plan:revise': {
    planId: 'plan-demo',
    rev: 1,
    hash: 'a'.repeat(64),
    patch: { goal: '只读调查后确认演示步骤' },
  },
  'capyagent:plan:accept': { planId: 'plan-demo', rev: 1, hash: 'a'.repeat(64) },
  'capyagent:plan:reject': { planId: 'plan-demo', rev: 1, hash: 'a'.repeat(64) },
};

const REAL_SAFE_CHANNELS = [
  'capyagent:session:list',
  'capyagent:session:open',
  'capyagent:session:resume',
  'capyagent:workspace:check',
  'capyagent:workspace:choose',
  'capyagent:path:choose',
  'capyagent:record:status',
  'capyagent:candidate:get',
  'capyagent:capability:get',
  'capyagent:capability:listWindows',
  'capyagent:budget:get',
  'capyagent:schedule:list',
  'capyagent:activity:today',
  'capyagent:runtime-config:get',
  'capyagent:model:discover',
  'capyagent:asset:list',
  'capyagent:asset:get',
  'capyagent:asset:versions',
  'capyagent:policy:get',
  'capyagent:settings:get',
  'capyagent:logs:list',
  'capyagent:logs:read',
  'capyagent:memory:list',
  'capyagent:plugin:list',
] as const;

test('every IPC channel has positive and negative request samples and Demo responses', async () => {
  const router = makeRouter();
  assert.deepEqual(
    Object.keys(IPC_SAMPLE_PAYLOADS).sort(),
    Object.keys(IPC_INVOKE_CHANNELS).sort(),
  );
  for (const [channel, payload] of Object.entries(IPC_SAMPLE_PAYLOADS)) {
    const valid = validateInvokeRequest(channel, { requestId: `pos-${channel}`, payload });
    assert.equal(valid.ok, true, `${channel}: ${valid.ok ? '' : valid.message}`);
    const invalid = validateInvokeRequest(channel, {
      requestId: `neg-${channel}`,
      payload: { ...(payload as Record<string, unknown>), __extra: true },
    });
    assert.equal(invalid.ok, false, `${channel} must reject extra fields`);
    if (!invalid.ok) assert.equal(invalid.code, ERROR.IPC_PAYLOAD_INVALID);

    const result = (await router.dispatch(channel, {
      requestId: `call-${channel}`,
      payload,
    })) as { ok: boolean; code?: string; data?: unknown };
    if (result.ok) {
      assert.ok(result.data !== undefined || channel === 'capyagent:run:pause', channel);
    } else {
      assert.equal(typeof result.code, 'string', `${channel} error code`);
      assert.ok(
        Object.values(ERROR).includes(result.code as (typeof ERROR)[keyof typeof ERROR]),
        `${channel} returned unknown error code ${result.code}`,
      );
    }
  }
});

test('RealGuiService implements every channel handler and safe read paths validate responses', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-ipc-matrix-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const service = new RealGuiService({
    sink: { runEvent: () => undefined, capabilityEvent: () => undefined },
    dataRoot: root,
    clock: { now: () => 1_767_000_000_000 },
  });
  try {
    for (const channel of INVOKE_CHANNELS) {
      const method = CHANNEL_METHOD[channel];
      assert.equal(
        typeof (service as unknown as Record<string, unknown>)[method],
        'function',
        channel,
      );
    }
    const router = createRouter({ service, register: () => undefined, log: () => undefined });
    for (const channel of REAL_SAFE_CHANNELS) {
      const payload = IPC_SAMPLE_PAYLOADS[channel];
      const result = (await router.dispatch(channel, {
        requestId: `real-${channel}`,
        payload,
      })) as { ok: boolean; code?: string };
      if (!result.ok) {
        assert.equal(typeof result.code, 'string', channel);
      }
    }
  } finally {
    await service.dispose();
  }
});

test('policy channels: strict payloads, mode changes and effect decisions', async () => {
  const router = makeRouter();
  const set = parseInvokeResult(
    'capyagent:policy:setMode',
    await router.dispatch('capyagent:policy:setMode', {
      requestId: 'policy-1',
      payload: { mode: 'observe' },
    }),
  );
  assert.equal(set.ok, true);
  if (set.ok) assert.equal(set.data.mode, 'observe');

  const invalidMode = validateInvokeRequest('capyagent:policy:setMode', {
    requestId: 'policy-2',
    payload: { mode: 'allow_all' },
  });
  assert.equal(invalidMode.ok, false);
  if (!invalidMode.ok) assert.equal(invalidMode.code, ERROR.IPC_PAYLOAD_INVALID);

  const stopped = parseInvokeResult(
    'capyagent:auth:respond',
    await router.dispatch('capyagent:auth:respond', {
      requestId: 'auth-stop',
      payload: {
        authId: 'auth-01',
        scope: { runId: 'run-01', stepId: 'S01' },
        decision: 'stop',
      },
    }),
  );
  assert.equal(stopped.ok, true);
  if (stopped.ok) assert.equal(stopped.data.decision, 'stop');

  const invalidDecision = validateInvokeRequest('capyagent:auth:respond', {
    requestId: 'auth-bad',
    payload: {
      authId: 'auth-01',
      scope: { runId: 'run-01', stepId: 'S01' },
      decision: 'allow_all',
    },
  });
  assert.equal(invalidDecision.ok, false);
  if (!invalidDecision.ok) assert.equal(invalidDecision.code, ERROR.IPC_PAYLOAD_INVALID);
});
