import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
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
  DEFAULT_RUNTIME_BUDGET,
  validateRuntimeConfigDraft,
  providerForBaseUrl,
  runtimeConfigDraft,
  type RuntimeConfigDraft,
  type RuntimeConfigErrors,
} from '../state/runtime-config.js';
import { AssertionEditor } from './AssertionEditor.js';
import { ScheduleSection, type ScheduleDraft } from './ScheduleSection.js';
import { Sheet } from './Sheet.js';
import { Button } from './ui.js';

/** 设置面板的四个分区；运行配置与模型共用同一份草稿。 */
export const SETTINGS_PANES = ['general', 'runtime', 'model', 'schedule'] as const;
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
  readonly onSaveRuntime: (config: Record<string, unknown>, apiKey?: string) => void;
  readonly onOpenConfigFile: () => void;
  readonly onChoosePath: (
    kind: 'file' | 'directory',
    title: string,
  ) => Promise<string | undefined>;
  readonly onRerunOnboarding: () => void;
  readonly schedules: readonly ScheduleSummary[];
  readonly scheduleBusy: boolean;
  readonly scheduleError: string | undefined;
  readonly onCreateSchedule: (draft: ScheduleDraft) => void;
  readonly onCancelSchedule: (scheduleId: string) => void;
  readonly onClose: () => void;
};

const TITLE_ID = 'settings-panel-title';

const ADVANCED_FIELDS: Readonly<Record<string, true>> = {
  hostIntegrity: true,
  recognizer: true,
  taskGoalType: true,
  goalAssertions: true,
  executableArgs: true,
  allowRoots: true,
  modelBaseUrl: true,
  modelEndpointId: true,
  modelId: true,
  apiKeyFile: true,
  modelTimeoutSeconds: true,
  maxTokens: true,
  maxCostUsd: true,
  settleSeconds: true,
  foreground: true,
};

const MODEL_FIELDS: Readonly<Record<string, true>> = {
  modelBaseUrl: true,
  modelEndpointId: true,
  modelId: true,
};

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

function PathField(props: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly required: boolean;
  readonly error: string | undefined;
  readonly hint: string;
  readonly chooseLabel: string;
  readonly onChange: (value: string) => void;
  readonly onChoose: () => void;
  readonly inputRef?: (node: HTMLInputElement | null) => void;
}): ReactNode {
  return (
    <Field
      id={props.id}
      label={props.label}
      required={props.required}
      error={props.error}
      hint={props.hint}
    >
      <div className="path-field">
        <input
          id={props.id}
          ref={props.inputRef}
          value={props.value}
          onChange={(event) => props.onChange(event.currentTarget.value)}
          aria-required={props.required}
        />
        <Button onClick={props.onChoose}>{props.chooseLabel}</Button>
      </div>
    </Field>
  );
}

function credentialSummary(
  credential: RuntimeConfigGetResponse['credential'] | undefined,
): readonly string[] {
  if (credential === undefined) return [T.runtimeConfig.model.credentialNone];
  const lines: string[] = [];
  if (credential.envDetected) {
    const names = credential.envNames
      .map((name) => {
        const known = T.runtimeConfig.model.envNames as Readonly<Record<string, string>>;
        return known[name] ?? name;
      })
      .join('、');
    lines.push(fill(T.runtimeConfig.model.credentialEnv, { names }));
  }
  if (credential.secretsDetected) {
    lines.push(
      fill(T.runtimeConfig.model.credentialSecrets, {
        path: credential.secretsPath ?? '—',
      }),
    );
  }
  if (lines.length === 0) {
    lines.push(T.runtimeConfig.model.credentialEnvNone, T.runtimeConfig.model.credentialNone);
  }
  if (credential.keyFile !== undefined && credential.keyFile.length > 0) {
    lines.push(fill(T.runtimeConfig.model.credentialLegacy, { path: credential.keyFile }));
  }
  return lines;
}

export function SettingsPanel(props: SettingsPanelProps): ReactNode {
  const [pane, setPane] = useState<SettingsPane>(props.initialPane);
  const [draft, setDraft] = useState<RuntimeConfigDraft>(() =>
    runtimeConfigDraft(props.runtime?.config ?? null),
  );
  const [apiKey, setApiKey] = useState('');
  const [errors, setErrors] = useState<RuntimeConfigErrors>({});
  const [dirty, setDirty] = useState(false);
  const [runtimeAdvancedOpen, setRuntimeAdvancedOpen] = useState(false);
  const [modelAdvancedOpen, setModelAdvancedOpen] = useState(false);
  const [confirm, setConfirm] = useState<'close' | 'reload' | undefined>(undefined);
  const focusables = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    setDraft(runtimeConfigDraft(props.runtime?.config ?? null));
    setErrors({});
    setDirty(false);
    setApiKey('');
    setRuntimeAdvancedOpen(false);
    setModelAdvancedOpen(false);
  }, [props.runtime]);

  useEffect(() => {
    if (props.runtimeSaved === undefined) return;
    setDirty(false);
    setApiKey('');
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
      const targetPane = first !== undefined && MODEL_FIELDS[first] === true ? 'model' : 'runtime';
      if (keys.some((key) => ADVANCED_FIELDS[key] === true)) {
        if (targetPane === 'model') setModelAdvancedOpen(true);
        else setRuntimeAdvancedOpen(true);
      }
      setPane(targetPane);
      setTimeout(() => {
        if (first !== undefined) focusables.current[first]?.focus();
      }, 0);
      return;
    }
    if (result.config === null) return;
    const trimmedKey = apiKey.trim();
    props.onSaveRuntime(result.config, trimmedKey.length > 0 ? trimmedKey : undefined);
  };

  const credential = props.runtimeSaved?.credential ?? props.runtime?.credential;
  const credentialLines = credentialSummary(credential);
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
    `${T.runtimeConfig.fields.maxTokens}：${draft.maxTokens}`,
  ].join(' · ');
  const modelAdvancedSummary = `${T.runtimeConfig.fields.baseUrl}：${
    draft.modelBaseUrl.trim().length === 0 ? '—' : draft.modelBaseUrl
  }`;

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
      <fieldset className="provider-cards">
        <legend>{T.runtimeConfig.model.provider}</legend>
        {(['deepseek', 'custom'] as const).map((provider) => (
          <label
            key={provider}
            className={
              draft.modelProvider === provider
                ? 'provider-card provider-card-active'
                : 'provider-card'
            }
          >
            <input
              type="radio"
              name="runtime-model-provider"
              value={provider}
              checked={draft.modelProvider === provider}
              onChange={() => {
                if (provider === 'custom') setModelAdvancedOpen(true);
                edit({ modelProvider: provider, modelBaseUrl: '' });
              }}
            />
            <span>
              <strong>{T.runtimeConfig.model.providerOptions[provider]}</strong>
              <span className="field-hint">
                {T.runtimeConfig.model.providerHints[provider]}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <Field
        id="runtime-api-key"
        label={T.runtimeConfig.fields.apiKey}
        error={undefined}
        hint={T.runtimeConfig.hints.apiKey}
      >
        <input
          id="runtime-api-key"
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={T.runtimeConfig.placeholders.apiKey}
          onChange={(event) => {
            setApiKey(event.currentTarget.value);
            setDirty(true);
          }}
        />
      </Field>
      <div className="credential-status" role="status">
        <strong>{T.runtimeConfig.model.credentialTitle}</strong>
        {credentialLines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {props.runtimeSaved === undefined ? null : (
          <p>{T.runtimeConfig.model.credentialSaved}</p>
        )}
      </div>
      <div className="advanced-toggle">
        <Button
          aria-expanded={modelAdvancedOpen}
          onClick={() => setModelAdvancedOpen((previous) => !previous)}
        >
          {modelAdvancedOpen
            ? T.runtimeConfig.advanced.collapseModel
            : T.runtimeConfig.advanced.expandModel}
        </Button>
        <span className="field-hint">{modelAdvancedSummary}</span>
      </div>
      {modelAdvancedOpen ? (
        <div className="advanced-fields">
          <p className="field-hint">{T.runtimeConfig.advanced.modelHint}</p>
          {draft.apiKeyFile.length > 0 ? (
            <p className="field-hint">{T.runtimeConfig.hints.oldKeyFile}</p>
          ) : null}
          <Field
            id="runtime-base-url"
            label={T.runtimeConfig.fields.baseUrl}
            required={draft.modelProvider === 'custom'}
            error={errors.modelBaseUrl}
            hint={T.runtimeConfig.hints.developerOnly}
          >
            <input
              id="runtime-base-url"
              ref={fieldRef('modelBaseUrl')}
              value={draft.modelBaseUrl}
              placeholder={T.runtimeConfig.placeholders.baseUrl}
              aria-required={draft.modelProvider === 'custom'}
              onChange={(event) => {
                const value = event.currentTarget.value;
                edit({ modelBaseUrl: value, modelProvider: providerForBaseUrl(value) });
              }}
            />
          </Field>
          <Field
            id="runtime-endpoint-id"
            label={T.runtimeConfig.fields.endpointId}
            error={errors.modelEndpointId}
            hint={T.runtimeConfig.hints.developerOnly}
          >
            <input
              id="runtime-endpoint-id"
              value={draft.modelEndpointId}
              placeholder={T.runtimeConfig.placeholders.endpointId}
              onChange={(event) => edit({ modelEndpointId: event.currentTarget.value })}
            />
          </Field>
          <Field
            id="runtime-model-id"
            label={T.runtimeConfig.fields.modelId}
            error={errors.modelId}
            hint={T.runtimeConfig.hints.developerOnly}
          >
            <input
              id="runtime-model-id"
              value={draft.modelId}
              placeholder={T.runtimeConfig.placeholders.modelId}
              onChange={(event) => edit({ modelId: event.currentTarget.value })}
            />
          </Field>
        </div>
      ) : null}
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
      <h3>{T.runtimeConfig.sections.target}</h3>
      <PathField
        id="runtime-executable"
        label={T.runtimeConfig.fields.executable}
        value={draft.executable}
        required
        error={errors.executable}
        hint={T.runtimeConfig.hints.executable}
        chooseLabel={T.runtimeConfig.fields.chooseFile}
        inputRef={fieldRef('executable')}
        onChange={(value) => edit({ executable: value })}
        onChoose={() => {
          void props
            .onChoosePath('file', T.runtimeConfig.fields.executable)
            .then((path) => {
              if (path !== undefined) edit({ executable: path });
            });
        }}
      />
      <PathField
        id="runtime-game-profile"
        label={T.runtimeConfig.fields.gameProfilePath}
        value={draft.gameProfilePath}
        required
        error={errors.gameProfilePath}
        hint={T.runtimeConfig.hints.gameProfilePath}
        chooseLabel={T.runtimeConfig.fields.chooseFile}
        inputRef={fieldRef('gameProfilePath')}
        onChange={(value) => edit({ gameProfilePath: value })}
        onChoose={() => {
          void props
            .onChoosePath('file', T.runtimeConfig.fields.gameProfilePath)
            .then((path) => {
              if (path !== undefined) edit({ gameProfilePath: path });
            });
        }}
      />

      <h3>{T.runtimeConfig.sections.recognition}</h3>
      <div
        className="assertion-summary"
        role="status"
        data-status={parsedAssertions.ok ? 'ready' : 'invalid'}
      >
        {assertionSummary}
      </div>

      <h3>{T.runtimeConfig.sections.budget}</h3>
      <p className="field-hint">{T.runtimeConfig.budget.scope}</p>
      <div className="field-grid">
        <Field
          id="runtime-max-steps"
          label={T.runtimeConfig.fields.maxSteps}
          required
          error={errors.maxSteps}
          hint={T.runtimeConfig.hints.budgetSteps}
        >
          <input
            id="runtime-max-steps"
            ref={fieldRef('maxSteps')}
            type="number"
            min={1}
            step={1}
            value={draft.maxSteps}
            placeholder={`${DEFAULT_RUNTIME_BUDGET.maxSteps}`}
            onChange={(event) => edit({ maxSteps: event.currentTarget.value })}
          />
        </Field>
        <Field
          id="runtime-max-duration"
          label={T.runtimeConfig.fields.maxDurationMinutes}
          required
          error={errors.maxDurationMinutes}
          hint={T.runtimeConfig.hints.budgetDuration}
        >
          <input
            id="runtime-max-duration"
            ref={fieldRef('maxDurationMinutes')}
            type="number"
            min={0.01}
            step={0.5}
            value={draft.maxDurationMinutes}
            placeholder="10"
            onChange={(event) => edit({ maxDurationMinutes: event.currentTarget.value })}
          />
        </Field>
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
          <div className="field-grid">
            <Field
              id="runtime-max-tokens"
              label={T.runtimeConfig.fields.maxTokens}
              required
              error={errors.maxTokens}
              hint={T.runtimeConfig.hints.budgetTokens}
            >
              <input
                id="runtime-max-tokens"
                ref={fieldRef('maxTokens')}
                type="number"
                min={1}
                step={1}
                value={draft.maxTokens}
                placeholder={`${DEFAULT_RUNTIME_BUDGET.maxTokens}`}
                onChange={(event) => edit({ maxTokens: event.currentTarget.value })}
              />
            </Field>
            <Field
              id="runtime-max-cost"
              label={T.runtimeConfig.fields.maxCostUsd}
              error={errors.maxCostUsd}
              hint={T.runtimeConfig.hints.budgetCost}
            >
              <input
                id="runtime-max-cost"
                ref={fieldRef('maxCostUsd')}
                type="number"
                min={0}
                step={0.01}
                value={draft.maxCostUsd}
                placeholder={T.runtimeConfig.placeholders.maxCostUsd}
                onChange={(event) => edit({ maxCostUsd: event.currentTarget.value })}
              />
            </Field>
          </div>
          {draft.maxCostUsd.trim().length === 0 ? (
            <p className="field-hint">{T.runtimeConfig.budget.noCostLimit}</p>
          ) : null}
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
            id="runtime-task-goal-type"
            label={T.runtimeConfig.fields.taskGoalType}
            error={errors.taskGoalType}
          >
            <input
              id="runtime-task-goal-type"
              value={draft.taskGoalType}
              placeholder={T.runtimeConfig.placeholders.taskGoalType}
              onChange={(event) => edit({ taskGoalType: event.currentTarget.value })}
            />
          </Field>
          <Field
            id="runtime-executable-args"
            label={T.runtimeConfig.fields.executableArgs}
            error={errors.executableArgs}
          >
            <textarea
              id="runtime-executable-args"
              rows={3}
              value={draft.executableArgs}
              placeholder={T.runtimeConfig.placeholders.executableArgs}
              onChange={(event) => edit({ executableArgs: event.currentTarget.value })}
            />
          </Field>
          <PathField
            id="runtime-allow-roots"
            label={T.runtimeConfig.fields.allowRoots}
            value={draft.allowRoots}
            required={false}
            error={errors.allowRoots}
            hint={T.runtimeConfig.hints.allowRoots}
            chooseLabel={T.runtimeConfig.fields.chooseDirectory}
            inputRef={fieldRef('allowRoots')}
            onChange={(value) => edit({ allowRoots: value })}
            onChoose={() => {
              void props
                .onChoosePath('directory', T.runtimeConfig.fields.allowRoots)
                .then((path) => {
                  if (path === undefined) return;
                  const existing = draft.allowRoots.trim();
                  edit({
                    allowRoots: existing.length === 0 ? path : `${existing}\n${path}`,
                  });
                });
            }}
          />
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
          {draft.apiKeyFile.length > 0 ? (
            <p className="runtime-config-path">
              <span>{T.runtimeConfig.fields.apiKeyFile}</span>
              <code>{draft.apiKeyFile}</code>
            </p>
          ) : null}
        </div>
      ) : null}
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
      <p className="field-hint">{T.settingsSheet.general.runtimeOwner}</p>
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
    </div>
  );

  const showRuntimeFooter = pane === 'runtime' || pane === 'model';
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
          {pane === 'model' ? (form ?? modelPane) : null}
          {pane === 'schedule' ? (
            <ScheduleSection
              schedules={props.schedules}
              busy={props.scheduleBusy}
              error={props.scheduleError}
              onCreate={props.onCreateSchedule}
              onCancel={props.onCancelSchedule}
            />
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
          {pane === 'general' || pane === 'schedule' ? (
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
