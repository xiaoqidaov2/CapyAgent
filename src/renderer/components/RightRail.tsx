import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import type { ActivitySummary, CapabilitySnapshot, ScheduleSummary } from '../../contracts/ipc.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { BudgetPolicy, BudgetSnapshot } from '../../contracts/run.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import { formatClock, formatCost, formatDuration } from '../format.js';
import type { RunCardView } from '../state/stores.js';
import { Badge, Button } from './ui.js';

/**
 * 右栏（设计规范 §3.3、TRD §7.7）：隐私提示 + 四段可折叠。
 *
 * 状态常驻、不打断对话；等待授权或待确认副作用时显示红色徽标与「跳到卡片」。
 */
export type RightRailProps = {
  collapsed: boolean;
  mode: RunMode;
  /** Chosen work folder; the connection section shows it instead of a window. */
  workspacePath: string | undefined;
  capability: CapabilitySnapshot | undefined;
  run: RunCardView | undefined;
  budget: { policy: BudgetPolicy; snapshot: BudgetSnapshot } | undefined;
  schedules: readonly ScheduleSummary[];
  activity: ActivitySummary | undefined;
  probing: boolean;
  pendingAuthCount: number;
  pendingSideEffectCount: number;
  onChooseWindow: () => void;
  onReprobe: () => void;
  onMarkAnomaly: () => void;
  onJumpToCard: () => void;
  onManageSchedules: () => void;
  runtimeConfigMissing: boolean;
  onOpenRuntimeConfig: () => void;
};

export function RightRail(props: RightRailProps): ReactNode {
  if (props.collapsed) {
    return (
      <aside className="rail-right" aria-label="状态栏（已折叠）">
        <div className="collapsed-rail">
          <Button variant="quiet" ariaLabel={T.rightRail.expand}>
            ‹
          </Button>
        </div>
      </aside>
    );
  }

  const blocking = props.pendingAuthCount + props.pendingSideEffectCount > 0;

  return (
    <aside className="rail-right" aria-label="状态与预算">
      <div className="banner" data-severity="privacy" style={{ margin: '10px 12px 0' }}>
        <span aria-hidden="true">▣</span>
        <span>{T.rightRail.privacy}</span>
      </div>

      <section className="section">
        <div className="section-head">
          <h2>{T.rightRail.connection}</h2>
          <span className="titlebar-spacer" />
          {props.mode === 'work' ? (
            <Badge tone="info">{T.rightRail.workMode}</Badge>
          ) : props.capability?.binding === undefined ? (
            <Badge tone="warning">{T.rightRail.unbound}</Badge>
          ) : (
            <Badge tone="accent">{T.rightRail.bound}</Badge>
          )}
        </div>
        <div className="section-body">
          {props.mode === 'work' ? (
            <>
              <div className="kv">
                <span>{T.workspace.label}</span>
                <span>{props.workspacePath ?? '—'}</span>
              </div>
              <div className="composer-hint">{T.rightRail.workIdle}</div>
            </>
          ) : (
            <>
          {props.runtimeConfigMissing ? (
            <>
              <div className="banner" data-severity="warning" role="status">
                <span>{T.runtimeConfig.rightRailHint}</span>
              </div>
              <Button onClick={props.onOpenRuntimeConfig}>{T.runtimeConfig.entry}</Button>
            </>
          ) : null}
          {props.capability?.binding === undefined ? (
            <Button variant="primary" onClick={props.onChooseWindow}>
              {T.titlebar.chooseWindow}
            </Button>
          ) : (
            <>
              <div className="kv">
                <span>{T.rightRail.binding}</span>
                <span>{props.capability.binding.windowTitle}</span>
              </div>
              <div className="kv">
                <span>{T.windowPicker.clientArea}</span>
                <span>
                  {props.capability.binding.clientArea.width}×
                  {props.capability.binding.clientArea.height} · {T.windowPicker.dpi}{' '}
                  {props.capability.binding.dpi}
                </span>
              </div>
              <div className="kv">
                <span>{T.rightRail.probe}</span>
                <span>
                  {props.probing
                    ? T.windowPicker.probing
                    : props.capability.probe === undefined
                      ? T.windowPicker.probeStatus.unverified
                      : T.windowPicker.probeStatus[props.capability.probe.status]}
                </span>
              </div>
              {props.capability.probe === undefined ? null : (
                <>
                  <div className="kv">
                    <span>{T.rightRail.inputMode}</span>
                    <span>{props.capability.probe.inputMode}</span>
                  </div>
                  <div className="kv">
                    <span>{T.rightRail.keyMode}</span>
                    <span>{props.capability.probe.keyMode}</span>
                  </div>
                  <div className="kv">
                    <span>{T.rightRail.capture}</span>
                    <span>{props.capability.probe.captureMode}</span>
                  </div>
                </>
              )}
              {props.capability.cache === undefined ? null : (
                <div className="kv">
                  <span>{T.rightRail.cache}</span>
                  <span>
                    {props.capability.cache.hit
                      ? T.windowPicker.cacheHit
                      : T.windowPicker.cacheMiss}{' '}
                    · {props.capability.cache.keyHash.slice(0, 8)}
                  </span>
                </div>
              )}
              {props.capability.lastError === undefined ? null : (
                <>
                  <div className="kv">
                    <span>{T.rightRail.lastError}</span>
                    <span>{props.capability.lastError.code}</span>
                  </div>
                  <div className="blocker" role="alert">
                    {errorText(props.capability.lastError.code as ErrorCode)}
                  </div>
                </>
              )}
              <div className="button-row">
                <Button onClick={props.onReprobe} disabled={props.probing}>
                  {T.rightRail.reprobe}
                </Button>
                <Button variant="quiet" onClick={props.onMarkAnomaly} disabled={props.probing}>
                  {T.rightRail.markAnomaly}
                </Button>
              </div>
            </>
          )}
            </>
          )}
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>{T.rightRail.currentRun}</h2>
          <span className="titlebar-spacer" />
          {blocking ? (
            <Badge tone="danger">
              {props.pendingAuthCount > 0
                ? fill(T.rightRail.pendingAuth, { n: props.pendingAuthCount })
                : T.runStatus.pending_side_effect}
            </Badge>
          ) : null}
        </div>
        <div className="section-body">
          {props.run === undefined ? (
            <span>{T.rightRail.idle}</span>
          ) : (
            <>
              <div className="kv">
                <span>{T.runStatus[props.run.status]}</span>
                <span>
                  {formatDuration(props.budget?.snapshot.durationMs ?? 0)} /{' '}
                  {formatDuration(props.budget?.policy.maxDurationMs ?? 0)}
                </span>
              </div>
              {props.run.currentStep === undefined ? null : (
                <div className="kv">
                  <span>{T.runCard.currentStep}</span>
                  <span>
                    {props.run.currentStep.stepId} · {T.sideEffect[props.run.currentStep.sideEffect]}
                  </span>
                </div>
              )}
              {props.budget === undefined ? null : (
                <>
                  <div className="kv">
                    <span>{T.budget.steps}</span>
                    <span>
                      {props.budget.snapshot.stepsUsed} / {props.budget.policy.maxSteps}
                    </span>
                  </div>
                  <div className="kv">
                    <span>{T.budget.tokens}</span>
                    <span>
                      {props.budget.snapshot.tokensUsed} / {props.budget.policy.maxTokens}
                    </span>
                  </div>
                  <div className="kv">
                    <span>{T.budget.cost}</span>
                    <span>
                      {formatCost(props.budget.snapshot.costUsed)} /{' '}
                      {formatCost(props.budget.policy.maxCost?.amount ?? null)}
                    </span>
                  </div>
                </>
              )}
              {blocking ? (
                <button type="button" className="jump" onClick={props.onJumpToCard}>
                  {T.rightRail.jumpToCard}
                </button>
              ) : null}
            </>
          )}
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>{T.rightRail.schedules}</h2>
          <span className="titlebar-spacer" />
          <Button variant="quiet" onClick={props.onManageSchedules}>
            {T.rightRail.manage}
          </Button>
        </div>
        <div className="section-body">
          {props.schedules.length === 0 ? (
            <span>{T.rightRail.noSchedules}</span>
          ) : (
            props.schedules.slice(0, 3).map((schedule) => (
              <div className="kv" key={schedule.scheduleId}>
                <span>
                  {schedule.name}
                  <br />
                  <span style={{ color: 'var(--text-3)' }}>
                    {schedule.nextRunAt === undefined
                      ? T.rightRail.disabled
                      : fill(T.rightRail.nextRun, { time: formatClock(schedule.nextRunAt) })}
                  </span>
                </span>
                <span>
                  {schedule.lockedBy === undefined ? (
                    <Badge tone={schedule.enabled ? 'accent' : 'neutral'}>
                      {schedule.enabled ? T.rightRail.enabled : T.rightRail.disabled}
                    </Badge>
                  ) : (
                    <Badge tone="warning">
                      {fill(T.rightRail.lockedBy, { run: schedule.lockedBy })}
                    </Badge>
                  )}
                </span>
              </div>
            ))
          )}
        </div>
      </section>

      <section className="section">
        <div className="section-head">
          <h2>{T.rightRail.activity}</h2>
        </div>
        <div className="section-body">
          {props.activity === undefined ? (
            <span>{T.rightRail.idle}</span>
          ) : (
            <>
              <div className="metric-grid">
                <div className="metric">
                  <b>{props.activity.runs}</b>
                  <span>{T.rightRail.activityRuns}</span>
                </div>
                <div className="metric">
                  <b>{props.activity.succeeded}</b>
                  <span>{T.rightRail.activitySucceeded}</span>
                </div>
                <div className="metric">
                  <b>{props.activity.failed}</b>
                  <span>{T.rightRail.activityFailed}</span>
                </div>
                <div className="metric">
                  <b>{props.activity.stopped}</b>
                  <span>{T.rightRail.activityStopped}</span>
                </div>
              </div>
              <div className="kv">
                <span>模型调用 · Token</span>
                <span>
                  {props.activity.modelCalls} · {props.activity.tokens}
                </span>
              </div>
              <div className="kv">
                <span>{T.budget.cost}</span>
                <span>{formatCost(props.activity.costUsd)}</span>
              </div>
            </>
          )}
        </div>
      </section>
    </aside>
  );
}
