import { createHash, randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { SideEffectLevel } from '../../contracts/common.js';
import {
  type BackgroundLimits,
  CAPYAGENT_TOOL_VERSION,
  DEFAULT_RULE_TTL_MS,
  type Effect,
  type EffectRule,
  effectRuleSchema,
  MAX_APPROVAL_TTL_MS,
  type PersistedEffectRule,
  type PersistedEffectRuleEnvelope,
  type PolicyDecisionSource,
  type PolicyMatrix,
  type PolicyMatrixCell,
  type PolicyMode,
  persistedEffectRuleEnvelopeSchema,
  persistedEffectRuleSchema,
  type RulePreview,
  rulePreviewSchema,
} from '../../contracts/effect.js';
import { ERROR } from '../../contracts/errors.js';
import { type Scope, scopeSchema } from '../../contracts/execution.js';
import {
  FOREGROUND_HOST_ACTION_KINDS,
  READ_ONLY_HOST_ACTION_KINDS,
  SENSITIVE_HOST_ACTION_KINDS,
} from '../../contracts/host.js';
import {
  canonicalPathKey,
  checkShellCommand,
  isDevicePath,
  isPathInsideRoots,
} from './host-guard.js';

/**
 * Exact-effect authorization policy (0.2.0, T06).
 *
 * The policy is deterministic and side-effect free apart from its own revocation
 * markers and rule store. It never trusts model-provided claims: `planApproved`,
 * `authorizationRef` and `modelReportedRisk` are ignored. The risk floor comes
 * from the effect kind; a model or a buggy producer cannot lower it.
 *
 * Order for every entry point:
 *   hard deny → scope/plan → current revocation marker → exact rule or ask.
 */

export { CAPYAGENT_TOOL_VERSION, DEFAULT_RULE_TTL_MS, MAX_APPROVAL_TTL_MS };

/* ---------------------------------------------------- effect classification */

function lookup(...keys: readonly string[]): Record<string, true> {
  return Object.fromEntries(keys.map((key) => [key, true]));
}

const READ_ONLY_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  ...READ_ONLY_HOST_ACTION_KINDS,
  'discoverTargets',
  'observe',
  'releaseWindow',
  'read',
  'statPath',
  'screenshot',
  'screenCapture',
  'captureScreen',
  'readScreen',
  'observeScreen',
  'ocr',
  'queryWindow',
  'getWindowState',
);

const SENSITIVE_READ_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  ...SENSITIVE_HOST_ACTION_KINDS,
  'screenshot',
  'screenCapture',
  'captureScreen',
  'readScreen',
  'observeScreen',
  'ocr',
  'recordScreen',
);

const FOREGROUND_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  ...FOREGROUND_HOST_ACTION_KINDS,
  'tap',
  'key',
  'drag',
  'scroll',
  'input',
  'foregroundInput',
  'mouse',
  'keyboard',
  'pointer',
);

const PLUGIN_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'plugin',
  'pluginCall',
  'invokePlugin',
  'mcpCall',
  'pluginTool',
);

const EGRESS_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'network',
  'networkRequest',
  'networkSend',
  'httpRequest',
  'egress',
  'upload',
  'externalSend',
  'send',
  'clipboardWrite',
  'clipboardExfiltration',
  'share',
);

const NETWORK_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'network',
  'networkRequest',
  'networkSend',
  'httpRequest',
  'egress',
  'upload',
  'externalSend',
  'send',
  'share',
);

const WRITE_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'backgroundWrite',
);

const FILE_PATH_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'readFile',
  'statPath',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
);

const COMMAND_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'launchApp',
  'command',
  'runProgram',
  'spawn',
);

const HARD_DENY_COMMAND_KINDS: Readonly<Record<string, true>> = lookup(
  'launchApp',
  'command',
  'runProgram',
  'spawn',
  'shell',
  'runShell',
  'exec',
  'cmd',
);

const BACKGROUND_EFFECT_KINDS: Readonly<Record<string, true>> = lookup(
  'background',
  'backgroundAction',
);

/**
 * Interpreter basenames that can execute arbitrary scripts/commands and therefore
 * never qualify for a reusable exact rule.
 */
const INTERPRETER_BASENAMES: Readonly<Record<string, true>> = lookup(
  'bash',
  'bash.exe',
  'bun',
  'bun.exe',
  'cmd',
  'cmd.exe',
  'cscript',
  'cscript.exe',
  'curl',
  'curl.exe',
  'deno',
  'deno.exe',
  'explorer',
  'explorer.exe',
  'java',
  'java.exe',
  'mshta',
  'mshta.exe',
  'node',
  'node.exe',
  'perl',
  'perl.exe',
  'php',
  'php.exe',
  'powershell',
  'powershell.exe',
  'powershell_ise',
  'powershell_ise.exe',
  'pwsh',
  'pwsh.exe',
  'py',
  'py.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'regsvr32',
  'regsvr32.exe',
  'rundll32',
  'rundll32.exe',
  'ruby',
  'ruby.exe',
  'sh',
  'sh.exe',
  'wget',
  'wget.exe',
  'wmic',
  'wmic.exe',
  'wscript',
  'wscript.exe',
  'zsh',
  'zsh.exe',
);

const SHELL_CONTROL = /[\r\n|&;<>`]/u;
const ENV_EXPANSION = /\$\(|%[A-Za-z_][A-Za-z0-9_]*%/u;
const WINDOWS_STYLE = /^[A-Za-z]:[\\/]|^\\\\/;

function riskRank(risk: SideEffectLevel): number {
  if (risk === 'readOnly') return 0;
  if (risk === 'reversible') return 1;
  if (risk === 'irreversible') return 2;
  return 3;
}

function riskFromRank(rank: number): SideEffectLevel {
  if (rank >= 3) return 'dangerous';
  if (rank === 2) return 'irreversible';
  if (rank === 1) return 'reversible';
  return 'readOnly';
}

export function maxRisk(left: SideEffectLevel, right: SideEffectLevel): SideEffectLevel {
  return riskFromRank(Math.max(riskRank(left), riskRank(right)));
}

/** Minimum risk implied by the effect kind alone (fail-closed for unknown kinds). */
export function kindRiskFloor(kind: string): SideEffectLevel {
  if (READ_ONLY_EFFECT_KINDS[kind] === true) return 'readOnly';
  if (COMMAND_EFFECT_KINDS[kind] === true || kind === 'makeDir') return 'reversible';
  if (
    WRITE_EFFECT_KINDS[kind] === true ||
    EGRESS_EFFECT_KINDS[kind] === true ||
    PLUGIN_EFFECT_KINDS[kind] === true
  ) {
    return 'irreversible';
  }
  if (kind === 'shell' || kind === 'runShell' || kind === 'exec' || kind === 'cmd') {
    return 'dangerous';
  }
  if (FOREGROUND_EFFECT_KINDS[kind] === true) return 'dangerous';
  if (BACKGROUND_EFFECT_KINDS[kind] === true) return 'reversible';
  return 'dangerous';
}

/** Risk used for authorization: the higher of the declared risk and the kind floor. */
export function effectiveRisk(effect: Effect): SideEffectLevel {
  return maxRisk(effect.risk, kindRiskFloor(effect.kind));
}

export function isReadOnlyEffect(effect: Effect): boolean {
  return effectiveRisk(effect) === 'readOnly' && READ_ONLY_EFFECT_KINDS[effect.kind] === true;
}

export function isSensitiveRead(effect: Effect): boolean {
  return (
    isReadOnlyEffect(effect) &&
    (effect.sensitive === true || SENSITIVE_READ_EFFECT_KINDS[effect.kind] === true)
  );
}

export function isProducingEffect(effect: Effect): boolean {
  return !isReadOnlyEffect(effect);
}

export function isBackgroundEffect(effect: Effect): boolean {
  return (
    effect.appId !== undefined ||
    effect.windowGeneration !== undefined ||
    effect.limits !== undefined ||
    BACKGROUND_EFFECT_KINDS[effect.kind] === true
  );
}

export function isEgressEffect(effect: Effect): boolean {
  return EGRESS_EFFECT_KINDS[effect.kind] === true || effect.kind.startsWith('network');
}

export function isNetworkEffect(effect: Effect): boolean {
  return NETWORK_EFFECT_KINDS[effect.kind] === true || effect.kind.startsWith('network');
}

/* -------------------------------------------------------------- digest */

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      sorted[key] = stableValue(entry);
    }
    return sorted;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

/** SHA-256 over the complete canonical effect; any field change changes the digest. */
export function effectDigest(effect: Effect): string {
  return createHash('sha256').update(stableStringify(effect), 'utf8').digest('hex');
}

/* ------------------------------------------------------------ hard deny */

export type HardDeny = {
  readonly code: string;
  readonly detail: string;
};

/**
 * Hard denials cannot be overridden by a rule, a user prompt, a plan approval, an
 * old authorizationRef or a model's risk claim.
 */
export function hardDenyOf(effect: Effect): HardDeny | undefined {
  const paths = [
    effect.resource,
    effect.workspace,
    effect.cwdRealPath,
    effect.exeRealPath,
    effect.target,
  ];
  for (const candidate of paths) {
    if (candidate !== undefined && isDevicePath(candidate)) {
      return { code: ERROR.DEVICE_PATH_ESCAPE, detail: 'device_path' };
    }
  }
  const commands: string[] = [];
  if (HARD_DENY_COMMAND_KINDS[effect.kind] === true) commands.push(effect.resource);
  if (effect.argv !== undefined) commands.push(effect.argv.join(' '));
  for (const command of commands) {
    const rejected = checkShellCommand(command);
    if (rejected !== undefined) {
      return { code: rejected.code, detail: rejected.detail ?? 'destructive_pattern' };
    }
  }
  return undefined;
}

/* ------------------------------------------------------ scope ceiling */

const ACCOUNT_RESOURCE = /^account:([^:/]+)/u;

function originOf(resource: string): string {
  try {
    return new URL(resource).origin.toLowerCase();
  } catch {
    return resource.trim().toLowerCase();
  }
}

function isAbsolutePath(value: string): boolean {
  return WINDOWS_STYLE.test(value) ? win32.isAbsolute(value) : posix.isAbsolute(value);
}

/**
 * Scope is an upper bound, not an approval: matching every list still only makes
 * the effect eligible for the current mode's decision.
 */
export function scopeAllowsEffect(effect: Effect, scope: Scope): boolean {
  if (effect.scopeRev !== scope.rev) return false;
  if (!scope.effects.includes(effect.kind)) return false;

  const pathTargets: string[] = [];
  if (effect.workspace !== undefined) pathTargets.push(effect.workspace);
  if (effect.cwdRealPath !== undefined) pathTargets.push(effect.cwdRealPath);
  if (FILE_PATH_EFFECT_KINDS[effect.kind] === true) {
    if (pathTargets.length === 0 && effect.resource.trim() !== '') {
      pathTargets.push(effect.resource);
    }
    if (pathTargets.length === 0) return false;
  }
  if (pathTargets.length > 0) {
    if (scope.workspaceRoots.length === 0) return false;
    if (!pathTargets.every((candidate) => isPathInsideRoots(candidate, scope.workspaceRoots))) {
      return false;
    }
  }

  if (effect.appId !== undefined) {
    if (scope.appIds.length === 0 || !scope.appIds.includes(effect.appId)) return false;
  }

  const account = ACCOUNT_RESOURCE.exec(effect.resource)?.[1];
  if (account !== undefined) {
    if (scope.accountAliases.length === 0 || !scope.accountAliases.includes(account)) {
      return false;
    }
  }

  if (isNetworkEffect(effect)) {
    if (scope.networkOrigins.length === 0) return false;
    const origin = originOf(effect.resource);
    if (!scope.networkOrigins.some((allowed) => allowed.trim().toLowerCase() === origin)) {
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------ rule eligibility */

function commandBasename(path: string): string {
  const key = canonicalPathKey(path);
  const parts = key.split(/[\\/]/u);
  return (parts[parts.length - 1] ?? key).toLowerCase();
}

function hasShellControl(value: string): boolean {
  return SHELL_CONTROL.test(value) || ENV_EXPANSION.test(value);
}

/**
 * Why an effect cannot be approved by a reusable rule. `undefined` means an
 * exact, low-risk command or explicitly bounded background action qualifies.
 */
export function ruleIneligibility(effect: Effect): string | undefined {
  if (effect.sensitive === true || isSensitiveRead(effect)) return 'sensitive';
  if (effect.requiresElevation === true) return 'elevation';
  if (effect.requiresForeground === true || FOREGROUND_EFFECT_KINDS[effect.kind] === true) {
    return 'foreground_input';
  }
  if (
    PLUGIN_EFFECT_KINDS[effect.kind] === true ||
    effect.pluginId !== undefined ||
    effect.pluginVersion !== undefined
  ) {
    return 'plugin_call';
  }
  if (EGRESS_EFFECT_KINDS[effect.kind] === true || isEgressEffect(effect)) {
    return 'clipboard_or_egress';
  }
  if (WRITE_EFFECT_KINDS[effect.kind] === true && BACKGROUND_EFFECT_KINDS[effect.kind] !== true) {
    return 'destructive_write';
  }
  if (
    effect.kind === 'shell' ||
    effect.kind === 'runShell' ||
    effect.kind === 'exec' ||
    effect.kind === 'cmd'
  ) {
    return 'combined_shell';
  }
  const risk = effectiveRisk(effect);
  if (risk === 'readOnly') return 'read_only';
  if (risk !== 'reversible') return 'risk_too_high';

  if (!isBackgroundEffect(effect) && COMMAND_EFFECT_KINDS[effect.kind] !== true) {
    return 'kind_not_rule_eligible';
  }
  if (
    effect.workspace === undefined ||
    effect.exeRealPath === undefined ||
    effect.exeHash === undefined ||
    effect.argv === undefined ||
    effect.cwdRealPath === undefined ||
    effect.envDigest === undefined ||
    effect.toolVersion === undefined
  ) {
    return 'binding_incomplete';
  }
  if (
    !isAbsolutePath(effect.workspace) ||
    !isAbsolutePath(effect.exeRealPath) ||
    !isAbsolutePath(effect.cwdRealPath)
  ) {
    return 'binding_not_absolute';
  }
  if (INTERPRETER_BASENAMES[commandBasename(effect.exeRealPath)] === true) {
    return 'interpreter_or_script';
  }
  if (hasShellControl(effect.resource)) return 'shell_metacharacters';
  if (effect.argv.some((argument) => hasShellControl(argument))) return 'shell_metacharacters';

  if (isBackgroundEffect(effect)) {
    if (BACKGROUND_EFFECT_KINDS[effect.kind] !== true) return 'background_kind_required';
    if (
      effect.appId === undefined ||
      effect.windowGeneration === undefined ||
      effect.actionType === undefined ||
      effect.region === undefined
    ) {
      return 'background_binding_missing';
    }
    const limits = effect.limits;
    if (
      limits === undefined ||
      (limits.maxCalls === undefined && limits.maxDurationMs === undefined)
    ) {
      return 'background_limits_missing';
    }
    return undefined;
  }
  return undefined;
}

export function isRuleEligible(effect: Effect): boolean {
  return ruleIneligibility(effect) === undefined;
}

function limitsWithin(
  requested: BackgroundLimits | undefined,
  ruleLimits: BackgroundLimits | undefined,
): boolean {
  if (ruleLimits === undefined) return false;
  if (ruleLimits.maxCalls === undefined && ruleLimits.maxDurationMs === undefined) return false;
  if (ruleLimits.maxCalls !== undefined && ruleLimits.maxCalls <= 0) return false;
  if (ruleLimits.maxDurationMs !== undefined && ruleLimits.maxDurationMs <= 0) return false;
  if (requested === undefined) return true;
  if (
    requested.maxCalls !== undefined &&
    (ruleLimits.maxCalls === undefined || requested.maxCalls > ruleLimits.maxCalls)
  ) {
    return false;
  }
  if (
    requested.maxDurationMs !== undefined &&
    (ruleLimits.maxDurationMs === undefined || requested.maxDurationMs > ruleLimits.maxDurationMs)
  ) {
    return false;
  }
  return true;
}

export type RuleMatchContext = {
  readonly now: number;
  readonly scopeRev: number;
  readonly unattended: boolean;
};

/**
 * Exact rule match. Every binding must be equal (canonical path, case-folded for
 * Windows; exhaustive argv; principal and scope revision). No prefix, wildcard,
 * alias or PATH lookup is ever used.
 */
export function ruleMatches(rule: EffectRule, effect: Effect, context: RuleMatchContext): boolean {
  if (rule.disabled === true) return false;
  if (rule.scopeRev !== effect.scopeRev || rule.scopeRev !== context.scopeRev) return false;
  const ruleExpiry = Date.parse(rule.expiresAt);
  if (!Number.isFinite(ruleExpiry) || ruleExpiry <= context.now) return false;
  if (context.unattended && rule.unattended !== true) return false;
  if (ruleIneligibility(effect) !== undefined) return false;

  const principal = `${effect.runId}/${effect.agentId}`;
  const rulePrincipal =
    typeof rule.principal === 'string'
      ? rule.principal
      : `${rule.principal.runId}/${rule.principal.agentId}`;
  if (rulePrincipal !== principal) return false;

  const workspace = effect.workspace;
  const exeRealPath = effect.exeRealPath;
  const exeHash = effect.exeHash;
  const argv = effect.argv;
  const cwdRealPath = effect.cwdRealPath;
  const envDigest = effect.envDigest;
  const toolVersion = effect.toolVersion;
  if (
    workspace === undefined ||
    exeRealPath === undefined ||
    exeHash === undefined ||
    argv === undefined ||
    cwdRealPath === undefined ||
    envDigest === undefined ||
    toolVersion === undefined
  ) {
    return false;
  }

  if (canonicalPathKey(rule.workspace) !== canonicalPathKey(workspace)) return false;
  if (canonicalPathKey(rule.exeRealPath) !== canonicalPathKey(exeRealPath)) return false;
  if (rule.exeHash !== exeHash) return false;
  if (rule.argv.length !== argv.length) return false;
  for (let index = 0; index < argv.length; index += 1) {
    if (rule.argv[index] !== argv[index]) return false;
  }
  if (canonicalPathKey(rule.cwdRealPath) !== canonicalPathKey(cwdRealPath)) return false;
  if (rule.envDigest !== envDigest) return false;
  if (rule.toolVersion !== toolVersion) return false;
  if (rule.kind !== undefined && rule.kind !== effect.kind) return false;
  if (rule.resource !== undefined && rule.resource !== effect.resource) return false;

  if (isBackgroundEffect(effect)) {
    if (rule.kind === undefined) return false;
    if (
      rule.appId !== effect.appId ||
      rule.windowGeneration !== effect.windowGeneration ||
      rule.actionType !== effect.actionType ||
      rule.region !== effect.region
    ) {
      return false;
    }
    if (!limitsWithin(effect.limits, rule.limits)) return false;
  } else if (
    rule.appId !== undefined ||
    rule.windowGeneration !== undefined ||
    rule.actionType !== undefined ||
    rule.region !== undefined ||
    rule.limits !== undefined
  ) {
    return false;
  }
  return true;
}

/* ------------------------------------------------------------- rule store */

export type EffectRuleStoreOptions = {
  readonly rules?: readonly EffectRule[] | undefined;
  readonly onChange?: ((rules: readonly PersistedEffectRule[]) => void) | undefined;
};

/** In-memory, strict-Zod validated rule store with immediate disable/delete. */
export class EffectRuleStore {
  private readonly rules = new Map<string, EffectRule>();
  private readonly onChange: ((rules: readonly PersistedEffectRule[]) => void) | undefined;

  constructor(options: EffectRuleStoreOptions = {}) {
    this.onChange = options.onChange;
    if (options.rules !== undefined) {
      for (const rule of options.rules) this.insert(rule, false);
    }
  }

  list(): readonly EffectRule[] {
    return [...this.rules.values()].sort((left, right) => left.ruleId.localeCompare(right.ruleId));
  }

  get(ruleId: string): EffectRule | undefined {
    return this.rules.get(ruleId);
  }

  active(now: number): readonly EffectRule[] {
    return this.list().filter((rule) => {
      if (rule.disabled === true) return false;
      const expiry = Date.parse(rule.expiresAt);
      return Number.isFinite(expiry) && expiry > now;
    });
  }

  add(rule: EffectRule): EffectRule {
    return this.insert(rule, true);
  }

  create(rule: EffectRule): PersistedEffectRule {
    const persisted = persistedEffectRuleSchema.parse({
      ...rule,
      schemaVersion: 1,
      disabled: rule.disabled ?? false,
    });
    this.rules.set(persisted.ruleId, persisted);
    this.notify();
    return persisted;
  }

  disable(ruleId: string): EffectRule | undefined {
    const existing = this.rules.get(ruleId);
    if (existing === undefined) return undefined;
    const updated: EffectRule = { ...existing, disabled: true };
    this.rules.set(ruleId, updated);
    this.notify();
    return updated;
  }

  enable(ruleId: string): EffectRule | undefined {
    const existing = this.rules.get(ruleId);
    if (existing === undefined) return undefined;
    const updated: EffectRule = { ...existing, disabled: false };
    this.rules.set(ruleId, updated);
    this.notify();
    return updated;
  }

  remove(ruleId: string): boolean {
    const removed = this.rules.delete(ruleId);
    if (removed) this.notify();
    return removed;
  }

  clear(): void {
    if (this.rules.size === 0) return;
    this.rules.clear();
    this.notify();
  }

  /** Replace the whole store from persisted `{schemaVersion: 1, rules}` or a rule array. */
  load(raw: unknown): void {
    const rules: readonly PersistedEffectRule[] = Array.isArray(raw)
      ? raw.map((entry) => persistedEffectRuleSchema.parse(entry))
      : persistedEffectRuleEnvelopeSchema.parse(raw).rules;
    this.rules.clear();
    for (const rule of rules) {
      this.rules.set(rule.ruleId, rule);
    }
    this.notify();
  }

  toPersisted(): PersistedEffectRuleEnvelope {
    return persistedEffectRuleEnvelopeSchema.parse({
      schemaVersion: 1,
      rules: this.list().map((rule) =>
        persistedEffectRuleSchema.parse({
          ...rule,
          schemaVersion: 1,
          disabled: rule.disabled ?? false,
        }),
      ),
    });
  }

  private insert(rule: EffectRule, notify: boolean): EffectRule {
    const parsed = effectRuleSchema.parse(rule);
    this.rules.set(parsed.ruleId, parsed);
    if (notify) this.notify();
    return parsed;
  }

  private notify(): void {
    this.onChange?.(
      this.list().map((rule) =>
        persistedEffectRuleSchema.parse({
          ...rule,
          schemaVersion: 1,
          disabled: rule.disabled ?? false,
        }),
      ),
    );
  }
}

/* --------------------------------------------------------------- policy */

const EMPTY_SCOPE: Scope = {
  workspaceRoots: [],
  appIds: [],
  accountAliases: [],
  effects: [],
  networkOrigins: [],
  rev: 0,
};

/**
 * Explicit kind allow-list for a run scope derived from the host's declared
 * allowed roots. Empty roots still mean no file permission; the scope is an
 * upper bound and every producing effect still needs a rule or a prompt.
 */
const DEFAULT_EFFECT_KINDS: readonly string[] = [
  'screenshot',
  'tap',
  'key',
  'hold',
  'move',
  'wheel',
  'drag',
  'chord',
  'acquireWindow',
  'discoverTargets',
  'observe',
  'switchWindow',
  'releaseWindow',
  'wait',
  'queryState',
  'fetchEvidence',
  'done',
  'launchApp',
  'shell',
  'readFile',
  'writeFile',
  'applyPatch',
  'deletePath',
  'movePath',
  'makeDir',
  'searchFiles',
  'listDir',
  'osClick',
  'osKey',
  'clipboardRead',
  'clipboardWrite',
  'observe',
  'read',
  'statPath',
  'screenCapture',
  'captureScreen',
  'readScreen',
  'observeScreen',
  'ocr',
  'queryWindow',
  'getWindowState',
  'command',
  'runProgram',
  'spawn',
  'plugin',
  'pluginCall',
  'invokePlugin',
  'mcpCall',
  'pluginTool',
  'network',
  'networkRequest',
  'networkSend',
  'httpRequest',
  'egress',
  'upload',
  'externalSend',
  'send',
  'share',
  'background',
  'backgroundAction',
  'backgroundWrite',
  'buildTool',
  'verifyTool',
  'runTool',
  'rollbackTool',
  'spawnAgent',
  'joinAgent',
  'cancelAgent',
];

/** Build the upper-bound scope for a configured run (explicit roots, no wildcard). */
export function defaultScopeForRoots(workspaceRoots: readonly string[], rev = 0): Scope {
  return scopeSchema.parse({
    workspaceRoots: workspaceRoots.filter((root) => root.trim().length > 0),
    appIds: [],
    accountAliases: [],
    effects: [...DEFAULT_EFFECT_KINDS],
    networkOrigins: [],
    rev,
  });
}

export type PolicyAllow = {
  readonly kind: 'allow';
  readonly source: 'read_only' | 'rule';
  readonly decision: 'read_only' | 'rule';
  readonly ruleId?: string;
};

export type PolicyAsk = {
  readonly kind: 'ask';
  readonly source: 'user_once';
};

export type PolicyDeny = {
  readonly kind: 'deny';
  readonly source: PolicyDecisionSource;
  readonly code: string;
  readonly detail: string;
  readonly stale: boolean;
};

export type PolicyDecision = PolicyAllow | PolicyAsk | PolicyDeny;

export type EffectPolicyOptions = {
  readonly mode?: PolicyMode | undefined;
  readonly scope?: Scope | undefined;
  readonly planMode?: boolean | undefined;
  readonly unattended?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly rules?: EffectRuleStore | undefined;
  readonly revocationRev?: number | undefined;
};

export type EvaluateOptions = {
  readonly unattended?: boolean | undefined;
  readonly now?: number | undefined;
};

export type RuleOptions = {
  readonly ruleId?: string | undefined;
  readonly ttlMs?: number | undefined;
  readonly unattended?: boolean | undefined;
  readonly now?: number | undefined;
};

function denied(
  source: PolicyDecisionSource,
  code: string,
  detail: string,
  stale = false,
): PolicyDeny {
  return { kind: 'deny', source, code, detail, stale };
}

export class EffectPolicy {
  readonly rules: EffectRuleStore;
  private mode: PolicyMode;
  private scope: Scope;
  private planMode: boolean;
  private unattended: boolean;
  private revocation = 0;
  private readonly revokedPrincipals = new Set<string>();
  private readonly now: () => number;

  constructor(options: EffectPolicyOptions = {}) {
    this.mode = options.mode ?? 'ask';
    this.scope = options.scope === undefined ? EMPTY_SCOPE : scopeSchema.parse(options.scope);
    this.planMode = options.planMode ?? false;
    this.unattended = options.unattended ?? false;
    this.rules = options.rules ?? new EffectRuleStore();
    this.revocation = options.revocationRev ?? 0;
    this.now = options.now ?? (() => Date.now());
  }

  get currentMode(): PolicyMode {
    return this.mode;
  }

  get effectiveMode(): PolicyMode {
    return this.planMode ? 'observe' : this.mode;
  }

  get currentScope(): Scope {
    return this.scope;
  }

  get isPlanMode(): boolean {
    return this.planMode;
  }

  get isUnattended(): boolean {
    return this.unattended;
  }

  get revocationRev(): number {
    return this.revocation;
  }

  isPrincipalRevoked(principal: string): boolean {
    return this.revokedPrincipals.has(principal);
  }

  setMode(mode: PolicyMode): void {
    if (mode !== 'observe' && mode !== 'ask' && mode !== 'rules') {
      throw new TypeError(`unknown policy mode: ${String(mode)}`);
    }
    this.mode = mode;
  }

  setPlanMode(enabled: boolean): void {
    this.planMode = enabled;
  }

  setUnattended(enabled: boolean): void {
    this.unattended = enabled;
  }

  setScope(scope: Scope): void {
    this.scope = scopeSchema.parse(scope);
    this.revocation += 1;
  }

  bumpRevocation(): number {
    this.revocation += 1;
    return this.revocation;
  }

  revokePrincipal(principal: string): void {
    this.revokedPrincipals.add(principal);
    this.revocation += 1;
    for (const rule of this.rules.list()) {
      const key =
        typeof rule.principal === 'string'
          ? rule.principal
          : `${rule.principal.runId}/${rule.principal.agentId}`;
      if (key === principal) this.rules.remove(rule.ruleId);
    }
  }

  /** Revoke every outstanding grant and rule; pending prompts are cancelled by the service. */
  revokeAll(): void {
    this.rules.clear();
    this.revocation += 1;
  }

  /** Rollback: invalidate all grants/rules, drop to read-only observe; never auto-approve. */
  rollback(): void {
    this.mode = 'observe';
    this.planMode = false;
    this.rules.clear();
    this.revocation += 1;
  }

  evaluate(effect: Effect, options: EvaluateOptions = {}): PolicyDecision {
    const now = options.now ?? this.now();
    // `effect.unattended` is a proposal field, never authority over the run's mode.
    const unattended = options.unattended ?? this.unattended;

    const hard = hardDenyOf(effect);
    if (hard !== undefined) return denied('hard_deny', hard.code, hard.detail);

    if (effect.scopeRev !== this.scope.rev) {
      return denied('scope', ERROR.AUTHORIZATION_REQUIRED, 'scope_rev_mismatch', true);
    }
    if (!scopeAllowsEffect(effect, this.scope)) {
      return denied('scope', ERROR.AUTHORIZATION_REQUIRED, 'out_of_scope');
    }
    if (this.planMode && isProducingEffect(effect)) {
      return denied('plan', ERROR.AUTHORIZATION_REQUIRED, 'plan_mode_read_only');
    }

    const principal = `${effect.runId}/${effect.agentId}`;
    if (this.revokedPrincipals.has(principal)) {
      return denied('revocation', ERROR.AUTHORIZATION_REQUIRED, 'principal_revoked');
    }

    const mode = this.effectiveMode;
    if (isReadOnlyEffect(effect)) {
      if (!isSensitiveRead(effect)) {
        return { kind: 'allow', source: 'read_only', decision: 'read_only' };
      }
      if (unattended) {
        return denied('unattended', ERROR.AUTHORIZATION_REQUIRED, 'sensitive_read_unattended');
      }
      return { kind: 'ask', source: 'user_once' };
    }

    if (mode === 'observe') {
      return denied(
        this.planMode ? 'plan' : 'scope',
        ERROR.AUTHORIZATION_REQUIRED,
        this.planMode ? 'plan_mode_read_only' : 'observe_mode_read_only',
      );
    }
    if (mode === 'ask') {
      if (unattended) {
        return denied(
          'unattended',
          ERROR.AUTHORIZATION_REQUIRED,
          'confirmation_required_unattended',
        );
      }
      return { kind: 'ask', source: 'user_once' };
    }

    // mode === 'rules'
    if (ruleIneligibility(effect) === undefined) {
      const match = this.rules
        .active(now)
        .find((rule) => ruleMatches(rule, effect, { now, scopeRev: this.scope.rev, unattended }));
      if (match !== undefined) {
        return { kind: 'allow', source: 'rule', decision: 'rule', ruleId: match.ruleId };
      }
    }
    if (unattended) {
      return denied('unattended', ERROR.AUTHORIZATION_REQUIRED, 'no_matching_rule_unattended');
    }
    return { kind: 'ask', source: 'user_once' };
  }

  previewRule(effect: Effect, options: RuleOptions = {}): RulePreview {
    const ineligibility = ruleIneligibility(effect);
    if (ineligibility !== undefined) {
      throw new RangeError(`effect cannot be bound to a rule: ${ineligibility}`);
    }
    const now = options.now ?? this.now();
    const ttl = clampRuleTtl(options.ttlMs);
    const expiresAt = new Date(now + ttl).toISOString();
    const unattended = options.unattended ?? false;

    const base: RulePreview = {
      principal: { runId: effect.runId, agentId: effect.agentId },
      workspace: effect.workspace ?? '',
      exeRealPath: effect.exeRealPath ?? '',
      exeHash: effect.exeHash ?? '',
      argv: effect.argv === undefined ? [] : [...effect.argv],
      cwdRealPath: effect.cwdRealPath ?? '',
      envDigest: effect.envDigest ?? '',
      toolVersion: effect.toolVersion ?? CAPYAGENT_TOOL_VERSION,
      scopeRev: effect.scopeRev,
      expiresAt,
      unattended,
      kind: effect.kind,
      resource: effect.resource,
    };
    if (isBackgroundEffect(effect)) {
      return rulePreviewSchema.parse({
        ...base,
        ...(effect.appId === undefined ? {} : { appId: effect.appId }),
        ...(effect.windowGeneration === undefined
          ? {}
          : { windowGeneration: effect.windowGeneration }),
        ...(effect.actionType === undefined ? {} : { actionType: effect.actionType }),
        ...(effect.region === undefined ? {} : { region: effect.region }),
        ...(effect.limits === undefined ? {} : { limits: { ...effect.limits } }),
      });
    }
    return rulePreviewSchema.parse(base);
  }

  createRule(effect: Effect, options: RuleOptions = {}): EffectRule {
    const preview = this.previewRule(effect, options);
    const now = options.now ?? this.now();
    const rule: EffectRule = {
      ruleId: options.ruleId ?? `rule-${randomUUID()}`,
      ...preview,
      createdAt: new Date(now).toISOString(),
      disabled: false,
      schemaVersion: 1,
    };
    this.rules.add(rule);
    return rule;
  }
}

export function clampRuleTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return DEFAULT_RULE_TTL_MS;
  return Math.min(Math.max(Math.trunc(ttlMs), 1), DEFAULT_RULE_TTL_MS);
}

export function clampApprovalTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs)) return MAX_APPROVAL_TTL_MS;
  return Math.min(Math.max(Math.trunc(ttlMs), 1), MAX_APPROVAL_TTL_MS);
}

/* ------------------------------------------------------- policy matrix */

const MATRIX_KEY_SEPARATOR = '\u0000';

export function matrixCellKey(
  mode: PolicyMode,
  source: PolicyDecisionSource,
  risk: SideEffectLevel,
): string {
  return `${mode}${MATRIX_KEY_SEPARATOR}${source}${MATRIX_KEY_SEPARATOR}${risk}`;
}

export class PolicyMatrixRecorder {
  private readonly cells = new Map<string, PolicyMatrixCell>();

  record(mode: PolicyMode, source: PolicyDecisionSource, risk: SideEffectLevel): void {
    const key = matrixCellKey(mode, source, risk);
    const existing = this.cells.get(key);
    if (existing === undefined) {
      this.cells.set(key, { mode, source, risk, count: 1 });
    } else {
      this.cells.set(key, { ...existing, count: existing.count + 1 });
    }
  }

  snapshot(generatedAt: string): PolicyMatrix {
    return {
      schemaVersion: 1,
      generatedAt,
      cells: [...this.cells.values()].sort((left, right) =>
        `${left.mode}|${left.source}|${left.risk}`.localeCompare(
          `${right.mode}|${right.source}|${right.risk}`,
        ),
      ),
    };
  }
}
