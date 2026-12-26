import type { EvidenceRef, FrameRef } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  MEMORY_MAX_RECALL,
  MEMORY_MAX_RECALL_TOKENS,
  type MemoryRecall,
  memoryContextLines,
} from '../../contracts/memory.js';
import type {
  AnchorHit,
  ConstraintsLayer,
  DecisionPackage,
  GoalLayer,
  HistoryLayer,
  ObservationLayer,
  OcrHit,
  SkillLayer,
  TrajectoryLayer,
  TrajectoryStep,
} from '../../contracts/model.js';
import { EMPTY_HISTORY_LAYER } from '../../contracts/model.js';
import type { LayerTokens, LedgerDiff, StateLedger } from '../../contracts/run.js';
import {
  computeUsableContextBudget,
  estimateImageTokens,
  estimateTextTokens,
  type ModelLimitSource,
  type UsableContextBudget,
} from '../../contracts/tokens.js';
import type { AssertionResult } from '../../contracts/workflow.js';

export {
  CONSERVATIVE_CONTEXT_WINDOW_TOKENS,
  CONSERVATIVE_LIMIT_NOTICE,
  CONSERVATIVE_MAX_OUTPUT_TOKENS,
  CONTEXT_SAFETY_MARGIN_RATIO,
  computeUsableContextBudget,
  estimateTextTokens,
  type ModelLimitSource,
  type UsableContextBudget,
} from '../../contracts/tokens.js';

/**
 * Decision-package assembly (TRD §4.9, LY-19/LY-20; T09).
 *
 * Budget: resolve effective limits under the local conservative policy (unknown
 * limits trial-fit against 8192 context / 1024 output with an explicit "not a
 * service commitment" notice), deduct the real system/tools cost, the output
 * reserve and a 10% safety margin, then split the usable window into fixed
 * shares. Constraints and goal are never compressed; the remaining layers are
 * deduped, archived and trimmed in a deterministic order. If the minimal
 * package still does not fit, assembly fails loudly and explains the shortfall.
 *
 * Token counts are conservative estimates (ASCII ≈ 4 chars/token, non-ASCII ≈
 * 1 token/char, image tokens by frame-size table) and may be calibrated by a
 * model-scoped provider usage factor. The fixed prefix (constraints, goal,
 * skill) precedes changing layers so prompt caches stay useful.
 */

const MAX_TRAJECTORY_SUMMARIES = 2;
const MAX_SUMMARY_TOKENS = 300;
/** Exported for the loop's stage-summary trigger (Issue #47). */
export const MAX_STAGE_SUMMARY_TOKENS = MAX_SUMMARY_TOKENS;
export const MAX_STAGE_SUMMARIES = MAX_TRAJECTORY_SUMMARIES;
const MAX_STEP_BRIEF_TOKENS = 200;
const MAX_TOOL_RESULT_TOKENS = 2000;
const MAX_HISTORY_FRAMES = 4;
const MAX_OCR_HITS = 20;
const MAX_ANCHOR_HITS = 20;
const MAX_ASSERTIONS = 10;
/** Session history: at most three retained rounds; older rounds live in `summary`. */
export const MAX_HISTORY_TURNS = 3;
export const MAX_HISTORY_SUMMARY_TOKENS = 300;
export const MAX_HISTORY_EVIDENCE = 6;
export const MAX_HISTORY_EVIDENCE_CHARS = 200;

export type ContextBudget = {
  /** Explicit endpoint/configured limits; absent/null means unknown. */
  contextWindowTokens?: number | null;
  maxOutputTokens?: number | null;
  contextWindowSource?: ModelLimitSource;
  maxOutputSource?: ModelLimitSource;
  /** Actual system prompt and tool schema cost, deducted before layer shares. */
  systemPromptTokens?: number;
  toolSchemaTokens?: number;
  /** Fixed cost of explicit attachments, separate from the latest observation frame. */
  explicitImageTokens?: number;
  /** Explicit safety margin override; defaults to 10% of the effective window. */
  reserveTokens?: number;
  safetyMarginRatio?: number;
};

/** Scoped factual memory input; advisory only, never an authorization grant. */
export type ContextMemoryInput = {
  recall?: MemoryRecall;
  lines?: readonly string[];
  considered?: number;
  capTokens?: number;
};

export type ContextCalibrationInput = {
  factor?: number;
  previous?: {
    estimatedTokens: number;
    actualInputTokens: number | null;
  };
};

/** One observation retained for history; only `frame` survives into the package. */
export type ObservationRecord = {
  stepId: string;
  frame: FrameRef;
  anchors: AnchorHit[];
  ocr: OcrHit[];
  assertions: AssertionResult[];
  ledgerDiff: LedgerDiff[];
};

export type ContextInput = {
  budget: ContextBudget;
  constraints: ConstraintsLayer;
  goal: GoalLayer;
  skill: SkillLayer;
  ledger: StateLedger;
  latest: ObservationLayer;
  history?: readonly ObservationRecord[];
  /** Earlier rounds of the same session; window modes pass an empty layer. */
  sessionHistory?: HistoryLayer;
  trajectory: TrajectoryLayer;
  maxHistoryFrames?: number;
  /** Recalled facts counted against the ledger layer with the 512-token cap. */
  memory?: ContextMemoryInput;
  /** Provenance labels for trajectory summaries (e.g. `model.summary@step-003`). */
  summarySources?: readonly string[];
  /** Provider-usage calibration from earlier calls for the same model. */
  calibration?: ContextCalibrationInput;
  /** Internal: one bounded recompression after a provider overflow error. */
  overflowRetry?: boolean;
};

export type ContextLayerName =
  | 'constraints'
  | 'goal'
  | 'skill'
  | 'ledger'
  | 'observation'
  | 'trajectory'
  | 'history';

export type ContextCompressionAction =
  | 'dedupe'
  | 'evict'
  | 'truncate'
  | 'drop'
  | 'summarize'
  | 'archive'
  | 'sanitize'
  | 'retry';

export type ContextDropReason =
  | 'duplicate_frame'
  | 'duplicate_tool_output'
  | 'stale_observation'
  | 'evidence_archived'
  | 'history_over_budget'
  | 'trajectory_over_budget'
  | 'skill_over_budget'
  | 'observation_over_budget'
  | 'ledger_stale'
  | 'ledger_over_budget'
  | 'memory_over_cap'
  | 'summary_sanitized'
  | 'overflow_retry';

export type ContextCompressionEvent = {
  layer: ContextLayerName | 'memory' | 'package';
  action: ContextCompressionAction;
  reason: ContextDropReason;
  beforeTokens: number;
  afterTokens: number;
  dropped?: number;
  detail?: string;
};

export type ContextDropReasonSummary = {
  reason: ContextDropReason;
  count: number;
  tokensFreed: number;
};

export type ContextLayerSource = {
  layer: ContextLayerName | 'memory';
  origin: string;
  tokens: number;
  /** Summary provenance labels for `trajectory`/`history` summaries. */
  summarySources?: readonly string[];
  dropped?: number;
  archivedEvidence?: number;
};

export type ContextSummaryProvenance = {
  layer: 'trajectory' | 'history';
  index: number;
  source: string;
  tokens: number;
};

export type ContextReport = {
  totalTokens: number;
  layerTokens: LayerTokens;
  compressed: boolean;
  degraded: boolean;
  /** Effective (possibly conservative) limits used for this package. */
  contextWindowTokens: number;
  maxOutputTokens: number;
  limitSource: {
    contextWindow: UsableContextBudget['contextWindowSource'];
    maxOutputTokens: UsableContextBudget['maxOutputSource'];
    conservative: boolean;
    notice?: string;
  };
  budget: {
    systemPromptTokens: number;
    toolSchemaTokens: number;
    explicitImageTokens?: number;
    outputReserveTokens: number;
    safetyMarginTokens: number;
    availableTokens: number;
    remainingTokens: number;
  };
  /** Estimated raw input tokens before calibration and calibrated total. */
  calibration: {
    factor: number;
    rawTotalTokens: number;
    calibratedTotalTokens: number;
    previousActualInputTokens?: number | null;
    previousErrorRatio?: number;
  };
  /** Fixed prefix (constraints/goal/skill) stays first for prompt caching. */
  cachedPrefix: {
    layers: readonly ContextLayerName[];
    tokens: number;
  };
  dynamicTokens: number;
  sources: ContextLayerSource[];
  compressionEvents: ContextCompressionEvent[];
  dropReasons: ContextDropReasonSummary[];
  archivedEvidence: EvidenceRef[];
  summaries: ContextSummaryProvenance[];
  memory: {
    lines: string[];
    tokens: number;
    capTokens: number;
    truncated: boolean;
    considered?: number;
  };
  overflowRetry: boolean;
};

export const CONTEXT_LAYER_ORDER: readonly ContextLayerName[] = [
  'constraints',
  'goal',
  'skill',
  'ledger',
  'observation',
  'trajectory',
  'history',
];

export const CACHED_PREFIX_LAYERS: readonly ContextLayerName[] = ['constraints', 'goal', 'skill'];

export type ContextResult = {
  package: DecisionPackage;
  report: ContextReport;
};

function estimateJsonTokens(value: unknown): number {
  return estimateTextTokens(JSON.stringify(value) ?? 'null');
}

function estimateObservationTokens(layer: ObservationLayer): number {
  const frame = layer.frame;
  const imageTokens =
    frame === null
      ? 0
      : estimateImageTokens(
          frame.kind === 'crop' && frame.region !== undefined
            ? Math.max(1, Math.round(frame.width * frame.region.width))
            : frame.width,
          frame.kind === 'crop' && frame.region !== undefined
            ? Math.max(1, Math.round(frame.height * frame.region.height))
            : frame.height,
        );
  return (
    imageTokens +
    estimateJsonTokens({
      anchors: layer.anchors,
      ocr: layer.ocr,
      assertions: layer.assertions,
      capturedAt: layer.capturedAt,
    })
  );
}

function estimateSkillTokens(layer: SkillLayer): number {
  let total = 0;
  for (const section of layer.sections) {
    total += estimateTextTokens(section.title) + estimateTextTokens(section.content) + 4;
  }
  return total;
}

function estimateTrajectoryTokens(layer: TrajectoryLayer): number {
  return estimateJsonTokens(layer);
}

/** Trim `text` to at most `maxTokens` estimated tokens, with an ellipsis. */
export function truncateText(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  if (estimateTextTokens(text) <= maxTokens) return text;
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = chars.slice(0, mid).join('');
    if (estimateTextTokens(`${candidate}…`) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return `${chars.slice(0, low).join('')}…`;
}

function trimTrajectory(layer: TrajectoryLayer, cap: number): TrajectoryLayer {
  let steps: TrajectoryStep[] = layer.steps.map((step) => ({
    ...step,
    brief: truncateText(step.brief, MAX_STEP_BRIEF_TOKENS),
  }));
  let summaries = layer.summaries
    .slice(-MAX_TRAJECTORY_SUMMARIES)
    .map((summary) => truncateText(summary, MAX_SUMMARY_TOKENS));
  let toolResult = layer.toolResult;
  if (toolResult !== undefined) {
    const summary = truncateText(toolResult.summary, MAX_TOOL_RESULT_TOKENS);
    toolResult = {
      ...toolResult,
      summary,
      truncated: toolResult.truncated || summary !== toolResult.summary,
    };
  }
  const build = (): TrajectoryLayer => ({
    steps,
    summaries,
    ...(toolResult === undefined ? {} : { toolResult }),
  });
  let result = build();
  // The latest tool result is the most useful layer content; drop old steps first.
  while (estimateTrajectoryTokens(result) > cap && steps.length > 0) {
    steps = steps.slice(1);
    result = build();
  }
  while (estimateTrajectoryTokens(result) > cap && summaries.length > 0) {
    summaries = summaries.slice(1);
    result = build();
  }
  if (estimateTrajectoryTokens(result) > cap && toolResult !== undefined) {
    const summary = truncateText(toolResult.summary, Math.max(1, MAX_TOOL_RESULT_TOKENS / 2));
    toolResult = { ...toolResult, summary, truncated: true };
    result = build();
  }
  return result;
}

function trimSkill(layer: SkillLayer, cap: number): SkillLayer {
  let sections = [...layer.sections];
  while (sections.length > 1 && estimateSkillTokens({ sections }) > cap) {
    sections = sections.slice(0, -1);
  }
  const only = sections[0];
  if (only !== undefined && estimateSkillTokens({ sections }) > cap) {
    const overhead = estimateTextTokens(only.title) + 8;
    const content = truncateText(only.content, Math.max(1, cap - overhead));
    sections = [{ ...only, content, truncated: true }];
  }
  return { sections };
}

function trimObservation(layer: ObservationLayer, cap: number): ObservationLayer {
  let ocr = layer.ocr;
  let anchors = layer.anchors;
  let assertions = layer.assertions;
  let result: ObservationLayer = { ...layer, anchors, ocr, assertions };
  while (estimateObservationTokens(result) > cap && ocr.length > 0) {
    ocr = ocr.slice(0, Math.max(0, ocr.length - 5));
    result = { ...layer, anchors, ocr, assertions };
  }
  while (estimateObservationTokens(result) > cap && anchors.length > 0) {
    anchors = anchors.slice(0, Math.max(0, anchors.length - 5));
    result = { ...layer, anchors, ocr, assertions };
  }
  while (estimateObservationTokens(result) > cap && assertions.length > 0) {
    assertions = assertions.slice(0, assertions.length - 1);
    result = { ...layer, anchors, ocr, assertions };
  }
  return result;
}

/** Estimated tokens of the whole session-history layer (turns plus summary). */
export function estimateHistoryTokens(layer: Pick<HistoryLayer, 'turns' | 'summary'>): number {
  if (layer.turns.length === 0 && layer.summary === undefined) return 0;
  return (
    estimateJsonTokens(layer.turns) +
    (layer.summary === undefined ? 0 : estimateTextTokens(layer.summary))
  );
}

/** Normalize one round: at most 6 evidence lines, each at most 200 characters. */
export function normalizeHistoryLayer(layer: HistoryLayer): HistoryLayer {
  const turns = layer.turns.map((turn) => ({
    ...turn,
    evidence: turn.evidence
      .slice(-MAX_HISTORY_EVIDENCE)
      .map((line) => truncateChars(line, MAX_HISTORY_EVIDENCE_CHARS)),
  }));
  const summary = layer.summary?.trim();
  const normalized: Omit<HistoryLayer, 'tokens'> = {
    turns,
    ...(summary === undefined || summary.length === 0 ? {} : { summary }),
    compressed: layer.compressed,
    droppedTurns: layer.droppedTurns,
  };
  return { ...normalized, tokens: estimateHistoryTokens(normalized) };
}

function truncateChars(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Enforce the 10% history budget (TRD §4.9): keep at most three recent rounds,
 * truncate the summary to 300 tokens, then drop the oldest rounds (incrementing
 * `droppedTurns`) until the layer fits. Constraints, goal and the current round
 * are never touched.
 */
function trimHistory(layer: HistoryLayer, cap: number): HistoryLayer {
  let turns = [...layer.turns];
  let droppedTurns = layer.droppedTurns;
  let summary =
    layer.summary === undefined
      ? undefined
      : truncateText(layer.summary, MAX_HISTORY_SUMMARY_TOKENS);
  let compressed = layer.compressed;
  if (turns.length > MAX_HISTORY_TURNS) {
    droppedTurns += turns.length - MAX_HISTORY_TURNS;
    turns = turns.slice(-MAX_HISTORY_TURNS);
    compressed = true;
  }
  const build = (): HistoryLayer => ({
    turns,
    ...(summary === undefined ? {} : { summary }),
    tokens: estimateHistoryTokens({ turns, ...(summary === undefined ? {} : { summary }) }),
    compressed,
    droppedTurns,
  });
  let result = build();
  while (result.tokens > cap && turns.length > 0) {
    turns = turns.slice(1);
    droppedTurns += 1;
    compressed = true;
    result = build();
  }
  if (result.tokens > cap && summary !== undefined) {
    summary = truncateText(summary, Math.max(1, Math.floor(cap / 2)));
    compressed = true;
    result = build();
  }
  return result;
}

function confidenceRank(confidence: 'confirmed' | 'inferred' | 'unknown'): number {
  switch (confidence) {
    case 'confirmed':
      return 0;
    case 'inferred':
      return 1;
    case 'unknown':
      return 2;
  }
}

function trimLedger(
  layer: StateLedger,
  cap: number,
  protectedFields: ReadonlySet<string>,
): StateLedger {
  const entries = { ...layer.entries };
  const candidates = Object.values(entries).sort((a, b) => {
    if (a.stale !== b.stale) return a.stale ? -1 : 1;
    const confidence = confidenceRank(a.confidence) - confidenceRank(b.confidence);
    if (confidence !== 0) return confidence;
    return a.updatedAt.localeCompare(b.updatedAt);
  });
  let result: StateLedger = { ...layer, entries };
  for (const entry of candidates) {
    if (estimateJsonTokens(result) <= cap) break;
    if (protectedFields.has(entry.field)) continue;
    delete entries[entry.field];
    result = { ...layer, entries };
  }
  return result;
}

function observationSignature(record: ObservationRecord): string {
  const assertions = record.assertions
    .map((result) => `${result.index}:${result.passed}`)
    .join(',');
  const diff = record.ledgerDiff
    .map(
      (entry) => `${entry.field}:${JSON.stringify(entry.before)}->${JSON.stringify(entry.after)}`,
    )
    .join(',');
  return `${diff}|${assertions}`;
}

/**
 * Collapse runs of frames whose state signature did not change. A new frame
 * hash with identical ledger diff and assertion outcomes is animation only, so
 * only the first frame of each run (the state-change point) is retained.
 */
export function dedupeObservationRecords(
  records: readonly ObservationRecord[],
): ObservationRecord[] {
  const kept: ObservationRecord[] = [];
  let previous: string | undefined;
  for (const record of records) {
    const signature = observationSignature(record);
    if (signature === previous) continue;
    kept.push(record);
    previous = signature;
  }
  return kept;
}

function historyEvidence(
  history: readonly ObservationRecord[],
  maxFrames: number,
): Map<string, EvidenceRef> {
  const evidence = new Map<string, EvidenceRef>();
  for (const record of dedupeObservationRecords(history).slice(-maxFrames)) {
    evidence.set(record.stepId, { stepId: record.stepId, frameSha256: record.frame.sha256 });
  }
  return evidence;
}

const SUMMARY_REDACTIONS: readonly RegExp[] = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|credential)\b\s*[:=]\s*(?:(["'])(?:\\[\s\S]|(?!\1)[^\\])*(?:\1|\\?$)|[^\s"',;][^\s,;]*)/gi,
  /\bauth_(?:id|ref|token)?[A-Za-z0-9_-]*\b/gi,
  /\bauth-[A-Za-z0-9_-]{4,}\b/gi,
  /\bauthorizationRef\s*[:=]\s*[^\s,;]+/gi,
  /\b(?:temporary|temp|one[- ]time)\s+authori[sz]ation\b[^\n]*/gi,
  /[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/g,
  /\b\d{3}[- ]\d{2}[- ]\d{4}\b/g,
  /\b(?:\d[ -]*?){13,19}\b/g,
];

/**
 * Summaries are model-authored text, but they must still never persist
 * credentials, temporary authorization references or personal identifiers.
 * Redacted content is replaced rather than silently trusted.
 */
export function sanitizeSummaryText(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  let next = text;
  for (const pattern of SUMMARY_REDACTIONS) {
    next = next.replace(pattern, () => {
      redacted = true;
      return '[redacted]';
    });
  }
  return { text: next.trim(), redacted };
}

function normalizeMemory(input: ContextMemoryInput | undefined): ContextReport['memory'] {
  const capTokens = Math.max(
    0,
    Math.min(
      MEMORY_MAX_RECALL_TOKENS,
      typeof input?.capTokens === 'number' && Number.isFinite(input.capTokens)
        ? Math.floor(input.capTokens)
        : MEMORY_MAX_RECALL_TOKENS,
    ),
  );
  const rawLines =
    input?.lines !== undefined
      ? [...input.lines]
      : input?.recall !== undefined
        ? memoryContextLines(input.recall)
        : [];
  const lines = rawLines
    .slice(0, MEMORY_MAX_RECALL)
    .map((line) => sanitizeSummaryText(line).text)
    .filter((line) => line.length > 0);
  let truncated = rawLines.length > lines.length;
  const kept: string[] = [];
  let tokens = 0;
  for (const line of lines) {
    const lineTokens = estimateTextTokens(line);
    if (tokens + lineTokens <= capTokens) {
      kept.push(line);
      tokens += lineTokens;
      continue;
    }
    const remaining = capTokens - tokens;
    if (remaining > 0) {
      const cut = truncateText(line, remaining);
      kept.push(cut);
      tokens += estimateTextTokens(cut);
    }
    truncated = true;
    break;
  }
  return {
    lines: kept,
    tokens,
    capTokens,
    truncated,
    ...(input?.considered === undefined ? {} : { considered: input.considered }),
  };
}

function trimMemoryToTokens(
  memory: ContextReport['memory'],
  maxTokens: number,
): { memory: ContextReport['memory']; dropped: number } {
  const kept: string[] = [];
  let tokens = 0;
  let dropped = 0;
  for (const line of memory.lines) {
    const lineTokens = estimateTextTokens(line);
    if (tokens + lineTokens <= maxTokens) {
      kept.push(line);
      tokens += lineTokens;
      continue;
    }
    dropped += 1;
  }
  const truncated = memory.truncated || dropped > 0 || kept.length < memory.lines.length;
  return {
    memory: { ...memory, lines: kept, tokens, truncated },
    dropped,
  };
}

function dedupeTrajectoryLayer(layer: TrajectoryLayer): {
  layer: TrajectoryLayer;
  droppedSteps: number;
  droppedSummaries: number;
  droppedToolResult: boolean;
} {
  const steps: TrajectoryStep[] = [];
  let droppedSteps = 0;
  for (const step of layer.steps) {
    const previous = steps.at(-1);
    if (
      previous !== undefined &&
      previous.actionKind === step.actionKind &&
      previous.result === step.result &&
      previous.brief === step.brief
    ) {
      const repeatCount = (previous.repeatCount ?? 1) + (step.repeatCount ?? 1);
      const evidence = [
        ...new Map(
          [...(previous.evidence ?? []), ...(step.evidence ?? [])].map((item) => [
            `${item.stepId}:${item.frameSha256}`,
            item,
          ]),
        ).values(),
      ];
      steps[steps.length - 1] = {
        ...step,
        repeatCount,
        ...(evidence.length === 0 ? {} : { evidence }),
      };
      droppedSteps += 1;
      continue;
    }
    steps.push(step);
  }
  let summaries: string[] = [];
  let droppedSummaries = 0;
  for (const summary of layer.summaries) {
    if (summaries.at(-1) === summary) {
      droppedSummaries += 1;
      continue;
    }
    summaries.push(summary);
  }
  if (summaries.length > MAX_TRAJECTORY_SUMMARIES) {
    droppedSummaries += summaries.length - MAX_TRAJECTORY_SUMMARIES;
    summaries = summaries.slice(-MAX_TRAJECTORY_SUMMARIES);
  }
  const droppedToolResult = layer.toolResult?.cached === true;
  return {
    layer: {
      steps,
      summaries,
      ...(layer.toolResult === undefined || droppedToolResult
        ? {}
        : { toolResult: layer.toolResult }),
    },
    droppedSteps,
    droppedSummaries,
    droppedToolResult,
  };
}

function calibratedTokens(rawTokens: number, factor: number): number {
  return Math.max(0, Math.round(rawTokens * factor));
}

function resolveCalibrationFactor(input: ContextCalibrationInput | undefined): number {
  const factor = input?.factor;
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return 1;
  return Math.min(4, Math.max(0.25, factor));
}

function summaryProvenance(
  layer: 'trajectory' | 'history',
  items: readonly string[],
  sources: readonly (string | undefined)[] | undefined,
): ContextSummaryProvenance[] {
  return items.map((text, index) => ({
    layer,
    index,
    source:
      sources?.[index]?.trim() ||
      (layer === 'history' ? 'session_summary' : `stage_summary#${index + 1}`),
    tokens: estimateTextTokens(text),
  }));
}

function pushArchive(archive: Map<string, EvidenceRef>, stepId: string, frame: FrameRef): void {
  const key = `${stepId}:${frame.sha256}`;
  if (archive.has(key)) return;
  archive.set(key, { stepId, frameSha256: frame.sha256 });
}

export function assembleDecisionPackage(input: ContextInput): ContextResult {
  const { budget } = input;
  const factor = resolveCalibrationFactor(input.calibration);
  const overflowRetry = input.overflowRetry === true;
  const systemPromptTokens =
    budget.systemPromptTokens ?? estimateTextTokens(input.constraints.systemPolicy);
  const toolSchemaTokens = budget.toolSchemaTokens ?? estimateJsonTokens(input.constraints.tools);
  const budgetPolicy = computeUsableContextBudget({
    contextWindowTokens: budget.contextWindowTokens,
    maxOutputTokens: budget.maxOutputTokens,
    contextWindowSource: budget.contextWindowSource,
    maxOutputSource: budget.maxOutputSource,
    systemPromptTokens,
    toolSchemaTokens,
    ...(budget.reserveTokens === undefined ? {} : { reserveTokens: budget.reserveTokens }),
    ...(budget.safetyMarginRatio === undefined
      ? {}
      : { safetyMarginRatio: budget.safetyMarginRatio }),
  });
  const explicitImageTokens = budget.explicitImageTokens ?? 0;
  const available = budgetPolicy.availableTokens - explicitImageTokens;
  if (available <= 0) {
    const images = explicitImageTokens === 0 ? '' : `, explicit images (${explicitImageTokens})`;
    throw new CapyAgentError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      `context window ${budgetPolicy.contextWindowTokens} leaves no room after system/tools (${systemPromptTokens}+${toolSchemaTokens})${images}, output (${budgetPolicy.maxOutputTokens}) and ${budgetPolicy.safetyMarginTokens}-token safety margin`,
      { detail: 'context_window_exceeded' },
    );
  }

  // TRD §4.9: constraints+goal 15%, skill 20%, ledger 15%, observation 30%,
  // trajectory 20% (hard cap). With session history the trajectory share is split
  // 10% history + 10% trajectory; the total stays 20%.  A single post-overflow
  // recompression tightens the dynamic shares while leaving constraints/goal intact.
  const capBase = overflowRetry ? Math.floor(available * 0.85) : available;
  const hasHistoryInput =
    input.sessionHistory !== undefined &&
    (input.sessionHistory.turns.length > 0 || input.sessionHistory.summary !== undefined);
  const caps = {
    constraintsGoal: Math.floor(capBase * 0.15),
    skill: Math.floor(capBase * 0.2),
    ledger: Math.floor(capBase * 0.15),
    observation: Math.floor(capBase * 0.3),
    trajectory: Math.floor(capBase * (hasHistoryInput ? 0.1 : 0.2)),
    history: Math.floor(capBase * (hasHistoryInput ? 0.1 : 0)),
  };
  const rawCap = (cap: number): number => Math.max(1, Math.floor(cap / factor));

  const events: ContextCompressionEvent[] = [];
  let compressed = false;
  let degraded = false;
  const recordEvent = (
    layer: ContextCompressionEvent['layer'],
    action: ContextCompressionAction,
    reason: ContextDropReason,
    beforeTokens: number,
    afterTokens: number,
    options: { dropped?: number; detail?: string; degraded?: boolean } = {},
  ): void => {
    events.push({
      layer,
      action,
      reason,
      beforeTokens,
      afterTokens,
      ...(options.dropped === undefined ? {} : { dropped: options.dropped }),
      ...(options.detail === undefined ? {} : { detail: options.detail }),
    });
    compressed = true;
    if (options.degraded === true) degraded = true;
  };

  if (overflowRetry) {
    recordEvent('package', 'retry', 'overflow_retry', available, capBase, {
      detail: 'bounded single recompression after provider overflow',
    });
  }

  // Normalize and sanitize summaries before any trimming.  Sensitive or
  // temporary-authorization text is redacted, never summarized onward.
  let sessionHistory = normalizeHistoryLayer(input.sessionHistory ?? EMPTY_HISTORY_LAYER);
  if (sessionHistory.summary !== undefined) {
    const sanitized = sanitizeSummaryText(sessionHistory.summary);
    if (sanitized.redacted) {
      const before = estimateTextTokens(sessionHistory.summary);
      const next: Omit<HistoryLayer, 'tokens'> = {
        turns: sessionHistory.turns,
        ...(sanitized.text.length === 0 ? {} : { summary: sanitized.text }),
        compressed: sessionHistory.compressed,
        droppedTurns: sessionHistory.droppedTurns,
      };
      sessionHistory = {
        ...next,
        tokens: estimateHistoryTokens(next),
      };
      recordEvent(
        'history',
        'sanitize',
        'summary_sanitized',
        before,
        estimateTextTokens(sanitized.text),
        {
          detail: 'sensitive or temporary authorization text redacted',
        },
      );
    }
  }
  const hasHistory = sessionHistory.turns.length > 0 || sessionHistory.summary !== undefined;

  let trajectory = input.trajectory;
  const rawTrajectoryBefore = estimateTrajectoryTokens(trajectory);
  const sanitizedSummaries: string[] = [];
  let summarySanitized = false;
  for (const summary of trajectory.summaries) {
    const sanitized = sanitizeSummaryText(summary);
    if (sanitized.redacted) summarySanitized = true;
    if (sanitized.text.length > 0) sanitizedSummaries.push(sanitized.text);
  }
  if (summarySanitized) {
    trajectory = { ...trajectory, summaries: sanitizedSummaries };
    recordEvent(
      'trajectory',
      'sanitize',
      'summary_sanitized',
      rawTrajectoryBefore,
      estimateTrajectoryTokens(trajectory),
      { detail: 'sensitive or temporary authorization text redacted' },
    );
  }

  let memory = normalizeMemory(input.memory);
  if (memory.truncated) {
    recordEvent('memory', 'truncate', 'memory_over_cap', memory.capTokens, memory.tokens, {
      dropped: Math.max(
        0,
        (input.memory?.lines?.length ?? input.memory?.recall?.facts.length ?? 0) -
          memory.lines.length,
      ),
      detail: 'memory recall capped at 3 facts / 512 tokens',
    });
  }

  const evidenceByStep = historyEvidence(
    input.history ?? [],
    input.maxHistoryFrames ?? MAX_HISTORY_FRAMES,
  );
  const archive = new Map<string, EvidenceRef>();

  const historyRecords = input.history ?? [];
  const dedupedHistory = dedupeObservationRecords(historyRecords);
  const keptHistoryIds = new Set(dedupedHistory.map((record) => record.stepId));
  const duplicates = historyRecords.filter((record) => !keptHistoryIds.has(record.stepId));
  const maxHistoryFrames = input.maxHistoryFrames ?? MAX_HISTORY_FRAMES;
  const olderHistory = dedupedHistory.slice(
    0,
    Math.max(0, dedupedHistory.length - maxHistoryFrames),
  );
  for (const record of [...duplicates, ...olderHistory]) {
    pushArchive(archive, record.stepId, record.frame);
  }

  // Initial over-budget pass: dedupe stale frames/tool outputs and archive
  // evidence references before any semantic compression.
  const initialRawTotal =
    estimateJsonTokens(input.constraints) +
    estimateJsonTokens(input.goal) +
    estimateSkillTokens(input.skill) +
    estimateJsonTokens(input.ledger) +
    estimateObservationTokens(input.latest) +
    rawTrajectoryBefore +
    sessionHistory.tokens +
    memory.tokens;
  const overInitial = overflowRetry || initialRawTotal > available;
  if (overInitial && duplicates.length > 0) {
    recordEvent(
      'history',
      'dedupe',
      'duplicate_frame',
      estimateJsonTokens(duplicates),
      estimateJsonTokens(dedupedHistory),
      { dropped: duplicates.length, detail: 'repeated frame signatures collapse to change points' },
    );
  }
  if (overInitial && olderHistory.length > 0) {
    recordEvent('history', 'archive', 'stale_observation', estimateJsonTokens(olderHistory), 0, {
      dropped: olderHistory.length,
      detail: 'older observations kept as evidence references only',
    });
  }
  if (overInitial || rawTrajectoryBefore > rawCap(caps.trajectory)) {
    const deduped = dedupeTrajectoryLayer(trajectory);
    if (deduped.droppedSteps > 0 || deduped.droppedSummaries > 0 || deduped.droppedToolResult) {
      trajectory = deduped.layer;
      recordEvent(
        'trajectory',
        'dedupe',
        deduped.droppedToolResult ? 'duplicate_tool_output' : 'duplicate_frame',
        rawTrajectoryBefore,
        estimateTrajectoryTokens(trajectory),
        {
          dropped:
            deduped.droppedSteps + deduped.droppedSummaries + (deduped.droppedToolResult ? 1 : 0),
          degraded: true,
          detail: deduped.droppedToolResult
            ? 'cached tool output replaced by artifact reference'
            : 'repeated trajectory steps/summaries folded',
        },
      );
    }
  }

  if (evidenceByStep.size > 0) {
    trajectory = {
      ...trajectory,
      steps: trajectory.steps.map((step) => {
        if (step.evidence !== undefined) return step;
        const evidence = evidenceByStep.get(step.stepId);
        return evidence === undefined ? step : { ...step, evidence: [evidence] };
      }),
    };
  }

  // 1) History: keep at most the latest three rounds plus a sourced summary.
  let history = sessionHistory;
  const historyCapRaw = rawCap(caps.history);
  if (hasHistory && (history.turns.length > MAX_HISTORY_TURNS || history.tokens > historyCapRaw)) {
    const beforeTurns = history.turns.length;
    const beforeTokens = history.tokens;
    history = trimHistory(history, historyCapRaw);
    recordEvent(
      'history',
      beforeTurns > history.turns.length ? 'drop' : 'truncate',
      'history_over_budget',
      beforeTokens,
      history.tokens,
      {
        dropped: Math.max(0, beforeTurns - history.turns.length),
        degraded: true,
        detail: 'only the recent three rounds and a sourced summary survive',
      },
    );
  }

  // 2) Trajectory (including latest tool output) and duplicate tool output.
  const trajectoryCapRaw = rawCap(caps.trajectory);
  if (estimateTrajectoryTokens(trajectory) > trajectoryCapRaw) {
    const before = estimateTrajectoryTokens(trajectory);
    const beforeSteps = trajectory.steps.length;
    trajectory = trimTrajectory(trajectory, trajectoryCapRaw);
    recordEvent(
      'trajectory',
      'truncate',
      'trajectory_over_budget',
      before,
      estimateTrajectoryTokens(trajectory),
      {
        dropped: Math.max(0, beforeSteps - trajectory.steps.length),
        degraded: true,
      },
    );
  }

  // 3) Skill guidance: keep the most relevant prefix, truncate the tail.
  let skill = input.skill;
  const skillCapRaw = rawCap(caps.skill);
  if (estimateSkillTokens(skill) > skillCapRaw) {
    const before = estimateSkillTokens(skill);
    const beforeCount = skill.sections.length;
    skill = trimSkill(skill, skillCapRaw);
    recordEvent('skill', 'truncate', 'skill_over_budget', before, estimateSkillTokens(skill), {
      dropped: Math.max(0, beforeCount - skill.sections.length),
      degraded: true,
      detail: 'irrelevant skill sections dropped before core context',
    });
  }

  // 4) Observation: cap OCR/anchors/assertions, then trim old observations.
  let observation = input.latest;
  const beforeObsCaps = estimateObservationTokens(observation);
  let droppedObsItems = 0;
  if (observation.ocr.length > MAX_OCR_HITS) {
    droppedObsItems += observation.ocr.length - MAX_OCR_HITS;
    observation = { ...observation, ocr: observation.ocr.slice(0, MAX_OCR_HITS) };
  }
  if (observation.anchors.length > MAX_ANCHOR_HITS) {
    droppedObsItems += observation.anchors.length - MAX_ANCHOR_HITS;
    observation = { ...observation, anchors: observation.anchors.slice(0, MAX_ANCHOR_HITS) };
  }
  if (observation.assertions.length > MAX_ASSERTIONS) {
    droppedObsItems += observation.assertions.length - MAX_ASSERTIONS;
    observation = {
      ...observation,
      assertions: observation.assertions.slice(0, MAX_ASSERTIONS),
    };
  }
  if (droppedObsItems > 0) {
    recordEvent(
      'observation',
      'evict',
      'stale_observation',
      beforeObsCaps,
      estimateObservationTokens(observation),
      {
        dropped: droppedObsItems,
        detail: 'OCR/anchors/assertion lists capped so the frame is never crowded out',
      },
    );
  }
  const observationCapRaw = rawCap(caps.observation);
  if (estimateObservationTokens(observation) > observationCapRaw) {
    const before = estimateObservationTokens(observation);
    const beforeOcr = observation.ocr.length;
    const beforeAnchors = observation.anchors.length;
    const beforeAssertions = observation.assertions.length;
    observation = trimObservation(observation, observationCapRaw);
    recordEvent(
      'observation',
      'truncate',
      'observation_over_budget',
      before,
      estimateObservationTokens(observation),
      {
        dropped:
          Math.max(0, beforeOcr - observation.ocr.length) +
          Math.max(0, beforeAnchors - observation.anchors.length) +
          Math.max(0, beforeAssertions - observation.assertions.length),
        detail: 'old OCR/anchor/assertion detail dropped before the latest frame',
      },
    );
  }

  // 5) Ledger (plus memory tokens counted against the 15% ledger share).
  let ledger = input.ledger;
  const ledgerShareRaw = rawCap(caps.ledger);
  const memoryShareRaw = Math.max(
    0,
    ledgerShareRaw - Math.min(ledgerShareRaw, estimateJsonTokens(ledger)),
  );
  if (memory.tokens > memoryShareRaw && memory.lines.length > 0) {
    const beforeMemory = memory.tokens;
    const trimmed = trimMemoryToTokens(memory, memoryShareRaw);
    memory = trimmed.memory;
    if (trimmed.dropped > 0 || beforeMemory !== memory.tokens) {
      recordEvent('memory', 'drop', 'memory_over_cap', beforeMemory, memory.tokens, {
        dropped: trimmed.dropped,
        detail: 'memory lines reduced to keep ledger within its share',
      });
    }
  }
  const ledgerCapRaw = Math.max(1, ledgerShareRaw - memory.tokens);
  if (estimateJsonTokens(ledger) > ledgerCapRaw) {
    const before = estimateJsonTokens(ledger);
    const beforeCount = Object.keys(ledger.entries).length;
    const protectedFields = new Set<string>();
    for (const assertion of input.goal.goalAssertions) {
      const field = 'ledgerField' in assertion ? assertion.ledgerField : undefined;
      if (field !== undefined) protectedFields.add(field);
    }
    const hadStale = Object.values(ledger.entries).some((entry) => entry.stale);
    ledger = trimLedger(ledger, ledgerCapRaw, protectedFields);
    const afterCount = Object.keys(ledger.entries).length;
    recordEvent(
      'ledger',
      'evict',
      hadStale ? 'ledger_stale' : 'ledger_over_budget',
      before,
      estimateJsonTokens(ledger),
      {
        dropped: Math.max(0, beforeCount - afterCount),
        detail: 'stale/low-confidence ledger entries dropped; goal-linked fields preserved',
      },
    );
  }

  const constraints = input.constraints;
  const goal = input.goal;
  const rawLedgerOnly = estimateJsonTokens(ledger);
  const rawLayerTokens: LayerTokens = {
    constraints: estimateJsonTokens(constraints),
    goal: estimateJsonTokens(goal),
    skill: estimateSkillTokens(skill),
    ledger: rawLedgerOnly + memory.tokens,
    observation: estimateObservationTokens(observation),
    trajectory: estimateTrajectoryTokens(trajectory),
    history: history.tokens,
  };
  const calibratedLedgerOnly = calibratedTokens(rawLedgerOnly, factor);
  const calibratedMemory = calibratedTokens(memory.tokens, factor);
  const layerTokens: LayerTokens = {
    constraints: calibratedTokens(rawLayerTokens.constraints, factor),
    goal: calibratedTokens(rawLayerTokens.goal, factor),
    skill: calibratedTokens(rawLayerTokens.skill, factor),
    ledger: calibratedLedgerOnly + calibratedMemory,
    observation: calibratedTokens(rawLayerTokens.observation, factor),
    trajectory: calibratedTokens(rawLayerTokens.trajectory, factor),
    history: calibratedTokens(rawLayerTokens.history, factor),
  };
  const totalTokens = Object.values(layerTokens).reduce((sum, value) => sum + value, 0);
  const rawTotalTokens = Object.values(rawLayerTokens).reduce((sum, value) => sum + value, 0);

  if (totalTokens > available) {
    throw new CapyAgentError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      `minimal decision package needs ${totalTokens} tokens (constraints ${layerTokens.constraints}, goal ${layerTokens.goal}, fixed system/tools ${systemPromptTokens + toolSchemaTokens}, output ${budgetPolicy.maxOutputTokens}, safety ${budgetPolicy.safetyMarginTokens}) but only ${available} are available; cannot drop the goal, constraints or latest pending effect`,
      { detail: 'context_window_exceeded' },
    );
  }

  const archivedEvidence = [...archive.values()];
  const dropAggregate = new Map<ContextDropReason, { count: number; tokensFreed: number }>();
  for (const event of events) {
    const previous = dropAggregate.get(event.reason) ?? { count: 0, tokensFreed: 0 };
    previous.count += event.dropped ?? 1;
    previous.tokensFreed += Math.max(0, event.beforeTokens - event.afterTokens);
    dropAggregate.set(event.reason, previous);
  }

  const summaries = [
    ...(history.summary === undefined
      ? []
      : summaryProvenance('history', [history.summary], ['session_summary'])),
    ...summaryProvenance(
      'trajectory',
      trajectory.summaries,
      input.summarySources?.slice(-trajectory.summaries.length),
    ),
  ];

  const layerSources: ContextLayerSource[] = [
    {
      layer: 'constraints',
      origin: 'input.constraints: system policy, dangerous elements and tools (verbatim)',
      tokens: layerTokens.constraints,
    },
    {
      layer: 'goal',
      origin: 'input.goal: goal text, assertions and authorizations (verbatim)',
      tokens: layerTokens.goal,
    },
    {
      layer: 'skill',
      origin: 'input.skill: relevant guidance prefix',
      tokens: layerTokens.skill,
      ...(skill.sections.length < input.skill.sections.length
        ? { dropped: input.skill.sections.length - skill.sections.length }
        : {}),
    },
    {
      layer: 'ledger',
      origin: 'input.ledger: state entries and pending effects',
      tokens: calibratedLedgerOnly,
      ...(estimateJsonTokens(input.ledger) > rawLedgerOnly
        ? { dropped: Object.keys(input.ledger.entries).length - Object.keys(ledger.entries).length }
        : {}),
    },
    ...(memory.lines.length === 0
      ? []
      : [
          {
            layer: 'memory' as const,
            origin: 'memory recall: advisory facts, never authorization',
            tokens: calibratedMemory,
            ...(memory.truncated ? { dropped: 1 } : {}),
          },
        ]),
    {
      layer: 'observation',
      origin: 'input.latest: latest frame, OCR, anchors, assertions',
      tokens: layerTokens.observation,
    },
    {
      layer: 'trajectory',
      origin: 'input.trajectory: recent steps, sourced summaries, latest tool output',
      tokens: layerTokens.trajectory,
      ...(summaries.some((item) => item.layer === 'trajectory')
        ? {
            summarySources: input.summarySources?.slice(-trajectory.summaries.length) ?? [
              ...trajectory.summaries.map((_, index) => `stage_summary#${index + 1}`),
            ],
          }
        : {}),
    },
    {
      layer: 'history',
      origin: 'input.sessionHistory: latest three rounds and sourced summary',
      tokens: layerTokens.history,
      ...(history.droppedTurns > 0 ? { dropped: history.droppedTurns } : {}),
      ...(history.summary === undefined ? {} : { summarySources: ['session_summary'] }),
    },
  ];

  const cachedPrefixTokens = layerTokens.constraints + layerTokens.goal + layerTokens.skill;
  const previous = input.calibration?.previous;
  const previousErrorRatio =
    previous === undefined
      ? undefined
      : previous.actualInputTokens === null || previous.actualInputTokens <= 0
        ? undefined
        : Math.abs(previous.estimatedTokens - previous.actualInputTokens) /
          previous.actualInputTokens;

  return {
    package: { constraints, goal, skill, ledger, observation, trajectory, history },
    report: {
      totalTokens,
      layerTokens,
      compressed,
      degraded,
      contextWindowTokens: budgetPolicy.contextWindowTokens,
      maxOutputTokens: budgetPolicy.maxOutputTokens,
      limitSource: {
        contextWindow: budgetPolicy.contextWindowSource,
        maxOutputTokens: budgetPolicy.maxOutputSource,
        conservative: budgetPolicy.conservative,
        ...(budgetPolicy.notice === undefined ? {} : { notice: budgetPolicy.notice }),
      },
      budget: {
        systemPromptTokens,
        toolSchemaTokens,
        ...(explicitImageTokens === 0 ? {} : { explicitImageTokens }),
        outputReserveTokens: budgetPolicy.outputReserveTokens,
        safetyMarginTokens: budgetPolicy.safetyMarginTokens,
        availableTokens: available,
        remainingTokens: Math.max(0, available - totalTokens),
      },
      calibration: {
        factor,
        rawTotalTokens,
        calibratedTotalTokens: totalTokens,
        ...(previous === undefined
          ? {}
          : { previousActualInputTokens: previous.actualInputTokens }),
        ...(previousErrorRatio === undefined ? {} : { previousErrorRatio }),
      },
      cachedPrefix: {
        layers: CACHED_PREFIX_LAYERS,
        tokens: cachedPrefixTokens,
      },
      dynamicTokens: totalTokens - cachedPrefixTokens,
      sources: layerSources,
      compressionEvents: events,
      dropReasons: [...dropAggregate.entries()].map(([reason, value]) => ({
        reason,
        count: value.count,
        tokensFreed: value.tokensFreed,
      })),
      archivedEvidence,
      summaries,
      memory,
      overflowRetry,
    },
  };
}

/**
 * Provider context-overflow recovery (T09): only when no external effect may
 * have happened and only once.  A second overflow or any possible effect keeps
 * the original error instead of silently looping or mutating state.
 */
export function recompressAfterContextOverflow(
  input: ContextInput,
  options: { hasExternalEffects: boolean; previousAttempts?: number; error?: unknown },
): ContextResult {
  if (options.hasExternalEffects) {
    if (options.error instanceof CapyAgentError) throw options.error;
    throw new CapyAgentError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      'context overflow recovery is blocked because external effects may have occurred',
      { detail: 'overflow_recovery_blocked_external_effects' },
    );
  }
  if ((options.previousAttempts ?? 0) >= 1) {
    if (options.error instanceof CapyAgentError) throw options.error;
    throw new CapyAgentError(
      ERROR.MODEL_CAPABILITY_UNSUPPORTED,
      'context overflow recovery already attempted once for this step',
      { detail: 'overflow_recovery_limit' },
    );
  }
  return assembleDecisionPackage({ ...input, overflowRetry: true });
}

/** Record shape for a `context.jsonl` ledger line. */
export function contextLedgerRecord(report: ContextReport): Record<string, unknown> {
  return {
    schemaVersion: 1,
    totalTokens: report.totalTokens,
    layerTokens: report.layerTokens,
    contextWindowTokens: report.contextWindowTokens,
    maxOutputTokens: report.maxOutputTokens,
    limitSource: report.limitSource,
    budget: report.budget,
    calibration: report.calibration,
    cachedPrefix: report.cachedPrefix,
    dynamicTokens: report.dynamicTokens,
    compressed: report.compressed,
    degraded: report.degraded,
    compressionEvents: report.compressionEvents,
    dropReasons: report.dropReasons,
    archivedEvidence: report.archivedEvidence,
    summaries: report.summaries,
    memory: {
      tokens: report.memory.tokens,
      capTokens: report.memory.capTokens,
      truncated: report.memory.truncated,
    },
    overflowRetry: report.overflowRetry,
  };
}

export function contextLedgerLine(report: ContextReport): string {
  return JSON.stringify(contextLedgerRecord(report));
}
