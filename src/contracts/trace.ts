import { z } from 'zod';
import { frameRefSchema, regionSchema, sideEffectLevelSchema } from './common.js';
import {
  envFingerprintSchema,
  inputAxisSchema,
  mouseButtonSchema,
  pointerClickCountSchema,
} from './device.js';
import { gameProfileRefSchema } from './game.js';
import { hostActionKindSchema } from './host.js';
import { cacheObservationSchema, toolResultSchema } from './model.js';
import { workspaceContextSchema } from './run.js';
import { assertionResultSchema, assertionSchema, workflowRefSchema } from './workflow.js';

/**
 * Trace 契约（TRD §3.6、§5.5）。
 *
 * Trace 是一次运行或录制的完整证据，只追加、不改写；帧以文件存储，Trace 只保存
 * 引用与校验和。复跑 Trace（`source='replay'`）不进编译器，录制 Trace 不含模型调用。
 */

export const traceSourceSchema = z.enum(['exploration', 'recording', 'replay', 'probe']);
export type TraceSource = z.infer<typeof traceSourceSchema>;

export const traceResultSchema = z.enum([
  'success',
  'failure',
  'aborted',
  'budget_exhausted',
  'incomplete',
]);
export type TraceResult = z.infer<typeof traceResultSchema>;

export const traceGoalSchema = z.strictObject({
  text: z.string().min(1),
  taskGoalType: z.string().min(1),
  /** Window runs require ≥1; `work` traces carry an empty array (TRD §3.9A). */
  goalAssertions: z.array(assertionSchema),
});
export type TraceGoal = z.infer<typeof traceGoalSchema>;

/** 录制的可定位目标；`normalized` 需要坐标，`template` / `ocr` 需要对应标识。 */
export const recordedTargetSchema = z
  .strictObject({
    strategy: z.enum(['normalized', 'template', 'ocr']),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
    templateId: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    region: regionSchema.optional(),
  })
  .refine(
    (target) =>
      target.strategy !== 'normalized' || (target.x !== undefined && target.y !== undefined),
    { message: 'normalized targets need x and y' },
  )
  .refine((target) => target.strategy !== 'template' || target.templateId !== undefined, {
    message: 'template targets need templateId',
  })
  .refine((target) => target.strategy !== 'ocr' || target.text !== undefined, {
    message: 'ocr targets need text',
  });

export type RecordedTarget = z.infer<typeof recordedTargetSchema>;

export const recordedActionSchema = z.strictObject({
  kind: z.enum([
    // 游戏动作层
    'tap',
    'key',
    'hold',
    'move',
    'wheel',
    'drag',
    'chord',
    'acquireWindow',
    'discoverTargets',
    'observe',
    'switchWindow',
    'releaseWindow',
    'wait',
    'queryState',
    'screenshot',
    'fetchEvidence',
    'done',
    // 通用执行层（TRD §5.13）：录进同一条 Trace，便于回放与审计
    'launchApp',
    'shell',
    'readFile',
    'writeFile',
    'applyPatch',
    'deletePath',
    'movePath',
    'makeDir',
    'searchFiles',
    'listDir',
    'osClick',
    'osKey',
    'clipboardRead',
    'clipboardWrite',
    'buildTool',
    'verifyTool',
    'runTool',
    'rollbackTool',
    'spawnAgent',
    'joinAgent',
    'cancelAgent',
    'invokePlugin',
  ]),
  target: recordedTargetSchema.optional(),
  /** Destination of a drag/move, in the same recorded-target shape as `target`. */
  to: recordedTargetSchema.optional(),
  keys: z.array(z.string().min(1)).optional(),
  until: z.array(assertionSchema).optional(),
  /** Pointer button for tap/drag (default left when omitted). */
  button: mouseButtonSchema.optional(),
  /** Single or double click (default 1 when omitted). */
  count: pointerClickCountSchema.optional(),
  /** Wheel axis/steps (signed, 1–12 per bounded action). */
  axis: inputAxisSchema.optional(),
  steps: z.number().int().min(-12).max(12).optional(),
  /** Bounded gesture/hold duration (ms). */
  durationMs: z.number().int().nonnegative().optional(),
  sideEffect: sideEffectLevelSchema,
  /** 模型的一句理由，仅探索运行写入，不参与编译。 */
  reason: z.string().min(1).optional(),
});

export type RecordedAction = z.infer<typeof recordedActionSchema>;

/**
 * Audit fields for one host-level action (TRD §3.6, §5.13): what was run, where,
 * its exit code, the side-effect floor and the authorization that let it run.
 */
export const traceHostActionSchema = z.strictObject({
  kind: hostActionKindSchema,
  /** Shell command text, verbatim. */
  command: z.string().min(1).optional(),
  /** File-action target path. */
  path: z.string().min(1).optional(),
  /** `movePath` destination. */
  to: z.string().min(1).optional(),
  /** Shell exit code; absent when the command timed out and was killed. */
  exitCode: z.number().int().optional(),
  sideEffect: sideEffectLevelSchema,
  authorizationRef: z.string().min(1).optional(),
});

export type TraceHostAction = z.infer<typeof traceHostActionSchema>;

export const traceStepSchema = z.strictObject({
  /** 从 1 单调递增，不允许空洞（§3.6）。 */
  seq: z.number().int().positive(),
  /** 复跑时关联 `Workflow.stepId`。 */
  workflowStepId: z.string().min(1).optional(),
  /** 恢复运行的第一条新分段：它续在哪个已提交序号之后（TRD §4.6）。 */
  resumedFrom: z.number().int().nonnegative().optional(),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  /** 窗口模式必填；work 缺省（TRD §3.9A、§5.5）。 */
  beforeFrame: frameRefSchema.optional(),
  afterFrame: frameRefSchema.optional(),
  action: recordedActionSchema,
  assertionResults: z.array(assertionResultSchema),
  /** 供 §5.4 建议与诊断；值类型由状态账本决定。 */
  ledgerDiff: z
    .record(z.string().min(1), z.strictObject({ from: z.unknown(), to: z.unknown() }))
    .optional(),
  /** 通用执行动作的审计字段（v1.12）。 */
  hostAction: traceHostActionSchema.optional(),
  /** 该步工具结果（v1.12）：尾部摘要 + artifact 引用。 */
  toolResult: toolResultSchema.optional(),
  status: z.enum(['success', 'failed', 'interrupted', 'skipped']),
  /** 模型原文引用，仅探索运行。 */
  modelTextRef: z.string().min(1).optional(),
  /**
   * 决定本次动作时已注入的用户纠正原文（TRD §4.3）。
   * 该字段标记纠正的生效边界：纠正不会改写上一轮已发的输入。
   */
  correction: z.string().min(1).optional(),
});

export type TraceStep = z.infer<typeof traceStepSchema>;

export const modelCallRecordSchema = z.strictObject({
  callId: z.string().min(1),
  /** Attempt ledger id for the provider send that produced this call (T08). */
  attemptId: z.string().min(1).optional(),
  /** Provider response id when the endpoint reports one (T08). */
  providerRequestId: z.string().min(1).nullable().optional(),
  purpose: z.enum(['act', 'summarize', 'repair', 'evolve']),
  usage: z.strictObject({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    /** Prompt-cache reads/writes when the provider reports them (Issue #47). */
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
  }),
  /** The request-token estimate recorded before the call (Issue #47). */
  estimatedInputTokens: z.number().int().nonnegative().optional(),
  /** What the adapter asked for and what the provider reported (Issue #47). */
  cache: cacheObservationSchema.optional(),
  cost: z.number().nonnegative().nullable().optional(),
  at: z.iso.datetime(),
});

export type ModelCallRecord = z.infer<typeof modelCallRecordSchema>;

export const userMarkSchema = z.strictObject({
  seq: z.number().int().positive(),
  mark: z.enum(['success', 'failure', 'dangerous']),
  note: z.string().min(1).optional(),
});

export type UserMark = z.infer<typeof userMarkSchema>;

/** 最近 20 次轮换不得删除 `referencePins` 非空的 Trace（PRD §7.1）。 */
export const traceRetentionSchema = z.strictObject({
  pinned: z.boolean(),
  referencePins: z.array(z.string().min(1)),
});

export type TraceRetention = z.infer<typeof traceRetentionSchema>;

export const traceSchema = z
  .strictObject({
    /** v1 is read-only; writers always emit v2 (TRD §3.15). */
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    traceId: z.string().min(1),
    source: traceSourceSchema,
    /** Canonical executable of the bound Linux window at recording time. */
    targetExecutable: z
      .string()
      .regex(/^\/[^\p{Cc}\p{Cf}]+$/u)
      .optional(),
    /** 窗口模式必填；work 缺省（TRD §3.9A）。 */
    gameProfileRef: gameProfileRefSchema.optional(),
    /** 指向被复跑/被诊断的 Workflow 版本（TRD §5.10A）。 */
    workflowRef: workflowRefSchema.optional(),
    /** 录制/复跑时保存的入口断言（TRD §5.10A）。 */
    entryAssertions: z.array(assertionSchema).optional(),
    goal: traceGoalSchema.optional(),
    /** 窗口模式必填；work 缺省。 */
    env: envFingerprintSchema.optional(),
    /** work 必填；窗口模式缺省。 */
    workspace: workspaceContextSchema.optional(),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().optional(),
    result: traceResultSchema,
    steps: z.array(traceStepSchema),
    /** 录制时为空数组（§3.6）。 */
    modelCalls: z.array(modelCallRecordSchema),
    userMarks: z.array(userMarkSchema),
    retention: traceRetentionSchema,
  })
  .refine((trace) => trace.source !== 'recording' || trace.modelCalls.length === 0, {
    message: 'recording traces must not contain model calls',
  })
  .superRefine((trace, ctx) => {
    trace.steps.forEach((step, index) => {
      if (step.seq !== index + 1) {
        ctx.addIssue({
          code: 'custom',
          message: `steps[${index}].seq must be ${index + 1} (contiguous from 1)`,
        });
      }
    });
    if (trace.schemaVersion === 1) {
      if (trace.gameProfileRef === undefined || trace.env === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'a v1 trace always carries gameProfileRef and env',
        });
      }
      if (trace.workspace !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'a v1 trace has no workspace',
        });
      }
      return;
    }
    if (trace.workspace !== undefined) {
      if (trace.gameProfileRef !== undefined || trace.env !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'a work trace must omit gameProfileRef and env',
        });
      }
      if (trace.steps.some((step) => step.beforeFrame !== undefined)) {
        ctx.addIssue({
          code: 'custom',
          message: 'a work trace has no beforeFrame',
        });
      }
      return;
    }
    if (trace.gameProfileRef === undefined || trace.env === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'a window trace always carries gameProfileRef and env',
      });
    }
  });

export type Trace = z.infer<typeof traceSchema>;
