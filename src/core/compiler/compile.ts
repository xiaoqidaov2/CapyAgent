import type {
  CompileReport,
  ProgressFieldSource,
  RejectionCode,
  SuggestedProgressField,
  UncertaintyFlag,
  WorkflowCandidate,
} from '../../contracts/candidate.js';
import type { Region } from '../../contracts/common.js';
import { CapyAgentError } from '../../contracts/errors.js';
import type { RecordedAction, RecordedTarget, Trace, TraceStep } from '../../contracts/trace.js';
import type {
  Assertion,
  TargetAnchor,
  Workflow,
  WorkflowAction,
  WorkflowStep,
} from '../../contracts/workflow.js';
import {
  DEFAULT_BACKOFF_POLICY,
  DEFAULT_NO_PROGRESS_WINDOW_STEPS,
  DEFAULT_WAIT_POLL_INTERVAL_MS,
} from '../../contracts/workflow.js';
import { assertLinuxRecording, exactLinuxRecordedAction } from '../workflow/trace-replay.js';
import { buildWorkflowCandidate } from './candidate.js';
import { executableHash, quantizeDurationMs, roundTo } from './canonical.js';
import { CompileRejected, reject } from './reject.js';

/**
 * Trace → Workflow 编译器（TRD §5.6 流水线、§5.4 progressFields、§5.7 Candidate）。
 *
 * 纯函数：同一 Trace + 同一 `compilerVersion` 必得同一 `executableHash`。所有排序按
 * 输入顺序或确定性规则给出；`createdAt` 由调用方注入，编译器不读时钟。
 */

export const COMPILER_VERSION = '1.0.0';

/** 断言阈值默认值（TRD §5.12 待决 8：模板 0.90、OCR 0.80，估算待实测）。 */
export const DEFAULT_TEMPLATE_THRESHOLD = 0.9;
export const DEFAULT_OCR_THRESHOLD = 0.8;

/** 由动作点推出搜索区域时的外扩半宽与最小边长（归一化；估算，待 G2 校准）。 */
const REGION_HALF_SIZE = 0.05;
const MIN_REGION_SIZE = 0.04;
/** 单步超时缺省值（估算，待 G2 校准）。 */
const DEFAULT_STEP_TIMEOUT_MS = 3000;

/** 状态账本字段注册表（§5.10A：`progressFields` 的唯一合法来源）。 */
export const LEDGER_FIELDS: readonly string[] = [
  'screen',
  'dialog',
  'loading',
  'quest',
  'quest.stage',
  'inventory',
  'inventory.count',
  'currency',
  'position',
  'health',
  'stamina',
  'party',
  'selectedItem',
];

export type CompileOptions = {
  /** 等价判定的作用域之一；参与 `candidateId` 与报告。 */
  compilerVersion?: string;
  /** `annotations_only` 只影响展示名称建议，不进入可执行字段（§5.6）。 */
  assist?: 'off' | 'annotations_only';
  /** 资产标识与展示名。 */
  workflowId: string;
  workflowName?: string;
  version?: string;
  /** 调用方提供的固定时间戳；编译器不读时钟，保证重复编译等价。 */
  createdAt: string;
  /** 资产来源：编译 / 修复 / 进化 / 迁移（迁移固定只读）。 */
  origin?: WorkflowCandidate['origin'];
  /** 已通过 Golden 评测集的候选才摘掉 `not_golden_validated`。 */
  goldenValidated?: boolean;
  /** 用户已确认的 `progressFields`；缺省为空，编译器只给建议。 */
  confirmedProgressFields?: readonly string[];
};

export type CompileResult =
  | { ok: true; candidate: WorkflowCandidate; report: CompileReport }
  | { ok: false; code: RejectionCode; detail: string; report: CompileReport };

/* ------------------------------------------------------------------ pipeline */

/** 由动作点推出归一化搜索区域，并夹到 [0,1]。 */
function regionAround(x: number, y: number): Region {
  const size = Math.max(MIN_REGION_SIZE, REGION_HALF_SIZE * 2);
  const left = Math.min(Math.max(x - size / 2, 0), 1 - size);
  const top = Math.min(Math.max(y - size / 2, 0), 1 - size);
  return { x: roundTo(left, 4), y: roundTo(top, 4), width: size, height: size };
}

/**
 * 步骤 3：锚点相对化。模板/OCR 锚点优先，其次是归一化坐标；缺失目标或越界坐标
 * 无法相对化 → `CANDIDATE_INVALID` / `anchor_not_found`（§5.6 步骤 3）。
 */
function anchorFor(target: RecordedTarget | undefined, stepSeq: number): TargetAnchor {
  if (target === undefined) {
    reject('CANDIDATE_INVALID', 'anchor_not_found', `step ${stepSeq} has no recorded target`);
  }
  switch (target.strategy) {
    case 'template':
      if (target.templateId === undefined) {
        reject('CANDIDATE_INVALID', 'anchor_not_found', `step ${stepSeq} template has no id`);
      }
      return {
        strategy: 'template',
        templateId: target.templateId,
        region: target.region ?? regionAround(0.5, 0.5),
        threshold: DEFAULT_TEMPLATE_THRESHOLD,
      };
    case 'ocr':
      if (target.text === undefined) {
        reject('CANDIDATE_INVALID', 'anchor_not_found', `step ${stepSeq} ocr target has no text`);
      }
      return {
        strategy: 'ocr',
        text: target.text,
        mode: 'contains',
        region: target.region ?? regionAround(0.5, 0.5),
        threshold: DEFAULT_OCR_THRESHOLD,
      };
    case 'normalized': {
      const { x, y } = target;
      if (x === undefined || y === undefined) {
        reject('CANDIDATE_INVALID', 'anchor_not_found', `step ${stepSeq} has no normalized point`);
      }
      if (x < 0 || x > 1 || y < 0 || y > 1) {
        reject(
          'CANDIDATE_INVALID',
          'anchor_not_found',
          `step ${stepSeq} target is outside the normalized client area: (${x}, ${y})`,
        );
      }
      return { strategy: 'normalized', x: roundTo(x, 4), y: roundTo(y, 4) };
    }
  }
}

/** 步骤 4：动作前后帧对比生成后置断言；`click` / `key` 必须有非空后置断言。 */
function postconditionsFor(
  action: RecordedAction,
  target: RecordedTarget | undefined,
): Assertion[] {
  if (action.until !== undefined && action.until.length > 0) return [...action.until];
  if (target?.region !== undefined) {
    return [
      {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: target.region.x, y: target.region.y },
        region: target.region,
      },
    ];
  }
  return [];
}

/** 前置断言来自目标的可见性：OCR 文本、模板或目标元素必须已在界面上。 */
function preconditionsFor(target: RecordedTarget | undefined): Assertion[] {
  if (target?.strategy === 'ocr' && target.text !== undefined) {
    return [
      {
        kind: 'ocr',
        mode: 'contains',
        text: target.text,
        region: target.region ?? regionAround(0.5, 0.5),
        threshold: DEFAULT_OCR_THRESHOLD,
      },
    ];
  }
  if (target?.strategy === 'template' && target.templateId !== undefined) {
    return [
      {
        kind: 'template',
        templateId: target.templateId,
        region: target.region ?? regionAround(0.5, 0.5),
        threshold: DEFAULT_TEMPLATE_THRESHOLD,
      },
    ];
  }
  if (target?.strategy === 'normalized' && target.x !== undefined && target.y !== undefined) {
    return [
      {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: target.x, y: target.y },
        region: target.region ?? regionAround(target.x, target.y),
      },
    ];
  }
  return [];
}

/** 步骤 6：动作映射（§5.6 动作映射表）。`done` 不生成步骤，返回 undefined。 */
function mapAction(step: TraceStep): { action: WorkflowAction; label: string } | undefined {
  const { action } = step;
  switch (action.kind) {
    case 'tap':
      return {
        action: {
          kind: 'click',
          target: anchorFor(action.target, step.seq),
          ...(action.button === undefined ? {} : { button: action.button }),
          ...(action.count === undefined ? {} : { count: action.count }),
        },
        label: 'click',
      };
    case 'drag': {
      if (action.to === undefined) {
        reject('CANDIDATE_INVALID', 'anchor_not_found', `step ${step.seq} drag has no destination`);
      }
      if (action.durationMs === undefined) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} drag has no recorded duration`,
        );
      }
      if (action.durationMs > 5000) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} drag duration exceeds the 5000ms bound`,
        );
      }
      return {
        action: {
          kind: 'drag',
          from: anchorFor(action.target, step.seq),
          to: anchorFor(action.to, step.seq),
          button: action.button ?? 'left',
          durationMs: Math.max(20, action.durationMs),
        },
        label: 'drag',
      };
    }
    case 'hold': {
      if (action.keys === undefined || action.keys.length === 0 || action.keys[0] === undefined) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} hold action has no key`,
        );
      }
      if (action.durationMs === undefined || action.durationMs > 5000) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} hold action needs a bounded recorded duration`,
        );
      }
      return {
        action: {
          kind: 'hold',
          key: action.keys[0],
          durationMs: Math.max(20, action.durationMs),
        },
        label: 'hold',
      };
    }
    case 'wheel': {
      if (action.axis === undefined || action.steps === undefined || action.steps === 0) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} wheel action has no bounded axis/steps`,
        );
      }
      return {
        action: {
          kind: 'wheel',
          target: anchorFor(action.target, step.seq),
          axis: action.axis,
          steps: action.steps,
        },
        label: 'wheel',
      };
    }
    case 'key':
      if (action.keys === undefined || action.keys.length === 0) {
        reject(
          'TRACE_INSUFFICIENT',
          'action_unstructured',
          `step ${step.seq} key action has no keys`,
        );
      }
      return { action: { kind: 'key', keys: [...action.keys] }, label: 'key' };
    case 'wait':
      return {
        action: { kind: 'waitFor', pollIntervalMs: DEFAULT_WAIT_POLL_INTERVAL_MS },
        label: 'waitFor',
      };
    case 'queryState':
    case 'screenshot':
    case 'fetchEvidence':
      return { action: { kind: 'assert' }, label: 'assert' };
    case 'done':
      // 终点由 goalAssertions 判定，`done` 不生成步骤（§5.6）。
      return undefined;
    case 'acquireWindow':
      return reject(
        'TRACE_INSUFFICIENT',
        'ambiguous_segment',
        `step ${step.seq} changes windows; cross-window captures never compile`,
      );
    case 'move':
    case 'chord':
      return reject(
        'TRACE_INSUFFICIENT',
        'action_unstructured',
        `step ${step.seq} action ${action.kind} cannot be expressed as a bounded workflow step`,
      );
    case 'launchApp':
    case 'shell':
    case 'readFile':
    case 'writeFile':
    case 'applyPatch':
    case 'deletePath':
    case 'movePath':
    case 'makeDir':
    case 'searchFiles':
    case 'listDir':
    case 'osClick':
    case 'osKey':
    case 'clipboardRead':
    case 'clipboardWrite':
      return reject(
        'TRACE_INSUFFICIENT',
        'state_not_repeatable',
        `step ${step.seq} uses host/workspace action ${action.kind}; only bounded window actions compile`,
      );
  }
}

/** `stepId` 由段序号 + 段内序号 + 动作摘要确定性生成，不含语义承诺（§5.1、§5.6）。 */
function stepIdFor(segmentIndex: number, stepIndex: number, action: WorkflowAction): string {
  return `s${segmentIndex}-${stepIndex}-${executableHash(action).slice(0, 8)}`;
}

/**
 * 界面签名：前后帧哈希 + 动作类型 + 账本变化键 + 断言通过情况。相邻同签名步骤
 * 属于同一稳定界面状态，可合并（§5.6 步骤 1）。
 */
function interfaceSignature(step: TraceStep): string {
  const ledgerKeys = Object.keys(step.ledgerDiff ?? {})
    .sort()
    .join(',');
  const assertions = step.assertionResults
    .map((result) => `${result.kind}:${String(result.passed)}`)
    .join(',');
  return [
    step.beforeFrame?.sha256 ?? '',
    step.afterFrame?.sha256 ?? '',
    step.action.kind,
    ledgerKeys,
    assertions,
  ].join('|');
}

/**
 * 步骤 1+2：切分稳定界面段并合并等待。连续同签名步骤只保留最后一次（状态已稳定、
 * 等待已满足）；`wait` 只保留一个 `waitFor`。合并规则只看输入顺序，确定性成立。
 */
function mergeInterfaceSteps(trace: Trace): TraceStep[] {
  const usable: TraceStep[] = [];
  for (const step of trace.steps) {
    if (step.status === 'failed') {
      reject(
        'TRACE_INSUFFICIENT',
        'no_success_segment',
        `step ${step.seq} failed; a trace with failed steps cannot become an executable workflow`,
      );
    }
    if (step.status === 'success') usable.push(step);
  }
  if (usable.length === 0) {
    reject('TRACE_INSUFFICIENT', 'no_success_segment', 'trace has no successful step');
  }

  const merged: TraceStep[] = [];
  let pending: TraceStep | undefined;
  let pendingSignature: string | undefined;
  for (const step of usable) {
    const signature = interfaceSignature(step);
    if (pending !== undefined && signature === pendingSignature) {
      // 同一界面状态的连续步骤：等待被后一条取代，重复截图只保留最后一个变化点。
      pending = step;
      continue;
    }
    if (pending !== undefined) merged.push(pending);
    pending = step;
    pendingSignature = signature;
  }
  if (pending !== undefined) merged.push(pending);
  return merged;
}

function compileStep(
  step: TraceStep,
  segmentIndex: number,
  stepIndex: number,
  carryPreconditions: readonly Assertion[],
  linux: boolean,
): WorkflowStep | undefined {
  const mapped = mapAction(step);
  if (mapped === undefined) return undefined;

  const postconditions =
    linux && step.action.until !== undefined
      ? step.action.until
      : postconditionsFor(step.action, step.action.target);
  if (mapped.action.kind === 'click' && postconditions.length === 0) {
    reject(
      'CANDIDATE_INVALID',
      'postcondition_missing',
      `step ${step.seq} clicks without an observable postcondition`,
    );
  }
  if (
    (mapped.action.kind === 'key' ||
      mapped.action.kind === 'drag' ||
      mapped.action.kind === 'hold' ||
      mapped.action.kind === 'wheel') &&
    postconditions.length === 0
  ) {
    reject(
      'CANDIDATE_INVALID',
      'postcondition_missing',
      `step ${step.seq} ${mapped.action.kind} without an observable postcondition`,
    );
  }
  if (mapped.action.kind === 'waitFor' && postconditions.length === 0) {
    reject(
      'CANDIDATE_INVALID',
      'postcondition_missing',
      `step ${step.seq} waits without a condition`,
    );
  }
  if (mapped.action.kind === 'assert' && postconditions.length === 0) {
    reject(
      'CANDIDATE_INVALID',
      'postcondition_missing',
      `step ${step.seq} asserts nothing; queryState needs an observable condition`,
    );
  }

  // 无目标动作（key / wait）的前置断言只能来自上一段稳定界面的后置断言（§5.6 步骤 4）。
  const ownPreconditions = linux ? [] : preconditionsFor(step.action.target);
  const preconditions = ownPreconditions.length > 0 ? ownPreconditions : [...carryPreconditions];
  if (
    (mapped.action.kind === 'key' ||
      mapped.action.kind === 'drag' ||
      mapped.action.kind === 'hold' ||
      mapped.action.kind === 'wheel') &&
    preconditions.length === 0
  ) {
    reject(
      'CANDIDATE_INVALID',
      'assertion_ambiguous',
      `step ${step.seq} ${mapped.action.kind} has no target and no prior interface state to anchor`,
    );
  }

  const timeoutMs = Math.max(
    quantizeDurationMs(DEFAULT_STEP_TIMEOUT_MS),
    quantizeDurationMs(Math.max(step.durationMs, DEFAULT_WAIT_POLL_INTERVAL_MS)),
  );

  return {
    stepId: stepIdFor(segmentIndex, stepIndex, mapped.action),
    name: `${mapped.label}-${step.seq}`,
    action: mapped.action,
    preconditions,
    postconditions,
    ledgerWrites: Object.keys(step.ledgerDiff ?? {}).sort(),
    timeoutMs,
    maxRetries: 0,
    backoff: { ...DEFAULT_BACKOFF_POLICY },
    sideEffect: step.action.sideEffect,
    unattendedAllowed: step.action.sideEffect !== 'dangerous',
    onFailure: 'stop',
  };
}

/** §5.4 关联校验：`T ∪ S`，`S` 只收集非 `readOnly` 步骤的账本字段。 */
/**
 * 递归收集断言树里的 `ledgerField`（TRD §5.10A：关联集必须递归收集）。
 *
 * 只看顶层会漏掉 `not` / `all` / `any` 子树——把字段写在内层叶子是合法写法，
 * 漏收会让这些字段永远无法成为 `progressFields`，编译直接以
 * `progress_fields_missing` 拒绝。
 */
function collectLedgerFields(assertions: readonly Assertion[], into: Set<string>): void {
  for (const assertion of assertions) {
    if ('ledgerField' in assertion && assertion.ledgerField !== undefined) {
      into.add(assertion.ledgerField);
    }
    switch (assertion.kind) {
      case 'all':
      case 'any':
        collectLedgerFields(assertion.of, into);
        break;
      case 'not':
        collectLedgerFields([assertion.of], into);
        break;
      default:
        break;
    }
  }
}

/** 递归收集步骤子树（branch / repeat / failureHandler）里的账本写入与断言字段。 */
function collectStepLedgerFields(steps: readonly WorkflowStep[], into: Set<string>): void {
  for (const step of steps) {
    if (step.sideEffect !== 'readOnly') {
      for (const field of step.ledgerWrites) into.add(field);
    }
    collectLedgerFields(step.preconditions, into);
    collectLedgerFields(step.postconditions, into);
    if (step.action.kind === 'branch') {
      for (const branchCase of step.action.cases) {
        collectLedgerFields(branchCase.when, into);
        collectStepLedgerFields(branchCase.steps, into);
      }
    } else if (step.action.kind === 'repeat') {
      collectStepLedgerFields(step.action.body, into);
    }
    if (step.failureHandler !== undefined) {
      collectStepLedgerFields(step.failureHandler, into);
    }
  }
}

function relatedLedgerFields(
  steps: readonly WorkflowStep[],
  goalAssertions: readonly Assertion[],
): Set<string> {
  const related = new Set<string>();
  collectLedgerFields(goalAssertions, related);
  collectStepLedgerFields(steps, related);
  return related;
}

/** 步骤 5/6：`progressFields` 建议，按证据强度排序（§5.4）。 */
function suggestProgressFields(
  steps: readonly WorkflowStep[],
  goalAssertions: readonly Assertion[],
  trace: Trace,
): SuggestedProgressField[] {
  const rank: Record<ProgressFieldSource, number> = {
    goal_assertion: 0,
    side_effect_step: 1,
    trace_variance: 2,
    observed_page: 3,
  };
  const counts = new Map<string, { source: ProgressFieldSource; evidenceCount: number }>();
  const bump = (field: string, source: ProgressFieldSource, weight = 1): void => {
    const existing = counts.get(field);
    if (existing === undefined) {
      counts.set(field, { source, evidenceCount: weight });
      return;
    }
    existing.evidenceCount += weight;
    if (rank[source] < rank[existing.source]) existing.source = source;
  };

  for (const assertion of goalAssertions) {
    if ('ledgerField' in assertion && assertion.ledgerField !== undefined) {
      bump(assertion.ledgerField, 'goal_assertion');
    }
  }
  for (const step of steps) {
    if (step.sideEffect === 'readOnly') continue;
    for (const field of step.ledgerWrites) bump(field, 'side_effect_step');
  }

  const changes = new Map<string, number>();
  for (const step of trace.steps) {
    for (const field of Object.keys(step.ledgerDiff ?? {})) {
      changes.set(field, (changes.get(field) ?? 0) + 1);
    }
  }
  for (const [field, count] of changes) {
    // 第 3 档要求同一字段跨至少 2 个步骤发生变化（§5.4）。
    if (count >= 2) bump(field, 'trace_variance', count);
  }

  return [...counts.entries()]
    .map(([field, value]) => ({ field, source: value.source, evidenceCount: value.evidenceCount }))
    .sort((left, right) => {
      const bySource = rank[left.source] - rank[right.source];
      if (bySource !== 0) return bySource;
      if (left.evidenceCount !== right.evidenceCount) {
        return right.evidenceCount - left.evidenceCount;
      }
      return left.field < right.field ? -1 : left.field > right.field ? 1 : 0;
    });
}

type ProgressProblem = { subReason: 'empty' | 'unknown_field' | 'unrelated'; message: string };

/** §5.4 校验：为空 / 含未知字段 / 与目标或副作用无交集，各自给出子原因。 */
function checkProgressFields(
  fields: readonly string[],
  related: ReadonlySet<string>,
): ProgressProblem | undefined {
  if (fields.length === 0) {
    return {
      subReason: 'empty',
      message: 'progressFields are empty; confirm at least one ledger field before publishing',
    };
  }
  const unknown = fields.filter((field) => !LEDGER_FIELDS.includes(field));
  if (unknown.length > 0) {
    return {
      subReason: 'unknown_field',
      message: `progressFields not in the ledger registry: ${unknown.join(', ')}`,
    };
  }
  if (!fields.some((field) => related.has(field))) {
    const known = [...related].sort();
    return {
      subReason: 'unrelated',
      message: `progressFields do not intersect goal or side-effect ledger fields (${known.length === 0 ? 'none observed' : known.join(', ')})`,
    };
  }
  return undefined;
}

/** 可执行载荷：只含执行语义字段，剔除名称、时间戳、评审徽标等元数据（§3.15、§5.6）。 */
function executablePayload(workflow: Workflow): unknown {
  return {
    schemaVersion: workflow.schemaVersion,
    id: workflow.id,
    version: workflow.version,
    compatibility: workflow.compatibility,
    params: workflow.params,
    steps: workflow.steps,
    entryAssertions: workflow.entryAssertions,
    goalAssertions: workflow.goalAssertions,
    progressFields: workflow.progressFields,
    noProgressWindowSteps: workflow.noProgressWindowSteps,
  };
}

/** 最简整数比例（`16:9` 之类），用于 `compatibility.aspectRatio`。 */
function aspectRatioOf(width: number, height: number): string {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const divisor = gcd(width, height) || 1;
  return `${width / divisor}:${height / divisor}`;
}

/**
 * 编译入口。成功返回 Candidate + 报告；任何拒绝都返回 `{ok:false}` 与带 `rejection`
 * 的报告，不抛异常（`CompileRejected` 在内部被收口）。
 */
export function compile(trace: Trace, options: CompileOptions): CompileResult {
  const compilerVersion = options.compilerVersion ?? COMPILER_VERSION;
  const assist = options.assist ?? 'off';
  const warnings: string[] = [];

  try {
    if (trace.source === 'replay') {
      reject('TRACE_INSUFFICIENT', 'incomplete', 'replay traces are evidence only, never compiled');
    }
    if (trace.workspace !== undefined) {
      reject(
        'TRACE_INSUFFICIENT',
        'incomplete',
        'work traces have no frames or goal assertions; they never compile',
      );
    }
    if (trace.steps.some((step) => step.hostAction !== undefined)) {
      reject(
        'TRACE_INSUFFICIENT',
        'state_not_repeatable',
        'a trace with host-action evidence has side effects outside the target window; it never compiles',
      );
    }
    if (trace.gameProfileRef === undefined || trace.env === undefined) {
      reject(
        'TRACE_INSUFFICIENT',
        'incomplete',
        'a window trace without gameProfileRef and env cannot compile',
      );
    }
    const gameProfileRef = trace.gameProfileRef;
    const env = trace.env;
    if (trace.result !== 'success') {
      reject(
        'TRACE_INSUFFICIENT',
        'incomplete',
        `trace result is ${trace.result}; only a successful trace compiles`,
      );
    }
    if (trace.goal === undefined || trace.goal.goalAssertions.length === 0) {
      reject('TRACE_INSUFFICIENT', 'goal_not_verified', 'trace has no verified goal assertions');
    }

    const linux = 'platform' in env && env.platform === 'linux';
    let linuxTarget: string | undefined;
    if (linux) {
      try {
        assertLinuxRecording(trace);
        linuxTarget = trace.targetExecutable;
      } catch (error) {
        if (!(error instanceof CapyAgentError)) throw error;
        reject('TRACE_INSUFFICIENT', 'incomplete', error.message);
      }
    }
    const merged = linux ? trace.steps : mergeInterfaceSteps(trace);
    const steps: WorkflowStep[] = [];
    let segmentIndex = 0;
    let stepIndex = 0;
    let previousSignature: string | undefined;
    let carryPreconditions: readonly Assertion[] = linux ? (trace.entryAssertions ?? []) : [];
    for (const step of merged) {
      const signature = interfaceSignature(step);
      if (previousSignature !== undefined && signature !== previousSignature) {
        segmentIndex += 1;
        stepIndex = 0;
      }
      previousSignature = signature;
      if (linux) {
        try {
          exactLinuxRecordedAction(step);
        } catch (error) {
          if (!(error instanceof CapyAgentError)) throw error;
          reject('TRACE_INSUFFICIENT', 'action_unstructured', error.message);
        }
      }
      const compiled = compileStep(step, segmentIndex, stepIndex, carryPreconditions, linux);
      if (compiled !== undefined) {
        steps.push(compiled);
        stepIndex += 1;
        carryPreconditions = compiled.postconditions;
      }
    }
    if (steps.length === 0) {
      reject('TRACE_INSUFFICIENT', 'no_success_segment', 'no step mapped to an executable action');
    }

    const seenStepIds = new Set<string>();
    for (const step of steps) {
      if (seenStepIds.has(step.stepId)) {
        reject('CANDIDATE_INVALID', 'duplicate_step_id', `duplicate stepId ${step.stepId}`);
      }
      seenStepIds.add(step.stepId);
    }

    const goalAssertions = trace.goal.goalAssertions;
    const entryAssertions =
      trace.entryAssertions ?? preconditionsFor(trace.steps[0]?.action.target);
    if (entryAssertions.length === 0) {
      reject(
        'CANDIDATE_INVALID',
        'region_missing',
        'workflow needs at least one entry assertion; record it or supply entryAssertions',
      );
    }

    const suggested = suggestProgressFields(steps, goalAssertions, trace);
    const related = relatedLedgerFields(steps, goalAssertions);
    const chosen = options.confirmedProgressFields ?? [];
    const problem = checkProgressFields(chosen, related);
    if (problem !== undefined) {
      reject('CANDIDATE_INVALID', 'progress_fields_missing', problem.message, problem.subReason);
    }

    const workflow: Workflow = {
      schemaVersion: 1,
      id: options.workflowId,
      version: options.version ?? '1.0.0',
      name: options.workflowName ?? `${trace.goal.taskGoalType} workflow`,
      compatibility: {
        ...(linuxTarget === undefined
          ? { platform: 'windows' as const }
          : { platform: 'linux' as const, backend: 'x11' as const, targetExecutable: linuxTarget }),
        gameProfileRef,
        windowMode: [env.windowMode],
        referenceClientArea: {
          width: env.clientArea.width,
          height: env.clientArea.height,
        },
        aspectRatio: aspectRatioOf(env.clientArea.width, env.clientArea.height),
        dpi: Math.round(env.dpi),
        locale: trace.goal.taskGoalType,
        screenshotSpace: {
          width: env.screenshotSpace.width,
          height: env.screenshotSpace.height,
        },
      },
      params: [],
      steps,
      entryAssertions,
      goalAssertions,
      progressFields: [...chosen],
      noProgressWindowSteps: DEFAULT_NO_PROGRESS_WINDOW_STEPS,
    };

    const hash = executableHash(executablePayload(workflow));
    const assertionCount =
      workflow.entryAssertions.length +
      workflow.goalAssertions.length +
      steps.reduce((sum, step) => sum + step.preconditions.length + step.postconditions.length, 0);

    const uncertain: UncertaintyFlag[] = [];
    if (segmentIndex > 0) {
      uncertain.push({
        stepId: steps[0]?.stepId ?? 'trace',
        kind: 'optional_step',
        note: `${segmentIndex + 1} distinct interface segments; review whether each is required`,
      });
    }
    if (steps.some((step) => step.sideEffect === 'dangerous')) {
      uncertain.push({
        stepId: steps.find((step) => step.sideEffect === 'dangerous')?.stepId ?? 'trace',
        kind: 'ambiguous_assertion',
        note: 'dangerous step needs per-step authorization before publish or run',
      });
    }

    if (assist === 'annotations_only') {
      warnings.push('model annotations are display-only and excluded from executableHash');
    }
    if (trace.source === 'recording' && trace.userMarks.length === 0) {
      warnings.push('recording trace has no user success mark; review the goal assertions');
    }

    const report: CompileReport = {
      compilerVersion,
      traceId: trace.traceId,
      assist,
      executableHash: hash,
      stepCount: steps.length,
      assertionCount,
      warnings,
      suggestedProgressFields: suggested,
      uncertainStepIds: uncertain.map((flag) => flag.stepId),
    };

    const candidate = buildWorkflowCandidate({
      trace,
      proposed: workflow,
      compileReport: report,
      executableHash: hash,
      origin: options.origin ?? 'compile',
      uncertainty: uncertain,
      createdAt: options.createdAt,
      ...(options.goldenValidated === undefined
        ? {}
        : { goldenValidated: options.goldenValidated }),
    });

    return { ok: true, candidate, report };
  } catch (error) {
    if (error instanceof CompileRejected) {
      const { rejection } = error;
      const report: CompileReport = {
        compilerVersion,
        traceId: trace.traceId,
        assist,
        stepCount: 0,
        assertionCount: 0,
        warnings,
        rejection: {
          code: rejection.code,
          detail: rejection.detail,
          ...(rejection.subReason === undefined ? {} : { subReason: rejection.subReason }),
        },
        suggestedProgressFields: [],
        uncertainStepIds: [],
      };
      return { ok: false, code: rejection.code, detail: rejection.detail, report };
    }
    throw error;
  }
}
