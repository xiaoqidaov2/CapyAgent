import type { ReactNode } from 'react';
import type { ModelChoiceView } from '../../contracts/ipc.js';
import { T } from '../i18n/zh-CN.js';
import { DEEPSEEK_BASE_URL, modelContextLabel, modelOutputLabel } from '../state/runtime-config.js';

const providers = [
  { id: 'deepseek', name: T.modelPage.deepseek, url: DEEPSEEK_BASE_URL },
  { id: 'local', name: T.modelPage.local, url: 'http://127.0.0.1:3425/v1' },
  { id: 'custom', name: T.modelPage.custom, url: '' },
];

export function ProviderCards(props: {
  selected?: string;
  disabled?: boolean;
  onSelect: (address: string) => void;
}): ReactNode {
  return (
    <div className="provider-cards" role="group" aria-label={T.modelPage.providers}>
      {providers.map(({ id, name, url }) => (
        <button key={id} type="button" data-provider-id={id} disabled={props.disabled}
          aria-pressed={props.selected === undefined ? undefined : props.selected === url}
          onClick={() => props.onSelect(url)}>
          <strong>{name}</strong>
          <span>{url || T.modelPage.customHint}</span>
        </button>
      ))}
    </div>
  );
}

export function ModelCapabilities({ model }: { model: ModelChoiceView }): ReactNode {
  const image = model.imageInput.value;
  const tools = model.tools.value;
  const reasoning = model.verification?.ok ? model.verification.reasoning.value : null;
  if (model.contextWindow.value === null && model.maxOutputTokens.value === null &&
      image === null && tools === null && reasoning === null) return null;
  return (
    <div className="model-facts" data-model-facts="true" role="group" aria-label={T.modelPage.facts}>
      {model.contextWindow.value !== null && <span>{modelContextLabel(model)}</span>}
      {model.maxOutputTokens.value !== null && <span>{modelOutputLabel(model)}</span>}
      {image !== null && <span>{image ? T.modelPage.image : T.modelPage.noImage}</span>}
      {tools !== null && <span>{tools ? T.modelPage.tools : T.modelPage.noTools}</span>}
      {reasoning !== null && <span>{reasoning ? T.modelPage.reasoning : T.modelPage.noReasoning}</span>}
    </div>
  );
}
