import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { ModelSaveRequest, ModelSettings } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import {
  discoveryErrorLabel,
  sameModelScope,
  type ModelCatalog,
  type ModelProbeCheck,
  type ModelProviderScope,
  type SetupFailure,
  type SetupResult,
} from '../state/onboarding.js';
import {
  checkModelBaseUrl,
  configuredModelFacts,
  DEEPSEEK_BASE_URL,
} from '../state/runtime-config.js';
import { ModelCapabilities, ProviderCards } from './ProviderCards.js';
import { Button } from './ui.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog.js';

type ProviderSetupDialogProps = {
  readonly available: boolean;
  readonly unavailable: boolean;
  readonly loadError: string | undefined;
  readonly providerScope: ModelProviderScope | undefined;
  readonly savedScope: ModelProviderScope | undefined;
  readonly settings: ModelSettings | undefined;
  readonly catalog: ModelCatalog | undefined;
  readonly probe: ModelProbeCheck | undefined;
  readonly initialAddress: string | undefined;
  readonly onReload: () => void;
  readonly onConnect: (baseUrl: string, apiKey: string) => Promise<SetupResult>;
  readonly onVerify: (scope: ModelProviderScope, modelId: string) => void;
  readonly onSave: (request: ModelSaveRequest & ModelProviderScope) => Promise<SetupResult>;
  readonly onComplete: () => void;
  readonly onDismiss: () => void;
};

const steps = [
  ['address', T.onboarding.addressStep],
  ['key', T.onboarding.keyStep],
  ['model', T.onboarding.modelStep],
  ['done', T.onboarding.doneStep],
] as const;

export function ProviderSetupDialog(props: ProviderSetupDialogProps): ReactNode {
  const text = T.onboarding;
  const settings = props.settings;
  const initialId = settings?.modelId === 'auto' ? undefined : settings?.modelId;
  const savedSelection = settings?.selection ?? (initialId === undefined ? 'auto' : 'pinned');
  const [step, setStep] = useState(0);
  const [address, setAddress] = useState(props.initialAddress ?? props.providerScope?.baseUrl ?? settings?.baseUrl ?? DEEPSEEK_BASE_URL);
  const [selection, setSelection] = useState(savedSelection);
  const [pin, setPin] = useState(initialId ?? '');
  const [manualOpen, setManualOpen] = useState<boolean>();
  const [pending, setPending] = useState<'connect' | 'save' | undefined>(undefined);
  const [failure, setFailure] = useState<SetupFailure | undefined>(undefined);
  const keyInput = useRef<HTMLInputElement>(null);
  const base = useMemo(() => checkModelBaseUrl(address), [address]);
  const scope = base.ok && props.providerScope?.baseUrl === base.normalized ? props.providerScope : undefined;
  const catalog = props.catalog !== undefined && sameModelScope(props.catalog.scope, scope) ? props.catalog : undefined;
  const catalogResult = catalog?.result;
  const catalogData = catalogResult?.ok === true ? catalogResult.data : undefined;
  const catalogLoading = catalog !== undefined && catalogResult === undefined;
  const catalogError = catalogResult?.ok === false ? catalogResult.message
    : catalogData !== undefined && catalogData.status !== 'ok'
      ? discoveryErrorLabel(catalogData.errorCode, T.discovery.status[catalogData.status])
      : undefined;
  const sameProvider = sameModelScope(scope, props.savedScope);
  const recommendedId = catalogData?.status === 'ok' ? catalogData.recommendedId : undefined;
  const modelId = selection === 'auto'
    ? (recommendedId ?? (sameProvider && savedSelection === 'auto' ? initialId : undefined))
    : pin.trim();
  const exactId = modelId !== undefined && modelId.length > 0 && modelId !== 'auto' ? modelId : undefined;
  const probe = props.probe !== undefined && exactId === props.probe.modelId && sameModelScope(props.probe.scope, scope)
    ? props.probe : undefined;
  const probeResult = probe?.result;
  const probing = probe !== undefined && probeResult === undefined;
  const busy = pending !== undefined || probing;
  const canEdit = props.available && !busy;
  const unchanged = sameProvider && initialId !== undefined && initialId === exactId && savedSelection === selection;
  const canVerify = canEdit && !catalogLoading && scope !== undefined && exactId !== undefined;
  const canSave = canEdit && scope !== undefined && exactId !== undefined &&
    (unchanged || (!catalogLoading && (selection === 'auto' || probeResult?.ok === true)));
  const found = probeResult?.ok ? probeResult.model : catalogData?.models.find((model) => model.id === exactId);
  const facts = found ?? (exactId === undefined ? undefined : configuredModelFacts({
    id: exactId,
    contextWindowTokens: sameProvider && exactId === initialId ? settings?.contextWindowTokens : undefined,
    maxOutputTokens: sameProvider && exactId === initialId ? settings?.maxOutputTokens : undefined,
  }));
  const needsReload = failure?.stale === true || (catalogResult?.ok === false && catalogResult.stale === true)
    || (probeResult?.ok === false && probeResult.stale === true) || props.loadError !== undefined;

  const connect = async (): Promise<void> => {
    if (!base.ok) {
      setFailure({ ok: false, message: base.message });
      return;
    }
    const apiKey = keyInput.current?.value.trim() ?? '';
    if (apiKey.length === 0 && scope === undefined) {
      setFailure({ ok: false, message: text.key.keyError });
      return;
    }
    if (keyInput.current !== null) keyInput.current.value = '';
    setAddress(base.normalized);
    setFailure(undefined);
    setPending('connect');
    const result = await props.onConnect(base.normalized, apiKey);
    setPending(undefined);
    if (!result.ok) {
      setFailure(result);
      return;
    }
    if (apiKey.length > 0) {
      setSelection('auto');
      setPin('');
      setManualOpen(false);
    }
    setStep(2);
  };

  const save = async (): Promise<void> => {
    if (!canSave || scope === undefined || exactId === undefined) return;
    if (unchanged) {
      props.onComplete();
      return;
    }
    setFailure(undefined);
    setPending('save');
    // Clear stale model facts rather than carrying a measured limit onto another model.
    const modelChanged = !sameProvider || exactId !== initialId;
    const contextWindowTokens = found?.contextWindow.value ?? (modelChanged && (!sameProvider || settings?.contextWindowTokens !== undefined) ? null : undefined);
    const maxOutputTokens = found?.maxOutputTokens.value ?? (modelChanged && (!sameProvider || settings?.maxOutputTokens !== undefined) ? null : undefined);
    const result = await props.onSave({
      ...scope,
      modelId: exactId,
      selection,
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
    if (result.ok) props.onComplete();
    else {
      setPending(undefined);
      setFailure(result);
    }
  };

  const editAddress = (value: string): void => {
    setAddress(value);
    setFailure(undefined);
  };
  const advance = (): void => {
    if (!canEdit) return;
    if (step === 0) {
      if (!base.ok) return setFailure({ ok: false, message: base.message });
      editAddress(base.normalized);
      setStep(1);
    } else if (step === 1) void connect();
    else if (step === 2 && canSave) setStep(3);
    else if (step === 3) void save();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) props.onDismiss(); }}>
      <DialogContent className="modal-wide provider-setup" data-dialog="provider-setup">
        <DialogTitle>{text.title}</DialogTitle>
        <DialogDescription>{text.body}</DialogDescription>
        <ol className="provider-steps">
          {steps.map(([id, label], index) => (
            <li key={id} data-wizard-step={id} aria-current={step === index ? 'step' : undefined}>
              <span>{index + 1}</span>{label}
            </li>
          ))}
        </ol>
        <form className="field-list" onSubmit={(event) => { event.preventDefault(); advance(); }}>
          {props.loadError !== undefined ? <p className="field-error" role="alert">{props.loadError}</p> : props.unavailable
            ? <p className="field-hint">{T.runtimeConfig.model.discoverUnavailable}</p>
            : !props.available ? <p role="status">{T.runtimeConfig.loading}</p> : null}
          {step === 0 && (
            <>
              <ProviderCards selected={address} disabled={!canEdit} onSelect={editAddress} />
              <div className="field">
                <label htmlFor="provider-base-url">{text.key.baseUrlLabel}</label>
                <input id="provider-base-url" inputMode="url" spellCheck={false} autoCapitalize="none" value={address} disabled={!canEdit}
                  onChange={(event) => editAddress(event.currentTarget.value)} />
                <small className="field-hint">{text.key.baseUrlHint}</small>
              </div>
            </>
          )}
          {step > 0 && <div className="kv"><span>{text.key.baseUrlLabel}</span><strong>{address}</strong></div>}
          {step === 1 && (
            <div className="field">
              <label htmlFor="provider-api-key">{text.key.keyLabel}</label>
              <input id="provider-api-key" ref={keyInput} type="password" autoComplete="new-password" disabled={!canEdit}
                placeholder={scope === undefined ? text.key.keyPlaceholder : text.key.savedKeyPlaceholder}
                onChange={() => setFailure(undefined)} />
              <small className="field-hint">{text.key.keyHint}</small>
            </div>
          )}
          {step === 2 && (
            <>
              {catalogLoading && <p className="field-hint brand-loading" role="status">{text.discover.loading}</p>}
              {catalogError && <p className="field-error" role="status">{catalogError}</p>}
              <div className="field">
                <label htmlFor="provider-selection">{text.discover.modelSelect}</label>
                <select id="provider-selection" disabled={!canEdit || catalogLoading}
                  value={selection === 'auto' ? '' : found ? `id:${found.id}` : 'manual'}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setSelection(value === '' ? 'auto' : 'pinned');
                    setPin(value.startsWith('id:') ? value.slice(3) : '');
                    setManualOpen(value === 'manual');
                    setFailure(undefined);
                  }}>
                  <option value="">{text.discover.selectionAuto}</option>
                  {catalogData?.models.map((model) => <option key={model.id} value={`id:${model.id}`}>{model.id}</option>)}
                  <option value="manual">{text.discover.selectionPinned}</option>
                </select>
              </div>
              {selection === 'auto' && !catalogLoading && !exactId && <p className="field-hint">{text.discover.autoMissing}</p>}
              <details data-manual-params="true" open={manualOpen ?? (selection === 'pinned' && !found)}
                onToggle={(event) => setManualOpen(event.currentTarget.open)}>
                <summary>{text.manual}</summary>
                <div className="field">
                  <label htmlFor="provider-model-id">{text.discover.manualModelLabel}</label>
                  <input id="provider-model-id" value={pin} disabled={!canEdit} spellCheck={false}
                    onChange={(event) => { setSelection('pinned'); setManualOpen(true); setPin(event.currentTarget.value); setFailure(undefined); }} />
                </div>
              </details>
            </>
          )}
          {step === 3 && <p>{text.review}</p>}
          {step >= 2 && facts && (
            <div className="card-meta" data-model-id={facts.id}>
              <strong>{facts.id}</strong>
              {recommendedId === facts.id && <span>{text.discover.recommended}</span>}
              <ModelCapabilities model={facts} />
            </div>
          )}
          {step === 2 && selection === 'pinned' && !unchanged && (
            <div className="field">
              <div className="button-row">
                <Button disabled={!canVerify} onClick={() => {
                  if (scope !== undefined && exactId !== undefined) props.onVerify(scope, exactId);
                }}>
                  {probing ? text.discover.verifying : text.discover.verifyModel}
                </Button>
              </div>
              <small className="field-hint">{text.discover.verifyHint}</small>
              {probeResult === undefined ? null : probeResult.ok ? (
                <p role="status" data-probe-status="verified">
                  {fill(text.discover.probeVerified, { model: exactId ?? '', cost: probeResult.costUsd === null
                    ? text.discover.costUnknown : `${probeResult.costUsd} USD` })}
                </p>
              ) : (
                <p className="field-error" role="alert" data-probe-status="failed">
                  {fill(text.discover.probeFailed, { reason: probeResult.message })}
                </p>
              )}
            </div>
          )}
          {failure && <p className="field-error" role="alert">{failure.message}</p>}
          <div className="button-row">
            <Button variant="quiet" disabled={busy} onClick={props.onDismiss}>{text.dismiss}</Button>
            {needsReload && <Button disabled={busy} onClick={() => { setFailure(undefined); props.onReload(); }}>{T.runtimeConfig.reload}</Button>}
            {step > 0 && <Button disabled={busy} onClick={() => { setFailure(undefined); setStep(step - 1); }}>{text.back}</Button>}
            <Button type="submit" variant="primary" disabled={!canEdit || (step >= 2 && !canSave)}>
              {step === 3 ? pending === 'save' ? text.saving : text.finish
                : step === 1 ? pending === 'connect' ? text.key.connecting : text.key.connect : text.next}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
