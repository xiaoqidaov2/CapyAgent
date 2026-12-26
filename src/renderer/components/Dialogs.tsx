import { useRef, useState, type ReactNode } from 'react';
import type { JsonPatchOp, SideEffectLevel } from '../../contracts/common.js';
import {
  type AuthorizationPrompt,
  type EffectDecision,
  principalKey,
  type RulePreview,
} from '../../contracts/effect.js';
import { fill, T } from '../i18n/zh-CN.js';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './ui/dialog.js';
import { Badge, Button } from './ui.js';

/* ------------------------------------------------------ authorization modal */

export const RISK_LABEL: Readonly<Record<SideEffectLevel, string>> = {
  readOnly: T.sideEffect.readOnly,
  reversible: T.sideEffect.reversible,
  irreversible: T.sideEffect.irreversible,
  dangerous: T.sideEffect.dangerous,
};

export type AuthorizationDialogProps = {
  readonly prompt: AuthorizationPrompt;
  /**
   * Resolve only after the main process accepted the `capyagent:auth:respond`
   * receipt. Rejecting keeps the dialog open and shows the error; the dialog's
   * own state never advances before acceptance.
   */
  readonly onRespond: (
    decision: EffectDecision,
    rulePreview?: RulePreview,
  ) => Promise<unknown> | unknown;
  readonly onClose?: (() => void) | undefined;
};

function RulePreviewPanel(props: {
  readonly preview: RulePreview;
  readonly busy: boolean;
  readonly onBack: () => void;
  readonly onConfirm: () => void;
}): ReactNode {
  const { preview } = props;
  const rows: readonly { readonly label: string; readonly value: string }[] = [
    { label: T.dialogs.rule.subject, value: principalKey(preview.principal) },
    { label: T.dialogs.rule.workspace, value: preview.workspace },
    { label: T.dialogs.rule.exeRealPath, value: preview.exeRealPath },
    { label: T.dialogs.rule.exeHash, value: preview.exeHash },
    {
      label: T.dialogs.rule.argv,
      value: preview.argv.length === 0 ? T.dialogs.rule.noArgv : preview.argv.join(' '),
    },
    { label: T.dialogs.rule.cwd, value: preview.cwdRealPath },
    { label: T.dialogs.rule.envDigest, value: preview.envDigest },
    { label: T.dialogs.rule.toolVersion, value: preview.toolVersion },
    { label: T.dialogs.rule.scopeRev, value: String(preview.scopeRev) },
    { label: T.dialogs.rule.expiresAt, value: preview.expiresAt },
    {
      label: T.dialogs.rule.unattended,
      value: preview.unattended ? T.dialogs.rule.yes : T.dialogs.rule.no,
    },
    ...(preview.kind === undefined ? [] : [{ label: T.dialogs.rule.kind, value: preview.kind }]),
    ...(preview.resource === undefined
      ? []
      : [{ label: T.dialogs.rule.resource, value: preview.resource }]),
    ...(preview.appId === undefined
      ? []
      : [{ label: T.dialogs.rule.appId, value: preview.appId }]),
    ...(preview.windowGeneration === undefined
      ? []
      : [
          {
            label: T.dialogs.rule.windowGeneration,
            value: String(preview.windowGeneration),
          },
        ]),
    ...(preview.actionType === undefined
      ? []
      : [{ label: T.dialogs.rule.actionType, value: preview.actionType }]),
    ...(preview.region === undefined
      ? []
      : [{ label: T.dialogs.rule.region, value: preview.region }]),
    ...(preview.limits === undefined
      ? []
      : [{ label: T.dialogs.rule.limits, value: JSON.stringify(preview.limits) }]),
  ];
  return (
    <section
      className="rule-preview"
      data-rule-preview="true"
      aria-label={T.dialogs.rule.previewTitle}
    >
      <h4>{T.dialogs.rule.previewTitle}</h4>
      <p className="field-hint">{T.dialogs.rule.hint}</p>
      <dl className="rule-preview-fields">
        {rows.map((row) => (
          <div key={row.label} data-field={row.label}>
            <dt>{row.label}</dt>
            <dd>
              <code>{row.value}</code>
            </dd>
          </div>
        ))}
      </dl>
      <div className="button-row" style={{ justifyContent: 'flex-end' }}>
        <Button onClick={props.onBack} disabled={props.busy}>
          {T.dialogs.rule.back}
        </Button>
        <Button
          id="auth-create-rule-confirm"
          variant="primary"
          onClick={props.onConfirm}
          disabled={props.busy}
        >
          {T.dialogs.rule.confirmCreate}
        </Button>
      </div>
    </section>
  );
}

/**
 * Per-effect Radix confirmation modal (0.2.0 exact-effect authorization).
 *
 * Every prompt is one concrete effect: requester/parent, intent, action, target,
 * command/cwd, diff/preview, risk, expiry and reversibility are all visible. Esc
 * or closing defaults to deny, focus returns to the trigger, and there is never
 * an "allow all" action. Low-risk effects can additionally build an exact rule
 * only after reviewing the full rule preview.
 */
export function AuthorizationDialog(props: AuthorizationDialogProps): ReactNode {
  const { prompt } = props;
  const [open, setOpen] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState<'pending' | 'approved' | 'denied'>('pending');
  const [error, setError] = useState<string | undefined>(undefined);
  const [showRulePreview, setShowRulePreview] = useState(false);
  const settled = useRef(false);
  const busy = useRef(false);
  const command = prompt.argv.length > 0 ? prompt.argv.join(' ') : prompt.action;
  const canCreateRule = prompt.lowRisk && prompt.rulePreview !== undefined;

  const submit = (decision: EffectDecision, rulePreview?: RulePreview): void => {
    if (busy.current || settled.current) return;
    busy.current = true;
    setSubmitting(true);
    setError(undefined);
    void Promise.resolve()
      .then(() => props.onRespond(decision, rulePreview))
      .then(
        () => {
          busy.current = false;
          settled.current = true;
          setSubmitting(false);
          setStatus(decision === 'deny' || decision === 'stop' ? 'denied' : 'approved');
          setOpen(false);
          props.onClose?.();
        },
        (reason: unknown) => {
          busy.current = false;
          setSubmitting(false);
          setError(
            reason instanceof Error && reason.message.length > 0
              ? reason.message
              : T.dialogs.auth.receiptFailed,
          );
        },
      );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) return;
        if (settled.current) setOpen(false);
        else submit('deny');
      }}
    >
      <DialogContent
        role="alertdialog"
        data-dialog="authorization"
        data-auth-id={prompt.authId}
        data-effect-id={prompt.effectId}
        data-status={status}
        aria-modal="true"
      >
        <DialogTitle>{T.dialogs.auth.title}</DialogTitle>
        <DialogDescription>{T.dialogs.auth.description}</DialogDescription>

        <div className="authorization-summary">
          <div className="button-row">
            <Badge tone={prompt.risk === 'dangerous' ? 'danger' : prompt.lowRisk ? 'accent' : 'warning'}>
              {RISK_LABEL[prompt.risk]}
            </Badge>
            <Badge tone={prompt.reversible ? 'neutral' : 'warning'}>
              {prompt.reversible ? T.sideEffect.reversible : T.sideEffect.irreversible}
            </Badge>
            {prompt.sensitive ? (
              <Badge tone="warning">{T.dialogs.auth.sensitive}</Badge>
            ) : null}
            {prompt.requiresForeground === true ? (
              <Badge tone="warning">{T.dialogs.auth.foregroundInput}</Badge>
            ) : null}
            {prompt.requiresElevation === true ? (
              <Badge tone="danger">{T.dialogs.auth.requiresElevation}</Badge>
            ) : null}
            {prompt.sensitive ? (
              <Badge tone="warning">{T.dialogs.auth.sensitiveRead}</Badge>
            ) : null}
          </div>

          <dl className="authorization-fields">
            <div data-field="requester">
              <dt>{T.dialogs.auth.requester}</dt>
              <dd>
                <code>
                  {prompt.requester.runId} / {prompt.requester.agentId}
                </code>
              </dd>
            </div>
            <div data-field="parent">
              <dt>{T.dialogs.auth.parent}</dt>
              <dd>
                {prompt.parent === undefined ? (
                  T.dialogs.auth.topLevelAgent
                ) : (
                  <code>
                    {T.dialogs.auth.parentFrom} {prompt.parent.runId} /{' '}
                    {prompt.parent.agentId}
                    {prompt.parent.stepId === undefined
                      ? ''
                      : fill(T.dialogs.auth.parentStep, { step: prompt.parent.stepId })}{' '}
                    {T.dialogs.auth.parentInitiated}
                  </code>
                )}
              </dd>
            </div>
            <div data-field="intent">
              <dt>{T.dialogs.auth.intent}</dt>
              <dd>{prompt.intent}</dd>
            </div>
            <div data-field="action">
              <dt>{T.dialogs.auth.action}</dt>
              <dd>
                <code>{prompt.action}</code>
              </dd>
            </div>
            <div data-field="target">
              <dt>{T.dialogs.auth.target}</dt>
              <dd>
                <code>{prompt.target}</code>
              </dd>
            </div>
            <div data-field="resource">
              <dt>{T.dialogs.auth.resource}</dt>
              <dd>
                <code>{prompt.resource}</code>
              </dd>
            </div>
            <div data-field="command">
              <dt>{T.dialogs.auth.command}</dt>
              <dd>
                <code>{command}</code>
              </dd>
            </div>
            <div data-field="cwd">
              <dt>{T.dialogs.auth.cwd}</dt>
              <dd>
                <code>{prompt.cwd}</code>
              </dd>
            </div>
            <div data-field="risk">
              <dt>{T.dialogs.auth.risk}</dt>
              <dd>{RISK_LABEL[prompt.risk]}（{prompt.risk}）</dd>
            </div>
            <div data-field="reversibility">
              <dt>{T.dialogs.auth.reversibility}</dt>
              <dd>
                {prompt.reversible
                  ? T.sideEffect.reversible
                  : T.dialogs.auth.irreversibleRun}
              </dd>
            </div>
            <div data-field="expiresAt">
              <dt>{T.dialogs.auth.expiresAt}</dt>
              <dd>
                <code>{prompt.expiresAt}</code>
                {T.dialogs.auth.expiresOnce}
              </dd>
            </div>
          </dl>

          {prompt.diff === undefined ? null : (
            <section data-field="diff" aria-label={T.dialogs.auth.fileDiff}>
              <h4>{T.dialogs.auth.fileDiff}</h4>
              <pre className="diff-preview">{prompt.diff}</pre>
            </section>
          )}
          {prompt.preview === undefined ? null : (
            <section data-field="preview" aria-label={T.dialogs.auth.inputPreview}>
              <h4>{T.dialogs.auth.inputPreview}</h4>
              <pre className="input-preview">{prompt.preview}</pre>
            </section>
          )}
        </div>

        {error === undefined ? null : (
          <div className="blocker" role="alert">
            {error}
          </div>
        )}

        {submitting ? (
          <p role="status" className="field-hint">
            {T.dialogs.auth.waiting}
          </p>
        ) : null}

        {showRulePreview && prompt.rulePreview !== undefined ? (
          <RulePreviewPanel
            preview={prompt.rulePreview}
            busy={submitting}
            onBack={() => setShowRulePreview(false)}
            onConfirm={() => submit('create_rule', prompt.rulePreview)}
          />
        ) : (
          <div className="button-row authorization-actions">
            <Button
              id="auth-approve-once"
              variant="primary"
              onClick={() => submit('approve_once')}
              disabled={submitting}
            >
              {T.dialogs.auth.allowOnce}
            </Button>
            <Button
              id="auth-deny"
              onClick={() => submit('deny')}
              disabled={submitting}
            >
              {T.dialogs.auth.deny}
            </Button>
            <Button
              id="auth-stop"
              variant="danger"
              onClick={() => submit('stop')}
              disabled={submitting}
            >
              {T.dialogs.auth.stopTask}
            </Button>
            {canCreateRule ? (
              <Button
                id="auth-create-rule"
                variant="quiet"
                onClick={() => setShowRulePreview(true)}
                disabled={submitting}
              >
                {T.dialogs.auth.createRule}
              </Button>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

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
