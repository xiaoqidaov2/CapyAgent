import type { ReactNode } from 'react';
import { shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { WorkflowChoice } from '../state/rerun-workflows.js';
import { Badge, BrandMark } from './ui.js';

/**
 * 复跑 Workflow 选择器（设计规范 §6.3）：只显示已发布且为当前版本的 Workflow。
 * 每行给出稳定的 id、版本与内容哈希前缀；哈希用完整值做 title，便于核对。
 */
export type WorkflowPickerProps = {
  status: 'loading' | 'ready' | 'error';
  choices: readonly WorkflowChoice[];
  /** 状态未验证的条目数；只提示去左栏重试，不把它们当成已发布候选。 */
  unknownCount: number;
  selected: WorkflowChoice | undefined;
  error: { readonly code: string; readonly message: string } | undefined;
  onSelect: (choice: WorkflowChoice) => void;
  onRefresh: () => void;
};

function isSelected(selected: WorkflowChoice | undefined, choice: WorkflowChoice): boolean {
  return (
    selected !== undefined &&
    selected.assetId === choice.assetId &&
    selected.version === choice.version &&
    selected.contentHash === choice.contentHash
  );
}

export function WorkflowPicker(props: WorkflowPickerProps): ReactNode {
  return (
    <section className="workflow-picker" data-status={props.status} aria-label={T.workflowPicker.label}>
      <div className="workflow-picker-head">
        <span className="workflow-picker-title">{T.workflowPicker.label}</span>
        <span className="workflow-picker-hint">{T.workflowPicker.hint}</span>
        <span className="titlebar-spacer" />
        <button type="button" className="evidence-toggle" onClick={props.onRefresh}>
          {T.workflowPicker.refresh}
        </button>
      </div>

      {props.status === 'loading' ? (
        <div className="workflow-picker-note">{T.workflowPicker.loading}</div>
      ) : null}

      {props.status === 'error' && props.error !== undefined ? (
        <div className="banner" data-severity="error" role="alert">
          {fill(T.workflowPicker.failed, {
            code: props.error.code,
            message: props.error.message,
          })}
        </div>
      ) : null}

      {props.status === 'ready' && props.unknownCount > 0 ? (
        <div className="banner" data-severity="warning" role="status">
          {fill(T.workflowPicker.unknown, { n: props.unknownCount })}
        </div>
      ) : null}

      {props.status === 'ready' && props.choices.length === 0 && props.unknownCount === 0 ? (
        <div className="banner" data-severity="warning" role="status">
          <BrandMark size={28} mascot label={T.workflowPicker.empty} />
        </div>
      ) : null}

      {props.status === 'ready' && props.choices.length > 0 ? (
        <ul className="workflow-choices" role="listbox" aria-label={T.workflowPicker.listLabel}>
          {props.choices.map((choice) => {
            const selected = isSelected(props.selected, choice);
            return (
              <li key={`${choice.assetId}@${choice.version}`} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-active={selected ? 'true' : undefined}
                  className="workflow-choice"
                  onClick={() => props.onSelect(choice)}
                >
                  <span className="workflow-choice-id">{choice.assetId}</span>
                  <Badge tone="accent">v{choice.version}</Badge>
                  <span className="workflow-choice-hash" title={choice.contentHash}>
                    {shortHash(choice.contentHash)}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
