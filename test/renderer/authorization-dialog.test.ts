import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement, type ReactElement, useState } from 'react';
import type {
  AuthorizationPrompt,
  EffectDecision,
  EffectRule,
  RulePreview,
} from '../../src/contracts/effect.js';
import { ConfirmCard } from '../../src/renderer/components/ConfirmCard.js';
import { AuthorizationDialog } from '../../src/renderer/components/Dialogs.js';
import {
  SettingsPanel,
  type SettingsPanelProps,
} from '../../src/renderer/components/SettingsPanel.js';
import { T } from '../../src/renderer/i18n/zh-CN.js';
import type { AuthorizationCardView } from '../../src/renderer/state/stores.js';
import { clickElement, focusElement, pressKey, renderUi, settle } from './dom.js';

/**
 * T06 Radix authorization modal primitives + rule settings.
 *
 * The modal shows the full concrete effect, defaults Esc/close to deny, restores
 * focus, never offers "allow all", and updates/closes only after the main
 * process accepted the respond receipt. Low-risk effects preview an exact rule
 * before a second confirmation.
 */

const EXPIRES = '2026-01-01T00:01:00.000Z';

const RULE_PREVIEW: RulePreview = {
  principal: { runId: 'run-1', agentId: 'agent-main' },
  workspace: 'C:\\Workspace\\Capy',
  exeRealPath: 'C:\\Program Files\\CapyTool\\tool.exe',
  exeHash: 'a'.repeat(64),
  argv: ['--plan', 'demo'],
  cwdRealPath: 'C:\\Workspace\\Capy\\project',
  envDigest: 'b'.repeat(64),
  toolVersion: '0.2.0',
  scopeRev: 5,
  expiresAt: '2026-01-02T00:00:00.000Z',
  unattended: false,
  kind: 'command',
  resource: 'C:\\Program Files\\CapyTool\\tool.exe',
};

const PROMPT: AuthorizationPrompt = {
  authId: 'auth-modal-1',
  effectId: 'eff-1',
  requester: { runId: 'run-1', agentId: 'agent-main' },
  parent: { runId: 'run-parent', agentId: 'agent-parent', stepId: 'step-0' },
  intent: '运行工具检查项目',
  action: 'command --plan demo',
  resource: 'C:\\Program Files\\CapyTool\\tool.exe',
  target: 'demo',
  argv: ['--plan', 'demo'],
  cwd: 'C:\\Workspace\\Capy\\project',
  diff: '- old line\n+ new line',
  preview: '输入：demo',
  risk: 'reversible',
  expiresAt: EXPIRES,
  reversible: true,
  lowRisk: true,
  sensitive: false,
  rulePreview: RULE_PREVIEW,
};

const DANGEROUS_PROMPT: AuthorizationPrompt = (({ rulePreview: _rulePreview, ...rest }) => ({
  ...rest,
  action: 'shell shutdown /s /t 0',
  risk: 'dangerous',
  reversible: false,
  lowRisk: false,
}))(PROMPT);

type ResponseCall = {
  readonly decision: EffectDecision;
  readonly rulePreview: RulePreview | undefined;
};

function recorder(): {
  readonly calls: ResponseCall[];
  readonly onRespond: (decision: EffectDecision, rulePreview?: RulePreview) => Promise<unknown>;
} {
  const calls: ResponseCall[] = [];
  return {
    calls,
    onRespond: async (decision, rulePreview) => {
      calls.push({ decision, rulePreview });
      return { accepted: true };
    },
  };
}

function AuthHarness(props: {
  readonly onRespond: (decision: EffectDecision, rulePreview?: RulePreview) => Promise<unknown>;
}): ReactElement {
  const [open, setOpen] = useState(false);
  return createElement(
    'div',
    null,
    createElement(
      'button',
      {
        id: 'auth-trigger',
        type: 'button',
        onClick: () => setOpen(true),
      },
      '打开授权',
    ),
    open
      ? createElement(AuthorizationDialog, { prompt: PROMPT, onRespond: props.onRespond })
      : null,
  );
}

function openHarness(
  onRespond: (decision: EffectDecision, rulePreview?: RulePreview) => Promise<unknown>,
): ReactElement {
  return createElement(AuthHarness, { onRespond });
}

function buttonById(id: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`#${id}`);
  if (button === null) throw new Error(`missing button #${id}`);
  return button;
}

test('authorization modal shows requester/parent, intent, action, target/command/cwd, diff, risk, expiry and reversibility', async () => {
  const { calls, onRespond } = recorder();
  const mounted = await renderUi(createElement(AuthorizationDialog, { prompt: PROMPT, onRespond }));
  try {
    const content = document.querySelector<HTMLElement>('[data-dialog="authorization"]');
    assert.ok(content !== null);
    assert.equal(content.getAttribute('role'), 'alertdialog');
    assert.equal(content.getAttribute('aria-modal'), 'true');
    assert.equal(content.getAttribute('data-auth-id'), 'auth-modal-1');
    const labelledBy = content.getAttribute('aria-labelledby');
    assert.ok(labelledBy !== null);
    assert.match(document.getElementById(labelledBy)?.textContent ?? '', /动作授权确认/);

    const text = content.textContent ?? '';
    assert.match(text, /run-1 \/ agent-main/);
    assert.match(text, /run-parent \/ agent-parent · 步骤 step-0/);
    assert.match(text, /运行工具检查项目/);
    assert.match(text, /command --plan demo/);
    assert.match(text, /demo/);
    assert.match(text, /--plan demo/);
    assert.match(text, /C:\\Workspace\\Capy\\project/);
    assert.match(text, /- old line/);
    assert.match(text, /输入：demo/);
    assert.match(text, /可逆/);
    assert.match(text, new RegExp(EXPIRES));
    assert.match(text, /最长 60 秒/);

    assert.ok(buttonById('auth-approve-once'));
    assert.ok(buttonById('auth-deny'));
    assert.ok(buttonById('auth-stop'));
    assert.ok(buttonById('auth-create-rule'));
    assert.match(buttonById('auth-approve-once').textContent ?? '', /仅允许这一次/);
    assert.match(buttonById('auth-deny').textContent ?? '', /拒绝/);
    assert.match(buttonById('auth-stop').textContent ?? '', /停止任务/);
    assert.match(buttonById('auth-create-rule').textContent ?? '', /为此精确操作建规则/);
    assert.doesNotMatch(text, /全部允许|总是允许|始终允许/);
    assert.equal(calls.length, 0);
  } finally {
    await mounted.unmount();
  }
});

test('approval state advances only after the main process accepts the receipt', async () => {
  const receipt = Promise.withResolvers<unknown>();
  const calls: ResponseCall[] = [];
  const mounted = await renderUi(
    createElement(AuthorizationDialog, {
      prompt: PROMPT,
      onRespond: (decision, rulePreview) => {
        calls.push({ decision, rulePreview });
        return receipt.promise;
      },
    }),
  );
  try {
    await clickElement(buttonById('auth-approve-once'));
    assert.deepEqual(calls, [{ decision: 'approve_once', rulePreview: undefined }]);
    const content = document.querySelector<HTMLElement>('[data-dialog="authorization"]');
    assert.ok(content !== null, 'dialog stays open before the receipt');
    assert.equal(content.getAttribute('data-status'), 'pending');
    assert.match(content.textContent ?? '', /正在等待主进程受理授权回执/);
    assert.equal(buttonById('auth-approve-once').disabled, true);
    assert.equal(buttonById('auth-deny').disabled, true);

    await act(async () => {
      receipt.resolve({ accepted: true });
    });
    await settle(20);
    assert.equal(document.querySelector('[data-dialog="authorization"]'), null);
  } finally {
    await mounted.unmount();
  }
});

test('a rejected or failed receipt keeps the dialog open and shows the error', async () => {
  const mounted = await renderUi(
    createElement(AuthorizationDialog, {
      prompt: PROMPT,
      onRespond: async () => {
        throw new Error('主进程拒绝受理');
      },
    }),
  );
  try {
    await clickElement(buttonById('auth-deny'));
    await settle(20);
    const content = document.querySelector<HTMLElement>('[data-dialog="authorization"]');
    assert.ok(content !== null, 'failed receipt must not close the dialog');
    assert.equal(content.getAttribute('data-status'), 'pending');
    assert.match(content.querySelector('[role="alert"]')?.textContent ?? '', /主进程拒绝受理/);
    assert.equal(buttonById('auth-deny').disabled, false);
  } finally {
    await mounted.unmount();
  }
});

test('Esc and close default to deny and restore focus to the trigger', async () => {
  const { calls, onRespond } = recorder();
  const mounted = await renderUi(openHarness(onRespond));
  try {
    const trigger = document.querySelector<HTMLElement>('#auth-trigger');
    assert.ok(trigger !== null);
    await focusElement(trigger);
    await clickElement(trigger);
    assert.ok(document.querySelector('[data-dialog="authorization"]') !== null);

    await pressKey(document, 'Escape');
    await settle(30);
    assert.deepEqual(
      calls.map((call) => call.decision),
      ['deny'],
    );
    assert.equal(document.querySelector('[data-dialog="authorization"]'), null);
    assert.equal(document.activeElement, trigger, 'focus returns to the original control');
  } finally {
    await mounted.unmount();
  }
});

test('low-risk rule creation requires a full preview and second confirmation', async () => {
  const { calls, onRespond } = recorder();
  const mounted = await renderUi(createElement(AuthorizationDialog, { prompt: PROMPT, onRespond }));
  try {
    await clickElement(buttonById('auth-create-rule'));
    assert.equal(calls.length, 0, 'opening the preview never submits');
    const preview = document.querySelector<HTMLElement>('[data-rule-preview="true"]');
    assert.ok(preview !== null);
    const text = preview.textContent ?? '';
    assert.match(text, /精确规则预览/);
    assert.match(text, /C:\\Program Files\\CapyTool\\tool.exe/);
    assert.match(text, /a{64}/);
    assert.match(text, /--plan demo/);
    assert.match(text, /C:\\Workspace\\Capy\\project/);
    assert.match(text, /b{64}/);
    assert.match(text, /0\.2\.0/);
    assert.match(text, /2026-01-02T00:00:00\.000Z/);
    assert.match(text, /允许无人值守/);
    assert.match(text, /command/);
    assert.equal(calls.length, 0);

    await clickElement(buttonById('auth-create-rule-confirm'));
    await settle(10);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.decision, 'create_rule');
    assert.deepEqual(calls[0]?.rulePreview, RULE_PREVIEW);
  } finally {
    await mounted.unmount();
  }
});

test('dangerous prompts expose no rule action and stop sends the stop decision', async () => {
  const { calls, onRespond } = recorder();
  const mounted = await renderUi(
    createElement(AuthorizationDialog, { prompt: DANGEROUS_PROMPT, onRespond }),
  );
  try {
    const content = document.querySelector<HTMLElement>('[data-dialog="authorization"]');
    assert.ok(content !== null);
    assert.equal(document.querySelector('#auth-create-rule'), null);
    assert.doesNotMatch(content.textContent ?? '', /为此精确操作建规则/);
    assert.match(content.textContent ?? '', /不可逆/);
    assert.match(content.textContent ?? '', /危险/);

    await clickElement(buttonById('auth-stop'));
    await settle(10);
    assert.deepEqual(
      calls.map((call) => call.decision),
      ['stop'],
    );
    assert.equal(document.querySelector('[data-dialog="authorization"]'), null);
  } finally {
    await mounted.unmount();
  }
});

test('ConfirmCard renders the modal when an exact effect prompt is attached', async () => {
  const { onRespond } = recorder();
  const card: AuthorizationCardView = {
    authId: 'auth-modal-1',
    runId: 'run-1',
    stepId: 'step-1',
    actionDigest: 'digest',
    sideEffect: 'dangerous',
    workflowVersion: undefined,
    status: 'pending',
    issuedAt: EXPIRES,
    recordedAt: undefined,
    invalidReason: undefined,
  };
  const mounted = await renderUi(
    createElement(ConfirmCard, {
      view: card,
      actionLabel: '运行工具',
      anchorLabel: '锚点',
      riskRule: '真实支付',
      blockingRun: true,
      onApprove: () => undefined,
      onDeny: () => undefined,
      evidence: [],
      evidenceLoading: false,
      evidenceError: undefined,
      evidenceExpanded: false,
      onToggleEvidence: () => undefined,
      prompt: PROMPT,
      onRespond,
    }),
  );
  try {
    assert.ok(document.querySelector('[data-dialog="authorization"]') !== null);
  } finally {
    await mounted.unmount();
  }
});

/* ------------------------------------------------------------ settings */

function settingsProps(overrides: Partial<SettingsPanelProps> = {}): SettingsPanelProps {
  return {
    initialPane: 'general',
    runtime: undefined,
    runtimeLoadError: undefined,
    runtimeBusy: false,
    runtimeSaveError: undefined,
    runtimeSaved: undefined,
    openConfigError: undefined,
    developerMode: false,
    onDeveloperModeChange: () => undefined,
    onReloadRuntime: () => undefined,
    onSaveRuntime: () => undefined,
    onOpenConfigFile: () => undefined,
    onChoosePath: async () => undefined,
    onRerunOnboarding: () => undefined,
    schedules: [],
    scheduleBusy: false,
    scheduleError: undefined,
    onCreateSchedule: () => undefined,
    onCancelSchedule: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

const RULE_ACTIVE: EffectRule = {
  ...RULE_PREVIEW,
  ruleId: 'rule-active',
  createdAt: '2026-01-01T00:00:00.000Z',
  disabled: false,
  schemaVersion: 1,
};

const RULE_DISABLED: EffectRule = {
  ...RULE_ACTIVE,
  ruleId: 'rule-disabled',
  disabled: true,
};

test('settings list, disable, delete and immediately revoke exact rules', async () => {
  const toggled: { ruleId: string; disabled: boolean }[] = [];
  const deleted: string[] = [];
  let revoked = 0;
  const modes: string[] = [];
  const mounted = await renderUi(
    createElement(
      SettingsPanel,
      settingsProps({
        policyMode: 'rules',
        onPolicyModeChange: (mode) => modes.push(mode),
        policyRules: [RULE_ACTIVE, RULE_DISABLED],
        onToggleRule: (ruleId, disabled) => toggled.push({ ruleId, disabled }),
        onDeleteRule: (ruleId) => deleted.push(ruleId),
        onRevokeAllRules: () => {
          revoked += 1;
        },
      }),
    ),
  );
  try {
    const list = document.querySelector<HTMLElement>('[data-section="policy-rules"]');
    assert.ok(list !== null);
    assert.match(list.textContent ?? '', /rule-active/);
    assert.match(list.textContent ?? '', /rule-disabled/);
    assert.match(list.textContent ?? '', /已禁用/);

    const active = document.querySelector<HTMLElement>('[data-rule-id="rule-active"]');
    const disabled = document.querySelector<HTMLElement>('[data-rule-id="rule-disabled"]');
    assert.ok(active !== null);
    assert.ok(disabled !== null);
    assert.equal(active.getAttribute('data-disabled'), 'false');
    assert.equal(disabled.getAttribute('data-disabled'), 'true');

    const toggleActive = active.querySelector<HTMLButtonElement>('[data-action="toggle-rule"]');
    assert.ok(toggleActive !== null);
    assert.match(toggleActive.textContent ?? '', /禁用/);
    await clickElement(toggleActive);
    const toggleDisabled = disabled.querySelector<HTMLButtonElement>('[data-action="toggle-rule"]');
    assert.ok(toggleDisabled !== null);
    assert.match(toggleDisabled.textContent ?? '', /启用/);
    await clickElement(toggleDisabled);
    assert.deepEqual(toggled, [
      { ruleId: 'rule-active', disabled: true },
      { ruleId: 'rule-disabled', disabled: false },
    ]);

    const deleteDisabled = disabled.querySelector<HTMLButtonElement>('[data-action="delete-rule"]');
    assert.ok(deleteDisabled !== null);
    await clickElement(deleteDisabled);
    assert.deepEqual(deleted, ['rule-disabled']);

    const revoke = list.querySelector<HTMLButtonElement>('[data-action="revoke-all-rules"]');
    assert.ok(revoke !== null);
    await clickElement(revoke);
    assert.equal(revoked, 1);

    const choices = [...list.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    assert.deepEqual(
      choices.map((choice) => choice.value),
      ['observe', 'ask', 'rules'],
    );
    const selected = () => choices.filter((choice) => choice.checked).map((choice) => choice.value);
    assert.deepEqual(selected(), ['rules']);
    for (const choice of choices.slice(0, 2)) {
      assert.ok(choice.labels?.[0]);
      await clickElement(choice.labels[0]);
      // An unacknowledged mode change must not be shown as effective.
      assert.deepEqual(selected(), ['rules']);
    }
    assert.deepEqual(modes, ['observe', 'ask']);
  } finally {
    await mounted.unmount();
  }
});

test('policy load failure is not presented as an empty list or an active mode', async () => {
  const mounted = await renderUi(
    createElement(SettingsPanel, settingsProps({ policyRulesError: '权限读取失败' })),
  );
  try {
    const section = document.querySelector('[data-section="policy-rules"]');
    assert.equal(section?.querySelector('[role="alert"]')?.textContent, '权限读取失败');
    assert.equal(section?.querySelector('input,button,[data-empty]'), null);
  } finally {
    await mounted.unmount();
  }
});

test('settings without policy props stay unchanged and show no rule section', async () => {
  const mounted = await renderUi(createElement(SettingsPanel, settingsProps()));
  try {
    assert.equal(document.querySelector('[data-section="policy-rules"]'), null);
    assert.match(document.body.textContent ?? '', new RegExp(T.settingsSheet.general.openConfig));
  } finally {
    await mounted.unmount();
  }
});
