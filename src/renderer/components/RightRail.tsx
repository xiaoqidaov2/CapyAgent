import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import type { ActivitySummary, CapabilitySnapshot, ModelChoiceView, ScheduleSummary } from '../../contracts/ipc.js';
import type { ErrorCode } from '../../contracts/errors.js';
import { errorText, fill, T } from '../i18n/zh-CN.js';
import { formatClock, formatCost, formatDuration } from '../format.js';
import {
  discoveryReasonLabel,
  factSourceLabel,
  modelContextLabel,
  modelOutputLabel,
} from '../state/runtime-config.js';
import type {
  RightRailSectionCollapse,
  RightRailSectionId,
  RunCardView,
} from '../state/stores.js';
import type { RunCardModelContext } from './RunCard.js';
import { Badge, Button } from './ui.js';

/**
 * 右栏（设计规范 §3.3）：隐私提示 + 四段可折叠。
 *
 * 状态常驻、不打断对话；默认展开连接与当前运行，折叠定时任务与活动。
 * 当前运行只保留状态、阶段、最重要阻塞、用量概览和定位卡片动作；详细步骤与
 * 用量明细由中栏运行卡承载。阻塞时当前运行强制展开并显示危险动作。
 */
export type RightRailProps = {
  collapsed: boolean;
  sectionsCollapsed: Readonly<RightRailSectionCollapse>;
  mode: RunMode;
  /** Chosen work folder; the connection section shows it instead of a window. */
  workspacePath: string | undefined;
  capability: CapabilitySnapshot | undefined;
  run: RunCardView | undefined;
  /** T09 model/context facts when the host has selected a model. */
  modelContext?: RunCardModelContext | undefined;
  /** T15 discovered/configured model facts; displayed separately from run facts. */
  modelFacts?: readonly ModelChoiceView[] | undefined;
  selectedModelId?: string | undefined;
  modelReasons?: readonly string[] | undefined;
  onOpenOnboarding?: (() => void) | undefined;
  schedules: readonly ScheduleSummary[];
  activity: ActivitySummary | undefined;
  probing: boolean;
  pendingAuthCount: number;
  pendingSideEffectCount: number;
  onExpand: () => void;
  onCollapse: () => void;
  onToggleSection: (section: RightRailSectionId) => void;
  onOpenWindowInfo: () => void;
  onReprobe: () => void;
  onMarkAnomaly: () => void;
  onJumpToCard: () => void;
  onManageSchedules: () => void;
  scheduleError?: string | undefined;
  activityError?: string | undefined;
  runtimeConfigMissing: boolean;
  onOpenRuntimeConfig: () => void;
  /** 0.3 页面内嵌：不渲染折叠条与隐私条，只输出分区内容。 */
  embedded?: boolean | undefined;
  /** 只显示指定分区（0.3 首页/数据页拆分归属）；缺省显示全部四段。 */
  only?: readonly RightRailSectionId[] | undefined;
};

type RailSectionProps = {
  id: RightRailSectionId;
  title: string;
  collapsed: boolean;
  summary: string;
  error?: string | undefined;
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
          {props.error === undefined ? null : <span role="alert">{props.error}</span>}
          {props.error !== undefined && props.summary.length > 0 ? ' · ' : null}
          {props.summary}
        </div>
      ) : (
        <div className="section-body" id={bodyId}>
          {props.error === undefined ? null : (
            <div className="blocker" role="alert">
              {props.error}
            </div>
          )}
          {props.children}
        </div>
      )}
    </section>
  );
}

export function RightRail(props: RightRailProps): ReactNode {
  const blocking = props.pendingAuthCount + props.pendingSideEffectCount > 0;

  if (props.collapsed && props.embedded !== true) {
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
      ? props.scheduleError === undefined
        ? T.rightRail.noSchedules
        : ''
      : fill(T.rightRail.summarySchedules, { n: props.schedules.length });
  const activitySummary =
    props.activity === undefined
      ? props.activityError === undefined
        ? T.rightRail.summaryActivityEmpty
        : ''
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
  const runContext = props.run?.context;
  const contextWindow =
    runContext?.contextWindowTokens ?? props.modelContext?.contextWindowTokens;
  const contextTotal = runContext?.totalTokens;
  const contextRemaining =
    contextTotal !== undefined && contextWindow !== undefined
      ? Math.max(0, contextWindow - contextTotal)
      : undefined;
  const actualInput = props.modelContext?.actualInputTokens;
  const contextSource = props.modelContext?.contextSource;
   const limitNotice =
    props.modelContext?.limitNotice ??
    (contextSource === 'conservative' ? T.context.conservativeNotice : undefined);
  const selectedModelFacts =
    props.selectedModelId === undefined
      ? undefined
      : props.modelFacts?.find((choice) => choice.id === props.selectedModelId);
  const modelFactsLine =
    selectedModelFacts === undefined
      ? undefined
      : `${modelContextLabel(selectedModelFacts)} · ${modelOutputLabel(selectedModelFacts)} · ${fill(
          T.context.source,
          { source: factSourceLabel(selectedModelFacts.contextWindow.source) },
        )}`;

  return (
    <aside
      className={props.embedded === true ? 'rail-right rail-embedded' : 'rail-right'}
      aria-label={T.rightRail.expandedLabel}
      data-collapsed="false"
    >
      {props.embedded === true ? null : (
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
      )}

      {props.only === undefined || props.only.includes('connection') ? (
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
        {selectedModelFacts === undefined ? null : (
          <div className="kv" data-rail-model-facts="true">
            <span>{T.rightRail.model}</span>
            <span>
              {selectedModelFacts.id}
              {modelFactsLine === undefined ? null : (
                <>
                  <br />
                  <span className="field-hint">{modelFactsLine}</span>
                </>
              )}
            </span>
          </div>
        )}
        {props.modelReasons === undefined || props.modelReasons.length === 0 ? null : (
          <p className="field-hint" data-rail-model-reasons="true">
            {props.modelReasons.map(discoveryReasonLabel).join(' · ')}
          </p>
        )}
        {props.onOpenOnboarding === undefined ? null : (
          <Button variant="quiet" onClick={props.onOpenOnboarding}>
            {T.onboarding.rerun}
          </Button>
        )}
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
              <Button variant="quiet" aria-haspopup="dialog" onClick={props.onOpenWindowInfo}>
                {T.titlebar.windowInfo}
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
      ) : null}

      {props.only === undefined || props.only.includes('currentRun') ? (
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
            {props.run.budget === undefined ? null : (
              <div className="kv">
                <span>{T.rightRail.usageOverview}</span>
                <span>
                  {fill(T.rightRail.usageSummary, {
                    steps: props.run.budget.stepsUsed,
                    duration: formatDuration(props.run.budget.durationMs),
                  })}
                </span>
              </div>
            )}
            {runContext === undefined && props.modelContext === undefined ? null : (
              <div className="kv" data-context-summary="true">
                <span>{T.context.label}</span>
                <span>
                  {contextWindow === undefined ? (
                    T.context.contextUnknown
                  ) : contextTotal === undefined ? (
                    fill(T.context.window, { n: contextWindow })
                  ) : (
                    <>
                      {`${contextTotal} / ${contextWindow}`}
                      {' · '}
                      {fill(T.context.remaining, { n: contextRemaining ?? 0 })}
                    </>
                  )}
                  {contextTotal !== undefined ? (
                    <>
                      {' · '}
                      {actualInput === null || actualInput === undefined
                        ? T.context.actualUnknown
                        : fill(T.context.actual, { n: actualInput })}
                    </>
                  ) : null}
                  {props.modelContext?.maxOutputTokens === undefined ? null : (
                    <>
                      {' · '}
                      {fill(T.context.maxOutput, { n: props.modelContext.maxOutputTokens })}
                    </>
                  )}
                  {' · '}
                  {fill(T.context.source, {
                    source: factSourceLabel(
                      contextSource === 'conservative'
                        ? 'unknown'
                        : (contextSource ?? 'unknown'),
                    ),
                  })}
                  {limitNotice === undefined ? '' : ` · ${limitNotice}`}
                  {runContext?.degraded === true
                    ? ` · ${T.context.degraded}`
                    : runContext?.compressed === true
                      ? ` · ${T.context.compressed}`
                      : ''}
                  {(props.modelContext?.compressionEvents ?? 0) > 0
                    ? ` · ${fill(T.context.compressionEvents, {
                        n: props.modelContext?.compressionEvents ?? 0,
                      })}`
                    : ''}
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
      ) : null}

      {props.only === undefined || props.only.includes('schedules') ? (
      <RailSection
        id="schedules"
        title={T.rightRail.schedules}
        collapsed={sectionCollapsed('schedules')}
        summary={schedulesSummary}
        error={props.scheduleError}
        onToggle={() => props.onToggleSection('schedules')}
        extra={
          <Button variant="quiet" onClick={props.onManageSchedules}>
            {T.rightRail.manage}
          </Button>
        }
      >
        {props.schedules.length === 0 ? (
          props.scheduleError === undefined ? <span>{T.rightRail.noSchedules}</span> : null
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
      ) : null}

      {props.only === undefined || props.only.includes('activity') ? (
      <RailSection
        id="activity"
        title={T.rightRail.activity}
        collapsed={sectionCollapsed('activity')}
        summary={activitySummary}
        error={props.activityError}
        onToggle={() => props.onToggleSection('activity')}
      >
        {props.activity === undefined ? (
          props.activityError === undefined ? <span>{T.rightRail.idle}</span> : null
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
              <span>{T.usage.cost}</span>
              <span>
                {formatCost(props.activity.costUsd)}
              </span>
            </div>
          </>
        )}
      </RailSection>
      ) : null}
    </aside>
  );
}
