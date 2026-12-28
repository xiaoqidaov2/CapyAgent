import type { EffectDecision } from '../../contracts/effect.js';
import type {
  CandidateView,
  CapabilityEvent,
  ConversationItem,
  RunEventBatch,
  RunEvidenceStep,
  RunSnapshot,
  SessionView,
} from '../../contracts/ipc.js';
import type { ActionDescriptor } from './action-labels.js';
import { recordActionLabel } from './action-labels.js';
import { applyRunEvent, rebuildRunView } from './apply-run-event.js';
import {
  applyAuthReceipt,
  applyCandidateEditResult,
  applyCapabilityEvent,
  applyPublishedReceipt,
  applyRejectedReceipt,
  type CandidateCardView,
  deriveCandidateCard,
  type GuiState,
  initialGuiState,
  initialRunView,
  mergeSessions,
  type RightRailSectionId,
  type RunRecoveryBlockedReason,
  type RunRecoveryView,
  type RunViewState,
  setCurrentSession,
  upsertCandidateCard,
} from './stores.js';

/**
 * GUI 应用状态与归并（TRD §7.8）：所有跨窗口事实来自 IPC，归并全部是纯函数。
 *
 * 组件不写状态机：事件先经 `applyRunEvent` 折叠成 `RunViewState`，卡片再经 `derive*`
 * 投影。这里只负责「IPC 载荷 → store」，不做任何视觉判断，因此可以脱离浏览器测试。
 */

export type GuiDialog =
  | { kind: 'publish'; candidateId: string }
  | { kind: 'edit'; candidateId: string }
  | { kind: 'reject'; candidateId: string }
  | { kind: 'interrupt'; runId: string };

export type GuiAppState = {
  gui: GuiState;
  /** 候选原始视图：卡片投影之外还需要 diff、版本链与危险步骤数。 */
  candidateViews: Readonly<Record<string, CandidateView>>;
  /** 步骤 → 动作描述（危险卡与运行卡的摘要文案）。 */
  actionLabels: Readonly<Record<string, ActionDescriptor>>;
  expanded: Readonly<Record<string, boolean>>;
  dialog: GuiDialog | undefined;
  streamNotice: string | undefined;
  /** 事件缺口无法补齐：App 收到后调用 `run:snapshot` 全量重建。 */
  snapshotRequested: string | undefined;
  ready: boolean;
};

export function initialAppState(): GuiAppState {
  return {
    gui: initialGuiState(),
    candidateViews: {},
    actionLabels: {},
    expanded: {},
    dialog: undefined,
    streamNotice: undefined,
    snapshotRequested: undefined,
    ready: false,
  };
}

/** `session:open` 结果 → 会话、对话项、运行摘要与候选。 */
export function applySessionView(state: GuiAppState, view: SessionView): GuiAppState {
  let items: ConversationItem[] = [...view.items];
  const runs: Record<string, RunViewState> = { ...state.gui.run.runs };
  const candidates: Record<string, CandidateCardView> = { ...state.gui.candidate.cards };
  const candidateViews: Record<string, CandidateView> = { ...state.candidateViews };
  let actionLabels: Record<string, ActionDescriptor> = { ...state.actionLabels };

  const active = view.activeRun;
  // session:open 的快照可能比已收到的最后一批事件旧，不能把终态回滚为运行中。
  if (active !== undefined && (runs[active.report.runId]?.lastSeq ?? -1) < active.lastSeq) {
    const rebuilt = rebuildRunView(
      initialRunView(active.report.runId),
      active.report,
      active.recent,
    );
    runs[active.report.runId] = rebuilt;
    for (const entry of active.recent) {
      actionLabels = { ...recordActionLabel(actionLabels, entry.event) };
    }
  }

  // 进程重启后没有活跃快照：已完成的 run 用摘要重建只读卡（Issue #82）；
  // 带 `recovery` 的未终止运行仍走 #62 的可重建卡，两者互斥。
  for (const summary of view.runs) {
    if (runs[summary.runId] !== undefined) continue;
    if (summary.terminal !== undefined) {
      runs[summary.runId] = {
        ...initialRunView(summary.runId),
        mode: summary.mode,
        startedAt: summary.startedAt,
        phase: summary.terminal,
        barIndex: 6,
        budget: summary.budget,
        terminal: {
          state: summary.terminal,
          errorCode: summary.errorCode,
          reason: summary.terminalReason,
          reportRef: summary.reportRef,
        },
      };
      continue;
    }
    if (summary.recovery === undefined) continue;
    const recovery: RunRecoveryView = {
      available: summary.recovery.available,
      resumedFrom: summary.recovery.resumedFrom,
      workflowRef: summary.recovery.workflowRef,
      pendingSideEffects: [...summary.recovery.pendingSideEffects],
      blockedReason: summary.recovery.blockedReason,
      blockedDetail: undefined,
      rebuilding: false,
    };
    runs[summary.runId] = {
      ...initialRunView(summary.runId),
      mode: summary.mode,
      workflowRef: recovery.workflowRef,
      startedAt: summary.startedAt,
      recovery,
    };
  }

  // 对话流最后一张运行卡决定用量和待授权。补出的旧卡应在当前卡之前，
  // 即使缓存已包含该运行，重新打开会话仍须补齐它的卡片。
  const currentId = active?.report.runId ?? view.session.lastRun?.runId;
  const present = new Set<string>();
  let currentIndex = items.length;
  for (const [index, item] of items.entries()) {
    if (item.kind !== 'card' || item.cardRef.cardType !== 'run') continue;
    present.add(item.cardRef.id);
    if (item.cardRef.id === currentId) currentIndex = index;
  }
  for (const { runId } of view.runs) {
    if (runId === currentId || present.has(runId) || runs[runId] === undefined) continue;
    items.splice(currentIndex++, 0, {
      kind: 'card',
      itemId: `card-run-${runId}`,
      cardRef: { cardType: 'run', id: runId },
    });
    present.add(runId);
  }
  if (currentId !== undefined && runs[currentId] !== undefined) {
    if (!present.has(currentId)) {
      items.push({
        kind: 'card',
        itemId: `card-run-${currentId}`,
        cardRef: { cardType: 'run', id: currentId },
      });
    }
    items = withAuthorizationCards(items, runs[currentId]);
  }

  for (const candidate of view.candidates) {
    candidates[candidate.candidate.candidateId] = deriveCandidateCard(candidate);
    candidateViews[candidate.candidate.candidateId] = candidate;
    if (
      !items.some(
        (item) =>
          item.kind === 'card' &&
          item.cardRef.cardType === 'candidate' &&
          item.cardRef.id === candidate.candidate.candidateId,
      )
    ) {
      items = [
        ...items,
        {
          kind: 'card',
          itemId: `card-candidate-${candidate.candidate.candidateId}`,
          cardRef: { cardType: 'candidate', id: candidate.candidate.candidateId },
        },
      ];
    }
  }

  const session = setCurrentSession(
    mergeSessions(state.gui.session, [view.session]),
    view.session.sessionId,
  );
  return {
    ...state,
    ready: true,
    gui: {
      ...state.gui,
      session: { ...session, items, draft: state.gui.session.draft },
      run: { ...state.gui.run, runs },
      candidate: { ...state.gui.candidate, cards: candidates },
    },
    candidateViews,
    actionLabels,
  };
}

export type RunBatchResult = {
  state: GuiAppState;
  /** 本次批次真正推进的 seq，便于测试断言「事件按序只应用一次」。 */
  applied: number[];
  buffered: number[];
};

/**
 * 事件批 → 状态。批内 seq 必须连续（主进程已保证）；不连续时进入「最后已知状态」并
 * 请求快照，不伪造推进。
 */
export function applyRunBatch(state: GuiAppState, batch: RunEventBatch): RunBatchResult {
  let run = state.gui.run.runs[batch.runId] ?? initialRunView(batch.runId);
  let actionLabels: Readonly<Record<string, ActionDescriptor>> = state.actionLabels;
  const applied: number[] = [];
  const buffered: number[] = [];
  let snapshotRequested = state.snapshotRequested;
  let streamNotice = state.streamNotice;

  for (const entry of batch.events) {
    const outcome = applyRunEvent(run, entry);
    run = outcome.state;
    switch (outcome.kind) {
      case 'applied':
        applied.push(...outcome.appliedSeqs);
        actionLabels = recordActionLabel(actionLabels, entry.event);
        streamNotice = undefined;
        break;
      case 'duplicate':
      case 'frozen':
        break;
      case 'buffered':
        buffered.push(entry.seq);
        streamNotice = '与运行服务的连接中断，正在恢复';
        break;
      case 'rebuild_requested':
        buffered.push(entry.seq);
        streamNotice = '与运行服务的连接中断，正在恢复';
        snapshotRequested = batch.runId;
        break;
    }
  }

  // 事件里出现的授权卡要进对话流（`authorization.required` 是卡片唯一来源）。
  const items = withAuthorizationCards(state.gui.session.items, run);

  return {
    state: {
      ...state,
      gui: {
        ...state.gui,
        session: { ...state.gui.session, items },
        run: { ...state.gui.run, runs: { ...state.gui.run.runs, [batch.runId]: run } },
      },
      actionLabels,
      streamNotice,
      snapshotRequested,
    },
    applied,
    buffered,
  };
}

/** 授权卡按 `authId` 唯一；版本变化/运行结束时状态层已置为 invalid，卡片仍在原位。 */
function withAuthorizationCards(items: ConversationItem[], run: RunViewState): ConversationItem[] {
  let next: ConversationItem[] | undefined;
  for (const authId of Object.keys(run.authorizationCards)) {
    const exists = items.some(
      (item) =>
        item.kind === 'card' &&
        item.cardRef.cardType === 'authorization' &&
        item.cardRef.id === authId,
    );
    if (!exists) {
      next ??= [...items];
      next.push({
        kind: 'card',
        itemId: `card-auth-${authId}`,
        cardRef: { cardType: 'authorization', id: authId },
      });
    }
  }
  return next ?? items;
}

export function applyCapability(state: GuiAppState, event: CapabilityEvent): GuiAppState {
  return {
    ...state,
    gui: { ...state.gui, capability: applyCapabilityEvent(state.gui.capability, event) },
  };
}

export function applyCandidateView(state: GuiAppState, view: CandidateView): GuiAppState {
  const candidateId = view.candidate.candidateId;
  return {
    ...state,
    gui: {
      ...state.gui,
      candidate: upsertCandidateCard(state.gui.candidate, view),
    },
    candidateViews: { ...state.candidateViews, [candidateId]: view },
  };
}

/** 编辑成功：旧卡指向新候选；新候选随后由 `candidate:get` 填充。 */
export function applyCandidateEdit(
  state: GuiAppState,
  fromCandidateId: string,
  newCandidateId: string,
): GuiAppState {
  const candidate = applyCandidateEditResult(state.gui.candidate, fromCandidateId, newCandidateId);
  if (candidate === state.gui.candidate) return state;
  return { ...state, gui: { ...state.gui, candidate } };
}

/** 事件缺口无法补齐时，用 `run:snapshot` 全量替换该运行卡（TRD §7.8）。 */
export function applySnapshot(
  state: GuiAppState,
  runId: string,
  snapshot: RunSnapshot,
): GuiAppState {
  const rebuilt = rebuildRunView(initialRunView(runId), snapshot.report, snapshot.recent);
  let actionLabels: Readonly<Record<string, ActionDescriptor>> = state.actionLabels;
  for (const entry of snapshot.recent) {
    actionLabels = recordActionLabel(actionLabels, entry.event);
  }
  return {
    ...state,
    snapshotRequested: undefined,
    streamNotice: undefined,
    actionLabels,
    gui: {
      ...state.gui,
      run: { ...state.gui.run, runs: { ...state.gui.run.runs, [runId]: rebuilt } },
    },
  };
}

export function applyAuth(
  state: GuiAppState,
  runId: string,
  authId: string,
  decision: EffectDecision,
  recordedAt: string,
): GuiAppState {
  const run = state.gui.run.runs[runId];
  if (run === undefined) return state;
  const next = applyAuthReceipt(run, authId, decision, recordedAt);
  if (next === run) return state;
  return {
    ...state,
    gui: {
      ...state.gui,
      run: { ...state.gui.run, runs: { ...state.gui.run.runs, [runId]: next } },
    },
  };
}

export function applyPublished(
  state: GuiAppState,
  candidateId: string,
  version: string,
  publishedAt: string,
): GuiAppState {
  const cards = applyPublishedReceipt(state.gui.candidate, {
    candidateId,
    version,
    publishedAt,
  });
  if (cards === state.gui.candidate) return state;
  return { ...state, gui: { ...state.gui, candidate: cards } };
}

export function applyRejected(
  state: GuiAppState,
  candidateId: string,
  reason: string | undefined,
): GuiAppState {
  const cards = applyRejectedReceipt(state.gui.candidate, candidateId, reason);
  if (cards === state.gui.candidate) return state;
  return { ...state, gui: { ...state.gui, candidate: cards } };
}

export function toggleExpanded(state: GuiAppState, id: string): GuiAppState {
  return { ...state, expanded: { ...state.expanded, [id]: state.expanded[id] !== true } };
}

/** 右栏整栏折叠/展开；相同值保持原引用。 */
export function setRightRailCollapsed(state: GuiAppState, collapsed: boolean): GuiAppState {
  if (state.gui.ui.rightCollapsed === collapsed) return state;
  return {
    ...state,
    gui: { ...state.gui, ui: { ...state.gui.ui, rightCollapsed: collapsed } },
  };
}

/** 右栏分区折叠/展开；连接、当前运行、定时任务、今日活动共用同一状态映射。 */
export function setSectionCollapsed(
  state: GuiAppState,
  section: RightRailSectionId,
  collapsed: boolean,
): GuiAppState {
  if (state.gui.ui.collapsedSections[section] === collapsed) return state;
  return {
    ...state,
    gui: {
      ...state.gui,
      ui: {
        ...state.gui.ui,
        collapsedSections: { ...state.gui.ui.collapsedSections, [section]: collapsed },
      },
    },
  };
}

export function setDialog(state: GuiAppState, dialog: GuiDialog | undefined): GuiAppState {
  return { ...state, dialog };
}

export function setDraft(state: GuiAppState, draft: string): GuiAppState {
  return { ...state, gui: { ...state.gui, session: { ...state.gui.session, draft } } };
}

function withRun(
  state: GuiAppState,
  runId: string,
  update: (run: RunViewState) => RunViewState,
): GuiAppState {
  const run = state.gui.run.runs[runId];
  if (run === undefined) return state;
  const next = update(run);
  if (next === run) return state;
  return {
    ...state,
    gui: {
      ...state.gui,
      run: { ...state.gui.run, runs: { ...state.gui.run.runs, [runId]: next } },
    },
  };
}

/** 重建请求已发出：按钮置忙，等待 `run.started` 或失败回执，防止重复派发。 */
export function markRunRebuilding(state: GuiAppState, runId: string): GuiAppState {
  return withRun(state, runId, (run) =>
    run.recovery === undefined
      ? run
      : { ...run, recovery: { ...run.recovery, rebuilding: true, blockedDetail: undefined } },
  );
}

/** 重建成功：收起恢复卡，记住续接点；之后由新分段的 `run.started` 接管。 */
export function settleRunRebuilt(
  state: GuiAppState,
  runId: string,
  resumedFrom: number | undefined,
): GuiAppState {
  return withRun(state, runId, (run) => ({
    ...run,
    recovery: undefined,
    resumedFrom: resumedFrom ?? run.resumedFrom ?? run.recovery?.resumedFrom,
    seqBuffer: new Map(),
    gapSinceSeq: undefined,
    rebuildRequested: false,
    stream: 'live',
  }));
}

/** 重建被服务层拒绝：保留卡片并显示原因，按钮保持禁用。 */
export function blockRunRecovery(
  state: GuiAppState,
  runId: string,
  reason: RunRecoveryBlockedReason,
  detail: string | undefined,
): GuiAppState {
  return withRun(state, runId, (run) =>
    run.recovery === undefined
      ? run
      : {
          ...run,
          recovery: {
            ...run.recovery,
            available: false,
            blockedReason: reason,
            blockedDetail: detail,
            rebuilding: false,
          },
        },
  );
}

/** 展开证据：先置忙，避免同一卡重复派发读取。 */
export function markRunEvidenceLoading(state: GuiAppState, runId: string): GuiAppState {
  return withRun(state, runId, (run) =>
    run.evidenceLoading ? run : { ...run, evidenceLoading: true, evidenceError: undefined },
  );
}

/** Trace 工具结果摘要到达；只替换证据字段，不改运行状态。 */
export function applyRunEvidence(
  state: GuiAppState,
  runId: string,
  steps: readonly RunEvidenceStep[],
): GuiAppState {
  return withRun(state, runId, (run) => ({
    ...run,
    evidence: [...steps],
    evidenceLoading: false,
    evidenceError: undefined,
  }));
}

/** 证据读取失败：保留卡片与已有证据，显示错误；下次展开可重试。 */
export function failRunEvidence(state: GuiAppState, runId: string, message: string): GuiAppState {
  return withRun(state, runId, (run) => ({
    ...run,
    evidenceLoading: false,
    evidenceError: message,
  }));
}

/** 授权卡查询：卡片只存 authId，动作摘要与版本信息在运行状态里。 */
export function authorizationCardOf(
  state: GuiAppState,
  authId: string,
): RunViewState['authorizationCards'][string] | undefined {
  for (const run of Object.values(state.gui.run.runs)) {
    const card = run.authorizationCards[authId];
    if (card !== undefined) return card;
  }
  return undefined;
}

/** 危险步骤数：迁移候选与 Skill 候选不计（后者没有可执行步骤）。 */
export function dangerStepsOf(state: GuiAppState, candidateId: string): number {
  const view = state.candidateViews[candidateId];
  if (view === undefined || view.candidate.candidateType !== 'workflow') return 0;
  return view.candidate.proposed.steps.filter((step) => step.sideEffect === 'dangerous').length;
}
