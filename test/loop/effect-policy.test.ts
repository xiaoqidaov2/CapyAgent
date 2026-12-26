import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { SideEffectLevel } from '../../src/contracts/common.js';
import {
  DEFAULT_RULE_TTL_MS,
  type Effect,
  MAX_APPROVAL_TTL_MS,
  policyMatrixSchema,
} from '../../src/contracts/effect.js';
import { ERROR } from '../../src/contracts/errors.js';
import type { Scope } from '../../src/contracts/execution.js';
import {
  canonicalPathKey,
  isInsideAllowedRoots,
  isPathInsideRoots,
} from '../../src/core/loop/host-guard.js';
import {
  clampApprovalTtl,
  clampRuleTtl,
  EffectPolicy,
  EffectRuleStore,
  effectDigest,
  effectiveRisk,
  hardDenyOf,
  isRuleEligible,
  kindRiskFloor,
  PolicyMatrixRecorder,
  ruleIneligibility,
  scopeAllowsEffect,
} from '../../src/core/loop/policy.js';

/**
 * Exact-effect policy matrix (T06):
 *   hard deny → scope/plan → revocation → exact rule or per-item ask.
 *
 * Covers modes observe/ask/rules, unattended ceilings, rule exactness and
 * eligibility, and emits `policy-matrix.json` when CAPYAGENT_EVIDENCE_DIR is set.
 */

const START = Date.UTC(2026, 0, 1, 0, 0, 0);
const ROOT = 'C:\\Workspace\\Capy';
const EXE = 'C:\\Program Files\\CapyTool\\tool.exe';
const EXE_HASH = 'a'.repeat(64);
const ENV_DIGEST = 'b'.repeat(64);
const WORKSPACE = ROOT;
const CWD = 'C:\\Workspace\\Capy\\project';
const EFFECT_KINDS = [
  'readFile',
  'screenshot',
  'clipboardRead',
  'launchApp',
  'command',
  'shell',
  'writeFile',
  'applyPatch',
  'deletePath',
  'moveDir',
  'makeDir',
  'osClick',
  'osKey',
  'tap',
  'clipboardWrite',
  'networkSend',
  'pluginCall',
  'backgroundAction',
  'background',
];

const SCOPE: Scope = {
  workspaceRoots: [ROOT],
  appIds: ['app-capy'],
  accountAliases: ['acct-main'],
  effects: [...EFFECT_KINDS],
  networkOrigins: ['https://api.example.com'],
  rev: 7,
};

function expiresIn(ms: number): string {
  return new Date(START + ms).toISOString();
}

function commandEffect(overrides: Partial<Effect> = {}): Effect {
  return {
    id: 'eff-command-1',
    runId: 'run-1',
    agentId: 'agent-main',
    stepId: 'step-1',
    kind: 'command',
    resource: EXE,
    normalizedArgsHash: 'args-hash-1',
    scopeRev: SCOPE.rev,
    risk: 'reversible',
    expiresAt: expiresIn(30_000),
    workspace: WORKSPACE,
    exeRealPath: EXE,
    exeHash: EXE_HASH,
    argv: ['--plan', 'demo'],
    cwdRealPath: CWD,
    envDigest: ENV_DIGEST,
    toolVersion: '0.2.0',
    intent: '运行工具检查项目',
    target: 'demo',
    ...overrides,
  };
}

function readEffect(overrides: Partial<Effect> = {}): Effect {
  return {
    id: 'eff-read-1',
    runId: 'run-1',
    agentId: 'agent-main',
    stepId: 'step-2',
    kind: 'readFile',
    resource: `${ROOT}\\notes.txt`,
    normalizedArgsHash: 'args-hash-read',
    scopeRev: SCOPE.rev,
    risk: 'readOnly',
    expiresAt: expiresIn(30_000),
    workspace: WORKSPACE,
    intent: '读取笔记',
    target: 'notes.txt',
    ...overrides,
  };
}

function screenshotEffect(overrides: Partial<Effect> = {}): Effect {
  return {
    ...readEffect(),
    id: 'eff-shot-1',
    kind: 'screenshot',
    resource: 'screen:main',
    sensitive: true,
    normalizedArgsHash: 'args-hash-shot',
    ...overrides,
  };
}

function backgroundEffect(overrides: Partial<Effect> = {}): Effect {
  return {
    ...commandEffect(),
    id: 'eff-bg-1',
    kind: 'backgroundAction',
    resource: 'app-capy',
    appId: 'app-capy',
    windowGeneration: 4,
    actionType: 'syncStatus',
    region: '10,20,300,240',
    limits: { maxCalls: 5, maxDurationMs: 60_000 },
    argv: [],
    ...overrides,
  };
}

function policy(
  overrides: {
    mode?: 'observe' | 'ask' | 'rules';
    scope?: Scope;
    planMode?: boolean;
    unattended?: boolean;
  } = {},
): EffectPolicy {
  return new EffectPolicy({
    mode: overrides.mode ?? 'ask',
    scope: overrides.scope ?? SCOPE,
    planMode: overrides.planMode ?? false,
    unattended: overrides.unattended ?? false,
    now: () => START,
  });
}

/* -------------------------------------------------------- classification */

test('model self-report does not lower the kind risk floor', () => {
  assert.equal(kindRiskFloor('shell'), 'dangerous');
  assert.equal(kindRiskFloor('writeFile'), 'irreversible');
  assert.equal(kindRiskFloor('unknownFutureKind'), 'dangerous');
  const disguised = commandEffect({
    kind: 'shell',
    risk: 'readOnly',
    modelReportedRisk: 'readOnly',
    planApproved: true,
    authorizationRef: 'auth-from-old-run',
  });
  assert.equal(effectiveRisk(disguised), 'dangerous');
  assert.equal(isRuleEligible(disguised), false);
  const ask = policy({ mode: 'ask' }).evaluate(disguised);
  assert.equal(ask.kind, 'ask', 'a shell command must still ask even if labelled readOnly');
  const observe = policy({ mode: 'observe' }).evaluate(disguised);
  assert.equal(observe.kind, 'deny');
  if (observe.kind === 'deny') assert.equal(observe.source, 'scope');
  const plan = policy({ mode: 'ask', planMode: true }).evaluate(disguised);
  assert.equal(plan.kind, 'deny');
  if (plan.kind === 'deny') assert.equal(plan.source, 'plan');
});

test('hard denials win before scope, rules, plan approvals and prompts', () => {
  const destructive = commandEffect({
    kind: 'shell',
    resource: 'shutdown /s /t 0',
    argv: undefined,
    planApproved: true,
    authorizationRef: 'auth-old',
  });
  assert.equal(hardDenyOf(destructive)?.code, ERROR.DEVICE_COMMAND_REFUSED);
  const destroyed = policy({ mode: 'ask' }).evaluate(destructive);
  assert.equal(destroyed.kind, 'deny');
  if (destroyed.kind === 'deny') {
    assert.equal(destroyed.source, 'hard_deny');
    assert.equal(destroyed.code, ERROR.DEVICE_COMMAND_REFUSED);
  }

  const devicePath = readEffect({ resource: '\\\\.\\PhysicalDrive0' });
  const deniedPath = policy({ mode: 'observe' }).evaluate(devicePath);
  assert.equal(deniedPath.kind, 'deny');
  if (deniedPath.kind === 'deny') {
    assert.equal(deniedPath.source, 'hard_deny');
    assert.equal(deniedPath.code, ERROR.DEVICE_PATH_ESCAPE);
  }
});

test('scope is an upper bound: scope revision, roots, apps, origins and empty lists deny', () => {
  assert.equal(scopeAllowsEffect(readEffect(), SCOPE), true);
  assert.equal(scopeAllowsEffect(readEffect({ scopeRev: SCOPE.rev - 1 }), SCOPE), false);
  assert.equal(scopeAllowsEffect(readEffect({ workspace: 'C:\\Workspace\\Capy2' }), SCOPE), false);
  assert.equal(scopeAllowsEffect(readEffect(), { ...SCOPE, effects: [] }), false);

  const stale = policy().evaluate(readEffect({ scopeRev: SCOPE.rev - 1 }));
  assert.equal(stale.kind, 'deny');
  if (stale.kind === 'deny') {
    assert.equal(stale.source, 'scope');
    assert.equal(stale.stale, true);
  }

  const outside = policy().evaluate(readEffect({ workspace: 'C:\\Elsewhere' }));
  assert.equal(outside.kind, 'deny');
  if (outside.kind === 'deny') assert.equal(outside.source, 'scope');

  const appDenied = policy().evaluate(backgroundEffect({ appId: 'app-other' }));
  assert.equal(appDenied.kind, 'deny');
  if (appDenied.kind === 'deny') assert.equal(appDenied.source, 'scope');

  const egress = commandEffect({
    kind: 'networkSend',
    risk: 'irreversible',
    resource: 'https://evil.example.com/upload',
    argv: undefined,
  });
  const originDenied = policy().evaluate(egress);
  assert.equal(originDenied.kind, 'deny');
  if (originDenied.kind === 'deny') assert.equal(originDenied.source, 'scope');

  // Matching scope never counts as approval: ask still asks.
  assert.equal(policy({ mode: 'ask' }).evaluate(commandEffect()).kind, 'ask');
});

test('canonical path containment folds Windows case and respects directory boundaries', () => {
  assert.equal(canonicalPathKey('C:\\Workspace\\Capy\\'), 'c:\\workspace\\capy');
  assert.equal(canonicalPathKey('C:\\Workspace\\Capy\\sub\\..'), 'c:\\workspace\\capy');
  assert.equal(isPathInsideRoots('c:\\WORKSPACE\\capy\\notes.txt', [ROOT]), true);
  assert.equal(isPathInsideRoots('C:\\Workspace\\Capy2\\notes.txt', [ROOT]), false);
  assert.equal(isPathInsideRoots('C:\\Workspace\\Capy\\..\\Other\\x', [ROOT]), false);
  assert.equal(isInsideAllowedRoots('c:\\workspace\\capy\\notes.txt', [ROOT]), true);
  assert.equal(isInsideAllowedRoots('\\\\?\\C:\\Workspace\\Capy\\x', [ROOT]), false);
  assert.equal(isPathInsideRoots('/tmp/root/file.txt', ['/tmp/root']), true);
  assert.equal(isPathInsideRoots('/tmp/root2/file.txt', ['/tmp/root']), false);
});

/* --------------------------------------------------------------- modes */

test('observe allows non-sensitive read-only and asks for sensitive reads', () => {
  const observe = policy({ mode: 'observe' });
  const read = observe.evaluate(readEffect());
  assert.equal(read.kind, 'allow');
  if (read.kind === 'allow') assert.equal(read.decision, 'read_only');

  const sensitive = observe.evaluate(screenshotEffect());
  assert.equal(sensitive.kind, 'ask');
  assert.equal(
    policy({ mode: 'observe', unattended: true }).evaluate(screenshotEffect()).kind,
    'deny',
  );

  const producing = observe.evaluate(commandEffect());
  assert.equal(producing.kind, 'deny');
  if (producing.kind === 'deny') assert.equal(producing.source, 'scope');

  assert.equal(policy({ mode: 'observe', unattended: true }).evaluate(readEffect()).kind, 'allow');
});

test('ask prompts for every producing effect and for sensitive reads', () => {
  const ask = policy({ mode: 'ask' });
  assert.equal(ask.evaluate(readEffect()).kind, 'allow');
  assert.equal(ask.evaluate(screenshotEffect()).kind, 'ask');
  assert.equal(ask.evaluate(commandEffect()).kind, 'ask');
  assert.equal(ask.evaluate(backgroundEffect()).kind, 'ask');

  const unattended = policy({ mode: 'ask', unattended: true });
  const denied = unattended.evaluate(commandEffect());
  assert.equal(denied.kind, 'deny');
  if (denied.kind === 'deny') assert.equal(denied.source, 'unattended');
  assert.equal(unattended.evaluate(readEffect()).kind, 'allow');
});

test('plan mode forces the observe ceiling even when ask/rules is selected', () => {
  const policyWithRules = policy({ mode: 'rules' });
  const rule = policyWithRules.createRule(commandEffect());
  policyWithRules.setPlanMode(true);
  const denied = policyWithRules.evaluate(commandEffect());
  assert.equal(denied.kind, 'deny');
  if (denied.kind === 'deny') assert.equal(denied.source, 'plan');
  assert.equal(rule.ruleId.length > 0, true);
  assert.equal(policyWithRules.evaluate(readEffect()).kind, 'allow');
});

/* --------------------------------------------------------------- rules */

test('rules mode approves only the exact low-risk effect and asks on every change', () => {
  const exact = commandEffect();
  const rules = policy({ mode: 'rules' });
  const rule = rules.createRule(exact);
  const approved = rules.evaluate(exact);
  assert.equal(approved.kind, 'allow');
  if (approved.kind === 'allow') {
    assert.equal(approved.decision, 'rule');
    assert.equal(approved.ruleId, rule.ruleId);
  }

  // Canonical Windows case/separator handling still matches the same real path.
  const caseVaried = commandEffect({
    exeRealPath: 'c:\\program files\\capytool\\TOOL.EXE',
    workspace: 'c:\\workspace\\CAPY',
    cwdRealPath: 'c:\\workspace\\capy\\project',
  });
  const canonical = rules.evaluate(caseVaried);
  assert.equal(canonical.kind, 'allow');

  const changed: readonly [string, Partial<Effect>][] = [
    ['argv', { argv: ['--plan', 'other'] }],
    ['argv-extra', { argv: ['--plan', 'demo', '--force'] }],
    ['cwd', { cwdRealPath: 'C:\\Workspace\\Capy\\other' }],
    ['workspace', { workspace: 'C:\\Workspace\\Capy\\project' }],
    ['subagent', { agentId: 'agent-worker-2' }],
    ['toolVersion', { toolVersion: '0.2.1' }],
    ['envDigest', { envDigest: 'c'.repeat(64) }],
    ['exeHash', { exeHash: 'd'.repeat(64) }],
    ['exeRealPath', { exeRealPath: `${EXE}.old` }],
    ['resource', { resource: `${EXE}.old` }],
    ['kind', { kind: 'launchApp' }],
  ];
  for (const [label, change] of changed) {
    const decision = rules.evaluate(commandEffect(change));
    assert.equal(decision.kind, 'ask', `${label} must not reuse the rule`);
  }

  const otherPrincipal = rules.createRule(commandEffect({ runId: 'run-2' }));
  assert.equal(rules.evaluate(commandEffect({ runId: 'run-2' })).kind, 'allow');
  assert.equal(rule.ruleId === otherPrincipal.ruleId, false);
});

test('rule expiry, disabled and delete stop matching immediately', () => {
  const exact = commandEffect();
  const rules = policy({ mode: 'rules' });
  const rule = rules.createRule(exact, { ttlMs: 1_000 });
  assert.equal(rules.evaluate(exact).kind, 'allow');

  const store = rules.rules;
  store.disable(rule.ruleId);
  assert.equal(rules.evaluate(exact).kind, 'ask');
  store.enable(rule.ruleId);
  assert.equal(rules.evaluate(exact).kind, 'allow');

  // Another policy evaluator with a later clock sees the expiry.
  const later = new EffectPolicy({
    mode: 'rules',
    scope: SCOPE,
    rules: store,
    now: () => START + 1_001,
  });
  assert.equal(later.evaluate(exact).kind, 'ask');

  store.remove(rule.ruleId);
  assert.equal(rules.evaluate(exact).kind, 'ask');
});

test('unattended rules mode allows only matching unattended low-risk rules', () => {
  const exact = commandEffect();
  const rules = policy({ mode: 'rules', unattended: true });
  const attendedRule = rules.createRule(exact, { unattended: false });
  const denied = rules.evaluate(exact);
  assert.equal(denied.kind, 'deny');
  if (denied.kind === 'deny') assert.equal(denied.source, 'unattended');

  rules.rules.remove(attendedRule.ruleId);
  rules.createRule(exact, { unattended: true });
  const allowed = rules.evaluate(exact);
  assert.equal(allowed.kind, 'allow');
  if (allowed.kind === 'allow') assert.equal(allowed.decision, 'rule');

  // A different effect does not match; nobody is there to ask.
  const other = rules.evaluate(commandEffect({ argv: ['--plan', 'other'] }));
  assert.equal(other.kind, 'deny');
  if (other.kind === 'deny') assert.equal(other.source, 'unattended');
});

test('scripts, interpreters, shell composition, elevation, writes, egress, plugins and foreground input never become rules', () => {
  const ineligible: readonly [string, Effect, string][] = [
    [
      'interpreter',
      commandEffect({ exeRealPath: 'C:\\Program Files\\nodejs\\node.exe' }),
      'interpreter_or_script',
    ],
    [
      'powershell',
      commandEffect({
        exeRealPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      }),
      'interpreter_or_script',
    ],
    ['combined-shell-kind', commandEffect({ kind: 'shell' }), 'combined_shell'],
    [
      'redirection',
      commandEffect({ argv: ['--plan', 'demo', '>', 'out.txt'] }),
      'shell_metacharacters',
    ],
    ['pipe', commandEffect({ argv: ['--plan', 'demo', '|', 'more'] }), 'shell_metacharacters'],
    ['chain', commandEffect({ argv: ['--plan', 'demo', '&&', 'whoami'] }), 'shell_metacharacters'],
    ['elevation', commandEffect({ requiresElevation: true }), 'elevation'],
    ['foreground-flag', commandEffect({ requiresForeground: true }), 'foreground_input'],
    ['foreground-kind', commandEffect({ kind: 'osClick', risk: 'dangerous' }), 'foreground_input'],
    [
      'destructive-write',
      commandEffect({ kind: 'writeFile', risk: 'reversible', resource: `${ROOT}\\a.txt` }),
      'destructive_write',
    ],
    [
      'delete',
      commandEffect({ kind: 'deletePath', risk: 'reversible', resource: `${ROOT}\\a.txt` }),
      'destructive_write',
    ],
    [
      'clipboard',
      commandEffect({ kind: 'clipboardWrite', risk: 'reversible', resource: 'clipboard' }),
      'clipboard_or_egress',
    ],
    [
      'network',
      commandEffect({
        kind: 'networkSend',
        risk: 'reversible',
        resource: 'https://api.example.com/x',
      }),
      'clipboard_or_egress',
    ],
    [
      'plugin',
      commandEffect({
        kind: 'pluginCall',
        risk: 'reversible',
        resource: 'plugin:unknown',
        pluginId: 'unknown',
        pluginVersion: '1.0.0',
      }),
      'plugin_call',
    ],
    [
      'plugin-version-field',
      commandEffect({ pluginId: 'known', pluginVersion: '2.0.0' }),
      'plugin_call',
    ],
    ['sensitive', commandEffect({ sensitive: true }), 'sensitive'],
    ['dangerous-risk', commandEffect({ risk: 'dangerous' }), 'risk_too_high'],
  ];

  for (const [label, effect, reason] of ineligible) {
    assert.equal(ruleIneligibility(effect), reason, `${label} reason`);
    assert.equal(isRuleEligible(effect), false, `${label} must be rule-ineligible`);
    const rules = policy({ mode: 'rules' });
    assert.throws(() => rules.createRule(effect), RangeError, `${label} cannot create a rule`);
    assert.equal(rules.evaluate(effect).kind, 'ask', `${label} must still ask`);
  }
});

test('bounded background rules bind app, window generation, action type, region and limits', () => {
  const exact = backgroundEffect();
  const rules = policy({
    mode: 'rules',
    scope: { ...SCOPE, appIds: ['app-capy', 'app-other'] },
  });
  const rule = rules.createRule(exact);
  assert.equal(rule.appId, 'app-capy');
  assert.equal(rule.windowGeneration, 4);
  assert.equal(rules.evaluate(exact).kind, 'allow');

  const within = rules.evaluate(
    backgroundEffect({ limits: { maxCalls: 3, maxDurationMs: 30_000 } }),
  );
  assert.equal(within.kind, 'allow');

  const changed: readonly [string, Partial<Effect>][] = [
    ['app', { appId: 'app-other' }],
    ['windowGeneration', { windowGeneration: 5 }],
    ['actionType', { actionType: 'deleteAll' }],
    ['region', { region: '0,0,10,10' }],
    ['maxCalls', { limits: { maxCalls: 6 } }],
    ['maxDurationMs', { limits: { maxDurationMs: 120_000 } }],
  ];
  for (const [label, change] of changed) {
    assert.equal(rules.evaluate(backgroundEffect(change)).kind, 'ask', `${label} must not match`);
  }

  const unbounded = backgroundEffect({ limits: undefined });
  assert.equal(ruleIneligibility(unbounded), 'background_limits_missing');
  const missingWindow = backgroundEffect({ windowGeneration: undefined });
  assert.equal(ruleIneligibility(missingWindow), 'background_binding_missing');
});

test('rule TTL is clamped to 24h and rule persistence rejects unknown versions', () => {
  assert.equal(clampRuleTtl(undefined), DEFAULT_RULE_TTL_MS);
  assert.equal(clampRuleTtl(10 * DEFAULT_RULE_TTL_MS), DEFAULT_RULE_TTL_MS);
  assert.equal(clampApprovalTtl(10 * MAX_APPROVAL_TTL_MS), MAX_APPROVAL_TTL_MS);
  assert.equal(clampRuleTtl(0), 1);

  let changes = 0;
  const store = new EffectRuleStore({ onChange: () => (changes += 1) });
  const rule = store.create({
    ruleId: 'rule-persist-1',
    principal: { runId: 'run-1', agentId: 'agent-main' },
    workspace: WORKSPACE,
    exeRealPath: EXE,
    exeHash: EXE_HASH,
    argv: ['--plan', 'demo'],
    cwdRealPath: CWD,
    envDigest: ENV_DIGEST,
    toolVersion: '0.2.0',
    scopeRev: SCOPE.rev,
    expiresAt: expiresIn(DEFAULT_RULE_TTL_MS),
    unattended: false,
    kind: 'command',
    resource: EXE,
  });
  assert.equal(rule.schemaVersion, 1);
  const persisted = store.toPersisted();
  assert.equal(persisted.schemaVersion, 1);
  assert.equal(persisted.rules.length, 1);
  assert.equal(persisted.rules[0]?.disabled, false);

  const restored = new EffectRuleStore();
  restored.load(JSON.parse(JSON.stringify(persisted)));
  assert.equal(restored.list()[0]?.ruleId, 'rule-persist-1');
  assert.throws(() => restored.load({ schemaVersion: 2, rules: [] }));
  assert.throws(() => restored.load({ schemaVersion: 1, rules: [{ bogus: true }] }));
  assert.equal(restored.disable('rule-persist-1')?.disabled, true);
  assert.equal(restored.enable('rule-persist-1')?.disabled, false);
  assert.equal(restored.remove('rule-persist-1'), true);
  assert.equal(restored.remove('rule-persist-1'), false);
  assert.equal(changes, 1, 'store.create notifies once');
});

test('effect digest changes on every bound field', () => {
  const base = commandEffect();
  const digest = effectDigest(base);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(effectDigest(commandEffect()), digest, 'digest is canonical');
  for (const change of [
    { argv: ['--plan', 'x'] },
    { cwdRealPath: 'C:\\Workspace\\Capy\\x' },
    { leaseGeneration: 12 },
    { agentId: 'agent-2' },
    { workspace: 'C:\\Workspace\\Capy\\x' },
    { pluginVersion: '9.9.9' },
    { pluginId: 'plugin-x' },
    { expiresAt: expiresIn(31_000) },
  ] satisfies Partial<Effect>[]) {
    assert.notEqual(effectDigest(commandEffect(change)), digest);
  }
});

test('policy matrix records mode × source × risk effect counts and writes policy-matrix.json', () => {
  const recorder = new PolicyMatrixRecorder();
  const recordDecision = (
    mode: 'observe' | 'ask' | 'rules',
    effect: Effect,
    decision: ReturnType<EffectPolicy['evaluate']>,
  ): void => {
    const risk: SideEffectLevel = effectiveRisk(effect);
    const source = decision.source;
    recorder.record(mode, source, risk);
  };

  const scenarios: readonly {
    readonly mode: 'observe' | 'ask' | 'rules';
    readonly effect: Effect;
    readonly planMode?: boolean;
    readonly unattended?: boolean;
    readonly setup?: (p: EffectPolicy) => void;
  }[] = [
    { mode: 'observe', effect: readEffect() },
    { mode: 'observe', effect: screenshotEffect() },
    { mode: 'observe', effect: commandEffect() },
    { mode: 'ask', effect: readEffect() },
    { mode: 'ask', effect: commandEffect() },
    { mode: 'ask', effect: commandEffect({ kind: 'shell', resource: 'shutdown /s /t 0' }) },
    { mode: 'ask', effect: readEffect({ workspace: 'C:\\Elsewhere' }) },
    { mode: 'ask', effect: commandEffect(), planMode: true },
    { mode: 'ask', effect: commandEffect(), unattended: true },
    { mode: 'ask', effect: commandEffect(), setup: (p) => p.revokePrincipal('run-1/agent-main') },
    {
      mode: 'rules',
      effect: commandEffect(),
      setup: (p) => {
        p.createRule(commandEffect(), { unattended: true });
      },
    },
    {
      mode: 'rules',
      effect: commandEffect(),
      unattended: true,
      setup: (p) => {
        p.createRule(commandEffect(), { unattended: true });
      },
    },
    {
      mode: 'rules',
      effect: commandEffect({ argv: ['--plan', 'other'] }),
    },
  ];

  for (const scenario of scenarios) {
    const p = policy({
      mode: scenario.mode,
      ...(scenario.planMode === undefined ? {} : { planMode: scenario.planMode }),
      ...(scenario.unattended === undefined ? {} : { unattended: scenario.unattended }),
    });
    scenario.setup?.(p);
    recordDecision(scenario.mode, scenario.effect, p.evaluate(scenario.effect));
  }

  const matrix = recorder.snapshot(new Date(START).toISOString());
  assert.equal(policyMatrixSchema.safeParse(matrix).success, true);
  assert.ok(matrix.cells.length > 0);
  assert.ok(matrix.cells.every((cell) => cell.count > 0));
  const observeRead = matrix.cells.find(
    (cell) => cell.mode === 'observe' && cell.source === 'read_only' && cell.risk === 'readOnly',
  );
  assert.equal(observeRead?.count, 1);
  const rulesAllowed = matrix.cells.find(
    (cell) => cell.mode === 'rules' && cell.source === 'rule' && cell.risk === 'reversible',
  );
  assert.equal(rulesAllowed?.count, 2);
  const hardDenied = matrix.cells.find(
    (cell) => cell.mode === 'ask' && cell.source === 'hard_deny' && cell.risk === 'dangerous',
  );
  assert.equal(hardDenied?.count, 1);

  const evidenceDir = process.env.CAPYAGENT_EVIDENCE_DIR;
  if (evidenceDir !== undefined && evidenceDir.length > 0) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(
      join(evidenceDir, 'policy-matrix.json'),
      `${JSON.stringify(matrix, null, 2)}\n`,
      'utf8',
    );
  }
});
