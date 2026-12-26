import type { SequencedRunEvent } from '../../contracts/ipc.js';
import type { RunEvent, RunReport } from '../../contracts/run.js';
import type { AuthorizationCardView, CurrentStepView, RunViewState } from './stores.js';
import { initialRunView } from './stores.js';

/**
 * `RunEvent` → 界面状态的纯归并（TRD §7.8）。
 *
 * 不变量：
 * 1. 幂等：`seq <= lastSeq` 丢弃，重放同一批不改变任何字段。
 * 2. 连续：只有 `seq === lastSeq + 1` 才应用；更大的进 `seqBuffer`，缺口期间不推进
 *    `phase`，卡片显示「最后已知状态」（TRD §7.4）。
 * 3. 批内保序：一次补齐后把缓冲里能连上的部分顺序消费。
 * 4. 终止冻结：`run.ended` 之后的事件不再改变卡片（TRD §7.5.1）。
 * 5. 无副作用：不读时钟、不发请求；时间戳一律取自事件或调用方传入。
 */

export type ApplyOutcome =
  | { kind: 'applied'; state: RunViewState; appliedSeqs: number[] }
  | { kind: 'duplicate'; state: RunViewState }
  | { kind: 'buffered'; state: RunViewState; missingFrom: number }
  | { kind: 'frozen'; state: RunViewState }
  | { kind: 'rebuild_requested'; state: RunViewState; missingFrom: number };

/** 缓冲上限：超过即认定缺口无法补齐，改走 `run:snapshot` 全量重建。 */
export const MAX_BUFFERED_EVENTS = 256;

/** 七步进度条下标；子状态保留最后一次主阶段位置，`Idle` 为 -1。 */
function phaseIndexOf(state: RunEvent['state'], current: number): number {
  switch (state) {
    case 'Idle':
      return -1;
    case 'Probing':
      return 0;
    case 'Observing':
      return 1;
    case 'Deciding':
      return 2;
    case 'Guarding':
      return 3;
    case 'Acting':
      return 4;
    case 'Verifying':
      return 5;
    case 'Done':
    case 'Failed':
    case 'Aborted':
    case 'BudgetExhausted':
      return 6;
    case 'Paused':
    case 'AwaitingAuthorization':
    case 'CorrectionPending':
    case 'PendingSideEffectConfirmation':
      return current;
  }
}

/** 运行结束、版本变化或动作摘要不匹配 → 待确认授权卡置为失效只读。 */
function invalidatePending(
  state: RunViewState,
  reason: AuthorizationCardView['invalidReason'],
): RunViewState {
  let changed = false;
  const cards: Record<string, AuthorizationCardView> = { ...state.authorizationCards };
  for (const [authId, card] of Object.entries(state.authorizationCards)) {
    if (card.status !== 'pending') continue;
    cards[authId] = { ...card, status: 'invalid', invalidReason: reason };
    changed = true;
  }
  if (!changed) return state;
  return {
    ...state,
    authorizationCards: cards,
    pendingAuthIds: state.pendingAuthIds.filter((id) => cards[id]?.status === 'pending'),
  };
}

/** 当前步骤行：只覆盖本事件携带的字段，其余沿用上一次决策。 */
function withStep(
  step: CurrentStepView | undefined,
  patch: Partial<CurrentStepView> & { stepId: string },
): CurrentStepView {
  return {
    stepId: patch.stepId,
    actionKind: patch.actionKind ?? step?.actionKind,
    attempt: patch.attempt ?? step?.attempt ?? 0,
    sideEffect: patch.sideEffect ?? step?.sideEffect ?? 'readOnly',
    dispatched: patch.dispatched ?? step?.dispatched ?? false,
  };
}

/** 单事件归并主体。调用方保证 seq 连续、状态未冻结。 */
function applyOne(state: RunViewState, seq: number, event: RunEvent): RunViewState {
  let next: RunViewState = {
    ...state,
    lastSeq: seq,
    lastEventAt: event.timestamp,
    pendingAuthIds: [...state.pendingAuthIds],
    pendingSideEffects: [...state.pendingSideEffects],
    authorizationCards: { ...state.authorizationCards },
    counters: { ...state.counters },
  };

  if (event.type !== 'worker.updated' && event.state !== next.phase) {
    next.phase = event.state;
    next.barIndex = phaseIndexOf(event.state, next.barIndex);
  }

  switch (event.type) {
    case 'run.started':
      next.mode = event.mode;
      next.workflowRef = event.workflowRef;
      next.workspaceRoot = event.workspace?.root;
      next.startedAt = event.timestamp;
      // checkpoint 重建的新分段：记住续接点并收起恢复卡；之后的事件只属于新分段。
      next.resumedFrom = event.resumedFrom;
      next.recovery = undefined;
      break;

    case 'run.state':
    case 'workspace.ready':
    case 'probe.completed':
      break;

    case 'context.assembled':
      next.context = {
        totalTokens: event.totalTokens,
        contextWindowTokens: event.contextWindowTokens,
        compressed: event.compressed,
        degraded: event.degraded,
      };
      break;

    case 'observe.completed':
      next.lastFrameSha256 = event.frameRef?.sha256;
      break;

    case 'decision.ready':
      next.counters.decisions += 1;
      next.currentStep = withStep(next.currentStep, {
        stepId: event.stepId,
        actionKind: event.action.kind,
        sideEffect: event.action.sideEffect,
        dispatched: false,
      });
      break;

    case 'guard.rejected':
      next.counters.guardRejections += 1;
      break;

    case 'authorization.required': {
      const existing = next.authorizationCards[event.authId];
      // A receipt already settled this card; a late duplicate event must not
      // reset it to pending. A duplicate without a prompt keeps the original.
      if (existing !== undefined && existing.status !== 'pending') break;
      if (!next.pendingAuthIds.includes(event.authId)) {
        next.pendingAuthIds = [...next.pendingAuthIds, event.authId];
      }
      next.authorizationCards = {
        ...next.authorizationCards,
        [event.authId]: {
          authId: event.authId,
          runId: event.runId,
          stepId: event.stepId,
          actionDigest: event.actionDigest,
          sideEffect: event.sideEffect,
          workflowVersion: event.workflowVersion,
          ...(event.prompt === undefined
            ? existing?.prompt === undefined
              ? {}
              : { prompt: existing.prompt }
            : { prompt: event.prompt }),
          status: 'pending',
          issuedAt: event.timestamp,
          recordedAt: undefined,
          invalidReason: undefined,
        },
      };
      break;
    }

    case 'action.dispatched':
      next.counters.dispatches += 1;
      next.currentStep = withStep(next.currentStep, {
        stepId: event.stepId,
        sideEffect: event.sideEffect,
        dispatched: true,
      });
      break;

    case 'verify.completed':
      next.currentStep = withStep(next.currentStep, {
        stepId: event.stepId,
        attempt: event.attempt,
      });
      if (!event.passed) next.counters.verifyFailures += 1;
      break;

    case 'no_progress.detected':
      next.noProgress = {
        windowStepCount: event.windowStepCount,
        repeatedActionCount: event.repeatedActionCount,
        at: event.timestamp,
      };
      break;

    case 'side_effect.interrupted': {
      const pending = event.pendingSideEffect;
      if (pending === undefined) {
        // Boundary A/B or a reversible boundary C interrupt: no pending effect,
        // only the step's interrupted status is recorded.
        next.currentStep = withStep(next.currentStep, {
          stepId: event.stepId,
          dispatched: false,
        });
        break;
      }
      const index = next.pendingSideEffects.findIndex(
        (entry) => entry.stepId === pending.stepId && entry.actionDigest === pending.actionDigest,
      );
      if (index === -1) {
        next.pendingSideEffects = [...next.pendingSideEffects, pending];
      } else {
        const merged = [...next.pendingSideEffects];
        merged[index] = pending;
        next.pendingSideEffects = merged;
      }
      next.currentStep = withStep(next.currentStep, {
        stepId: event.stepId,
        sideEffect: pending.sideEffect,
        dispatched: true,
      });
      break;
    }

    case 'checkpoint.written':
      next.lastCheckpointSeq = event.seq;
      next.budget = event.budget;
      break;

    case 'model.called':
      next.counters.modelCalls += 1;
      break;

    case 'budget.updated':
      next.budget = {
        stepsUsed: event.stepsUsed,
        durationMs: event.durationMs,
        tokensUsed: event.tokensUsed,
        costUsed: event.costUsed,
      };
      break;

    case 'worker.updated':
      next.workers = {
        ...(next.workers ?? {}),
        [event.worker.agentId]: event.worker,
      };
      break;

    case 'run.ended':
      next.terminal = {
        state: event.terminal,
        errorCode: event.errorCode,
        reason: event.reason,
        reportRef: event.reportRef?.reportId,
      };
      next = invalidatePending(next, 'run_ended');
      next.stream = 'live';
      break;
  }

  return next;
}

/** 缓冲里已连续的部分依次应用，直到再次出现缺口。 */
function drainBuffer(state: RunViewState): { state: RunViewState; appliedSeqs: number[] } {
  let current = state;
  const appliedSeqs: number[] = [];
  for (;;) {
    const buffered = current.seqBuffer.get(current.lastSeq + 1);
    if (buffered === undefined) break;
    const seqBuffer = new Map(current.seqBuffer);
    seqBuffer.delete(buffered.seq);
    current = applyOne({ ...current, seqBuffer }, buffered.seq, buffered.event);
    appliedSeqs.push(buffered.seq);
  }
  return { state: current, appliedSeqs };
}

/**
 * 单事件入口。
 *
 * - `seq <= lastSeq`：重复，原样返回。
 * - `seq === lastSeq + 1`：应用并消费缓冲。
 * - `seq > lastSeq + 1`：进缓冲并报缺口；超过上限改报 `rebuild_requested`。
 * - 已终止：冻结（`run.ended` 重复到达时仍按重复处理）。
 */
export function applyRunEvent(state: RunViewState, entry: SequencedRunEvent): ApplyOutcome {
  const { seq, event } = entry;

  if (seq <= state.lastSeq) return { kind: 'duplicate', state };
  if (state.terminal !== undefined) return { kind: 'frozen', state };

  if (seq > state.lastSeq + 1) {
    const missingFrom = state.lastSeq + 1;
    const seqBuffer = new Map(state.seqBuffer);
    if (!seqBuffer.has(seq)) seqBuffer.set(seq, entry);
    if (seqBuffer.size > MAX_BUFFERED_EVENTS) {
      return {
        kind: 'rebuild_requested',
        state: {
          ...state,
          seqBuffer,
          gapSinceSeq: state.gapSinceSeq ?? missingFrom,
          rebuildRequested: true,
          stream: 'reconnecting',
        },
        missingFrom,
      };
    }
    return {
      kind: 'buffered',
      state: {
        ...state,
        seqBuffer,
        gapSinceSeq: state.gapSinceSeq ?? missingFrom,
      },
      missingFrom,
    };
  }

  const drained = drainBuffer({
    ...applyOne(state, seq, event),
    seqBuffer: new Map(state.seqBuffer),
  });
  return {
    kind: 'applied',
    state: {
      ...drained.state,
      gapSinceSeq: undefined,
      rebuildRequested: false,
      stream: 'live',
    },
    appliedSeqs: [seq, ...drained.appliedSeqs],
  };
}

/** 按序应用一批事件（重叠批次安全：重复项走 `duplicate`）。 */
export function applyRunEvents(
  state: RunViewState,
  entries: readonly SequencedRunEvent[],
): { state: RunViewState; outcomes: ApplyOutcome[] } {
  let current = state;
  const outcomes: ApplyOutcome[] = [];
  for (const entry of entries) {
    const outcome = applyRunEvent(current, entry);
    current = outcome.state;
    outcomes.push(outcome);
  }
  return { state: current, outcomes };
}

/**
 * `run:snapshot` 全量重建（TRD §7.8）：以报告与 `recent` 为准，卡片按 `runId` 原位替换。
 * 报告给出终态与待确认副作用，`recent` 负责补齐步骤、用量与授权卡。
 */
export function rebuildRunView(
  state: RunViewState,
  report: RunReport,
  recent: readonly SequencedRunEvent[],
): RunViewState {
  const seeded: RunViewState = {
    ...initialRunView(state.runId),
    mode: report.mode,
    workflowRef: report.workflowRef,
    startedAt: report.startedAt,
    budget: report.budget,
    pendingSideEffects: [...report.pendingSideEffects],
    terminal:
      report.terminal === undefined
        ? undefined
        : {
            state: report.terminal,
            errorCode: report.errorCode,
            reason: report.terminalReason,
            reportRef: report.traceRef.traceId,
          },
  };
  const { state: replayed } = applyRunEvents(seeded, recent);
  return {
    ...replayed,
    // 快照的 lastSeq 是权威水位：报告与 recent 可能比它旧。
    lastSeq: Math.max(replayed.lastSeq, state.lastSeq),
    seqBuffer: new Map(),
    gapSinceSeq: undefined,
    rebuildRequested: false,
    stream: 'live',
    pendingSideEffects: [...report.pendingSideEffects],
  };
}
