import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { EffectAuthorizationGate } from '../app/authorization.js';
import { ConfigAuthority, type RunConfig } from '../app/config-authority.js';
import {
  evidenceSchema,
  investigationSchema,
  type RuleState,
  ruleStateSchema,
} from '../contracts/cli-state.js';
import {
  type AuthorizationPrompt,
  type Effect,
  type EffectDecision,
  effectSchema,
  type Grant,
  MAX_APPROVAL_TTL_MS,
  policyModeSchema,
  type RulePreview,
} from '../contracts/effect.js';
import { CapyAgentError, ERROR, isContractError } from '../contracts/errors.js';
import type { Receipt, Scope } from '../contracts/execution.js';
import { redactSensitiveText } from '../contracts/host.js';
import type { Plan, PlanBinding, PlanEvidence } from '../contracts/plan.js';
import { sha256Hex } from '../core/compiler/canonical.js';
import { isPathInsideRoots } from '../core/loop/host-guard.js';
import { PlanModeController } from '../core/loop/plan-mode.js';
import {
  defaultScopeForRoots,
  EffectPolicy,
  type EvaluateOptions,
  isProducingEffect,
  isRuleEligible,
  type PolicyDecision,
  stableStringify,
} from '../core/loop/policy.js';
import type { AuthorizationDecision, AuthorizationRequest, Clock } from '../core/loop/ports.js';
import { parseStoredSettings, settingsFilePath } from '../core/store/settings-store.js';
import { isErrnoCode, withDataRootLock, writeFileAtomic } from '../core/trace/fs-utils.js';
import type { ChatContext } from './chat-context.js';

type Choose = (
  message: string,
  choices: readonly { value: EffectDecision; label: string }[],
  signal?: AbortSignal,
) => Promise<EffectDecision | undefined>;

type AuthorizationOptions = {
  readonly allowedRoots?: readonly string[];
  readonly choose?: Choose;
  readonly stop?: () => void;
  /**
   * Explicit per-run opt-in (`--allow-shell`): shell effects may proceed
   * without an interactive prompt. Hard denies, scope, observe mode and
   * plan investigation still apply; other effects are unaffected.
   */
  readonly allowShell?: boolean;
};

const RULE_LOCK = { lockName: '.cli-permissions.lock' };
const PATH_EFFECTS: Readonly<Record<string, true>> = {
  readFile: true,
  statPath: true,
  writeFile: true,
  applyPatch: true,
  deletePath: true,
  movePath: true,
  makeDir: true,
  searchFiles: true,
  listDir: true,
};

function readRuleState(file: string): RuleState {
  try {
    return ruleStateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
    return { schemaVersion: 1, revocation: 0, rules: [] };
  }
}

function ruleFile(root: string): string {
  return join(root, 'work', 'permissions.json');
}

function workspaceKey(root: string): string {
  const actual = realpathSync(root);
  const info = statSync(actual, { bigint: true });
  if (!info.isDirectory()) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '工作区不是目录。');
  }
  return sha256Hex(JSON.stringify([resolve(root), actual, String(info.dev), String(info.ino)]));
}

// Consumption is synchronous in core. Check the atomically published revision
// here as well as before displaying a prompt, without opening a credential vault.
function configMatches(file: string, config: RunConfig): boolean {
  try {
    const { doc } = parseStoredSettings(JSON.parse(readFileSync(file, 'utf8')));
    return doc.rev === config.rev && doc.permissionMode === config.permissionMode;
  } catch (error) {
    return isErrnoCode(error, 'ENOENT') && config.rev === 0 && config.permissionMode === 'ask';
  }
}

function displaySafe(text: string): string {
  const clean = stripVTControlCharacters(text)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: untrusted terminal text
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '�');
  return redactSensitiveText(clean).replace(
    /(--(?:api[-_]?key|(?:auth[-_]|access[-_]|refresh[-_])?token|password|passwd|secret|credential)\s+)(?:"[^"]*"|'[^']*'|\S+)/giu,
    '$1[redacted]',
  );
}

function formatApproval(prompt: AuthorizationPrompt, effect: Effect, root: string): string {
  const { requester, parent } = prompt;
  const rule = prompt.rulePreview;
  let hideValue = false;
  const argv = prompt.argv.map((arg) => {
    const display = hideValue ? '[redacted]' : displaySafe(arg);
    hideValue =
      /^--(?:api[-_]?key|(?:auth[-_]|access[-_]|refresh[-_])?token|password|passwd|secret|credential)$/iu.test(
        arg,
      );
    return display;
  });
  return [
    '请求授权（仅限当前操作）',
    `请求者：${JSON.stringify([requester.runId, requester.agentId, effect.stepId])}`,
    ...(parent === undefined ? [] : [`父请求：${JSON.stringify(parent)}`]),
    `动作：${JSON.stringify(effect.kind)} · 风险：${prompt.risk}${prompt.sensitive ? ' · 敏感' : ''}${prompt.requiresForeground ? ' · 需要前台' : ''}${prompt.requiresElevation ? ' · 需要提权' : ''}`,
    `对象：${JSON.stringify(prompt.resource)} · 目标：${JSON.stringify(prompt.target)}`,
    `工作区：${JSON.stringify(root)} · 工作目录：${JSON.stringify(prompt.cwd)} · 配置/权限版本：${effect.scopeRev}`,
    ...(effect.exeRealPath === undefined
      ? []
      : [`可执行文件：${JSON.stringify(effect.exeRealPath)}`]),
    ...(effect.argv === undefined ? [] : [`参数 argv：${JSON.stringify(argv)}`]),
    `理由：${JSON.stringify(prompt.intent)}`,
    ...(prompt.diff === undefined ? [] : [`变更：${JSON.stringify(displaySafe(prompt.diff))}`]),
    ...(prompt.preview === undefined
      ? []
      : [`预览：${JSON.stringify(displaySafe(prompt.preview))}`]),
    `参数摘要：${effect.normalizedArgsHash} · 响应截止：${prompt.expiresAt}`,
    ...(effect.leaseGeneration === undefined ? [] : [`窗口租约代次：${effect.leaseGeneration}`]),
    ...(effect.pluginId === undefined
      ? []
      : [
          `插件：${JSON.stringify(effect.pluginId)} · 版本：${JSON.stringify(effect.pluginVersion)}`,
        ]),
    ...(rule === undefined
      ? []
      : [`精确绑定：程序 ${rule.exeHash} · 环境 ${rule.envDigest} · 工具 ${rule.toolVersion}`]),
  ]
    .map(displaySafe)
    .join('\n');
}

class ChatEffectPolicy extends EffectPolicy {
  readonly workspaceKey: string;
  readonly file: string;
  private readonly settings: string;
  private readonly persistedRevocation: number;
  private readonly boundScope: Scope;
  private readonly mayAct: ((effect: Effect) => boolean) | undefined;

  constructor(
    private readonly ctx: ChatContext,
    private readonly config: RunConfig,
    private readonly clock: Clock,
    scope: Scope,
    mayAct?: (effect: Effect) => boolean,
    private readonly allowShell = false,
  ) {
    super({
      mode: config.permissionMode,
      scope,
      now: () => clock.now(),
      unattended: !ctx.interactive,
    });
    this.mayAct = mayAct;
    this.boundScope = this.currentScope;
    this.workspaceKey = workspaceKey(ctx.workspaceRoot);
    this.file = ruleFile(ctx.dataRoot);
    this.settings = settingsFilePath(ctx.dataRoot);
    this.persistedRevocation = readRuleState(this.file).revocation;
  }

  currentState(effect: Effect): RuleState | undefined {
    if (
      this.ctx.signal.aborted ||
      this.revocationRev !== 0 ||
      this.mayAct?.(effect) === false ||
      this.currentMode !== this.config.permissionMode ||
      this.currentScope !== this.boundScope ||
      (effect.workspace !== undefined &&
        (!isAbsolute(effect.workspace) ||
          resolve(effect.workspace) !== resolve(this.ctx.workspaceRoot))) ||
      (PATH_EFFECTS[effect.kind] === true &&
        !isPathInsideRoots(
          resolve(effect.cwdRealPath ?? this.ctx.workspaceRoot, effect.resource),
          this.boundScope.workspaceRoots,
        )) ||
      !configMatches(this.settings, this.config)
    )
      return undefined;
    try {
      if (workspaceKey(this.ctx.workspaceRoot) !== this.workspaceKey) return undefined;
      const state = readRuleState(this.file);
      if (state.revocation === this.persistedRevocation) return state;
    } catch {
      // Directory identity or durable rules are unavailable. Do not consume a grant.
    }
    return undefined;
  }

  private bindingKey(effect: Effect, { expiresAt: _expiresAt, ...binding }: RulePreview): string {
    return sha256Hex(
      stableStringify({
        sessionId: this.ctx.sessionId,
        workspaceKey: this.workspaceKey,
        scope: this.currentScope,
        binding,
        args: effect.normalizedArgsHash,
        leaseGeneration: effect.leaseGeneration,
      }),
    );
  }

  override evaluate(effect: Effect, options: EvaluateOptions = {}): PolicyDecision {
    const state = this.currentState(effect);
    if (state === undefined) {
      return {
        kind: 'deny',
        source: 'scope',
        code: ERROR.AUTHORIZATION_REQUIRED,
        detail: 'cli_binding_stale',
        stale: true,
      };
    }
    // Rehydrate only an exact live match for the effect currently being checked.
    // Core's grant issue/consume reads this store synchronously after evaluate.
    this.rules.clear();
    if (
      state.rules.length !== 0 &&
      this.effectiveMode === 'rules' &&
      !this.isUnattended &&
      isRuleEligible(effect)
    ) {
      const now = options.now ?? this.clock.now();
      const preview = this.previewRule(effect, { now });
      const key = this.bindingKey(effect, preview);
      const stored = state.rules.find(
        (rule) =>
          rule.bindingKey === key &&
          rule.revokedAt === undefined &&
          Date.parse(rule.expiresAt) > now,
      );
      if (stored !== undefined) {
        this.rules.add({ ...preview, ruleId: stored.ruleId, expiresAt: stored.expiresAt });
      }
    }
    if (this.allowShell && effect.kind === 'shell' && options.unattended === undefined) {
      return super.evaluate(effect, { ...options, unattended: false });
    }
    return super.evaluate(effect, options);
  }

  async recordRule(
    effect: Effect,
    preview: RulePreview,
    grant: Grant,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    return withDataRootLock(
      this.ctx.dataRoot,
      async () => {
        const now = this.clock.now();
        const state = this.currentState(effect);
        if (
          state === undefined ||
          signal.aborted ||
          now >= Date.parse(grant.expiresAt) ||
          now >= Date.parse(preview.expiresAt)
        )
          return;
        const key = this.bindingKey(effect, preview);
        const existing = state.rules.find(
          (rule) =>
            rule.bindingKey === key &&
            rule.revokedAt === undefined &&
            Date.parse(rule.expiresAt) > now,
        );
        if (existing !== undefined) return existing.ruleId;
        const ruleId = `rule-${randomUUID()}`;
        state.rules.push({
          ruleId,
          principal: { runId: effect.runId, agentId: effect.agentId },
          workspaceKey: this.workspaceKey,
          bindingKey: key,
          scopeRev: effect.scopeRev,
          expiresAt: preview.expiresAt,
        });
        // Store a binding digest instead of persisting command arguments or env.
        await writeFileAtomic(this.file, `${JSON.stringify(state)}\n`, 0o600);
        return ruleId;
      },
      RULE_LOCK,
    );
  }
}

type Attempt = { readonly effect: Effect; promptId?: string; rule?: RulePreview };

const CONFIRM_OPTIONS = [
  { value: 'approve_once', label: '允许一次' },
  { value: 'deny', label: '拒绝' },
  { value: 'stop', label: '停止本轮' },
] as const;
const RULE_OPTION = { value: 'create_rule', label: '允许此次并保存精确规则' } as const;

function deniedReceipt(effect: Effect, status: 'rejected' | 'stale' = 'rejected'): Receipt<Grant> {
  return { requestId: effect.id, seq: 0, status, code: ERROR.AUTHORIZATION_REQUIRED };
}

class ChatEffectGate extends EffectAuthorizationGate {
  private readonly attempts: Map<string, Attempt>;
  private readonly grants = new Map<string, AbortSignal>();

  constructor(
    private readonly ctx: ChatContext,
    private readonly policy: ChatEffectPolicy,
    clock: Clock,
    options: AuthorizationOptions,
  ) {
    const attempts = new Map<string, Attempt>();
    let prompting = false;
    super({
      clock,
      policy,
      onStop: () => options.stop?.(),
      confirm: async (prompt, signal) => {
        const attempt = attempts.get(prompt.effectId);
        if (attempt === undefined || signal.aborted || prompting) return 'deny';
        if (
          options.allowShell === true &&
          attempt.effect.kind === 'shell' &&
          !prompt.sensitive &&
          !prompt.requiresForeground &&
          !prompt.requiresElevation
        ) {
          ctx.print(
            `shell 已按 --allow-shell 放行（本轮显式授权，未弹审批）：${displaySafe(attempt.effect.resource)}`,
          );
          return 'approve_once';
        }
        if (!ctx.interactive) return 'deny';
        attempt.promptId = prompt.authId;
        prompting = true;
        try {
          const card = formatApproval(prompt, attempt.effect, ctx.workspaceRoot);
          const rule = policy.currentMode === 'rules' ? prompt.rulePreview : undefined;
          const ruleText =
            rule === undefined
              ? ''
              : `精确规则仅限此会话、请求者、命令和配置，不能用于无人值守；到期：${rule.expiresAt}。`;
          let choice: EffectDecision | undefined;
          if (options.choose !== undefined) {
            choice = await options.choose(
              rule === undefined ? card : `${card}\n${ruleText}`,
              rule === undefined ? CONFIRM_OPTIONS : [...CONFIRM_OPTIONS, RULE_OPTION],
              signal,
            );
          } else if (
            await ctx.confirm(
              `${card}\n允许一次？${rule === undefined ? '' : '（如未同意，可另行选择创建精确规则）'}`,
              signal,
            )
          ) {
            choice = 'approve_once';
          } else if (
            rule !== undefined &&
            !signal.aborted &&
            clock.now() < Date.parse(prompt.expiresAt) &&
            policy.currentState(attempt.effect) !== undefined
          ) {
            if (
              await ctx.confirm(`${card}\n${ruleText}\n单独确认：允许此次并保存精确规则？`, signal)
            ) {
              choice = 'create_rule';
            }
          }
          if (signal.aborted) return 'deny';
          if (choice === 'create_rule') {
            if (rule === undefined) return 'deny';
            // Persist the reviewed binding only after core has issued an exact,
            // unexpired one-time grant for it.
            attempt.rule = rule;
            return 'approve_once';
          }
          return choice ?? 'deny';
        } finally {
          prompting = false;
        }
      },
    });
    this.attempts = attempts;
  }

  override async request(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    return {
      authId: `auth-${request.runId}-${request.stepId}`,
      granted: false,
      reason: 'exact_effect_required',
    };
  }

  override async authorizeEffect(
    effectInput: Effect,
    signal: AbortSignal,
  ): Promise<AuthorizationDecision> {
    const { receipt, promptId, effect } = await this.adjudicate(effectInput, signal);
    const details = {
      prompted: promptId !== undefined,
      ...(effect === undefined ? {} : { effect }),
    };
    return receipt.status === 'accepted'
      ? {
          ...details,
          authId: promptId ?? receipt.value.grantId,
          granted: true,
          grantId: receipt.value.grantId,
          reason: promptId === undefined ? receipt.value.decision : 'confirmed',
        }
      : {
          ...details,
          authId: promptId ?? `auth-${receipt.requestId}`,
          granted: false,
          reason: receipt.code,
        };
  }

  async adjudicate(
    effectInput: Effect,
    signal: AbortSignal,
  ): Promise<{ receipt: Receipt<Grant>; promptId?: string; effect?: Effect }> {
    const activeSignal =
      signal === this.ctx.signal ? signal : AbortSignal.any([signal, this.ctx.signal]);
    const parsed = effectSchema.safeParse(effectInput);
    if (!parsed.success)
      return { receipt: await this.service.authorize(effectInput, activeSignal) };
    const effect = parsed.data;
    if (this.attempts.has(effect.id)) return { receipt: deniedReceipt(effect), effect };
    const attempt: Attempt = { effect };
    this.attempts.set(effect.id, attempt);
    try {
      let receipt = await this.service.authorize(effect, activeSignal);
      if (receipt.status === 'accepted' && attempt.rule !== undefined) {
        const ruleId = await this.policy.recordRule(
          effect,
          attempt.rule,
          receipt.value,
          activeSignal,
        );
        if (ruleId === undefined) receipt = deniedReceipt(effect, 'stale');
        else this.ctx.print(`精确规则已保存：${ruleId}`);
      }
      if (receipt.status === 'accepted') {
        if (activeSignal.aborted) receipt = deniedReceipt(effect);
        else this.grants.set(receipt.value.grantId, activeSignal);
      } else if (!this.ctx.interactive && effect.kind === 'shell') {
        this.ctx.print(
          'shell 已拒绝：-p/无交互模式不能弹审批，默认不放行 shell（未执行）。' +
            '如需本轮放行，加 --allow-shell 重新运行；或在交互终端逐次批准。' +
            'observe 模式、计划调查与硬拒绝不受 --allow-shell 影响。',
        );
      }
      return {
        receipt,
        effect,
        ...(attempt.promptId === undefined ? {} : { promptId: attempt.promptId }),
      };
    } finally {
      this.attempts.delete(effect.id);
    }
  }

  override consumeEffect(grantId: string, effect: Effect): void {
    const signal = this.grants.get(grantId);
    if (signal === undefined || signal.aborted) {
      this.grants.delete(grantId);
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '授权已取消或不属于此操作。');
    }
    super.consumeEffect(grantId, effect);
    this.grants.delete(grantId);
  }
}

export async function createChatAuthorization(
  ctx: ChatContext,
  config: RunConfig,
  clock: Clock,
  options: AuthorizationOptions = {},
): Promise<EffectAuthorizationGate> {
  const scope = defaultScopeForRoots(options.allowedRoots ?? [ctx.workspaceRoot], config.rev);
  return new ChatEffectGate(
    ctx,
    new ChatEffectPolicy(ctx, config, clock, scope, undefined, options.allowShell === true),
    clock,
    options,
  );
}

const PERMISSIONS_HELP = '用法：/permissions [mode [observe|ask|rules] | rules | revoke <规则 ID>]';

export async function permissionsCommand(ctx: ChatContext, line: string): Promise<boolean> {
  const [command, action, value, ...extra] = line.trim().split(/\s+/u);
  if (command !== '/permissions') return false;
  const authority = new ConfigAuthority(ctx.dataRoot, { actor: 'linux-cli' });
  const file = ruleFile(ctx.dataRoot);
  if (extra.length !== 0) {
    ctx.print(PERMISSIONS_HELP);
  } else if ((action === undefined || action === 'mode') && value === undefined) {
    const view = await authority.read();
    ctx.print(
      `权限模式：${view.permissionMode} · 配置版本 ${view.rev}。observe 仅观察；ask 逐次确认；rules 优先匹配精确规则。`,
    );
  } else if (action === 'mode' && value !== undefined) {
    const mode = policyModeSchema.safeParse(value);
    if (!mode.success) ctx.print(PERMISSIONS_HELP);
    else {
      const view = await authority.read();
      const updated =
        mode.data === view.permissionMode
          ? view
          : await authority.save(view.rev, { permissionMode: mode.data });
      ctx.print(`权限模式：${updated.permissionMode} · 配置版本 ${updated.rev}`);
    }
  } else if (action === 'rules' && value === undefined) {
    const view = await authority.read();
    const key = workspaceKey(ctx.workspaceRoot);
    const rules = readRuleState(file).rules.filter((rule) => rule.workspaceKey === key);
    if (rules.length === 0) ctx.print('当前工作区没有精确规则。');
    for (const rule of rules) {
      const status =
        rule.revokedAt !== undefined
          ? '已撤销'
          : Date.parse(rule.expiresAt) <= Date.now()
            ? '已过期'
            : rule.scopeRev !== view.rev
              ? '配置已变化'
              : view.permissionMode !== 'rules'
                ? '当前模式不使用'
                : '仅匹配原请求者及操作';
      ctx.print(
        displaySafe(
          `${rule.ruleId} · ${status} · 请求者 ${JSON.stringify(rule.principal)} · 到期 ${rule.expiresAt} · 配置 ${rule.scopeRev}`,
        ),
      );
    }
  } else if (action === 'revoke' && value !== undefined) {
    const key = workspaceKey(ctx.workspaceRoot);
    const result = await withDataRootLock(
      ctx.dataRoot,
      async () => {
        const state = readRuleState(file);
        const rule = state.rules.find(
          (candidate) => candidate.ruleId === value && candidate.workspaceKey === key,
        );
        if (rule === undefined) return '当前工作区没有此规则。';
        if (rule.revokedAt === undefined) {
          rule.revokedAt = new Date().toISOString();
          state.revocation += 1;
          await writeFileAtomic(file, `${JSON.stringify(state)}\n`, 0o600);
        }
        return `已撤销精确规则：${rule.ruleId}`;
      },
      RULE_LOCK,
    );
    ctx.print(result);
  } else {
    ctx.print(PERMISSIONS_HELP);
  }
  return true;
}

export type ChatPlanRun = {
  readonly ctx: ChatContext;
  readonly goal: string;
  readonly config: RunConfig;
  readonly authorization: EffectAuthorizationGate;
  readonly planMode: PlanModeController;
  readonly phase: 'investigate' | 'execute';
};

type ChatPlanSessionOptions = Omit<AuthorizationOptions, 'stop'> & {
  readonly clock?: Clock;
  readonly snapshot?: (ctx: ChatContext) => Promise<RunConfig>;
  readonly run: (request: ChatPlanRun) => Promise<{
    readonly ok: boolean;
    readonly answer?: string;
    readonly evidence?: readonly PlanEvidence[];
  }>;
};

type PlanSession = {
  readonly dataRoot: string;
  readonly workspaceKey: string;
  readonly config: RunConfig;
  readonly controller: PlanModeController;
  readonly link: { gate: ChatEffectGate | undefined };
  acceptance?: { readonly id: string; readonly until: number };
};

const PLAN_HELP =
  '用法：/plan [show | start <目标> | revise <版本> <修改意见> | accept <版本> | reject <版本> | execute <版本>]';

const PLAN_INSTRUCTIONS = [
  '仅调查，不修改文件，不运行会产生副作用的工具，不启动子代理或调用插件。',
  '调查完成后，用 done 的 reason 返回一份待用户确认的计划，仅输出 JSON。',
  '格式：{"assumptions":["假设"],"steps":[{"id":"步骤 ID","dependsOn":[],"effects":[{"kind":"工具动作名","resource":"准确对象","sideEffect":"readOnly|reversible|irreversible|dangerous 中的一项"}],"verify":"验证方法","rollback":"回退方法"}]}。',
].join('\n');

function planReview(plan: Plan): string {
  return displaySafe(
    [
      `计划 ${plan.id} · 版本 ${plan.rev} · ${plan.status} · 摘要 ${plan.hash}`,
      `会话 ${JSON.stringify(plan.binding.sessionId)} · 配置版本 ${plan.binding.configRev} · 工作区 ${JSON.stringify(plan.binding.scope.workspaceRoots)}`,
      JSON.stringify(
        {
          goal: plan.goal,
          assumptions: plan.assumptions,
          steps: plan.steps,
          evidence: plan.evidence,
        },
        null,
        2,
      ),
    ].join('\n'),
  );
}

function planContextMatches(ctx: ChatContext, session: PlanSession): boolean {
  if (
    resolve(ctx.dataRoot) !== session.dataRoot ||
    ctx.sessionId !== session.controller.binding.sessionId ||
    !configMatches(settingsFilePath(ctx.dataRoot), session.config)
  )
    return false;
  try {
    return workspaceKey(ctx.workspaceRoot) === session.workspaceKey;
  } catch {
    return false;
  }
}

function planAuthorized(session: PlanSession, plan: Plan | undefined, now: number): boolean {
  const acceptance = session.acceptance;
  return (
    acceptance !== undefined &&
    now < acceptance.until &&
    (plan?.status === 'accepted' || plan?.status === 'executing') &&
    plan.confirmation?.confirmationId === acceptance.id
  );
}

async function cancelPlan(session: PlanSession): Promise<void> {
  delete session.acceptance;
  const plan = session.controller.activePlan;
  if (plan !== undefined && plan.status !== 'cancelled' && plan.status !== 'completed') {
    await session.controller.transition(plan.id, plan.rev, plan.hash, 'cancel');
  }
}

export function createChatPlanSession(options: ChatPlanSessionOptions): {
  command(ctx: ChatContext, line: string): Promise<boolean>;
  reset(): Promise<void>;
} {
  const clock = options.clock ?? { now: Date.now };
  let active: PlanSession | undefined;
  let busy = false;

  async function storedSnapshot(ctx: ChatContext): Promise<RunConfig> {
    const authority = new ConfigAuthority(ctx.dataRoot, { clock });
    return authority.snapshot((await authority.read()).rev);
  }

  async function makeSession(ctx: ChatContext): Promise<PlanSession> {
    const config = await (options.snapshot ?? storedSnapshot)(ctx);
    const scope = defaultScopeForRoots(options.allowedRoots ?? [ctx.workspaceRoot], config.rev);
    const link: PlanSession['link'] = { gate: undefined };
    const controller = makePlanController(
      { sessionId: ctx.sessionId, target: null, scope, configRev: config.rev },
      link,
    );
    return {
      dataRoot: resolve(ctx.dataRoot),
      workspaceKey: workspaceKey(ctx.workspaceRoot),
      config,
      controller,
      link,
    };
  }

  function makePlanController(context: PlanBinding, link: PlanSession['link']): PlanModeController {
    return new PlanModeController({
      clock,
      context,
      authorization: {
        authorize: async (effect, signal) =>
          link.gate === undefined
            ? deniedReceipt(effect)
            : (await link.gate.adjudicate(effect, signal)).receipt,
        consume: (id, effect) => {
          if (link.gate === undefined)
            throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '计划没有正在执行的授权回合。');
          link.gate.consumeEffect(id, effect);
        },
        setPlanMode: (enabled) => link.gate?.service.setPlanMode(enabled),
      },
    });
  }

  async function runPlan(
    ctx: ChatContext,
    session: PlanSession,
    phase: ChatPlanRun['phase'],
    goal: string,
  ) {
    const controller = new AbortController();
    const runCtx = { ...ctx, signal: AbortSignal.any([ctx.signal, controller.signal]) };
    const policy = new ChatEffectPolicy(
      runCtx,
      session.config,
      clock,
      session.controller.binding.scope,
      (effect) =>
        phase === 'investigate'
          ? !isProducingEffect(effect)
          : planAuthorized(session, session.controller.activePlan, clock.now()),
      options.allowShell === true,
    );
    const authorization = new ChatEffectGate(runCtx, policy, clock, {
      ...options,
      stop: () => controller.abort(),
    });
    // The loop closes its active accepted plan on terminal results; a
    // read-only investigation must not mutate the plan it is revising.
    const link = phase === 'investigate' ? { gate: authorization } : session.link;
    link.gate = authorization;
    const planMode =
      phase === 'investigate'
        ? makePlanController(session.controller.binding, link)
        : session.controller;
    try {
      const result = await options.run({
        ctx: runCtx,
        config: session.config,
        goal,
        phase,
        authorization,
        planMode,
      });
      return runCtx.signal.aborted ? { ok: false } : result;
    } finally {
      controller.abort();
      authorization.service.close();
      link.gate = undefined;
    }
  }

  async function investigate(
    ctx: ChatContext,
    session: PlanSession,
    goal: string,
    revision?: { plan: Plan; note: string },
  ): Promise<void> {
    delete session.acceptance;
    let ready = false;
    try {
      const request = `${PLAN_INSTRUCTIONS}\n用户目标：${goal}${revision === undefined ? '' : `\n待修订计划：\n${planReview(revision.plan)}\n用户修改意见：${revision.note}`}`;
      const result = await runPlan(ctx, session, 'investigate', request);
      if (!result.ok || ctx.signal.aborted || !planContextMatches(ctx, session)) {
        ctx.print('调查未完成或计划绑定已变化，不能确认或执行。');
        return;
      }
      let answer: unknown;
      try {
        const text = result.answer?.trim() ?? '';
        answer = JSON.parse(text.replace(/^```(?:json)?\s+([\s\S]+?)\s+```$/u, '$1'));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      const parsed = investigationSchema.safeParse(answer);
      const evidence = evidenceSchema.safeParse(result.evidence ?? []);
      if (!parsed.success || !evidence.success) {
        ctx.print('调查未返回有效的结构化计划，不能确认或执行。');
        return;
      }
      const fields = {
        goal,
        ...parsed.data,
        evidence: evidence.data,
      };
      let draft: Plan;
      try {
        if (revision === undefined) draft = session.controller.createDraft(fields);
        else {
          const edited = await session.controller.revise(
            revision.plan.id,
            revision.plan.rev,
            revision.plan.hash,
            fields,
          );
          if (edited.status !== 'accepted') {
            ctx.print(
              edited.code === ERROR.CONTRACT_PARAM_INVALID
                ? '计划中的步骤或依赖无效，不能确认或执行。'
                : '计划已变化，未保存此修订。',
            );
            return;
          }
          draft = edited.value;
        }
      } catch (error) {
        if (!isContractError(error)) throw error;
        ctx.print('计划中的步骤或依赖无效，不能确认或执行。');
        return;
      }
      const reviewed = await session.controller.transition(
        draft.id,
        draft.rev,
        draft.hash,
        'review',
      );
      if (reviewed.status === 'accepted') {
        ready = true;
        ctx.print(
          `${planReview(reviewed.value)}\n确认：/plan accept ${draft.rev}；修订：/plan revise ${draft.rev} <修改意见>`,
        );
      }
    } finally {
      if (!ready) await cancelPlan(session);
    }
  }

  async function reset(): Promise<void> {
    const session = active;
    active = undefined;
    if (session !== undefined) await cancelPlan(session);
  }

  return {
    reset,
    async command(ctx, line) {
      const match = /^\/plan(?:\s+(\S+)(?:\s+([\s\S]+))?)?$/u.exec(line.trim());
      if (match === null) return false;
      if (busy) {
        ctx.print('计划操作正在进行；可使用 Ctrl+C 停止。');
        return true;
      }
      busy = true;
      try {
        const [, action = 'show', argument] = match;
        if (action === 'start' && argument !== undefined) {
          await reset();
          active = await makeSession(ctx);
          await investigate(ctx, active, argument);
          return true;
        }
        if (!['show', 'revise', 'accept', 'reject', 'execute'].includes(action)) {
          ctx.print(PLAN_HELP);
          return true;
        }
        const session = active;
        const plan = session?.controller.activePlan;
        if (session === undefined || plan === undefined) {
          ctx.print(`没有计划。${PLAN_HELP}`);
          return true;
        }
        if (!planContextMatches(ctx, session)) {
          await cancelPlan(session);
          ctx.print('会话、工作区或配置已变化，旧计划确认已作废；请重新调查。');
          return true;
        }
        if (action === 'show' && argument === undefined) {
          if (plan.status === 'accepted' && !planAuthorized(session, plan, clock.now()))
            await cancelPlan(session);
          ctx.print(planReview(session.controller.activePlan ?? plan));
          return true;
        }
        const revision = /^([1-9]\d*)(?:\s+([\s\S]+))?$/u.exec(argument ?? '');
        if (
          revision === null ||
          (action === 'revise') !== (revision[2] !== undefined) ||
          action === 'show'
        ) {
          ctx.print(PLAN_HELP);
          return true;
        }
        if (Number(revision[1]) !== plan.rev) {
          ctx.print(`计划版本已变化，当前版本 ${plan.rev}。请用 /plan show 查看。`);
          return true;
        }
        if (action === 'revise' && revision[2] !== undefined) {
          if (plan.status === 'cancelled' || plan.status === 'completed')
            ctx.print('已结束的计划不能修订；请重新调查。');
          else await investigate(ctx, session, plan.goal, { plan, note: revision[2] });
          return true;
        }
        if (action === 'reject') {
          const rejected = await session.controller.transition(
            plan.id,
            plan.rev,
            plan.hash,
            'reject',
          );
          delete session.acceptance;
          ctx.print(rejected.status === 'accepted' ? '已拒绝此计划，不会执行。' : '此计划已结束。');
          return true;
        }
        if (!ctx.interactive || ctx.signal.aborted) {
          ctx.print('确认和执行计划需要当前交互终端。');
          return true;
        }
        if (action === 'accept') {
          const receipt = await session.controller.requestConfirmation(
            plan.id,
            plan.rev,
            plan.hash,
            async (request, signal) => {
              if (
                !(await ctx.confirm(
                  `确认计划 ${request.plan.rev}？这不会授权任何操作。\n${planReview(request.plan)}`,
                  signal,
                ))
              )
                return 'reject';
              return !signal.aborted &&
                clock.now() < Date.parse(request.expiresAt) &&
                planContextMatches(ctx, session)
                ? 'accept'
                : 'deny';
            },
            { signal: ctx.signal, timeoutMs: MAX_APPROVAL_TTL_MS },
          );
          if (receipt.status === 'accepted' && receipt.value.confirmation !== undefined) {
            const confirmation = receipt.value.confirmation;
            const until = Date.parse(confirmation.confirmedAt) + MAX_APPROVAL_TTL_MS;
            session.acceptance = { id: confirmation.confirmationId, until };
            ctx.print(
              `计划已确认，不会自动执行。请在 ${new Date(until).toISOString()} 前输入 /plan execute ${plan.rev}；操作仍需逐项授权。`,
            );
          } else ctx.print('计划未确认，不会执行。');
          return true;
        }
        if (plan.status !== 'accepted' || !planAuthorized(session, plan, clock.now())) {
          if (plan.status === 'accepted') await cancelPlan(session);
          ctx.print('没有仍然有效的计划确认，不能执行。');
          return true;
        }
        try {
          const result = await runPlan(
            ctx,
            session,
            'execute',
            `执行已确认的计划。只执行列出的步骤，所有操作仍受权限约束。\n${planReview(plan)}`,
          );
          if (result.ok) {
            const finished = session.controller.activePlan;
            if (finished?.status === 'accepted')
              await session.controller.transition(plan.id, plan.rev, plan.hash, 'start');
            if (session.controller.activePlan?.status === 'executing')
              await session.controller.transition(plan.id, plan.rev, plan.hash, 'complete');
          }
        } finally {
          await cancelPlan(session);
        }
        return true;
      } finally {
        busy = false;
      }
    },
  };
}
