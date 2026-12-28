import type { CandidateOrigin, ValidationOutcome } from '../../contracts/candidate.js';
import type { RunMode, SideEffectLevel, TerminalState } from '../../contracts/common.js';
import type { AuthorizationPrompt, EffectDecision } from '../../contracts/effect.js';
import type { ErrorCode } from '../../contracts/errors.js';
import type {
  CandidateView,
  CapabilityEvent,
  CapabilitySnapshot,
  ConversationItem,
  CorrectionReceipt,
  Notice,
  ProgressLine,
  PublishedRef,
  RunEvidenceStep,
  RunRecovery,
  SequencedRunEvent,
  SessionSummary,
} from '../../contracts/ipc.js';
import type { AgentAction } from '../../contracts/model.js';
import type { BudgetSnapshot, PendingSideEffect, RunState } from '../../contracts/run.js';
import type { WorkerNode } from '../../contracts/worker.js';
import type { WorkflowRef } from '../../contracts/workflow.js';

/**
 * 渲染进程状态形状（TRD §7.8）。类型、初始值与纯 reducer 仍在本文件；应用容器是
 * `state/gui-store.ts` 的 zustand store，`state/app-reducer.ts` 把 IPC 动作映射到这些
 * 纯函数。所有跨窗口事实来自 IPC；store 不复制主进程数据成第二事实源。可选字段一律写成
 * `T | undefined`（显式必填）而不是 `?:`，配合 `exactOptionalPropertyTypes` 让归并函数
 * 能整体重建状态对象，不必逐个判断键是否存在。
 */

/* --------------------------------------------------------------------- runs */

export const SEVEN_PHASES = [
  'Probing',
  'Observing',
  'Deciding',
  'Guarding',
  'Acting',
  'Verifying',
  'Done',
] as const;

export type SevenPhase = (typeof SEVEN_PHASES)[number];

export type CurrentStepView = {
  stepId: string;
  actionKind: AgentAction['kind'] | undefined;
  /** 第 N 轮；`verify.completed` 携带权威值，其余事件按同一步骤递增。 */
  attempt: number;
  sideEffect: SideEffectLevel;
  dispatched: boolean;
};

export type RunCounters = {
  decisions: number;
  modelCalls: number;
  guardRejections: number;
  dispatches: number;
  verifyFailures: number;
};

export type RunTerminalView = {
  state: TerminalState;
  errorCode: ErrorCode | undefined;
  reason: string | undefined;
  reportRef: string | undefined;
};

export type NoProgressView = {
  windowStepCount: number;
  repeatedActionCount: number;
  at: string;
};

export type CorrectionChipView = {
  boundary: CorrectionReceipt['boundary'];
  effectAt: CorrectionReceipt['effectAt'];
  maxWaitMs: number | undefined;
  /** 已收到主进程回执为 false；本地 pending chip 为 true（TRD §7.8「待确认 + 权威回执」）。 */
  pending: boolean;
  at: string;
};

/** 事件流状态：缺口时显示「最后已知状态」，不假装仍在实时推进（TRD §7.4）。 */
export type StreamState = 'live' | 'reconnecting';

export type RunRecoveryBlockedReason =
  | NonNullable<RunRecovery['blockedReason']>
  /** 契约枚举之外的通用拒绝（如活跃运行、响应校验失败）：只影响本卡文案。 */
  | 'resume_rejected';

/**
 * 进程重启后的恢复视图（Issue #62）：来自 `session:open` 的 `RunSummary.recovery`。
 * 页面不自行探测磁盘；可重建性、待确认副作用与 Trace 续接点都由主进程给出。
 */
export type RunRecoveryView = {
  available: boolean;
  resumedFrom: number | undefined;
  workflowRef: WorkflowRef | undefined;
  pendingSideEffects: PendingSideEffect[];
  blockedReason: RunRecoveryBlockedReason | undefined;
  /** 服务层拒绝时带回的诊断码或步骤（如 `RUN_RESUME_BLOCKED` 的 stepId）。 */
  blockedDetail: string | undefined;
  /** 已发出重建请求、等待 `run.started`；期间禁用按钮，避免重复派发。 */
  rebuilding: boolean;
};

export type ContextUsageView = {
  totalTokens: number;
  contextWindowTokens: number | undefined;
  compressed: boolean;
  degraded: boolean;
};

export type RunViewState = {
  runId: string;
  mode: RunMode | undefined;
  workflowRef: WorkflowRef | undefined;
  /** work only: root reported by `run.started.workspace`. */
  workspaceRoot: string | undefined;
  phase: RunState;
  barIndex: number;
  /** 已连续应用的最大 seq；0 表示尚无事件，事件 seq 从 1 开始。 */
  lastSeq: number;
  seqBuffer: Map<number, SequencedRunEvent>;
  gapSinceSeq: number | undefined;
  /** 缺口一批未补齐 → 停止应用并要求 `run:snapshot` 全量重建。 */
  rebuildRequested: boolean;
  stream: StreamState;
  startedAt: string | undefined;
  lastEventAt: string | undefined;
  currentStep: CurrentStepView | undefined;
  budget: BudgetSnapshot | undefined;
  context: ContextUsageView | undefined;
  pendingAuthIds: string[];
  /** 授权卡按 `authId` 唯一，随运行记录一起失效（TRD §7.5.3）。 */
  authorizationCards: Record<string, AuthorizationCardView>;
  pendingSideEffects: PendingSideEffect[];
  terminal: RunTerminalView | undefined;
  correction: CorrectionChipView | undefined;
  noProgress: NoProgressView | undefined;
  lastFrameSha256: string | undefined;
  lastCheckpointSeq: number | undefined;
  /** 本次运行从哪条 Trace 续接；仅 checkpoint 重建的 `run.started` 携带。 */
  resumedFrom: number | undefined;
  /** 进程重启后、尚未收到 `run.started` 的恢复卡；一旦事件到达即清除。 */
  recovery: RunRecoveryView | undefined;
  /** 运行卡证据抽屉：Trace 工具结果摘要，展开时按需读取。 */
  evidence: RunEvidenceStep[] | undefined;
  evidenceLoading: boolean;
  evidenceError: string | undefined;
  /** T19/T20 worker tree projected from `worker.updated` events (keyed by agentId). */
  workers?: Record<string, WorkerNode> | undefined;
  counters: RunCounters;
};

export type RunCardStatus =
  | 'running'
  | 'awaiting_authorization'
  | 'paused'
  | 'pending_side_effect'
  | 'interrupted'
  | 'done'
  | 'failed'
  | 'aborted'
  | 'budget_exhausted';

const TERMINAL_CARD_STATUS: Readonly<Record<TerminalState, RunCardStatus>> = {
  Done: 'done',
  Failed: 'failed',
  Aborted: 'aborted',
  BudgetExhausted: 'budget_exhausted',
};

/** 运行卡状态。阻断类状态优先于终止态：待确认副作用必须先被处理。 */
export function runCardStatus(run: RunViewState): RunCardStatus {
  if (run.pendingSideEffects.length > 0) return 'pending_side_effect';
  if (run.pendingAuthIds.length > 0 || run.phase === 'AwaitingAuthorization') {
    return 'awaiting_authorization';
  }
  if (run.recovery !== undefined) return 'interrupted';
  if (run.phase === 'Paused') return 'paused';
  if (run.terminal !== undefined) return TERMINAL_CARD_STATUS[run.terminal.state];
  return 'running';
}

/** 运行卡渲染投影（TRD §7.5.1）。可用操作由状态推导，视图层不再自行判断。 */
export type RunCardView = {
  runId: string;
  status: RunCardStatus;
  phase: RunState;
  barIndex: number;
  mode: RunMode | undefined;
  workspaceRoot: string | undefined;
  workflowLabel: string | undefined;
  stream: StreamState;
  startedAt: string | undefined;
  currentStep: CurrentStepView | undefined;
  budget: BudgetSnapshot | undefined;
  context: ContextUsageView | undefined;
  terminal: RunTerminalView | undefined;
  pendingSideEffects: PendingSideEffect[];
  pendingAuthIds: string[];
  correction: CorrectionChipView | undefined;
  noProgress: NoProgressView | undefined;
  lastFrameSha256: string | undefined;
  resumedFrom: number | undefined;
  recovery: RunRecoveryView | undefined;
  evidence: RunEvidenceStep[] | undefined;
  evidenceLoading: boolean;
  evidenceError: string | undefined;
  workers?: WorkerNode[] | undefined;
  canStop: boolean;
  canPause: boolean;
  canInterruptStep: boolean;
  canResume: boolean;
  /** 进程重启后的卡：允许从 checkpoint 重建，且没有待确认副作用。 */
  canRebuild: boolean;
  canConfirmSideEffect: boolean;
  canRerun: boolean;
  canGenerateRepair: boolean;
  canExportDiagnostics: boolean;
};

/** 停止是安全动作，任何未终止状态都保留入口（TRD §7.5.1）。 */
const STOPPABLE: Readonly<Record<RunCardStatus, true | undefined>> = {
  running: true,
  awaiting_authorization: true,
  paused: true,
  pending_side_effect: true,
  interrupted: undefined,
  done: undefined,
  failed: undefined,
  aborted: undefined,
  budget_exhausted: undefined,
};

export function deriveRunCard(run: RunViewState): RunCardView {
  const status = runCardStatus(run);
  const terminal =
    status === 'done' ||
    status === 'failed' ||
    status === 'aborted' ||
    status === 'budget_exhausted';
  // 探索模式没有 Workflow；复跑/录制显示 `id@version`（TRD §7.5.1「执行对象」）。
  const workflowLabel =
    run.workflowRef === undefined ? undefined : `${run.workflowRef.id}@${run.workflowRef.version}`;
  const recovery = run.recovery;
  return {
    runId: run.runId,
    status,
    phase: run.phase,
    barIndex: run.barIndex,
    mode: run.mode,
    workspaceRoot: run.workspaceRoot,
    workflowLabel,
    stream: run.stream,
    startedAt: run.startedAt,
    currentStep: run.currentStep,
    budget: run.budget,
    context: run.context,
    terminal: run.terminal,
    pendingSideEffects: run.pendingSideEffects,
    pendingAuthIds: run.pendingAuthIds,
    correction: run.correction,
    noProgress: run.noProgress,
    lastFrameSha256: run.lastFrameSha256,
    resumedFrom: run.resumedFrom,
    recovery,
    evidence: run.evidence,
    evidenceLoading: run.evidenceLoading,
    evidenceError: run.evidenceError,
    workers: Object.values(run.workers ?? {}).sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.agentId.localeCompare(right.agentId),
    ),
    canStop: STOPPABLE[status] === true,
    canPause: status === 'running',
    canInterruptStep: status === 'running',
    canResume: status === 'paused',
    canRebuild:
      status === 'interrupted' &&
      recovery !== undefined &&
      recovery.available &&
      recovery.blockedReason === undefined &&
      recovery.pendingSideEffects.length === 0 &&
      !recovery.rebuilding,
    canConfirmSideEffect: status === 'pending_side_effect',
    // work traces carry no frames or goal assertions and never compile into a
    // Candidate; offering rerun/repair there would be a dead button.
    canRerun: terminal && run.mode !== 'work',
    canGenerateRepair: status === 'failed' && run.mode !== 'work',
    canExportDiagnostics: terminal,
  };
}

/* --------------------------------------------------------- authorization card */

export type AuthorizationCardStatus = 'pending' | 'approved' | 'denied' | 'invalid';

export type AuthorizationInvalidReason = 'run_ended' | 'version_changed' | 'digest_mismatch';

export type AuthorizationCardView = {
  authId: string;
  runId: string;
  stepId: string;
  actionDigest: string;
  sideEffect: SideEffectLevel;
  workflowVersion: string | undefined;
  /** Exact-effect prompt shown by the Radix modal (presentation only). */
  prompt?: AuthorizationPrompt;
  status: AuthorizationCardStatus;
  issuedAt: string;
  recordedAt: string | undefined;
  invalidReason: AuthorizationInvalidReason | undefined;
};

/* -------------------------------------------------------------- candidate card */

export type CandidateCardStatus =
  | 'draft'
  | 'verifying'
  | 'ready_for_review'
  | 'published'
  | 'rejected'
  | 'read_only_migration'
  /** Skill 候选在排队/活跃/搁置期：仅展示，不提供任何审查操作。 */
  | 'not_reviewable';

/** Workflow 候选状态 → 卡片状态；迁移变体单独置为只读（PRD §6.4）。 */
const WORKFLOW_CARD_STATUS: Readonly<Record<string, CandidateCardStatus>> = {
  draft: 'draft',
  verifying: 'verifying',
  ready_for_review: 'ready_for_review',
  published: 'published',
  rejected: 'rejected',
};

/** Skill 候选状态 → 卡片状态；只有 ready_for_review 之后才允许审查操作。 */
const SKILL_CARD_STATUS: Readonly<Record<string, CandidateCardStatus>> = {
  queued: 'not_reviewable',
  active: 'not_reviewable',
  shelved: 'not_reviewable',
  ready_for_review: 'ready_for_review',
  published: 'published',
  rejected: 'rejected',
};

export type CandidateCardView = {
  candidateId: string;
  candidateType: 'workflow' | 'skill';
  /** Skill 候选没有来源字段（只有 Workflow 有 compile/repair/evolution/migration）。 */
  origin: CandidateOrigin | undefined;
  /** 契约原始状态；卡片状态另见 `cardStatus`。 */
  status: CandidateView['candidate']['status'];
  cardStatus: CandidateCardStatus;
  badges: readonly string[];
  blockers: CandidateView['publishBlockers'];
  evidence: CandidateView['evidence'];
  validation:
    | {
        runs: number;
        passRate: number;
        performedAt: string | undefined;
        status: ValidationOutcome | undefined;
      }
    | undefined;
  /** 只有验证类阻塞项：卡片允许点「验证并发布」，由主进程跑完复跑再发布。 */
  validationRequired: boolean;
  uncertaintyCount: number;
  /** 编辑生成新候选后指向新 ID，旧卡保留可追溯（TRD §7.5.2）。 */
  supersededBy: string | undefined;
  published: PublishedRef | undefined;
  rejectionReason: string | undefined;
  canEdit: boolean;
  canPublish: boolean;
  canReject: boolean;
  canRerun: boolean;
  canExport: boolean;
  readOnly: boolean;
};

/* ------------------------------------------------------------------- notices */

export type RunNoticeKind = 'stream_gap' | 'snapshot_rebuilt';

export type RunNotice = {
  noticeId: string;
  kind: RunNoticeKind;
  runId: string;
  at: string;
};

/* ------------------------------------------------------------------- stores */

export type RunStoreState = {
  runs: Record<string, RunViewState>;
  notices: RunNotice[];
};

export type SessionStoreState = {
  sessions: SessionSummary[];
  currentSessionId: string | undefined;
  items: ConversationItem[];
  draft: string;
};

export type CandidateStoreState = {
  cards: Record<string, CandidateCardView>;
  openCandidateId: string | undefined;
};

export type CapabilityStoreState = {
  snapshot: CapabilitySnapshot | undefined;
  probeJobId: string | undefined;
  lastError: Notice | undefined;
  /** 探测进度只保留最近一次尝试，完整历史在主进程。 */
  lastProbeAttempt: CapabilityEvent | undefined;
};

export type UiSheet = 'assets' | 'versions' | 'logs' | 'settings' | 'schedules';

export const RIGHT_RAIL_SECTIONS = ['connection', 'currentRun', 'schedules', 'activity'] as const;

export type RightRailSectionId = (typeof RIGHT_RAIL_SECTIONS)[number];

export type RightRailSectionCollapse = Record<RightRailSectionId, boolean>;

export const DEFAULT_COLLAPSED_SECTIONS: RightRailSectionCollapse = {
  connection: false,
  currentRun: false,
  schedules: false,
  activity: false,
};

export type UiToast = {
  toastId: string;
  severity: Notice['severity'];
  textKey: string;
};

export type UiStoreState = {
  leftWidth: number;
  rightCollapsed: boolean;
  openSheet: UiSheet | undefined;
  collapsedSections: RightRailSectionCollapse;
  toasts: UiToast[];
};

export type GuiState = {
  session: SessionStoreState;
  run: RunStoreState;
  candidate: CandidateStoreState;
  capability: CapabilityStoreState;
  ui: UiStoreState;
};

export const LEFT_RAIL_MIN_WIDTH = 240;
export const LEFT_RAIL_MAX_WIDTH = 360;
export const LEFT_RAIL_DEFAULT_WIDTH = 280;

export function initialRunView(runId: string): RunViewState {
  return {
    runId,
    mode: undefined,
    workflowRef: undefined,
    workspaceRoot: undefined,
    phase: 'Idle',
    barIndex: -1,
    lastSeq: 0,
    seqBuffer: new Map(),
    gapSinceSeq: undefined,
    rebuildRequested: false,
    stream: 'live',
    startedAt: undefined,
    lastEventAt: undefined,
    currentStep: undefined,
    budget: undefined,
    context: undefined,
    pendingAuthIds: [],
    authorizationCards: {},
    pendingSideEffects: [],
    terminal: undefined,
    correction: undefined,
    noProgress: undefined,
    lastFrameSha256: undefined,
    lastCheckpointSeq: undefined,
    resumedFrom: undefined,
    recovery: undefined,
    evidence: undefined,
    evidenceLoading: false,
    evidenceError: undefined,
    counters: { decisions: 0, modelCalls: 0, guardRejections: 0, dispatches: 0, verifyFailures: 0 },
  };
}

export function initialGuiState(): GuiState {
  return {
    session: { sessions: [], currentSessionId: undefined, items: [], draft: '' },
    run: { runs: {}, notices: [] },
    candidate: { cards: {}, openCandidateId: undefined },
    capability: {
      snapshot: undefined,
      probeJobId: undefined,
      lastError: undefined,
      lastProbeAttempt: undefined,
    },
    ui: {
      leftWidth: LEFT_RAIL_DEFAULT_WIDTH,
      rightCollapsed: false,
      openSheet: undefined,
      collapsedSections: { ...DEFAULT_COLLAPSED_SECTIONS },
      toasts: [],
    },
  };
}

/* ------------------------------------------------------- session store reducers */

/**
 * 会话摘要按 `sessionId` 合并（Issue #82）：后到的同 ID 摘要只在更新时覆盖。
 *
 * 首次提交、`session:list` 刷新与慢启动的初始列表会交错到达；整体替换会让刚创建的
 * work 会话从网络上消失。会话没有删除语义，合并比替换更接近主进程事实。
 */
export function mergeSessions(
  state: SessionStoreState,
  incoming: readonly SessionSummary[],
): SessionStoreState {
  const merged = new Map(state.sessions.map((session) => [session.sessionId, session]));
  for (const session of incoming) {
    const existing = merged.get(session.sessionId);
    if (existing === undefined || existing.updatedAt <= session.updatedAt) {
      merged.set(session.sessionId, session);
    }
  }
  const sessions = [...merged.values()].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt),
  );
  const currentSessionId =
    state.currentSessionId !== undefined && merged.has(state.currentSessionId)
      ? state.currentSessionId
      : sessions[0]?.sessionId;
  return { ...state, sessions, currentSessionId };
}

export function setCurrentSession(
  state: SessionStoreState,
  sessionId: string | undefined,
): SessionStoreState {
  return { ...state, currentSessionId: sessionId };
}

export function setDraft(state: SessionStoreState, draft: string): SessionStoreState {
  return { ...state, draft };
}

/** 对话项按 `itemId` 原位替换，不重复插入（TRD §7.4 卡片插入与更新规则）。 */
export function upsertConversationItem(
  state: SessionStoreState,
  item: ConversationItem,
): SessionStoreState {
  const index = state.items.findIndex((existing) => existing.itemId === item.itemId);
  if (index === -1) return { ...state, items: [...state.items, item] };
  const items = [...state.items];
  items[index] = item;
  return { ...state, items };
}

/**
 * 当前会话最新一张运行卡对应的 runId。
 *
 * `runs` 在切换会话时按设计保留（重开历史卡不必重新拉取），所以不能用 map 的第一个
 * 键当作「当前运行」；对话项按轮次追加，最后一张运行卡才是标题栏/输入区要读的运行。
 */
export function latestRunIdOf(items: readonly ConversationItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === 'card' && item.cardRef.cardType === 'run') return item.cardRef.id;
  }
  return undefined;
}

/** 一次运行一组进展行：追加到既有 `agent_progress`，不逐事件刷气泡。 */
export function appendProgressLines(
  state: SessionStoreState,
  itemId: string,
  lines: readonly ProgressLine[],
): SessionStoreState {
  const index = state.items.findIndex((item) => item.itemId === itemId);
  const existing = index === -1 ? undefined : state.items[index];
  if (existing === undefined || existing.kind !== 'agent_progress') return state;
  const items = [...state.items];
  items[index] = { ...existing, lines: [...existing.lines, ...lines] };
  return { ...state, items };
}

/* ------------------------------------------------------ candidate store reducers */

/** 发布阻塞项里只有这些由「验证并发布」自动解决；其余阻塞仍需先处理。 */
const VALIDATION_BLOCKER_DETAILS: Readonly<Record<string, true>> = {
  validation_missing: true,
  validation_incomplete: true,
  validation_failed: true,
  validation_cancelled: true,
  validation_timeout: true,
  validation_unverified: true,
};

/** `CandidateView` → 卡片投影：可用操作与阻塞原因一次算清，视图不再二次判断。 */
export function deriveCandidateCard(view: CandidateView): CandidateCardView {
  const { candidate } = view;
  const origin = candidate.candidateType === 'workflow' ? candidate.origin : undefined;
  const migration = origin === 'migration';
  const cardStatus: CandidateCardStatus = migration
    ? 'read_only_migration'
    : candidate.candidateType === 'workflow'
      ? (WORKFLOW_CARD_STATUS[candidate.status] ?? 'draft')
      : (SKILL_CARD_STATUS[candidate.status] ?? 'not_reviewable');
  const reviewable = cardStatus === 'ready_for_review';
  const badges = candidate.badges ?? [];
  const otherBlockers = view.publishBlockers.filter(
    (blocker) => VALIDATION_BLOCKER_DETAILS[blocker.detail ?? ''] !== true,
  );
  return {
    candidateId: candidate.candidateId,
    candidateType: candidate.candidateType,
    origin,
    status: candidate.status,
    cardStatus,
    badges: [...badges],
    blockers: [...view.publishBlockers],
    evidence: [...view.evidence],
    validation:
      candidate.candidateType === 'workflow' && candidate.validation !== undefined
        ? {
            runs: candidate.validation.runs,
            passRate: candidate.validation.passRate,
            performedAt: candidate.validation.performedAt,
            status: candidate.validation.status,
          }
        : undefined,
    validationRequired: view.publishBlockers.length > otherBlockers.length,
    uncertaintyCount: candidate.candidateType === 'workflow' ? candidate.uncertainty.length : 0,
    supersededBy: undefined,
    published: undefined,
    rejectionReason: undefined,
    // 迁移候选只可查看、导出与回滚（PRD §6.4）。
    canEdit: reviewable && !migration && candidate.candidateType === 'workflow',
    // 验证类阻塞项由发布路径自动复跑解决，所以它们不再禁用发布按钮。
    canPublish: reviewable && !migration && otherBlockers.length === 0,
    canReject: reviewable && !migration,
    canRerun: candidate.status === 'published' && !migration,
    canExport: true,
    readOnly: !reviewable || migration,
  };
}

export function upsertCandidateCard(
  state: CandidateStoreState,
  view: CandidateView,
): CandidateStoreState {
  const card = deriveCandidateCard(view);
  const previous = state.cards[card.candidateId];
  const merged: CandidateCardView =
    previous === undefined
      ? card
      : {
          ...card,
          // 编辑链、发布回执与拒绝原因由各自 reducer 维护，重新拉取不得清空。
          supersededBy: previous.supersededBy,
          published: previous.published,
          rejectionReason: previous.rejectionReason,
        };
  return { ...state, cards: { ...state.cards, [merged.candidateId]: merged } };
}

/**
 * 卡片内编辑生成新 Candidate（TRD §7.5.2）：旧卡保留并指向新 ID，新卡随后由
 * `candidate:get` 填充。未知来源 ID 不臆造卡片。
 */
export function applyCandidateEditResult(
  state: CandidateStoreState,
  fromCandidateId: string,
  newCandidateId: string,
): CandidateStoreState {
  const previous = state.cards[fromCandidateId];
  if (previous === undefined) return state;
  return {
    ...state,
    cards: {
      ...state.cards,
      [fromCandidateId]: { ...previous, supersededBy: newCandidateId },
    },
    openCandidateId: newCandidateId,
  };
}

/** 发布回执：`candidate:publish` 以 `candidateId` 幂等，重复回执不改变卡片。 */
export function applyPublishedReceipt(
  state: CandidateStoreState,
  ref: PublishedRef,
): CandidateStoreState {
  const previous = state.cards[ref.candidateId];
  if (previous === undefined) return state;
  if (previous.published !== undefined) return state;
  return {
    ...state,
    cards: {
      ...state.cards,
      [ref.candidateId]: {
        ...previous,
        status: 'published',
        cardStatus: 'published',
        published: ref,
        canEdit: false,
        canPublish: false,
        canReject: false,
        canRerun: previous.cardStatus !== 'read_only_migration',
        readOnly: true,
      },
    },
  };
}

export function applyRejectedReceipt(
  state: CandidateStoreState,
  candidateId: string,
  reason: string | undefined,
): CandidateStoreState {
  const previous = state.cards[candidateId];
  if (previous === undefined) return state;
  if (previous.cardStatus === 'rejected') return state;
  return {
    ...state,
    cards: {
      ...state.cards,
      [candidateId]: {
        ...previous,
        status: 'rejected',
        cardStatus: 'rejected',
        rejectionReason: reason,
        canEdit: false,
        canPublish: false,
        canReject: false,
        canRerun: false,
        readOnly: true,
      },
    },
  };
}

/* ------------------------------------------------- authorization card reducers */

export function applyAuthReceipt(
  state: RunViewState,
  authId: string,
  decision: EffectDecision,
  recordedAt: string,
): RunViewState {
  const previous = state.authorizationCards[authId];
  if (previous === undefined) return state;
  // 重复提交返回首次结果（TRD §7.2 幂等）。
  if (previous.status !== 'pending') return state;
  const status: AuthorizationCardStatus =
    decision === 'approve_once' || decision === 'create_rule' ? 'approved' : 'denied';
  return {
    ...state,
    pendingAuthIds: state.pendingAuthIds.filter((id) => id !== authId),
    authorizationCards: {
      ...state.authorizationCards,
      [authId]: { ...previous, status, recordedAt },
    },
  };
}

/* -------------------------------------------------- capability store reducers */

export function applyCapabilityEvent(
  state: CapabilityStoreState,
  event: CapabilityEvent,
): CapabilityStoreState {
  switch (event.type) {
    case 'probe.progress':
      return { ...state, probeJobId: event.jobId, lastProbeAttempt: event };
    case 'probe.completed': {
      const snapshot = state.snapshot;
      return {
        ...state,
        probeJobId: event.jobId,
        snapshot: { ...(snapshot ?? {}), probe: event.result },
      };
    }
    case 'window.lost':
      return {
        ...state,
        lastError: {
          severity: 'error',
          code: event.code,
          text: '窗口已丢失，请在主对话中继续。',
        },
      };
    default: {
      // 穷尽性检查：新增事件类型时这里会编译失败。
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}
