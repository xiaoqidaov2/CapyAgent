import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { WindowSummary } from '../../contracts/device.js';
import type {
  CapabilitySnapshot,
  CredentialStatus,
  RuntimeConfigGetResponse,
} from '../../contracts/ipc.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import {
  buildOnboardingRuntimeConfig,
  ONBOARDING_STEPS,
  onboardingCanFinish,
  onboardingModelFromRuntime,
  onboardingModelReady,
  onboardingTargetFromRuntime,
  onboardingTargetReady,
  onboardingWindowReady,
  type OnboardingModelDraft,
  type OnboardingPath,
  type OnboardingSaveRequest,
  type OnboardingSaveResult,
  type OnboardingStep,
  type OnboardingTargetDraft,
  type OnboardingWorkspaceState,
} from '../state/onboarding.js';
import { isCurrentBinding, type WindowPickerError } from '../state/window-picker.js';
import { WorkspacePicker } from './WorkspacePicker.js';
import { Badge, Button } from './ui.js';

/**
 * 首次使用向导：五步、单主按钮、只收集可运行所需的最小配置。
 *
 * 组件不直接访问 IPC；运行配置读取/保存、窗口绑定/探测、工作区校验都由 App 传入，
 * 因此每一步都能脱离 Electron 单独渲染与测试。已有配置通过 runtime 预填，不修改
 * 高级字段，也不在重新进入时清空配置。
 */
export type OnboardingWizardProps = {
  runtime: RuntimeConfigGetResponse | undefined;
  runtimeLoadError: string | undefined;
  runtimeBusy: boolean;
  runtimeSaveError: string | undefined;
  initialPath?: OnboardingPath | undefined;
  initialStep?: OnboardingStep | undefined;
  windows: readonly WindowSummary[];
  windowsStatus: 'idle' | 'loading' | 'ready' | 'error';
  windowsError: WindowPickerError | undefined;
  capability: CapabilitySnapshot | undefined;
  probing: boolean;
  bound: { readonly pid: number; readonly hwndHex: string } | undefined;
  busyHwnd: string | undefined;
  workspace: OnboardingWorkspaceState;
  onWorkspacePath: (path: string) => void;
  onCheckWorkspace: () => void;
  onChooseWorkspace: () => void;
  onRefreshWindows: () => void;
  onBindWindow: (window: WindowSummary) => void;
  onReprobe: () => void;
  onChoosePath: (kind: 'file' | 'directory', title: string) => Promise<string | undefined>;
  onSave: (request: OnboardingSaveRequest) => Promise<OnboardingSaveResult>;
  onComplete: (path: OnboardingPath) => void;
  onReloadRuntime?: (() => void) | undefined;
};

type ConnectionState = 'idle' | 'checking' | 'ready' | 'error';

function credentialLines(credential: CredentialStatus | undefined): readonly string[] {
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

function windowErrorMessage(error: WindowPickerError | undefined): string | undefined {
  if (error === undefined) return undefined;
  const known = errorText(error.code);
  return known ?? error.code;
}

function windowListTitle(error: WindowPickerError | undefined): string {
  if (error === undefined) return T.windowPicker.listFailed;
  switch (error.kind) {
    case 'list':
      return T.windowPicker.listFailed;
    case 'bind':
      return T.windowPicker.bindFailed;
    case 'reprobe':
      return T.windowPicker.reprobeFailed;
    case 'lost':
      return T.windowPicker.windowLost;
  }
}

export function OnboardingWizard(props: OnboardingWizardProps): ReactNode {
  const initialStepIndex = Math.max(0, ONBOARDING_STEPS.indexOf(props.initialStep ?? 'usage'));
  const [stepIndex, setStepIndex] = useState(initialStepIndex);
  const [path, setPath] = useState<OnboardingPath>(() => props.initialPath ?? 'window');
  const [model, setModel] = useState<OnboardingModelDraft>(() =>
    onboardingModelFromRuntime(props.runtime),
  );
  const [target, setTarget] = useState<OnboardingTargetDraft>(() =>
    onboardingTargetFromRuntime(props.runtime),
  );
  const [connection, setConnection] = useState<ConnectionState>('idle');
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const connectionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const windowList = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setModel(onboardingModelFromRuntime(props.runtime));
    setTarget(onboardingTargetFromRuntime(props.runtime));
    setConnection('idle');
  }, [props.runtime]);

  useEffect(
    () => () => {
      clearTimeout(connectionTimer.current);
    },
    [],
  );

  const step = ONBOARDING_STEPS[stepIndex] ?? 'usage';
  const stepName = T.onboarding.stepNames[step];
  const credential = props.runtime?.credential;
  const modelReady = onboardingModelReady(credential, model);
  const targetReady = onboardingTargetReady(path, target, props.workspace);
  const windowReady = onboardingWindowReady(path, props.capability, props.probing);
  const canFinish = onboardingCanFinish({
    path,
    credential,
    model,
    target,
    workspace: props.workspace,
    capability: props.capability,
    probing: props.probing,
  });
  const canAdvance =
    step === 'usage'
      ? true
      : step === 'model'
        ? modelReady
        : step === 'target'
          ? targetReady
          : step === 'window'
            ? windowReady
            : canFinish;

  const updateModel = (patch: Partial<OnboardingModelDraft>): void => {
    clearTimeout(connectionTimer.current);
    connectionTimer.current = undefined;
    setConnection('idle');
    setModel((previous) => ({ ...previous, ...patch }));
  };

  const checkConnection = (): void => {
    clearTimeout(connectionTimer.current);
    setConnection('checking');
    connectionTimer.current = setTimeout(() => {
      connectionTimer.current = undefined;
      setConnection(onboardingModelReady(credential, model) ? 'ready' : 'error');
    }, 0);
  };

  const goBack = (): void => {
    setSaveError(undefined);
    setStepIndex((index) => Math.max(0, index - 1));
  };

  const goNext = async (): Promise<void> => {
    if (step === 'usage') {
      setStepIndex(1);
      return;
    }
    if (step === 'model') {
      if (!modelReady) return;
      setStepIndex(2);
      return;
    }
    if (step === 'target') {
      if (!targetReady) return;
      if (path === 'window') props.onRefreshWindows();
      setStepIndex(3);
      return;
    }
    if (step === 'window') {
      if (!windowReady) return;
      setStepIndex(4);
      return;
    }
    if (!canFinish || saving || props.runtimeBusy) return;

    setSaving(true);
    setSaveError(undefined);
    const built = buildOnboardingRuntimeConfig(
      props.runtime?.config ?? null,
      path,
      model,
      target,
    );
    const result = await props.onSave({
      path,
      config: built.config,
      errors: built.errors,
      apiKey: model.apiKey.trim().length > 0 ? model.apiKey.trim() : undefined,
      workspacePath: path === 'work' ? props.workspace.path : undefined,
    });
    setSaving(false);
    if (!result.ok) {
      setSaveError(result.message);
      return;
    }
    props.onComplete(path);
  };

  const binding = props.capability?.binding;
  const probe = props.capability?.probe;
  const capabilityError = props.capability?.lastError;
  const windowState =
    props.probing
      ? 'probing'
      : binding === undefined
        ? 'unbound'
        : probe?.status === 'verified'
          ? 'ready'
          : probe === undefined
            ? 'unavailable'
            : 'failed';
  const probeMessage =
    windowState === 'failed'
      ? (capabilityError === undefined
          ? undefined
          : (errorText(capabilityError.code) ?? capabilityError.message)) ??
        (probe === undefined ? T.onboarding.window.probeUnavailable : T.windowPicker.probeStatus[probe.status])
      : windowState === 'unavailable'
        ? T.onboarding.window.probeUnavailable
        : undefined;

  const bindStage =
    props.busyHwnd !== undefined
      ? 'current'
      : binding === undefined
        ? 'future'
        : 'done';
  const probeStage = props.probing
    ? 'current'
    : probe?.status === 'verified'
      ? 'done'
      : binding === undefined
        ? 'future'
        : 'failed';
  const readyStage = windowState === 'ready' ? 'done' : 'future';

  const credentialSummary = credentialLines(credential);
  const modelInput = (
    <div className="onboarding-model">
      <p className="field-hint">{T.onboarding.model.body}</p>
      <fieldset className="provider-cards">
        <legend>{T.runtimeConfig.model.provider}</legend>
        {(['deepseek', 'custom'] as const).map((provider) => (
          <label
            key={provider}
            className={
              model.provider === provider
                ? 'provider-card provider-card-active'
                : 'provider-card'
            }
          >
            <input
              type="radio"
              name="onboarding-model-provider"
              value={provider}
              checked={model.provider === provider}
              onChange={() =>
                updateModel({
                  provider,
                  baseUrl: provider === 'deepseek' ? '' : model.baseUrl,
                })
              }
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

      <div className="field">
        <label htmlFor="onboarding-api-key">{T.runtimeConfig.fields.apiKey}</label>
        <input
          id="onboarding-api-key"
          type="password"
          autoComplete="off"
          value={model.apiKey}
          placeholder={T.onboarding.model.apiKeyPlaceholder}
          onChange={(event) => updateModel({ apiKey: event.currentTarget.value })}
        />
        <p className="field-hint">{T.runtimeConfig.hints.apiKey}</p>
      </div>

      {model.provider === 'custom' ? (
        <div className="onboarding-custom-model">
          <p className="field-hint">{T.onboarding.model.customHint}</p>
          <div className="field">
            <label htmlFor="onboarding-base-url">{T.runtimeConfig.fields.baseUrl}</label>
            <input
              id="onboarding-base-url"
              value={model.baseUrl}
              placeholder={T.runtimeConfig.placeholders.baseUrl}
              onChange={(event) => updateModel({ baseUrl: event.currentTarget.value })}
            />
            {connection === 'error' && !/^https?:\/\/\S+$/i.test(model.baseUrl.trim()) ? (
              <p className="field-error">{T.onboarding.model.baseUrlError}</p>
            ) : null}
          </div>
          <div className="field-grid">
            <div className="field">
              <label htmlFor="onboarding-model-id">{T.runtimeConfig.fields.modelId}</label>
              <input
                id="onboarding-model-id"
                value={model.modelId}
                placeholder={T.runtimeConfig.placeholders.modelId}
                onChange={(event) => updateModel({ modelId: event.currentTarget.value })}
              />
            </div>
            <div className="field">
              <label htmlFor="onboarding-endpoint-id">
                {T.runtimeConfig.fields.endpointId}
              </label>
              <input
                id="onboarding-endpoint-id"
                value={model.endpointId}
                placeholder={T.runtimeConfig.placeholders.endpointId}
                onChange={(event) => updateModel({ endpointId: event.currentTarget.value })}
              />
            </div>
          </div>
        </div>
      ) : null}

      <div className="credential-status" role="status">
        <strong>{T.onboarding.model.credentialTitle}</strong>
        {credentialSummary.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>

      <div className="button-row">
        <Button onClick={checkConnection} disabled={connection === 'checking'}>
          {connection === 'checking'
            ? T.onboarding.model.testingConnection
            : T.onboarding.model.testConnection}
        </Button>
        {connection === 'idle' ? null : (
          <span
            className="onboarding-connection"
            data-state={connection}
            role="status"
          >
            {connection === 'checking'
              ? T.onboarding.model.testingConnection
              : connection === 'ready'
                ? T.onboarding.model.connectionReady
                : T.onboarding.model.connectionError}
          </span>
        )}
      </div>
      {connection === 'error' ? (
        <p className="field-hint">{T.onboarding.model.connectionHint}</p>
      ) : null}
    </div>
  );

  const targetInput =
    path === 'window' ? (
      <div className="onboarding-target">
        <p className="field-hint">{T.onboarding.target.windowBody}</p>
        <div className="field">
          <label htmlFor="onboarding-executable">{T.runtimeConfig.fields.executable}</label>
          <div className="path-field">
            <input
              id="onboarding-executable"
              value={target.executable}
              onChange={(event) =>
                setTarget((previous) => ({
                  ...previous,
                  executable: event.currentTarget.value,
                }))
              }
            />
            <Button
              onClick={() => {
                void props
                  .onChoosePath('file', T.runtimeConfig.fields.executable)
                  .then((chosen) => {
                    if (chosen !== undefined) {
                      setTarget((previous) => ({ ...previous, executable: chosen }));
                    }
                  });
              }}
            >
              {T.runtimeConfig.fields.chooseFile}
            </Button>
          </div>
        </div>
        <div className="field">
          <label htmlFor="onboarding-game-profile">
            {T.runtimeConfig.fields.gameProfilePath}
          </label>
          <div className="path-field">
            <input
              id="onboarding-game-profile"
              value={target.gameProfilePath}
              onChange={(event) =>
                setTarget((previous) => ({
                  ...previous,
                  gameProfilePath: event.currentTarget.value,
                }))
              }
            />
            <Button
              onClick={() => {
                void props
                  .onChoosePath('file', T.runtimeConfig.fields.gameProfilePath)
                  .then((chosen) => {
                    if (chosen !== undefined) {
                      setTarget((previous) => ({ ...previous, gameProfilePath: chosen }));
                    }
                  });
              }}
            >
              {T.runtimeConfig.fields.chooseFile}
            </Button>
          </div>
        </div>
        <p className="field-hint">{T.onboarding.target.advancedLater}</p>
      </div>
    ) : (
      <div className="onboarding-target">
        <p className="field-hint">{T.onboarding.target.workBody}</p>
        <WorkspacePicker
          path={props.workspace.path}
          status={props.workspace.status}
          reason={props.workspace.reason}
          message={props.workspace.message}
          onPath={props.onWorkspacePath}
          onCheck={props.onCheckWorkspace}
          onChoose={props.onChooseWorkspace}
        />
        <p className="field-hint">{T.onboarding.target.workspaceBoundary}</p>
      </div>
    );

  const windowInput =
    path === 'work' ? (
      <div className="onboarding-note">
        <strong>{T.onboarding.window.workTitle}</strong>
        <p>{T.onboarding.window.workBody}</p>
        <p className="onboarding-workspace-path">{props.workspace.path || '—'}</p>
      </div>
    ) : (
      <div className="onboarding-window">
        <p className="field-hint">{T.onboarding.window.body}</p>
        <p className="onboarding-window-status" data-state={windowState} role="status">
          {windowState === 'unbound'
            ? T.onboarding.window.unbound
            : windowState === 'probing'
              ? T.windowPicker.probing
              : windowState === 'ready'
                ? T.onboarding.window.stageReady
                : (probeMessage ?? T.onboarding.window.probeUnavailable)}
        </p>
        <div className="onboarding-window-stages" role="status" data-state={windowState}>
          <span data-state={bindStage}>{T.onboarding.window.stageBind}</span>
          <span data-state={probeStage}>{T.onboarding.window.stageProbe}</span>
          <span data-state={readyStage}>{T.onboarding.window.stageReady}</span>
        </div>
        {windowState === 'failed' || windowState === 'unavailable' ? (
          <div className="banner" data-severity="error" role="alert">
            <span>
              {fill(T.onboarding.window.probeFailed, {
                message: probeMessage ?? T.onboarding.window.probeUnavailable,
              })}
            </span>
          </div>
        ) : null}
        {capabilityError !== undefined && windowState !== 'failed' ? (
          <div className="banner" data-severity="error" role="alert">
            <span>{errorText(capabilityError.code) ?? capabilityError.message}</span>
          </div>
        ) : null}
        <div className="button-row">
          <Button onClick={props.onRefreshWindows} disabled={props.windowsStatus === 'loading'}>
            {T.onboarding.window.refresh}
          </Button>
          {binding === undefined ? null : (
            <>
              <Button onClick={props.onReprobe} disabled={props.probing}>
                {T.onboarding.window.reprobe}
              </Button>
              <Button
                variant="quiet"
                onClick={() => {
                  windowList.current?.focus();
                }}
              >
                {T.onboarding.window.chooseAnother}
              </Button>
            </>
          )}
        </div>
        {props.windowsError === undefined ? null : (
          <div className="picker-error" role="alert">
            <div className="picker-error-head">
              <strong>{windowListTitle(props.windowsError)}</strong>
              <span className="picker-error-code">
                {fill(T.windowPicker.errorCode, { code: props.windowsError.code })}
              </span>
            </div>
            <p>{windowErrorMessage(props.windowsError)}</p>
          </div>
        )}
        <div
          className="window-list onboarding-window-list"
          tabIndex={-1}
          ref={windowList}
          aria-label={T.onboarding.window.listLabel}
        >
          {props.windowsStatus === 'idle' || props.windowsStatus === 'loading' ? (
            <p className="picker-empty">{T.windowPicker.loading}</p>
          ) : props.windows.length === 0 ? (
            <p className="picker-empty">{T.windowPicker.empty}</p>
          ) : (
            props.windows.map((window) => {
              const current = isCurrentBinding(
                window,
                props.capability?.binding,
                props.bound?.hwndHex,
              );
              const title =
                window.title.length === 0 ? T.windowPicker.untitled : window.title;
              return (
                <button
                  key={window.hwndHex}
                  type="button"
                  className="window-row"
                  data-current={current}
                  disabled={props.busyHwnd !== undefined}
                  aria-label={fill(T.windowPicker.bindRowLabel, { title })}
                  onClick={() => props.onBindWindow(window)}
                >
                  <span className="window-row-main">
                    <span className="window-title">{title}</span>
                    <span className="window-meta">{window.processName}</span>
                  </span>
                  <span className="window-badges">
                    {props.busyHwnd === window.hwndHex ? (
                      <Badge>{T.windowPicker.binding}</Badge>
                    ) : null}
                    {window.matchesProfile === true ? (
                      <Badge tone="accent">{T.windowPicker.matchesProfile}</Badge>
                    ) : null}
                    {current ? (
                      <Badge tone="info">{T.windowPicker.currentBinding}</Badge>
                    ) : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    );

  const checks =
    path === 'window'
      ? [
          { label: T.onboarding.complete.model, ready: modelReady },
          { label: T.onboarding.complete.targetWindow, ready: targetReady },
          { label: T.onboarding.complete.window, ready: binding !== undefined },
          { label: T.onboarding.complete.capability, ready: windowReady },
        ]
      : [
          { label: T.onboarding.complete.model, ready: modelReady },
          { label: T.onboarding.complete.targetWork, ready: targetReady },
          { label: T.onboarding.complete.workNoWindow, ready: true },
        ];

  const stepBody =
    step === 'usage' ? (
      <div className="onboarding-usage">
        <p className="field-hint">{T.onboarding.usage.body}</p>
        <div className="onboarding-choice-grid">
          <button
            type="button"
            className="onboarding-choice"
            aria-pressed={path === 'window'}
            data-path="window"
            onClick={() => setPath('window')}
          >
            <strong>{T.onboarding.usage.window}</strong>
            <span>{T.onboarding.usage.windowHint}</span>
          </button>
          <button
            type="button"
            className="onboarding-choice"
            aria-pressed={path === 'work'}
            data-path="work"
            onClick={() => setPath('work')}
          >
            <strong>{T.onboarding.usage.work}</strong>
            <span>{T.onboarding.usage.workHint}</span>
          </button>
        </div>
      </div>
    ) : step === 'model' ? (
      modelInput
    ) : step === 'target' ? (
      targetInput
    ) : step === 'window' ? (
      windowInput
    ) : (
      <div className="onboarding-complete">
        <p className="field-hint">{T.onboarding.complete.body}</p>
        <ul className="onboarding-checklist">
          {checks.map((check) => (
            <li key={check.label} data-ready={check.ready}>
              <span aria-hidden="true">{check.ready ? '✓' : '·'}</span>
              <span>{check.label}</span>
              <span>{check.ready ? T.onboarding.complete.ready : T.onboarding.complete.notReady}</span>
            </li>
          ))}
        </ul>
        <p className="onboarding-first-task">
          {path === 'window'
            ? T.onboarding.complete.firstWindow
            : T.onboarding.complete.firstWork}
        </p>
      </div>
    );

  const displayError = saveError ?? props.runtimeSaveError;

  return (
    <div className="onboarding-backdrop">
      <section
        className="onboarding-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        data-onboarding-step={step}
        data-onboarding-path={path}
      >
        <div className="onboarding-content">
          <header className="onboarding-head">
            <span className="onboarding-step-progress">
              {fill(T.onboarding.stepProgress, {
                n: stepIndex + 1,
                total: ONBOARDING_STEPS.length,
              })}
            </span>
            <span className="onboarding-step-name">{stepName}</span>
            <h2 id="onboarding-title">{T.onboarding.title}</h2>
          </header>

          {props.runtimeLoadError === undefined ? null : (
            <div className="banner" data-severity="warning" role="alert">
              <span>
                {fill(T.onboarding.runtimeLoadError, { message: props.runtimeLoadError })}
              </span>
              {props.onReloadRuntime === undefined ? null : (
                <Button onClick={props.onReloadRuntime}>{T.runtimeConfig.reload}</Button>
              )}
            </div>
          )}

          {props.runtime === undefined && props.runtimeLoadError === undefined ? (
            <p className="sheet-note">{T.runtimeConfig.loading}</p>
          ) : null}

          {props.runtime?.error === null || props.runtime?.error === undefined ? null : (
            <div className="banner" data-severity="warning" role="alert">
              {fill(T.runtimeConfig.parseError, { message: props.runtime.error.message })}
            </div>
          )}

          <h3 className="onboarding-step-title">
            {step === 'usage'
              ? T.onboarding.usage.title
              : step === 'model'
                ? T.onboarding.model.title
                : step === 'target'
                  ? T.onboarding.target.title
                  : step === 'window'
                    ? T.onboarding.window.title
                    : T.onboarding.complete.title}
          </h3>

          {stepBody}

          {displayError === undefined ? null : (
            <div className="banner" data-severity="error" role="alert">
              {displayError}
            </div>
          )}

          <footer className="onboarding-actions">
            <div>
              {stepIndex === 0 ? null : (
                <Button onClick={goBack} disabled={saving}>
                  {T.onboarding.back}
                </Button>
              )}
            </div>
            <Button
              variant="primary"
              onClick={() => {
                void goNext();
              }}
              disabled={!canAdvance || saving || props.runtimeBusy}
            >
              {step === 'complete'
                ? saving || props.runtimeBusy
                  ? T.onboarding.saving
                  : T.onboarding.finish
                : T.onboarding.next}
            </Button>
          </footer>
        </div>
      </section>
    </div>
  );
}
