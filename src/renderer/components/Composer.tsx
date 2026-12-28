import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import { fill, T } from '../i18n/zh-CN.js';
import { intentForComposerKey } from '../state/keyboard.js';
import { Badge, Button } from './ui.js';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.js';

/**
 * 输入区（设计规范 §3.2）：模式切换固定在输入框上方；运行中整体禁用并显示锁标记，
 * 输入框语义变为「纠正」，发送按钮改为「发送纠正」，右下角常驻「停止运行」。
 *
 * 录制中同样禁用模式与发送：一个目标没停止前不接受第二个目标。复跑要求先选
 * Workflow（选择器由 `picker` 槽位渲染在模式行下方），未选中时禁用提交并给出原因。
 */
export type ComposerProps = {
  mode: RunMode;
  onModeChange: (mode: RunMode) => void;
  locked: boolean;
  sendPending?: boolean;
  running: boolean;
  recording: boolean;
  unbound: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onSubmit: (text: string) => void;
  onStop: () => void;
  rerunSelected: boolean;
  /** work only: the chosen folder passed the main-process fence check. */
  workReady: boolean;
  /** work only: footer summary of the chosen workspace, when available. */
  workspacePath?: string | undefined;
  blockedHint: string | undefined;
  picker: ReactNode;
  /** Optional plan-mode switch (explore/work only); omitted by legacy callers/tests. */
  planMode?: boolean | undefined;
  onPlanModeChange?: ((next: boolean) => void) | undefined;
  /** 输入框旁的模型小下拉：有可选模型时渲染，切换走现有 model:save 通路。 */
  modelOptions?: readonly { readonly id: string; readonly recommended?: boolean }[] | undefined;
  selectedModelId?: string | undefined;
  onModelChange?: ((modelId: string) => void) | undefined;
  modelBusy?: boolean | undefined;
  modelError?: string | undefined;
  onOpenModelPage?: (() => void) | undefined;
};

const WINDOW_MODES: readonly { mode: RunMode; label: string; hint: string }[] = [
  { mode: 'explore', label: T.modes.explore, hint: T.modes.exploreHint },
  { mode: 'record', label: T.modes.record, hint: T.modes.recordHint },
  { mode: 'rerun', label: T.modes.rerun, hint: T.modes.rerunHint },
];

const LOCAL_MODES: readonly { mode: RunMode; label: string; hint: string }[] = [
  { mode: 'work', label: T.modes.work, hint: T.modes.workHint },
];

export function Composer(props: ComposerProps): ReactNode {
  const placeholder = props.running
    ? T.composer.correctionPlaceholder
    : props.recording
      ? T.composer.recordingPlaceholder
      : props.mode === 'explore'
        ? T.composer.goalPlaceholder
        : props.mode === 'record'
          ? T.composer.recordPlaceholder
          : props.mode === 'work'
            ? T.composer.workPlaceholder
            : props.rerunSelected
              ? T.composer.rerunNotePlaceholder
              : T.composer.rerunPlaceholder;

  const sendLabel = props.running
    ? T.composer.sendCorrection
    : props.mode === 'record'
      ? T.composer.recordSend
      : props.mode === 'rerun'
        ? T.composer.rerunSend
        : props.mode === 'work'
          ? T.composer.workSend
          : T.composer.send;

  const missingText = props.mode !== 'rerun' && props.draft.trim().length === 0;
  const missingWorkflow = props.mode === 'rerun' && !props.rerunSelected;
  const missingWorkspace = props.mode === 'work' && !props.workReady;
  const unboundHint = props.mode !== 'work' && props.unbound;
  const disabled =
    props.sendPending === true || props.recording || missingText || missingWorkflow || missingWorkspace;
  const workPath = props.workspacePath?.trim();
  const footerHint =
    props.blockedHint ??
    (props.mode === 'work' && workPath !== undefined && workPath.length > 0
      ? fill(T.composer.workPathHint, { path: workPath })
      : props.mode === 'work'
        ? T.composer.workHint
        : T.composer.hint);

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) props.onSubmit(props.draft);
      }}
    >
      <div className="composer-row">
        <div className="composer-mode-groups">
          <div className="composer-mode-group" data-mode-group="window">
            <span className="composer-mode-label">{T.composer.windowTasks}</span>
            <ToggleGroup
              value={props.mode === 'work' ? '' : props.mode}
              onValueChange={(next) => props.onModeChange(next as RunMode)}
              label={T.composer.windowTasks}
              locked={props.locked || props.recording}
              disabled={props.locked || props.recording}
            >
              {WINDOW_MODES.map((entry) => (
                <ToggleGroupItem key={entry.mode} value={entry.mode} title={entry.hint}>
                  {entry.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
          <span className="composer-mode-divider" aria-hidden="true" />
          <div className="composer-mode-group" data-mode-group="local">
            <span className="composer-mode-label">{T.composer.localTasks}</span>
            <ToggleGroup
              value={props.mode === 'work' ? 'work' : ''}
              onValueChange={(next) => props.onModeChange(next as RunMode)}
              label={T.composer.localTasks}
              locked={props.locked || props.recording}
              disabled={props.locked || props.recording}
            >
              {LOCAL_MODES.map((entry) => (
                <ToggleGroupItem key={entry.mode} value={entry.mode} title={entry.hint}>
                  {entry.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        </div>
        {props.onPlanModeChange === undefined ? null : (
          <label className="composer-plan-toggle">
            <input
              type="checkbox"
              checked={props.planMode === true}
              disabled={props.locked || props.recording || (props.mode !== 'explore' && props.mode !== 'work')}
              onChange={(event) => props.onPlanModeChange?.(event.target.checked)}
            />
            <span>{T.composer.planMode}</span>
          </label>
        )}
        {props.locked ? (
          <Badge tone="warning">
            <span aria-hidden="true">🔒</span> {T.composer.modeLocked}
          </Badge>
        ) : props.recording ? (
          <Badge tone="danger">{T.composer.recordingLocked}</Badge>
        ) : null}
      </div>

      {props.picker}

      {unboundHint ? (
        <div className="banner" data-severity="warning" role="status">
          {T.composer.unboundHint}
        </div>
      ) : null}

      <div className="composer-input">
        <textarea
          value={props.draft}
          placeholder={placeholder}
          aria-label={props.running ? T.composer.inputCorrection : T.composer.send}
          disabled={props.recording}
          onChange={(event) => props.onDraft(event.target.value)}
          onKeyDown={(event) => {
            const intent = intentForComposerKey({
              key: event.key,
              shiftKey: event.shiftKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
            });
            if (intent.kind === 'send') {
              event.preventDefault();
              if (!disabled) props.onSubmit(props.draft);
            }
          }}
        />
        {props.modelOptions !== undefined && props.modelOptions.length > 0 ? (
          <select
            className="composer-model-select"
            aria-label={T.composer.modelLabel}
            title={props.selectedModelId ?? T.composer.modelAuto}
            value={props.selectedModelId ?? ''}
            disabled={props.modelBusy === true}
            onChange={(event) => props.onModelChange?.(event.currentTarget.value)}
          >
            {props.selectedModelId === undefined ? (
              <option value="">{T.composer.modelAuto}</option>
            ) : null}
            {props.modelOptions.map((option) => (
              <option key={option.id} value={option.id}>
                {option.id}
                {option.recommended === true ? T.composer.modelRecommended : ''}
              </option>
            ))}
          </select>
        ) : props.onOpenModelPage === undefined ? null : (
          <Button
            variant="quiet"
            className="composer-model-empty"
            onClick={props.onOpenModelPage}
          >
            {T.composer.configureModel}
          </Button>
        )}
        <Button variant="primary" type="submit" disabled={disabled}>
          {sendLabel}
        </Button>
      </div>

      {props.modelError === undefined ? null : (
        <div className="field-error" role="alert">
          {props.modelError}
        </div>
      )}

      <div className="composer-foot">
        <span>{props.modelBusy === true ? T.composer.modelSwitching : footerHint}</span>
        {props.running ? (
          <button
            type="button"
            className="evidence-toggle"
            onClick={props.onStop}
            title={T.composer.stopHint}
            style={{ color: 'var(--red)' }}
          >
            ◼ {T.composer.stopHint} Ctrl+Shift+S
          </button>
        ) : null}
      </div>
    </form>
  );
}
