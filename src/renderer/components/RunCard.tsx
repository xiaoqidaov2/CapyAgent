import type { ReactNode } from 'react';
import type { WorkerStatus } from '../../contracts/worker.js';
import { formatClock, formatCost, formatDuration, ratio, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import type { FactSource } from '../../contracts/ipc.js';
import { factSourceLabel } from '../state/runtime-config.js';
import { type RunCardStatus, type RunCardView, SEVEN_PHASES } from '../state/stores.js';
import { FrameThumb } from './FrameThumb.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu.js';
import { Tooltip } from './ui/tooltip.js';
import { Badge, Button, StatusDot, type Tone } from './ui.js';

/**
 * 运行状态卡（设计规范 §5.1、TRD §7.5.1）。
 *
 * 只消费 `deriveRunCard()` 的投影：可用操作、状态、七步下标都在状态层算好，组件不复制
 * 状态机判断。终止后卡片冻结由 `applyRunEvent` 保证，组件不再接受后续事件。
 */

const STATUS_TONE: Readonly<Record<RunCardStatus, Tone>> = {
  running: 'accent',
  awaiting_authorization: 'warning',
  paused: 'neutral',
  pending_side_effect: 'danger',
  interrupted: 'warning',
  done: 'accent',
  failed: 'danger',
  aborted: 'neutral',
  budget_exhausted: 'warning',
};

const SIDE_EFFECT_TONE: Readonly<Record<string, Tone>> = {
  readOnly: 'neutral',
  reversible: 'info',
  irreversible: 'warning',
  dangerous: 'danger',
};

const WORKER_TONE: Readonly<Record<WorkerStatus, Tone>> = {
  running: 'accent',
  completed: 'accent',
  failed: 'danger',
  cancelled: 'neutral',
  timed_out: 'warning',
  budget_exhausted: 'warning',
};

function PhaseBar(props: { barIndex: number; status: RunCardStatus }): ReactNode {
  return (
    <ol className="phases" aria-label="七步进度">
      {SEVEN_PHASES.map((phase, index) => {
        const state =
          props.barIndex < 0
            ? 'future'
            : index < props.barIndex
              ? 'done'
              : index === props.barIndex
                ? 'current'
                : 'future';
        return (
          <li key={phase} className="phase" data-state={state}>
            <span className="phase-bar" aria-hidden="true" />
            <span>{T.phases[index] ?? phase}</span>
          </li>
        );
      })}
    </ol>
  );
}

function ContextGauge(props: { used: number | undefined; capacity: number | undefined }): ReactNode {
  const percent = props.used === undefined || props.capacity === undefined
    ? undefined
    : Math.round(ratio(props.used, props.capacity) * 100);
  return (
    <div className="context-gauge">
      <div className="kv">
        <span>{T.context.label}</span>
        <span>{`${props.used ?? '—'} / ${props.capacity ?? '—'}`}</span>
      </div>
      {percent === undefined ? null : (
        <div className="context-track" role="progressbar" aria-label={T.context.label}
          aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
          <div className="context-fill" data-warn={percent >= 80} style={{ width: `${percent}%` }} />
        </div>
      )}
    </div>
  );
}

/** T09 model/context facts shown next to the estimated decision package. */
export type RunCardModelContext = {
  readonly modelId?: string | undefined;
  readonly contextWindowTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly contextSource?: FactSource | 'conservative' | undefined;
  readonly outputSource?: FactSource | 'conservative' | undefined;
  readonly limitNotice?: string | undefined;
  readonly actualInputTokens?: number | null | undefined;
  readonly compressionEvents?: number | undefined;
};

export type RunCardProps = {
  view: RunCardView;
  /** 当前步骤的中文动作摘要（来自 `decision.ready`），缺失时退回动作类型。 */
  stepLabel: string | undefined;
  expanded: boolean;
  /** Optional T09 model facts; the loop/App wiring supplies them when available. */
  modelContext?: RunCardModelContext | undefined;
  onToggleEvidence: () => void;
  onStop: () => void;
  onPause: () => void;
  onResume: () => void;
  onRebuild: () => void;
  onInterrupt: () => void;
  onCancelWorker?: (agentId: string) => void;
};

/** 恢复卡不可重建的原因；可用时返回 undefined。 */
function recoveryReason(view: RunCardView): string | undefined {
  const recovery = view.recovery;
  if (
    recovery === undefined ||
    (recovery.available && recovery.blockedReason === undefined)
  ) {
    return undefined;
  }
  if (
    recovery.pendingSideEffects.length > 0 ||
    recovery.blockedReason === 'pending_side_effect'
  ) {
    return fill(T.runCard.recoveryPending, {
      step: recovery.pendingSideEffects[0]?.stepId ?? recovery.blockedDetail ?? '—',
    });
  }
  switch (recovery.blockedReason) {
    case 'checkpoint_missing':
      return T.runCard.recoveryMissing;
    case 'checkpoint_invalid':
      return T.runCard.recoveryInvalid;
    case 'mode_unwired':
      return fill(T.runCard.recoveryModeUnwired, {
        mode: view.mode === undefined ? '—' : T.modes[view.mode],
      });
    case 'resume_rejected':
      return fill(T.runCard.recoveryRejected, { code: recovery.blockedDetail ?? '—' });
    case undefined:
      return T.runCard.recoveryInvalid;
  }
}

export function RunCard(props: RunCardProps): ReactNode {
  const { view } = props;
  const terminal = view.terminal;
  const statusText = T.runStatus[view.status];
  const tone = STATUS_TONE[view.status];
  const step = view.currentStep;
  const usage = view.budget;
  const contextUsage = view.context;
  const modelContext = props.modelContext;
  const workers = view.workers ?? [];
  const contextWindow = contextUsage?.contextWindowTokens ?? modelContext?.contextWindowTokens;
  const contextTotal = contextUsage?.totalTokens;
  const contextRemaining =
    contextTotal !== undefined && contextWindow !== undefined
      ? Math.max(0, contextWindow - contextTotal)
      : undefined;
  const actualInput =
    modelContext?.actualInputTokens === undefined ? undefined : modelContext.actualInputTokens;
  const contextSource = modelContext?.contextSource;
  const compressionEvents = modelContext?.compressionEvents;

  return (
    <section
      className="card"
      data-tone={view.status === 'pending_side_effect' ? 'danger' : undefined}
      role="region"
      aria-label={`${T.runCard.title} · ${statusText}`}
      data-card="run"
      data-card-id={view.runId}
      data-status={view.status}
    >
      <header className="card-head" data-card-focus tabIndex={-1}>
        <StatusDot tone={tone} />
        <h3>{T.runCard.title}</h3>
        <span aria-live="polite">
          <Badge tone={tone}>{statusText}</Badge>
        </span>
        {view.recovery !== undefined &&
        (view.recovery.pendingSideEffects.length > 0 ||
          view.recovery.blockedReason === 'pending_side_effect') ? (
          <Badge tone="danger">{T.runStatus.pending_side_effect}</Badge>
        ) : null}
        <Badge>
          {view.workflowLabel ?? (view.mode === 'work' ? T.runCard.workBadge : T.runCard.modelExplore)}
        </Badge>
        {view.mode === undefined ? null : <Badge tone="info">{T.modes[view.mode]}</Badge>}
        {view.stream === 'reconnecting' ? (
          <Badge tone="warning">{T.runCard.lastKnown}</Badge>
        ) : null}
        <span className="card-head-spacer" />
        {view.correction === undefined ? null : (
          <Badge tone="warning">
            {view.correction.pending
              ? T.runCard.correctionPending
              : fill(T.runCard.correctionPendingWait, {
                  seconds: Math.round((view.correction.maxWaitMs ?? 0) / 1000),
                })}
          </Badge>
        )}
        <Button
          variant="quiet"
          onClick={props.onToggleEvidence}
          aria-expanded={props.expanded}
          aria-controls={`run-details-${view.runId}`}
        >
          {props.expanded ? T.runCard.collapseDetails : T.runCard.expandDetails}
        </Button>
        {view.canStop ? (
          <Tooltip content={T.runCard.stopHint}>
            <Button variant="stop" onClick={props.onStop} ariaLabel={T.runCard.stopHint}>
              {T.runCard.stop}
            </Button>
          </Tooltip>
        ) : null}
        {view.canPause ? (
          <Button variant="quiet" onClick={props.onPause}>
            {T.runCard.pause}
          </Button>
        ) : null}
        {view.canResume ? (
          <Button variant="primary" onClick={props.onResume}>
            {T.runCard.resume}
          </Button>
        ) : null}
        {view.canRebuild ? (
          <Tooltip content={T.runCard.rebuildHint}>
            <Button variant="primary" onClick={props.onRebuild}>
              {T.runCard.rebuild}
            </Button>
          </Tooltip>
        ) : null}
        {view.recovery !== undefined && !view.canRebuild ? (
          <Button
            variant="default"
            disabled
            title={recoveryReason(view) ?? T.runCard.rebuilding}
            ariaLabel={recoveryReason(view) ?? T.runCard.rebuilding}
          >
            {view.recovery.rebuilding ? T.runCard.rebuilding : T.runCard.rebuild}
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="quiet" ariaLabel={T.runCard.more}>
              ⋯
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent aria-label="运行卡更多">
            <DropdownMenuItem
              variant="danger"
              disabled={!view.canInterruptStep}
              onSelect={props.onInterrupt}
            >
              {T.runCard.interruptStep}
            </DropdownMenuItem>
            <DropdownMenuItem disabled>{T.runCard.openTrace}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {view.stream === 'reconnecting' ? (
        <div className="banner" data-severity="warning" role="status">
          {T.runCard.reconnecting}
        </div>
      ) : null}

      {view.recovery === undefined ? (
        <>
          {view.mode === 'work' && view.workspaceRoot !== undefined ? (
            <div className="card-meta" data-workspace={view.workspaceRoot}>
              <span>{T.runCard.workspace}</span>
              <code>{view.workspaceRoot}</code>
            </div>
          ) : null}

          <PhaseBar barIndex={view.barIndex} status={view.status} />

          {view.pendingSideEffects.length > 0 ? (
            <div className="banner" data-severity="error" role="alert">
              {fill(T.runCard.sideEffectBlock, {
                step: view.pendingSideEffects[0]?.stepId ?? '—',
              })}
              {T.runCard.sideEffectBlockTail}
            </div>
          ) : view.status === 'awaiting_authorization' ? (
            <div className="banner" data-severity="warning" role="alert">
              {T.runCard.awaitingAuthBlock}
            </div>
          ) : null}

          <div className="run-split">
            <div className="run-main">
              {step === undefined ? null : (
                <div className="card-meta run-step">
                  <span>{T.runCard.currentStep}</span>
                  <span data-step={step.stepId}>
                    {step.stepId} · {props.stepLabel ?? step.actionKind ?? '—'}
                  </span>
                  <Badge tone={SIDE_EFFECT_TONE[step.sideEffect] ?? 'neutral'}>
                    {T.sideEffect[step.sideEffect]}
                  </Badge>
                  <span>{fill(T.runCard.attempt, { n: step.attempt })}</span>
                  {step.dispatched ? <Badge tone="accent">已发送输入</Badge> : null}
                </div>
              )}

              {view.noProgress === undefined ? null : (
                <div className="banner" data-severity="warning" role="status">
                  {fill(T.runCard.noProgress, {
                    steps: view.noProgress.windowStepCount,
                    repeats: view.noProgress.repeatedActionCount,
                  })}
                </div>
              )}

              {usage === undefined ? null : (
                <div className="run-usage" data-run-usage="summary">
                  <div className="kv"><span>{T.usage.steps}</span><span>{usage.stepsUsed}</span></div>
                  <div className="kv"><span>{T.usage.duration}</span><span>{formatDuration(usage.durationMs)}</span></div>
                </div>
              )}

              {contextUsage === undefined && modelContext === undefined ? null : (
                <div
                  data-context-usage="true"
                  data-context-conservative={modelContext?.limitNotice === undefined ? undefined : 'true'}
                >
                  <ContextGauge used={contextTotal} capacity={contextWindow} />
                  <div className="card-meta">
                    <Badge
                      tone={
                        contextUsage?.degraded
                          ? 'warning'
                          : contextUsage?.compressed
                            ? 'info'
                            : 'neutral'
                      }
                    >
                      {contextUsage?.degraded
                        ? T.context.degraded
                        : contextUsage?.compressed
                          ? T.context.compressed
                          : T.context.full}
                    </Badge>
                    {contextWindow === undefined ? (
                      <span data-context-window="unknown">{T.context.contextUnknown}</span>
                    ) : (
                      <span data-context-window={contextWindow}>
                        {fill(T.context.window, { n: contextWindow })}
                      </span>
                    )}
                    {contextTotal === undefined ? null : (
                      <span data-context-estimate={contextTotal}>
                        {fill(T.context.estimate, { n: contextTotal })}
                      </span>
                    )}
                    <span data-context-actual={actualInput ?? 'unknown'}>
                      {actualInput === null || actualInput === undefined
                        ? T.context.actualUnknown
                        : fill(T.context.actual, { n: actualInput })}
                    </span>
                    {contextRemaining === undefined ? (
                      <span data-context-remaining="unknown">{T.context.remainingUnknown}</span>
                    ) : (
                      <span data-context-remaining={contextRemaining}>
                        {fill(T.context.remaining, { n: contextRemaining })}
                      </span>
                    )}
                    {modelContext?.maxOutputTokens === undefined ? (
                      <span data-context-output="unknown">{T.context.outputUnknown}</span>
                    ) : (
                      <span data-context-output={modelContext.maxOutputTokens}>
                        {fill(T.context.maxOutput, { n: modelContext.maxOutputTokens })}
                      </span>
                    )}
                    <span data-context-source={contextSource ?? 'unknown'}>
                      {fill(T.context.source, {
                        source: factSourceLabel(
                          contextSource === 'conservative'
                            ? 'unknown'
                            : (contextSource ?? 'unknown'),
                        ),
                      })}
                    </span>
                    {compressionEvents === undefined || compressionEvents <= 0 ? null : (
                      <span data-compression-events={compressionEvents}>
                        {fill(T.context.compressionEvents, { n: compressionEvents })}
                      </span>
                    )}
                    {modelContext?.limitNotice === undefined ? null : (
                      <span data-context-limit-notice="true">{modelContext.limitNotice}</span>
                    )}
                    {modelContext?.limitNotice === undefined &&
                    contextSource === 'conservative' ? (
                      <span data-context-limit-notice="true">{T.context.conservativeNotice}</span>
                    ) : null}
                  </div>
                </div>
              )}
            </div>

            {view.lastFrameSha256 === undefined ? null : (
              <div className="run-shot">
                <FrameThumb sha256={view.lastFrameSha256} alt={T.runCard.currentFrameAlt} />
              </div>
            )}
          </div>

          {workers.length === 0 ? null : (
            <div className="worker-tree" data-worker-tree="true">
              <div className="card-meta">
                <span>{T.runCard.workers}</span>
              </div>
              <ul>
                {workers.map((worker) => (
                  <li
                    key={worker.agentId}
                    data-agent-id={worker.agentId}
                    data-worker-status={worker.status}
                  >
                    <div className="card-meta">
                      <Badge tone={WORKER_TONE[worker.status]}>
                        {T.workerStatus[worker.status]}
                      </Badge>
                      <strong>{T.workerRole[worker.role]}</strong>
                      <span>{worker.agentId}</span>
                      {worker.summary === null ? null : <span>{worker.summary}</span>}
                    </div>
                    <div className="card-meta">
                      <span>
                        {fill(T.runCard.workerUsage, {
                          steps: worker.cost.stepsUsed,
                          tokens: worker.cost.tokensUsed,
                          duration: formatDuration(worker.cost.durationMs),
                        })}
                      </span>
                      <span>{fill(T.runCard.workerCost, {
                        cost: worker.cost.costUsd === null ? T.usage.unknown : formatCost(worker.cost.costUsd),
                      })}</span>
                      {worker.evidenceRefs.length === 0 ? null : (
                        <span>
                          {fill(T.runCard.workerEvidence, { n: worker.evidenceRefs.length })}
                        </span>
                      )}
                      {worker.status === 'running' && props.onCancelWorker !== undefined ? (
                        <Button
                          variant="quiet"
                          onClick={() => props.onCancelWorker?.(worker.agentId)}
                          ariaLabel={T.runCard.cancelWorker}
                        >
                          {T.runCard.cancelWorker}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        <div className="recovery">
          <div
            className="banner"
            data-severity={recoveryReason(view) === undefined ? 'warning' : 'error'}
            role="status"
          >
            <strong>{T.runCard.recoveryTitle}</strong>{' '}
            {view.recovery?.rebuilding === true
              ? T.runCard.rebuilding
              : (recoveryReason(view) ?? T.runCard.recoveryReady)}
          </div>
        </div>
      )}

      {terminal === undefined ? null : (
        <div className="card-meta" data-terminal={terminal.state}>
          <Badge tone={tone}>{T.terminal[terminal.state]}</Badge>
          {terminal.reason === undefined ? null : <span>{terminal.reason}</span>}
          {terminal.reportRef === undefined ? <span>{T.runCard.reportPending}</span> : null}
        </div>
      )}

      <div className="button-row">
        {view.canRerun ? <Button variant="primary">{T.runCard.rerun}</Button> : null}
        {view.canGenerateRepair ? <Button>{T.runCard.repair}</Button> : null}
        {view.canExportDiagnostics ? (
          <Button variant="quiet" title="诊断导出在 CLI 执行">
            {T.runCard.diagnostics}
          </Button>
        ) : null}
      </div>

      {props.expanded ? (
        <div
          className="evidence run-details"
          id={`run-details-${view.runId}`}
          data-run-details="true"
        >
          <div className="evidence-heading">{T.runCard.detailsTitle}</div>

          {view.resumedFrom === undefined ? null : (
            <div className="card-meta">
              <Badge tone="info">
                {fill(T.runCard.resumedFrom, { seq: view.resumedFrom })}
              </Badge>
            </div>
          )}

          {view.recovery === undefined ? null : (
            <div className="recovery-details">
              {view.recovery.resumedFrom === undefined ? null : (
                <div className="card-meta">
                  {fill(T.runCard.recoveryAvailable, { seq: view.recovery.resumedFrom })}
                </div>
              )}
              {view.startedAt === undefined ? null : (
                <div className="card-meta">
                  {fill(T.runCard.recoveryStartedAt, { time: formatClock(view.startedAt) })}
                </div>
              )}
              {view.recovery.blockedDetail === undefined ? null : (
                <div className="card-meta">
                  {fill(T.runCard.blockedDetail, { detail: view.recovery.blockedDetail })}
                </div>
              )}
            </div>
          )}

          {terminal === undefined ? null : (
            <div className="card-meta" data-terminal-details={terminal.state}>
              {terminal.errorCode === undefined ? null : (
                <span>{fill(T.runCard.errorCode, { code: terminal.errorCode })}</span>
              )}
              {terminal.reportRef === undefined ? null : (
                <span>{fill(T.runCard.reportRef, { ref: terminal.reportRef })}</span>
              )}
            </div>
          )}

          {view.recovery === undefined ? (
            <>
              {usage === undefined ? null : (
                <div className="run-usage" data-run-usage="details">
                  <div className="kv"><span>{T.usage.tokens}</span><span>{usage.tokensUsed}</span></div>
                  <div className="kv"><span>{T.usage.cost}</span><span>{formatCost(usage.costUsed)}</span></div>
                </div>
              )}
              {usage?.costUsed === null ? (
                <div className="card-meta" data-billing-unknown="true">
                  {T.context.billingUnknown}
                </div>
              ) : null}

              {view.mode === 'work' && view.lastFrameSha256 === undefined ? (
                <div>{T.runCard.workNoFrame}</div>
              ) : (
                <>
                  <div>
                    {T.runCard.evidence} · 当前帧{' '}
                    <code>{shortHash(view.lastFrameSha256)}</code>
                  </div>
                  <FrameThumb sha256={view.lastFrameSha256} alt={T.runCard.currentFrameAlt} />
                </>
              )}

              <div className="evidence-tools">
                <div className="evidence-heading">{T.runCard.toolEvidence}</div>
                {view.evidenceLoading ? (
                  <div role="status">{T.runCard.evidenceLoading}</div>
                ) : view.evidenceError !== undefined ? (
                  <div className="rail-error" role="alert">
                    {fill(T.runCard.evidenceFailed, { message: view.evidenceError })}
                  </div>
                ) : view.evidence === undefined ? (
                  <div role="status">{T.runCard.evidenceLoading}</div>
                ) : view.evidence.length === 0 ? (
                  <div>{T.runCard.evidenceEmpty}</div>
                ) : (
                  <ol className="evidence-steps">
                    {view.evidence.map((entry) => (
                      <li
                        key={`${entry.seq}:${entry.stepId ?? entry.actionKind}`}
                        className="evidence-step"
                        data-status={entry.status}
                      >
                        <div className="evidence-step-head">
                          <span className="evidence-seq">#{entry.seq}</span>
                          <span className="evidence-kind">
                            {entry.stepId === undefined
                              ? entry.actionKind
                              : `${entry.stepId} · ${entry.actionKind}`}
                          </span>
                          <Badge tone={entry.status === 'success' ? 'accent' : 'warning'}>
                            {T.runCard.evidenceStatus[entry.status]}
                          </Badge>
                          <span className="evidence-meta">
                            {T.sideEffect[entry.sideEffect]} ·{' '}
                            {formatDuration(entry.durationMs)}
                          </span>
                          {entry.truncated === true ? (
                            <Badge tone="neutral">{T.runCard.evidenceTruncated}</Badge>
                          ) : null}
                        </div>
                        {entry.summary === undefined ? null : (
                          <pre className="evidence-summary">{entry.summary}</pre>
                        )}
                      </li>
                    ))}
                  </ol>
                )}
                {view.evidence === undefined ||
                view.evidence.length === 0 ||
                view.evidenceError !== undefined ? null : (
                  <div className="evidence-hint">{T.runCard.evidenceHint}</div>
                )}
              </div>

              {view.pendingSideEffects.map((pending) => (
                <div key={`${pending.stepId}:${pending.actionDigest}`}>
                  {pending.stepId} ·{' '}
                  {pending.status === 'possibly_executed'
                    ? T.runCard.sideEffectPossibly
                    : T.runCard.sideEffectUnknown}
                  {' · '}
                  {T.sideEffect[pending.sideEffect]}
                </div>
              ))}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
