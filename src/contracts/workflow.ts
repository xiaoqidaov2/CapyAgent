import { z } from 'zod';
import type { Region, SideEffectLevel } from './common.js';
import { contentHashSchema, regionSchema, sideEffectLevelSchema } from './common.js';
import { gameProfileRefSchema } from './game.js';

/**
 * Workflow IR 契约（TRD §3.4、§5.1–§5.4、PRD 附录 A）。
 *
 * 校验边界：本文件的 Zod schema 只表达结构、枚举、范围与**单节点**跨字段规则
 * （动作 ↔ 断言必填矩阵、`onFailure` ↔ `failureHandler`、容器 `ledgerWrites` 为空等）。
 * 需要遍历子树的语义规则（`stepId` 全树唯一、容器 `sideEffect` 取子树最大、
 * `progressFields` 关联校验）属于编译器/校验器，见 §5.1、§5.4、§5.6。
 */

/** SemVer 2.0.0，不含前导 `v`。跨契约原语，暂寄此处，待 common.ts 收纳。 */
export const semverSchema = z
  .string()
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/,
    'expected a SemVer 2.0.0 version',
  );

/** 退避默认值：估算，G1 校准后回填（TRD §3.4）。字段本身不可省略。 */
export const DEFAULT_BACKOFF_POLICY = { baseMs: 500, factor: 2, maxMs: 8000 } as const;

export const MIN_NO_PROGRESS_WINDOW_STEPS = 3;
export const MAX_NO_PROGRESS_WINDOW_STEPS = 20;
/** 无进展窗口默认值（PRD §6）。 */
export const DEFAULT_NO_PROGRESS_WINDOW_STEPS = 5;

/** `waitFor` 轮询默认值：估算，待实测（TRD §5.1）。 */
export const DEFAULT_WAIT_POLL_INTERVAL_MS = 250;

export const backoffPolicySchema = z
  .strictObject({
    baseMs: z.number().int().positive(),
    factor: z.number().min(1),
    maxMs: z.number().int().positive(),
  })
  .refine((policy) => policy.maxMs >= policy.baseMs, {
    message: 'maxMs must be greater than or equal to baseMs',
  });

export type BackoffPolicy = z.infer<typeof backoffPolicySchema>;

/**
 * 锚点相对偏移。分量单位与锚点所在坐标系一致（归一化 0–1），允许负值。
 */
export const anchorOffsetSchema = z.strictObject({
  dx: z.number(),
  dy: z.number(),
});

export type AnchorOffset = z.infer<typeof anchorOffsetSchema>;

/**
 * 目标锚点。解析顺序：模板/OCR + 相对偏移 → 归一化坐标 → 经用户审查的固定坐标
 * （TRD §5.2、PRD §6.1）。`fixed` 必须携带审查记录引用。
 */
export const targetAnchorSchema = z.discriminatedUnion('strategy', [
  z.strictObject({
    strategy: z.literal('template'),
    templateId: z.string().min(1),
    region: regionSchema,
    offset: anchorOffsetSchema.optional(),
    threshold: z.number().min(0).max(1),
  }),
  z.strictObject({
    strategy: z.literal('ocr'),
    text: z.string().min(1),
    mode: z.enum(['contains', 'equals', 'regex']),
    region: regionSchema,
    offset: anchorOffsetSchema.optional(),
    threshold: z.number().min(0).max(1).optional(),
  }),
  z.strictObject({
    strategy: z.literal('normalized'),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  }),
  z.strictObject({
    strategy: z.literal('fixed'),
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    reviewRef: z.string().min(1),
  }),
]);

export type TargetAnchor = z.infer<typeof targetAnchorSchema>;

/** 断言失败时要求的诊断截图（TRD §5.2 失败诊断输入）。 */
export const diagnosticCaptureSchema = z
  .strictObject({
    kind: z.enum(['full', 'crop']),
    region: regionSchema.optional(),
    label: z.string().min(1).optional(),
  })
  .refine((capture) => capture.kind !== 'crop' || capture.region !== undefined, {
    message: 'crop captures need a region',
  });

export type DiagnosticCapture = z.infer<typeof diagnosticCaptureSchema>;

const sharedAssertionTail = {
  /** 该断言结果写入哪个状态账本字段（§5.4 关联校验）。 */
  ledgerField: z.string().min(1).optional(),
  /** 等待上限；缺省时使用步骤 `timeoutMs`。 */
  timeoutMs: z.number().int().positive().optional(),
  onFailCapture: z.array(diagnosticCaptureSchema).optional(),
};

const templateAssertionSchema = z.strictObject({
  kind: z.literal('template'),
  templateId: z.string().min(1),
  region: regionSchema,
  threshold: z.number().min(0).max(1),
  ...sharedAssertionTail,
});

const ocrAssertionSchema = z.strictObject({
  kind: z.literal('ocr'),
  mode: z.enum(['contains', 'equals', 'regex']),
  text: z.string().min(1),
  region: regionSchema,
  threshold: z.number().min(0).max(1).optional(),
  ...sharedAssertionTail,
});

const pixelObservationSchema = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});

const pixelAssertionSchema = z
  .strictObject({
    kind: z.literal('pixel'),
    mode: z.enum(['ratio', 'point']),
    /** 目标颜色；颜色格式与容差待 §5.10A 冻结。 */
    color: z.string().min(1),
    region: regionSchema,
    ratio: z.number().min(0).max(1).optional(),
    point: pixelObservationSchema.optional(),
    timeoutMs: sharedAssertionTail.timeoutMs,
    ledgerField: sharedAssertionTail.ledgerField,
    onFailCapture: sharedAssertionTail.onFailCapture,
  })
  .refine((assertion) => assertion.mode !== 'ratio' || assertion.ratio !== undefined, {
    message: 'ratio mode needs ratio',
  })
  .refine((assertion) => assertion.mode !== 'point' || assertion.point !== undefined, {
    message: 'point mode needs point',
  });

/**
 * 元素出现/消失断言。叶子断言的 `region` 按 §5.2 为必填；`element` 允许省略，
 * 因为元素位置由 `target` 锚点给出（TRD §5.2 类型签名）。
 */
const elementAssertionSchema = z.strictObject({
  kind: z.literal('element'),
  state: z.enum(['appears', 'disappears']),
  target: targetAnchorSchema,
  region: regionSchema.optional(),
  ...sharedAssertionTail,
});

export type TemplateAssertion = z.infer<typeof templateAssertionSchema>;
export type OcrAssertion = z.infer<typeof ocrAssertionSchema>;
export type PixelAssertion = z.infer<typeof pixelAssertionSchema>;
export type ElementAssertion = z.infer<typeof elementAssertionSchema>;

/** 组合断言；`of` 可递归嵌套（TRD §5.2）。 */
export type CombinedAssertion =
  | {
      kind: 'all';
      of: Assertion[];
      region?: Region | undefined;
      timeoutMs?: number | undefined;
    }
  | {
      kind: 'any';
      of: Assertion[];
      region?: Region | undefined;
      timeoutMs?: number | undefined;
    }
  | {
      kind: 'not';
      of: Assertion;
      region?: Region | undefined;
      timeoutMs?: number | undefined;
    };

export type Assertion =
  | TemplateAssertion
  | OcrAssertion
  | PixelAssertion
  | ElementAssertion
  | CombinedAssertion;

export type AssertionKind = Assertion['kind'];

export const assertionSchema: z.ZodType<Assertion> = z.lazy(() => assertionUnionSchema);

const allAssertionSchema = z.strictObject({
  kind: z.literal('all'),
  of: z.array(assertionSchema).min(1),
  region: regionSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const anyAssertionSchema = z.strictObject({
  kind: z.literal('any'),
  of: z.array(assertionSchema).min(1),
  region: regionSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const notAssertionSchema = z.strictObject({
  kind: z.literal('not'),
  of: assertionSchema,
  region: regionSchema.optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const assertionUnionSchema = z.discriminatedUnion('kind', [
  templateAssertionSchema,
  ocrAssertionSchema,
  pixelAssertionSchema,
  elementAssertionSchema,
  allAssertionSchema,
  anyAssertionSchema,
  notAssertionSchema,
]);

/**
 * 单条断言的求值结果。字段依据 §5.2 “每条断言必须记录搜索区域、阈值、超时与失败
 * 诊断字段”与 §4.5 诊断包；具体字段表未在 TRD 固定（见待决项）。
 */
export const assertionFailureSchema = z.strictObject({
  reason: z.string().min(1),
  observedText: z.string().optional(),
  frameSha256: contentHashSchema.optional(),
});

export const assertionResultSchema = z
  .strictObject({
    index: z.number().int().nonnegative(),
    kind: z.enum(['template', 'ocr', 'pixel', 'element', 'all', 'any', 'not']),
    passed: z.boolean(),
    elapsedMs: z.number().int().nonnegative(),
    confidence: z.number().min(0).max(1).optional(),
    ledgerField: z.string().min(1).optional(),
    failure: assertionFailureSchema.optional(),
  })
  .refine((result) => result.passed === (result.failure === undefined), {
    message: 'failed assertions must carry a failure record and passed ones must not',
  });

export type AssertionFailure = z.infer<typeof assertionFailureSchema>;
export type AssertionResult = z.infer<typeof assertionResultSchema>;

/** `onFailure='branch'` 时的唯一失败分支机制（TRD §3.4）。 */
export type BranchCase = {
  caseId: string;
  when: Assertion[];
  steps: WorkflowStep[];
};

export type WorkflowAction =
  | { kind: 'assert' }
  | {
      kind: 'click';
      target: TargetAnchor;
      button?: 'left' | 'right' | 'middle' | undefined;
      count?: 1 | 2 | undefined;
    }
  | {
      kind: 'drag';
      from: TargetAnchor;
      to: TargetAnchor;
      button: 'left' | 'right' | 'middle';
      durationMs: number;
    }
  | { kind: 'hold'; key: string; durationMs: number }
  | {
      kind: 'wheel';
      target: TargetAnchor;
      axis: 'horizontal' | 'vertical';
      steps: number;
    }
  | { kind: 'key'; keys: string[] }
  | { kind: 'waitFor'; pollIntervalMs: number }
  | { kind: 'branch'; cases: BranchCase[]; defaultCaseId?: string | undefined }
  | { kind: 'repeat'; maxIterations: number; body: WorkflowStep[] }
  | { kind: 'checkpoint'; label: string }
  | { kind: 'abort'; reasonCode: string; message: string };

export type WorkflowActionKind = WorkflowAction['kind'];

export type StepFailurePolicy = 'retry' | 'branch' | 'skip' | 'stop';

export type WorkflowStep = {
  stepId: string;
  name: string;
  action: WorkflowAction;
  preconditions: Assertion[];
  postconditions: Assertion[];
  ledgerWrites: string[];
  timeoutMs: number;
  maxRetries: number;
  backoff: BackoffPolicy;
  sideEffect: SideEffectLevel;
  unattendedAllowed: boolean;
  onFailure: StepFailurePolicy;
  failureHandler?: WorkflowStep[] | undefined;
};

export const workflowStepSchema: z.ZodType<WorkflowStep> = z.lazy(() => workflowStepShape);
export const workflowActionSchema: z.ZodType<WorkflowAction> = z.lazy(() => workflowActionUnion);

const branchCaseSchema = z.strictObject({
  caseId: z.string().min(1),
  when: z.array(assertionSchema).min(1),
  steps: z.array(workflowStepSchema).min(1),
});

const pointerButtonSchema = z.enum(['left', 'right', 'middle']);
const wheelAxisSchema = z.enum(['horizontal', 'vertical']);
const inputDurationMsSchema = z.number().int().min(20).max(5000);

const workflowActionUnion = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('assert') }),
  z.strictObject({
    kind: z.literal('click'),
    target: targetAnchorSchema,
    button: pointerButtonSchema.optional(),
    count: z.union([z.literal(1), z.literal(2)]).optional(),
  }),
  z.strictObject({
    kind: z.literal('drag'),
    from: targetAnchorSchema,
    to: targetAnchorSchema,
    button: pointerButtonSchema,
    durationMs: inputDurationMsSchema,
  }),
  z.strictObject({
    kind: z.literal('hold'),
    key: z.string().min(1).max(64),
    durationMs: inputDurationMsSchema,
  }),
  z
    .strictObject({
      kind: z.literal('wheel'),
      target: targetAnchorSchema,
      axis: wheelAxisSchema,
      steps: z.number().int().min(-12).max(12),
    })
    .refine((action) => action.steps !== 0, { message: 'wheel steps must be non-zero' }),
  z.strictObject({
    kind: z.literal('key'),
    /** 白名单按键或组合键；白名单词表待设备层冻结（TRD §5.1）。 */
    keys: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({
    kind: z.literal('waitFor'),
    pollIntervalMs: z.number().int().positive(),
  }),
  z
    .strictObject({
      kind: z.literal('branch'),
      cases: z.array(branchCaseSchema).min(1),
      defaultCaseId: z.string().min(1).optional(),
    })
    .refine(
      (action) =>
        action.defaultCaseId === undefined ||
        action.cases.some((branchCase) => branchCase.caseId === action.defaultCaseId),
      { message: 'defaultCaseId must reference a declared case' },
    ),
  z.strictObject({
    kind: z.literal('repeat'),
    maxIterations: z.number().int().min(1),
    body: z.array(workflowStepSchema).min(1),
  }),
  z.strictObject({
    kind: z.literal('checkpoint'),
    label: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal('abort'),
    /** 受控原因码；码表未在 TRD 冻结（见待决项）。 */
    reasonCode: z.string().min(1),
    message: z.string().min(1),
  }),
]);

/**
 * 单步骤跨字段规则（§5.1 断言必填矩阵与失败处理约束）。
 */
function checkStepRules(step: WorkflowStep, ctx: z.RefinementCtx): void {
  const { action } = step;
  const fail = (message: string): void => {
    ctx.addIssue({ code: 'custom', message });
  };

  if (
    action.kind === 'click' ||
    action.kind === 'key' ||
    action.kind === 'drag' ||
    action.kind === 'hold' ||
    action.kind === 'wheel'
  ) {
    if (step.preconditions.length === 0) fail(`${action.kind} steps need preconditions`);
    if (step.postconditions.length === 0) fail(`${action.kind} steps need postconditions`);
  }
  if (action.kind === 'assert' || action.kind === 'waitFor') {
    if (step.postconditions.length === 0) fail(`${action.kind} steps need postconditions`);
  }
  if ((action.kind === 'branch' || action.kind === 'repeat') && step.ledgerWrites.length > 0) {
    fail('container steps must not write the ledger');
  }

  if (step.onFailure === 'branch') {
    if (step.failureHandler === undefined) fail('onFailure=branch requires failureHandler');
  } else if (step.failureHandler !== undefined) {
    fail('failureHandler is only allowed when onFailure=branch');
  }
  if (step.onFailure === 'retry' && step.maxRetries < 1) {
    fail('onFailure=retry requires maxRetries >= 1');
  }
  if (
    step.onFailure === 'skip' &&
    step.sideEffect !== 'readOnly' &&
    step.sideEffect !== 'reversible'
  ) {
    fail('onFailure=skip is only allowed for readOnly or reversible steps');
  }
  if (step.sideEffect === 'dangerous' && step.unattendedAllowed) {
    fail('dangerous steps cannot run unattended');
  }
  for (const handler of step.failureHandler ?? []) {
    if (handler.sideEffect !== 'readOnly' && handler.sideEffect !== 'reversible') {
      fail('failureHandler steps must be readOnly or reversible');
    }
  }
}

const workflowStepShape = z
  .strictObject({
    stepId: z.string().min(1),
    name: z.string().min(1),
    action: workflowActionSchema,
    preconditions: z.array(assertionSchema),
    postconditions: z.array(assertionSchema),
    ledgerWrites: z.array(z.string().min(1)),
    /** 执行后在等后置断言的总上限；> 0（PRD §6）。 */
    timeoutMs: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
    backoff: backoffPolicySchema,
    sideEffect: sideEffectLevelSchema,
    unattendedAllowed: z.boolean(),
    onFailure: z.enum(['retry', 'branch', 'skip', 'stop']),
    /** 仅 `onFailure='branch'`；只允许只读或可逆操作。 */
    failureHandler: z.array(workflowStepSchema).min(1).optional(),
  })
  .superRefine(checkStepRules);

const compatibilityFields = {
  // z.lazy breaks the workflow↔game ESM cycle: game.ts imports assertionSchema
  // from this file, so reading gameProfileRefSchema eagerly at module init fails
  // when game.ts (or a module importing it first) is the entry point.
  gameProfileRef: z.lazy(() => gameProfileRefSchema),
  windowMode: z.array(z.enum(['windowed', 'borderless'])).min(1),
  referenceClientArea: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  /** 形如 `16:9`。 */
  aspectRatio: z.string().regex(/^\d+:\d+$/, 'expected an aspect ratio such as 16:9'),
  dpi: z.number().int().positive(),
  /** 游戏语言 + OCR 语言。 */
  locale: z.string().min(1),
  screenshotSpace: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  resolutionRange: z
    .strictObject({
      minWidth: z.number().int().positive(),
      maxWidth: z.number().int().positive(),
      minHeight: z.number().int().positive(),
      maxHeight: z.number().int().positive(),
    })
    .refine((range) => range.minWidth <= range.maxWidth && range.minHeight <= range.maxHeight, {
      message: 'resolutionRange min must not exceed max',
    })
    .optional(),
  gameVersionRange: z.string().min(1).optional(),
};

export const compatibilitySchema = z.discriminatedUnion('platform', [
  z.strictObject({ ...compatibilityFields, platform: z.literal('windows') }),
  z.strictObject({
    ...compatibilityFields,
    platform: z.literal('linux'),
    backend: z.literal('x11'),
    targetExecutable: z.string().regex(/^\/[^\p{Cc}\p{Cf}]+$/u),
  }),
]);

export type Compatibility = z.infer<typeof compatibilitySchema>;

export const paramTypeSchema = z.enum(['string', 'integer', 'boolean', 'enum', 'duration']);
export type ParamType = z.infer<typeof paramTypeSchema>;

export const paramDefaultSchema = z.union([z.string(), z.number(), z.boolean()]);
export type ParamDefault = z.infer<typeof paramDefaultSchema>;

function defaultMatchesType(param: z.infer<typeof paramDefinitionShape>): boolean {
  const value = param.default;
  if (value === undefined) return true;
  switch (param.type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'enum':
      return typeof value === 'string' && (param.enumValues ?? []).includes(value);
    case 'duration':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0;
  }
}

const paramDefinitionShape = z.strictObject({
  key: z.string().min(1),
  type: paramTypeSchema,
  required: z.boolean(),
  default: paramDefaultSchema.optional(),
  range: z
    .strictObject({
      min: z.number().optional(),
      max: z.number().optional(),
    })
    .refine((range) => range.min !== undefined || range.max !== undefined, {
      message: 'range needs at least one bound',
    })
    .refine(
      (range) => range.min === undefined || range.max === undefined || range.min <= range.max,
      {
        message: 'range.min must not exceed range.max',
      },
    )
    .optional(),
  enumValues: z.array(z.string().min(1)).min(1).optional(),
  description: z.string().min(1).optional(),
});

export const paramDefinitionSchema = paramDefinitionShape
  .refine((param) => param.type !== 'enum' || param.enumValues !== undefined, {
    message: 'enum params need enumValues',
  })
  .refine((param) => param.type === 'enum' || param.enumValues === undefined, {
    message: 'enumValues are only allowed for enum params',
  })
  .refine(
    (param) => param.type === 'integer' || param.type === 'duration' || param.range === undefined,
    { message: 'range is only allowed for integer or duration params' },
  )
  .refine(defaultMatchesType, { message: 'default must match the declared type' });

export type ParamDefinition = z.infer<typeof paramDefinitionSchema>;

/** 参数值只使用已声明的标量类型（PRD §6.3）。 */
export const paramValuesSchema = z.record(
  z.string().min(1),
  z.union([z.string(), z.number(), z.boolean()]),
);

export type ParamValues = z.infer<typeof paramValuesSchema>;

/** 指向某资产版本的引用（RunRequest、Trace、Candidate 共用形状）。 */
export const workflowRefSchema = z.strictObject({
  id: z.string().min(1),
  version: semverSchema,
  contentHash: contentHashSchema,
});

export type WorkflowRef = z.infer<typeof workflowRefSchema>;

export const workflowSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    /** 稳定资产标识，发布后不变。 */
    id: z.string().min(1),
    version: semverSchema,
    name: z.string().min(1),
    compatibility: compatibilitySchema,
    params: z.array(paramDefinitionSchema),
    steps: z.array(workflowStepSchema).min(1),
    entryAssertions: z.array(assertionSchema).min(1),
    goalAssertions: z.array(assertionSchema).min(1),
    progressFields: z.array(z.string().min(1)).min(1),
    noProgressWindowSteps: z
      .number()
      .int()
      .min(MIN_NO_PROGRESS_WINDOW_STEPS)
      .max(MAX_NO_PROGRESS_WINDOW_STEPS),
  })
  .superRefine((workflow, ctx) => {
    const paramKeys = new Set<string>();
    for (const param of workflow.params) {
      if (paramKeys.has(param.key)) {
        ctx.addIssue({ code: 'custom', message: `duplicate param key: ${param.key}` });
      }
      paramKeys.add(param.key);
    }
    const progressFields = new Set<string>();
    for (const field of workflow.progressFields) {
      if (progressFields.has(field)) {
        ctx.addIssue({ code: 'custom', message: `duplicate progress field: ${field}` });
      }
      progressFields.add(field);
    }
  });

export type Workflow = z.infer<typeof workflowSchema>;
