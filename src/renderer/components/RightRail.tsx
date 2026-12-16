import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import type { ActivitySummary, CapabilitySnapshot, ScheduleSummary } from '../../contracts/ipc.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type { BudgetPolicy, BudgetSnapshot } from '../../contracts/run.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import { formatClock, formatCost, formatDuration } from '../format.js';
import type {
  RightRailSectionCollapse,
  RightRailSectionId,
  RunCardView,
} from '../state/stores.js';
import { Badge, Button } from './ui.js';

/**
 * 右栏（设计规范 §3.3）：隐私提示 + 四段可折叠。
 *
 * 状态常驻、不打断对话；默认展开连接与当前运行，折叠定时任务与活动。
 * 当前运行只保留状态、阶段、最重要阻塞、预算概览和定位卡片动作；详细步骤与
 * 预算明细由中栏运行卡承载。阻塞时当前运行强制展开并显示危险动作。
 */
export type RightRailProps = {
  collapsed: boolean;
  sectionsCollapsed: Readonly<RightRailSectionCollapse>;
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
  onExpand: () => void;
  onCollapse: () => void;
  onToggleSection: (section: RightRailSectionId) => void;
  onChooseWindow: () => void;
  onReprobe: () => void;
  onMarkAnomaly: () => void;
  onJumpToCard: () => void;
  onManageSchedules: () => void;
  runtimeConfigMissing: boolean;
  onOpenRuntimeConfig: () => void;
};

type RailSectionProps = {
  id: RightRailSectionId;
  title: string;
  collapsed: boolean;
  summary: string;
  extra?: ReactNode;
  onToggle: () => void;
  children: ReactNode;
};

function RailSection(props: RailSectionProps): ReactNode {
  const bodyId = `rail-section-${props.id}`;
  const toggleLabel = fill(
    props.collapsed ? T.rightRail.expandSection : T.rightRail.collapseSection,
    { name: props.title },
  );
  return (
    <section className="section" data-section={props.id} data-collapsed={props.collapsed}>
      <div className="section-head">
        <h2>
          <button
            type="button"
            className="section-toggle"
            aria-expanded={!props.collapsed}
            aria-controls={bodyId}
            aria-label={toggleLabel}
            onClick={props.onToggle}
          >
            <span
              className="section-chevron"
              data-collapsed={props.collapsed}
              aria-hidden="true"
            />
            <span>{props.title}</span>
          </button>
        </h2>
        <span className="titlebar-spacer" />
        {props.extra}
      </div>
      {props.collapsed ? (
        <div className="section-summary" data-section-summary>
          {props.summary}
        </div>
      ) : (
        <div className="section-body" id={bodyId}>
          {props.children}
        </div>
      )}
    </section>
  );
}

export function RightRail(props: RightRailProps): ReactNode {
  const blocking = props.pendingAuthCount + props.pendingSideEffectCount > 0;

  if (props.collapsed) {
    return (
      <aside className="rail-right" aria-label={T.rightRail.collapsedLabel} data-collapsed="true">
        <div className="collapsed-rail">
          <Button
            variant="quiet"
            className="rail-expand"
            onClick={props.onExpand}
            ariaLabel={T.rightRail.expand}
            title={T.rightRail.expand}
          >
            <span className="rail-chevron" data-direction="left" aria-hidden="true" />
          </Button>
        </div>
      </aside>
    );
  }

  const sectionCollapsed = (id: RightRailSectionId): boolean =>
    id === 'currentRun' && blocking ? false : props.sectionsCollapsed[id];

  const connectionSummary =
    props.mode === 'work'
      ? fill(T.rightRail.summaryWorkspace, { path: props.workspacePath ?? '—' })
      : props.runtimeConfigMissing
        ? T.rightRail.summaryRuntimeMissing
        : props.capability?.binding === undefined
          ? T.rightRail.unbound
          : fill(T.rightRail.summaryBinding, { title: props.capability.binding.windowTitle });

  const phaseLabel =
    props.run === undefined
      ? undefined
      : props.run.barIndex < 0
        ? '—'
        : (T.phases[props.run.barIndex] ?? '—');
  const currentRunSummary =
    props.run === undefined
      ? T.rightRail.idle
      : fill(T.rightRail.summaryCurrentRun, {
          status: T.runStatus[props.run.status],
          phase: phaseLabel ?? '—',
        });
  const schedulesSummary =
    props.schedules.length === 0
      ? T.rightRail.noSchedules
      : fill(T.rightRail.summarySchedules, { n: props.schedules.length });
  const activitySummary =
    props.activity === undefined
      ? T.rightRail.summaryActivityEmpty
      : fill(T.rightRail.summaryActivity, {
          runs: props.activity.runs,
          succeeded: props.activity.succeeded,
        });
  const blocker =
    props.pendingSideEffectCount > 0
      ? T.runStatus.pending_side_effect
      : props.pendingAuthCount > 0
        ? fill(T.rightRail.pendingAuth, { n: props.pendingAuthCount })
        : undefined;

  return (
    <aside className="rail-right" aria-label={T.rightRail.expandedLabel} data-collapsed="false">
      <div className="rail-top">
        <div className="banner" data-severity="privacy">
          <span aria-hidden="true">▣</span>
          <span>{T.rightRail.privacy}</span>
        </div>
        <Button
          variant="quiet"
          className="rail-collapse"
          onClick={props.onCollapse}
          ariaLabel={T.rightRail.collapse}
          title={T.rightRail.collapse}
        >
          <span className="rail-chevron" data-direction="right" aria-hidden="true" />
        </Button>
      </div>

      <RailSection
        id="connection"
        title={T.rightRail.connection}
        collapsed={sectionCollapsed('connection')}
        summary={connectionSummary}
        onToggle={() => props.onToggleSection('connection')}
        extra={
          props.mode === 'work' ? (
            <Badge tone="info">{T.rightRail.workMode}</Badge>
          ) : props.capability?.binding === undefined ? (
            <Badge tone="warning">{T.rightRail.unbound}</Badge>
          ) : (
            <Badge tone="accent">{T.rightRail.bound}</Badge>
          )
        }
      >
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
      </RailSection>

      <RailSection
        id="currentRun"
        title={T.rightRail.currentRun}
        collapsed={sectionCollapsed('currentRun')}
        summary={currentRunSummary}
        onToggle={() => props.onToggleSection('currentRun')}
        extra={
          blocking ? (
            <Badge tone="danger">
              {props.pendingAuthCount > 0
                ? fill(T.rightRail.pendingAuth, { n: props.pendingAuthCount })
                : T.runStatus.pending_side_effect}
            </Badge>
          ) : null
        }
      >
        {props.run === undefined ? (
          <span>{T.rightRail.idle}</span>
        ) : (
          <>
            <div className="kv">
              <span>{T.rightRail.status}</span>
              <span>{T.runStatus[props.run.status]}</span>
            </div>
            <div className="kv">
              <span>{T.rightRail.phase}</span>
              <span>{phaseLabel}</span>
            </div>
            {blocker === undefined ? null : (
              <div className="blocker" role="alert">
                <span>{T.rightRail.blocker}</span>
                <Badge tone="danger">{blocker}</Badge>
              </div>
            )}
            {props.budget === undefined ? null : (
              <div className="kv">
                <span>{T.rightRail.budgetOverview}</span>
                <span>
                  {fill(T.rightRail.budgetSummary, {
                    steps: props.budget.snapshot.stepsUsed,
                    maxSteps: props.budget.policy.maxSteps,
                    duration: formatDuration(props.budget.snapshot.durationMs),
                  })}
                </span>
              </div>
            )}
            <button
              type="button"
              className="jump"
              data-action="jump-to-card"
              data-blocking={blocking ? 'true' : undefined}
              onClick={props.onJumpToCard}
            >
              {T.rightRail.jumpToCard}
            </button>
          </>
        )}
      </RailSection>

      <RailSection
        id="schedules"
        title={T.rightRail.schedules}
        collapsed={sectionCollapsed('schedules')}
        summary={schedulesSummary}
        onToggle={() => props.onToggleSection('schedules')}
        extra={
          <Button variant="quiet" onClick={props.onManageSchedules}>
            {T.rightRail.manage}
          </Button>
        }
      >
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
      </RailSection>

      <RailSection
        id="activity"
        title={T.rightRail.activity}
        collapsed={sectionCollapsed('activity')}
        summary={activitySummary}
        onToggle={() => props.onToggleSection('activity')}
      >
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
              <span>{T.rightRail.modelCallsTokens}</span>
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
      </RailSection>
    </aside>
  );
}
