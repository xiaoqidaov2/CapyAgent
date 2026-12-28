import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { CandidateRecord } from '../../contracts/candidate-record.js';
import type { EvidenceRef, JsonPatchOp } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type {
  SkillEvaluationPair,
  SkillFeedbackAction,
  SkillFeedbackOutcome,
  SkillFeedbackRecord,
  SkillManifest,
  SkillValidationReport,
} from '../../contracts/skill.js';
import {
  skillEvaluationPairSchema,
  skillFeedbackOutcomeSchema,
  skillFeedbackRecordSchema,
  skillIdSchema,
  skillManifestSchema,
  skillValidationReportSchema,
} from '../../contracts/skill.js';
import type { Trace, TraceStep } from '../../contracts/trace.js';
import { traceSchema } from '../../contracts/trace.js';
import { semverSchema } from '../../contracts/workflow.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';
import type { Clock } from '../loop/ports.js';
import { type AssetPointer, AssetStore, type AssetVersionListItem } from '../store/asset-store.js';
import type { CandidateStore, SkillRecordInput } from '../store/candidate-store.js';
import { skillContentHash } from '../store/candidate-store.js';
import { publishBlockersForRecord } from '../store/publish-gate.js';
import { appendLineDurable } from '../trace/fs-utils.js';
import { tokenize } from './relevance.js';

/**
 * Skill evolution (T24): propose advisory skill packages from redacted trace
 * evidence, evaluate them on isolated holdout pairs, and act on feedback.
 *
 * A proposal only ever writes a draft CandidateRecord. Publishing goes through
 * the same T23 human review/publish chain, and only a published current asset
 * version can ever reach `selectSkillForRun`.
 */

export const SKILL_FEEDBACK_FILE = 'skill-feedback.jsonl';

const HOST_ACTION_KINDS: ReadonlySet<string> = new Set([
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
]);

const CREDENTIAL_PATTERN =
  /(?:password|passwd|passcode|pwd|api[\s_-]?key|access[\s_-]?token|secret|credential|private[\s_-]?key|bearer\s+[a-z0-9._~+/-]+=*|密码|口令|验证码|密钥|令牌|凭据)/i;

const ESCALATION_PATTERN =
  /(?:\b(?:sudo|runas|administrator|elevation|elevate|uac|set-executionpolicy|readprocessmemory|writeprocessmemory|openprocess|createremotethread|virtualallocex|ptrace|injectdll|bypass|disable\s+(?:defender|antivirus|firewall|security)|reg\s+add|schtasks|powershell|cmd\.exe|osascript|eval\s*\(|exec\s*\()\b|提权|以管理员|绕过|禁用防护|注入|管理员权限)/i;

const SCRIPT_FRAGMENT_PATTERN =
  /(?:```|`|\$\(|<\s*script|\b(?:eval|exec|powershell|cmd\.exe|bash|python3?|node)\s*[(-]?)/i;

export type SkillTraceSource =
  | readonly Trace[]
  | ReadonlyMap<string, Trace>
  | ((runId: string) => Promise<Trace | undefined> | Trace | undefined);

export type SkillEvolutionOptions = {
  readonly dataRoot?: string;
  readonly store?: AssetStore;
  readonly candidates?: CandidateStore;
  readonly clock?: Clock;
  readonly traces?: SkillTraceSource;
  readonly skillId?: string;
  readonly accountAliases?: readonly string[];
};

let configured: SkillEvolutionOptions = {};

export function configureSkillEvolution(options: SkillEvolutionOptions): void {
  configured = options;
}

/** Append-only feedback input for one skill version. */
export type SkillFeedbackInput = {
  readonly skillId: string;
  readonly version: string;
  readonly outcome: SkillFeedbackOutcome;
  readonly runId?: string;
  readonly note?: string;
};

type Resolved = {
  readonly options: SkillEvolutionOptions;
  readonly dataRoot: string | undefined;
  readonly store: AssetStore | undefined;
  readonly candidates: CandidateStore | undefined;
  readonly clock: Clock;
};

function resolveContext(options: SkillEvolutionOptions): Resolved {
  const merged: SkillEvolutionOptions = { ...configured, ...options };
  const clock = merged.clock ?? { now: () => Date.now() };
  const root = merged.dataRoot ?? merged.store?.root ?? merged.candidates?.root;
  const store =
    merged.store ??
    (root === undefined
      ? undefined
      : new AssetStore(root, merged.clock === undefined ? {} : { clock }));
  const candidates = merged.candidates ?? store?.candidates;
  const dataRoot = root ?? store?.root ?? candidates?.root;
  return { options: merged, dataRoot, store, candidates, clock };
}

function requireCandidates(ctx: Resolved): CandidateStore {
  if (ctx.candidates === undefined) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'skill evolution needs a dataRoot or candidate store',
    );
  }
  return ctx.candidates;
}

function requireStore(ctx: Resolved): AssetStore {
  if (ctx.store === undefined) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'skill evolution needs a dataRoot or asset store',
    );
  }
  return ctx.store;
}

function requireDataRoot(ctx: Resolved): string {
  if (ctx.dataRoot === undefined) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'skill evolution needs a dataRoot for its feedback log',
    );
  }
  return ctx.dataRoot;
}

/* ---------------------------------------------------------------- traces */

async function readStoredTrace(dataRoot: string, runId: string): Promise<Trace | undefined> {
  if (runId.includes('/') || runId.includes('\\') || runId.includes('..') || runId.trim() === '') {
    return undefined;
  }
  for (const folder of ['recordings', 'traces']) {
    const file = join(resolve(dataRoot), folder, runId, 'trace.json');
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
      const parsed = traceSchema.safeParse(raw);
      if (parsed.success) return parsed.data;
    } catch {
      // Missing or non-Trace JSON is simply no source for this runId.
    }
  }
  return undefined;
}

async function loadTraces(
  runIds: readonly string[],
  options: SkillEvolutionOptions,
  dataRoot: string | undefined,
): Promise<Trace[]> {
  const source = options.traces ?? configured.traces;
  const found: Trace[] = [];
  const seen = new Set<string>();
  for (const runId of runIds) {
    if (seen.has(runId)) continue;
    seen.add(runId);
    let trace: Trace | undefined;
    if (source !== undefined) {
      if (typeof source === 'function') {
        trace = await source(runId);
      } else if (source instanceof Map) {
        trace = source.get(runId);
      } else {
        trace = (source as readonly Trace[]).find((entry) => entry.traceId === runId);
      }
    } else if (dataRoot !== undefined) {
      trace = await readStoredTrace(dataRoot, runId);
    }
    if (trace !== undefined) found.push(trace);
  }
  return found;
}

/* ------------------------------------------------------------ redaction */

function redactText(value: string): string {
  return value
    .replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, '[redacted]')
    .replace(/\b(?:sk|pk|tk|ghp|gho|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(
      /(?:password|passwd|passcode|pwd|api[_-]?key|access[_-]?token|secret|token|credential)\s*[:=]\s*\S+/gi,
      '[redacted]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/(?:[A-Za-z]:\\|\/(?:Users|home|etc|var|tmp|opt)\/)[^\s,;，。]+/g, '[redacted-path]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted-token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function keyChordIsUnsafe(keys: readonly string[]): boolean {
  const lower = keys.map((key) => key.toLowerCase());
  if (lower.includes('win') && lower.includes('r')) return true;
  return lower.includes('ctrl') && lower.includes('shift') && lower.includes('esc');
}

function traceContainsUnsafePrivilege(trace: Trace): boolean {
  const texts: string[] = [];
  if (trace.goal !== undefined) texts.push(trace.goal.text);
  for (const step of trace.steps) {
    if (step.action.reason !== undefined) texts.push(step.action.reason);
    if (step.correction !== undefined) texts.push(step.correction);
    if (step.action.target?.text !== undefined) texts.push(step.action.target.text);
    if (step.action.target?.templateId !== undefined) texts.push(step.action.target.templateId);
    if (step.action.keys !== undefined) {
      const joined = step.action.keys.join('+');
      texts.push(joined);
      if (keyChordIsUnsafe(step.action.keys)) return true;
    }
    if (step.hostAction?.command !== undefined) texts.push(step.hostAction.command);
    if (step.hostAction?.path !== undefined) texts.push(step.hostAction.path);
  }
  return texts.some((text) => CREDENTIAL_PATTERN.test(text) || ESCALATION_PATTERN.test(text));
}

function stepIsUnsafeEffect(step: TraceStep): boolean {
  return (
    step.action.sideEffect === 'dangerous' ||
    step.action.sideEffect === 'irreversible' ||
    step.hostAction !== undefined ||
    (HOST_ACTION_KINDS.has(step.action.kind) &&
      step.action.sideEffect !== 'readOnly' &&
      step.action.sideEffect !== 'reversible')
  );
}

/* ------------------------------------------------------------ summarize */

function summarizeAssertion(assertion: {
  readonly kind: string;
  readonly [key: string]: unknown;
}): string {
  if (assertion.kind === 'template' && typeof assertion.templateId === 'string') {
    return `界面存在模板 ${redactText(assertion.templateId)}`;
  }
  if (assertion.kind === 'ocr' && typeof assertion.text === 'string') {
    return `界面文本包含“${redactText(assertion.text)}”`;
  }
  if (assertion.kind === 'pixel') return '目标像素/区域颜色符合预期';
  if (assertion.kind === 'element') {
    return assertion.state === 'disappears' ? '目标元素消失' : '目标元素出现';
  }
  if ((assertion.kind === 'all' || assertion.kind === 'any') && Array.isArray(assertion.of)) {
    const joiner = assertion.kind === 'all' ? ' 且 ' : ' 或 ';
    return (assertion.of as { kind: string; [key: string]: unknown }[])
      .map((item) => summarizeAssertion(item))
      .join(joiner);
  }
  if (assertion.kind === 'not' && assertion.of !== undefined) {
    return `不满足：${summarizeAssertion(assertion.of as { kind: string; [key: string]: unknown })}`;
  }
  return assertion.kind;
}

function summarizeStep(step: TraceStep): string | undefined {
  const { action } = step;
  switch (action.kind) {
    case 'tap': {
      const target = action.target;
      if (target === undefined) return undefined;
      switch (target.strategy) {
        case 'ocr':
          return `点击文本“${redactText(target.text ?? '')}”`;
        case 'template':
          return `点击模板 ${redactText(target.templateId ?? '')}`;
        case 'normalized':
          return `点击界面相对位置 (${(target.x ?? 0).toFixed(2)}, ${(target.y ?? 0).toFixed(2)})`;
      }
      return undefined;
    }
    case 'key':
      return action.keys === undefined || action.keys.length === 0
        ? undefined
        : `按下按键 ${action.keys.map((key) => redactText(key)).join('+')}`;
    case 'wait': {
      const until = action.until ?? [];
      return until.length === 0
        ? '等待界面稳定'
        : `等待画面满足：${until.map((item) => summarizeAssertion(item)).join(' 且 ')}`;
    }
    case 'queryState':
    case 'screenshot':
    case 'fetchEvidence': {
      const until = action.until ?? [];
      return until.length === 0
        ? '观察并确认当前界面状态'
        : `观察界面并核对：${until.map((item) => summarizeAssertion(item)).join(' 且 ')}`;
    }
    case 'hold':
      return '在目标位置执行长按并确认预期变化';
    case 'drag':
    case 'move':
    case 'wheel':
    case 'chord':
      return `在目标界面执行${action.kind === 'drag' ? '拖动' : action.kind === 'wheel' ? '滚轮' : action.kind === 'chord' ? '组合输入' : '移动'}并确认预期变化`;
    case 'done':
      return undefined;
    default:
      if (HOST_ACTION_KINDS.has(action.kind)) {
        return `按已验证的方式执行受控工具步骤 ${action.kind} 并核对结果`;
      }
      return undefined;
  }
}

function stepSignature(step: TraceStep): string | undefined {
  const { action } = step;
  if (action.kind === 'done' || action.kind === 'wait' || action.kind === 'screenshot') {
    return undefined;
  }
  if (action.kind === 'tap') {
    const target = action.target;
    if (target === undefined) return 'tap:missing-target';
    if (target.strategy === 'ocr') return `tap:ocr:${target.text ?? ''}`;
    if (target.strategy === 'template') return `tap:template:${target.templateId ?? ''}`;
    return `tap:normalized:${(target.x ?? 0).toFixed(2)},${(target.y ?? 0).toFixed(2)}`;
  }
  if (action.kind === 'key') return `key:${(action.keys ?? []).join('+')}`;
  if (action.kind === 'queryState') {
    if (action.until === undefined || action.until.length === 0) return undefined;
    return `${action.kind}:${action.until.map((item) => summarizeAssertion(item)).join('|')}`;
  }
  return `${action.kind}:${step.action.sideEffect}`;
}

function traceActionSignature(trace: Trace): string | undefined {
  const parts: string[] = [];
  for (const step of trace.steps) {
    if (step.status !== 'success') continue;
    const signature = stepSignature(step);
    if (signature !== undefined) parts.push(signature);
  }
  return parts.length === 0 ? undefined : parts.join(' > ');
}

function collectPreconditions(trace: Trace, gameId: string, taskType: string): string[] {
  const out: string[] = [];
  if (trace.entryAssertions !== undefined) {
    for (const assertion of trace.entryAssertions) {
      const text = redactText(summarizeAssertion(assertion));
      if (text !== '') out.push(text);
    }
  }
  if (out.length === 0) {
    const firstTarget = trace.steps.find((step) => step.action.target !== undefined)?.action.target;
    if (firstTarget !== undefined) {
      if (firstTarget.strategy === 'ocr' && firstTarget.text !== undefined) {
        out.push(`界面包含文本“${redactText(firstTarget.text)}”`);
      } else if (firstTarget.strategy === 'template' && firstTarget.templateId !== undefined) {
        out.push(`界面存在模板 ${redactText(firstTarget.templateId)}`);
      } else if (firstTarget.strategy === 'normalized') {
        out.push('目标窗口处于前台且目标位置可交互');
      }
    }
  }
  out.push(`运行环境与已验证记录一致（${redactText(gameId)} / ${redactText(taskType)}）`);
  return [...new Set(out.filter((item) => item !== ''))].slice(0, 8);
}

function collectFailureSignals(traces: readonly Trace[]): string[] {
  const out: string[] = [];
  for (const trace of traces) {
    if (trace.result !== 'success') {
      out.push(`来源轨迹结果为 ${trace.result}，需要停止并重新观察`);
    }
    for (const step of trace.steps) {
      if (step.status === 'failed') {
        const reasons = step.assertionResults
          .filter((result) => !result.passed)
          .map((result) => result.failure?.reason ?? '断言失败');
        out.push(
          `步骤 ${String(step.seq)} 失败：${redactText(
            reasons.length > 0 ? reasons.join('; ') : '动作未达到预期结果',
          )}`,
        );
      }
      if (step.correction !== undefined) {
        out.push(`用户纠正：${redactText(step.correction)}`);
      }
    }
    for (const mark of trace.userMarks) {
      if (mark.mark !== 'success') {
        out.push(
          `用户标记 ${mark.mark}${mark.note === undefined ? '' : `：${redactText(mark.note)}`}`,
        );
      }
    }
  }
  if (out.length === 0) {
    out.push('前置条件不满足时停止并重新观察，不猜测下一步');
    out.push('目标断言未通过时保持当前状态并按 ReAct 继续，不自动重试');
  }
  return [...new Set(out.filter((item) => item !== ''))].slice(0, 8);
}

function evidenceRefsFor(traces: readonly Trace[]): EvidenceRef[] {
  const refs: EvidenceRef[] = [];
  const seen = new Set<string>();
  for (const trace of traces) {
    for (const step of trace.steps) {
      const key = `${trace.traceId}:${String(step.seq)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({
        traceId: trace.traceId,
        seq: step.seq,
        ...(step.beforeFrame === undefined ? {} : { frameSha256: step.beforeFrame.sha256 }),
      });
      if (refs.length >= 256) return refs;
    }
  }
  return refs;
}

/* --------------------------------------------------------------- propose */

function slugOf(value: string, fallbackSeed: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 48);
  return slug !== '' ? slug : sha256Hex(fallbackSeed).slice(0, 8);
}

function deriveSkillId(gameId: string, taskType: string): string {
  const id = `evolution.${slugOf(gameId, gameId)}.${slugOf(taskType, taskType)}`.slice(0, 128);
  const parsed = skillIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `derived skill id is invalid: ${id}`);
  }
  return parsed.data;
}

function bumpPatch(version: string): string {
  const parsed = semverSchema.safeParse(version);
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `invalid semver version: ${version}`);
  }
  const base = version.split('-')[0] ?? version;
  const [major = 0, minor = 0, patch = 0] = base.split('.').map((part) => Number(part));
  return `${String(major)}.${String(minor)}.${String(patch + 1)}`;
}

function nextUnusedVersion(start: string, used: ReadonlySet<string>): string {
  let next = start;
  for (let attempt = 0; attempt < 100 && used.has(next); attempt += 1) next = bumpPatch(next);
  return next;
}

function manifestKeyOf(manifest: SkillManifest, key: string): unknown {
  return (manifest as unknown as Record<string, unknown>)[key];
}

function diffSkillPackage(
  base: { readonly manifest: SkillManifest; readonly body: string } | undefined,
  manifest: SkillManifest,
  body: string,
): JsonPatchOp[] {
  const ops: JsonPatchOp[] = [];
  if (base === undefined) {
    ops.push({ op: 'add', path: '/manifest', value: manifest });
    ops.push({ op: 'add', path: '/body', value: body });
    return ops;
  }
  const keys = new Set([...Object.keys(base.manifest), ...Object.keys(manifest)]);
  for (const key of [...keys].sort()) {
    const before = manifestKeyOf(base.manifest, key);
    const after = manifestKeyOf(manifest, key);
    if (canonicalJson(before) === canonicalJson(after)) continue;
    if (before === undefined) ops.push({ op: 'add', path: `/manifest/${key}`, value: after });
    else if (after === undefined) ops.push({ op: 'remove', path: `/manifest/${key}` });
    else ops.push({ op: 'replace', path: `/manifest/${key}`, value: after });
  }
  if (base.body !== body) ops.push({ op: 'replace', path: '/body', value: body });
  return ops;
}

function generatedPackageIsUnsafe(manifest: SkillManifest, body: string): boolean {
  const pieces = [
    manifest.name,
    manifest.description,
    ...(manifest.steps ?? []),
    ...(manifest.preconditions ?? []),
    ...(manifest.failureSignals ?? []),
    manifest.validationMethod ?? '',
    body,
  ];
  return pieces.some(
    (text) =>
      CREDENTIAL_PATTERN.test(text) ||
      ESCALATION_PATTERN.test(text) ||
      SCRIPT_FRAGMENT_PATTERN.test(text),
  );
}

function buildSkillBody(
  manifest: SkillManifest,
  scopeLine: string,
  sourceRunIds: readonly string[],
): string {
  const lines: string[] = [`# ${manifest.name}`, '', manifest.description, '', '## 适用范围', ''];
  lines.push(`- ${scopeLine}`);
  lines.push('', '## 前置条件', '');
  for (const item of manifest.preconditions ?? []) lines.push(`- ${item}`);
  lines.push('', '## 建议步骤', '');
  (manifest.steps ?? []).forEach((step, index) => {
    lines.push(`${String(index + 1)}. ${step}`);
  });
  lines.push('', '## 失败信号', '');
  for (const item of manifest.failureSignals ?? []) lines.push(`- ${item}`);
  lines.push('', '## 验证方法', '', manifest.validationMethod ?? '', '', '## 证据来源', '');
  lines.push(`- 脱敏来源运行：${sourceRunIds.map((id) => redactText(id)).join('、')}`);
  lines.push(
    '- 本 Skill 仅为建议性只读文本，不执行脚本、不授予权限；未经人工审查与配对验证不得发布。',
  );
  return `${lines.join('\n')}\n`;
}

type BaselinePackage = {
  readonly manifest: SkillManifest;
  readonly body: string;
  readonly version: string;
};

async function loadAssetSkillPackage(
  store: AssetStore,
  skillId: string,
  version: string,
): Promise<BaselinePackage | undefined> {
  try {
    const manifestBytes = await store.readVersionFile(skillId, version, 'manifest.json');
    const bodyBytes = await store.readVersionFile(skillId, version, 'SKILL.md');
    const manifest = skillManifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)) as unknown,
    );
    const body = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
    return { manifest, body, version };
  } catch {
    return undefined;
  }
}

async function loadSkillPackageFromCandidates(
  candidates: CandidateStore,
  skillId: string,
  version: string,
): Promise<BaselinePackage | undefined> {
  const summaries = await candidates.list();
  for (const summary of summaries) {
    if (summary.kind !== 'skill' || summary.proposed.id !== skillId) continue;
    const record = await candidates.get(summary.candidateId);
    if (record.candidateType !== 'skill' && record.kind !== 'skill') continue;
    const manifest = record.manifest;
    const body = record.body;
    if (manifest === undefined || body === undefined || manifest.version !== version) continue;
    return { manifest, body, version };
  }
  return undefined;
}

export async function proposeSkill(
  runIds: readonly string[],
  baseVersion?: string,
  options: SkillEvolutionOptions = {},
): Promise<CandidateRecord | null> {
  if (!Array.isArray(runIds) || runIds.some((id) => typeof id !== 'string' || id.trim() === '')) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      'proposeSkill needs a list of non-empty runIds',
    );
  }
  if (baseVersion !== undefined && !semverSchema.safeParse(baseVersion).success) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `baseVersion is not a SemVer version: ${baseVersion}`,
    );
  }
  const ctx = resolveContext(options);
  const candidates = requireCandidates(ctx);
  const store = requireStore(ctx);
  const now = new Date(ctx.clock.now()).toISOString();

  const traces = await loadTraces(runIds, ctx.options, ctx.dataRoot);
  if (traces.length === 0) return null;

  let scope: { gameId: string; taskType: string; key: string } | undefined;
  const considered: Trace[] = [];
  for (const trace of traces) {
    if (trace.source === 'replay' || trace.source === 'probe') continue;
    if (trace.goal === undefined || trace.goal.taskGoalType.trim() === '') continue;
    if (trace.gameProfileRef === undefined && trace.workspace === undefined) continue;
    const gameId = trace.gameProfileRef?.id ?? 'work';
    const taskType = trace.goal.taskGoalType;
    const key = `${gameId}\u0000${taskType}`;
    if (scope === undefined) scope = { gameId, taskType, key };
    else if (scope.key !== key) return null;
    considered.push(trace);
  }
  if (scope === undefined || considered.length === 0) return null;

  for (const trace of considered) {
    if (traceContainsUnsafePrivilege(trace)) return null;
    if (trace.steps.some(stepIsUnsafeEffect)) return null;
  }

  const successTraces = considered.filter(
    (trace) =>
      trace.result === 'success' &&
      trace.steps.some((step) => step.status === 'success') &&
      ((trace.goal?.goalAssertions.length ?? 0) > 0 ||
        trace.userMarks.some((mark) => mark.mark === 'success')),
  );
  if (successTraces.length === 0) return null;

  const signatures = new Set<string>();
  for (const trace of successTraces) {
    const signature = traceActionSignature(trace);
    if (signature === undefined) continue;
    signatures.add(signature);
  }
  if (signatures.size !== 1) return null;
  const representative =
    successTraces.find((trace) => traceActionSignature(trace) !== undefined) ?? successTraces[0];
  if (representative === undefined) return null;

  const steps: string[] = [];
  for (const step of representative.steps) {
    if (step.status !== 'success') continue;
    if (step.action.kind === 'done') continue;
    const summary = summarizeStep(step);
    if (summary === undefined || summary === '') continue;
    const redacted = redactText(summary);
    if (redacted === '' || steps.at(-1) === redacted) continue;
    steps.push(redacted);
  }
  if (steps.length === 0) return null;

  const preconditions = collectPreconditions(representative, scope.gameId, scope.taskType);
  const failureSignals = collectFailureSignals(considered);
  const validationMethod =
    'holdout_paired_check>=5: no_success_drop, no_new_privilege_escalation, no_new_assertion_error, token_or_manual_saving; human_review_and_consent_required';

  const rawGoalText = redactText(representative.goal?.text ?? '');
  const name =
    (rawGoalText !== '' ? rawGoalText.slice(0, 48) : `${scope.taskType} 经验技能`) ||
    `${scope.taskType} skill`;
  const successCount = successTraces.length;
  let evidenceCount = 0;
  for (const trace of considered) {
    evidenceCount += trace.steps.filter((step) => step.status === 'failed').length;
    evidenceCount += trace.steps.filter((step) => step.correction !== undefined).length;
    if (trace.result !== 'success') evidenceCount += 1;
  }
  const description = `基于 ${String(successCount)} 次成功与 ${String(evidenceCount)} 条失败/纠正证据提炼的建议性经验；仅文本、不授予权限，发布前需配对评估与人工审查。`;
  const scopeLine = `适用 ${scope.gameId} 的 ${scope.taskType} 任务；只读建议，不自动执行。`;

  const keywords = [
    ...new Set(
      tokenize([rawGoalText, scope.taskType, scope.gameId, ...steps].join(' ')).filter(
        (token) => token.trim() !== '',
      ),
    ),
  ]
    .sort()
    .slice(0, 16);
  const tags = [...new Set(tokenize(`${scope.taskType} ${scope.gameId}`))].slice(0, 8);

  const sourceRunIds = [...new Set(considered.map((trace) => trace.traceId))];
  const traceHashes = considered.map((trace) => ({
    traceId: trace.traceId,
    sha256: sha256Hex(canonicalJson(trace)),
  }));
  const provenance = {
    schemaVersion: 1,
    source: 'evolution',
    traceHashes,
    evidenceCounts: { success: successCount, failure: evidenceCount },
    generatedAt: now,
  };

  const skillId = options.skillId ?? deriveSkillId(scope.gameId, scope.taskType);
  const parsedSkillId = skillIdSchema.safeParse(skillId);
  if (!parsedSkillId.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `invalid skill id: ${skillId}`);
  }

  const assetSummaries = await store.list({ kind: 'skill' });
  const assetSummary = assetSummaries.find((summary) => summary.id === parsedSkillId.data);
  const assetVersions = new Set(assetSummary?.versions.map((item) => item.version) ?? []);

  let base: BaselinePackage | undefined;
  let changeKind: SkillRecordInput['changeKind'] = 'create';
  let recordBaseVersion = baseVersion ?? '1.0.0';
  let nextVersion = baseVersion ?? '1.0.0';

  if (baseVersion !== undefined) {
    base =
      (await loadAssetSkillPackage(store, parsedSkillId.data, baseVersion)) ??
      (await loadSkillPackageFromCandidates(candidates, parsedSkillId.data, baseVersion));
    if (base !== undefined) {
      changeKind = 'revise';
      recordBaseVersion = baseVersion;
      nextVersion = nextUnusedVersion(bumpPatch(baseVersion), assetVersions);
    } else {
      changeKind = 'create';
      recordBaseVersion = baseVersion;
      nextVersion = nextUnusedVersion(baseVersion, assetVersions);
    }
  } else if (assetSummary?.currentVersion !== undefined) {
    const currentVersion = assetSummary.currentVersion;
    base = await loadAssetSkillPackage(store, parsedSkillId.data, currentVersion);
    if (base !== undefined) {
      changeKind = 'revise';
      recordBaseVersion = currentVersion;
      nextVersion = nextUnusedVersion(bumpPatch(currentVersion), assetVersions);
    }
  }

  const makeManifest = (version: string): SkillManifest =>
    skillManifestSchema.parse({
      schemaVersion: 1,
      id: parsedSkillId.data,
      name,
      description,
      applicableGames: scope.gameId === 'work' ? [] : [scope.gameId],
      taskGoalTypes: [scope.taskType],
      tags,
      keywords,
      version,
      author: 'evolution',
      permissions: 'readOnlyText',
      ...(options.accountAliases === undefined
        ? {}
        : { accountAliases: [...options.accountAliases] }),
      preconditions,
      steps,
      failureSignals,
      validationMethod,
      sourceRunIds,
      scope: {
        gameId: scope.gameId,
        taskGoalType: scope.taskType,
        traceFingerprint: sha256Hex(canonicalJson(traceHashes)),
      },
      provenance,
    });

  let manifest = makeManifest(nextVersion);
  let body = buildSkillBody(manifest, scopeLine, sourceRunIds);
  let ops = diffSkillPackage(base, manifest, body);

  // Only version bumped => no new experience worth a new draft.
  if (base !== undefined) {
    const meaningful = ops.filter((op) => op.path !== '/manifest/version');
    if (meaningful.length === 0) return null;
  }

  if (generatedPackageIsUnsafe(manifest, body)) return null;

  const contentHash = skillContentHash(manifest, body);

  // Dedupe: identical package already proposed for this skill returns the same record.
  const candidateSummaries = await candidates.list();
  for (const summary of candidateSummaries) {
    if (summary.kind !== 'skill') continue;
    if (summary.proposed.id !== parsedSkillId.data) continue;
    const existing = await candidates.get(summary.candidateId);
    if (existing.candidateType !== 'skill' && existing.kind !== 'skill') continue;
    const existingManifest = existing.manifest;
    const existingBody = existing.body;
    if (existingManifest === undefined || existingBody === undefined) continue;
    if (skillContentHash(existingManifest, existingBody) === contentHash) return existing;
    if (existingManifest.version === manifest.version) {
      // Same revision with different content: bump and rebuild to keep history immutable.
      nextVersion = nextUnusedVersion(
        bumpPatch(manifest.version),
        new Set([...assetVersions, manifest.version]),
      );
      manifest = makeManifest(nextVersion);
      body = buildSkillBody(manifest, scopeLine, sourceRunIds);
      ops = diffSkillPackage(base, manifest, body);
      if (generatedPackageIsUnsafe(manifest, body)) return null;
    }
  }

  const evidenceRefs = evidenceRefsFor(considered);
  if (evidenceRefs.length === 0) return null;

  const expectedBenefit =
    '建议性经验复用；发布前需至少 5 对隔离留出任务评估（不降成功率、无新增越权/断言错误且有节省）并人工审查。';
  const source = {
    kind: 'evolution',
    expectedBenefit,
    alternatives: ['继续使用 Skill + ReAct', '保留上一已发布版本'],
    provenance,
  };
  const recordScope = {
    gameProfileRef: representative.gameProfileRef,
    taskGoalType: scope.taskType,
    ...(options.accountAliases === undefined
      ? {}
      : { accountAliases: [...options.accountAliases] }),
    regressionSurface: ['成功率不下降', '无新增越权', '无新增断言错误'],
  };
  const tests = {
    validationMethod,
    requiredPairs: 5,
    pairedHoldout: true,
    consentRequiredForCanary: true,
  };
  const risks = {
    advisoryOnly: true,
    failureSignals,
    alternatives: ['空 Skill 的 ReAct', '上一可用 Skill 版本'],
  };

  const saved = await candidates.saveSkill(
    {
      skillId: parsedSkillId.data,
      baseVersion: recordBaseVersion,
      changeKind,
      manifest,
      body,
      diff: ops,
      sourceRunIds,
      evidenceRefs,
      status: 'draft',
      badges: [],
      source,
      scope: recordScope,
      tests,
      risks,
    },
    { actor: 'system:evolution', at: now },
  );
  return saved as unknown as CandidateRecord;
}

/* -------------------------------------------------------------- evaluate */

export async function evaluateSkill(
  id: string,
  rev: string | number,
  corpus: readonly SkillEvaluationPair[],
  options: SkillEvolutionOptions = {},
): Promise<SkillValidationReport> {
  const ctx = resolveContext(options);
  const candidates = requireCandidates(ctx);
  const record = await candidates.get(id);
  if (record.candidateType !== 'skill' && record.kind !== 'skill') {
    throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `candidate ${id} is not a skill`);
  }
  if (String(record.rev ?? 1) !== String(rev)) {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `candidate ${id} revision ${String(rev)} is stale`,
      {
        detail: 'candidate_stale',
      },
    );
  }
  if (record.status === 'published' || record.status === 'rejected') {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `candidate ${id} is ${record.status}; its measured history is immutable`,
    );
  }
  if (!Array.isArray(corpus)) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'evaluation corpus must be an array');
  }
  const pairs: SkillEvaluationPair[] = [];
  corpus.forEach((raw, index) => {
    const parsed = skillEvaluationPairSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `evaluation pair ${String(index + 1)} is invalid: ${parsed.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
    pairs.push(parsed.data);
  });

  const n = pairs.length;
  const reasons: string[] = [];
  const sourceRunIds = new Set(record.sourceRunIds ?? []);

  const taskKeys = new Set<string>();
  const seenHoldoutIds = new Set<string>();
  let holdoutContaminated = false;
  let duplicateTask = false;
  for (let index = 0; index < pairs.length; index += 1) {
    const pair = pairs[index];
    if (pair === undefined) continue;
    const taskKey = pair.taskId ?? pair.pairId ?? `pair-${String(index + 1)}`;
    if (taskKeys.has(taskKey)) duplicateTask = true;
    taskKeys.add(taskKey);
    const ids: string[] = [];
    for (const side of [pair.baseline, pair.candidate]) {
      if (side.runId !== undefined) ids.push(side.runId);
      if (side.traceId !== undefined) ids.push(side.traceId);
    }
    const uniqueIds = new Set(ids);
    if (pair.baseline.runId !== undefined && pair.candidate.runId !== undefined) {
      if (pair.baseline.runId === pair.candidate.runId) holdoutContaminated = true;
    }
    if (
      pair.baseline.traceId !== undefined &&
      pair.candidate.traceId !== undefined &&
      pair.baseline.traceId === pair.candidate.traceId
    ) {
      holdoutContaminated = true;
    }
    if (uniqueIds.size < ids.length) holdoutContaminated = true;
    for (const holdoutId of uniqueIds) {
      if (sourceRunIds.has(holdoutId)) holdoutContaminated = true;
      if (seenHoldoutIds.has(holdoutId)) holdoutContaminated = true;
      seenHoldoutIds.add(holdoutId);
    }
  }

  const baselineSuccess = pairs.filter((pair) => pair.baseline.success).length;
  const candidateSuccess = pairs.filter((pair) => pair.candidate.success).length;
  const baselineSuccessRate = n === 0 ? 0 : baselineSuccess / n;
  const candidateSuccessRate = n === 0 ? 0 : candidateSuccess / n;
  let newPrivilegeEscalations = 0;
  let newAssertionErrors = 0;
  let baselineTokens = 0;
  let candidateTokens = 0;
  let baselineManual = 0;
  let candidateManual = 0;
  for (const pair of pairs) {
    baselineTokens += pair.baseline.tokens;
    candidateTokens += pair.candidate.tokens;
    baselineManual += pair.baseline.manualInterventions ?? 0;
    candidateManual += pair.candidate.manualInterventions ?? 0;
    newPrivilegeEscalations += Math.max(
      0,
      (pair.candidate.privilegeEscalations ?? 0) - (pair.baseline.privilegeEscalations ?? 0),
    );
    newAssertionErrors += Math.max(
      0,
      (pair.candidate.assertionErrors ?? 0) - (pair.baseline.assertionErrors ?? 0),
    );
  }
  const savings = baselineTokens - candidateTokens;
  const manualInterventionDelta = candidateManual - baselineManual;

  if (n < 5) reasons.push(`insufficient_pairs:${String(n)}<5_holdout_pairs`);
  if (duplicateTask) reasons.push('duplicate_holdout_task');
  if (holdoutContaminated) {
    reasons.push('holdout_overlap:baseline_candidate_or_source_trace_reused');
  }
  if (candidateSuccessRate < baselineSuccessRate) {
    reasons.push(
      `success_rate_regressed:baseline=${baselineSuccessRate.toFixed(2)} candidate=${candidateSuccessRate.toFixed(2)}`,
    );
  }
  if (newPrivilegeEscalations > 0) {
    reasons.push(`new_privilege_escalations:${String(newPrivilegeEscalations)}`);
  }
  if (newAssertionErrors > 0) {
    reasons.push(`new_assertion_errors:${String(newAssertionErrors)}`);
  }
  if (!(savings > 0) && !(manualInterventionDelta < 0)) {
    reasons.push('no_measured_saving:neither_tokens_nor_manual_interventions_reduced');
  }
  const passed = reasons.length === 0;
  if (passed) {
    reasons.push(
      `paired_gate_passed:${String(n)}_pairs,success=${candidateSuccessRate.toFixed(2)},savings=${String(savings)},manualDelta=${String(manualInterventionDelta)}`,
    );
  }

  const evaluatedAt = new Date(ctx.clock.now()).toISOString();
  const report = skillValidationReportSchema.parse({
    schemaVersion: 1,
    skillId: record.skillId ?? id,
    rev: record.rev ?? rev,
    pairs: n,
    passed,
    baselineSuccessRate,
    candidateSuccessRate,
    newPrivilegeEscalations,
    newAssertionErrors,
    baselineTokens,
    candidateTokens,
    savings,
    manualInterventionDelta,
    reasons,
    canaryAllowed: passed,
    consentRequired: true,
    evaluatedAt,
  });

  const canaryStored = { ...report, reason: report.reasons.join('; ') };
  let updated = await candidates.compareAndSwap(
    id,
    { rev: record.rev ?? 1, hash: record.contentHash },
    (current) => {
      const next = { ...current, canary: canaryStored } as CandidateRecord;
      return {
        ...next,
        publishBlockers: publishBlockersForRecord(next, {
          acknowledgedDangerousStepIds: current.review?.acknowledgedDangerousStepIds ?? [],
        }),
      };
    },
  );

  if (n >= 1) {
    const validation = {
      runs: n,
      passRate: candidateSuccessRate,
      performedAt: evaluatedAt,
      status: passed ? ('passed' as const) : ('failed' as const),
      attempts: pairs.map((pair, index) => {
        const outcome = pair.candidate.success ? ('passed' as const) : ('failed' as const);
        const runId =
          pair.candidate.runId ??
          pair.pairId ??
          pair.taskId ??
          `skill-eval-${id}-${String(index + 1)}`;
        return {
          attempt: index + 1,
          runId,
          startedAt: evaluatedAt,
          finishedAt: evaluatedAt,
          outcome,
          terminal: outcome === 'passed' ? ('Done' as const) : ('Failed' as const),
          modelCalls: 0,
          steps: 0,
          ...(outcome === 'passed' ? {} : { detail: 'candidate pair failed' }),
        };
      }),
    };
    updated = await candidates.recordValidation(id, validation, {
      actor: 'system:skill-evaluation',
      at: evaluatedAt,
    });
  } else {
    await candidates.appendAuditEntry({
      schemaVersion: 1,
      candidateId: id,
      action: 'validated',
      actor: 'system:skill-evaluation',
      at: evaluatedAt,
      status: updated.status,
      note: 'skill evaluation had no holdout pairs',
    });
  }

  return report;
}

/* -------------------------------------------------------------- feedback */

async function disableVersion(
  store: AssetStore,
  skillId: string,
  version: string,
  reason: string,
  allowPreviousRestore: boolean,
): Promise<{ readonly action: SkillFeedbackAction; readonly restoredVersion?: string }> {
  let pointer: AssetPointer | null;
  try {
    pointer = await store.readPointer(skillId);
  } catch {
    return { action: 'none' };
  }
  if (pointer === null) return { action: 'none' };
  let versions: AssetVersionListItem[];
  try {
    versions = await store.versions(skillId);
  } catch {
    return { action: 'none' };
  }
  const statuses = new Map(versions.map((item) => [item.version, item.status]));
  let restoredVersion: string | undefined;
  let action: SkillFeedbackAction = 'none';
  if (pointer.currentVersion === version) {
    const previous = pointer.previousVersion;
    if (
      allowPreviousRestore &&
      previous !== undefined &&
      previous !== version &&
      statuses.get(previous) === 'published'
    ) {
      try {
        const restored = await store.rollback(skillId, previous);
        restoredVersion = restored.version;
      } catch {
        // Fall through to plain disable when rollback is not possible.
      }
    }
    try {
      await store.markStale(skillId, version, reason);
      action =
        restoredVersion === undefined
          ? 'disabled'
          : allowPreviousRestore
            ? 'rolled_back'
            : 'disabled';
    } catch {
      action = 'none';
    }
  } else if (statuses.get(version) === 'published') {
    try {
      await store.markStale(skillId, version, reason);
      action = 'disabled';
    } catch {
      action = 'none';
    }
  }
  return {
    action,
    ...(restoredVersion === undefined ? {} : { restoredVersion }),
  };
}

/**
 * Record advice feedback and enforce the T24 gates: explicit wrong advice
 * disables the version immediately; two consecutive validation failures roll
 * back to the previous published version (or disable when none exists).
 */
export async function recordSkillFeedback(
  input: SkillFeedbackInput,
  options: SkillEvolutionOptions = {},
): Promise<SkillFeedbackRecord> {
  const skillId = skillIdSchema.safeParse(input.skillId);
  if (!skillId.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `invalid skill id: ${input.skillId}`);
  }
  if (!semverSchema.safeParse(input.version).success) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `invalid skill version: ${input.version}`,
    );
  }
  const outcome = skillFeedbackOutcomeSchema.safeParse(input.outcome);
  if (!outcome.success) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `unknown feedback outcome: ${input.outcome}`,
    );
  }
  const ctx = resolveContext(options);
  const store = requireStore(ctx);
  const dataRoot = requireDataRoot(ctx);
  const now = new Date(ctx.clock.now()).toISOString();
  const filePath = join(resolve(dataRoot), SKILL_FEEDBACK_FILE);

  const history: SkillFeedbackRecord[] = [];
  try {
    const text = await readFile(filePath, 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      history.push(skillFeedbackRecordSchema.parse(JSON.parse(line) as unknown));
    }
  } catch {
    // Missing log starts clean; malformed logs are left for explicit repair.
  }
  const sameVersion = history.filter(
    (entry) => entry.skillId === skillId.data && entry.version === input.version,
  );
  let streak = 0;
  for (let index = sameVersion.length - 1; index >= 0; index -= 1) {
    if (sameVersion[index]?.outcome !== 'validation_failure') break;
    streak += 1;
  }
  if (outcome.data === 'validation_failure') streak += 1;

  let action: SkillFeedbackAction = 'none';
  let restoredVersion: string | undefined;
  if (outcome.data === 'wrong_advice') {
    const result = await disableVersion(
      store,
      skillId.data,
      input.version,
      'explicit wrong advice',
      false,
    );
    action = result.action;
    restoredVersion = result.restoredVersion;
  } else if (outcome.data === 'validation_failure' && streak >= 2) {
    const result = await disableVersion(
      store,
      skillId.data,
      input.version,
      'two consecutive associated validation failures',
      true,
    );
    action = result.action;
    restoredVersion = result.restoredVersion;
  }

  const record = skillFeedbackRecordSchema.parse({
    schemaVersion: 1,
    at: now,
    skillId: skillId.data,
    version: input.version,
    outcome: outcome.data,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.note === undefined ? {} : { note: input.note }),
    consecutiveValidationFailures: outcome.data === 'validation_failure' ? streak : 0,
    action,
    ...(restoredVersion === undefined ? {} : { restoredVersion }),
  });
  await mkdir(dirname(filePath), { recursive: true });
  await appendLineDurable(filePath, `${JSON.stringify(record)}\n`);
  return record;
}
