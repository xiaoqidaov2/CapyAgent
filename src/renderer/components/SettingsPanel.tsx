import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { EffectRule, PolicyMode } from '../../contracts/effect.js';
import type {
  PluginServerListing,
  PluginServerState,
  ServerSpecInput,
} from '../../contracts/plugin.js';
import type {
  ModelChoiceView,
  RuntimeConfigGetResponse,
  RuntimeConfigSaveResponse,
  ScheduleSummary,
} from '../../contracts/ipc.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import {
  assertionKindLabel,
  parseAssertionText,
} from '../state/assertion-editor.js';
import {
  configuredModelFacts,
  factSourceLabel,
  modelContextLabel as modelChoiceContextLabel,
  modelOutputLabel as modelChoiceOutputLabel,
  runtimeConfigDraft,
  validateRuntimeConfigDraft,
  type RuntimeConfigDraft,
  type RuntimeConfigErrors,
} from '../state/runtime-config.js';
import { AssertionEditor } from './AssertionEditor.js';
import { ScheduleSection, type ScheduleDraft } from './ScheduleSection.js';
import { Sheet } from './Sheet.js';
import { Badge, Button } from './ui.js';

/** 设置面板的四个分区；模型与凭据复用首次设置流程。 */
export const SETTINGS_PANES = ['general', 'runtime', 'model', 'schedule', 'plugins', 'about'] as const;
export type SettingsPane = (typeof SETTINGS_PANES)[number];

export type SettingsPanelProps = {
  readonly initialPane: SettingsPane;
  readonly runtime: RuntimeConfigGetResponse | undefined;
  readonly runtimeLoadError: string | undefined;
  readonly runtimeBusy: boolean;
  readonly runtimeSaveError: string | undefined;
  readonly runtimeSaved: RuntimeConfigSaveResponse | undefined;
  readonly openConfigError: string | undefined;
  readonly developerMode: boolean;
  readonly onDeveloperModeChange: (enabled: boolean) => void;
  readonly onReloadRuntime: () => void;
  readonly onSaveRuntime: (config: Record<string, unknown>) => void;
  readonly onOpenConfigFile: () => void;
  /** Kept for host compatibility; ordinary settings no longer asks for paths. */
  readonly onChoosePath: (
    kind: 'file' | 'directory',
    title: string,
  ) => Promise<string | undefined>;
  readonly onRerunOnboarding: () => void;
  /** T05 discovered model facts; optional until discovery UI wiring lands. */
  readonly modelFacts?: readonly ModelChoiceView[] | undefined;
  readonly selectedModelId?: string | undefined;
  readonly modelSelection?: 'auto' | 'pinned' | undefined;
  readonly schedules: readonly ScheduleSummary[];
  readonly scheduleBusy: boolean;
  readonly scheduleError: string | undefined;
  readonly onCreateSchedule: (draft: ScheduleDraft) => void;
  readonly onCancelSchedule: (scheduleId: string) => void;
  readonly plugins?: readonly PluginServerListing[] | undefined;
  readonly pluginsError?: string | undefined;
  readonly pluginsBusy?: boolean | undefined;
  readonly onRefreshPlugins?: (() => void) | undefined;
  readonly onSetPluginEnabled?: ((serverId: string, enabled: boolean) => void) | undefined;
  readonly onRemovePlugin?: ((serverId: string) => void) | undefined;
  readonly onRegisterPlugin?: ((spec: ServerSpecInput) => void) | undefined;
  readonly onClose: () => void;
  readonly policyMode?: PolicyMode | undefined;
  readonly onPolicyModeChange?: ((mode: PolicyMode) => void) | undefined;
  readonly policyRules?: readonly EffectRule[] | undefined;
  readonly policyRulesError?: string | undefined;
  readonly onToggleRule?: ((ruleId: string, disabled: boolean) => void) | undefined;
  readonly onDeleteRule?: ((ruleId: string) => void) | undefined;
  readonly onRevokeAllRules?: (() => void) | undefined;
};

const TITLE_ID = 'settings-panel-title';

function pluginSpecFromDraft(draft: {
  id: string;
  version: string;
  transport: 'stdio' | 'https';
  command: string;
  args: string;
  endpoint: string;
  manifestHash: string;
}): ServerSpecInput {
  return {
    id: draft.id.trim(),
    version: draft.version.trim(),
    transport: draft.transport,
    ...(draft.transport === 'stdio'
      ? { exeAndArgs: [draft.command.trim(), ...draft.args.split(/\r?\n/u).filter(Boolean)] }
      : { endpoint: draft.endpoint.trim() }),
    manifestHash: draft.manifestHash.trim(),
    enabled: false,
  };
}

function pluginStateLabel(state: PluginServerState): string {
  switch (state) {
    case 'disabled':
      return T.settingsSheet.plugins.state.disabled;
    case 'connecting':
      return T.settingsSheet.plugins.state.connecting;
    case 'connected':
      return T.settingsSheet.plugins.state.connected;
    case 'failed':
      return T.settingsSheet.plugins.state.failed;
  }
}

type FieldProps = {
  readonly id: string;
  readonly label: string;
  readonly required?: boolean;
  readonly error: string | undefined;
  readonly hint?: string;
  readonly children: ReactNode;
};

function Field(props: FieldProps): ReactNode {
  return (
    <div className="field">
      <label htmlFor={props.id}>
        {props.label}
        {props.required === true ? (
          <span className="required-mark" title={T.runtimeConfig.hints.required}>
            {' *'}
          </span>
        ) : null}
      </label>
      {props.children}
      {props.hint === undefined ? null : <p className="field-hint">{props.hint}</p>}
      {props.error === undefined ? null : <p className="field-error">{props.error}</p>}
    </div>
  );
}

function fallbackModelFacts(
  id: string,
  modelSettings: RuntimeConfigGetResponse['modelSettings'] | undefined,
): ModelChoiceView {
  return configuredModelFacts({
    id,
    name: id,
    contextWindowTokens: modelSettings?.contextWindowTokens,
    maxOutputTokens: modelSettings?.maxOutputTokens,
  });
}

export function SettingsPanel(props: SettingsPanelProps): ReactNode {
  const [pluginId, setPluginId] = useState('');
  const [pluginVersion, setPluginVersion] = useState('1.0.0');
  const [pluginTransport, setPluginTransport] = useState<'stdio' | 'https'>('stdio');
  const [pluginCommand, setPluginCommand] = useState('');
  const [pluginArgs, setPluginArgs] = useState('');
  const [pluginEndpoint, setPluginEndpoint] = useState('');
  const [pluginManifestHash, setPluginManifestHash] = useState('');

  const [pane, setPane] = useState<SettingsPane>(props.initialPane);
  const [draft, setDraft] = useState<RuntimeConfigDraft>(() =>
    runtimeConfigDraft(props.runtime?.config ?? null),
  );
  const [errors, setErrors] = useState<RuntimeConfigErrors>({});
  const [dirty, setDirty] = useState(false);
  const [runtimeAdvancedOpen, setRuntimeAdvancedOpen] = useState(false);
  const [confirm, setConfirm] = useState<'close' | 'reload' | undefined>(undefined);
  const focusables = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    setDraft(runtimeConfigDraft(props.runtime?.config ?? null));
    setErrors({});
    setDirty(false);
    setRuntimeAdvancedOpen(false);
  }, [props.runtime]);

  useEffect(() => {
    if (props.runtimeSaved === undefined) return;
    setDirty(false);
  }, [props.runtimeSaved]);

  const edit = (patch: Partial<RuntimeConfigDraft>): void => {
    setDraft((previous) => ({ ...previous, ...patch }));
    setDirty(true);
  };
  const fieldRef = (key: string) => (node: HTMLElement | null): void => {
    focusables.current[key] = node;
  };

  const requestClose = (): void => {
    if (dirty) setConfirm('close');
    else props.onClose();
  };
  const requestReload = (): void => {
    if (dirty) setConfirm('reload');
    else props.onReloadRuntime();
  };

  const save = (): void => {
    const result = validateRuntimeConfigDraft(draft);
    setErrors(result.errors);
    const keys = Object.keys(result.errors);
    if (keys.length > 0) {
      const first = keys[0];
      setPane('runtime');
      if (
        first === 'goalAssertions' ||
        first === 'hostIntegrity' ||
        first === 'recognizer'
      ) {
        setRuntimeAdvancedOpen(true);
      }
      setTimeout(() => {
        if (first !== undefined) focusables.current[first]?.focus();
      }, 0);
      return;
    }
    if (result.config === null) return;
    props.onSaveRuntime(result.config);
  };

  const parsedAssertions = parseAssertionText(draft.goalAssertions);
  const assertionSummary = !parsedAssertions.ok
    ? T.runtimeConfig.assertions.summaryInvalid
    : parsedAssertions.rows.length === 0
      ? T.runtimeConfig.assertions.summaryEmpty
      : fill(T.runtimeConfig.assertions.summary, {
          n: parsedAssertions.rows.length,
          kinds: [
            ...new Set(parsedAssertions.rows.map((row) => assertionKindLabel(row.kind))),
          ].join('、'),
        });
  const runtimeAdvancedSummary = [
    ...(props.developerMode
      ? [
          `${T.runtimeConfig.fields.hostIntegrity}：${
            T.runtimeConfig.hostIntegrity[draft.hostIntegrity]
          }`,
        ]
      : []),
    `${T.runtimeConfig.fields.recognizer}：${T.runtimeConfig.recognizerOptions[draft.recognizer]}`,
  ].join(' · ');

  const modelSettings = props.runtime?.modelSettings;
  const modelSelection = props.modelSelection ?? modelSettings?.selection ?? 'auto';
  const configuredId = modelSettings?.modelId ?? draft.modelId.trim();
  const selectedModelId = props.selectedModelId ?? (configuredId === 'auto' ? '' : configuredId);
  const selectedModelFacts =
    props.modelFacts?.find((choice) => choice.id === selectedModelId) ??
    (selectedModelId.length > 0
      ? fallbackModelFacts(selectedModelId, modelSettings)
      : undefined);
  const modelContextSummary =
    selectedModelFacts === undefined
      ? T.runtimeConfig.model.notSelected
      : fill(T.runtimeConfig.model.contextSummary, {
          model: selectedModelId,
          window: selectedModelFacts.contextWindow.value ?? '—',
        });

  const runtimeState = (): ReactNode => {
    if (props.runtimeLoadError !== undefined) {
      return (
        <div className="settings-section">
          <p className="blocker" role="alert">
            {props.runtimeLoadError}
          </p>
          <Button onClick={props.onReloadRuntime}>{T.runtimeConfig.reload}</Button>
        </div>
      );
    }
    if (props.runtime === undefined) {
      return <p className="sheet-note">{T.runtimeConfig.loading}</p>;
    }
    if (props.runtime.error !== null) {
      return (
        <div className="settings-section">
          <p className="blocker" role="alert">
            {fill(T.runtimeConfig.parseError, { message: props.runtime.error.message })}
          </p>
          <Button onClick={props.onReloadRuntime}>{T.runtimeConfig.reload}</Button>
        </div>
      );
    }
    return null;
  };

  const form = runtimeState();
  const modelPane = (
    <div className="settings-section">
      <h3>{T.runtimeConfig.sections.model}</h3>
      {selectedModelFacts === undefined ? (
        <p className="field-hint" data-model-not-selected="true">
          {T.runtimeConfig.model.notSelected}
        </p>
      ) : (
        <div className="card-meta" data-model-context="true">
          <span>{modelContextSummary}</span>
          <span data-model-context-label="true">
            {modelChoiceContextLabel(selectedModelFacts)}
          </span>
          <span data-model-output-label="true">
            {modelChoiceOutputLabel(selectedModelFacts)}
          </span>
          <span data-model-source={selectedModelFacts.contextWindow.source}>
            {fill(T.context.source, {
              source: factSourceLabel(selectedModelFacts.contextWindow.source),
            })}
          </span>
          {selectedModelFacts.contextWindow.source === 'unknown' ? (
            <span data-model-limit-notice="true">{T.context.conservativeNotice}</span>
          ) : null}
          <span data-billing-unknown="true">{T.context.billingUnknown}</span>
        </div>
      )}
      <p className="field-hint">
        {modelSelection === 'pinned'
          ? T.runtimeConfig.model.selectionPinned
          : T.runtimeConfig.model.selectionAuto}
      </p>
      <div className="settings-section">
        <h4>{T.runtimeConfig.model.connectionTitle}</h4>
        <p className="field-hint">{T.runtimeConfig.model.connectionHint}</p>
        <p className="field-hint">{T.runtimeConfig.model.credentialManaged}</p>
        <Button onClick={props.onRerunOnboarding}>{T.onboarding.rerun}</Button>
      </div>
    </div>
  );

  const runtimePane = (
    <div className="settings-section">
      {props.runtime?.exists === false ? (
        <div className="banner" data-severity="warning" role="status">
          <div>
            <strong>{T.runtimeConfig.missingTitle}</strong>
            <p>{T.runtimeConfig.missingBody}</p>
          </div>
        </div>
      ) : null}
      <h3>{T.runtimeConfig.sections.recognition}</h3>
      <div
        className="assertion-summary"
        role="status"
        data-status={parsedAssertions.ok ? 'ready' : 'invalid'}
      >
        {assertionSummary}
      </div>

      <div className="advanced-toggle">
        <Button
          aria-expanded={runtimeAdvancedOpen}
          onClick={() => setRuntimeAdvancedOpen((previous) => !previous)}
        >
          {runtimeAdvancedOpen
            ? T.runtimeConfig.advanced.collapseRuntime
            : T.runtimeConfig.advanced.expandRuntime}
        </Button>
        <span className="field-hint">{runtimeAdvancedSummary}</span>
      </div>
      {runtimeAdvancedOpen ? (
        <div className="advanced-fields">
          <p className="field-hint">{T.runtimeConfig.advanced.hint}</p>
          <div
            ref={fieldRef('goalAssertions')}
            className="assertion-focus"
            tabIndex={-1}
          >
            <AssertionEditor
              value={draft.goalAssertions}
              error={errors.goalAssertions}
              developerMode={props.developerMode}
              onChange={(value) => edit({ goalAssertions: value })}
            />
          </div>
          {props.developerMode ? (
            <Field
              id="runtime-host-integrity"
              label={T.runtimeConfig.fields.hostIntegrity}
              error={errors.hostIntegrity}
            >
              <select
                id="runtime-host-integrity"
                value={draft.hostIntegrity}
                onChange={(event) =>
                  edit({
                    hostIntegrity: event.currentTarget
                      .value as RuntimeConfigDraft['hostIntegrity'],
                  })
                }
              >
                {(['untrusted', 'low', 'medium', 'high', 'system'] as const).map((level) => (
                  <option key={level} value={level}>
                    {T.runtimeConfig.hostIntegrity[level]}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field
            id="runtime-recognizer"
            label={T.runtimeConfig.fields.recognizer}
            error={errors.recognizer}
          >
            <select
              id="runtime-recognizer"
              value={draft.recognizer}
              onChange={(event) =>
                edit({ recognizer: event.currentTarget.value === 'none' ? 'none' : 'maa' })
              }
            >
              <option value="maa">{T.runtimeConfig.recognizerOptions.maa}</option>
              <option value="none">{T.runtimeConfig.recognizerOptions.none}</option>
            </select>
          </Field>
          <Field
            id="runtime-model-timeout"
            label={T.runtimeConfig.fields.modelTimeoutSeconds}
            error={errors.modelTimeoutSeconds}
            hint={T.runtimeConfig.hints.modelTimeoutSeconds}
          >
            <input
              id="runtime-model-timeout"
              ref={fieldRef('modelTimeoutSeconds')}
              type="number"
              min={1}
              step={1}
              value={draft.modelTimeoutSeconds}
              placeholder={T.runtimeConfig.placeholders.modelTimeoutSeconds}
              onChange={(event) => edit({ modelTimeoutSeconds: event.currentTarget.value })}
            />
          </Field>
          <Field
            id="runtime-settle"
            label={T.runtimeConfig.fields.settleSeconds}
            error={errors.settleSeconds}
            hint={T.runtimeConfig.hints.settleSeconds}
          >
            <input
              id="runtime-settle"
              ref={fieldRef('settleSeconds')}
              type="number"
              min={0}
              step={0.1}
              value={draft.settleSeconds}
              placeholder={T.runtimeConfig.placeholders.settleSeconds}
              onChange={(event) => edit({ settleSeconds: event.currentTarget.value })}
            />
          </Field>
          <label className="field-check">
            <input
              type="checkbox"
              checked={draft.foreground}
              onChange={(event) => edit({ foreground: event.currentTarget.checked })}
            />
            <span>
              {T.runtimeConfig.fields.foreground}
              <br />
              <span className="field-hint">{T.runtimeConfig.hints.foreground}</span>
            </span>
          </label>
        </div>
      ) : null}
    </div>
  );

  const ruleControlsAvailable =
    props.policyRulesError !== undefined ||
    props.policyMode !== undefined ||
    props.onPolicyModeChange !== undefined ||
    props.policyRules !== undefined ||
    props.onRevokeAllRules !== undefined;
  const policyRules = props.policyRules ?? [];
  const rulesSection = !ruleControlsAvailable ? null : (
    <div className="settings-section" data-section="policy-rules">
      <h3>{T.settingsSheet.policy.title}</h3>
      <p className="field-hint">{T.settingsSheet.policy.hint}</p>
      {props.policyMode !== undefined && props.onPolicyModeChange !== undefined ? (
        <fieldset className="policy-modes">
          <legend>{T.settingsSheet.policy.mode}</legend>
          {(['observe', 'ask', 'rules'] as const).map((mode) => (
            <label key={mode} className="policy-mode">
              <input
                type="radio"
                name="policy-mode"
                value={mode}
                checked={props.policyMode === mode}
                onChange={() => props.onPolicyModeChange?.(mode)}
              />
              <strong>{T.settingsSheet.policy.modes[mode]}</strong>
              <span>{T.settingsSheet.policy.descriptions[mode]}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {props.policyRulesError === undefined ? null : (
        <p className="field-error" role="alert">
          {props.policyRulesError}
        </p>
      )}
      {props.policyRules === undefined ? null : policyRules.length === 0 ? (
        <p className="field-hint" data-empty="policy-rules">
          {T.settingsSheet.policy.empty}
        </p>
      ) : (
        <ul className="policy-rules">
          {policyRules.map((rule) => {
            const principal =
              typeof rule.principal === 'string'
                ? rule.principal
                : `${rule.principal.runId}/${rule.principal.agentId}`;
            const disabled = rule.disabled === true;
            return (
              <li
                key={rule.ruleId}
                data-rule-id={rule.ruleId}
                data-disabled={disabled ? 'true' : 'false'}
              >
                <div className="card-meta">
                  <code>{rule.ruleId}</code> · {principal} ·{' '}
                  {disabled ? T.settingsSheet.policy.disabled : T.settingsSheet.policy.active}
                </div>
                <div className="risk-line">
                  <code>{rule.exeRealPath}</code>
                </div>
                <div className="risk-line">
                  {T.settingsSheet.policy.argv}：<code>{rule.argv.join(' ')}</code> ·{' '}
                  {T.settingsSheet.policy.cwd}：<code>{rule.cwdRealPath}</code>
                </div>
                <div className="risk-line">
                  {T.settingsSheet.policy.expires} <code>{rule.expiresAt}</code> ·{' '}
                  {rule.unattended
                    ? T.settingsSheet.policy.unattended
                    : T.settingsSheet.policy.attended}
                </div>
                <div className="button-row">
                  <Button
                    data-action="toggle-rule"
                    onClick={() => props.onToggleRule?.(rule.ruleId, !disabled)}
                    disabled={props.onToggleRule === undefined}
                  >
                    {disabled ? T.settingsSheet.policy.enable : T.settingsSheet.policy.disable}
                  </Button>
                  <Button
                    data-action="delete-rule"
                    variant="danger"
                    onClick={() => props.onDeleteRule?.(rule.ruleId)}
                    disabled={props.onDeleteRule === undefined}
                  >
                    {T.settingsSheet.policy.delete}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {policyRules.length === 0 ? null : (
        <div className="button-row">
          <Button
            data-action="revoke-all-rules"
            variant="danger"
            onClick={props.onRevokeAllRules}
            disabled={props.onRevokeAllRules === undefined}
          >
            {T.settingsSheet.policy.revokeAll}
          </Button>
        </div>
      )}
    </div>
  );

  const generalPane = (
    <div className="settings-section">
      <label className="field">
        <span>{T.settingsSheet.general.language}</span>
        <input value={T.settingsSheet.general.languageValue} readOnly />
      </label>
      <p className="field-hint">{T.settingsSheet.general.languageHint}</p>
      <label className="field-check">
        <input
          type="checkbox"
          checked={props.developerMode}
          onChange={(event) => props.onDeveloperModeChange(event.currentTarget.checked)}
        />
        <span>
          {T.settingsSheet.general.developer}
          <br />
          <span className="field-hint">
            {T.settingsSheet.general.developerHint} {T.settingsSheet.general.developerDefault}
          </span>
        </span>
      </label>
      {props.developerMode ? (
        <div className="runtime-config-path">
          <span>{T.settingsSheet.general.configPath}</span>
          <code>{props.runtime?.path ?? '—'}</code>
        </div>
      ) : null}
      <div className="button-row">
        <Button onClick={props.onOpenConfigFile}>{T.settingsSheet.general.openConfig}</Button>
      </div>
      {props.openConfigError === undefined ? null : (
        <p className="field-error">{props.openConfigError}</p>
      )}
      {props.developerMode ? (
        <p className="field-hint">{T.settingsSheet.general.audit}</p>
      ) : null}
      <div className="settings-section">
        <h3>{T.onboarding.title}</h3>
        <p className="field-hint">{T.onboarding.rerunHint}</p>
        <Button onClick={props.onRerunOnboarding}>{T.onboarding.rerun}</Button>
      </div>
      {rulesSection}
    </div>
  );

  const showRuntimeFooter = pane === 'runtime';
  const confirmBanner =
    confirm === undefined ? null : (
      <div className="banner" data-severity="warning" role="alert">
        <div>
          <strong>
            {confirm === 'close'
              ? T.settingsSheet.unsavedTitle
              : T.settingsSheet.reloadTitle}
          </strong>
          <p>
            {confirm === 'close' ? T.settingsSheet.unsavedBody : T.settingsSheet.reloadBody}
          </p>
        </div>
        <div className="button-row">
          <Button onClick={() => setConfirm(undefined)}>
            {T.settingsSheet.unsavedKeep}
          </Button>
          <Button
            variant={confirm === 'close' ? 'danger' : 'default'}
            onClick={() => {
              if (confirm === 'close') props.onClose();
              else props.onReloadRuntime();
              setConfirm(undefined);
            }}
          >
            {confirm === 'close'
              ? T.settingsSheet.unsavedDiscard
              : T.settingsSheet.reloadConfirm}
          </Button>
        </div>
      </div>
    );

  const pluginsPane = (
    <section className="settings-pane" data-pane="plugins">
      <p className="field-hint">{T.settingsSheet.plugins.hint}</p>
      {props.onRegisterPlugin === undefined ? null : (
        <article className="card" data-plugin-register>
          <h3>{T.settingsSheet.plugins.register.title}</h3>
          <label>
            {T.settingsSheet.plugins.register.id}
            <input
              value={pluginId}
              onChange={(event) => setPluginId(event.target.value)}
              disabled={props.pluginsBusy === true}
            />
          </label>
          <label>
            {T.settingsSheet.plugins.register.version}
            <input
              value={pluginVersion}
              onChange={(event) => setPluginVersion(event.target.value)}
              disabled={props.pluginsBusy === true}
            />
          </label>
          <label>
            {T.settingsSheet.plugins.register.transport}
            <select
              value={pluginTransport}
              onChange={(event) => setPluginTransport(event.target.value === 'https' ? 'https' : 'stdio')}
              disabled={props.pluginsBusy === true}
            >
              <option value="stdio">{T.settingsSheet.plugins.register.stdio}</option>
              <option value="https">{T.settingsSheet.plugins.register.https}</option>
            </select>
          </label>
          {pluginTransport === 'stdio' ? (
            <>
              <label className="field">
                {T.settingsSheet.plugins.register.command}
                <input
                  value={pluginCommand}
                  onChange={(event) => setPluginCommand(event.target.value)}
                  disabled={props.pluginsBusy === true}
                />
              </label>
              <label className="field">
                {T.settingsSheet.plugins.register.args}
                <textarea
                  rows={3}
                  value={pluginArgs}
                  onChange={(event) => setPluginArgs(event.target.value)}
                  disabled={props.pluginsBusy === true}
                />
              </label>
            </>
          ) : (
            <label>
              {T.settingsSheet.plugins.register.endpoint}
              <input
                value={pluginEndpoint}
                onChange={(event) => setPluginEndpoint(event.target.value)}
                disabled={props.pluginsBusy === true}
              />
            </label>
          )}
          <label>
            {T.settingsSheet.plugins.register.manifestHash}
            <input
              value={pluginManifestHash}
              onChange={(event) => setPluginManifestHash(event.target.value)}
              disabled={props.pluginsBusy === true}
            />
          </label>
          <Button
            disabled={props.pluginsBusy === true}
            onClick={() =>
              props.onRegisterPlugin?.(
                pluginSpecFromDraft({
                  id: pluginId,
                  version: pluginVersion,
                  transport: pluginTransport,
                  command: pluginCommand,
                  args: pluginArgs,
                  endpoint: pluginEndpoint,
                  manifestHash: pluginManifestHash,
                }),
              )
            }
          >
            {T.settingsSheet.plugins.register.submit}
          </Button>
        </article>
      )}
      {props.pluginsError === undefined ? null : (
        <p className="field-error" role="alert">
          {props.pluginsError}
        </p>
      )}
      <div className="button-row">
        <Button disabled={props.pluginsBusy === true} onClick={props.onRefreshPlugins}>
          {T.settingsSheet.plugins.refresh}
        </Button>
      </div>
      {props.plugins === undefined || props.plugins.length === 0 ? (
        <p className="field-hint">{T.settingsSheet.plugins.empty}</p>
      ) : (
        props.plugins.map((listing) => (
          <article key={listing.view.id} className="card" data-plugin-id={listing.view.id}>
            <header className="card-head">
              <strong>{listing.view.id}</strong>
              <span className="card-meta">v{listing.view.version}</span>
              <Badge tone={listing.view.state === 'connected' ? 'accent' : 'neutral'}>
                {pluginStateLabel(listing.view.state)}
              </Badge>
            </header>
            <div className="card-meta">
              {listing.view.transport} · {T.settingsSheet.plugins.tools} {listing.view.toolCount}
              {' · '}
              {listing.view.transport === 'https'
                ? T.settingsSheet.plugins.remote
                : listing.view.sandbox === 'linux_landlock_seccomp'
                  ? T.settingsSheet.plugins.isolated
                  : T.settingsSheet.plugins.unverified}
            </div>
            {listing.disclosure === undefined ? null : (
              <div className="plan-section">
                <div className="risk-line">
                  {T.settingsSheet.plugins.dataDestinations}：
                  {listing.disclosure.dataDestinations.join('、') || '—'}
                </div>
                <div className="risk-line">
                  {T.settingsSheet.plugins.possiblePowers}：
                  {listing.disclosure.possiblePowers.join('、') || '—'}
                </div>
                <div className="risk-line">
                  {T.settingsSheet.plugins.effects}：
                  {listing.disclosure.serverEffects.join('、') || '—'}
                </div>
              </div>
            )}
            <div className="button-row">
              <Button
                disabled={props.pluginsBusy === true}
                onClick={() =>
                  props.onSetPluginEnabled?.(listing.view.id, !listing.view.enabled)
                }
              >
                {listing.view.enabled
                  ? T.settingsSheet.plugins.disable
                  : T.settingsSheet.plugins.enable}
              </Button>
              <Button
                variant="danger"
                disabled={props.pluginsBusy === true}
                onClick={() => props.onRemovePlugin?.(listing.view.id)}
              >
                {T.settingsSheet.plugins.remove}
              </Button>
            </div>
          </article>
        ))
      )}
    </section>
  );

  return (
    <Sheet
      titleId={TITLE_ID}
      title={T.settingsSheet.title}
      subtitle={T.settingsSheet.nav[pane]}
      closeLabel={T.settingsSheet.close}
      wide
      onClose={requestClose}
    >
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={T.settingsSheet.navLabel}>
          {SETTINGS_PANES.map((entry) => (
            <button
              key={entry}
              type="button"
              className="settings-nav-item"
              aria-current={entry === pane ? 'page' : undefined}
              onClick={() => setPane(entry)}
            >
              {T.settingsSheet.nav[entry]}
            </button>
          ))}
        </nav>
        <div className="settings-content">
          {confirmBanner}
          {pane === 'general' ? generalPane : null}
          {pane === 'runtime' ? (form ?? runtimePane) : null}
          {pane === 'model' ? modelPane : null}
          {pane === 'schedule' ? (
            <ScheduleSection
              schedules={props.schedules}
              busy={props.scheduleBusy}
              error={props.scheduleError}
              onCreate={props.onCreateSchedule}
              onCancel={props.onCancelSchedule}
            />
          ) : null}
          {pane === 'plugins' ? pluginsPane : null}
          {pane === 'about' ? (
            <section className="about-brand" aria-label={T.settingsSheet.nav.about}>
              <div className="about-hero" role="img" aria-label={T.app.name} />
              <p>{T.settingsSheet.about}</p>
            </section>
          ) : null}

          {showRuntimeFooter ? (
            <div className="settings-actions">
              {props.runtimeSaveError === undefined ? null : (
                <p className="field-error" role="alert">
                  {props.runtimeSaveError}
                </p>
              )}
              {props.runtimeSaved === undefined ? null : (
                <p className="field-hint" role="status">
                  {fill(T.runtimeConfig.saved, {
                    path: props.runtimeSaved.path,
                    time: props.runtimeSaved.savedAt,
                  })}
                </p>
              )}
              <div className="button-row">
                <Button onClick={requestClose}>{T.settingsSheet.close}</Button>
                <Button onClick={requestReload}>{T.runtimeConfig.reload}</Button>
                <Button
                  variant="primary"
                  disabled={props.runtimeBusy || form !== null}
                  onClick={save}
                >
                  {props.runtimeBusy ? T.runtimeConfig.saving : T.runtimeConfig.save}
                </Button>
              </div>
            </div>
          ) : null}
          {pane === 'general' || pane === 'model' || pane === 'schedule' || pane === 'about' ? (
            <div className="settings-actions">
              <div className="button-row">
                <Button onClick={requestClose}>{T.settingsSheet.close}</Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}
