import type { ReactNode } from 'react';
import type { JsonPatchOp } from '../../contracts/common.js';
import { fill, T } from '../i18n/zh-CN.js';
import { formatPercent } from '../format.js';
import type { CandidateCardView, CandidateCardStatus } from '../state/stores.js';
import { FrameThumb } from './FrameThumb.js';
import { Badge, Button, type Tone } from './ui.js';

/**
 * Candidate 审查卡（设计规范 §5.2、TRD §7.5.2）。
 *
 * 强制徽标由状态层给出的 `badges` 决定，组件不自行判断「是否已验证」；发布按钮的禁用
 * 只来自 `canPublish` 与 `blockers`，禁用原因必须同时可见。
 */

const CARD_STATUS_TONE: Readonly<Record<CandidateCardStatus, Tone>> = {
  draft: 'neutral',
  verifying: 'info',
  ready_for_review: 'warning',
  published: 'accent',
  rejected: 'neutral',
  read_only_migration: 'info',
  not_reviewable: 'neutral',
};

const BADGE_TONE: Readonly<Record<string, Tone>> = {
  not_golden_validated: 'warning',
  migration_read_only: 'info',
};

const OP_LABEL: Readonly<Record<JsonPatchOp['op'], string>> = {
  add: '+',
  replace: '~',
  remove: '!',
};

export type CandidateCardProps = {
  view: CandidateCardView;
  versionFrom: string | undefined;
  versionTo: string | undefined;
  dangerStepCount: number;
  ops: readonly JsonPatchOp[];
  expanded: boolean;
  onToggleExpanded: () => void;
  onPublish: () => void;
  onEdit: () => void;
  onReject: () => void;
};

export function CandidateCard(props: CandidateCardProps): ReactNode {
  const { view } = props;
  const status =
    view.candidateType === 'skill'
      ? (T.candidateCard.skillLifecycle[
          view.status as keyof typeof T.candidateCard.skillLifecycle
        ] ?? T.candidateCard.status[view.cardStatus])
      : T.candidateCard.status[view.cardStatus];
  const tone = CARD_STATUS_TONE[view.cardStatus];

  return (
    <section
      className="card"
      data-card="candidate"
      data-card-id={view.candidateId}
      data-status={view.cardStatus}
      role="region"
      aria-label={`${T.candidateCard.title} · ${status}`}
    >
      <header className="card-head" data-card-focus tabIndex={-1}>
        <h3>{T.candidateCard.title}</h3>
        <Badge>
          {view.candidateType === 'workflow' ? T.candidateCard.workflow : T.candidateCard.skill}
        </Badge>
        {view.origin === undefined ? null : (
          <Badge tone="info">{T.candidateCard.origin[view.origin]}</Badge>
        )}
        {props.versionFrom === undefined ? null : (
          <span className="card-meta">
            {fill(T.candidateCard.versionChain, {
              from: props.versionFrom,
              to: props.versionTo ?? '—',
            })}
          </span>
        )}
        <span className="card-head-spacer" />
        <Badge tone={tone}>{status}</Badge>
      </header>

      <div className="card-head">
        {view.badges.map((badge) => (
          <Badge key={badge} tone={BADGE_TONE[badge] ?? 'neutral'}>
            {T.candidateCard.badges[badge as keyof typeof T.candidateCard.badges] ?? badge}
          </Badge>
        ))}
        {props.dangerStepCount > 0 ? (
          <Badge tone="danger">
            {fill(T.candidateCard.dangerSteps, { n: props.dangerStepCount })}
          </Badge>
        ) : null}
        <span className="card-head-spacer" />
        <span className="card-meta">
          {fill(T.candidateCard.evidence, { n: view.evidence.length })}
          {' · '}
          {view.validation === undefined
            ? T.candidateCard.unvalidated
            : view.validation.status !== undefined && view.validation.status !== 'passed'
              ? fill(T.candidateCard.validationNotPassed, {
                  runs: view.validation.runs,
                  rate: formatPercent(view.validation.passRate),
                })
              : fill(T.candidateCard.validation, {
                  runs: view.validation.runs,
                  rate: formatPercent(view.validation.passRate),
                })}
          {' · '}
          {fill(T.candidateCard.uncertainty, { n: view.uncertaintyCount })}
        </span>
      </div>

      {view.blockers.length === 0 ? null : (
        <div className="evidence" role="alert">
          <strong>{T.candidateCard.blockersTitle}</strong>
          {view.blockers.map((blocker) => (
            <div key={`${blocker.code}:${blocker.message}`}>
              <Badge tone="danger">{blocker.code}</Badge> {blocker.message}
            </div>
          ))}
        </div>
      )}

      <div className="button-row">
        <Button
          variant="primary"
          onClick={props.onPublish}
          disabled={!view.canPublish}
          title={view.canPublish ? undefined : (view.blockers[0]?.message ?? T.candidateCard.readOnlyReason)}
        >
          {view.validationRequired ? T.candidateCard.validateAndPublish : T.candidateCard.publish}
        </Button>
        <Button onClick={props.onEdit} disabled={!view.canEdit}>
          {T.candidateCard.edit}
        </Button>
        <Button onClick={props.onReject} disabled={!view.canReject}>
          {T.candidateCard.reject}
        </Button>
        <Button variant="quiet" onClick={props.onToggleExpanded}>
          {props.expanded ? T.candidateCard.collapseDiff : T.candidateCard.expandDiff}
        </Button>
      </div>

      {view.canPublish && view.validationRequired ? (
        <div className="blocker">{T.candidateCard.validationHint}</div>
      ) : null}

      {view.canPublish ? null : (
        <div className="blocker">
          {view.blockers[0]?.message ??
            (view.cardStatus === 'read_only_migration'
              ? T.candidateCard.readOnlyReason
              : view.cardStatus === 'not_reviewable'
                ? T.candidateCard.notReviewableReason
                : T.candidateCard.unvalidated)}
        </div>
      )}

      {view.supersededBy === undefined ? null : (
        <div className="card-meta">
          {fill(T.candidateCard.superseded, { id: view.supersededBy })}
        </div>
      )}

      {view.published === undefined ? null : (
        <div className="card-meta">
          {fill(T.candidateCard.publishedAt, {
            time: new Date(view.published.publishedAt).toLocaleString('zh-CN'),
          })}
        </div>
      )}

      {props.expanded ? (
        <div className="evidence">
          <strong>{T.candidateCard.diffTitle}</strong>
          <DiffLines ops={props.ops} />
          <strong>{T.candidateCard.evidenceTitle}</strong>
          {view.evidence.map((entry, index) => (
            <div key={`${entry.stepId ?? index}`}>
              {entry.stepId ?? entry.traceId ?? '—'} ·{' '}
              {entry.available ? `帧 ${entry.frameSha256?.slice(0, 10) ?? '—'}` : '帧不可用'}
              {entry.available ? (
                <FrameThumb
                  sha256={entry.frameSha256}
                  alt={fill(T.candidateCard.evidenceFrameAlt, {
                    step: entry.stepId ?? entry.traceId ?? '—',
                  })}
                />
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function DiffLines(props: { ops: readonly JsonPatchOp[] }): ReactNode {
  if (props.ops.length === 0) return <div className="evidence">无变更项</div>;
  return (
    <div className="evidence">
      {props.ops.map((op, index) => (
        <div className="diff-line" data-op={op.op} key={`${op.op}:${op.path}:${index}`}>
          <span>{OP_LABEL[op.op]}</span>
          <span>
            {op.path}
            {op.op === 'add' ? ` · ${T.candidateCard.diffAdd}` : null}
            {op.op === 'replace' ? ` · ${T.candidateCard.diffReplace}` : null}
            {op.op === 'remove' ? ` · ${T.candidateCard.diffRemove}` : null}
          </span>
        </div>
      ))}
    </div>
  );
}
