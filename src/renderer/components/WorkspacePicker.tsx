import type { ReactNode } from 'react';
import type { WorkspaceCheckReason } from '../../contracts/ipc.js';
import { T } from '../i18n/zh-CN.js';
import { Button } from './ui.js';

/**
 * 工作区选择（设计规范 §3.2、PRD §11.1）：工作模式没有窗口绑定，输入框上方改为
 * 选择或输入目录。目录是否可用由主进程按运行期同一套围栏回答；未通过时提交按钮
 * 禁用并给出具体原因，不用一次失败提交来试探。
 */
export type WorkspacePickerProps = {
  path: string;
  status: 'idle' | 'checking' | 'ready' | 'error';
  reason: WorkspaceCheckReason | undefined;
  /** 通道本身失败（不是路径不可用）时的说明。 */
  message: string | undefined;
  onPath: (path: string) => void;
  onCheck: () => void;
  onChoose: () => void;
};

function statusText(props: WorkspacePickerProps): string {
  switch (props.status) {
    case 'checking':
      return T.workspace.checking;
    case 'ready':
      return T.workspace.ready;
    case 'error':
      return props.reason === undefined
        ? (props.message ?? T.workspace.checkFailed)
        : T.workspace.reasons[props.reason];
    case 'idle':
      return props.path.trim().length === 0 ? T.workspace.optional : T.workspace.notChecked;
  }
}

export function WorkspacePicker(props: WorkspacePickerProps): ReactNode {
  return (
    <div className="workspace-picker" data-state={props.status}>
      <div className="workspace-row">
        <label className="workspace-field">
          <span>{T.workspace.label}</span>
          <input
            type="text"
            value={props.path}
            placeholder={T.workspace.placeholder}
            aria-label={T.workspace.label}
            spellCheck={false}
            onChange={(event) => props.onPath(event.target.value)}
            onBlur={props.onCheck}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return;
              event.preventDefault();
              event.stopPropagation();
              props.onCheck();
            }}
          />
        </label>
        <Button type="button" onClick={props.onChoose} disabled={props.status === 'checking'}>
          {T.workspace.choose}
        </Button>
        <Button
          type="button"
          variant="quiet"
          onClick={props.onCheck}
          disabled={props.status === 'checking' || props.path.trim().length === 0}
        >
          {T.workspace.check}
        </Button>
      </div>
      <div className="workspace-status" role="status" data-tone={props.status}>
        <span>{statusText(props)}</span>
        <span className="workspace-hint">{T.workspace.hint}</span>
      </div>
    </div>
  );
}
