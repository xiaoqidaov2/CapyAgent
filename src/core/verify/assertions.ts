import type { Region } from '../../contracts/common.js';
import type { Frame } from '../../contracts/device.js';
import { CapyAgentError, ERROR, messageOf } from '../../contracts/errors.js';
import type {
  OcrCandidate,
  OcrRecognitionResult,
  RecognitionImage,
  Recognizer,
} from '../../contracts/recognition.js';
import {
  COLOR_TOLERANCE,
  formatColor,
  isColorMatch,
  parseColor,
} from '../../contracts/recognition.js';
import { FRAME_OBSERVATION_TTL_MS } from '../../contracts/run-context.js';
import type {
  Assertion,
  AssertionFailure,
  AssertionResult,
  ElementAssertion,
  OcrAssertion,
  PixelAssertion,
  TemplateAssertion,
} from '../../contracts/workflow.js';
import { assertionResultSchema } from '../../contracts/workflow.js';
import type { AssertionEvaluation, AssertionEvaluator, Clock } from '../loop/ports.js';
import { frameFreshness } from '../run-context.js';
import type { DecodedPngImage } from './png.js';
import { decodePng } from './png.js';

/**
 * 断言求值引擎（TRD §4.5、§5.2、§5.10A）。
 *
 * 语义：
 * - `template` / `ocr` / `element` 经注入的 `Recognizer`；`pixel` 本地解码 PNG 计算，
 *   不经过识别引擎；`all` / `any` / `not` 组合求值。
 * - 每条断言使用自身 `timeoutMs`，缺省用入参 `timeoutMs`；组合节点的超时覆盖整棵子树。
 * - 短路：`all` 遇假即停、`any` 遇真即停；已求值的每个节点各产出一条 `AssertionResult`，
 *   未求值的兄弟节点不产出。`index` 为断言树先序遍历序号（父先于子），与短路结果无关。
 * - 超时、识别器异常与非法颜色都判失败并填 `failure.reason`；外层 `signal` 中止时
 *   抛出中止原因，不伪装成断言失败。
 * - 每条产出结果都过 `assertionResultSchema`，保证 `passed === (failure === undefined)`。
 */

type LeafOutcome = {
  passed: boolean;
  confidence?: number;
  failureReason?: string;
  observedText?: string;
};

type IndexedAssertion = {
  assertion: Assertion;
  index: number;
  children: IndexedAssertion[];
};

type Gate = { closed: boolean };

type EvalContext = {
  frame: Frame;
  image: RecognitionImage;
  recognizer: Recognizer;
  clock: Clock;
  defaultTimeoutMs: number;
  signal: AbortSignal;
  gate: Gate;
  results: AssertionResult[];
};

type NodeOutcome =
  | { kind: 'result'; result: AssertionResult }
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  | { kind: 'error'; error: unknown };

export type AssertionEngineOptions = {
  recognizer: Recognizer;
  clock: Clock;
  /** When set, frames older than this are refused instead of evaluated. */
  readonly maxFrameAgeMs?: number;
};

export type FreshAssertionVerdict =
  | {
      readonly passed: boolean;
      readonly results: AssertionResult[];
      readonly stale: false;
      readonly evidenceHash: string;
    }
  | {
      readonly passed: false;
      readonly results: [];
      readonly stale: true;
      readonly reason: string;
    };

/**
 * Desktop postcondition verification: the frame must be fresh (at most two
 * seconds unless the caller configures otherwise) before its assertions can
 * prove anything. A stale frame is "not verified", never a pass.
 */
export async function evaluateFreshAssertions(args: {
  readonly evaluator: AssertionEvaluator;
  readonly assertions: readonly Assertion[];
  readonly frame: Frame;
  readonly nowMs: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly maxFrameAgeMs?: number;
}): Promise<FreshAssertionVerdict> {
  const freshness = frameFreshness(
    args.frame,
    args.nowMs,
    args.maxFrameAgeMs ?? FRAME_OBSERVATION_TTL_MS,
  );
  if (!freshness.fresh) {
    return {
      passed: false,
      results: [],
      stale: true,
      reason: `frame age ${String(freshness.ageMs)}ms exceeds the freshness window`,
    };
  }
  const evaluation = await args.evaluator.evaluate({
    assertions: [...args.assertions],
    frame: args.frame,
    timeoutMs: args.timeoutMs,
    signal: args.signal,
  });
  return {
    passed: evaluation.passed,
    results: evaluation.results,
    stale: false,
    evidenceHash: args.frame.contentHash,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function childAssertions(assertion: Assertion): readonly Assertion[] {
  switch (assertion.kind) {
    case 'all':
    case 'any':
      return assertion.of;
    case 'not':
      return [assertion.of];
    default:
      return [];
  }
}

function indexAssertions(
  assertions: readonly Assertion[],
  counter: { next: number },
): IndexedAssertion[] {
  const nodes: IndexedAssertion[] = [];
  for (const assertion of assertions) {
    const index = counter.next;
    counter.next += 1;
    nodes.push({
      assertion,
      index,
      children: indexAssertions(childAssertions(assertion), counter),
    });
  }
  return nodes;
}

function toPixelRect(
  region: Region,
  width: number,
  height: number,
): { x: number; y: number; width: number; height: number } {
  const x0 = clamp(Math.floor(region.x * width), 0, width);
  const y0 = clamp(Math.floor(region.y * height), 0, height);
  const x1 = clamp(Math.ceil((region.x + region.width) * width), 0, width);
  const y1 = clamp(Math.ceil((region.y + region.height) * height), 0, height);
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

function fallbackCandidates(result: OcrRecognitionResult): OcrCandidate[] {
  if (result.text === undefined) return [];
  const candidate: OcrCandidate = { text: result.text };
  if (result.score !== undefined) candidate.score = result.score;
  if (result.box !== undefined) candidate.box = result.box;
  return [candidate];
}

function matchOcr(
  result: OcrRecognitionResult,
  expected: string,
  mode: OcrAssertion['mode'],
  threshold: number | undefined,
): LeafOutcome {
  const candidates =
    result.candidates !== undefined && result.candidates.length > 0
      ? [...result.candidates]
      : fallbackCandidates(result);
  if (candidates.length === 0) {
    return { passed: false, failureReason: 'ocr: no text recognized in the search region' };
  }
  candidates.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
  const observed = candidates[0]?.text;

  let pattern: RegExp | undefined;
  if (mode === 'regex') {
    try {
      pattern = new RegExp(expected);
    } catch (error) {
      return {
        passed: false,
        ...(observed !== undefined ? { observedText: observed } : {}),
        failureReason: `ocr: invalid regex ${JSON.stringify(expected)}: ${messageOf(error)}`,
      };
    }
  }

  for (const candidate of candidates) {
    const textMatches =
      mode === 'contains'
        ? candidate.text.includes(expected)
        : mode === 'equals'
          ? candidate.text === expected
          : (pattern?.test(candidate.text) ?? false);
    if (!textMatches) continue;
    if (
      threshold !== undefined &&
      !(candidate.score !== undefined && candidate.score >= threshold)
    ) {
      return {
        passed: false,
        ...(candidate.score !== undefined ? { confidence: candidate.score } : {}),
        observedText: candidate.text,
        failureReason: `ocr: ${JSON.stringify(candidate.text)} recognized but confidence ${
          candidate.score ?? 'unknown'
        } is below threshold ${threshold}`,
      };
    }
    return {
      passed: true,
      ...(candidate.score !== undefined ? { confidence: candidate.score } : {}),
    };
  }

  return {
    passed: false,
    ...(observed !== undefined ? { observedText: observed } : {}),
    failureReason: `ocr: expected ${mode} ${JSON.stringify(expected)}, observed ${JSON.stringify(
      observed ?? '',
    )}`,
  };
}

function elementOutcome(
  state: ElementAssertion['state'],
  hit: boolean,
  label: string,
  confidence: number | undefined,
): LeafOutcome {
  if (state === 'appears') {
    if (hit) return { passed: true, ...(confidence !== undefined ? { confidence } : {}) };
    return {
      passed: false,
      ...(confidence !== undefined ? { confidence } : {}),
      failureReason: `element not found: ${label}`,
    };
  }
  if (hit) return { passed: false, failureReason: `element still present: ${label}` };
  return { passed: true };
}

async function evaluateTemplate(
  assertion: TemplateAssertion,
  ctx: EvalContext,
): Promise<LeafOutcome> {
  const result = await ctx.recognizer.recognize(
    {
      kind: 'template',
      templateId: assertion.templateId,
      region: assertion.region,
      threshold: assertion.threshold,
    },
    ctx.image,
    ctx.signal,
  );
  if (result.kind !== 'template') {
    return {
      passed: false,
      failureReason: `template: recognizer returned ${result.kind} for a template request`,
    };
  }
  if (!result.hit) {
    return {
      passed: false,
      confidence: result.score,
      failureReason: `template ${assertion.templateId} not found (score ${result.score}, threshold ${assertion.threshold})`,
    };
  }
  if (result.score < assertion.threshold) {
    return {
      passed: false,
      confidence: result.score,
      failureReason: `template ${assertion.templateId} score ${result.score} below threshold ${assertion.threshold}`,
    };
  }
  return { passed: true, confidence: result.score };
}

async function evaluateOcr(assertion: OcrAssertion, ctx: EvalContext): Promise<LeafOutcome> {
  const result = await ctx.recognizer.recognize(
    {
      kind: 'ocr',
      text: assertion.text,
      mode: assertion.mode,
      region: assertion.region,
      ...(assertion.threshold !== undefined ? { threshold: assertion.threshold } : {}),
    },
    ctx.image,
    ctx.signal,
  );
  if (result.kind !== 'ocr') {
    return {
      passed: false,
      failureReason: `ocr: recognizer returned ${result.kind} for an ocr request`,
    };
  }
  return matchOcr(result, assertion.text, assertion.mode, assertion.threshold);
}

async function evaluateElement(
  assertion: ElementAssertion,
  ctx: EvalContext,
): Promise<LeafOutcome> {
  const target = assertion.target;
  switch (target.strategy) {
    case 'template': {
      const result = await ctx.recognizer.recognize(
        {
          kind: 'template',
          templateId: target.templateId,
          region: assertion.region ?? target.region,
          threshold: target.threshold,
        },
        ctx.image,
        ctx.signal,
      );
      if (result.kind !== 'template') {
        return {
          passed: false,
          failureReason: `element: recognizer returned ${result.kind} for a template anchor`,
        };
      }
      const hit = result.hit && result.score >= target.threshold;
      return elementOutcome(assertion.state, hit, `template ${target.templateId}`, result.score);
    }
    case 'ocr': {
      const result = await ctx.recognizer.recognize(
        {
          kind: 'ocr',
          text: target.text,
          mode: target.mode,
          region: assertion.region ?? target.region,
          ...(target.threshold !== undefined ? { threshold: target.threshold } : {}),
        },
        ctx.image,
        ctx.signal,
      );
      if (result.kind !== 'ocr') {
        return {
          passed: false,
          failureReason: `element: recognizer returned ${result.kind} for an ocr anchor`,
        };
      }
      const matched = matchOcr(result, target.text, target.mode, target.threshold);
      return elementOutcome(
        assertion.state,
        matched.passed,
        `ocr ${JSON.stringify(target.text)}`,
        matched.confidence,
      );
    }
    case 'normalized':
    case 'fixed': {
      // 直接命中锚点没有视觉证据：`appears` 恒真，`disappears` 无法被满足。
      if (assertion.state === 'appears') return { passed: true };
      return {
        passed: false,
        failureReason: `element.disappears needs a recognition anchor; ${target.strategy} is a direct hit`,
      };
    }
  }
}

function evaluateRatio(
  assertion: PixelAssertion,
  image: DecodedPngImage,
  target: { r: number; g: number; b: number },
): LeafOutcome {
  if (assertion.ratio === undefined) {
    return { passed: false, failureReason: 'pixel: ratio mode requires ratio' };
  }
  const rect = toPixelRect(assertion.region, image.width, image.height);
  if (rect.width === 0 || rect.height === 0) {
    return { passed: false, failureReason: 'pixel: search region is empty at frame resolution' };
  }

  const total = rect.width * rect.height;
  let matched = 0;
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const index = (y * image.width + x) * 4;
      const pixel = {
        r: image.pixels[index] ?? 0,
        g: image.pixels[index + 1] ?? 0,
        b: image.pixels[index + 2] ?? 0,
      };
      if (isColorMatch(pixel, target)) matched += 1;
    }
  }

  const ratio = matched / total;
  if (ratio >= assertion.ratio) return { passed: true, confidence: ratio };
  return {
    passed: false,
    confidence: ratio,
    failureReason: `pixel: matched ratio ${ratio.toFixed(4)} below required ${assertion.ratio}`,
  };
}

function evaluatePoint(
  assertion: PixelAssertion,
  image: DecodedPngImage,
  target: { r: number; g: number; b: number },
): LeafOutcome {
  if (assertion.point === undefined) {
    return { passed: false, failureReason: 'pixel: point mode requires point' };
  }
  // 点的坐标系与全部归一化几何量一致：相对截图空间，而不是相对 region。
  const x = clamp(Math.floor(assertion.point.x * image.width), 0, image.width - 1);
  const y = clamp(Math.floor(assertion.point.y * image.height), 0, image.height - 1);
  const index = (y * image.width + x) * 4;
  const pixel = {
    r: image.pixels[index] ?? 0,
    g: image.pixels[index + 1] ?? 0,
    b: image.pixels[index + 2] ?? 0,
  };
  if (isColorMatch(pixel, target)) return { passed: true, confidence: 1 };
  return {
    passed: false,
    failureReason: `pixel: ${formatColor(pixel)} at (${x},${y}) is outside ${formatColor(
      target,
    )} ± ${COLOR_TOLERANCE} per channel`,
  };
}

function evaluatePixel(assertion: PixelAssertion, ctx: EvalContext): LeafOutcome {
  const target = parseColor(assertion.color);
  if (target === null) {
    return {
      passed: false,
      failureReason: `pixel: invalid color ${JSON.stringify(assertion.color)}; expected #RRGGBB`,
    };
  }

  let image: DecodedPngImage;
  try {
    image = decodePng(ctx.frame.data);
  } catch (error) {
    return { passed: false, failureReason: `pixel: ${messageOf(error)}` };
  }
  if (image.width !== ctx.frame.width || image.height !== ctx.frame.height) {
    return {
      passed: false,
      failureReason: `pixel: decoded size ${image.width}x${image.height} does not match frame ${ctx.frame.width}x${ctx.frame.height}`,
    };
  }

  return assertion.mode === 'ratio'
    ? evaluateRatio(assertion, image, target)
    : evaluatePoint(assertion, image, target);
}

function makeResult(
  node: IndexedAssertion,
  ctx: EvalContext,
  started: number,
  outcome: LeafOutcome,
): AssertionResult {
  const assertion = node.assertion;
  const result: AssertionResult = {
    index: node.index,
    kind: assertion.kind,
    passed: outcome.passed,
    elapsedMs: Math.max(0, Math.round(ctx.clock.now() - started)),
  };
  if (outcome.confidence !== undefined) {
    result.confidence = clamp(outcome.confidence, 0, 1);
  }
  if ('ledgerField' in assertion && assertion.ledgerField !== undefined) {
    result.ledgerField = assertion.ledgerField;
  }
  if (!outcome.passed) {
    const failure: AssertionFailure = { reason: outcome.failureReason ?? 'assertion failed' };
    if (outcome.observedText !== undefined) failure.observedText = outcome.observedText;
    result.failure = failure;
  }
  return result;
}

function pushResult(ctx: EvalContext, result: AssertionResult): NodeOutcome {
  const parsed = assertionResultSchema.parse(result);
  if (!ctx.gate.closed) ctx.results.push(parsed);
  return { kind: 'result', result: parsed };
}

async function evaluateCombined(
  node: IndexedAssertion,
  ctx: EvalContext,
  started: number,
): Promise<NodeOutcome> {
  const assertion = node.assertion;
  if (assertion.kind === 'not') {
    const child = node.children[0];
    if (child === undefined) {
      return pushResult(
        ctx,
        makeResult(node, ctx, started, {
          passed: false,
          failureReason: 'not: missing sub-assertion',
        }),
      );
    }
    const outcome = await evaluateNode(child, ctx);
    if (outcome.kind !== 'result') return outcome;
    const passed = !outcome.result.passed;
    return pushResult(
      ctx,
      makeResult(node, ctx, started, {
        passed,
        ...(passed ? {} : { failureReason: 'not: sub-assertion passed' }),
      }),
    );
  }

  let passed = assertion.kind === 'all';
  let failedCount = 0;
  let evaluated = 0;
  for (const child of node.children) {
    const outcome = await evaluateNode(child, ctx);
    if (outcome.kind !== 'result') return outcome;
    evaluated += 1;
    if (!outcome.result.passed) failedCount += 1;
    if (assertion.kind === 'all' && !outcome.result.passed) {
      passed = false;
      break;
    }
    if (assertion.kind === 'any' && outcome.result.passed) {
      passed = true;
      break;
    }
  }

  const failureReason =
    assertion.kind === 'all'
      ? `all: ${failedCount} of ${evaluated} evaluated sub-assertions failed`
      : `any: all ${evaluated} evaluated sub-assertions failed`;
  return pushResult(
    ctx,
    makeResult(node, ctx, started, {
      passed,
      ...(passed ? {} : { failureReason }),
    }),
  );
}

async function dispatch(
  node: IndexedAssertion,
  ctx: EvalContext,
  started: number,
): Promise<NodeOutcome> {
  const assertion = node.assertion;
  switch (assertion.kind) {
    case 'template':
      return pushResult(
        ctx,
        makeResult(node, ctx, started, await evaluateTemplate(assertion, ctx)),
      );
    case 'ocr':
      return pushResult(ctx, makeResult(node, ctx, started, await evaluateOcr(assertion, ctx)));
    case 'pixel':
      return pushResult(ctx, makeResult(node, ctx, started, evaluatePixel(assertion, ctx)));
    case 'element':
      return pushResult(ctx, makeResult(node, ctx, started, await evaluateElement(assertion, ctx)));
    case 'all':
    case 'any':
    case 'not':
      return evaluateCombined(node, ctx, started);
  }
}

async function evaluateNode(node: IndexedAssertion, ctx: EvalContext): Promise<NodeOutcome> {
  if (ctx.signal.aborted) return { kind: 'cancelled' };

  const started = ctx.clock.now();
  const timeoutMs = Math.max(1, Math.trunc(node.assertion.timeoutMs ?? ctx.defaultTimeoutMs));
  const parentSignal = ctx.signal;
  const controller = new AbortController();
  const innerGate: Gate = { closed: false };
  const inner: EvalContext = { ...ctx, signal: controller.signal, gate: innerGate };
  let timedOut = false;
  const { promise: timeoutOutcome, resolve: resolveTimeout } = Promise.withResolvers<NodeOutcome>();
  const { promise: abortOutcome, resolve: resolveAbort } = Promise.withResolvers<NodeOutcome>();

  const abortFromParent = (): void => {
    innerGate.closed = true;
    controller.abort(parentSignal.reason);
    resolveAbort({ kind: 'cancelled' });
  };
  parentSignal.addEventListener('abort', abortFromParent, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    innerGate.closed = true;
    controller.abort(new Error(`assertion timed out after ${timeoutMs}ms`));
    resolveTimeout({ kind: 'timeout' });
  }, timeoutMs);

  const work = dispatch(node, inner, started).catch(
    (error: unknown): NodeOutcome => ({
      kind: 'error',
      error,
    }),
  );

  let outcome: NodeOutcome;
  try {
    outcome = await Promise.race([work, timeoutOutcome, abortOutcome]);
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener('abort', abortFromParent);
  }

  if (outcome.kind === 'cancelled') return { kind: 'cancelled' };
  if (outcome.kind === 'timeout' || timedOut) {
    innerGate.closed = true;
    return pushResult(
      ctx,
      makeResult(node, ctx, started, {
        passed: false,
        failureReason: `timeout after ${timeoutMs}ms`,
      }),
    );
  }
  if (outcome.kind === 'error') {
    return pushResult(
      ctx,
      makeResult(node, ctx, started, {
        passed: false,
        failureReason: `evaluation error: ${messageOf(outcome.error)}`,
      }),
    );
  }
  return outcome;
}

export class AssertionEngine implements AssertionEvaluator {
  constructor(private readonly options: AssertionEngineOptions) {}

  async evaluate(args: {
    assertions: Assertion[];
    frame: Frame;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<AssertionEvaluation> {
    if (args.signal.aborted) throw args.signal.reason;
    if (this.options.maxFrameAgeMs !== undefined) {
      const freshness = frameFreshness(
        args.frame,
        this.options.clock.now(),
        this.options.maxFrameAgeMs,
      );
      if (!freshness.fresh) {
        throw new CapyAgentError(
          ERROR.DEVICE_CAPTURE_FAILED,
          `assertion frame is stale (age ${String(freshness.ageMs)}ms)`,
          { detail: 'stale_frame' },
        );
      }
    }

    const rootGate: Gate = { closed: false };
    const ctx: EvalContext = {
      frame: args.frame,
      image: { data: args.frame.data, width: args.frame.width, height: args.frame.height },
      recognizer: this.options.recognizer,
      clock: this.options.clock,
      defaultTimeoutMs: Math.max(1, Math.trunc(args.timeoutMs)),
      signal: args.signal,
      gate: rootGate,
      results: [],
    };

    let passed = true;
    try {
      for (const node of indexAssertions(args.assertions, { next: 0 })) {
        const outcome = await evaluateNode(node, ctx);
        if (outcome.kind !== 'result') {
          if (args.signal.aborted) throw args.signal.reason;
          passed = false;
          break;
        }
        if (!outcome.result.passed) passed = false;
      }
    } finally {
      rootGate.closed = true;
    }

    return { passed, results: ctx.results };
  }
}

/** 组合根使用的工厂；`AssertionEvaluator` 只暴露 `evaluate`。 */
export function createAssertionEvaluator(options: AssertionEngineOptions): AssertionEvaluator {
  return new AssertionEngine(options);
}
