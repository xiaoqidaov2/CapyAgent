import { useState, type ReactNode } from 'react';
import type { JsonPatchOp } from '../../contracts/common.js';
import { fill, T } from '../i18n/zh-CN.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './ui/dialog.js';
import { Badge, Button } from './ui.js';

/**
 * 发布确认、中断确认与候选编辑（设计规范 §5.2「发布确认」、§6.4「立即中断」）。
 *
 * 三者共用 shadcn/ui Dialog（Radix）：焦点进入弹窗并在内部循环，Esc 关闭，关闭后焦点
 * 回到打开它的控件。危险确认不允许点遮罩误关闭；确认按钮仍是发布时必须显式点击的
 * 唯一出口。
 */
export type PublishDialogProps = {
  candidateId: string;
  badges: readonly string[];
  versionFrom: string | undefined;
  versionTo: string | undefined;
  dangerSteps: number;
  uncertainty: number;
  blockers: readonly string[];
  /** 只有验证类阻塞项时仍可确认：确认后先自动复跑验证。 */
  validationRequired: boolean;
  confirmDisabled: boolean;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

export function PublishDialog(props: PublishDialogProps): ReactNode {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent
        data-dialog="publish"
        onOpenAutoFocus={(event) => {
          // v0.2 的焦点默认落在主操作上；Radix 默认会先找第一个可 Tab 元素（取消）。
          event.preventDefault();
          const confirm = (event.currentTarget as HTMLElement).querySelector<HTMLElement>(
            '#publish-confirm',
          );
          confirm?.focus();
        }}
      >
        <DialogTitle>
          {fill(T.dialogs.publishTitle, {
            type: T.candidateCard.workflow,
            version: props.versionTo ?? '—',
          })}
        </DialogTitle>
        <DialogDescription>{T.dialogs.publishBadges}</DialogDescription>
        <div className="button-row">
          {props.badges.map((badge) => (
            <Badge key={badge} tone="warning">
              {T.candidateCard.badges[badge as keyof typeof T.candidateCard.badges] ?? badge}
            </Badge>
          ))}
        </div>
        <p>
          {fill(T.dialogs.publishVersion, {
            from: props.versionFrom ?? '—',
            to: props.versionTo ?? '—',
          })}
        </p>
        <p>
          {fill(T.dialogs.publishDanger, { n: props.dangerSteps })} ·{' '}
          {fill(T.dialogs.publishUncertainty, { n: props.uncertainty })}
        </p>
        {props.blockers.length === 0 ? null : (
          <div className="blocker" role="alert">
            {props.blockers.join('；')}
          </div>
        )}
        {props.validationRequired ? <p>{T.dialogs.publishValidationRequired}</p> : null}
        <p>{T.dialogs.publishAudit}</p>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>
            {props.busy ? T.dialogs.cancelValidation : T.dialogs.cancel}
          </Button>
          <Button
            id="publish-confirm"
            variant="primary"
            onClick={props.onConfirm}
            disabled={props.confirmDisabled || props.busy}
          >
            {props.busy
              ? T.dialogs.publishValidating
              : props.validationRequired
                ? T.candidateCard.validateAndPublish
                : T.dialogs.confirmPublish}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type InterruptDialogProps = {
  stepId: string;
  attempt: number;
  onCancel: () => void;
  onConfirm: () => void;
};

export function InterruptDialog(props: InterruptDialogProps): ReactNode {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent role="alertdialog" data-dialog="interrupt">
        <DialogTitle>{T.dialogs.interruptTitle}</DialogTitle>
        <DialogDescription>
          {fill(T.dialogs.interruptSubtitle, { step: props.stepId, n: props.attempt })}
        </DialogDescription>
        <div className="diff-line" data-op="add">
          <span>A</span>
          <span>{T.dialogs.interruptA}</span>
        </div>
        <div className="diff-line" data-op="replace">
          <span>B</span>
          <span>{T.dialogs.interruptB}</span>
        </div>
        <div className="diff-line" data-op="remove">
          <span>C</span>
          <span>{T.dialogs.interruptC}</span>
        </div>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.dialogs.cancel}</Button>
          <Button variant="danger" onClick={props.onConfirm}>
            {T.dialogs.confirmInterrupt}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export type RejectDialogProps = {
  readonly candidateId: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
};

export function RejectDialog(props: RejectDialogProps): ReactNode {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent role="alertdialog" data-dialog="reject">
        <DialogTitle>{T.candidateCard.rejectTitle}</DialogTitle>
        <DialogDescription>{T.candidateCard.rejectBody}</DialogDescription>
        <code>{props.candidateId}</code>
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.candidateCard.rejectKeep}</Button>
          <Button variant="danger" onClick={props.onConfirm}>
            {T.candidateCard.rejectConfirm}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 只接受 JSON Patch 数组；渲染层先做形状检查，路径白名单由审查库判定。 */
function parseEdits(text: string): readonly JsonPatchOp[] | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const edits: JsonPatchOp[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const op = (entry as Record<string, unknown>).op;
    const pointer = (entry as Record<string, unknown>).path;
    if (op !== 'add' && op !== 'remove' && op !== 'replace') return undefined;
    if (typeof pointer !== 'string' || !pointer.startsWith('/') || pointer.length < 2) {
      return undefined;
    }
    const value = (entry as Record<string, unknown>).value;
    edits.push({
      op,
      path: pointer,
      ...(value === undefined ? {} : { value }),
    });
  }
  return edits;
}

export type EditCandidateDialogProps = {
  candidateId: string;
  onCancel: () => void;
  onConfirm: (edits: readonly JsonPatchOp[]) => void;
};

/** 候选参数编辑（TRD §7.5.2）：生成新候选并回到草稿，父候选保留。 */
export function EditCandidateDialog(props: EditCandidateDialogProps): ReactNode {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);

  const submit = (): void => {
    const edits = parseEdits(text);
    if (edits === undefined) {
      setError(T.dialogs.editInvalid);
      return;
    }
    props.onConfirm(edits);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogContent data-dialog="edit-candidate" data-candidate-id={props.candidateId}>
        <DialogTitle>{T.dialogs.editTitle}</DialogTitle>
        <DialogDescription>{T.dialogs.editHint}</DialogDescription>
        <textarea
          className="edit-input"
          aria-label={T.dialogs.editTitle}
          placeholder={T.dialogs.editPlaceholder}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setError(undefined);
          }}
          rows={8}
          autoFocus
        />
        {error === undefined ? null : (
          <div className="blocker" role="alert">
            {error}
          </div>
        )}
        <div className="button-row" style={{ justifyContent: 'flex-end' }}>
          <Button onClick={props.onCancel}>{T.dialogs.cancel}</Button>
          <Button variant="primary" onClick={submit}>
            {T.dialogs.confirmEdit}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
