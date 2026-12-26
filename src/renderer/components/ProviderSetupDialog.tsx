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
  modelContextLabel,
  modelOutputLabel,
} from '../state/runtime-config.js';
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
  readonly canDismiss: boolean;
  readonly onReload: () => void;
  readonly onConnect: (baseUrl: string, apiKey: string) => Promise<SetupResult>;
  readonly onVerify: (scope: ModelProviderScope, modelId: string) => void;
  readonly onSave: (request: ModelSaveRequest & ModelProviderScope) => Promise<SetupResult>;
  readonly onComplete: () => void;
  readonly onDismiss: () => void;
};

export function ProviderSetupDialog(props: ProviderSetupDialogProps): ReactNode {
  const text = T.onboarding;
  const settings = props.settings;
  const initialId = settings?.modelId === 'auto' ? undefined : settings?.modelId;
  const savedSelection = settings?.selection ?? (initialId === undefined ? 'auto' : 'pinned');
  const [address, setAddress] = useState(props.providerScope?.baseUrl ?? settings?.baseUrl ?? DEEPSEEK_BASE_URL);
  const [selection, setSelection] = useState(savedSelection);
  const [pin, setPin] = useState(initialId ?? '');
  const [pending, setPending] = useState<'connect' | 'save' | undefined>(undefined);
  const [hasDraftKey, setHasDraftKey] = useState(false);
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
  const canVerify = canEdit && !catalogLoading && !hasDraftKey && scope !== undefined && exactId !== undefined;
  const canSave = canEdit && !hasDraftKey && scope !== undefined && exactId !== undefined &&
    (unchanged || (!catalogLoading && (selection === 'auto' || probeResult?.ok === true)));
  const found = catalogData?.models.find((model) => model.id === exactId);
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
    setHasDraftKey(false);
    setAddress(base.normalized);
    setFailure(undefined);
    setPending('connect');
    const result = await props.onConnect(base.normalized, apiKey);
    setPending(undefined);
    if (!result.ok) setFailure(result);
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
    const contextWindowTokens = found?.contextWindow.value ?? (modelChanged && settings?.contextWindowTokens !== undefined ? null : undefined);
    const maxOutputTokens = found?.maxOutputTokens.value ?? (modelChanged && settings?.maxOutputTokens !== undefined ? null : undefined);
    const result = await props.onSave({
      ...scope,
      modelId: exactId,
      selection,
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
    if (!result.ok) {
      setPending(undefined);
      setFailure(result);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && props.canDismiss && pending === undefined) props.onDismiss(); }}>
      <DialogContent className="modal-wide provider-setup" data-dialog="provider-setup">
        <DialogTitle>{text.title}</DialogTitle>
        <DialogDescription>{text.body}</DialogDescription>
        <form className="field-list" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        {props.loadError !== undefined ? <p className="field-error" role="alert">{props.loadError}</p> : props.unavailable
          ? <p className="field-hint">{T.runtimeConfig.model.discoverUnavailable}</p>
          : !props.available ? <p role="status">{T.runtimeConfig.loading}</p> : null}
        <div className="field">
          <label htmlFor="provider-base-url">{text.key.baseUrlLabel}</label>
          <input id="provider-base-url" inputMode="url" spellCheck={false} autoCapitalize="none" value={address} disabled={!canEdit}
            onChange={(event) => { setAddress(event.currentTarget.value); setFailure(undefined); }} />
          <small className="field-hint">{text.key.baseUrlHint}</small>
        </div>
        <div className="field">
          <label htmlFor="provider-api-key">{text.key.keyLabel}</label>
          <input id="provider-api-key" ref={keyInput} type="password" autoComplete="new-password" disabled={!canEdit}
            placeholder={scope === undefined ? text.key.keyPlaceholder : text.key.savedKeyPlaceholder}
            onChange={(event) => { setHasDraftKey(event.currentTarget.value.trim().length > 0); setFailure(undefined); }} />
          <small className="field-hint">{text.key.keyHint}</small>
        </div>
        <div className="button-row">
          <Button onClick={() => void connect()} disabled={!canEdit || (catalogLoading && !hasDraftKey)}>
            {pending === 'connect' ? text.key.connecting : text.key.connect}
          </Button>
        </div>
        {catalogLoading ? <p className="field-hint" role="status">{text.discover.loading}</p> : null}
        {catalogError === undefined ? null : <p className="field-error" role="status">{catalogError}</p>}
        <div className="field">
          <label htmlFor="provider-selection">{text.discover.modelSelect}</label>
          <select id="provider-selection" value={selection} disabled={!canEdit}
            onChange={(event) => {
              const next = event.currentTarget.value === 'pinned' ? 'pinned' : 'auto';
              if (next === 'pinned' && pin.length === 0) setPin(exactId ?? '');
              setSelection(next);
              setFailure(undefined);
            }}>
            <option value="auto">{text.discover.selectionAuto}</option>
            <option value="pinned">{text.discover.selectionPinned}</option>
          </select>
        </div>
        {selection === 'auto' && scope !== undefined && !catalogLoading && exactId === undefined ? (
          <p className="field-hint">{text.discover.autoMissing}</p>
        ) : null}
        {selection === 'pinned' ? (
          <div className="field">
            <label htmlFor="provider-model-id">{text.discover.manualModelLabel}</label>
            <input id="provider-model-id" list="provider-model-ids" value={pin} disabled={!canEdit} spellCheck={false}
              onChange={(event) => { setPin(event.currentTarget.value); setFailure(undefined); }} />
            <datalist id="provider-model-ids">
              {catalogData?.models.map((model) => <option key={model.id} value={model.id} />)}
            </datalist>
          </div>
        ) : null}
        {facts === undefined ? null : (
          <div className="card-meta" data-model-id={facts.id}>
            <strong>{facts.id}</strong>
            {recommendedId === facts.id ? <span>{text.discover.recommended}</span> : null}
            <span>{modelContextLabel(facts)}</span>
            <span>{modelOutputLabel(facts)}</span>
          </div>
        )}
        {selection === 'pinned' ? (
          <div className="field">
            <div className="button-row">
              <Button disabled={!canVerify} onClick={() => {
                if (scope !== undefined && exactId !== undefined) props.onVerify(scope, exactId);
              }}>
                {probing ? text.discover.verifying : text.discover.verifyModel}
              </Button>
            </div>
            <small className="field-hint">{text.discover.verifyHint}</small>
          </div>
        ) : null}
        {probeResult === undefined || selection !== 'pinned' ? null : probeResult.ok ? (
          <p role="status" data-probe-status="verified">
            {fill(text.discover.probeVerified, { model: exactId ?? '', cost: probeResult.costUsd === null
              ? text.discover.costUnknown : `${probeResult.costUsd} USD` })}
          </p>
        ) : (
          <p className="field-error" role="alert" data-probe-status="failed">
            {fill(text.discover.probeFailed, { reason: probeResult.message })}
          </p>
        )}
        {failure === undefined ? null : <p className="field-error" role="alert">{failure.message}</p>}
        <div className="button-row">
          <Button type="submit" variant="primary" disabled={!canSave}>
            {pending === 'save' ? text.saving : text.finish}
          </Button>
          {needsReload ? <Button disabled={busy} onClick={() => { setFailure(undefined); props.onReload(); }}>{T.runtimeConfig.reload}</Button> : null}
          {props.canDismiss ? <Button disabled={pending !== undefined} onClick={props.onDismiss}>{text.dismiss}</Button> : null}
        </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
