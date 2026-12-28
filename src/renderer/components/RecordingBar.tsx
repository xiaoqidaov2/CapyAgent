import type { ReactNode } from 'react';
import { formatClock } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { RecordingState } from '../state/recording.js';
import { Badge, Button } from './ui.js';

/**
 * 录制控制条（设计规范 §6.2 / 状态板 05）：录制中显示目标、recordingId、Trace 路径与
 * 停止按钮；停止后回执步骤数；失败保留重试入口。录制不占运行锁，但会锁住输入区。
 */
export type RecordingBarProps = {
  state: RecordingState;
  onStop: () => void;
  onDismiss: () => void;
};

export function RecordingBar(props: RecordingBarProps): ReactNode {
  const { state } = props;

  if (state.status === 'idle') return null;

  if (state.status === 'stopped') {
    return (
      <div className="recording-bar" data-status="stopped" role="status">
        <Badge tone="accent">{T.recording.stoppedTitle}</Badge>
        <span className="recording-bar-text">
          {fill(T.recording.steps, { steps: state.steps, actions: state.actions })}
        </span>
        <code className="recording-path" title={state.tracePath}>
          {state.tracePath}
        </code>
        <span className="titlebar-spacer" />
        <Button variant="quiet" onClick={props.onDismiss}>
          {T.recording.dismiss}
        </Button>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="recording-bar" data-status="error" role="alert">
        <Badge tone="danger">{T.recording.errorTitle}</Badge>
        <span className="recording-bar-text">
          {state.code === 'RECORD_NOT_ACTIVE'
            ? T.recording.statusLost
            : fill(T.recording.failedWithCode, {
                code: state.code ?? T.recording.noCode,
                message: state.message,
              })}
        </span>
        {state.tracePath === undefined ? null : (
          <code className="recording-path" title={state.tracePath}>
            {state.tracePath}
          </code>
        )}
        <span className="titlebar-spacer" />
        {state.recordingId === undefined ? null : (
          <Button variant="danger" onClick={props.onStop}>
            {T.recording.retryStop}
          </Button>
        )}
        <Button variant="quiet" onClick={props.onDismiss}>
          {T.recording.dismiss}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="recording-bar"
      data-status={state.stopping ? 'stopping' : 'active'}
      role="status"
    >
      <span className="recording-dot" aria-hidden="true" />
      <Badge tone="danger">{T.recording.title}</Badge>
      <span className="recording-consent" data-consent="explicit">
        {T.recording.consent}
      </span>
      {state.goalText === '' ? null : (
        <span className="recording-bar-text">{state.goalText}</span>
      )}
      <code className="recording-id">
        {fill(T.recording.recordingId, { id: state.recordingId })}
      </code>
      {state.tracePath === '' ? null : (
        <code className="recording-path" title={state.tracePath}>
          {state.tracePath}
        </code>
      )}
      <span className="titlebar-spacer" />
      {state.startedAt === '' ? null : (
        <span className="composer-hint">
          {fill(T.recording.startedAt, { time: formatClock(state.startedAt) })}
        </span>
      )}
      <Button variant="danger" disabled={state.stopping} onClick={props.onStop}>
        {state.stopping ? T.recording.stopping : T.recording.stop}
      </Button>
      <span className="recording-hint">{T.recording.startingHint}</span>
    </div>
  );
}
