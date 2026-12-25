import { z } from 'zod';
import { candidateSchema, validationSummarySchema } from './candidate.js';
import {
  contentHashSchema,
  evidenceRefSchema,
  runModeSchema,
  sideEffectLevelSchema,
  terminalStateSchema,
} from './common.js';
import {
  clientAreaSchema,
  inputProbeResultSchema,
  probeAttemptSchema,
  windowFilterSchema,
  windowSummarySchema,
  windowTargetSchema,
} from './device.js';
import { effectDecisionSchema, effectRuleSchema, policyModeSchema } from './effect.js';
import { ERROR, type ErrorCode, errorCodeSchema } from './errors.js';
import { receiptSchema } from './execution.js';
import { windowModeSchema } from './game.js';
import {
  memoryFactInputSchema,
  memoryFactSchema,
  memoryScopeSchema,
  memoryTombstoneSchema,
} from './memory.js';
import { historyLayerSchema, toolNameSchema } from './model.js';
import {
  planDecisionRequestSchema,
  planEventSchema,
  planGetRequestSchema,
  planReviseRequestSchema,
  planSchema,
} from './plan.js';
import {
  pluginDisclosureRequestSchema,
  pluginListRequestSchema,
  pluginServerDisclosureSchema,
  pluginServerListingSchema,
  pluginServerRefSchema,
  serverSpecSchema,
} from './plugin.js';
import {
  budgetSnapshotSchema,
  cancelStepResultSchema,
  pendingSideEffectSchema,
  runCheckpointSchema,
  runEventSchema,
  runReportSchema,
} from './run.js';
import { assertionResultSchema, workflowRefSchema } from './workflow.js';

/**
 * GUI IPC 契约（TRD §7.2）：首版通道白名单与载荷 Zod。
 *
 * 这是渲染进程能看到的主进程能力全集。preload 与主进程各自持有一份清单，清单外通道
 * 一律 `IPC_CHANNEL_UNKNOWN`。渲染进程不发请求语义之外的消息，事件只从主进程流向渲染
 * 进程（`capyagent:run:event`、`capyagent:capability:event`）。
 *
 * 落点说明：TRD §2.7 把 IPC 载荷登记在 `contracts/ipc.ts`。此处先按 GUI 骨架需要落成，
 * 契约合稿时整体迁入 `contracts/ipc.ts` 并升 `schemaVersion`（见交付说明待决项）。
 */

const idSchema = z.string().min(1);

/* ---------------------------------------------------------------- envelopes */

export const requestIdSchema = idSchema;

export const ipcRequestSchema = <T extends z.ZodType>(payload: T) =>
  z.strictObject({ requestId: requestIdSchema, payload });

export type IpcResult<T> =
  | { requestId: string; ok: true; data: T }
  | { requestId: string; ok: false; code: ErrorCode; detail?: string; message: string };

export const ipcResultSchema = <T extends z.ZodType>(data: T): z.ZodType<IpcResult<z.output<T>>> =>
  z.discriminatedUnion('ok', [
    z.strictObject({ requestId: requestIdSchema, ok: z.literal(true), data }),
    z.strictObject({
      requestId: requestIdSchema,
      ok: z.literal(false),
      code: errorCodeSchema,
      detail: idSchema.optional(),
      message: z.string().min(1),
    }),
  ]) as z.ZodType<IpcResult<z.output<T>>>;

/* ------------------------------------------------------------- shared shapes */

export const noticeSchema = z.strictObject({
  severity: z.enum(['info', 'warning', 'error', 'privacy']),
  code: errorCodeSchema.optional(),
  text: z.string().min(1),
  actions: z.array(z.strictObject({ actionId: idSchema, label: z.string().min(1) })).optional(),
});
export type Notice = z.infer<typeof noticeSchema>;

export const cardRefSchema = z.discriminatedUnion('cardType', [
  z.strictObject({ cardType: z.literal('run'), id: idSchema }),
  z.strictObject({ cardType: z.literal('candidate'), id: idSchema }),
  z.strictObject({ cardType: z.literal('authorization'), id: idSchema }),
]);
export type CardRef = z.infer<typeof cardRefSchema>;

export const progressLineSchema = z.strictObject({
  at: z.iso.datetime(),
  text: z.string().min(1),
  detailRef: z
    .strictObject({
      traceId: idSchema,
      stepId: idSchema,
      seq: z.number().int().nonnegative(),
    })
    .optional(),
  /** 探索模式下模型的一句理由，界面必须标注来源「模型理由」。 */
  modelReason: z.string().min(1).optional(),
});
export type ProgressLine = z.infer<typeof progressLineSchema>;

export const conversationItemSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('user_goal'),
    itemId: idSchema,
    text: z.string().min(1),
    mode: runModeSchema,
    at: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('user_correction'),
    itemId: idSchema,
    text: z.string().min(1),
    receipt: z.lazy(() => correctionReceiptSchema).optional(),
    at: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('agent_progress'),
    itemId: idSchema,
    runId: idSchema,
    lines: z.array(progressLineSchema),
    at: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('agent_conclusion'),
    itemId: idSchema,
    runId: idSchema,
    terminal: terminalStateSchema,
    summary: z.string().min(1),
    at: z.iso.datetime(),
  }),
  z.strictObject({
    kind: z.literal('card'),
    itemId: idSchema,
    cardRef: cardRefSchema,
    anchorItemId: idSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('system_notice'),
    itemId: idSchema,
    severity: z.enum(['info', 'warning', 'error', 'privacy']),
    text: z.string().min(1),
    actions: noticeSchema.shape.actions,
    at: z.iso.datetime(),
  }),
]);
export type ConversationItem = z.infer<typeof conversationItemSchema>;

export const sessionSummarySchema = z.strictObject({
  sessionId: idSchema,
  title: z.string().min(1),
  mode: runModeSchema,
  lastRun: z
    .strictObject({
      runId: idSchema,
      terminal: terminalStateSchema.optional(),
      at: z.iso.datetime(),
    })
    .optional(),
  updatedAt: z.iso.datetime(),
});
export type SessionSummary = z.infer<typeof sessionSummarySchema>;

/**
 * 进程重启后一张运行卡的恢复元数据（Issue #62）。
 *
 * `session:open` 对未终止的运行附带此项；渲染层据此显示「从 checkpoint 重建」。
 * 有未确认副作用时为不可用，而不是让用户点了才被服务层拒绝。
 */
export const runRecoverySchema = z.strictObject({
  available: z.boolean(),
  /** checkpoint 的 trace seq；重建后的新分段从这里续接。 */
  resumedFrom: z.number().int().nonnegative().optional(),
  /** rerun 的已发布 Workflow；重建前也要让运行卡显示正确的执行对象。 */
  workflowRef: workflowRefSchema.optional(),
  /** checkpoint 与账本里仍未确认的副作用；非空时禁止重建。 */
  pendingSideEffects: z.array(pendingSideEffectSchema),
  /** 不可重建的原因；`available` 为 true 时缺省。 */
  blockedReason: z
    .enum(['pending_side_effect', 'checkpoint_missing', 'checkpoint_invalid', 'mode_unwired'])
    .optional(),
});
export type RunRecovery = z.infer<typeof runRecoverySchema>;

export const runSummarySchema = z.strictObject({
  runId: idSchema,
  mode: runModeSchema,
  startedAt: z.iso.datetime(),
  terminal: terminalStateSchema.optional(),
  reportRef: idSchema.optional(),
  recovery: runRecoverySchema.optional(),
  /** Terminated runs only: the frozen budget/ending from `StoredRunExtras`. */
  budget: budgetSnapshotSchema.optional(),
  terminalReason: z.string().min(1).optional(),
  errorCode: errorCodeSchema.optional(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

/**
 * 一次运行的工具证据（Issue #82）：按 Trace 步骤给出可展开的摘要。
 *
 * 只带 `ToolResult.summary`（尾部、已按上下文上限截断）与审计字段；完整结果仍在
 * artifact，`summary` 不进日志、不拼提示词。`stepId` 来自 `ToolResult.stepId`，
 * 旧 Trace 没有时界面用步骤序号。
 */
export const runEvidenceStepSchema = z.strictObject({
  seq: z.number().int().positive(),
  stepId: idSchema.optional(),
  actionKind: toolNameSchema,
  status: z.enum(['success', 'failed', 'interrupted', 'skipped']),
  sideEffect: sideEffectLevelSchema,
  durationMs: z.number().int().nonnegative(),
  startedAt: z.iso.datetime(),
  /** 尾部摘要；只有实际执行、产生结果的步骤才有。 */
  summary: z.string().min(1).optional(),
  truncated: z.boolean().optional(),
});
export type RunEvidenceStep = z.infer<typeof runEvidenceStepSchema>;

export const runEvidenceSchema = z.strictObject({
  runId: idSchema,
  steps: z.array(runEvidenceStepSchema),
});
export type RunEvidence = z.infer<typeof runEvidenceSchema>;

export const sequencedRunEventSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  event: runEventSchema,
});
export type SequencedRunEvent = z.infer<typeof sequencedRunEventSchema>;

/**
 * 一批连续事件：升序、连续、无空洞（TRD §7.2）。主进程合批后分配 seq，渲染进程只
 * 信任这个连续性；任何越界批次直接判 `IPC_PAYLOAD_INVALID`。
 */
export const runEventBatchSchema = z
  .strictObject({
    runId: idSchema,
    seqFrom: z.number().int().nonnegative(),
    seqTo: z.number().int().nonnegative(),
    events: z.array(sequencedRunEventSchema).min(1),
    emittedAt: z.iso.datetime(),
  })
  .superRefine((batch, ctx) => {
    let expected = batch.seqFrom;
    for (const entry of batch.events) {
      if (entry.seq !== expected) {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: `expected seq ${expected}, got ${entry.seq}`,
        });
        return;
      }
      if (entry.event.runId !== batch.runId) {
        ctx.addIssue({
          code: 'custom',
          path: ['events'],
          message: `event.runId ${entry.event.runId} does not match batch.runId ${batch.runId}`,
        });
        return;
      }
      expected += 1;
    }
    if (batch.seqTo !== expected - 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['seqTo'],
        message: `seqTo ${batch.seqTo} does not match the last event seq ${expected - 1}`,
      });
    }
  });
export type RunEventBatch = z.infer<typeof runEventBatchSchema>;

export const runSnapshotSchema = z.strictObject({
  report: runReportSchema,
  lastSeq: z.number().int().nonnegative(),
  recent: z.array(sequencedRunEventSchema),
  pendingSideEffects: z.array(pendingSideEffectSchema),
});
export type RunSnapshot = z.infer<typeof runSnapshotSchema>;

/* --------------------------------------------------------------- goal / mode */

export const goalSubmitRequestSchema = z
  .strictObject({
    sessionId: idSchema.optional(),
    text: z.string().min(1),
    mode: runModeSchema,
    workflowRef: workflowRefSchema.optional(),
    windowBindingId: idSchema.optional(),
    /**
     * Chosen work folder (`work` only). It is not part of `RunRequest`: the
     * composition root turns it into the run's `WorkspaceContext` and the
     * existing path fence, so the request never carries a second fence source.
     */
    workspaceRoot: z.string().min(1).optional(),
    /** Start in read-only plan mode: a visible draft must be accepted before any producing effect. */
    planMode: z.boolean().optional(),
  })
  .superRefine((request, ctx) => {
    if (request.planMode === true && (request.mode === 'record' || request.mode === 'rerun')) {
      ctx.addIssue({
        code: 'custom',
        path: ['planMode'],
        message: 'planMode is only available for explore and work runs',
      });
    }
    if (request.mode === 'rerun' && request.workflowRef === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workflowRef'],
        message: 'rerun needs a workflowRef',
      });
    }
    if (request.mode === 'work' && request.workspaceRoot === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workspaceRoot'],
        message: 'work needs a workspaceRoot',
      });
    }
    if (request.mode !== 'work' && request.workspaceRoot !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['workspaceRoot'],
        message: 'only work carries a workspaceRoot',
      });
    }
  });
export type GoalSubmitRequest = z.infer<typeof goalSubmitRequestSchema>;

export const goalAcceptanceSchema = z.strictObject({
  sessionId: idSchema,
  messageId: idSchema,
  runId: idSchema.optional(),
  planId: idSchema.optional(),
  accepted: z.boolean(),
  warnings: z.array(noticeSchema).optional(),
  code: errorCodeSchema.optional(),
});
export type GoalAcceptance = z.infer<typeof goalAcceptanceSchema>;

/* ----------------------------------------------------------------- workspace */

/**
 * Work folder precheck (`work` only). The renderer cannot stat a path, so the
 * main process answers with the same fence facts the run will use. A failed
 * check is data, not an exception: the input stays editable and the submit
 * button stays disabled.
 */
export const workspaceCheckRequestSchema = z.strictObject({
  path: z.string().min(1),
});
export type WorkspaceCheckRequest = z.infer<typeof workspaceCheckRequestSchema>;

export const workspaceCheckReasonSchema = z.enum([
  'not_absolute',
  'missing',
  'not_directory',
  'not_writable',
]);
export type WorkspaceCheckReason = z.infer<typeof workspaceCheckReasonSchema>;

export const workspaceCheckResponseSchema = z.strictObject({
  ok: z.boolean(),
  /** Normalized absolute path (symlinks resolved) when `ok`. */
  path: z.string().min(1).optional(),
  reason: workspaceCheckReasonSchema.optional(),
});
export type WorkspaceCheckResponse = z.infer<typeof workspaceCheckResponseSchema>;

/** Native folder picker; `path` is absent when the user cancels. */
export const workspaceChooseResponseSchema = z.strictObject({
  path: z.string().min(1).optional(),
});
export type WorkspaceChooseResponse = z.infer<typeof workspaceChooseResponseSchema>;

/** 原生文件/目录选择器：只返回用户选中的路径，取消时没有 `path`。 */
export const pathChooseRequestSchema = z.strictObject({
  kind: z.enum(['file', 'directory']),
  title: z.string().min(1).max(80),
});
export type PathChooseRequest = z.infer<typeof pathChooseRequestSchema>;

/* ---------------------------------------------------------------------- record */

/**
 * 录制控制（FR-2）：被动捕获由主进程装配 `WindowsInputRecorder`，渲染层只拿
 * recordingId 与 trace 路径；停止后回 trace/步骤数，供编译器与复跑复用。
 */
export const recordStartRequestSchema = z.strictObject({
  /** 目标描述写进 trace.goal.text；缺省 `manual recording`。 */
  goalText: z.string().min(1).optional(),
  /** 缺省取 `gui-runtime.json` 的 taskGoalType。 */
  taskGoalType: z.string().min(1).optional(),
});
export type RecordStartRequest = z.infer<typeof recordStartRequestSchema>;

export const recordStartResponseSchema = z.strictObject({
  recordingId: idSchema,
  tracePath: z.string().min(1),
});
export type RecordStartResponse = z.infer<typeof recordStartResponseSchema>;

export const recordStopRequestSchema = z.strictObject({ recordingId: idSchema });
export type RecordStopRequest = z.infer<typeof recordStopRequestSchema>;

export const recordStopResponseSchema = z.strictObject({
  tracePath: z.string().min(1),
  /** Trace 里的步骤数。 */
  steps: z.number().int().nonnegative(),
  /** 人工动作数（点击 + 按键 + 等待）。 */
  actions: z.number().int().nonnegative(),
});
export type RecordStopResponse = z.infer<typeof recordStopResponseSchema>;

export const recordStatusRequestSchema = z.strictObject({
  recordingId: idSchema.optional(),
});
export type RecordStatusRequest = z.infer<typeof recordStatusRequestSchema>;

export const recordStatusResponseSchema = z.strictObject({
  active: z.boolean(),
  recordingId: idSchema.optional(),
  tracePath: z.string().min(1).optional(),
});
export type RecordStatusResponse = z.infer<typeof recordStatusResponseSchema>;

/* ---------------------------------------------------- correction / stop / resume */

export const CORRECTION_BOUNDARIES = ['before_input', 'waiting', 'after_input'] as const;
export const CORRECTION_EFFECTS = ['immediate', 'next_decision', 'after_verify'] as const;

export const correctionRequestSchema = z.strictObject({
  runId: idSchema,
  text: z.string().min(1),
  refs: z.array(evidenceRefSchema).optional(),
});
export type CorrectionRequest = z.infer<typeof correctionRequestSchema>;

export const correctionReceiptSchema = z
  .strictObject({
    accepted: z.boolean(),
    boundary: z.enum(CORRECTION_BOUNDARIES),
    effectAt: z.enum(CORRECTION_EFFECTS),
    /** 仅 `after_verify`：当前步骤 `timeoutMs` 的剩余值，界面不写死时间。 */
    maxWaitMs: z.number().int().positive().optional(),
  })
  .superRefine((receipt, ctx) => {
    if (receipt.effectAt === 'after_verify' && receipt.maxWaitMs === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxWaitMs'],
        message: 'after_verify receipts carry the remaining wait',
      });
    }
    if (receipt.effectAt !== 'after_verify' && receipt.maxWaitMs !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxWaitMs'],
        message: 'maxWaitMs only applies to the after_verify boundary',
      });
    }
  });
export type CorrectionReceipt = z.infer<typeof correctionReceiptSchema>;

export const stopReceiptSchema = z.strictObject({
  stopRequestedAt: z.iso.datetime(),
  boundary: z.enum(CORRECTION_BOUNDARIES),
});
export type StopReceipt = z.infer<typeof stopReceiptSchema>;

export const resumeReceiptSchema = z.strictObject({
  resumed: z.boolean(),
  pendingSideEffects: z.array(pendingSideEffectSchema),
  /** `continued` = 解除暂停锁；`rebuilt` = 从 checkpoint 重建了新循环（Issue #40）。 */
  kind: z.enum(['continued', 'rebuilt']),
  /** 重建时续接的 Trace 序号。 */
  resumedFrom: z.number().int().nonnegative().optional(),
});
export type ResumeReceipt = z.infer<typeof resumeReceiptSchema>;

export const resumeRunRequestSchema = z.strictObject({
  runId: idSchema,
  /** 明确要求从磁盘 checkpoint 重建；缺省时活跃运行按继续处理。 */
  fromCheckpoint: z.boolean().optional(),
});
export type ResumeRunRequest = z.infer<typeof resumeRunRequestSchema>;

/* ----------------------------------------------------------- authorization */

export const authorizationDecisionSchema = z.strictObject({
  authId: idSchema,
  scope: z.strictObject({
    runId: idSchema,
    stepId: idSchema,
    workflowVersion: idSchema.optional(),
  }),
  /**
   * Exact-effect decisions: approve/deny once, stop the task, or create an
   * exact low-risk rule after the UI preview. No allow-all value exists.
   */
  decision: effectDecisionSchema,
});
export type AuthorizationDecision = z.infer<typeof authorizationDecisionSchema>;

export const authReceiptSchema = z.strictObject({
  authId: idSchema,
  decision: effectDecisionSchema,
  recordedAt: z.iso.datetime(),
});
export type AuthReceipt = z.infer<typeof authReceiptSchema>;

/* ------------------------------------------------- exact-effect policy rules */

export const policyViewSchema = z.strictObject({
  mode: policyModeSchema,
  rules: z.array(effectRuleSchema),
});
export type PolicyView = z.infer<typeof policyViewSchema>;

export const policySetModeRequestSchema = z.strictObject({ mode: policyModeSchema });
export type PolicySetModeRequest = z.infer<typeof policySetModeRequestSchema>;

export const policyToggleRuleRequestSchema = z.strictObject({
  ruleId: idSchema,
  disabled: z.boolean(),
});
export type PolicyToggleRuleRequest = z.infer<typeof policyToggleRuleRequestSchema>;

export const policyDeleteRuleRequestSchema = z.strictObject({ ruleId: idSchema });
export type PolicyDeleteRuleRequest = z.infer<typeof policyDeleteRuleRequestSchema>;

/* ------------------------------------------------------------------ candidate */

export const candidateEvidenceSchema = evidenceRefSchema.safeExtend({
  available: z.boolean(),
  frameSha256: contentHashSchema.optional(),
});
export type CandidateEvidence = z.infer<typeof candidateEvidenceSchema>;

export const publishBlockerSchema = z.strictObject({
  code: errorCodeSchema,
  detail: idSchema.optional(),
  message: z.string().min(1),
});
export type PublishBlocker = z.infer<typeof publishBlockerSchema>;

export const candidateViewSchema = z.strictObject({
  candidate: candidateSchema,
  evidence: z.array(candidateEvidenceSchema),
  publishBlockers: z.array(publishBlockerSchema),
});
export type CandidateView = z.infer<typeof candidateViewSchema>;

/** diff 路径不得触碰元数据与权限子树（与 `contracts/candidate.ts` 同一条规则）。 */
const FORBIDDEN_EDIT_SEGMENTS: Readonly<Record<string, true>> = {
  permissions: true,
  version: true,
  schemaVersion: true,
  candidateId: true,
};

export const candidateEditRequestSchema = z
  .strictObject({
    candidateId: idSchema,
    edits: z.array(
      z.strictObject({
        path: idSchema,
        op: z.enum(['replace', 'add', 'remove']),
        value: z.unknown().optional(),
      }),
    ),
  })
  .superRefine((request, ctx) => {
    for (const edit of request.edits) {
      if (edit.path.split('/').some((segment) => FORBIDDEN_EDIT_SEGMENTS[segment] === true)) {
        ctx.addIssue({
          code: 'custom',
          path: ['edits'],
          message: 'edits must not touch metadata or permission fields',
        });
        return;
      }
    }
  });
export type CandidateEditRequest = z.infer<typeof candidateEditRequestSchema>;

export const publishedRefSchema = z.strictObject({
  candidateId: idSchema,
  version: idSchema,
  publishedAt: z.iso.datetime(),
  contentHash: contentHashSchema.optional(),
});
export type PublishedRef = z.infer<typeof publishedRefSchema>;

/* ------------------------------------------------------- capability / budget */

export const capabilitySnapshotSchema = z.strictObject({
  binding: z
    .strictObject({
      windowTitle: z.string(),
      windowClass: idSchema,
      clientArea: clientAreaSchema,
      dpi: z.number().positive(),
      windowMode: windowModeSchema,
    })
    .optional(),
  probe: inputProbeResultSchema.optional(),
  cache: z
    .strictObject({
      hit: z.boolean(),
      keyHash: contentHashSchema,
      verifiedAt: z.iso.datetime().optional(),
    })
    .optional(),
  foregroundConsent: z.strictObject({ grantedAt: z.iso.datetime(), scope: idSchema }).optional(),
  lastError: z
    .strictObject({
      code: errorCodeSchema,
      detail: idSchema.optional(),
      message: z.string().min(1),
    })
    .optional(),
});
export type CapabilitySnapshot = z.infer<typeof capabilitySnapshotSchema>;

export const capabilityEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('probe.progress'),
    jobId: idSchema,
    attempt: probeAttemptSchema,
  }),
  z.strictObject({
    type: z.literal('probe.completed'),
    jobId: idSchema,
    result: inputProbeResultSchema,
  }),
  z.strictObject({ type: z.literal('window.lost'), code: errorCodeSchema }),
]);
export type CapabilityEvent = z.infer<typeof capabilityEventSchema>;

export const scheduleSummarySchema = z.strictObject({
  scheduleId: idSchema,
  name: z.string().min(1),
  enabled: z.boolean(),
  nextRunAt: z.iso.datetime().optional(),
  lastResult: z.enum(['succeeded', 'failed', 'stopped', 'missed']).optional(),
  lockedBy: idSchema.optional(),
});
export type ScheduleSummary = z.infer<typeof scheduleSummarySchema>;

/**
 * 创建本地定时任务（LY-13）。`goalText` 与 `submitGoal` 同义；`workflowRef` 可选，
 * 提供时按已发布 Workflow 做无人值守资格校验（含 dangerous 拒绝），首版执行仍走
 * 目标探索路径（见 `docs/GUI-RUNTIME.md`）。
 */
export const scheduleCreateRequestSchema = z.strictObject({
  name: z.string().min(1).max(80),
  /** 五段式 cron：分 时 日 月 周。 */
  cron: z.string().min(1).max(120),
  /** 显式 IANA 时区，例如 `Asia/Hong_Kong`。 */
  timeZone: z.string().min(1).max(80),
  goalText: z.string().min(1).max(2000),
  workflowRef: workflowRefSchema.optional(),
});
export type ScheduleCreateRequest = z.infer<typeof scheduleCreateRequestSchema>;

export const scheduleCancelRequestSchema = z.strictObject({ scheduleId: idSchema });
export type ScheduleCancelRequest = z.infer<typeof scheduleCancelRequestSchema>;

/**
 * `schedules.json` 的持久化形状（TRD §9.7）。放在契约层是为了让主进程与测试共用
 * 同一份运行时校验；它不是 IPC 载荷，字段变更同样需要兼容旧文件。
 */
export const storedScheduleSchema = z.strictObject({
  scheduleId: idSchema,
  name: z.string().min(1).max(80),
  cron: z.string().min(1).max(120),
  timeZone: z.string().min(1).max(80),
  goalText: z.string().min(1).max(2000),
  workflowRef: workflowRefSchema.optional(),
  createdAt: z.iso.datetime(),
});
export type StoredSchedule = z.infer<typeof storedScheduleSchema>;

export const schedulesFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  updatedAt: z.iso.datetime(),
  schedules: z.array(storedScheduleSchema),
});
export type SchedulesFile = z.infer<typeof schedulesFileSchema>;

export const activitySummarySchema = z.strictObject({
  runs: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  stopped: z.number().int().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  /** 价目未知时为 `null`，界面显示「—」。 */
  costUsd: z.number().nonnegative().nullable(),
});
export type ActivitySummary = z.infer<typeof activitySummarySchema>;

/* ------------------------------------------------------------- runtime config */

/**
 * `<dataRoot>/gui-runtime.json` 的界面通道（首启配置）。
 *
 * `config` 故意保持宽松：真正字段校验在服务层复用 `parseGuiRuntimeConfig`，界面
 * 只负责展示与回填。`error` 是文件存在但不可用时的结构化原因，不影响读取通道本身
 * 成功返回——缺文件是首次启动的正常状态（`exists: false, error: null`）。
 */
export const runtimeConfigDocumentSchema = z.record(z.string(), z.unknown());
export type RuntimeConfigDocument = z.infer<typeof runtimeConfigDocumentSchema>;

export const runtimeConfigIssueSchema = z.strictObject({
  code: errorCodeSchema,
  message: z.string().min(1),
});
export type RuntimeConfigIssue = z.infer<typeof runtimeConfigIssueSchema>;

/**
 * 密钥状态只描述「哪里配了」，从不包含明文，也不读取文件内容。
 * `hasKey` / `credentialSource` 是 T03 ConfigAuthority 的脱敏状态；旧字段保留
 * 给既有界面兼容，不再扫描 `.secrets`。
 */
export const credentialStatusSchema = z.strictObject({
  envDetected: z.boolean(),
  envNames: z.array(z.string().min(1)).max(8),
  secretsDetected: z.boolean(),
  secretsPath: z.string().min(1).optional(),
  keyFile: z.string().min(1).optional(),
  hasKey: z.boolean().optional(),
  credentialSource: z.enum(['vault', 'session-env', 'none']).optional(),
});
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

export const factSourceSchema = z.enum(['reported', 'measured', 'configured', 'unknown']);
export type FactSource = z.infer<typeof factSourceSchema>;

export type ModelFact<T> = {
  readonly value: T | null;
  readonly source: FactSource;
  readonly asOf?: string;
};

export const modelFactSchema = <T extends z.ZodType>(valueSchema: T) =>
  z.strictObject({
    value: valueSchema.nullable(),
    source: factSourceSchema,
    asOf: z.iso.datetime().optional(),
  });

export const modelPricingFactSchema = z.strictObject({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().nullable(),
  cacheWritePerMTok: z.number().nonnegative().nullable(),
  currency: z.literal('USD'),
});
export type ModelPricingFact = z.infer<typeof modelPricingFactSchema>;

export const modelCacheFactSchema = z.strictObject({
  mode: z.enum(['cache_control', 'prompt_cache_key', 'none', 'unknown']),
  supported: z.boolean().nullable(),
});
export type ModelCacheFact = z.infer<typeof modelCacheFactSchema>;

export const discoveryActionSchema = z.enum(['retry', 'check_address', 'change_key']);
export type DiscoveryAction = z.infer<typeof discoveryActionSchema>;

export const discoveryErrorCodeSchema = z.enum([
  'credential_missing',
  'credential_expired',
  'credential_scope_mismatch',
  'credential_stale',
  'credential_rejected',
  'access_denied',
  'invalid_base_url',
  'https_required',
  'invalid_endpoint_id',
  'invalid_revision',
  'models_not_supported',
  'redirect_blocked',
  'response_too_large',
  'invalid_response',
  'timeout',
  'aborted',
  'network_error',
  'rate_limited',
  'server_error',
  'http_error',
  'empty_list',
  'no_compatible_model',
  'probe_rejected',
  'model_not_found',
  'model_not_usable',
]);
export type DiscoveryErrorCode = z.infer<typeof discoveryErrorCodeSchema>;

export const modelProbeCostEstimateSchema = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
});
export type ModelProbeCostEstimate = z.infer<typeof modelProbeCostEstimateSchema>;

export const modelProbeUsageSchema = z.strictObject({
  inputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  totalTokens: z.number().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
});
export type ModelProbeUsage = z.infer<typeof modelProbeUsageSchema>;

export const modelVerificationSchema = z.strictObject({
  ok: z.boolean(),
  requestId: z.string().min(1),
  requestedModelId: z.string().min(1),
  reasoning: modelFactSchema(z.boolean()),
  tools: modelFactSchema(z.boolean()),
  imageInput: modelFactSchema(z.boolean()),
  costEstimate: modelProbeCostEstimateSchema,
  usage: modelProbeUsageSchema.optional(),
  errorCode: discoveryErrorCodeSchema.optional(),
  message: z.string().min(1).optional(),
  at: z.iso.datetime(),
});
export type ModelVerification = z.infer<typeof modelVerificationSchema>;

export const modelProbeSchema = z.strictObject({
  ok: z.boolean(),
  modelId: z.string().min(1),
  requestId: z.string().min(1),
  at: z.iso.datetime(),
  reasoning: modelFactSchema(z.boolean()),
  tools: modelFactSchema(z.boolean()),
  imageInput: modelFactSchema(z.boolean()),
  costEstimate: modelProbeCostEstimateSchema,
  latencyMs: z.number().nonnegative(),
  errorCode: discoveryErrorCodeSchema.optional(),
  message: z.string().min(1).optional(),
  actions: z.array(discoveryActionSchema).max(3).optional(),
  httpStatus: z.number().int().positive().optional(),
  usage: modelProbeUsageSchema.optional(),
});
export type ModelProbe = z.infer<typeof modelProbeSchema>;

/** One model advertised by an OpenAI-compatible endpoint (`GET {base}/models`). */
export const modelChoiceSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  contextWindow: modelFactSchema(z.number().int().positive()),
  maxOutputTokens: modelFactSchema(z.number().int().positive()),
  imageInput: modelFactSchema(z.boolean()),
  tools: modelFactSchema(z.boolean()),
  pricing: modelFactSchema(modelPricingFactSchema),
  cache: modelFactSchema(modelCacheFactSchema),
  status: z.enum(['candidate', 'verified']),
  verification: modelVerificationSchema.optional(),
});
export type ModelChoiceView = z.infer<typeof modelChoiceSchema>;

/**
 * Model settings saved through ConfigAuthority; a new user can finish
 * onboarding with only key + model without a full window config.
 */
export const modelSettingsSchema = z.strictObject({
  baseUrl: z.string().min(1).optional(),
  modelId: z.string().min(1),
  selection: z.enum(['auto', 'pinned']).optional(),
  contextWindowTokens: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type ModelSettings = z.infer<typeof modelSettingsSchema>;

export const modelStageRequestSchema = z.strictObject({
  apiKey: z.string().min(1).max(8192),
  baseUrl: z.string().min(1).optional(),
  revision: z.number().int().nonnegative(),
});
export type ModelStageRequest = z.infer<typeof modelStageRequestSchema>;

export const modelStageResponseSchema = z.strictObject({
  credentialId: z.string().min(1),
  revision: z.number().int().nonnegative(),
});
export type ModelStageResponse = z.infer<typeof modelStageResponseSchema>;

export const modelDiscoverRequestSchema = z.strictObject({
  baseUrl: z.string().min(1),
  credentialId: z.string().min(1).optional(),
  revision: z.number().int().nonnegative(),
  probeModelId: z.string().min(1).optional(),
  probe: z.boolean().optional(),
});
export type ModelDiscoverRequest = z.infer<typeof modelDiscoverRequestSchema>;

export const modelDiscoverResponseSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  status: z.enum(['ok', 'empty', 'failed']),
  models: z.array(modelChoiceSchema),
  recommendedId: z.string().min(1).optional(),
  errorCode: discoveryErrorCodeSchema.optional(),
  message: z.string().min(1).optional(),
  actions: z.array(discoveryActionSchema).max(3).optional(),
  requestId: z.string().min(1).optional(),
  path: z.string().optional(),
  reasons: z.array(z.string()).optional(),
  catalogReadable: z.boolean().optional(),
  usable: z.boolean().optional(),
  requestedModelId: z.string().min(1).optional(),
  probe: modelProbeSchema.optional(),
  at: z.iso.datetime().optional(),
});
export type ModelDiscoverResponse = z.infer<typeof modelDiscoverResponseSchema>;

export const modelSaveRequestSchema = z.strictObject({
  baseUrl: z.string().min(1).optional(),
  modelId: z.string().min(1),
  selection: z.enum(['auto', 'pinned']).optional(),
  contextWindowTokens: z.number().int().positive().nullable().optional(),
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  revision: z.number().int().nonnegative(),
});
export type ModelSaveRequest = z.infer<typeof modelSaveRequestSchema>;

export const modelSaveResponseSchema = z.strictObject({
  savedAt: z.iso.datetime(),
  revision: z.number().int().nonnegative(),
  settings: modelSettingsSchema,
  credential: credentialStatusSchema,
});
export type ModelSaveResponse = z.infer<typeof modelSaveResponseSchema>;

export const runtimeConfigGetResponseSchema = z.strictObject({
  path: z.string().min(1),
  exists: z.boolean(),
  config: runtimeConfigDocumentSchema.nullable(),
  error: runtimeConfigIssueSchema.nullable(),
  credential: credentialStatusSchema,
  /** Model-only settings and their revision from ConfigAuthority. */
  modelSettings: modelSettingsSchema.nullable().optional(),
  modelRevision: z.number().int().nonnegative().optional(),
});
export type RuntimeConfigGetResponse = z.infer<typeof runtimeConfigGetResponseSchema>;

export const runtimeConfigSaveRequestSchema = z.strictObject({
  config: runtimeConfigDocumentSchema,
});
export type RuntimeConfigSaveRequest = z.infer<typeof runtimeConfigSaveRequestSchema>;

export const runtimeConfigSaveResponseSchema = z.strictObject({
  path: z.string().min(1),
  savedAt: z.iso.datetime(),
  credential: credentialStatusSchema,
});
export type RuntimeConfigSaveResponse = z.infer<typeof runtimeConfigSaveResponseSchema>;

/* ---------------------------------------------------------------- asset views */

/**
 * 本地资产库只读视图（TRD §3.12、§9.1–§9.2）。
 *
 * 渲染进程只拿元数据与文件清单（path/sha256/bytes），文件内容永不过 IPC；
 * 导出与导入仍走 CLI（TRD §9.6）。`profile` 可以出现在响应里（资产库实有类型），
 * 但通道过滤只开放 `workflow` / `skill`。
 */
export const assetKindSchema = z.enum(['workflow', 'skill', 'profile']);
export type AssetKind = z.infer<typeof assetKindSchema>;

/** 通道过滤只接受 TRD §3.12 列出的两类。 */
export const assetListKindSchema = z.enum(['workflow', 'skill']);

export const assetVersionStatusSchema = z.enum(['candidate', 'published', 'stale', 'archived']);
export type AssetVersionStatus = z.infer<typeof assetVersionStatusSchema>;

export const assetFileEntrySchema = z.strictObject({
  path: z.string().min(1).max(1024),
  sha256: contentHashSchema,
  bytes: z.number().int().nonnegative(),
});
export type AssetFileEntryView = z.infer<typeof assetFileEntrySchema>;

export const assetVersionSummarySchema = z.strictObject({
  version: z.string().min(1).max(128),
  contentHash: contentHashSchema,
  status: assetVersionStatusSchema,
  createdAt: z.iso.datetime(),
  publishedAt: z.iso.datetime().optional(),
});
export type AssetVersionSummary = z.infer<typeof assetVersionSummarySchema>;

export const assetSummarySchema = z.strictObject({
  assetId: idSchema,
  kind: assetKindSchema,
  currentVersion: z.string().min(1).max(128).optional(),
  currentStatus: assetVersionStatusSchema.optional(),
  versions: z.array(assetVersionSummarySchema),
  updatedAt: z.iso.datetime(),
});
export type AssetSummary = z.infer<typeof assetSummarySchema>;

export const assetViewSchema = z.strictObject({
  assetId: idSchema,
  kind: assetKindSchema,
  version: z.string().min(1).max(128),
  contentHash: contentHashSchema,
  createdAt: z.iso.datetime(),
  status: assetVersionStatusSchema,
  /** 当前指针版本；请求了历史版本时仍给出，供界面标注「当前」。 */
  currentVersion: z.string().min(1).max(128).optional(),
  files: z.array(assetFileEntrySchema),
  publishBlockers: z.array(publishBlockerSchema),
});
export type AssetView = z.infer<typeof assetViewSchema>;

export const assetListRequestSchema = z.strictObject({
  kind: assetListKindSchema.optional(),
  query: z.string().min(1).max(200).optional(),
});
export type AssetListRequest = z.infer<typeof assetListRequestSchema>;

export const assetGetRequestSchema = z.strictObject({
  assetId: idSchema,
  version: z.string().min(1).max(128).optional(),
});
export type AssetGetRequest = z.infer<typeof assetGetRequestSchema>;

export const assetVersionsRequestSchema = z.strictObject({ assetId: idSchema });
export type AssetVersionsRequest = z.infer<typeof assetVersionsRequestSchema>;

/* ----------------------------------------------------------------- settings */

/**
 * 非敏感设置（TRD §3.12、§9.4）。
 *
 * 模型档案名称与语言；模型端点及其凭据由独立的模型配置入口管理。
 */
export const settingsLanguageSchema = z.literal('zh-CN');

export const settingsViewSchema = z.strictObject({
  modelProfileName: z.string().min(1).max(120).optional(),
  language: settingsLanguageSchema,
});
export type SettingsView = z.infer<typeof settingsViewSchema>;

export const settingsUpdateSchema = z
  .strictObject({
    modelProfileName: z.string().min(1).max(120).optional(),
    language: settingsLanguageSchema.optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: 'at least one settings field is required',
  });
export type SettingsUpdate = z.infer<typeof settingsUpdateSchema>;

/** `<dataRoot>/settings.json` 的持久化形状（TRD §9.3 原子写）。 */
export const storedSettingsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  modelProfileName: z.string().min(1).max(120).optional(),
  language: settingsLanguageSchema,
  updatedAt: z.iso.datetime(),
});
export type StoredSettings = z.infer<typeof storedSettingsSchema>;

/* --------------------------------------------------------------------- logs */

/**
 * 只读日志视图（Issue #42、TRD §7.10A）。
 *
 * 通道只暴露数据根下登记过的日志/审计文件；`fileId` 是相对路径，不是任意文件路径。
 * 读取有文件大小上限（超出拒绝，不截断伪装成功）与行数/字符上限（返回尾部并标记
 * `truncated`）。没有清空、写入或删除通道。
 */
export const logAreaSchema = z.enum([
  'settings',
  'skill',
  'schedule',
  'trace',
  'candidate',
  'publish',
]);
export type LogArea = z.infer<typeof logAreaSchema>;

export const logFileSummarySchema = z.strictObject({
  /** 相对数据根的登记路径，例如 `settings-audit.jsonl`、`traces/<runId>/trace.jsonl`。 */
  fileId: z.string().min(1).max(512),
  area: logAreaSchema,
  bytes: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime(),
});
export type LogFileSummary = z.infer<typeof logFileSummarySchema>;

export const logListRequestSchema = z.strictObject({ area: logAreaSchema.optional() });
export type LogListRequest = z.infer<typeof logListRequestSchema>;

export const logReadRequestSchema = z.strictObject({
  fileId: z.string().min(1).max(512),
  /** 返回尾部行数；默认 200，上限 1000。 */
  maxLines: z.number().int().positive().max(1000).optional(),
});
export type LogReadRequest = z.infer<typeof logReadRequestSchema>;

export const logReadResponseSchema = z.strictObject({
  fileId: z.string().min(1).max(512),
  area: logAreaSchema,
  /** 已按上限裁成尾部的行；每行最多 2048 字符。 */
  lines: z.array(z.string().max(2048)).max(1000),
  /** 文件尾部之外还有内容，或响应字符预算截断了更早的行。 */
  truncated: z.boolean(),
  bytes: z.number().int().nonnegative(),
  modifiedAt: z.iso.datetime(),
});
export type LogReadResponse = z.infer<typeof logReadResponseSchema>;

/* ------------------------------------------------------------------- session */

/** Strict action-journal entry shape returned by `session:resume` (T16). */
export const actionJournalEntrySchema = z.strictObject({
  runId: idSchema,
  stepId: idSchema,
  actionId: idSchema,
  actionDigest: idSchema,
  intent: z.string().min(1),
  sideEffect: sideEffectLevelSchema,
  recordedAt: z.iso.datetime(),
  status: z.enum(['intent', 'dispatching', 'not_sent', 'sent', 'unknown']),
  dispatchDetail: z.string().min(1).optional(),
  dispatchedAt: z.iso.datetime().optional(),
  verification: z
    .strictObject({
      passed: z.boolean(),
      assertions: z.array(assertionResultSchema),
      evidenceRefs: z.array(evidenceRefSchema).optional(),
      frameSha256: contentHashSchema.optional(),
      note: z.string().min(1).optional(),
      recordedAt: z.iso.datetime(),
    })
    .optional(),
  lastRecordedAt: z.iso.datetime(),
});
export type ActionJournalEntryView = z.infer<typeof actionJournalEntrySchema>;

export const RESTORE_BLOCKED_REASONS = [
  'session_invalid',
  'session_missing',
  'run_missing',
  'checkpoint_missing',
  'checkpoint_invalid',
  'journal_invalid',
  'pending_side_effect',
  'action_outcome_unknown',
  'trace_invalid',
  'trace_mismatch',
  'ledger_invalid',
  'workspace_mismatch',
] as const;
export const restoreBlockedReasonSchema = z.enum(RESTORE_BLOCKED_REASONS);
export type RestoreBlockedReason = z.infer<typeof restoreBlockedReasonSchema>;

const resumeTraceIntegritySchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  sha256: contentHashSchema,
  tornBytes: z.number().int().nonnegative(),
});

/** Work rounds store a goal item without `mode`; GUI items use the full shape. */
const resumeConversationItemSchema = z.union([
  conversationItemSchema,
  z.strictObject({
    kind: z.literal('user_goal'),
    itemId: idSchema,
    text: z.string().min(1),
    at: z.iso.datetime(),
  }),
]);

/** Strict `ResumeView` response for `capyagent:session:resume` (T16). */
export const resumeViewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  sessionId: idSchema,
  runId: idSchema,
  source: z.enum(['gui', 'work']).optional(),
  mode: runModeSchema.optional(),
  status: z.enum(['ready', 'blocked', 'terminal', 'missing']),
  available: z.boolean(),
  readOnly: z.boolean(),
  resumedFrom: z.number().int().nonnegative().optional(),
  checkpoint: runCheckpointSchema.optional(),
  traceSeq: z.number().int().nonnegative().optional(),
  traceIntegrity: resumeTraceIntegritySchema.optional(),
  tailRepaired: z.boolean(),
  workflowRef: workflowRefSchema.optional(),
  budget: budgetSnapshotSchema.optional(),
  ledgerSpend: budgetSnapshotSchema.optional(),
  restoredSpend: budgetSnapshotSchema.optional(),
  pendingSideEffects: z.array(pendingSideEffectSchema),
  pendingActions: z.array(actionJournalEntrySchema),
  recoveredNotSent: z.array(actionJournalEntrySchema),
  blockedReason: restoreBlockedReasonSchema.optional(),
  detail: z.string().min(1).optional(),
  terminal: terminalStateSchema.optional(),
  terminalReason: z.string().min(1).optional(),
  items: z.array(resumeConversationItemSchema),
  history: historyLayerSchema.optional(),
  summarySource: z.enum(['model', 'deterministic']).optional(),
  requiresProbe: z.boolean(),
  discarded: z.strictObject({
    leases: z.literal(true),
    handles: z.literal(true),
    approvals: z.literal(true),
  }),
  checkpointPreserved: z.boolean(),
  sessionUpdatedAt: z.string().min(1).optional(),
});
export type ResumeView = z.infer<typeof resumeViewSchema>;

export const sessionResumeRequestSchema = z.strictObject({
  sessionId: idSchema,
  runId: idSchema,
});
export type SessionResumeRequest = z.infer<typeof sessionResumeRequestSchema>;

export const sessionViewSchema = z.strictObject({
  session: sessionSummarySchema,
  items: z.array(conversationItemSchema),
  runs: z.array(runSummarySchema),
  candidates: z.array(candidateViewSchema),
  activeRun: runSnapshotSchema.optional(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

/* ------------------------------------------------------------------ channels */

const emptyRequest = z.strictObject({});
/** 无返回值的通道在 JSON 线上回传 `null`（`undefined` 无法序列化）。 */
const voidResponse = z.null();

/** invoke 通道 → 请求/响应载荷。键即通道名，顺序与 TRD §7.2 表格一致。 */
export const IPC_INVOKE_CHANNELS = {
  'capyagent:session:list': { request: emptyRequest, response: z.array(sessionSummarySchema) },
  'capyagent:session:open': {
    request: z.strictObject({ sessionId: idSchema }),
    response: sessionViewSchema,
  },
  'capyagent:session:resume': {
    request: sessionResumeRequestSchema,
    response: resumeViewSchema,
  },
  'capyagent:goal:submit': { request: goalSubmitRequestSchema, response: goalAcceptanceSchema },
  'capyagent:workspace:check': {
    request: workspaceCheckRequestSchema,
    response: workspaceCheckResponseSchema,
  },
  'capyagent:workspace:choose': { request: emptyRequest, response: workspaceChooseResponseSchema },
  'capyagent:path:choose': {
    request: pathChooseRequestSchema,
    response: workspaceChooseResponseSchema,
  },
  'capyagent:record:start': {
    request: recordStartRequestSchema,
    response: recordStartResponseSchema,
  },
  'capyagent:record:stop': { request: recordStopRequestSchema, response: recordStopResponseSchema },
  'capyagent:record:status': {
    request: recordStatusRequestSchema,
    response: recordStatusResponseSchema,
  },
  'capyagent:run:subscribe': {
    request: z.strictObject({
      runId: idSchema,
      fromSeq: z.number().int().nonnegative(),
    }),
    response: z.strictObject({ lastSeq: z.number().int().nonnegative() }),
  },
  'capyagent:run:snapshot': {
    request: z.strictObject({ runId: idSchema }),
    response: runSnapshotSchema,
  },
  'capyagent:run:evidence': {
    request: z.strictObject({ runId: idSchema }),
    response: runEvidenceSchema,
  },
  'capyagent:run:correct': {
    request: correctionRequestSchema,
    response: correctionReceiptSchema,
  },
  'capyagent:run:stop': {
    request: z.strictObject({ runId: idSchema }),
    response: stopReceiptSchema,
  },
  'capyagent:run:interruptStep': {
    request: z.strictObject({ runId: idSchema }),
    response: cancelStepResultSchema,
  },
  'capyagent:run:cancelWorker': {
    request: z.strictObject({ runId: idSchema, agentId: idSchema }),
    response: z.strictObject({ accepted: z.boolean() }),
  },
  'capyagent:run:pause': { request: z.strictObject({ runId: idSchema }), response: voidResponse },
  'capyagent:run:resume': {
    request: resumeRunRequestSchema,
    response: resumeReceiptSchema,
  },
  'capyagent:candidate:get': {
    request: z.strictObject({ candidateId: idSchema }),
    response: candidateViewSchema,
  },
  'capyagent:candidate:edit': {
    request: candidateEditRequestSchema,
    response: z.strictObject({ candidateId: idSchema }),
  },
  'capyagent:candidate:publish': {
    request: z.strictObject({
      candidateId: idSchema,
      acknowledgedBadges: z.array(z.string().min(1)),
    }),
    response: publishedRefSchema,
  },
  'capyagent:candidate:validate': {
    request: z.strictObject({ candidateId: idSchema }),
    response: validationSummarySchema,
  },
  'capyagent:candidate:validate:cancel': {
    request: z.strictObject({ candidateId: idSchema }),
    response: voidResponse,
  },
  'capyagent:candidate:reject': {
    request: z.strictObject({ candidateId: idSchema, reason: z.string().min(1).optional() }),
    response: voidResponse,
  },
  'capyagent:auth:respond': {
    request: authorizationDecisionSchema,
    response: authReceiptSchema,
  },
  'capyagent:policy:get': { request: emptyRequest, response: policyViewSchema },
  'capyagent:policy:setMode': {
    request: policySetModeRequestSchema,
    response: policyViewSchema,
  },
  'capyagent:policy:toggleRule': {
    request: policyToggleRuleRequestSchema,
    response: policyViewSchema,
  },
  'capyagent:policy:deleteRule': {
    request: policyDeleteRuleRequestSchema,
    response: policyViewSchema,
  },
  'capyagent:policy:revokeAll': { request: emptyRequest, response: policyViewSchema },
  'capyagent:capability:get': { request: emptyRequest, response: capabilitySnapshotSchema },
  'capyagent:capability:listWindows': {
    request: windowFilterSchema,
    response: z.array(windowSummarySchema),
  },
  'capyagent:capability:bind': {
    request: windowTargetSchema,
    response: z.strictObject({ jobId: idSchema }),
  },
  'capyagent:capability:reprobe': {
    request: z.strictObject({ reason: z.enum(['user_request', 'input_anomaly']) }),
    response: z.strictObject({ jobId: idSchema }),
  },
  'capyagent:budget:get': {
    request: z.strictObject({ runId: idSchema.optional() }),
    response: z.strictObject({ snapshot: budgetSnapshotSchema }),
  },
  'capyagent:schedule:list': { request: emptyRequest, response: z.array(scheduleSummarySchema) },
  'capyagent:schedule:create': {
    request: scheduleCreateRequestSchema,
    response: scheduleSummarySchema,
  },
  'capyagent:schedule:cancel': {
    request: scheduleCancelRequestSchema,
    response: voidResponse,
  },
  'capyagent:activity:today': { request: emptyRequest, response: activitySummarySchema },
  'capyagent:runtime-config:get': {
    request: emptyRequest,
    response: runtimeConfigGetResponseSchema,
  },
  'capyagent:runtime-config:save': {
    request: runtimeConfigSaveRequestSchema,
    response: runtimeConfigSaveResponseSchema,
  },
  'capyagent:runtime-config:open': { request: emptyRequest, response: voidResponse },
  'capyagent:model:stage': {
    request: modelStageRequestSchema,
    response: modelStageResponseSchema,
  },
  'capyagent:model:discover': {
    request: modelDiscoverRequestSchema,
    response: modelDiscoverResponseSchema,
  },
  'capyagent:model:save': { request: modelSaveRequestSchema, response: modelSaveResponseSchema },
  'capyagent:asset:list': {
    request: assetListRequestSchema,
    response: z.array(assetSummarySchema),
  },
  'capyagent:asset:get': { request: assetGetRequestSchema, response: assetViewSchema },
  'capyagent:asset:versions': {
    request: assetVersionsRequestSchema,
    response: z.array(assetVersionSummarySchema),
  },
  'capyagent:settings:get': { request: emptyRequest, response: settingsViewSchema },
  'capyagent:settings:set': { request: settingsUpdateSchema, response: settingsViewSchema },
  'capyagent:logs:list': {
    request: logListRequestSchema,
    response: z.array(logFileSummarySchema).max(200),
  },
  'capyagent:logs:read': { request: logReadRequestSchema, response: logReadResponseSchema },
  'capyagent:memory:list': {
    request: z.strictObject({ scope: memoryScopeSchema.optional() }),
    response: z.array(memoryFactSchema),
  },
  'capyagent:memory:save': {
    request: z.strictObject({
      fact: memoryFactInputSchema,
      expectedRev: z.number().int().nonnegative(),
    }),
    response: memoryFactSchema,
  },
  'capyagent:memory:forget': {
    request: z.strictObject({
      id: z.string().min(1),
      expectedRev: z.number().int().nonnegative(),
    }),
    response: memoryTombstoneSchema,
  },
  'capyagent:plugin:register': {
    request: serverSpecSchema,
    response: pluginServerListingSchema,
  },
  'capyagent:plugin:list': {
    request: pluginListRequestSchema,
    response: z.array(pluginServerListingSchema),
  },
  'capyagent:plugin:enable': {
    request: pluginServerRefSchema,
    response: pluginServerListingSchema,
  },
  'capyagent:plugin:disable': {
    request: pluginServerRefSchema,
    response: pluginServerListingSchema,
  },
  'capyagent:plugin:remove': {
    request: pluginServerRefSchema,
    response: voidResponse,
  },
  'capyagent:plugin:disclosure': {
    request: pluginDisclosureRequestSchema,
    response: pluginServerDisclosureSchema,
  },
  'capyagent:plan:get': {
    request: planGetRequestSchema,
    response: z.strictObject({
      plan: planSchema,
      events: z.array(planEventSchema),
    }),
  },
  'capyagent:plan:revise': {
    request: planReviseRequestSchema,
    response: receiptSchema(planSchema),
  },
  'capyagent:plan:accept': {
    request: planDecisionRequestSchema,
    response: receiptSchema(planSchema),
  },
  'capyagent:plan:reject': {
    request: planDecisionRequestSchema,
    response: receiptSchema(planSchema),
  },
} as const;

/** event 通道：只允许主进程 → 渲染进程。 */
export const IPC_EVENT_CHANNELS = {
  'capyagent:run:event': runEventBatchSchema,
  'capyagent:capability:event': capabilityEventSchema,
} as const;

export type InvokeChannelName = keyof typeof IPC_INVOKE_CHANNELS;
export type EventChannelName = keyof typeof IPC_EVENT_CHANNELS;
export type InvokeRequestOf<C extends InvokeChannelName> = z.infer<
  (typeof IPC_INVOKE_CHANNELS)[C]['request']
>;
export type InvokeResponseOf<C extends InvokeChannelName> = z.infer<
  (typeof IPC_INVOKE_CHANNELS)[C]['response']
>;

export const INVOKE_CHANNELS = Object.keys(IPC_INVOKE_CHANNELS) as InvokeChannelName[];
export const EVENT_CHANNELS = Object.keys(IPC_EVENT_CHANNELS) as EventChannelName[];

const CHANNEL_NAME_PATTERN =
  /^capyagent:(session|goal|record|run|candidate|auth|policy|capability|budget|schedule|activity|runtime-config|model|asset|settings|logs|path|plugin|plan):[a-z][A-Za-z]*$/;

export function isInvokeChannel(channel: string): channel is InvokeChannelName {
  return Object.hasOwn(IPC_INVOKE_CHANNELS, channel);
}

export type IpcFailure = {
  ok: false;
  code: 'IPC_CHANNEL_UNKNOWN' | 'IPC_PAYLOAD_INVALID' | 'IPC_RESPONSE_INVALID';
  message: string;
  issues?: readonly string[];
};

function issuesOf(error: z.ZodError): readonly string[] {
  return error.issues.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`);
}

/**
 * 渲染进程侧请求校验：通道不在白名单 → `IPC_CHANNEL_UNKNOWN`；载荷不合法 →
 * `IPC_PAYLOAD_INVALID`。preload 与主进程会再校验一次（TRD §7.2）。
 */
export function parseInvokeRequest<C extends InvokeChannelName>(
  channel: C,
  payload: unknown,
): { ok: true; channel: C; payload: InvokeRequestOf<C> } | IpcFailure;
export function parseInvokeRequest(
  channel: string,
  payload: unknown,
): { ok: true; channel: InvokeChannelName; payload: unknown } | IpcFailure;
export function parseInvokeRequest(
  channel: string,
  payload: unknown,
): { ok: true; channel: InvokeChannelName; payload: unknown } | IpcFailure {
  if (!CHANNEL_NAME_PATTERN.test(channel) || !isInvokeChannel(channel)) {
    return { ok: false, code: ERROR.IPC_CHANNEL_UNKNOWN, message: `unknown channel: ${channel}` };
  }
  const parsed = IPC_INVOKE_CHANNELS[channel].request.safeParse(payload);
  if (!parsed.success) {
    return {
      ok: false,
      code: ERROR.IPC_PAYLOAD_INVALID,
      message: `invalid payload for ${channel}`,
      issues: issuesOf(parsed.error),
    };
  }
  return { ok: true, channel, payload: parsed.data };
}

/** 渲染进程侧响应校验：`IPC_RESPONSE_INVALID` 时允许重试一次（TRD §7.2）。 */
export function parseInvokeResult<C extends InvokeChannelName>(
  channel: C,
  raw: unknown,
): { ok: true; data: InvokeResponseOf<C> } | IpcFailure {
  // Indexing the literal map with a generic key yields a union of all response
  // schemas; runtime validation still uses the requested channel's schema, and the
  // result is narrowed back to `InvokeResponseOf<C>` at the return.
  const responseSchema: z.ZodType = IPC_INVOKE_CHANNELS[channel].response;
  const envelope = ipcResultSchema(responseSchema).safeParse(raw);
  if (!envelope.success) {
    return {
      ok: false,
      code: ERROR.IPC_RESPONSE_INVALID,
      message: `invalid response for ${channel}`,
      issues: issuesOf(envelope.error),
    };
  }
  if (!envelope.data.ok) {
    return {
      ok: false,
      code: ERROR.IPC_RESPONSE_INVALID,
      message: `error envelope for ${channel}: ${envelope.data.message}`,
    };
  }
  return { ok: true, data: envelope.data.data as InvokeResponseOf<C> };
}
