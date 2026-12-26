import type { ReactNode } from 'react';
import type { ModelChoiceView, RuntimeConfigGetResponse } from '../../contracts/ipc.js';
import { fill, T } from '../i18n/zh-CN.js';
import { modelCredentialSource } from '../state/onboarding.js';
import { discoveryReasonLabel } from '../state/runtime-config.js';
import { ModelCapabilities, ProviderCards } from './ProviderCards.js';
import { Badge, Button } from './ui.js';

export type ModelPageProps = {
  readonly runtimeConfig: RuntimeConfigGetResponse | undefined;
  readonly pendingSelection?: boolean;
  readonly loadError: string | undefined;
  readonly modelFacts: readonly ModelChoiceView[] | undefined;
  readonly selectedModelId: string | undefined;
  readonly modelReasons: readonly string[] | undefined;
  readonly onOpenSetup: (address?: string) => void;
  readonly onOpenSettings: () => void;
};

export function ModelPage(props: ModelPageProps): ReactNode {
  const settings = props.runtimeConfig?.modelSettings ?? undefined;
  const source = modelCredentialSource(props.runtimeConfig?.credential);
  const configured =
    settings !== undefined &&
    source !== 'none' &&
    props.selectedModelId !== undefined &&
    !props.pendingSelection;
  const selectedFacts =
    props.selectedModelId === undefined
      ? undefined
      : props.modelFacts?.find((choice) => choice.id === props.selectedModelId);

  return (
    <section className="page model-page" aria-label={T.pages.model} data-page="model">
      <header className="page-head">
        <div>
          <h2>{T.modelPage.title}</h2>
          <p>{T.modelPage.subtitle}</p>
        </div>
        <div className="page-actions">
          <Button variant="quiet" onClick={props.onOpenSettings}>
            {T.modelPage.openSettings}
          </Button>
          <Button variant="primary" onClick={() => props.onOpenSetup()}>
            {T.modelPage.openSetup}
          </Button>
        </div>
      </header>

      {props.loadError === undefined ? null : (
        <div className="banner" data-severity="error" role="alert">
          {fill(T.modelPage.loadFailed, { message: props.loadError })}
        </div>
      )}

      <ProviderCards onSelect={props.onOpenSetup} />
      <div className="card model-current" data-model-page-current="true">
        <header className="card-head">
          <h3>{T.modelPage.currentTitle}</h3>
          <span className="card-head-spacer" />
          {configured ? (
            <Badge tone="accent">{T.modelPage.configured}</Badge>
          ) : (
            <Badge tone="warning">{T.modelPage.unconfigured}</Badge>
          )}
        </header>

        {props.runtimeConfig === undefined && props.loadError === undefined ? (
          <div className="sheet-note brand-loading" role="status">
            {T.modelPage.loading}
          </div>
        ) : settings === undefined ? (
          <div className="model-empty">
            <p>{T.modelPage.noModel}</p>
          </div>
        ) : (
          <>
            <div className="kv">
              <span>{T.modelPage.provider}</span>
              <span>{settings.baseUrl ?? '—'}</span>
            </div>
            <div className="kv">
              <span>{T.modelPage.modelId}</span>
              <span>
                {props.pendingSelection ? T.modelPage.pendingSelection : (
                  <>{settings.modelId} · {settings.selection === 'pinned'
                    ? T.modelPage.selectionPinned
                    : T.modelPage.selectionAuto}</>
                )}
              </span>
            </div>
            <div className="kv">
              <span>{T.modelPage.credential}</span>
              <span>
                {source === 'session-env'
                  ? T.modelPage.credentialEnv
                  : source === 'vault'
                    ? T.modelPage.credentialSaved
                    : T.modelPage.credentialMissing}
              </span>
            </div>
            {selectedFacts && <ModelCapabilities model={selectedFacts} />}
            {props.modelReasons === undefined || props.modelReasons.length === 0 ? null : (
              <p className="field-hint" data-model-reasons="true">
                {fill(T.modelPage.reasonsLine, {
                  reasons: props.modelReasons.map(discoveryReasonLabel).join(' · '),
                })}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
