import type { ReactNode } from 'react';
import type { RunMode } from '../../contracts/common.js';
import type { CapabilitySnapshot } from '../../contracts/ipc.js';
import { formatCost, formatDuration, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { SEVEN_PHASES, type RunCardView } from '../state/stores.js';
import { EmptyState } from './EmptyState.js';
import { FrameThumb } from './FrameThumb.js';
import { Badge, Button } from './ui.js';

export type HomeView = 'live' | 'status';

export type HomePageProps = {
  readonly mode: RunMode;
  readonly workspacePath: string | undefined;
  readonly capability: CapabilitySnapshot | undefined;
  readonly run: RunCardView | undefined;
  readonly stepLabel: string | undefined;
  readonly pendingAuthCount: number;
  readonly pendingSideEffectCount: number;
  readonly view: HomeView;
  readonly onView: (view: HomeView) => void;
  readonly onOpenWindowInfo: () => void;
  readonly onOpenLogs: () => void;
  readonly onOpenAssets: () => void;
  readonly onGoChat: () => void;
  readonly onJumpToCard: () => void;
  readonly rail: ReactNode;
  readonly logs: ReactNode;
};

/** 设备画面日志首页（0.3 首页）：绑定状态 + 大画面/状态条切换 + 日志区 + 连接/运行段。 */
export function HomePage(props: HomePageProps): ReactNode {
  const binding = props.capability?.binding;
  const pending = props.pendingAuthCount + props.pendingSideEffectCount;
  const frame = props.run?.lastFrameSha256;
  return (
    <section className="page home-page" aria-label={T.pages.home} data-page="home">
      <header className="page-head">
        <div>
          <h2>{T.home.title}</h2>
          <p>{T.home.subtitle}</p>
        </div>
        <div className="page-actions">
          <Button onClick={props.onOpenWindowInfo}>{T.titlebar.windowInfo}</Button>
          <Button variant="quiet" onClick={props.onOpenLogs}>
            {T.home.logs}
          </Button>
          <Button variant="quiet" onClick={props.onOpenAssets}>
            {T.home.assets}
          </Button>
          <Button variant="primary" onClick={props.onGoChat}>
            {T.home.goChat}
          </Button>
        </div>
      </header>

      <div className="home-grid">
        <div className="home-main">
          <div className="card home-stage" data-home-stage="true">
            <header className="card-head">
              <h3>{T.home.stageTitle}</h3>
              <span className="card-head-spacer" />
              <div
                className="segmented"
                role="group"
                aria-label={T.home.viewToggleLabel}
              >
                <button
                  type="button"
                  data-view="live"
                  data-state={props.view === 'live' ? 'on' : undefined}
                  aria-pressed={props.view === 'live'}
                  onClick={() => props.onView('live')}
                >
                  {T.home.live}
                </button>
                <button
                  type="button"
                  data-view="status"
                  data-state={props.view === 'status' ? 'on' : undefined}
                  aria-pressed={props.view === 'status'}
                  onClick={() => props.onView('status')}
                >
                  {T.home.status}
                </button>
              </div>
              {frame === undefined ? null : (
                <Badge tone="accent">{T.home.liveBadge}</Badge>
              )}
            </header>

            <div className="home-stage-body">
              <div className="home-live" hidden={props.view !== 'live'} data-home-live="true">
                {frame === undefined ? (
                  <EmptyState
                    kind="evidence"
                    title={T.home.noFrameTitle}
                    body={T.home.noFrameBody}
                  />
                ) : (
                  <div className="home-frame">
                    <FrameThumb sha256={frame} alt={T.runCard.currentFrameAlt} />
                    <span className="home-frame-live" aria-hidden="true">
                      {T.home.liveBadge}
                    </span>
                    <div className="home-frame-position" role="note">
                      <span>{T.home.framePosition}</span>
                      <code>{fill(T.home.frameHash, { hash: shortHash(frame) })}</code>
                    </div>
                  </div>
                )}
              </div>

              <div
                className="home-status-panel"
                hidden={props.view !== 'status'}
                data-home-status="true"
              >
                {props.run === undefined ? (
                  <div className="home-status-idle" role="status">
                    {T.home.statusIdle}
                  </div>
                ) : (
                  <>
                    {props.run.stream === 'reconnecting' ? (
                      <div className="banner" data-severity="warning" role="status">
                        {T.runCard.reconnecting}
                      </div>
                    ) : null}
                    <div className="kv">
                      <span>{T.rightRail.status}</span>
                      <span>
                        <Badge
                          tone={
                            props.run.status === 'failed'
                              ? 'danger'
                              : props.run.status === 'running'
                                ? 'accent'
                                : 'neutral'
                          }
                        >
                          {T.runStatus[props.run.status]}
                        </Badge>
                      </span>
                    </div>
                    <div className="kv">
                      <span>{T.rightRail.phase}</span>
                      <span>
                        {props.run.barIndex < 0
                          ? '—'
                          : (T.phases[props.run.barIndex] ?? '—')}
                      </span>
                    </div>
                    <ol className="phases" aria-label={T.home.phasesLabel}>
                      {SEVEN_PHASES.map((phase, index) => {
                        const state =
                          props.run === undefined || props.run.barIndex < 0
                            ? 'future'
                            : index < props.run.barIndex
                              ? 'done'
                              : index === props.run.barIndex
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
                    {props.run.pendingSideEffects.length > 0 ? (
                      <div className="banner" data-severity="error" role="alert">
                        {fill(T.runCard.sideEffectBlock, {
                          step: props.run.pendingSideEffects[0]?.stepId ?? '—',
                        })}
                        {T.runCard.sideEffectBlockTail}
                      </div>
                    ) : props.run.status === 'awaiting_authorization' ? (
                      <div className="banner" data-severity="warning" role="alert">
                        {T.runCard.awaitingAuthBlock}
                      </div>
                    ) : null}
                    {props.run.currentStep === undefined ? null : (
                      <div className="kv">
                        <span>{T.runCard.currentStep}</span>
                        <span>
                          {props.stepLabel ?? props.run.currentStep.stepId}
                          {' · '}
                          {fill(T.runCard.attempt, { n: props.run.currentStep.attempt })}
                          {' · '}
                          {T.sideEffect[props.run.currentStep.sideEffect]}
                        </span>
                      </div>
                    )}
                    {props.run.budget === undefined ? null : (
                      <>
                        <div className="kv">
                          <span>{T.rightRail.usageOverview}</span>
                          <span>
                            {fill(T.rightRail.usageSummary, {
                              steps: props.run.budget.stepsUsed,
                              duration: formatDuration(props.run.budget.durationMs),
                            })}
                          </span>
                        </div>
                        <div className="kv">
                          <span>
                            {T.usage.tokens} · {T.usage.cost}
                          </span>
                          <span>
                            {props.run.budget.tokensUsed} · {formatCost(props.run.budget.costUsed)}
                          </span>
                        </div>
                      </>
                    )}
                    <div className="button-row">
                      <Button variant="quiet" onClick={props.onJumpToCard}>
                        {T.home.jump}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="card home-logs" data-home-logs="true">
            <header className="card-head">
              <h3>{T.home.logsTitle}</h3>
              <span className="card-head-spacer" />
              <Button variant="quiet" onClick={props.onOpenLogs}>
                {T.home.logsOpen}
              </Button>
            </header>
            <div className="home-logs-body">{props.logs}</div>
          </div>
        </div>

        <div className="home-side">
          <div className="card home-summary" data-home-summary="true">
            <header className="card-head">
              <h3>{T.home.statusTitle}</h3>
              <span className="card-head-spacer" />
              {props.mode === 'work' ? (
                <Badge tone="info">{T.rightRail.workMode}</Badge>
              ) : binding === undefined ? (
                <Badge tone="warning">{T.rightRail.unbound}</Badge>
              ) : (
                <Badge tone="accent">{T.rightRail.bound}</Badge>
              )}
            </header>

            {pending > 0 ? (
              <div className="banner" data-severity="warning" role="status">
                <span>{T.home.pending}</span>
                <Button variant="primary" onClick={props.onJumpToCard}>
                  {T.home.jump}
                </Button>
              </div>
            ) : null}

            {props.mode === 'work' ? (
              <div className="kv">
                <span>{T.home.workspace}</span>
                <span>{props.workspacePath ?? '—'}</span>
              </div>
            ) : binding === undefined ? (
              <div className="home-unbound" role="status">
                <strong>{T.home.unboundTitle}</strong>
                <p>{T.home.unboundBody}</p>
                <Button variant="primary" onClick={props.onGoChat}>
                  {T.home.goChat}
                </Button>
              </div>
            ) : (
              <>
                <div className="kv">
                  <span>{T.home.binding}</span>
                  <span>{binding.windowTitle}</span>
                </div>
                <div className="kv">
                  <span>{T.windowPicker.clientArea}</span>
                  <span>
                    {binding.clientArea.width}×{binding.clientArea.height} · {T.windowPicker.dpi}{' '}
                    {binding.dpi}
                  </span>
                </div>
              </>
            )}
          </div>
          {props.rail}
        </div>
      </div>
    </section>
  );
}
