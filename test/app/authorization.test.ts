import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type EffectAuthorizationOptions,
  EffectAuthorizationService,
  PolicyAuthorizationGate,
} from '../../src/app/authorization.js';
import {
  type AuthorizationPrompt,
  authorizationPromptSchema,
  type Effect,
  type EffectDecision,
  MAX_APPROVAL_TTL_MS,
  type RulePreview,
  redactGrant,
} from '../../src/contracts/effect.js';
import { ERROR } from '../../src/contracts/errors.js';
import type { Scope } from '../../src/contracts/execution.js';
import type { AuthorizationRequest } from '../../src/core/loop/ports.js';

/**
 * 授权门（TRD §4.10A、PRD §8.2）。
 *
 * 覆盖三种策略的正反面：只读/可逆自动放行，无人值守拒绝危险动作，
 * 有人值守时由回调决定；回调缺失或自己出错都落在“不执行”一侧。
 */

function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    runId: 'run-1',
    stepId: 'step-001',
    actionDigest: 'a'.repeat(64),
    sideEffect: 'dangerous',
    ...overrides,
  };
}

test('read-only and reversible actions are granted without asking', async () => {
  let asked = 0;
  const gate = new PolicyAuthorizationGate({
    confirm: async () => {
      asked += 1;
      return false;
    },
  });

  for (const sideEffect of ['readOnly', 'reversible'] as const) {
    const decision = await gate.request(request({ sideEffect }));
    assert.equal(decision.granted, true);
    assert.equal(decision.reason, 'auto_grant');
  }
  assert.equal(asked, 0, 'auto-granted levels must not open a confirmation card');
});

test('a dangerous action in an unattended run is denied without asking', async () => {
  let asked = 0;
  const gate = new PolicyAuthorizationGate({
    unattended: true,
    confirm: async () => {
      asked += 1;
      return true;
    },
  });

  const decision = await gate.request(request({ sideEffect: 'dangerous' }));
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'unattended_dangerous');
  assert.equal(asked, 0, 'nobody is there to answer; do not ask');
});

test('an irreversible action is decided by the callback when someone is watching', async () => {
  const asked: AuthorizationRequest[] = [];
  const gate = new PolicyAuthorizationGate({
    confirm: async (incoming) => {
      asked.push(incoming);
      return true;
    },
  });

  const decision = await gate.request(request({ sideEffect: 'irreversible' }));
  assert.equal(decision.granted, true);
  assert.equal(decision.reason, 'confirmed');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.stepId, 'step-001');
});

test('a refusal from the callback is reported as refused', async () => {
  const gate = new PolicyAuthorizationGate({ confirm: async () => false });
  const decision = await gate.request(request());
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'refused');
});

test('without a confirmation channel the dangerous action is denied', async () => {
  const gate = new PolicyAuthorizationGate();
  const decision = await gate.request(request());
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'no_confirmation_channel');
});

test('a throwing callback denies instead of letting the action through', async () => {
  const gate = new PolicyAuthorizationGate({
    confirm: async () => {
      throw new Error('card window crashed');
    },
  });
  const decision = await gate.request(request({ sideEffect: 'irreversible' }));
  assert.equal(decision.granted, false);
  assert.equal(decision.reason, 'confirmation_failed');
});

test('every decision carries a unique authId', async () => {
  const gate = new PolicyAuthorizationGate({ confirm: async () => true });
  const seen = new Set<string>();
  for (let index = 0; index < 5; index += 1) {
    const decision = await gate.request(request({ stepId: `step-00${index}` }));
    assert.equal(seen.has(decision.authId), false, `duplicate authId ${decision.authId}`);
    seen.add(decision.authId);
    assert.match(decision.authId, /^auth-run-1-step-00\d-\d+$/);
  }
});

/* ------------------------------------------- exact-effect authorization (0.2) */

const T06_START = Date.UTC(2026, 0, 1, 0, 0, 0);
const T06_ROOT = 'C:\\Workspace\\Capy';
const T06_EXE = 'C:\\Program Files\\CapyTool\\tool.exe';
const T06_CWD = 'C:\\Workspace\\Capy\\project';
const T06_SCOPE: Scope = {
  workspaceRoots: [T06_ROOT],
  appIds: ['app-capy'],
  accountAliases: ['acct-main'],
  effects: [
    'readFile',
    'screenshot',
    'clipboardRead',
    'launchApp',
    'command',
    'shell',
    'writeFile',
    'tap',
    'osClick',
    'clipboardWrite',
    'networkSend',
    'pluginCall',
    'backgroundAction',
  ],
  networkOrigins: ['https://api.example.com'],
  rev: 5,
};

function t06Clock(start = T06_START) {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    set(value: number) {
      current = value;
    },
  };
}

function t06Effect(overrides: Partial<Effect> = {}): Effect {
  return {
    id: 'eff-1',
    runId: 'run-1',
    agentId: 'agent-main',
    stepId: 'step-1',
    kind: 'command',
    resource: T06_EXE,
    normalizedArgsHash: 'args-hash',
    scopeRev: T06_SCOPE.rev,
    leaseGeneration: 1,
    risk: 'reversible',
    expiresAt: new Date(T06_START + 120_000).toISOString(),
    workspace: T06_ROOT,
    exeRealPath: T06_EXE,
    exeHash: 'a'.repeat(64),
    argv: ['--plan', 'demo'],
    cwdRealPath: T06_CWD,
    envDigest: 'b'.repeat(64),
    toolVersion: '0.2.0',
    intent: '运行工具检查项目',
    target: 'demo',
    parent: { runId: 'run-parent', agentId: 'agent-parent', stepId: 'step-0' },
    ...overrides,
  };
}

function t06ReadEffect(overrides: Partial<Effect> = {}): Effect {
  return {
    id: 'eff-read',
    runId: 'run-1',
    agentId: 'agent-main',
    stepId: 'step-2',
    kind: 'readFile',
    resource: `${T06_ROOT}\\notes.txt`,
    normalizedArgsHash: 'args-hash-read',
    scopeRev: T06_SCOPE.rev,
    risk: 'readOnly',
    expiresAt: new Date(T06_START + 120_000).toISOString(),
    workspace: T06_ROOT,
    intent: '读取笔记',
    target: 'notes.txt',
    ...overrides,
  };
}

function t06Screenshot(overrides: Partial<Effect> = {}): Effect {
  return {
    ...t06ReadEffect(),
    id: 'eff-shot',
    kind: 'screenshot',
    resource: 'screen:main',
    sensitive: true,
    ...overrides,
  };
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

function makeT06Service(
  overrides: Partial<EffectAuthorizationOptions> & { clock?: ReturnType<typeof t06Clock> } = {},
) {
  const { clock: providedClock, ...rest } = overrides;
  const clock = providedClock ?? t06Clock();
  const service = new EffectAuthorizationService({
    mode: 'ask',
    scope: T06_SCOPE,
    clock,
    ...rest,
  });
  return { service, clock };
}

function dispatchCount(
  service: EffectAuthorizationService,
  grantId: string,
  effect: Effect,
): number {
  try {
    service.consume(grantId, effect);
    return 1;
  } catch {
    return 0;
  }
}

test('exact effect: 60s single-use approval, redacted receipt and audit', async () => {
  const prompts: AuthorizationPrompt[] = [];
  const confirm = async (prompt: AuthorizationPrompt): Promise<EffectDecision> => {
    prompts.push(prompt);
    return 'approve_once';
  };
  const { service } = makeT06Service({
    confirm,
    approvalTtlMs: MAX_APPROVAL_TTL_MS * 10,
  });
  const effect = t06Effect();
  const receipt = await service.authorize(effect, new AbortController().signal);
  assert.equal(receipt.status, 'accepted');
  if (receipt.status !== 'accepted') return;
  const grant = receipt.value;
  assert.equal(grant.effectId, effect.id);
  assert.equal(grant.decision, 'user_once');
  assert.equal(grant.effectDigest.length, 64);
  assert.equal(grant.revocationRev, service.revocationRev);
  assert.equal(grant.expiresAt, new Date(T06_START + MAX_APPROVAL_TTL_MS).toISOString());

  const redacted = redactGrant(grant);
  assert.deepEqual(redacted, {
    grantId: grant.grantId,
    effectId: grant.effectId,
    decision: 'user_once',
    expiresAt: grant.expiresAt,
  });
  assert.equal('effectDigest' in redacted, false);
  assert.equal('principal' in redacted, false);

  const prompt = prompts[0];
  assert.ok(prompt !== undefined);
  assert.equal(authorizationPromptSchema.safeParse(prompt).success, true);
  assert.equal(prompt.requester.runId, 'run-1');
  assert.equal(prompt.requester.agentId, 'agent-main');
  assert.equal(prompt.parent?.runId, 'run-parent');
  assert.equal(prompt.parent?.stepId, 'step-0');
  assert.equal(prompt.intent, '运行工具检查项目');
  assert.equal(prompt.target, 'demo');
  assert.equal(prompt.argv.join(' '), '--plan demo');
  assert.equal(prompt.cwd, T06_CWD);
  assert.equal(prompt.risk, 'reversible');
  assert.equal(prompt.reversible, true);
  assert.equal(prompt.lowRisk, true);
  assert.equal(prompt.rulePreview?.exeRealPath, T06_EXE);

  assert.equal(dispatchCount(service, grant.grantId, effect), 1);
  assert.equal(service.tryConsume(grant.grantId, effect).ok, false, 'second consume is rejected');
  assert.equal(
    service.audit().some((entry) => entry.decision === 'consumed'),
    true,
  );
});

test('approval expiry is capped by the effect expiry and by 60s', async () => {
  const { service, clock } = makeT06Service({ confirm: async () => 'approve_once' });
  const long = t06Effect({
    id: 'eff-long',
    expiresAt: new Date(T06_START + 300_000).toISOString(),
  });
  const receipt = await service.authorize(long, new AbortController().signal);
  assert.equal(receipt.status, 'accepted');
  if (receipt.status !== 'accepted') return;
  assert.equal(receipt.value.expiresAt, new Date(T06_START + MAX_APPROVAL_TTL_MS).toISOString());
  clock.advance(MAX_APPROVAL_TTL_MS);
  assert.equal(dispatchCount(service, receipt.value.grantId, long), 0);

  const shortClock = t06Clock();
  const { service: shortService } = makeT06Service({
    clock: shortClock,
    confirm: async () => 'approve_once',
  });
  const short = t06Effect({
    id: 'eff-short',
    expiresAt: new Date(T06_START + 5_000).toISOString(),
  });
  const shortReceipt = await shortService.authorize(short, new AbortController().signal);
  assert.equal(shortReceipt.status, 'accepted');
  if (shortReceipt.status !== 'accepted') return;
  assert.equal(shortReceipt.value.expiresAt, short.expiresAt);
  shortClock.advance(5_000);
  assert.equal(dispatchCount(shortService, shortReceipt.value.grantId, short), 0);
});

test('changed effect is not approved: no dispatch for parameter, cwd, generation, agent, workspace or plugin change', async () => {
  const { service } = makeT06Service({ confirm: async () => 'approve_once' });
  const effect = t06Effect();
  const receipt = await service.authorize(effect, new AbortController().signal);
  assert.equal(receipt.status, 'accepted');
  if (receipt.status !== 'accepted') return;

  const mutations: readonly [string, Partial<Effect>][] = [
    ['argv', { argv: ['--plan', 'other'] }],
    ['cwd', { cwdRealPath: 'C:\\Workspace\\Capy\\other' }],
    ['lease generation', { leaseGeneration: 2 }],
    ['subagent', { agentId: 'agent-worker-2' }],
    ['workspace', { workspace: 'C:\\Workspace\\Capy\\project' }],
    ['plugin version', { pluginVersion: '9.9.9' }],
    ['plugin id', { pluginId: 'plugin-x' }],
    ['expiresAt', { expiresAt: new Date(T06_START + 90_000).toISOString() }],
    ['risk claim', { risk: 'readOnly' }],
    ['planApproved', { planApproved: true }],
    ['authorizationRef', { authorizationRef: 'auth-old' }],
    ['modelReportedRisk', { modelReportedRisk: 'readOnly' }],
  ];
  let dispatched = 0;
  for (const [label, change] of mutations) {
    const changed = t06Effect(change);
    dispatched += dispatchCount(service, receipt.value.grantId, changed);
    assert.equal(
      service.tryConsume(receipt.value.grantId, changed).ok,
      false,
      `${label} must not dispatch`,
    );
  }
  assert.equal(dispatched, 0, 'no changed effect may dispatch');
  assert.equal(service.tryConsume(receipt.value.grantId, t06Effect({ id: 'other-id' })).ok, false);
  assert.equal(service.tryConsume('grant-unknown', effect).ok, false);
  assert.equal(dispatchCount(service, receipt.value.grantId, effect), 1);
});

test('denyDuringWait: deny, timeout, abort, close, revocation and stop all dispatch zero', async () => {
  {
    const { service } = makeT06Service({ confirm: async () => 'deny' });
    const receipt = await service.authorize(t06Effect(), new AbortController().signal);
    assert.equal(receipt.status, 'rejected');
  }

  {
    const { service } = makeT06Service({
      promptTimeoutMs: 10,
      confirm: async () => deferred<EffectDecision>().promise,
    });
    const receipt = await service.authorize(t06Effect(), new AbortController().signal);
    assert.equal(receipt.status, 'stale');
    assert.equal(
      service.audit().some((entry) => entry.source === 'timeout' && entry.decision === 'stale'),
      true,
    );
  }

  {
    const started = deferred<AuthorizationPrompt>();
    const { service } = makeT06Service({
      confirm: (prompt) => {
        started.resolve(prompt);
        return deferred<EffectDecision>().promise;
      },
    });
    const controller = new AbortController();
    const pending = service.authorize(t06Effect(), controller.signal);
    await started.promise;
    assert.equal(service.pendingCount(), 1);
    controller.abort();
    const receipt = await pending;
    assert.equal(receipt.status, 'rejected');
    assert.equal(service.pendingCount(), 0);
  }

  {
    const started = deferred<AuthorizationPrompt>();
    const { service } = makeT06Service({
      confirm: (prompt) => {
        started.resolve(prompt);
        return deferred<EffectDecision>().promise;
      },
    });
    const pending = service.authorize(t06Effect(), new AbortController().signal);
    await started.promise;
    service.close();
    assert.equal((await pending).status, 'rejected');
    assert.equal(
      service.audit().some((entry) => entry.source === 'closed' && entry.decision === 'rejected'),
      true,
    );
    assert.equal(
      (await service.authorize(t06Effect(), new AbortController().signal)).status,
      'rejected',
    );
  }

  {
    const started = deferred<AuthorizationPrompt>();
    const { service } = makeT06Service({
      confirm: (prompt) => {
        started.resolve(prompt);
        return deferred<EffectDecision>().promise;
      },
    });
    const pending = service.authorize(t06Effect(), new AbortController().signal);
    await started.promise;
    service.revokeAll();
    assert.equal((await pending).status, 'rejected');
    assert.equal(
      service
        .audit()
        .some((entry) => entry.source === 'revocation' && entry.decision === 'rejected'),
      true,
    );
  }

  {
    let stops = 0;
    const { service } = makeT06Service({
      confirm: async () => 'stop',
      onStop: () => {
        stops += 1;
      },
    });
    const receipt = await service.authorize(t06Effect(), new AbortController().signal);
    assert.equal(receipt.status, 'rejected');
    assert.equal(stops, 1);
  }

  {
    const started = deferred<AuthorizationPrompt>();
    const decision = deferred<EffectDecision>();
    const { service } = makeT06Service({
      confirm: (prompt) => {
        started.resolve(prompt);
        return decision.promise;
      },
    });
    const pending = service.authorize(t06Effect(), new AbortController().signal);
    await started.promise;
    service.setMode('observe');
    decision.resolve('approve_once');
    assert.equal((await pending).status, 'rejected');
    assert.equal(
      service.audit().some((entry) => entry.decision === 'rejected' && entry.source === 'scope'),
      true,
    );
  }
});

test('plan approval, old authorizationRef and model self-report never bypass the floor', async () => {
  let asked = 0;
  const { service } = makeT06Service({
    mode: 'observe',
    confirm: async () => {
      asked += 1;
      return 'approve_once';
    },
  });
  const disguised = t06Effect({
    kind: 'shell',
    resource: 'shutdown /s /t 0',
    argv: ['/s', '/t', '0'],
    risk: 'readOnly',
    planApproved: true,
    authorizationRef: 'auth-old-run',
    modelReportedRisk: 'readOnly',
  });
  const receipt = await service.authorize(disguised, new AbortController().signal);
  assert.equal(receipt.status, 'rejected');
  assert.equal(asked, 0);
  assert.equal(
    service.audit().some((entry) => entry.source === 'hard_deny' && entry.decision === 'rejected'),
    true,
  );

  const observed = await service.authorize(
    t06Effect({
      id: 'eff-observe-command',
      planApproved: true,
      authorizationRef: 'auth-old-run',
      modelReportedRisk: 'readOnly',
    }),
    new AbortController().signal,
  );
  assert.equal(observed.status, 'rejected');
  assert.equal(asked, 0);

  const plan = makeT06Service({ mode: 'ask', planMode: true, confirm: async () => 'approve_once' });
  assert.equal(
    (await plan.service.authorize(t06Effect(), new AbortController().signal)).status,
    'rejected',
  );
  assert.equal(
    (await plan.service.authorize(t06ReadEffect(), new AbortController().signal)).status,
    'accepted',
  );

  let unattendedAsked = 0;
  const unattended = makeT06Service({
    mode: 'ask',
    unattended: true,
    confirm: async () => {
      unattendedAsked += 1;
      return 'approve_once';
    },
  });
  assert.equal(
    (await unattended.service.authorize(t06Effect(), new AbortController().signal)).status,
    'rejected',
  );
  assert.equal(unattendedAsked, 0);
  assert.equal(
    (await unattended.service.authorize(t06ReadEffect(), new AbortController().signal)).status,
    'accepted',
  );
});

test('observe mode asks for sensitive reads and denies them when unattended', async () => {
  const prompts: AuthorizationPrompt[] = [];
  const { service } = makeT06Service({
    mode: 'observe',
    confirm: async (prompt) => {
      prompts.push(prompt);
      return 'approve_once';
    },
  });
  const receipt = await service.authorize(t06Screenshot(), new AbortController().signal);
  assert.equal(receipt.status, 'accepted');
  if (receipt.status === 'accepted') {
    assert.equal(receipt.value.decision, 'user_once');
    assert.equal(dispatchCount(service, receipt.value.grantId, t06Screenshot()), 1);
  }
  assert.equal(prompts[0]?.sensitive, true);
  assert.equal(prompts[0]?.lowRisk, false);

  const unattended = makeT06Service({
    mode: 'observe',
    unattended: true,
    confirm: async () => 'approve_once',
  });
  assert.equal(
    (await unattended.service.authorize(t06Screenshot(), new AbortController().signal)).status,
    'rejected',
  );
});

test('a pending prompt holds no foreground lock and a timed-out effect can be re-proposed', async () => {
  let rechecks = 0;
  let attempts = 0;
  const { service } = makeT06Service({
    promptTimeoutMs: 10,
    confirm: async () => {
      attempts += 1;
      if (attempts === 1) return deferred<EffectDecision>().promise;
      return 'approve_once';
    },
    recheck: () => {
      rechecks += 1;
      return true;
    },
  });
  const signal = new AbortController().signal;
  const timedOut = await service.authorize(t06Effect({ id: 'eff-retry' }), signal);
  assert.equal(timedOut.status, 'stale');
  assert.equal(rechecks, 0, 'waiting for confirmation does not run the dispatch re-check');

  const again = await service.authorize(t06Effect({ id: 'eff-retry' }), signal);
  assert.equal(again.status, 'accepted');
  assert.equal(rechecks, 0, 'approval alone still does not take the foreground lock');
  if (again.status !== 'accepted') return;
  assert.equal(dispatchCount(service, again.value.grantId, t06Effect({ id: 'eff-retry' })), 1);
  assert.equal(rechecks, 1, 'pre-dispatch re-check runs at consume time');
});

test('prompt shows the effective risk floor and rule preview only for low-risk effects', async () => {
  const prompts: AuthorizationPrompt[] = [];
  const { service } = makeT06Service({
    confirm: async (prompt) => {
      prompts.push(prompt);
      return 'approve_once';
    },
  });
  await service.authorize(
    t06Effect({ kind: 'shell', resource: 'whoami', argv: ['whoami'], risk: 'readOnly' }),
    new AbortController().signal,
  );
  const shellPrompt = prompts[0];
  assert.ok(shellPrompt !== undefined);
  assert.equal(shellPrompt.risk, 'dangerous');
  assert.equal(shellPrompt.lowRisk, false);
  assert.equal(shellPrompt.rulePreview, undefined);
  assert.equal(shellPrompt.reversible, false);

  await service.authorize(
    t06Effect({ id: 'eff-tap', kind: 'tap', risk: 'dangerous', requiresForeground: true }),
    new AbortController().signal,
  );
  const tapPrompt = prompts[1];
  assert.ok(tapPrompt !== undefined);
  assert.equal(tapPrompt.lowRisk, false);
  assert.equal(tapPrompt.requiresForeground, true);
});

test('rules mode binds exact rules; create_rule requires low-risk; disabling a rule invalidates its grant', async () => {
  const prompts: AuthorizationPrompt[] = [];
  const { service } = makeT06Service({
    confirm: async (prompt) => {
      prompts.push(prompt);
      return 'create_rule';
    },
  });
  const effect = t06Effect();
  const first = await service.authorize(effect, new AbortController().signal);
  assert.equal(first.status, 'accepted');
  if (first.status !== 'accepted') return;
  assert.equal(first.value.decision, 'rule');
  assert.ok(first.value.ruleId !== undefined);
  const rulePreview: RulePreview | undefined = prompts[0]?.rulePreview;
  assert.ok(rulePreview !== undefined);
  assert.equal(rulePreview.exeRealPath, T06_EXE);
  assert.equal(service.rules.list().length, 1);

  service.rules.disable(first.value.ruleId!);
  assert.equal(dispatchCount(service, first.value.grantId, effect), 0);
  assert.equal(
    service.audit().some((entry) => entry.source === 'revocation' && entry.decision === 'stale'),
    true,
  );

  const ineligible = makeT06Service({ confirm: async () => 'create_rule' });
  const denied = await ineligible.service.authorize(
    t06Effect({
      id: 'eff-foreground',
      kind: 'osClick',
      risk: 'dangerous',
      requiresForeground: true,
    }),
    new AbortController().signal,
  );
  assert.equal(denied.status, 'rejected');
});

test('rules mode applies matching rules to unattended low-risk effects only', async () => {
  const { service } = makeT06Service({ mode: 'rules', unattended: true });
  const effect = t06Effect();
  const noRule = await service.authorize(effect, new AbortController().signal);
  assert.equal(noRule.status, 'rejected');

  service.rules.create(service.policy.createRule(effect, { unattended: false }));
  const attendedOnly = await service.authorize(effect, new AbortController().signal);
  assert.equal(attendedOnly.status, 'rejected');

  service.rules.clear();
  const rule = service.policy.createRule(effect, { unattended: true });
  const allowed = await service.authorize(effect, new AbortController().signal);
  assert.equal(allowed.status, 'accepted');
  if (allowed.status !== 'accepted') return;
  assert.equal(allowed.value.decision, 'rule');
  assert.equal(allowed.value.ruleId, rule.ruleId);
  assert.equal(dispatchCount(service, allowed.value.grantId, effect), 1);
});

test('revocation, rollback and pre-dispatch re-check fail closed', async () => {
  const { service } = makeT06Service({ confirm: async () => 'approve_once' });
  const effect = t06Effect();
  const receipt = await service.authorize(effect, new AbortController().signal);
  assert.equal(receipt.status, 'accepted');
  if (receipt.status !== 'accepted') return;

  let recheckOk = true;
  const hooked = makeT06Service({
    confirm: async () => 'approve_once',
    recheck: () => recheckOk,
  });
  const hookedReceipt = await hooked.service.authorize(effect, new AbortController().signal);
  assert.equal(hookedReceipt.status, 'accepted');
  if (hookedReceipt.status !== 'accepted') return;
  recheckOk = false;
  assert.equal(dispatchCount(hooked.service, hookedReceipt.value.grantId, effect), 0);
  recheckOk = true;
  assert.equal(dispatchCount(hooked.service, hookedReceipt.value.grantId, effect), 1);

  service.revokePrincipal('run-1/agent-main');
  assert.equal(dispatchCount(service, receipt.value.grantId, effect), 0);
  const revoked = await service.authorize(effect, new AbortController().signal);
  assert.equal(revoked.status, 'rejected');
  assert.equal(
    service.audit().some((entry) => entry.source === 'revocation'),
    true,
  );

  const rollback = makeT06Service({ mode: 'rules', confirm: async () => 'approve_once' });
  rollback.service.policy.createRule(effect);
  rollback.service.rollback();
  assert.equal(rollback.service.mode, 'observe');
  assert.equal(rollback.service.rules.list().length, 0);
  assert.equal(
    (await rollback.service.authorize(t06ReadEffect(), new AbortController().signal)).status,
    'accepted',
  );
  assert.equal(
    (await rollback.service.authorize(effect, new AbortController().signal)).status,
    'rejected',
  );

  const hard = await service.authorize(
    t06Effect({ id: 'eff-hard', kind: 'shell', resource: 'format c:', argv: ['format', 'c:'] }),
    new AbortController().signal,
  );
  assert.equal(hard.status, 'rejected');
  assert.equal(
    service.audit().some((entry) => entry.code === ERROR.DEVICE_COMMAND_REFUSED),
    true,
  );
});
