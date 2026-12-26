import type { ReactNode, RefObject } from 'react';
import type {
  CandidateView,
  ConversationItem,
  SessionSummary,
} from '../../contracts/ipc.js';
import type { RunMode } from '../../contracts/common.js';
import { fill, T } from '../i18n/zh-CN.js';
import { formatClock } from '../format.js';
import type { CandidateCardView, RunViewState } from '../state/stores.js';
import { CandidateCard } from './CandidateCard.js';
import { RunCard } from './RunCard.js';
import { ConfirmCard } from './ConfirmCard.js';
import type { GuiActions } from './actions.js';
import { Badge, BrandMark, Button } from './ui.js';

/**
 * 对话流（TRD §7.4）：按 `ConversationItem` 顺序渲染，卡片按 `cardRef` 原位更新。
 *
 * 卡片本身不持有状态：运行卡与危险卡从 `runStore` 取，Candidate 卡从 `candidateStore`
 * 取。同一次运行只插入一张运行卡，后续事件只替换该卡内容。
 */
export type ConversationProps = {
  items: readonly ConversationItem[];
  runs: Readonly<Record<string, RunViewState>>;
  candidates: Readonly<Record<string, CandidateCardView>>;
  candidateViews: Readonly<Record<string, CandidateView>>;
  actions: GuiActions;
  expandedCards: Readonly<Record<string, boolean>>;
  empty: boolean;
  unbound: boolean;
  mode: RunMode;
  streamNotice: string | undefined;
  /** 缺少 gui-runtime.json：空态给出可操作的配置入口。 */
  runtimeConfigMissing: boolean;
  onOpenRuntimeConfig: () => void;
  /** 对话流滚动容器；右栏定位卡片时用它查找目标。 */
  flowRef?: RefObject<HTMLDivElement | null>;
  /** 空态重新进入首次使用向导（0.3 指向模型接入页）。 */
  onOpenOnboarding?: (() => void) | undefined;
  /** 空态示例句：点一下填进输入框，不自动发送。 */
  onUseExample?: ((text: string) => void) | undefined;
  /** 还没有可用模型：给出模型接入引导，不拦聊天页打开。 */
  modelMissing?: boolean | undefined;
};

export function Conversation(props: ConversationProps): ReactNode {
  if (props.empty) {
    return (
      <div className="flow" data-empty="true" ref={props.flowRef}>
        <div className="empty-state">
          <BrandMark size={88} mascot />
          <h2>{T.empty.title}</h2>
          <p>{T.empty.body}</p>
          <div className="empty-examples">
            <span className="empty-examples-title">{T.empty.examplesTitle}</span>
            <div className="empty-example-list">
              {[T.empty.exampleHello, T.empty.exampleBind, T.empty.exampleUnbind].map(
                (example) => (
                  <button
                    key={example}
                    type="button"
                    className="empty-example"
                    onClick={() => props.onUseExample?.(example)}
                  >
                    {example}
                  </button>
                ),
              )}
            </div>
          </div>
          {props.unbound ? (
            <div className="banner" data-severity="warning" role="status">
              {T.empty.unbound}
            </div>
          ) : null}
          {props.mode === 'work' ? (
            <p className="empty-hint">{T.empty.work}</p>
          ) : null}
          {props.runtimeConfigMissing ? (
            <div className="banner" data-severity="warning" role="status">
              <b>{T.runtimeConfig.missingTitle}</b>
              <span>{T.runtimeConfig.missingBody}</span>
              <Button variant="primary" onClick={props.onOpenRuntimeConfig}>
                {T.runtimeConfig.entry}
              </Button>
            </div>
          ) : null}
          {props.modelMissing === true && props.onOpenOnboarding !== undefined ? (
            <div className="banner" data-severity="warning" role="status">
              <span>{T.empty.modelMissing}</span>
              <Button variant="primary" onClick={props.onOpenOnboarding}>
                {T.empty.goModel}
              </Button>
            </div>
          ) : props.onOpenOnboarding === undefined ? null : (
            <Button variant="quiet" onClick={props.onOpenOnboarding}>
              {T.empty.goModel}
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flow" ref={props.flowRef}>
      {props.streamNotice === undefined ? null : (
        <div className="banner" data-severity="warning" role="status">
          {props.streamNotice}
        </div>
      )}
      {props.items.map((item) => (
        <Item key={item.itemId} item={item} {...props} />
      ))}
    </div>
  );
}

function Item(props: ConversationProps & { item: ConversationItem }): ReactNode {
  const { item } = props;
  switch (item.kind) {
    case 'user_goal':
      return (
        <div className="bubble-user" data-item="user_goal">
          {item.text}
        </div>
      );
    case 'user_correction':
      return (
        <div className="bubble-user" data-item="user_correction">
          {item.text}
        </div>
      );
    case 'agent_progress':
      return (
        <div className="progress-group" data-item="agent_progress" data-run={item.runId}>
          {item.lines.map((line) => (
            <div className="progress-line" key={`${line.at}:${line.text}`}>
              <time>{formatClock(line.at)}</time>
              <div>
                <div>{line.text}</div>
                {line.modelReason === undefined ? null : (
                  <div className="progress-reason">模型理由：{line.modelReason}</div>
                )}
              </div>
            </div>
          ))}
        </div>
      );
    case 'agent_conclusion':
      return (
        <div className="conclusion" data-item="agent_conclusion">
          <Badge tone={item.terminal === 'Done' ? 'accent' : 'danger'}>
            {T.terminal[item.terminal]}
          </Badge>
          <span>{item.summary}</span>
        </div>
      );
    case 'system_notice':
      return (
        <div className="banner" data-severity={item.severity} role="status">
          {item.text}
        </div>
      );
    case 'card':
      return <CardItem {...props} cardRef={item.cardRef} />;
    default:
      return null;
  }
}

function CardItem(
  props: ConversationProps & {
    cardRef: { cardType: 'run' | 'candidate' | 'authorization'; id: string };
  },
): ReactNode {
  const { cardRef } = props;

  if (cardRef.cardType === 'run') {
    const run = props.runs[cardRef.id];
    if (run === undefined) return null;
    const card = props.actions.deriveRun(run);
    return (
      <RunCard
        view={card}
        stepLabel={run.currentStep === undefined ? undefined : props.actions.stepLabel(run.currentStep.stepId)}
        expanded={props.expandedCards[cardRef.id] === true}
        onToggleEvidence={() => props.actions.toggleCard(cardRef.id)}
        onStop={() => props.actions.stopRun(cardRef.id)}
        onPause={() => props.actions.pauseRun(cardRef.id)}
        onResume={() => props.actions.resumeRun(cardRef.id)}
        onRebuild={() => props.actions.rebuildRun(cardRef.id)}
        onInterrupt={() => props.actions.requestInterrupt(cardRef.id)}
        onCancelWorker={(agentId) => props.actions.cancelWorker?.(cardRef.id, agentId)}
      />
    );
  }

  if (cardRef.cardType === 'candidate') {
    const view = props.candidates[cardRef.id];
    const raw = props.candidateViews[cardRef.id];
    if (view === undefined) return null;
    return (
      <CandidateCard
        view={view}
        versionFrom={raw?.candidate.candidateType === 'workflow' ? raw.candidate.baseRef?.version : undefined}
        versionTo={raw?.candidate.candidateType === 'workflow' ? raw.candidate.proposed.version : undefined}
        dangerStepCount={props.actions.dangerStepsOf(cardRef.id)}
        ops={raw?.candidate.candidateType === 'workflow' ? raw.candidate.diff : []}
        expanded={props.expandedCards[cardRef.id] === true}
        onToggleExpanded={() => props.actions.toggleCard(cardRef.id)}
        onPublish={() => props.actions.publishCandidate(cardRef.id)}
        onEdit={() => props.actions.requestEditCandidate(cardRef.id)}
        onReject={() => props.actions.rejectCandidate(cardRef.id)}
      />
    );
  }

  const auth = props.actions.authorizationCard(cardRef.id);
  if (auth === undefined) return null;
  const authRun = props.runs[auth.runId];
  return (
    <ConfirmCard
      view={auth}
      actionLabel={props.actions.authorizationActionLabel(cardRef.id)}
      anchorLabel={props.actions.authorizationAnchorLabel(cardRef.id)}
      riskRule={T.confirmCard.riskRule}
      blockingRun={auth.status === 'pending'}
      onApprove={() => {
        void props.actions
          .respondAuthorization(cardRef.id, 'approve_once')
          .catch(() => undefined);
      }}
      onDeny={() => {
        void props.actions.respondAuthorization(cardRef.id, 'deny').catch(() => undefined);
      }}
      evidence={authRun?.evidence}
      evidenceLoading={authRun?.evidenceLoading === true}
      evidenceError={authRun?.evidenceError}
      evidenceExpanded={props.expandedCards[`auth-evidence:${cardRef.id}`] === true}
      onToggleEvidence={() => props.actions.toggleAuthorizationEvidence(cardRef.id)}
      {...(auth.prompt === undefined
        ? {}
        : {
            prompt: auth.prompt,
            onRespond: (decision, rulePreview) =>
              props.actions.respondAuthorization(cardRef.id, decision, rulePreview),
          })}
    />
  );
}

/** 会话标题行：目标全文 + 模式 + 轮次（设计规范 §3.2）。 */
export function sessionHeading(session: SessionSummary | undefined, round: number): string {
  if (session === undefined) return T.empty.title;
  return `${session.title} · ${fill('第 {n} 轮', { n: round })}`;
}

/**
 * 轮次来自会话数据：`StoredSession.items` 每开一轮就写入一条 `user_goal`
 * （`core/session/work-session.ts`），因此按目标条目计数即为真实轮次。空会话按第 1 轮。
 */
export function roundOfSession(items: readonly ConversationItem[]): number {
  let rounds = 0;
  for (const item of items) {
    if (item.kind === 'user_goal') rounds += 1;
  }
  return Math.max(1, rounds);
}

export type ModeOf = RunMode;
