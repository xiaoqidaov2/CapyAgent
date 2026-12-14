import { existsSync, type Stats } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { PolicyAuthorizationGate } from '../../app/authorization.js';
import { validateCandidate as executeCandidateValidation } from '../../app/candidate-validation.js';
import { buildEnvFingerprint, buildProbeCacheKey } from '../../app/probe.js';
import { StateChangeVerifier } from '../../app/probe-verifier.js';
import { snapshotFromProgress } from '../../app/run-progress.js';
import {
  assertRecognitionReady,
  type CliModelOptions,
  type RunConfig as CompositionRunConfig,
  type CreatedRecognizer,
  createCliPorts,
  createRecognizer,
  createWorkPorts,
  gameProfileRefOf,
  type RecognitionSummary,
  type RecognizerChoice,
  readGameProfile,
  runComposition,
  runWorkComposition,
  runWorkflowReplayComposition,
} from '../../cli/composition.js';
import {
  candidateSchema,
  type ValidationSummary,
  type WorkflowCandidate,
} from '../../contracts/candidate.js';
import type { CandidateRecord } from '../../contracts/candidate-record.js';
import type { RunMode, TerminalState } from '../../contracts/common.js';
import type {
  DevicePort,
  Frame,
  IntegrityLevel,
  ProbeVerifier,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowSummary,
} from '../../contracts/device.js';
import { probePlanSchema } from '../../contracts/device.js';
import { ERROR, type ErrorCode, LingyiError } from '../../contracts/errors.js';
import type { GameProfile, GameProfileRef, ProbeTarget } from '../../contracts/game.js';
import type {
  AuthReceipt,
  CandidateView,
  CapabilitySnapshot,
  ConversationItem,
  CorrectionReceipt,
  CredentialStatus,
  GoalAcceptance,
  GoalSubmitRequest,
  InvokeRequestOf,
  InvokeResponseOf,
  RunRecovery,
  RunSnapshot,
  ScheduleCreateRequest,
  SessionSummary,
  SessionView,
  StopReceipt,
  StoredSchedule,
  WorkspaceCheckResponse,
} from '../../contracts/ipc.js';
import { authorizationDecisionSchema } from '../../contracts/ipc.js';
import type { HistoryLayer } from '../../contracts/model.js';
import type {
  BudgetPolicy,
  BudgetSnapshot,
  PendingSideEffect,
  RunCheckpoint,
  RunEvent,
  RunProgress,
  RunRequest,
  RunState,
  WorkspaceContext,
} from '../../contracts/run.js';
import { runRequestSchema, workspaceContextSchema } from '../../contracts/run.js';
import type { Assertion, Workflow, WorkflowRef } from '../../contracts/workflow.js';
import { assertionSchema, workflowSchema } from '../../contracts/workflow.js';
import { LocalLogReader } from '../../core/logs/log-reader.js';
import { LoopControl, type LoopControlChannel } from '../../core/loop/control.js';
import { RunController, type RunHandle } from '../../core/loop/controller.js';
import { ledgerDigest } from '../../core/loop/integrity.js';
import type { LoopResult } from '../../core/loop/loop.js';
import type {
  AssertionEvaluator,
  AuthorizationDecision,
  AuthorizationGate,
  AuthorizationRequest,
  Clock,
  EventSink as LoopEventSink,
} from '../../core/loop/ports.js';
import { ScheduleHistory } from '../../core/scheduler/history.js';
import {
  findUnattendedViolation,
  type ScheduleJob,
  Scheduler,
} from '../../core/scheduler/scheduler.js';
import { deriveHistoryLayer } from '../../core/session/history.js';
import type { AssetSummary as StoredAssetSummary } from '../../core/store/asset-store.js';
import { AssetStore } from '../../core/store/asset-store.js';
import { CandidateStore, workflowCandidateOf } from '../../core/store/candidate-store.js';
import { validationIsMachinePassing } from '../../core/store/publish-gate.js';
import { SettingsStore } from '../../core/store/settings-store.js';
import { FileCheckpointStore } from '../../core/trace/checkpoint.js';
import { FileFrameStore } from '../../core/trace/frame-store.js';
import { isErrnoCode, writeFileAtomic } from '../../core/trace/fs-utils.js';
import { isRecord } from '../../core/trace/json.js';
import { assertCheckpointResumable } from '../../core/trace/resume.js';
import { FileTraceSink, readTrace } from '../../core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../../core/verify/assertions.js';
import {
  buildRerunRequest,
  DEFAULT_RERUN_BUDGET,
  RERUN_TASK_GOAL_TYPE,
} from '../../core/workflow/runner.js';
import {
  createPowerShellHookLauncher,
  type RecordingOptions,
  type RecordingResult,
  WindowsInputRecorder,
} from '../../device/windows/input-recorder.js';
import { Win32Query, type WindowQueryBackend } from '../../device/windows/win32-query.js';
import { WindowsDevice } from '../../device/windows/windows-device.js';
import type { EventSink, GuiService } from './gui-service.js';
import { RunEventBroker } from './run-broker.js';
import { ScheduleStore } from './schedule-store.js';

/**
 * 真实 GUI 服务（Issue #27）：把 `GuiService` 接到真实运行、设备与资产库。
 *
 * 三条规则：
 * 1. 演示数据只属于 `DemoGuiService`。这里任何拿不到的事实都抛契约错误码，绝不
 *    回退到 `demo-fixtures.ts`。
 * 2. 运行只走组合根：explore 用 `runComposition`，rerun 用
 *    `runWorkflowReplayComposition`（与 CLI 同一条装配）。事件经 `RunEventBroker`
 *    编号、合批并重放。
 * 3. 运行控制（纠正/暂停/恢复/立即中断）与候选审查（get/edit/reject/publish）走
 *    真实控制通道与审查库；录制走录制控制通道（被动钩子 → Trace），复跑走
 *    Workflow replay；未装配的模式显式报「未接线」，不伪造成功。
 *
 * 运行配置来自 `<dataRoot>/gui-runtime.json`，schema 见 `docs/GUI-RUNTIME.md`。
 */

/* --------------------------------------------------------------- runtime config */

export type GuiRuntimeConfig = {
  readonly dataRoot: string;
  readonly executable: string;
  readonly executableArgs: readonly string[];
  readonly gameProfilePath: string;
  readonly allowRoots: readonly string[];
  readonly hostIntegrity: IntegrityLevel;
  /** 识别引擎；缺省 `maa`。`none` 只用于显式关闭识别（像素断言仍可用）。 */
  readonly recognizer: RecognizerChoice;
  readonly taskGoalType: string;
  readonly goalAssertions: readonly Assertion[];
  readonly model: CliModelOptions;
  readonly budget: BudgetPolicy;
  /**
   * 单次模型调用超时。GUI 走带图上下文时实测 25–45s，固定 30s 会在首次决策前
   * 超时（Issue #91）；缺省 120s，与 CLI `--model-timeout-ms` 同义。
   */
  readonly modelTimeoutMs: number;
  readonly foreground: boolean;
  readonly settleMs: number | undefined;
  /** 档案读一次就固定：运行开始后换档案会让报告与探测键对不上。 */
  readonly profile: GameProfile;
  readonly gameProfileRef: GameProfileRef;
  readonly probeTargets: readonly ProbeTarget[];
};

const INTEGRITY_LEVELS: readonly IntegrityLevel[] = [
  'untrusted',
  'low',
  'medium',
  'high',
  'system',
];

const DEFAULT_BUDGET: BudgetPolicy = {
  maxSteps: 12,
  maxDurationMs: 600_000,
  maxTokens: 200_000,
};

/**
 * GUI 模型调用缺省超时：带图调用实测 25–45s，30s 会在首次决策前超时（#91）。
 * 下限 1s 只挡 0/负数/小数；需要更短超时的测试走 `LoopRunOptions` 直接注入。
 */
export const DEFAULT_GUI_MODEL_TIMEOUT_MS = 120_000;
export const MIN_GUI_MODEL_TIMEOUT_MS = 1_000;

/** 运行卡证据抽屉的步骤上限（TRD §7.5.1「最近 20 步」）。 */
const MAX_EVIDENCE_STEPS = 20;

export const RUNTIME_CONFIG_FILE = 'gui-runtime.json';

/**
 * 配置校验错误统一带 `detail: <字段名>`：渲染层据此把服务端拒绝定位到具体输入框，
 * 同时保留中文 message 给日志与 CLI。缺文件的 `unwired` 是唯一例外（路由会透传文案）。
 */
function configFieldError(key: string, message: string): LingyiError {
  return new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `gui-runtime.json: ${message}`, {
    detail: key,
  });
}

function requireString(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw configFieldError(key, `${key} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw configFieldError(key, `${key} 必须是字符串`);
  }
  return value.trim();
}

function optionalStringArray(source: Record<string, unknown>, key: string): readonly string[] {
  const value = source[key];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw configFieldError(key, `${key} 必须是字符串数组`);
  }
  return value as string[];
}

function resolveFrom(base: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(base, value);
}

type GuiConfigCommon = {
  readonly dataRoot: string;
  readonly allowRoots: readonly string[];
  readonly hostIntegrity: IntegrityLevel;
  readonly budget: BudgetPolicy;
  readonly model: CliModelOptions;
  readonly modelTimeoutMs: number;
  readonly foreground: boolean;
};

/** Fields shared by window and work runs; `work` never needs a game profile. */
function parseGuiConfigCommon(
  raw: Record<string, unknown>,
  dataRoot: string,
  defaultBudget: BudgetPolicy = DEFAULT_BUDGET,
): GuiConfigCommon {
  const base = dataRoot;
  const allowRoots = optionalStringArray(raw, 'allowRoots').map((root) => resolveFrom(base, root));

  const hostIntegrityRaw = optionalString(raw, 'hostIntegrity') ?? 'medium';
  const hostIntegrity = INTEGRITY_LEVELS.find((level) => level === hostIntegrityRaw);
  if (hostIntegrity === undefined) {
    throw configFieldError(
      'hostIntegrity',
      `hostIntegrity 必须是 ${INTEGRITY_LEVELS.join('|')} 之一`,
    );
  }

  const budgetRaw = raw.budget;
  const budgetSource = isRecord(budgetRaw) ? budgetRaw : {};
  const positive = (key: keyof BudgetPolicy, fallback: number): number => {
    const value = budgetSource[key];
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw configFieldError(`budget.${key}`, `budget.${key} 必须是正整数`);
    }
    return value;
  };
  const budget: BudgetPolicy = {
    maxSteps: positive('maxSteps', defaultBudget.maxSteps),
    maxDurationMs: positive('maxDurationMs', defaultBudget.maxDurationMs),
    maxTokens: positive('maxTokens', defaultBudget.maxTokens),
  };

  const modelRaw = raw.model;
  const modelSource = isRecord(modelRaw) ? modelRaw : {};
  const model: CliModelOptions = {
    ...(optionalString(modelSource, 'baseUrl') === undefined
      ? {}
      : { baseUrl: optionalString(modelSource, 'baseUrl') as string }),
    ...(optionalString(modelSource, 'endpointId') === undefined
      ? {}
      : { endpointId: optionalString(modelSource, 'endpointId') as string }),
    ...(optionalString(modelSource, 'modelId') === undefined
      ? {}
      : { modelId: optionalString(modelSource, 'modelId') as string }),
    ...(optionalString(modelSource, 'apiKeyFile') === undefined
      ? {}
      : { apiKeyFile: resolveFrom(base, optionalString(modelSource, 'apiKeyFile') as string) }),
  };

  const modelTimeoutRaw = raw.modelTimeoutMs;
  let modelTimeoutMs = DEFAULT_GUI_MODEL_TIMEOUT_MS;
  if (modelTimeoutRaw !== undefined) {
    if (
      typeof modelTimeoutRaw !== 'number' ||
      !Number.isInteger(modelTimeoutRaw) ||
      modelTimeoutRaw < MIN_GUI_MODEL_TIMEOUT_MS
    ) {
      throw configFieldError(
        'modelTimeoutMs',
        `modelTimeoutMs 必须是 ≥ ${MIN_GUI_MODEL_TIMEOUT_MS} 的整数（毫秒）`,
      );
    }
    modelTimeoutMs = modelTimeoutRaw;
  }

  return {
    dataRoot,
    allowRoots: allowRoots.length > 0 ? allowRoots : [dataRoot],
    hostIntegrity,
    budget,
    model,
    modelTimeoutMs,
    foreground: raw.foreground === true,
  };
}

/**
 * 校验并解析运行配置对象（不含文件读取），供 `loadGuiRuntimeConfig` 与首启配置界面共用。
 *
 * 相对路径按 `dataRoot`（即配置文件所在目录）解析；字段缺失与档案不合法都显式失败，
 * 不在调用点补默认值来「让它跑起来」。
 */
export async function parseGuiRuntimeConfig(
  source: unknown,
  dataRoot: string,
): Promise<GuiRuntimeConfig> {
  if (!isRecord(source)) {
    throw configFieldError('<root>', '必须是对象');
  }
  const raw = source;
  const base = dataRoot;
  const executable = resolveFrom(base, requireString(raw, 'executable'));
  const gameProfilePath = resolveFrom(base, requireString(raw, 'gameProfilePath'));

  const recognizerRaw = raw.recognizer;
  let recognizer: RecognizerChoice;
  if (recognizerRaw === undefined) {
    recognizer = 'maa';
  } else if (recognizerRaw === 'maa' || recognizerRaw === 'none') {
    recognizer = recognizerRaw;
  } else {
    throw configFieldError(
      'recognizer',
      `recognizer 必须是 maa|none 之一（收到 ${JSON.stringify(recognizerRaw)}）`,
    );
  }

  const assertionsRaw = raw.goalAssertions;
  if (!Array.isArray(assertionsRaw) || assertionsRaw.length === 0) {
    throw configFieldError('goalAssertions', 'goalAssertions 必须是非空数组（运行需要目标断言）');
  }
  const goalAssertions: Assertion[] = assertionsRaw.map((entry, index) => {
    const parsed = assertionSchema.safeParse(entry);
    if (!parsed.success) {
      throw configFieldError(
        `goalAssertions[${index}]`,
        `goalAssertions[${index}] 不是合法断言：${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return parsed.data;
  });

  const common = parseGuiConfigCommon(raw, dataRoot);
  let profile: GameProfile;
  try {
    profile = await readGameProfile(gameProfilePath);
  } catch (cause) {
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      `gui-runtime.json: gameProfilePath 无法读取或不是合法档案：${gameProfilePath}`,
      { cause, detail: 'gameProfilePath' },
    );
  }
  const settleRaw = raw.settleMs;
  const settleMs =
    settleRaw === undefined
      ? undefined
      : typeof settleRaw === 'number' && Number.isInteger(settleRaw) && settleRaw >= 0
        ? settleRaw
        : (() => {
            throw configFieldError('settleMs', 'settleMs 必须是非负整数');
          })();

  return {
    ...common,
    executable,
    executableArgs: optionalStringArray(raw, 'executableArgs'),
    gameProfilePath,
    recognizer,
    taskGoalType: optionalString(raw, 'taskGoalType') ?? 'custom',
    goalAssertions,
    settleMs,
    profile,
    gameProfileRef: gameProfileRefOf(profile),
    probeTargets: profile.probeTargets ?? [],
  };
}

/**
 * `work` 运行只需要模型、预算与允许根：没有 executable、游戏档案或目标断言也能启动
 * （PRD LY-24）。配置文件缺省时用 work 默认预算；存在时只校验 work 用到的字段，
 * 不因为窗口字段缺失而拒绝。
 */
export type GuiWorkConfig = GuiConfigCommon;

const DEFAULT_WORK_BUDGET: BudgetPolicy = {
  maxSteps: 20,
  maxDurationMs: 1_800_000,
  maxTokens: 400_000,
};

export async function loadGuiWorkConfig(dataRoot: string): Promise<GuiWorkConfig> {
  let text: string;
  try {
    text = await readFile(path.join(dataRoot, RUNTIME_CONFIG_FILE), 'utf8');
  } catch (cause) {
    if (isErrnoCode(cause, 'ENOENT')) {
      return parseGuiConfigCommon({}, dataRoot, DEFAULT_WORK_BUDGET);
    }
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '读取 gui-runtime.json 失败', {
      cause,
      detail: '<root>',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'gui-runtime.json 不是合法 JSON', {
      cause,
      detail: '<root>',
    });
  }
  if (!isRecord(raw)) throw configFieldError('<root>', '必须是对象');
  return parseGuiConfigCommon(raw, dataRoot, DEFAULT_WORK_BUDGET);
}

/** 读文件并委托 `parseGuiRuntimeConfig`；缺文件保留可操作的「未接线」文案。 */
export async function loadGuiRuntimeConfig(dataRoot: string): Promise<GuiRuntimeConfig> {
  const file = path.join(dataRoot, RUNTIME_CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    throw new LingyiError(
      ERROR.CONTRACT_PARAM_INVALID,
      '未接线：缺少 gui-runtime.json。请在标题栏「运行配置」中填写 executable、gameProfilePath 与目标断言，详见 docs/GUI-RUNTIME.md。',
      { cause, detail: 'unwired' },
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'gui-runtime.json 不是合法 JSON', {
      cause,
      detail: '<root>',
    });
  }
  return parseGuiRuntimeConfig(raw, dataRoot);
}

/**
 * Work folder precheck used by both the UI and `submitGoal`. It answers with the
 * same facts the loop's `FilesystemWorkspaceProbe` will enforce; it only checks
 * existence, directory-ness and writability, never writes into the folder.
 */
export async function checkWorkspacePath(input: string): Promise<WorkspaceCheckResponse> {
  if (!path.isAbsolute(input)) return { ok: false, reason: 'not_absolute' };
  let resolved: string;
  try {
    resolved = await realpath(path.resolve(input));
  } catch {
    return { ok: false, reason: 'missing' };
  }
  let info: Stats;
  try {
    info = await stat(resolved);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!info.isDirectory()) return { ok: false, reason: 'not_directory' };
  // The run's FilesystemWorkspaceProbe proves writability the same way: create
  // a temp directory and remove it. `access(W_OK)` is unreliable for Windows
  // ACLs, so the check must exercise the write itself.
  const probeDir = await mkdtemp(path.join(resolved, '.lingyi-probe-')).catch(() => undefined);
  if (probeDir === undefined) return { ok: false, reason: 'not_writable' };
  await rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
  return { ok: true, path: resolved };
}

/**
 * 配置文档：界面可回填的字段集合（不含档案解析产物与数据根）。
 * 路径均为解析后的绝对路径；`model.apiKeyFile` 只回路径，绝不读取密钥内容。
 */
export type GuiRuntimeConfigDocument = {
  executable: string;
  executableArgs: readonly string[];
  gameProfilePath: string;
  allowRoots: readonly string[];
  hostIntegrity: IntegrityLevel;
  recognizer: RecognizerChoice;
  taskGoalType: string;
  goalAssertions: readonly Assertion[];
  model: CliModelOptions;
  budget: BudgetPolicy;
  modelTimeoutMs: number;
  settleMs?: number;
  foreground: boolean;
};

export function runtimeConfigDocumentOf(config: GuiRuntimeConfig): GuiRuntimeConfigDocument {
  return {
    executable: config.executable,
    executableArgs: [...config.executableArgs],
    gameProfilePath: config.gameProfilePath,
    allowRoots: [...config.allowRoots],
    hostIntegrity: config.hostIntegrity,
    recognizer: config.recognizer,
    taskGoalType: config.taskGoalType,
    goalAssertions: [...config.goalAssertions],
    model: { ...config.model },
    budget: { ...config.budget },
    modelTimeoutMs: config.modelTimeoutMs,
    ...(config.settleMs === undefined ? {} : { settleMs: config.settleMs }),
    foreground: config.foreground,
  };
}

/** 资产库摘要 → IPC 视图（`assetId` 字段名与 `asset:get` 请求一致）。 */
function assetSummaryOf(asset: StoredAssetSummary): InvokeResponseOf<'lingyi:asset:list'>[number] {
  return {
    assetId: asset.id,
    kind: asset.kind,
    ...(asset.currentVersion === undefined ? {} : { currentVersion: asset.currentVersion }),
    ...(asset.currentStatus === undefined ? {} : { currentStatus: asset.currentStatus }),
    versions: asset.versions.map((version) => ({
      version: version.version,
      contentHash: version.contentHash,
      createdAt: version.createdAt,
      status: version.status,
      ...(version.publishedAt === undefined ? {} : { publishedAt: version.publishedAt }),
    })),
    updatedAt: asset.updatedAt,
  };
}

/* ------------------------------------------------------------------ sessions */

export type SessionRecordRun = {
  runId: string;
  mode: SessionSummary['mode'];
  startedAt: string;
  terminal?: TerminalState;
  reportRef?: string;
};

export type StoredRunExtras = {
  readonly sessionId: string;
  readonly mode: SessionSummary['mode'];
  readonly startedAt: string;
  /** Window modes only; a `work` run carries its workspace in `run.started`. */
  readonly gameProfileRef?: GameProfileRef;
  /** 本 run 的目标原文；恢复时用它重建请求，避免从会话项猜错（Issue #40）。 */
  goalText?: string;
  /** 恢复运行时续接的 Trace 序号（Issue #40）。 */
  resumedFrom?: number;
  terminated?: {
    readonly terminal: TerminalState;
    readonly reason?: string;
    readonly errorCode?: ErrorCode;
    readonly endedAt: string;
    readonly modelCalls: number;
    readonly steps: number;
    readonly budget: BudgetSnapshot;
    /** 执行器没有返回 trace（如组合根在启动前失败）时为 undefined。 */
    readonly tracePath?: string;
    readonly pendingSideEffects: readonly PendingSideEffect[];
  };
};

export type StoredSession = {
  readonly sessionId: string;
  readonly title: string;
  readonly mode: SessionSummary['mode'];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly items: ConversationItem[];
  readonly runs: SessionRecordRun[];
  readonly runExtras: Record<string, StoredRunExtras>;
  lastRun?: { runId: string; terminal?: TerminalState; at: string };
};

type SessionsFile = {
  schemaVersion: 1;
  updatedAt: string;
  sessions: StoredSession[];
};

function parseSessionsFile(raw: unknown): StoredSession[] {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.sessions)) {
    throw new LingyiError(ERROR.CONTRACT_VALIDATION_FAILED, '会话记录文件结构不合法');
  }
  for (const entry of raw.sessions) {
    if (
      !isRecord(entry) ||
      typeof entry.sessionId !== 'string' ||
      typeof entry.title !== 'string' ||
      typeof entry.mode !== 'string' ||
      !Array.isArray(entry.items) ||
      !Array.isArray(entry.runs) ||
      !isRecord(entry.runExtras)
    ) {
      throw new LingyiError(ERROR.CONTRACT_VALIDATION_FAILED, '会话记录条目结构不合法');
    }
  }
  return raw.sessions as unknown as StoredSession[];
}

/* ------------------------------------------------------------- authorization */

type PendingAuthorization = {
  readonly runId: string;
  readonly stepId: string;
  readonly resolve: (granted: boolean) => void;
};

/**
 * GUI 授权门：危险动作在运行内的真实等待点。
 *
 * 循环只在 `move('authorization_required')` 之后调用授权门，因此这里发出的
 * `authorization.required` 事件带有真实的运行状态（`AwaitingAuthorization`）。
 * 首条事件必须先真正转发进 broker，之后才能登记为该门「已发出」；循环在拿到
 * 决定后还会再发一次同名事件，服务层按 `authId` 丢弃重复的那条，否则界面上
 * 已确认的卡片会被重置回 pending。登记顺序反了会把首条也当重复丢掉（Issue #81）。
 */
class GuiAuthorizationGate implements AuthorizationGate {
  private sequence = 0;
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly receipts = new Map<string, AuthReceipt>();
  private readonly emitted = new Set<string>();

  constructor(
    private readonly deps: {
      runId: string;
      workflowVersion: string | undefined;
      emit: (event: RunEvent) => boolean;
      state: () => RunState | undefined;
      now: () => string;
    },
  ) {}

  async request(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    if (request.sideEffect === 'readOnly' || request.sideEffect === 'reversible') {
      return {
        authId: `auth-${request.runId}-${request.stepId}-${++this.sequence}`,
        granted: true,
        reason: 'auto_grant',
      };
    }

    this.sequence += 1;
    const authId = `auth-${request.runId}-${request.stepId}-${this.sequence}`;
    const emitted = this.deps.emit({
      runId: request.runId,
      stepId: request.stepId,
      state: this.deps.state() ?? 'AwaitingAuthorization',
      timestamp: this.deps.now(),
      type: 'authorization.required',
      authId,
      actionDigest: request.actionDigest,
      sideEffect: request.sideEffect,
      ...(this.deps.workflowVersion === undefined
        ? {}
        : { workflowVersion: this.deps.workflowVersion }),
    });
    if (!emitted) {
      return { authId, granted: false, reason: 'event_rejected' };
    }
    // 只有真正转发进 broker 后才登记；否则 emitRunEvent 会把首条当重复丢弃。
    this.emitted.add(authId);

    const decision = Promise.withResolvers<boolean>();
    this.pending.set(authId, {
      runId: request.runId,
      stepId: request.stepId,
      resolve: decision.resolve,
    });
    const granted = await decision.promise;
    return { authId, granted, reason: granted ? 'confirmed' : 'refused' };
  }

  /** 循环随后发出的同 `authId` 事件由服务层跳过。 */
  owns(authId: string): boolean {
    return this.emitted.has(authId);
  }

  respond(input: InvokeRequestOf<'lingyi:auth:respond'>): AuthReceipt {
    const parsed = authorizationDecisionSchema.parse(input);
    const existing = this.receipts.get(parsed.authId);
    if (existing !== undefined) return existing;

    const entry = this.pending.get(parsed.authId);
    if (entry === undefined) {
      throw new LingyiError(ERROR.AUTHORIZATION_REQUIRED, '授权已失效或不存在', {
        detail: 'dangerous_step_unconfirmed',
      });
    }
    if (parsed.scope.runId !== entry.runId || parsed.scope.stepId !== entry.stepId) {
      throw new LingyiError(ERROR.AUTHORIZATION_REQUIRED, '授权范围与待确认步骤不匹配');
    }

    this.pending.delete(parsed.authId);
    entry.resolve(parsed.decision === 'approve_once');
    const receipt: AuthReceipt = {
      authId: parsed.authId,
      decision: parsed.decision,
      recordedAt: this.deps.now(),
    };
    this.receipts.set(parsed.authId, receipt);
    return receipt;
  }

  /** 停止/结束时拒绝所有未决授权，保证循环不会卡在等待上。 */
  denyAll(): void {
    for (const [authId, entry] of this.pending) {
      this.pending.delete(authId);
      entry.resolve(false);
    }
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }
}

/* ------------------------------------------------------------------ run ports */

/** 默认执行器：真实组合根。测试可注入替身，但服务层语义不变。 */
export type GuiRunExecutorArgs = {
  readonly runId: string;
  readonly sessionId: string;
  readonly mode: RunMode;
  readonly goalText: string;
  readonly taskGoalType: string;
  readonly goalAssertions: readonly Assertion[];
  readonly budget: BudgetPolicy;
  readonly config: GuiRuntimeConfig | GuiWorkConfig;
  /** `work` only: built by the service from the chosen folder. */
  readonly workspace?: WorkspaceContext;
  /** `work` only: completed rounds of the same session. */
  readonly history?: HistoryLayer;
  readonly events: LoopEventSink;
  readonly authorization: AuthorizationGate;
  readonly clock: Clock;
  readonly signal: AbortSignal;
  /** 运行控制通道；循环在每个安全点读它，服务层据此实现 pause/resume/correct/cancelStep。 */
  readonly control: LoopControlChannel;
  /** 注册「停止时该做什么」，例如取消设备输入。 */
  readonly onStop: (action: () => void) => void;
  /** 复跑：已发布的 Workflow 与它的精确引用；存在时执行体换成 Workflow replay。 */
  readonly rerun?: {
    readonly workflow: Workflow;
    readonly workflowRef: WorkflowRef;
  };
  /** 从 checkpoint 重建（Issue #40）；组合根据此重新观察并续接预算。 */
  readonly resume?: RunCheckpoint;
};

export type GuiRunExecutorResult = {
  readonly result: LoopResult;
  readonly tracePath: string;
};

export type GuiRunExecutor = (args: GuiRunExecutorArgs) => Promise<GuiRunExecutorResult>;

/** 窗口是否属于当前游戏档案：类名优先，其次进程可执行文件名。 */
function windowMatchesProfile(window: WindowSummary, profile: GameProfile): boolean {
  if (profile.windowClass !== undefined && window.className === profile.windowClass) return true;
  return window.processName.toLowerCase() === profile.exeIdentity.pathStem.toLowerCase();
}

/**
 * 设备调用的兜底观测：停止与决策/守卫的竞态里，循环可能已放弃一个正在进行的
 * 设备调用（`raceAbort` 在信号已中止时直接返回），随后设备取消会让那个 Promise
 * 以 `DEVICE_CANCELLED` 拒绝而无人接收——未处理拒绝会结束主进程。附加空 catch
 * 只是把它标记为「已处理」，调用方仍然收到原拒绝。
 */
function observeDeviceRejections(device: DevicePort): DevicePort {
  return new Proxy(device, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...callArgs: unknown[]) => {
        const result: unknown = value.apply(target, callArgs);
        if (result instanceof Promise) void result.catch(() => undefined);
        return result;
      };
    },
  });
}

/**
 * 识别预检：`maa` 下 OCR 模型缺失时让运行失败，绝不静默降级成 `none`。
 * 错误码与 detail 原样保留（IPC 层据此显示错误卡），message 补上中文目录，
 * 因为界面直接展示 message。
 */
function assertGuiRecognitionReady(summary: RecognitionSummary): void {
  try {
    assertRecognitionReady(summary);
  } catch (error) {
    if (!(error instanceof LingyiError) || error.code !== ERROR.DEVICE_RECOGNITION_MODEL_MISSING) {
      throw error;
    }
    const dir = summary.ocrModelDir ?? '(未知目录)';
    const hint =
      summary.ocrUnavailableMessage === undefined ? '' : `；${summary.ocrUnavailableMessage}`;
    throw new LingyiError(ERROR.DEVICE_RECOGNITION_MODEL_MISSING, `OCR 模型缺失：${dir}${hint}`, {
      cause: error,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    });
  }
}

export type GuiRunExecutorDeps = {
  /** 测试注入端口装配；缺省 `createCliPorts`（真实 Maa 识别、设备与模型）。 */
  readonly createPorts?: typeof createCliPorts;
  /** 测试注入运行循环；缺省 `runComposition`。 */
  readonly run?: typeof runComposition;
  /** 测试注入复跑执行体；缺省 `runWorkflowReplayComposition`。 */
  readonly runRerun?: typeof runWorkflowReplayComposition;
  /** 测试注入 work 端口装配与执行体；缺省真实宿主与模型。 */
  readonly createWorkPorts?: typeof createWorkPorts;
  readonly runWork?: typeof runWorkComposition;
};

/**
 * 真实执行器：与 CLI `run` 共用 `createCliPorts` + `runComposition`（复跑用
 * `runWorkflowReplayComposition`）。识别选择来自 `gui-runtime.json`（缺省 `maa`）；
 * 前台授权按同一份配置注入执行层；端口在 finally 关闭，Tasker/Resource 不会泄漏。
 */
export function createGuiRunExecutor(deps: GuiRunExecutorDeps = {}): GuiRunExecutor {
  const createPorts = deps.createPorts ?? createCliPorts;
  const run = deps.run ?? runComposition;
  const runRerun = deps.runRerun ?? runWorkflowReplayComposition;
  const createWork = deps.createWorkPorts ?? createWorkPorts;
  const runWork = deps.runWork ?? runWorkComposition;
  return async (args) => {
    if (args.mode === 'work') {
      const workspace = args.workspace;
      if (workspace === undefined) {
        throw new LingyiError(ERROR.IPC_INTERNAL_ERROR, 'work 运行缺少工作区上下文');
      }
      // No device, no recognizer, no window: work only wires the host and model.
      const created = await createWork({
        dataRoot: args.config.dataRoot,
        allowRoots: [...workspace.allowedRoots],
        allowedExecutables: [],
        model: {
          ...(args.config.model.baseUrl === undefined
            ? {}
            : { baseUrl: args.config.model.baseUrl }),
          ...(args.config.model.apiKeyFile === undefined
            ? {}
            : { apiKeyFile: args.config.model.apiKeyFile }),
          ...(args.config.model.endpointId === undefined
            ? {}
            : { endpointId: args.config.model.endpointId }),
          modelId: args.config.model.modelId ?? 'auto',
        },
        events: args.events,
        clock: args.clock,
        unattended: false,
        foreground: args.config.foreground,
        authorization: args.authorization,
      });
      const outcome = await runWork({
        config: {
          dataRoot: args.config.dataRoot,
          workspaceRoot: workspace.root,
          allowedRoots: [...workspace.allowedRoots],
          goal: args.goalText,
          sessionId: args.sessionId,
          runId: args.runId,
          budget: args.budget,
          modelProfileId: created.ports.model.profile.id,
          modelTimeoutMs: args.config.modelTimeoutMs,
          ...(args.history === undefined ? {} : { history: args.history }),
        },
        ports: created.ports,
        signal: args.signal,
        ...(args.control === undefined ? {} : { control: args.control }),
      });
      return { result: outcome.result, tracePath: outcome.tracePath };
    }

    const windowConfig = args.config;
    if (!('executable' in windowConfig)) {
      throw new LingyiError(ERROR.IPC_INTERNAL_ERROR, '窗口运行缺少 gui-runtime.json 配置');
    }
    const ports = await createPorts({
      dataRoot: windowConfig.dataRoot,
      allowRoots: windowConfig.allowRoots,
      executable: windowConfig.executable,
      model: {
        ...(windowConfig.model.baseUrl === undefined
          ? {}
          : { baseUrl: windowConfig.model.baseUrl }),
        ...(windowConfig.model.apiKeyFile === undefined
          ? {}
          : { apiKeyFile: windowConfig.model.apiKeyFile }),
        ...(windowConfig.model.endpointId === undefined
          ? {}
          : { endpointId: windowConfig.model.endpointId }),
        modelId: windowConfig.model.modelId ?? 'auto',
      },
      events: args.events,
      clock: args.clock,
      unattended: false,
      hostIntegrity: windowConfig.hostIntegrity,
      probeTargets: windowConfig.probeTargets,
      gameProfileRef: windowConfig.gameProfileRef,
      recognizer: windowConfig.recognizer,
      foreground: windowConfig.foreground,
    });

    try {
      args.onStop(() => ports.ports.device.cancel('user_stop'));
      // 识别不就用运行失败，不存在「跑完但什么都没认出来」的路径。
      assertGuiRecognitionReady(ports.recognition);

      const config: CompositionRunConfig = {
        dataRoot: windowConfig.dataRoot,
        allowRoots: windowConfig.allowRoots,
        gameProfileRef: windowConfig.gameProfileRef,
        goal: { text: args.goalText, taskGoalType: args.taskGoalType },
        goalAssertions: args.goalAssertions,
        budget: args.budget,
        sessionId: args.sessionId,
        runId: args.runId,
        ...(args.resume === undefined ? {} : { resume: true }),
        modelProfileId: ports.ports.model.profile.id,
        modelTimeoutMs: windowConfig.modelTimeoutMs,
        ...(windowConfig.settleMs === undefined ? {} : { settleMs: windowConfig.settleMs }),
        ...(windowConfig.foreground
          ? {
              foregroundConsent: {
                grantedAt: new Date(args.clock.now()).toISOString(),
                scope: 'gui-run',
              },
            }
          : {}),
      };
      const launch = {
        executable: windowConfig.executable,
        ...(windowConfig.executableArgs.length === 0 ? {} : { args: windowConfig.executableArgs }),
      };
      const sharedPorts = {
        ...ports.ports,
        device: observeDeviceRejections(ports.ports.device),
        authorization: args.authorization,
      };

      if (args.rerun !== undefined) {
        const rerun = await runRerun({
          config: { ...config, mode: 'rerun' },
          workflow: args.rerun.workflow,
          workflowRef: args.rerun.workflowRef,
          ports: sharedPorts,
          launch,
          signal: args.signal,
          control: args.control,
        });
        return { result: rerun.result, tracePath: rerun.tracePath };
      }

      const outcome = await run({
        config,
        ports: sharedPorts,
        launch,
        signal: args.signal,
        control: args.control,
      });
      return { result: outcome.result, tracePath: outcome.tracePath };
    } finally {
      await ports.close();
    }
  };
}

/** 生产执行器：真实端口 + 真实运行循环。 */
export const defaultGuiRunExecutor: GuiRunExecutor = createGuiRunExecutor();

/* ------------------------------------------------------------------- service */

type ActiveRun = {
  readonly runId: string;
  readonly sessionId: string;
  readonly startedAt: string;
  readonly mode: RunMode;
  readonly config: GuiRuntimeConfig | GuiWorkConfig;
  /** `work` only: the composition root built it from the chosen folder. */
  readonly workspace?: WorkspaceContext;
  /** `work` only: completed rounds of the same session, for the model port. */
  readonly history?: HistoryLayer;
  readonly goalText: string;
  readonly goalAssertions: readonly Assertion[];
  readonly budget: BudgetPolicy;
  /** 复跑时存在：请求的 goal/断言来自 Workflow，执行体走 replay。 */
  readonly rerun?: { readonly workflow: Workflow; readonly workflowRef: WorkflowRef };
  /** 从 checkpoint 重建时存在；执行器据此续接账本与预算。 */
  readonly resume?: RunCheckpoint;
  readonly gate: GuiAuthorizationGate;
  readonly controller: RunController;
  readonly stopActions: (() => void)[];
  stopReceipt: StopReceipt | undefined;
  tracePath: string | undefined;
};

/**
 * 录制接缝：真实路径用 `WindowsInputRecorder` + PowerShell 低级钩子；测试注入
 * 假 recorder/完整性读取，避免在非 Windows CI 上依赖原生模块与真实输入。
 */
export type GuiRecordingSeams = {
  readonly createRecorder?: (options: RecordingOptions) => { record(): Promise<RecordingResult> };
  readonly hookScript?: string;
  readonly platform?: NodeJS.Platform;
  /** 缺省用 `Win32Query` 读目标进程完整性；null 表示读不到（录制会显式失败）。 */
  readonly gameIntegrity?: (binding: WindowBinding) => Promise<IntegrityLevel | null>;
};

/**
 * GUI 服务级设备的探测装配接缝。真实路径与 CLI `createCliPorts` 相同：
 * 识别运行时 → 断言求值器 → `StateChangeVerifier` → `WindowsDevice`。测试注入
 * 假识别/求值/设备，验证 verifier 真的接到设备上，而不是靠 Mock 的 acceptedModes。
 */
export type GuiDeviceSeams = {
  readonly createRecognizer?: typeof createRecognizer;
  readonly createEvaluator?: (options: {
    readonly recognizer: CreatedRecognizer['recognizer'];
    readonly clock: Clock;
  }) => AssertionEvaluator;
  readonly createDevice?: (options: {
    readonly query: WindowQueryBackend;
    readonly verifier: ProbeVerifier;
  }) => DevicePortLike;
};

export type RealGuiServiceOptions = {
  readonly sink: EventSink;
  readonly dataRoot: string;
  readonly clock?: Clock;
  /** 测试注入设备；缺省时才创建 `WindowsDevice`（真实 Maa 绑定）。 */
  readonly device?: DevicePortLike;
  /** 测试注入只读窗口查询；缺省真实 Win32 查询宿主（非 Windows 返回 null）。 */
  readonly query?: WindowQueryBackend;
  /** 测试注入探测装配；缺省真实识别 + 真实断言求值 + `WindowsDevice`。 */
  readonly deviceSeams?: GuiDeviceSeams;
  readonly executor?: GuiRunExecutor;
  /** 测试注入配置；缺省时从 `<dataRoot>/gui-runtime.json` 读取。 */
  readonly runtimeConfig?: GuiRuntimeConfig;
  /** 原生文件夹选择器由主进程注入；缺省表示没有对话框（返回取消）。 */
  readonly chooseWorkspace?: () => Promise<string | undefined>;
  /** 原生文件/目录选择器；缺省表示没有对话框（返回取消）。 */
  readonly choosePath?: (kind: 'file' | 'directory', title: string) => Promise<string | undefined>;
  /** 在主进程用系统默认程序打开运行配置文件。 */
  readonly openPath?: (file: string) => Promise<void>;
  /** 测试注入 Workflow 解析；缺省从本地资产库读取已发布版本。 */
  readonly resolveWorkflow?: (ref: WorkflowRef) => Promise<Workflow>;
  readonly recording?: GuiRecordingSeams;
};

type DevicePortLike = Pick<
  DevicePort,
  'capabilities' | 'listWindows' | 'bind' | 'probeInput' | 'cancel'
> & {
  dispose(): Promise<void>;
  /** 录制要截初始帧与动作前后帧；真实 `WindowsDevice` 提供，测试替身可以不给。 */
  screenshot?(options?: ScreenshotOptions): Promise<Frame>;
  screenshotStable?(options?: StableScreenshotOptions): Promise<StableFrame>;
};

/**
 * 解析默认钩子脚本：打包后优先 `process.resourcesPath/input-hook/hook.ps1`，
 * 没有（开发树 / 测试）才回退 `<repo>/resources/input-hook/hook.ps1`。
 *
 * `process.resourcesPath` 是 Electron 注入的只读属性，Node 测试里不存在；把它
 * 显式作为参数传入，测试不用改全局对象。开发树按模块 URL 上溯（兼容 tsc 与
 * electron-vite 单文件两种层数），再按 cwd 兜底。
 */
export function resolveDefaultHookScript(
  resourcesPath: string | undefined = (process as NodeJS.Process & { resourcesPath?: string })
    .resourcesPath,
  moduleUrl: string = import.meta.url,
): string {
  if (resourcesPath !== undefined && resourcesPath.length > 0) {
    const packaged = path.join(resourcesPath, 'input-hook', 'hook.ps1');
    if (existsSync(packaged)) return packaged;
  }
  // 两种已知布局：electron-vite 的单文件 `dist/src/main/main.js`（上溯三层）与 tsc 的
  // `dist/src/main/services`（上溯四层）。按由近到远取第一个存在的 `resources`，避免
  // 嵌套检出（worktree 的父仓库也有 resources）时越过本仓库根。都不命中时按 cwd 兜底。
  for (const depth of ['../../../', '../../../../']) {
    const candidate = fileURLToPath(new URL(`${depth}resources/input-hook/hook.ps1`, moduleUrl));
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(process.cwd(), 'resources', 'input-hook', 'hook.ps1');
}

const DEFAULT_HOOK_SCRIPT = resolveDefaultHookScript();

/** 已结束录制的记忆条数：够界面刷新，又不会随会话永久堆积。 */
const RECORD_RESULT_LIMIT = 20;

type RecordOutcome =
  | { readonly ok: true; readonly receipt: InvokeResponseOf<'lingyi:record:stop'> }
  | { readonly ok: false; readonly error: unknown };

type ActiveRecording = {
  readonly recordingId: string;
  readonly tracePath: string;
  /** `record()` 起来后交回的停止入口；钩子没起来时以 `record()` 的失败兑现。 */
  readonly stopControl: Promise<{ stop(): Promise<void> }>;
  readonly done: Promise<RecordingResult>;
  stopping: Promise<InvokeResponseOf<'lingyi:record:stop'>> | undefined;
};

/** 发布阻塞项里由验证执行器负责的 detail；其余阻塞项必须先解决。 */
const VALIDATION_BLOCKER_DETAILS: Readonly<Record<string, true>> = {
  validation_missing: true,
  validation_incomplete: true,
  validation_failed: true,
  validation_cancelled: true,
  validation_timeout: true,
  validation_unverified: true,
};

export class RealGuiService implements GuiService {
  private readonly sink: EventSink;
  private readonly dataRoot: string;
  private readonly clock: Clock;
  private readonly executor: GuiRunExecutor;
  private readonly broker: RunEventBroker;
  private readonly sessionsFile: string;
  private readonly assetStore: AssetStore;
  private readonly checkpointStore: FileCheckpointStore;
  private readonly candidateStore: CandidateStore;
  private readonly settingsStore: SettingsStore;
  private readonly logReader: LocalLogReader;
  private readonly scheduleStore: ScheduleStore;
  private readonly scheduler: Scheduler;
  private readonly schedulerController: RunController;
  private readonly resolveWorkflowOverride: ((ref: WorkflowRef) => Promise<Workflow>) | undefined;
  private sessions: StoredSession[] | undefined;
  private schedules: StoredSchedule[] | undefined;
  private schedulesReady: Promise<void> | undefined;
  private scheduleSequence = 0;
  private scheduleMutation: Promise<void> = Promise.resolve();
  private scheduleTicker: NodeJS.Timeout | undefined;
  private pendingStarts = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, ActiveRun>();
  /** 正在进行的候选发布验证；`candidate:validate:cancel` 按候选标识中止。 */
  private readonly candidateValidations = new Map<string, AbortController>();
  /** 同一候选的并发验证请求汇到同一条 Promise，不重复占用设备。 */
  private readonly candidateValidationRuns = new Map<string, Promise<ValidationSummary>>();
  private readonly finishing = new Set<Promise<void>>();
  private readonly stopReceipts = new Map<string, StopReceipt>();
  private configPromise: Promise<GuiRuntimeConfig> | undefined;
  private injectedConfig: GuiRuntimeConfig | undefined;
  private workConfigPromise: Promise<GuiWorkConfig> | undefined;
  private readonly chooseWorkspaceDialog: (() => Promise<string | undefined>) | undefined;
  private readonly choosePathDialog: RealGuiServiceOptions['choosePath'];
  private readonly openPathFile: RealGuiServiceOptions['openPath'];
  private device: DevicePortLike | undefined;
  private devicePromise: Promise<DevicePortLike> | undefined;
  private recognitionRuntime: CreatedRecognizer | undefined;
  private readonly injectedDevice: DevicePortLike | undefined;
  private readonly injectedQuery: WindowQueryBackend | undefined;
  private readonly deviceSeams: GuiDeviceSeams;
  private query: WindowQueryBackend | undefined;
  private rawBinding: WindowBinding | undefined;
  private binding: InvokeResponseOf<'lingyi:capability:get'>['binding'];
  private lastProbe: InvokeResponseOf<'lingyi:capability:get'>['probe'];
  private lastCapabilityError: InvokeResponseOf<'lingyi:capability:get'>['lastError'];
  /** 最近错误的来源：设备加载错误在设备恢复后清除，探测错误保留到下一次探测成功。 */
  private lastCapabilityErrorSource: 'device' | 'probe' | 'config' | undefined;
  private runSequence = 0;
  private readonly recordingSeams: GuiRecordingSeams;
  private readonly activeRecordings = new Map<string, ActiveRecording>();
  private readonly recordOutcomes = new Map<string, RecordOutcome>();
  private lastRecording: { recordingId: string; tracePath: string } | undefined;
  private recordSequence = 0;

  constructor(options: RealGuiServiceOptions) {
    this.sink = options.sink;
    this.dataRoot = options.dataRoot;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.executor = options.executor ?? defaultGuiRunExecutor;
    this.injectedDevice = options.device;
    this.injectedQuery = options.query;
    this.deviceSeams = options.deviceSeams ?? {};
    this.injectedConfig = options.runtimeConfig;
    this.chooseWorkspaceDialog = options.chooseWorkspace;
    this.choosePathDialog = options.choosePath;
    this.openPathFile = options.openPath;
    this.resolveWorkflowOverride = options.resolveWorkflow;
    this.recordingSeams = options.recording ?? {};
    this.sessionsFile = path.join(this.dataRoot, 'gui', 'sessions.json');
    this.assetStore = new AssetStore(this.dataRoot);
    this.checkpointStore = new FileCheckpointStore(this.dataRoot);
    this.candidateStore = new CandidateStore(this.dataRoot, { clock: this.clock });
    this.settingsStore = new SettingsStore(this.dataRoot, { clock: this.clock, actor: 'gui' });
    this.logReader = new LocalLogReader(this.dataRoot);
    this.broker = new RunEventBroker({
      sink: options.sink,
      now: () => this.clock.now(),
      log: (message) => console.error(message),
    });

    this.scheduleStore = new ScheduleStore(path.join(this.dataRoot, 'schedules.json'));
    this.schedulerController = new RunController({
      clock: this.clock,
      run: (args) =>
        this.startReserved(async () => {
          // 绑定 Workflow 的定时任务按 rerun 触发：goal、断言与预算来自 Workflow，
          // 执行体是确定性回放，不经过模型；绝不能在触发时退回 explore，让模型把
          // 已发布的流程重新探索一遍。危险步骤在加载时已由调度核心拦截；这里在
          // 启动前再解析一次，覆盖「加载时解析失败、触发时又能解析」的空步骤窗口。
          const request = args.request;
          const ref = request.mode === 'rerun' ? request.workflowRef : undefined;
          if (ref !== undefined) {
            const workflow = await this.resolveWorkflow(ref);
            const violation = findUnattendedViolation(workflow.steps);
            if (violation !== undefined) {
              throw new LingyiError(ERROR.AUTHORIZATION_REQUIRED, `定时任务未启动：${violation}`, {
                detail: 'dangerous_step_unconfirmed',
              });
            }
          }
          return this.beginRun({
            text: request.goal.text,
            mode: request.mode === 'rerun' ? 'rerun' : 'explore',
            ...(ref === undefined ? {} : { workflowRef: ref }),
            budget: request.budget,
            ...(args.options.runId === undefined ? {} : { runId: args.options.runId }),
          });
        }).then((started) => started.done),
    });
    this.scheduler = new Scheduler({
      controller: this.schedulerController,
      clock: this.clock,
      history: new ScheduleHistory({
        filePath: path.join(this.dataRoot, 'schedule-history.jsonl'),
      }),
    });
  }

  /* ------------------------------------------------------------------ session */

  async listSessions(): Promise<InvokeResponseOf<'lingyi:session:list'>> {
    const sessions = await this.loadSessions();
    return sessions
      .map((session) => this.summaryOf(session))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async openSession(payload: InvokeRequestOf<'lingyi:session:open'>): Promise<SessionView> {
    const session = await this.mustSession(payload.sessionId);
    // 重开窗口时用真实快照恢复运行卡；探测/绑定阶段还没有进度，就先不开卡，
    // 由事件流建立，避免伪造一份空报告。
    const active = [...this.activeRuns.values()].find(
      (entry) => entry.sessionId === session.sessionId,
    );
    const activeRun = active === undefined ? undefined : this.liveSnapshotOf(active);
    const runs = await Promise.all(
      session.runs.map(async (run) => {
        const extras = session.runExtras[run.runId];
        const terminated = extras?.terminated;
        // 已完成运行：只读重建所需的终止信息与冻结预算随摘要返回（Issue #82）。
        const frozen =
          terminated === undefined
            ? {}
            : {
                budget: terminated.budget,
                ...(terminated.reason === undefined ? {} : { terminalReason: terminated.reason }),
                ...(terminated.errorCode === undefined ? {} : { errorCode: terminated.errorCode }),
              };
        if (run.terminal !== undefined || terminated !== undefined || run.runId === active?.runId) {
          return { ...run, ...frozen };
        }
        return { ...run, recovery: await this.recoveryOf(run.runId, run.mode) };
      }),
    );
    return {
      session: this.summaryOf(session),
      items: [...session.items],
      runs,
      candidates: await this.candidateViews(),
      ...(activeRun === undefined ? {} : { activeRun }),
    };
  }

  /** 只读 checkpoint，为重启后的运行卡给出可重建状态；损坏不影响会话打开。 */
  private async recoveryOf(runId: string, mode: SessionRecordRun['mode']): Promise<RunRecovery> {
    let checkpoint: RunCheckpoint | null;
    try {
      checkpoint = await this.checkpointStore.read(runId);
    } catch {
      return { available: false, pendingSideEffects: [], blockedReason: 'checkpoint_invalid' };
    }
    if (checkpoint === null) {
      return { available: false, pendingSideEffects: [], blockedReason: 'checkpoint_missing' };
    }
    if (
      checkpoint.schemaVersion !== 1 ||
      checkpoint.mode !== mode ||
      ledgerDigest(checkpoint.ledger) !== checkpoint.ledgerHash
    ) {
      return {
        available: false,
        resumedFrom: checkpoint.traceSeq,
        pendingSideEffects: [],
        blockedReason: 'checkpoint_invalid',
      };
    }
    const seen = new Set<string>();
    const pendingSideEffects = [
      ...checkpoint.pendingSideEffects,
      ...checkpoint.ledger.pendingSideEffects,
    ].filter((effect) => {
      if (effect.confirmation !== 'pending') return false;
      const key = `${effect.stepId}\u0000${effect.actionDigest}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const base = {
      resumedFrom: checkpoint.traceSeq,
      ...(checkpoint.workflowRef === undefined ? {} : { workflowRef: checkpoint.workflowRef }),
      pendingSideEffects,
    };
    if (pendingSideEffects.length > 0) {
      return { ...base, available: false, blockedReason: 'pending_side_effect' };
    }
    if (checkpoint.mode !== 'explore' && checkpoint.mode !== 'rerun') {
      return { ...base, available: false, blockedReason: 'mode_unwired' };
    }
    return { ...base, available: true };
  }

  async submitGoal(payload: GoalSubmitRequest): Promise<GoalAcceptance> {
    // 录制不是运行：走录制控制通道，不占运行锁、不产生 runId。
    if (payload.mode === 'record') return this.submitRecordGoal(payload);
    const started = await this.startReserved(() =>
      this.beginRun({
        text: payload.text,
        mode: payload.mode,
        ...(payload.workflowRef === undefined ? {} : { workflowRef: payload.workflowRef }),
        ...(payload.sessionId === undefined ? {} : { sessionId: payload.sessionId }),
        ...(payload.budget === undefined ? {} : { budget: payload.budget }),
        ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
      }),
    );
    return started.acceptance;
  }

  checkWorkspace(
    payload: InvokeRequestOf<'lingyi:workspace:check'>,
  ): Promise<WorkspaceCheckResponse> {
    return checkWorkspacePath(payload.path);
  }

  async chooseWorkspace(
    _payload: InvokeRequestOf<'lingyi:workspace:choose'>,
  ): Promise<InvokeResponseOf<'lingyi:workspace:choose'>> {
    const choose = this.chooseWorkspaceDialog;
    if (choose === undefined) return {};
    const chosen = await choose();
    return chosen === undefined ? {} : { path: chosen };
  }

  async choosePath(
    payload: InvokeRequestOf<'lingyi:path:choose'>,
  ): Promise<InvokeResponseOf<'lingyi:path:choose'>> {
    const choose = this.choosePathDialog;
    if (choose === undefined) return {};
    const chosen = await choose(payload.kind, payload.title);
    return chosen === undefined ? {} : { path: chosen };
  }

  /* -------------------------------------------------------------------- record */

  async startRecording(
    payload: InvokeRequestOf<'lingyi:record:start'>,
  ): Promise<InvokeResponseOf<'lingyi:record:start'>> {
    const entry = await this.beginRecording({
      goalText: payload.goalText ?? 'manual recording',
      ...(payload.taskGoalType === undefined ? {} : { taskGoalType: payload.taskGoalType }),
    });
    return { recordingId: entry.recordingId, tracePath: entry.tracePath };
  }

  /**
   * 停止并等 Trace 落盘。同一个 recordingId 重复 stop 返回同一份回执（包括失败时
   * 同一个错误），界面重试不会产生第二份 trace 或“录制不存在”的假失败。
   */
  async stopRecording(
    payload: InvokeRequestOf<'lingyi:record:stop'>,
  ): Promise<InvokeResponseOf<'lingyi:record:stop'>> {
    const entry = this.activeRecordings.get(payload.recordingId);
    if (entry !== undefined) {
      entry.stopping ??= this.finishRecording(entry);
      return entry.stopping;
    }
    const outcome = this.recordOutcomes.get(payload.recordingId);
    if (outcome === undefined) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `录制不存在或已结束：${payload.recordingId}`,
      );
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.receipt;
  }

  /** 真实状态：只报主进程记得的录制，不推断磁盘上可能存在的文件。 */
  async recordingStatus(
    payload: InvokeRequestOf<'lingyi:record:status'>,
  ): Promise<InvokeResponseOf<'lingyi:record:status'>> {
    if (payload.recordingId !== undefined) {
      const active = this.activeRecordings.get(payload.recordingId);
      if (active !== undefined) {
        return {
          active: true,
          recordingId: active.recordingId,
          tracePath: active.tracePath,
        };
      }
      const outcome = this.recordOutcomes.get(payload.recordingId);
      if (outcome === undefined) return { active: false };
      return outcome.ok
        ? {
            active: false,
            recordingId: payload.recordingId,
            tracePath: outcome.receipt.tracePath,
          }
        : { active: false, recordingId: payload.recordingId };
    }
    const latest = [...this.activeRecordings.values()].at(-1);
    if (latest !== undefined) {
      return { active: true, recordingId: latest.recordingId, tracePath: latest.tracePath };
    }
    if (this.lastRecording !== undefined) return { active: false, ...this.lastRecording };
    return { active: false };
  }

  /**
   * `mode=record` 的提交：先起录制，再记会话项。录制起不来就不写会话，界面不会出现
   * 一条“看似开始过”的录制记录。
   */
  private async submitRecordGoal(payload: GoalSubmitRequest): Promise<GoalAcceptance> {
    const config = await this.configOrThrow();
    const sessions = await this.loadSessions();
    const sequence = ++this.runSequence;
    const session =
      payload.sessionId === undefined
        ? this.newSession(payload.text, 'record', sequence)
        : this.mustSessionIn(sessions, payload.sessionId);
    const messageId = `msg-${this.clock.now().toString(36)}-${sequence}`;
    const startedAt = this.nowIso();

    const recording = await this.beginRecording({
      goalText: payload.text,
      taskGoalType: config.taskGoalType,
    });

    const item: ConversationItem = {
      kind: 'user_goal',
      itemId: messageId,
      text: payload.text,
      mode: 'record',
      at: startedAt,
    };
    try {
      await this.commitSession({
        ...session,
        items: [...session.items, item],
        updatedAt: startedAt,
      });
    } catch (error) {
      // 会话没落盘就别把录制悬在半空：停掉并等它收尾，再原样报错。
      await this.stopRecording({ recordingId: recording.recordingId }).catch(() => undefined);
      throw error;
    }

    return {
      sessionId: session.sessionId,
      messageId,
      accepted: true,
      warnings: [
        {
          severity: 'info',
          text: '录制已开始：请操作目标窗口，完成后点击停止；Trace 停止后写盘。',
        },
      ],
    };
  }

  /** 装配一次被动捕获；`onStarted` 之前失败会原样抛出，不留“活跃”条目。 */
  private async beginRecording(input: {
    readonly goalText: string;
    readonly taskGoalType?: string;
  }): Promise<ActiveRecording> {
    const config = await this.configOrThrow();
    const running = [...this.activeRecordings.values()][0];
    if (running !== undefined) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `已有录制进行中：${running.recordingId}，请先停止再开始新的录制`,
      );
    }
    const binding = this.rawBinding;
    if (binding === undefined) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        '尚未绑定窗口：请先选择目标窗口并绑定，再开始录制',
      );
    }
    const platform = this.recordingSeams.platform ?? process.platform;
    if (platform !== 'win32') {
      throw new LingyiError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `被动录制需要 Windows 低级钩子；当前平台是 ${platform}`,
        { detail: 'input_hook_unavailable' },
      );
    }

    const device = await this.deviceOrCreate();
    const capture = device.screenshot?.bind(device);
    if (capture === undefined) {
      throw new LingyiError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        '未接线：当前设备端口不提供截图，无法录制',
        { detail: 'unwired' },
      );
    }
    const captureStable = device.screenshotStable?.bind(device);
    const capabilities = device.capabilities();
    const readIntegrity =
      this.recordingSeams.gameIntegrity ??
      ((target: WindowBinding) => this.readGameIntegrity(target));
    const gameIntegrity = await readIntegrity(binding);
    if (gameIntegrity === null) {
      throw new LingyiError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        '读不到目标进程的完整性级别；录制环境指纹会不完整',
        { detail: 'integrity_unreadable' },
      );
    }

    const recordingId = `rec-${this.clock.now().toString(36)}-${++this.recordSequence}`;
    const outDir = path.join(this.dataRoot, 'recordings', recordingId);
    const tracePath = path.join(outDir, 'trace.json');
    const startedControl = Promise.withResolvers<{ stop(): Promise<void> }>();

    const options: RecordingOptions = {
      dataRoot: this.dataRoot,
      outDir,
      traceId: recordingId,
      binding,
      gameProfileRef: config.gameProfileRef,
      goal: {
        text: input.goalText,
        taskGoalType: input.taskGoalType ?? config.taskGoalType,
      },
      envFor: ({ screenshotSpace, captureMode }) =>
        buildEnvFingerprint({
          binding,
          gameProfileRef: config.gameProfileRef,
          capabilities,
          environment: {
            hostIntegrity: config.hostIntegrity,
            gameIntegrity,
            displayHandleResolution: 'matched',
            contentProtected: false,
          },
          screenshotSpace,
          captureMode,
          // 录制不发送输入，因此不声明输入方式已被接受。
          inputMode: 'unverified',
          recordedAt: new Date(this.clock.now()).toISOString(),
        }),
      device: {
        screenshot: (options) => capture(options),
        ...(captureStable === undefined
          ? {}
          : { screenshotStable: (options) => captureStable(options) }),
      },
      openFrames: (dir) => new FileFrameStore(dir),
      openStepSink: (filePath) => FileTraceSink.open(filePath),
      launcher: createPowerShellHookLauncher({
        scriptPath: this.recordingSeams.hookScript ?? DEFAULT_HOOK_SCRIPT,
      }),
      onStarted: (control) => startedControl.resolve(control),
    };

    const recorder =
      this.recordingSeams.createRecorder?.(options) ?? new WindowsInputRecorder(options);
    const done = recorder.record();
    // 钩子起不来时 `record()` 先失败：让 start 也以同一个错误结束，而不是挂住。
    done.catch((error: unknown) => startedControl.reject(error));

    const entry: ActiveRecording = {
      recordingId,
      tracePath,
      stopControl: startedControl.promise,
      done,
      stopping: undefined,
    };
    this.activeRecordings.set(recordingId, entry);
    try {
      await entry.stopControl;
    } catch (error) {
      this.activeRecordings.delete(recordingId);
      throw error;
    }
    return entry;
  }

  private finishRecording(entry: ActiveRecording): Promise<InvokeResponseOf<'lingyi:record:stop'>> {
    const finish = async (): Promise<InvokeResponseOf<'lingyi:record:stop'>> => {
      try {
        const control = await entry.stopControl;
        await control.stop();
        const result = await entry.done;
        const receipt = {
          tracePath: result.tracePath,
          steps: result.steps,
          actions: result.stats.taps + result.stats.keys + result.stats.waits,
        };
        this.rememberOutcome(entry.recordingId, { ok: true, receipt });
        this.lastRecording = { recordingId: entry.recordingId, tracePath: result.tracePath };
        return receipt;
      } catch (error) {
        this.rememberOutcome(entry.recordingId, { ok: false, error });
        throw error;
      } finally {
        this.activeRecordings.delete(entry.recordingId);
      }
    };
    return finish();
  }

  private rememberOutcome(recordingId: string, outcome: RecordOutcome): void {
    this.recordOutcomes.set(recordingId, outcome);
    while (this.recordOutcomes.size > RECORD_RESULT_LIMIT) {
      const oldest = this.recordOutcomes.keys().next();
      if (oldest.done === true) break;
      this.recordOutcomes.delete(oldest.value);
    }
  }

  private async readGameIntegrity(binding: WindowBinding): Promise<IntegrityLevel | null> {
    const facts = await this.queryOrCreate().query(binding.hwndHex);
    return facts?.integrity ?? null;
  }

  /**
   * 已发布 Workflow 的解析入口：缺失、非当前版本、哈希不符都在受理前显式失败。
   * 复跑的 goal、断言与默认预算全部来自这一份 Workflow。
   */
  private async requireRerunWorkflow(
    ref: WorkflowRef | undefined,
  ): Promise<{ workflow: Workflow; workflowRef: WorkflowRef }> {
    if (ref === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '复跑缺少 workflowRef');
    }
    return { workflow: await this.resolveWorkflow(ref), workflowRef: ref };
  }

  /**
   * 目标运行与定时触发的共同入口：会话、运行卡、事件代理、授权门、运行锁与
   * `finishRun` 都在这里装配。调用方必须先通过 `startReserved` 取得启动名额。
   *
   * `mode='rerun'` 只换执行体（Workflow replay）与请求来源（Workflow 自身的
   * goal/断言/预算），运行装配与 explore 完全共用。
   */
  private async beginRun(input: {
    readonly text: string;
    readonly mode: GoalSubmitRequest['mode'];
    readonly workflowRef?: WorkflowRef;
    readonly sessionId?: string;
    readonly budget?: BudgetPolicy;
    /** `work` only: the folder the user chose in the composer. */
    readonly workspaceRoot?: string;
    readonly runId?: string;
    /** 从该 checkpoint 重建；会话与运行记录必须已经存在（Issue #40）。 */
    readonly resume?: RunCheckpoint;
  }): Promise<{ acceptance: GoalAcceptance; done: Promise<LoopResult> }> {
    if (input.mode !== 'explore' && input.mode !== 'rerun' && input.mode !== 'work') {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        '未接线：仅 explore/rerun/work 进入运行循环；录制请用 record:start',
        { detail: 'unwired' },
      );
    }
    if (
      input.resume !== undefined &&
      (input.runId === undefined || input.sessionId === undefined)
    ) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        '从 checkpoint 重建需要原 runId 与 sessionId',
      );
    }

    // The folder is checked before any session/run record exists: a rejected
    // workspace must not leave a phantom round in the conversation.
    let workspace: WorkspaceContext | undefined;
    if (input.mode === 'work') {
      if (input.workspaceRoot === undefined) {
        throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, 'work 需要选择工作区', {
          detail: 'workspaceRoot',
        });
      }
      const checked = await checkWorkspacePath(input.workspaceRoot);
      if (!checked.ok || checked.path === undefined) {
        throw new LingyiError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `工作区不可用：${checked.reason ?? 'unknown'}`,
          { detail: 'workspace_unavailable' },
        );
      }
      workspace = workspaceContextSchema.parse({
        root: checked.path,
        cwd: checked.path,
        allowedRoots: [checked.path],
      });
    }

    const rerun =
      input.mode === 'rerun'
        ? await this.requireRerunWorkflow(input.resume?.workflowRef ?? input.workflowRef)
        : undefined;

    const sessions = await this.loadSessions();
    let config: GuiRuntimeConfig | GuiWorkConfig;
    let windowConfig: GuiRuntimeConfig | undefined;
    if (input.mode === 'work') {
      config = await this.workConfigOrLoad();
    } else {
      windowConfig = await this.configOrThrow();
      config = windowConfig;
    }
    const sequence = ++this.runSequence;
    const session: StoredSession =
      input.sessionId === undefined
        ? this.newSession(input.text, input.mode, sequence)
        : this.mustSessionIn(sessions, input.sessionId);

    const history =
      input.mode === 'work' && input.resume === undefined
        ? await deriveHistoryLayer({ session })
        : undefined;

    const runId = input.runId ?? `run-${this.clock.now().toString(36)}-${sequence}`;
    const messageId = `msg-${this.clock.now().toString(36)}-${sequence}`;
    const startedAt =
      input.resume === undefined
        ? this.nowIso()
        : (session.runExtras[runId]?.startedAt ?? this.nowIso());
    // 复跑花的是步数而不是 token：没有请求预算时用 rerun 默认，不套 explore 的模型预算。
    const budget = input.budget ?? (rerun === undefined ? config.budget : DEFAULT_RERUN_BUDGET);
    const goalText = rerun === undefined ? input.text : rerun.workflow.name;
    const goalAssertions =
      input.mode === 'work'
        ? []
        : rerun === undefined
          ? (windowConfig as GuiRuntimeConfig).goalAssertions
          : rerun.workflow.goalAssertions;
    const item: ConversationItem = {
      kind: 'user_goal',
      itemId: messageId,
      text: input.text,
      mode: input.mode,
      at: startedAt,
    };
    const card: ConversationItem = {
      kind: 'card',
      itemId: `card-${runId}`,
      cardRef: { cardType: 'run', id: runId },
    };

    this.broker.createRun(runId);
    let gate: GuiAuthorizationGate;
    gate = new GuiAuthorizationGate({
      runId,
      workflowVersion: rerun?.workflowRef.version,
      emit: (event) => this.emitRunEvent(gate, event),
      state: () => this.broker.lastState(runId),
      now: () => this.nowIso(),
    });
    const controller = new RunController({
      clock: this.clock,
      run: (args) => this.executeActiveRun(args),
    });

    // 控制器只拿这份请求做类型与范围检查；真正的请求由组合根在绑定完成后重建，
    // 并带上真实 windowBindingId（TRD §7.1：绑定只来自组合根）。复跑的请求由
    // Workflow 自己构建，goal 断言不取自 explore 的运行配置。work 请求没有窗口、
    // 档案与断言，工作区由执行器在组合根里装配（TRD §3.9A）。
    let request: RunRequest;
    if (input.mode === 'work') {
      request = runRequestSchema.parse({
        schemaVersion: 1,
        sessionId: session.sessionId,
        mode: 'work',
        goal: { text: input.text, taskGoalType: 'work' },
        params: {},
        authorizationRefs: [],
        budget,
        modelProfileId: 'gui-runtime',
      });
    } else {
      const window = windowConfig;
      if (window === undefined) {
        throw new LingyiError(ERROR.IPC_INTERNAL_ERROR, '窗口运行缺少 gui-runtime.json');
      }
      request =
        rerun === undefined
          ? runRequestSchema.parse({
              schemaVersion: 1,
              sessionId: session.sessionId,
              mode: input.mode,
              goal: { text: input.text, taskGoalType: window.taskGoalType },
              gameProfileRef: window.gameProfileRef,
              windowBindingId: 'gui-pending-binding',
              params: {},
              goalAssertions: [...window.goalAssertions],
              authorizationRefs: [],
              budget,
              modelProfileId: 'gui-runtime',
            })
          : buildRerunRequest({
              workflow: rerun.workflow,
              workflowRef: rerun.workflowRef,
              sessionId: session.sessionId,
              windowBindingId: 'gui-pending-binding',
              gameProfileRef: window.gameProfileRef,
              budget,
            });
    }

    const active: ActiveRun = {
      runId,
      sessionId: session.sessionId,
      startedAt,
      mode: input.mode,
      config,
      ...(workspace === undefined ? {} : { workspace }),
      ...(history === undefined ? {} : { history }),
      goalText,
      goalAssertions,
      budget,
      ...(rerun === undefined ? {} : { rerun }),
      ...(input.resume === undefined ? {} : { resume: input.resume }),
      gate,
      controller,
      stopActions: [],
      stopReceipt: undefined,
      tracePath: undefined,
    };

    const priorExtras = session.runExtras[runId];
    const updated: StoredSession =
      input.resume === undefined
        ? {
            ...session,
            items: [...session.items, item, card],
            runs: [...session.runs, { runId, mode: input.mode, startedAt }],
            runExtras: {
              ...session.runExtras,
              [runId]: {
                sessionId: session.sessionId,
                mode: input.mode,
                startedAt,
                ...(windowConfig === undefined
                  ? {}
                  : { gameProfileRef: windowConfig.gameProfileRef }),
                goalText,
              },
            },
            lastRun: { runId, at: startedAt },
            updatedAt: startedAt,
          }
        : {
            ...session,
            runExtras: {
              ...session.runExtras,
              [runId]: {
                ...(priorExtras ?? {
                  sessionId: session.sessionId,
                  mode: input.mode,
                  startedAt,
                  ...(windowConfig === undefined
                    ? {}
                    : { gameProfileRef: windowConfig.gameProfileRef }),
                }),
                resumedFrom: input.resume.traceSeq,
              },
            },
            lastRun: { runId, at: this.nowIso() },
            updatedAt: this.nowIso(),
          };
    await this.commitSession(updated);

    this.activeRuns.set(runId, active);
    let handle: RunHandle;
    try {
      handle = controller.start({
        request,
        options: { runId, signal: new AbortController().signal },
        state: {
          inputSent: () => this.inputSent(runId),
          waiting: () => this.broker.lastState(runId) === 'Guarding',
          sideEffect: () => this.currentSideEffect(runId),
        },
      });
    } catch (error) {
      this.activeRuns.delete(runId);
      throw error;
    }

    const done = handle.done.then(
      async (result) => {
        await this.finishRun(active, result, undefined);
        return result;
      },
      async (error: unknown) => {
        await this.finishRun(active, undefined, error);
        throw error;
      },
    );
    // 手动入口不等待 done；预先挂一个空处理器，避免失败运行变成未处理拒绝。
    void done.catch(() => undefined);
    const tracked = done.then(
      () => undefined,
      () => undefined,
    );
    this.finishing.add(tracked);
    void tracked.finally(() => {
      this.finishing.delete(tracked);
    });

    return {
      acceptance: {
        sessionId: session.sessionId,
        messageId,
        runId,
        accepted: true,
      },
      done,
    };
  }

  private async executeActiveRun(args: {
    readonly runId: string;
    readonly options: { readonly signal: AbortSignal };
    readonly control: LoopControlChannel;
  }): Promise<LoopResult> {
    const active = this.activeRuns.get(args.runId);
    if (active === undefined) {
      throw new LingyiError(ERROR.IPC_INTERNAL_ERROR, '运行上下文丢失');
    }
    const outcome = await this.executor({
      runId: args.runId,
      sessionId: active.sessionId,
      mode: active.mode,
      goalText: active.goalText,
      taskGoalType:
        active.mode === 'work'
          ? 'work'
          : active.rerun === undefined
            ? (active.config as GuiRuntimeConfig).taskGoalType
            : 'workflow_rerun',
      goalAssertions: active.goalAssertions,
      budget: active.budget,
      config: active.config,
      ...(active.workspace === undefined ? {} : { workspace: active.workspace }),
      ...(active.history === undefined ? {} : { history: active.history }),
      ...(active.rerun === undefined ? {} : { rerun: active.rerun }),
      ...(active.resume === undefined ? {} : { resume: active.resume }),
      events: {
        emit: (event: RunEvent) => {
          this.emitRunEvent(active.gate, event);
        },
      },
      authorization: active.gate,
      clock: this.clock,
      signal: args.options.signal,
      control: args.control,
      onStop: (action) => {
        this.activeRuns.get(args.runId)?.stopActions.push(action);
      },
    });
    active.tracePath = outcome.tracePath;
    return outcome.result;
  }

  /** 同步占用启动名额：定时与手动同时到达时后到者立刻得到 RUN_ALREADY_ACTIVE。 */
  private startReserved<T>(work: () => Promise<T>): Promise<T> {
    if (this.pendingStarts > 0 || this.activeRuns.size > 0) {
      throw new LingyiError(ERROR.RUN_ALREADY_ACTIVE, '已有运行在进行，停止后才能启动新目标');
    }
    this.pendingStarts += 1;
    return work().finally(() => {
      this.pendingStarts = Math.max(0, this.pendingStarts - 1);
    });
  }

  async subscribeRun(
    payload: InvokeRequestOf<'lingyi:run:subscribe'>,
  ): Promise<InvokeResponseOf<'lingyi:run:subscribe'>> {
    if (!this.broker.hasRun(payload.runId)) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已被清理');
    }
    return this.broker.subscribe(payload.runId, payload.fromSeq);
  }

  async runSnapshot(
    payload: InvokeRequestOf<'lingyi:run:snapshot'>,
  ): Promise<InvokeResponseOf<'lingyi:run:snapshot'>> {
    // 运行中：报告取循环最近一次发布的进度，事件水位/近期事件取代理，
    // 状态取事件流的最新值（进度只在安全点发布，事件更及时）。
    const active = this.activeRuns.get(payload.runId);
    if (active !== undefined) {
      const live = this.liveSnapshotOf(active);
      if (live === undefined) {
        throw new LingyiError(
          ERROR.CONTRACT_PARAM_INVALID,
          '运行尚未产生快照（绑定/探测阶段），请稍后再取',
        );
      }
      return live;
    }

    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在');
    }
    const extras = session.runExtras[payload.runId];
    if (extras === undefined || extras.terminated === undefined) {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        '运行尚未结束，报告未生成（运行中请按事件流重建卡片）',
      );
    }
    if (!this.broker.hasRun(payload.runId)) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行事件已超出内存窗口，无法重建快照');
    }

    if (extras.terminated.tracePath === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行没有生成 Trace，无法生成报告');
    }

    const recent = this.broker.recent(payload.runId);
    const started = recent.find((entry) => entry.event.type === 'run.started');
    if (started === undefined || started.event.type !== 'run.started') {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '缺少 run.started，无法生成报告');
    }

    const steps = this.stepCounts(payload.runId, extras.terminated.steps);
    const runRecord = session.runs.find((entry) => entry.runId === payload.runId);
    const report = {
      schemaVersion: 2 as const,
      runId: payload.runId,
      sessionId: session.sessionId,
      // A session can hold rounds of several modes; the report describes the run.
      mode: runRecord?.mode ?? session.mode,
      ...(started.event.workspace === undefined
        ? extras.gameProfileRef === undefined
          ? {}
          : { gameProfileRef: extras.gameProfileRef }
        : { workspace: started.event.workspace }),
      startedAt: extras.startedAt,
      endedAt: extras.terminated.endedAt,
      terminal: extras.terminated.terminal,
      ...(extras.terminated.reason === undefined
        ? {}
        : { terminalReason: extras.terminated.reason }),
      modelCalls: extras.terminated.modelCalls,
      steps,
      budget: extras.terminated.budget,
      ...(started.event.envFingerprint === undefined
        ? {}
        : { envFingerprint: started.event.envFingerprint }),
      traceRef: { traceId: payload.runId, path: extras.terminated.tracePath },
      pendingSideEffects: [...extras.terminated.pendingSideEffects],
      ...(extras.terminated.errorCode === undefined
        ? {}
        : { errorCode: extras.terminated.errorCode }),
    };

    const snapshot: RunSnapshot = {
      report,
      lastSeq: this.broker.lastSeq(payload.runId),
      recent,
      pendingSideEffects: [...extras.terminated.pendingSideEffects],
    };
    return snapshot;
  }

  /**
   * 运行卡「展开证据」（Issue #82）：只读 Trace，返回最近步骤的工具结果摘要。
   *
   * 完整输出仍在 artifact；这里最多 20 步、只带 `ToolResult.summary` 与审计字段。
   * 活跃运行的 Trace 边写边读，读取器会忽略未提交的尾行。
   */
  async runEvidence(
    payload: InvokeRequestOf<'lingyi:run:evidence'>,
  ): Promise<InvokeResponseOf<'lingyi:run:evidence'>> {
    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在');
    }
    const tracePath =
      session.runExtras[payload.runId]?.terminated?.tracePath ??
      this.activeRuns.get(payload.runId)?.tracePath ??
      path.join(this.dataRoot, 'traces', payload.runId, 'trace.jsonl');
    const steps = (await readTrace(tracePath)).slice(-MAX_EVIDENCE_STEPS);
    return {
      runId: payload.runId,
      steps: steps.map((step) => {
        const result = step.toolResult;
        return {
          seq: step.seq,
          ...(result === undefined ? {} : { stepId: result.stepId }),
          actionKind: result?.actionKind ?? step.action.kind,
          status: step.status,
          sideEffect: step.action.sideEffect,
          durationMs: step.durationMs,
          startedAt: step.startedAt,
          ...(result === undefined || result.summary.length === 0
            ? {}
            : { summary: result.summary, truncated: result.truncated }),
        };
      }),
    };
  }

  async stopRun(payload: InvokeRequestOf<'lingyi:run:stop'>): Promise<StopReceipt> {
    // 幂等先于回执生成：第二次 stop 必须返回第一次的时间戳与边界，不能换新值。
    const recorded = this.stopReceipts.get(payload.runId);
    if (recorded !== undefined) return recorded;

    const active = this.activeRuns.get(payload.runId);
    if (active === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已经停止');
    }
    if (active.stopReceipt !== undefined) {
      this.stopReceipts.set(payload.runId, active.stopReceipt);
      return active.stopReceipt;
    }

    const receipt: StopReceipt = {
      stopRequestedAt: this.nowIso(),
      boundary: this.stopBoundary(payload.runId),
    };
    active.stopReceipt = receipt;
    this.stopReceipts.set(payload.runId, receipt);

    active.gate.denyAll();
    for (const action of active.stopActions) {
      try {
        action();
      } catch {
        // 设备可能已随窗口退出；停止本身不因清理失败而回滚。
      }
    }
    active.controller.cancel();
    return receipt;
  }

  /**
   * 运行中纠正：只入队到循环的下一次决策（`applyAt: nextDecision`），不撤回已发输入。
   * 回执的 `boundary` 描述注入时运行处在哪个边界，供界面说明「何时生效」。
   */
  async correctRun(
    payload: InvokeRequestOf<'lingyi:run:correct'>,
  ): Promise<InvokeResponseOf<'lingyi:run:correct'>> {
    const active = await this.activeRunOrThrow(payload.runId);
    const boundary = this.correctionBoundary(payload.runId);
    const accepted = active.controller.correct({
      text: payload.text,
      applyAt: 'nextDecision',
      ...(payload.refs === undefined ? {} : { refs: [...payload.refs] }),
    });
    if (!accepted) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，纠正未被接受');
    }
    return { accepted, boundary, effectAt: 'next_decision' };
  }

  /** 立即中断当前步骤；四种结果由循环回填的运行内状态判定（TRD §4.3）。 */
  async interruptStep(
    payload: InvokeRequestOf<'lingyi:run:interruptStep'>,
  ): Promise<InvokeResponseOf<'lingyi:run:interruptStep'>> {
    const active = await this.activeRunOrThrow(payload.runId);
    return active.controller.cancelStep({ immediate: true });
  }

  /** 暂停在下一个安全点生效并写 checkpoint；重复调用幂等。 */
  async pauseRun(payload: InvokeRequestOf<'lingyi:run:pause'>): Promise<null> {
    const active = await this.activeRunOrThrow(payload.runId);
    if (!active.controller.pause()) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法暂停');
    }
    return null;
  }

  /**
   * 恢复有两种：活跃运行解除暂停锁（`continued`），或进程重启后从磁盘
   * checkpoint 重建（`rebuilt`）。两者都不在待确认副作用未清除时放行。
   */
  async resumeRun(
    payload: InvokeRequestOf<'lingyi:run:resume'>,
  ): Promise<InvokeResponseOf<'lingyi:run:resume'>> {
    const active = this.activeRuns.get(payload.runId);
    if (active !== undefined) {
      if (payload.fromCheckpoint === true) {
        throw new LingyiError(
          ERROR.CONTRACT_PARAM_INVALID,
          '运行仍在进行；从 checkpoint 重建前请先停止当前运行',
        );
      }
      const pending = active.controller.snapshot()?.pendingSideEffects ?? [];
      if (pending.length > 0) {
        throw new LingyiError(ERROR.RUN_RESUME_BLOCKED, '存在待确认副作用，恢复被阻断', {
          detail: pending.map((effect) => effect.stepId).join(','),
        });
      }
      const resumed = active.controller.resume();
      if (!resumed) {
        throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法恢复');
      }
      return { resumed, pendingSideEffects: [...pending], kind: 'continued' };
    }

    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已被清理');
    }
    const extras = session.runExtras[payload.runId];
    if (extras === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '运行缺少会话记录，无法重建');
    }
    if (extras.terminated !== undefined) {
      throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法恢复');
    }
    const checkpoint = await this.checkpointStore.read(payload.runId);
    if (checkpoint === null) {
      throw new LingyiError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `运行 ${payload.runId} 没有可恢复的 checkpoint`,
      );
    }
    if (checkpoint.mode !== 'explore' && checkpoint.mode !== 'rerun') {
      throw new LingyiError(
        ERROR.CONTRACT_PARAM_INVALID,
        `未接线：${checkpoint.mode} 运行不能从 checkpoint 重建`,
        { detail: 'unwired' },
      );
    }
    assertCheckpointResumable(checkpoint, {
      mode: checkpoint.mode,
      ...(checkpoint.mode === 'rerun' && checkpoint.workflowRef !== undefined
        ? { workflowRef: checkpoint.workflowRef }
        : {}),
    });

    const rerun =
      checkpoint.mode === 'rerun'
        ? await this.requireRerunWorkflow(checkpoint.workflowRef)
        : undefined;
    const config = await this.configOrThrow();
    const goal = [...session.items]
      .reverse()
      .find(
        (item): item is Extract<ConversationItem, { kind: 'user_goal' }> =>
          item.kind === 'user_goal' && item.mode === checkpoint.mode,
      );
    const text = extras.goalText ?? goal?.text ?? session.title;
    const budget = rerun === undefined ? config.budget : DEFAULT_RERUN_BUDGET;

    const started = await this.startReserved(() =>
      this.beginRun({
        text,
        mode: checkpoint.mode,
        sessionId: session.sessionId,
        budget,
        runId: payload.runId,
        resume: checkpoint,
        ...(rerun === undefined ? {} : { workflowRef: rerun.workflowRef }),
      }),
    );
    void started.done.catch(() => undefined);
    return {
      resumed: true,
      pendingSideEffects: [],
      kind: 'rebuilt',
      resumedFrom: checkpoint.traceSeq,
    };
  }

  /* ------------------------------------------------------------------ candidate */

  async getCandidate(payload: InvokeRequestOf<'lingyi:candidate:get'>): Promise<CandidateView> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record !== null) return this.viewOfCandidate(record);

    // 兼容只有资产库版本的候选（编译/修复产物先落资产库的做法）；审查库优先。
    const found = await this.findCandidateRecord(payload.candidateId);
    if (found === null) {
      throw new LingyiError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `候选记录不存在：${payload.candidateId}`,
      );
    }
    const evidence = await Promise.all(
      found.candidate.evidence.map(async (ref) => ({
        ...ref,
        available: ref.frameSha256 === undefined ? false : await this.frameExists(ref.frameSha256),
        ...(ref.frameSha256 === undefined ? {} : { frameSha256: ref.frameSha256 }),
      })),
    );
    return {
      candidate: found.candidate,
      evidence,
      publishBlockers: [...found.publishBlockers],
    };
  }

  async publishCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:publish'>,
  ): Promise<InvokeResponseOf<'lingyi:candidate:publish'>> {
    let record = await this.candidateRecordOrNull(payload.candidateId);
    if (record !== null) {
      if (record.status !== 'ready_for_review') {
        throw new LingyiError(ERROR.CANDIDATE_INVALID, `候选状态为 ${record.status}，不能发布`);
      }
      if (record.origin === 'migration' || record.badges.includes('migration_read_only')) {
        throw new LingyiError(ERROR.CANDIDATE_INVALID, '只读迁移候选不能发布');
      }
      const missingBadges = record.badges.filter(
        (badge) => !payload.acknowledgedBadges.includes(badge),
      );
      if (missingBadges.length > 0) {
        throw new LingyiError(
          ERROR.CANDIDATE_INVALID,
          `发布确认缺少徽标：${missingBadges.join(', ')}`,
        );
      }
      // 与验证无关的阻塞项先拒绝：缺断言或危险步骤未确认时没有复跑的意义。
      const otherBlocker = record.publishBlockers.find(
        (blocker) => VALIDATION_BLOCKER_DETAILS[blocker.detail ?? ''] !== true,
      );
      if (otherBlocker !== undefined) {
        throw new LingyiError(ERROR.CANDIDATE_INVALID, otherBlocker.message, {
          ...(otherBlocker.detail === undefined ? {} : { detail: otherBlocker.detail }),
        });
      }
      // 发布前自动验证：已有一条完整的执行器通过记录就复用，否则当场跑 ≥3 次复跑。
      if (!validationIsMachinePassing(record.validation)) {
        record = await this.ensureCandidateValidation(record);
      }
      const blocker = record.publishBlockers[0];
      if (blocker !== undefined) {
        throw new LingyiError(ERROR.CANDIDATE_INVALID, blocker.message, {
          ...(blocker.detail === undefined ? {} : { detail: blocker.detail }),
        });
      }
      const assetRef = record.assetRef;
      if (assetRef === undefined) {
        throw new LingyiError(
          ERROR.CANDIDATE_INVALID,
          '候选还没有对应的资产版本：先保存为资产版本再发布',
        );
      }
      const asset = await this.assetStore.get(assetRef.assetId, assetRef.version);
      if (asset.contentHash !== assetRef.contentHash) {
        throw new LingyiError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `候选与资产版本内容不一致：${assetRef.assetId}@${assetRef.version}`,
        );
      }
      const published = await this.assetStore.publish(assetRef.assetId, assetRef.version);
      return {
        candidateId: payload.candidateId,
        version: published.version,
        publishedAt: published.publishedAt,
        ...(published.contentHash === undefined ? {} : { contentHash: published.contentHash }),
      };
    }

    const found = await this.findCandidateRecord(payload.candidateId);
    if (found === null) {
      throw new LingyiError(ERROR.STORE_VERSION_NOT_FOUND, '候选记录不存在');
    }
    if (found.candidate.status !== 'ready_for_review') {
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `候选状态为 ${found.candidate.status}，不能发布`,
      );
    }
    if (found.candidate.badges.includes('migration_read_only')) {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, '只读迁移候选不能发布');
    }
    const missingBadges = found.candidate.badges.filter(
      (badge) => !payload.acknowledgedBadges.includes(badge),
    );
    if (missingBadges.length > 0) {
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `发布确认缺少徽标：${missingBadges.join(', ')}`,
      );
    }
    if (found.publishBlockers.length > 0) {
      const blocker = found.publishBlockers[0];
      throw new LingyiError(ERROR.CANDIDATE_INVALID, blocker?.message ?? '存在发布阻塞项', {
        ...(blocker?.detail === undefined ? {} : { detail: blocker.detail }),
      });
    }
    const published = await this.assetStore.publish(found.assetId, found.version);
    return {
      candidateId: payload.candidateId,
      version: published.version,
      publishedAt: published.publishedAt,
      ...(published.contentHash === undefined ? {} : { contentHash: published.contentHash }),
    };
  }

  /**
   * 显式触发候选验证（IPC）。与发布路径共用同一条执行器；并发请求汇合，
   * 不重复占用设备，也不允许和用户运行同时进行。
   */
  async validateCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:validate'>,
  ): Promise<InvokeResponseOf<'lingyi:candidate:validate'>> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `候选 ${payload.candidateId} 没有可复跑的 Workflow 记录`,
        { detail: 'validation_no_workflow' },
      );
    }
    return this.beginCandidateValidation(record);
  }

  /** 取消正在进行的候选验证；没有进行中的验证时是幂等空操作。 */
  cancelCandidateValidation(
    payload: InvokeRequestOf<'lingyi:candidate:validate:cancel'>,
  ): InvokeResponseOf<'lingyi:candidate:validate:cancel'> {
    this.candidateValidations.get(payload.candidateId)?.abort('cancelled');
    return null;
  }

  /** 发布门：执行器验证未通过时当场跑；通过则返回写入验证后的记录。 */
  private async ensureCandidateValidation(record: CandidateRecord): Promise<CandidateRecord> {
    const latest = await this.candidateStore.get(record.candidateId);
    if (validationIsMachinePassing(latest.validation)) return latest;
    await this.beginCandidateValidation(latest);
    const updated = await this.candidateStore.get(record.candidateId);
    if (validationIsMachinePassing(updated.validation)) return updated;
    const blocker = updated.publishBlockers.find(
      (entry) => VALIDATION_BLOCKER_DETAILS[entry.detail ?? ''] === true,
    );
    throw new LingyiError(
      ERROR.CANDIDATE_INVALID,
      blocker?.message ??
        `候选验证未通过：${updated.validation?.runs ?? 0} 次复跑，passRate=${updated.validation?.passRate ?? 0}`,
      { detail: blocker?.detail ?? 'validation_failed' },
    );
  }

  private beginCandidateValidation(record: CandidateRecord): Promise<ValidationSummary> {
    const existing = this.candidateValidationRuns.get(record.candidateId);
    if (existing !== undefined) return existing;
    const promise = this.startReserved(() => this.runCandidateValidation(record)).finally(() => {
      if (this.candidateValidationRuns.get(record.candidateId) === promise) {
        this.candidateValidationRuns.delete(record.candidateId);
      }
    });
    this.candidateValidationRuns.set(record.candidateId, promise);
    return promise;
  }

  /**
   * 跑 ≥3 次复跑去验证一个候选：与 CLI/手动复跑共用组合根，`mode=rerun`，
   * 执行体由 `runWorkflowReplay` 保证 `modelCalls=0`。验证记录写入审查库，
   * 不覆盖候选内容，也不写已发布资产。
   */
  private async runCandidateValidation(record: CandidateRecord): Promise<ValidationSummary> {
    const config = await this.configOrThrow();
    const acknowledged = new Set(record.review?.acknowledgedDangerousStepIds ?? []);
    // 只有审查时逐项确认过的危险步骤才允许在验证里执行；其余按拒绝处理。
    const authorization = new PolicyAuthorizationGate({
      confirm: async (request) => acknowledged.has(request.stepId),
    });
    const controller = new AbortController();
    this.candidateValidations.set(record.candidateId, controller);
    try {
      const report = await executeCandidateValidation(record.candidateId, {
        candidates: this.candidateStore,
        clock: this.clock,
        signal: controller.signal,
        runAttempt: async (input) => {
          const outcome = await this.executor({
            runId: input.runId,
            sessionId: `validation-${input.candidate.candidateId}`,
            mode: 'rerun',
            goalText: input.workflow.name,
            taskGoalType: RERUN_TASK_GOAL_TYPE,
            goalAssertions: input.workflow.goalAssertions,
            budget: DEFAULT_RERUN_BUDGET,
            config,
            events: { emit: () => undefined },
            authorization,
            clock: this.clock,
            signal: input.signal,
            control: new LoopControl(),
            onStop: () => undefined,
            rerun: { workflow: input.workflow, workflowRef: input.workflowRef },
          });
          return {
            terminal: outcome.result.terminal,
            modelCalls: outcome.result.modelCalls,
            steps: outcome.result.steps,
            tracePath: outcome.tracePath,
            ...(outcome.result.errorCode === undefined
              ? {}
              : { errorCode: outcome.result.errorCode }),
            ...(outcome.result.reason === undefined ? {} : { reason: outcome.result.reason }),
          };
        },
      });
      if (report.runs === 0) {
        const detail = report.status === 'timeout' ? 'validation_timeout' : 'validation_cancelled';
        throw new LingyiError(
          ERROR.CANDIDATE_INVALID,
          report.status === 'timeout' ? '验证在首次复跑前超时' : '验证在首次复跑前被取消',
          { detail },
        );
      }
      return {
        runs: report.runs,
        passRate: report.passRate,
        performedAt: report.performedAt,
        status: report.status,
        attempts: [...report.attempts],
      };
    } finally {
      if (this.candidateValidations.get(record.candidateId) === controller) {
        this.candidateValidations.delete(record.candidateId);
      }
    }
  }

  /** 审查内编辑：只改白名单路径，生成新候选并保留父链；父记录与审计不变。 */
  async editCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:edit'>,
  ): Promise<{ candidateId: string }> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new LingyiError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `审查库中没有候选记录：${payload.candidateId}`,
      );
    }
    const edits = payload.edits.map((edit) => ({
      op: edit.op,
      path: edit.path,
      ...(edit.value === undefined ? {} : { value: edit.value }),
    }));
    const child = await this.candidateStore.edit(payload.candidateId, {
      edits,
      actor: 'gui:reviewer',
      note: 'edited from the review card',
    });
    return { candidateId: child.candidateId };
  }

  async rejectCandidate(payload: InvokeRequestOf<'lingyi:candidate:reject'>): Promise<null> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new LingyiError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `审查库中没有候选记录：${payload.candidateId}`,
      );
    }
    await this.candidateStore.reject(payload.candidateId, {
      actor: 'gui:reviewer',
      ...(payload.reason === undefined ? {} : { reason: payload.reason }),
    });
    return null;
  }

  /* -------------------------------------------------------------- authorization */

  async respondAuthorization(
    payload: InvokeRequestOf<'lingyi:auth:respond'>,
  ): Promise<AuthReceipt> {
    const active = this.activeRuns.get(payload.scope.runId);
    if (active === undefined) {
      throw new LingyiError(ERROR.AUTHORIZATION_REQUIRED, '运行已结束，授权失效');
    }
    return active.gate.respond(payload);
  }

  /* ---------------------------------------------------------------- capability */

  async getCapability(): Promise<CapabilitySnapshot> {
    let probeDevice: DevicePortLike;
    try {
      probeDevice = await this.deviceOrCreate();
      probeDevice.capabilities();
      // 设备恢复只清除设备自身的错误；探测失败要留到下一次探测成功。
      if (this.lastCapabilityErrorSource === 'device') {
        this.lastCapabilityError = undefined;
        this.lastCapabilityErrorSource = undefined;
      }
    } catch (error) {
      this.lastCapabilityError = {
        code: error instanceof LingyiError ? error.code : ERROR.DEVICE_MAA_LOAD_FAILED,
        message: error instanceof Error ? error.message : String(error),
      };
      this.lastCapabilityErrorSource = 'device';
    }

    // 探测失败只写 lastError、不发事件；成功路径也必须带上它，界面才能显示失败原因。
    return {
      ...(this.binding === undefined ? {} : { binding: this.binding }),
      ...(this.lastProbe === undefined ? {} : { probe: this.lastProbe }),
      ...(this.lastCapabilityError === undefined ? {} : { lastError: this.lastCapabilityError }),
    };
  }

  /**
   * 窗口列表（TRD §7.10）。渲染层拿不到运行配置里的游戏档案引用，请求里的
   * `gameProfileRef` 只是契约占位，这里统一换成 `gui-runtime.json` 的真实引用。
   */
  async listWindows(
    payload: InvokeRequestOf<'lingyi:capability:listWindows'>,
  ): Promise<InvokeResponseOf<'lingyi:capability:listWindows'>> {
    const config = await this.configOrNull();
    const filter =
      config === null ? payload : { ...payload, gameProfileRef: config.gameProfileRef };
    let windows: WindowSummary[];
    try {
      const device = await this.deviceOrCreate();
      windows = await device.listWindows(filter);
    } catch (error) {
      if (error instanceof LingyiError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND) {
        return [];
      }
      throw error;
    }
    if (config === null) return windows;
    const profile = config.profile;
    const annotated = windows.map((window) => ({
      ...window,
      matchesProfile: windowMatchesProfile(window, profile),
    }));
    // 档案匹配的窗口排在前面；其余窗口仍可选，用于记事本等真实走查。
    return annotated.sort(
      (left, right) => Number(right.matchesProfile) - Number(left.matchesProfile),
    );
  }

  async bindWindow(payload: InvokeRequestOf<'lingyi:capability:bind'>): Promise<{ jobId: string }> {
    const config = await this.configOrNull();
    const target =
      config === null ? payload : { ...payload, gameProfileRef: config.gameProfileRef };
    const binding = await (await this.deviceOrCreate()).bind(target);
    this.rawBinding = binding;
    this.binding = {
      windowTitle: binding.title,
      windowClass: binding.className,
      clientArea: { ...binding.clientArea },
      dpi: binding.dpi,
      windowMode: binding.windowMode,
    };
    const jobId = `job-bind-${this.clock.now().toString(36)}`;
    void this.runProbeJob(jobId, binding);
    return { jobId };
  }

  async reprobe(payload: InvokeRequestOf<'lingyi:capability:reprobe'>): Promise<{ jobId: string }> {
    const binding = this.rawBinding;
    if (binding === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '尚未绑定窗口，无法重新探测');
    }
    const jobId = `job-reprobe-${this.clock.now().toString(36)}-${payload.reason}`;
    void this.runProbeJob(jobId, binding);
    return { jobId };
  }

  /* ------------------------------------------------------------ budget/activity */

  async getBudget(
    payload: InvokeRequestOf<'lingyi:budget:get'>,
  ): Promise<InvokeResponseOf<'lingyi:budget:get'>> {
    // 输入区显示「下一次运行」的策略：work 必须与 beginRun 走同一个工作配置，
    // rerun 用默认复跑预算；缺省沿用窗口配置（首次加载尚无模式）。
    let policy: BudgetPolicy;
    if (payload.mode === 'work') {
      policy = (await this.workConfigOrLoad()).budget;
    } else if (payload.mode === 'rerun') {
      policy = DEFAULT_RERUN_BUDGET;
    } else {
      const config = await this.configOrNull();
      policy = config?.budget ?? DEFAULT_BUDGET;
    }
    if (payload.runId !== undefined) {
      const session = await this.findRunSession(payload.runId);
      const terminated = session?.runExtras[payload.runId]?.terminated;
      if (terminated !== undefined) {
        return { policy, snapshot: terminated.budget };
      }
      const last = this.broker.hasRun(payload.runId)
        ? this.broker.lastEvent(payload.runId)
        : undefined;
      if (last !== undefined) {
        return { policy, snapshot: this.snapshotFromEvents(payload.runId) };
      }
    }
    return {
      policy,
      snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
    };
  }

  async listSchedules(): Promise<InvokeResponseOf<'lingyi:schedule:list'>> {
    await this.ensureSchedulesLoaded();
    return [...this.scheduler.list()];
  }

  async createSchedule(
    payload: ScheduleCreateRequest,
  ): Promise<InvokeResponseOf<'lingyi:schedule:create'>> {
    await this.ensureSchedulesLoaded();
    return this.serializeScheduleMutation(() => this.createScheduleLocked(payload));
  }

  private async createScheduleLocked(
    payload: ScheduleCreateRequest,
  ): Promise<InvokeResponseOf<'lingyi:schedule:create'>> {
    const workflow =
      payload.workflowRef === undefined
        ? undefined
        : await this.resolveWorkflow(payload.workflowRef);
    if (workflow !== undefined) {
      const violation = findUnattendedViolation(workflow.steps);
      if (violation !== undefined) {
        throw new LingyiError(ERROR.AUTHORIZATION_REQUIRED, `定时任务未创建：${violation}`, {
          detail: 'dangerous_step_unconfirmed',
        });
      }
    }

    const scheduleId = `sch-${this.clock.now().toString(36)}-${++this.scheduleSequence}`;
    const record: StoredSchedule = {
      scheduleId,
      name: payload.name,
      cron: payload.cron,
      timeZone: payload.timeZone,
      goalText: payload.goalText,
      ...(payload.workflowRef === undefined ? {} : { workflowRef: payload.workflowRef }),
      ...(payload.budget === undefined ? {} : { budget: payload.budget }),
      createdAt: this.nowIso(),
    };

    // `add` 会在这里校验 cron 与时区；失败时尚未写文件，不会留下半条任务。
    const summary = this.scheduler.add(this.jobOf(record, workflow));
    const next = [...(this.schedules ?? []), record];
    try {
      await this.scheduleStore.save(next, this.nowIso());
    } catch (error) {
      this.scheduler.remove(scheduleId);
      throw error;
    }
    this.schedules = next;
    return summary;
  }

  async cancelSchedule(
    payload: InvokeRequestOf<'lingyi:schedule:cancel'>,
  ): Promise<InvokeResponseOf<'lingyi:schedule:cancel'>> {
    await this.ensureSchedulesLoaded();
    return this.serializeScheduleMutation(() => this.cancelScheduleLocked(payload.scheduleId));
  }

  private async cancelScheduleLocked(
    scheduleId: string,
  ): Promise<InvokeResponseOf<'lingyi:schedule:cancel'>> {
    const previous = this.schedules ?? [];
    const next = previous.filter((record) => record.scheduleId !== scheduleId);
    if (next.length === previous.length) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `定时任务不存在：${scheduleId}`);
    }
    if (!this.scheduler.remove(scheduleId)) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `定时任务未注册：${scheduleId}`);
    }
    try {
      await this.scheduleStore.save(next, this.nowIso());
    } catch (error) {
      // 写盘失败时恢复内存调度，避免界面显示已取消而重启后又回来。
      const record = previous.find((entry) => entry.scheduleId === scheduleId);
      if (record !== undefined) {
        try {
          this.scheduler.add(this.jobOf(record, await this.resolveScheduledWorkflow(record)));
        } catch (restoreError) {
          // 恢复失败不掩盖写盘错误；下次加载会重新解析并显式报出同一个原因。
          console.error(`[gui] 定时任务 ${scheduleId} 恢复失败`, restoreError);
        }
      }
      throw error;
    }
    this.schedules = next;
    return null;
  }

  /** 由主进程定时器调用：触发所有到期任务，并对未启动的尝试写日志。 */
  async tickSchedules(): Promise<void> {
    await this.ensureSchedulesLoaded();
    const results = this.scheduler.tick(this.clock.now());
    for (const result of results) {
      if (result.started) continue;
      console.warn(
        `[gui] 定时任务 ${result.scheduleId} 未启动：${result.errorCode ?? result.outcome ?? 'unknown'}`,
      );
    }
  }

  /** 启动 GUI 进程内的调度轮询；返回停止函数。测试不调用，手工驱动 `tickSchedules`。 */
  startScheduleTicker(intervalMs = 15_000): () => void {
    if (this.scheduleTicker !== undefined) {
      return () => this.stopScheduleTicker();
    }
    this.scheduleTicker = setInterval(() => {
      void this.tickSchedules().catch((error: unknown) => {
        console.error(
          `[gui] 定时任务轮询失败：${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, intervalMs);
    this.scheduleTicker.unref();
    return () => this.stopScheduleTicker();
  }

  private stopScheduleTicker(): void {
    if (this.scheduleTicker === undefined) return;
    clearInterval(this.scheduleTicker);
    this.scheduleTicker = undefined;
  }

  async todayActivity(): Promise<InvokeResponseOf<'lingyi:activity:today'>> {
    const sessions = await this.loadSessions();
    const today = new Date(this.clock.now());
    const sameDay = (iso: string): boolean => {
      const at = new Date(iso);
      return (
        at.getFullYear() === today.getFullYear() &&
        at.getMonth() === today.getMonth() &&
        at.getDate() === today.getDate()
      );
    };

    let runs = 0;
    let succeeded = 0;
    let failed = 0;
    let stopped = 0;
    let modelCalls = 0;
    let tokens = 0;
    let cost: number | null = 0;
    for (const session of sessions) {
      for (const run of session.runs) {
        if (!sameDay(run.startedAt)) continue;
        runs += 1;
        const extras = session.runExtras[run.runId]?.terminated;
        if (extras === undefined) continue;
        if (extras.terminal === 'Done') succeeded += 1;
        else if (extras.terminal === 'Aborted') stopped += 1;
        else failed += 1;
        modelCalls += extras.modelCalls;
        tokens += extras.budget.tokensUsed;
        if (extras.budget.costUsed === null) cost = null;
        else if (cost !== null) cost += extras.budget.costUsed;
      }
    }

    return { runs, succeeded, failed, stopped, modelCalls, tokens, costUsd: cost };
  }

  /* ------------------------------------------------------------ runtime config */

  private secretsDirectory(): string {
    const configured = process.env.LINGYI_SECRETS_DIR?.trim();
    return configured !== undefined && configured.length > 0
      ? configured
      : path.join(this.dataRoot, '.secrets');
  }

  /**
   * 只探测密钥「存在哪里」，不读取文件内容、不返回明文。环境变量只报名字。
   * 旧的 `model.apiKeyFile` 原样带回路径，供界面提示迁移。
   */
  private credentialStatus(keyFile: string | undefined): CredentialStatus {
    const envNames = ['LINGYI_API_KEY', 'DEEPSEEK_API_KEY'].filter(
      (name) => (process.env[name] ?? '').trim().length > 0,
    );
    const paths = [
      path.join(this.secretsDirectory(), 'model-key'),
      path.join(this.secretsDirectory(), 'deepseek-key'),
      path.join(process.cwd(), '.secrets', 'model-key'),
      path.join(process.cwd(), '.secrets', 'deepseek-key'),
    ];
    const secretsDetected = paths.some((candidate) => existsSync(candidate));
    return {
      envDetected: envNames.length > 0,
      envNames,
      secretsDetected,
      ...(secretsDetected ? { secretsPath: this.secretsDirectory() } : {}),
      ...(keyFile === undefined || keyFile.trim().length === 0 ? {} : { keyFile }),
    };
  }

  /** 写 `.secrets/model-key`：目录 0700、文件 0600，失败只上抛，不回显内容。 */
  private async writeModelKey(apiKey: string): Promise<string> {
    const directory = this.secretsDirectory();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'model-key');
    await writeFileAtomic(file, `${apiKey.trim()}\n`, 0o600);
    return file;
  }

  /**
   * 读取配置供界面回填。缺文件是首次启动的正常状态；文件存在但不可用时把结构化
   * 原因放在 `error` 里返回，不让渲染进程靠捕获异常判断字段。
   */
  async getRuntimeConfig(): Promise<InvokeResponseOf<'lingyi:runtime-config:get'>> {
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (cause) {
      if (isErrnoCode(cause, 'ENOENT')) {
        return {
          path: file,
          exists: false,
          config: null,
          error: null,
          credential: this.credentialStatus(undefined),
        };
      }
      return {
        path: file,
        exists: true,
        config: null,
        error: { code: ERROR.CONTRACT_PARAM_INVALID, message: 'gui-runtime.json 无法读取' },
        credential: this.credentialStatus(undefined),
      };
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return {
        path: file,
        exists: true,
        config: null,
        error: { code: ERROR.CONTRACT_PARAM_INVALID, message: 'gui-runtime.json 不是合法 JSON' },
        credential: this.credentialStatus(undefined),
      };
    }

    try {
      const parsed = await parseGuiRuntimeConfig(raw, this.dataRoot);
      return {
        path: file,
        exists: true,
        config: runtimeConfigDocumentOf(parsed),
        error: null,
        credential: this.credentialStatus(parsed.model.apiKeyFile),
      };
    } catch (error) {
      return {
        path: file,
        exists: true,
        config: null,
        error:
          error instanceof LingyiError
            ? { code: error.code, message: error.message }
            : { code: ERROR.CONTRACT_PARAM_INVALID, message: 'gui-runtime.json 无法解析' },
        credential: this.credentialStatus(undefined),
      };
    }
  }

  /**
   * 校验后原子保存（临时文件 + fsync + rename）。校验失败时不触碰磁盘；成功后清掉
   * 配置缓存，下一次提交目标/能力读取立即拿到新值，无需重启。粘贴的密钥只写
   * `.secrets/model-key` 并把路径写回配置，绝不回显。
   */
  async saveRuntimeConfig(
    payload: InvokeRequestOf<'lingyi:runtime-config:save'>,
  ): Promise<InvokeResponseOf<'lingyi:runtime-config:save'>> {
    await parseGuiRuntimeConfig(payload.config, this.dataRoot);
    const config = { ...payload.config };
    if (payload.apiKey !== undefined) {
      const keyFile = await this.writeModelKey(payload.apiKey);
      const model = isRecord(config.model) ? { ...config.model } : {};
      config.model = { ...model, apiKeyFile: keyFile };
    }
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    await writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
    this.configPromise = undefined;
    this.workConfigPromise = undefined;
    const model = isRecord(config.model) ? config.model : {};
    const keyFile = typeof model.apiKeyFile === 'string' ? model.apiKeyFile : undefined;
    return {
      path: file,
      savedAt: this.nowIso(),
      credential: this.credentialStatus(keyFile),
    };
  }

  async openRuntimeConfig(): Promise<InvokeResponseOf<'lingyi:runtime-config:open'>> {
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    if (this.openPathFile === undefined) {
      throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, '当前环境不支持打开配置文件');
    }
    await this.openPathFile(file);
    return null;
  }

  /* ------------------------------------------------------------ assets/settings */

  async listAssets(
    payload: InvokeRequestOf<'lingyi:asset:list'>,
  ): Promise<InvokeResponseOf<'lingyi:asset:list'>> {
    const assets = await this.assetStore.list({
      ...(payload.kind === undefined ? {} : { kind: payload.kind }),
      ...(payload.query === undefined ? {} : { text: payload.query }),
    });
    return assets.map(assetSummaryOf);
  }

  /**
   * 资产详情只读元数据：`describe()` 不读取内容文件，因此渲染进程永远拿不到
   * 文件正文；`files` 是版本清单里的 path/sha256/bytes。
   */
  async getAsset(
    payload: InvokeRequestOf<'lingyi:asset:get'>,
  ): Promise<InvokeResponseOf<'lingyi:asset:get'>> {
    const descriptor = await this.assetStore.describe(payload.assetId, payload.version);
    const pointer = await this.assetStore.readPointer(payload.assetId).catch(() => null);
    return {
      assetId: descriptor.assetId,
      kind: descriptor.kind,
      version: descriptor.version,
      contentHash: descriptor.contentHash,
      createdAt: descriptor.createdAt,
      status: descriptor.status,
      ...(pointer === null ? {} : { currentVersion: pointer.currentVersion }),
      files: descriptor.files.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
      })),
      publishBlockers: [...descriptor.publishBlockers],
    };
  }

  async assetVersions(
    payload: InvokeRequestOf<'lingyi:asset:versions'>,
  ): Promise<InvokeResponseOf<'lingyi:asset:versions'>> {
    return await this.assetStore.versions(payload.assetId);
  }

  async getSettings(
    _payload: InvokeRequestOf<'lingyi:settings:get'>,
  ): Promise<InvokeResponseOf<'lingyi:settings:get'>> {
    return await this.settingsStore.get();
  }

  /**
   * 设置写入口（TRD §3.12）：只在本机主进程内可达（`ipcMain` 路由 + CLI 同进程
   * store），不接受载荷里的路径或身份。审计的 `who` 由服务端固定为 `gui`。
   */
  async setSettings(
    payload: InvokeRequestOf<'lingyi:settings:set'>,
  ): Promise<InvokeResponseOf<'lingyi:settings:set'>> {
    return await this.settingsStore.set(payload);
  }

  /** 日志只读（Issue #42）：围栏、大小与行数上限都在 LocalLogReader。 */
  async listLogs(
    payload: InvokeRequestOf<'lingyi:logs:list'>,
  ): Promise<InvokeResponseOf<'lingyi:logs:list'>> {
    return await this.logReader.list(payload.area === undefined ? {} : { area: payload.area });
  }

  async readLog(
    payload: InvokeRequestOf<'lingyi:logs:read'>,
  ): Promise<InvokeResponseOf<'lingyi:logs:read'>> {
    return await this.logReader.read(payload);
  }

  /* ------------------------------------------------------------------ internals */

  private async configOrThrow(): Promise<GuiRuntimeConfig> {
    if (this.injectedConfig !== undefined) return this.injectedConfig;
    this.configPromise ??= loadGuiRuntimeConfig(this.dataRoot);
    return this.configPromise;
  }

  /**
   * work uses the same file when present but never requires window fields; a
   * missing file means work defaults, not the window "unwired" refusal.
   */
  private async workConfigOrLoad(): Promise<GuiWorkConfig> {
    const injected = this.injectedConfig;
    this.workConfigPromise ??=
      injected === undefined
        ? loadGuiWorkConfig(this.dataRoot)
        : Promise.resolve({
            dataRoot: injected.dataRoot,
            allowRoots: injected.allowRoots,
            hostIntegrity: injected.hostIntegrity,
            budget: injected.budget,
            model: injected.model,
            modelTimeoutMs: injected.modelTimeoutMs,
            foreground: injected.foreground,
          });
    return this.workConfigPromise;
  }

  private async configOrNull(): Promise<GuiRuntimeConfig | null> {
    try {
      return await this.configOrThrow();
    } catch (error) {
      if (error instanceof LingyiError && isErrnoCode(error.cause, 'ENOENT')) return null;
      throw error;
    }
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /** 运行中的快照：进度来自循环发布，事件水位与最近事件来自代理。 */
  private liveSnapshotOf(active: ActiveRun): RunSnapshot | undefined {
    const progress = active.controller.snapshot();
    if (progress === undefined) return undefined;
    if (!this.broker.hasRun(active.runId)) return undefined;
    const lastState = this.broker.lastState(active.runId);
    const live: RunProgress =
      lastState === undefined ? progress : { ...progress, state: lastState };
    return snapshotFromProgress({
      progress: live,
      traceRef: {
        traceId: active.runId,
        path: path.join(this.dataRoot, 'traces', active.runId, 'trace.jsonl'),
      },
      lastSeq: this.broker.lastSeq(active.runId),
      recent: this.broker.recent(active.runId),
    });
  }

  /** 只有活跃运行可控制：未知 runId 与已结束运行分开报错。 */
  private async activeRunOrThrow(runId: string): Promise<ActiveRun> {
    const active = this.activeRuns.get(runId);
    if (active !== undefined) return active;
    const session = await this.findRunSession(runId);
    if (session === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `运行不存在：${runId}`);
    }
    throw new LingyiError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法执行该控制');
  }

  /** 纠正边界：守卫阶段算等待中；否则看当前步骤是否已发输入。 */
  private correctionBoundary(runId: string): CorrectionReceipt['boundary'] {
    if (this.broker.lastState(runId) === 'Guarding') return 'waiting';
    return this.inputSent(runId) ? 'after_input' : 'before_input';
  }

  private async candidateRecordOrNull(candidateId: string): Promise<CandidateRecord | null> {
    try {
      return await this.candidateStore.get(candidateId);
    } catch (error) {
      if (error instanceof LingyiError && error.code === ERROR.STORE_VERSION_NOT_FOUND) return null;
      throw error;
    }
  }

  /** 审查记录 → `CandidateView`：证据帧可用性现查，阻塞项取记录里的最新值。 */
  private async viewOfCandidate(record: CandidateRecord): Promise<CandidateView> {
    const evidence = await Promise.all(
      record.evidence.map(async (ref) => ({
        ...ref,
        available: ref.frameSha256 === undefined ? false : await this.frameExists(ref.frameSha256),
        ...(ref.frameSha256 === undefined ? {} : { frameSha256: ref.frameSha256 }),
      })),
    );
    return {
      candidate: workflowCandidateOf(record),
      evidence,
      publishBlockers: [...record.publishBlockers],
    };
  }

  /** 会话重开时的候选卡：审查库里的全部记录（草稿、待审、已发布、已拒绝）。 */
  private async candidateViews(): Promise<CandidateView[]> {
    const summaries = await this.candidateStore.list();
    const views: CandidateView[] = [];
    for (const summary of summaries) {
      const record = await this.candidateRecordOrNull(summary.candidateId);
      if (record !== null) views.push(await this.viewOfCandidate(record));
    }
    return views;
  }

  /* ----------------------------------------------------------------- scheduling */

  /** 串行化创建/取消：多窗口同时写 schedules.json 时不能各自基于旧数组覆盖对方。 */
  private serializeScheduleMutation<T>(work: () => Promise<T>): Promise<T> {
    const next = this.scheduleMutation.then(work, work);
    this.scheduleMutation = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private ensureSchedulesLoaded(): Promise<void> {
    this.schedulesReady ??= (async () => {
      const stored = await this.scheduleStore.load();
      const added: string[] = [];
      try {
        for (const record of stored) {
          // 重启后必须把绑定的 Workflow 重新解析出来：调度核心的无人值守检查
          // 读的就是 job.workflow.steps，空步骤会让危险任务漏过拦截。
          const workflow = await this.resolveScheduledWorkflow(record);
          this.scheduler.add(this.jobOf(record, workflow));
          added.push(record.scheduleId);
        }
      } catch (error) {
        // 文件里只要有一条无法解析，整个加载失败；不留下半份内存调度，
        // 也不把绑定 Workflow 的任务降级成 explore。
        for (const scheduleId of added) this.scheduler.remove(scheduleId);
        throw error;
      }
      this.schedules = stored;
      this.scheduleSequence = stored.reduce((max, record) => {
        const suffix = Number(record.scheduleId.slice(record.scheduleId.lastIndexOf('-') + 1));
        return Number.isInteger(suffix) ? Math.max(max, suffix) : max;
      }, 0);
    })().catch((error: unknown) => {
      // 读取失败不缓存：下一次调用重新尝试，并再次把明确错误带回界面。
      this.schedulesReady = undefined;
      throw error;
    });
    return this.schedulesReady;
  }

  /**
   * 重启加载时按 `workflowRef` 解析当前已发布 Workflow。解析失败必须显式报错：
   * 调度器没有「降级 explore」分支，否则任务会带着空步骤绕过危险步骤检查。
   */
  private async resolveScheduledWorkflow(record: StoredSchedule): Promise<Workflow | undefined> {
    const ref = record.workflowRef;
    if (ref === undefined) return undefined;
    try {
      return await this.resolveWorkflow(ref);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new LingyiError(
        error instanceof LingyiError ? error.code : ERROR.CONTRACT_VALIDATION_FAILED,
        `定时任务「${record.name}」(${record.scheduleId}) 绑定的 Workflow ${ref.id}@${ref.version} 无法解析：${reason}`,
        { cause: error, detail: 'schedule_workflow_unresolved' },
      );
    }
  }

  private jobOf(record: StoredSchedule, workflow: Workflow | undefined): ScheduleJob {
    if (record.workflowRef !== undefined && workflow === undefined) {
      throw new LingyiError(
        ERROR.IPC_INTERNAL_ERROR,
        `定时任务 ${record.scheduleId} 缺少已解析的 Workflow，拒绝注册`,
      );
    }
    return {
      id: record.scheduleId,
      name: record.name,
      cron: record.cron,
      timeZone: record.timeZone,
      workflow: { steps: workflow?.steps ?? [] },
      request: this.scheduleRequest(record, workflow),
      state: {
        inputSent: () => false,
        waiting: () => false,
        sideEffect: () => 'readOnly',
      },
    };
  }

  /**
   * 调度核心要求一个 `RunRequest` 才能取锁；触发时 `beginRun` 会用真实
   * `gui-runtime.json` 重建运行配置。绑定 Workflow 的任务在这里就用 Workflow 的
   * goal/断言/预算构造 rerun 请求，触发路径不再猜一个 explore 目标；未绑定的
   * 仍是 explore。种子请求不参与断言评估，因此不塞占位像素。绑定任务的
   * Workflow 解析失败已在加载时显式报错（见 `resolveScheduledWorkflow`），
   * 这里保留 rerun 标记与引用只是防御，触发时仍会显式失败、不降级 explore。
   */
  private scheduleRequest(record: StoredSchedule, workflow: Workflow | undefined): RunRequest {
    const ref = record.workflowRef;
    const budget = record.budget ?? (ref === undefined ? DEFAULT_BUDGET : DEFAULT_RERUN_BUDGET);
    const base = {
      schemaVersion: 1 as const,
      sessionId: `schedule:${record.scheduleId}`,
      gameProfileRef: { id: 'scheduled', version: '0.0.0', contentHash: '0'.repeat(64) },
      windowBindingId: 'scheduled',
      params: {},
      goalAssertions: [] as Assertion[],
      authorizationRefs: [],
      budget,
    };
    if (ref !== undefined) {
      if (workflow !== undefined) {
        return buildRerunRequest({
          workflow,
          workflowRef: ref,
          sessionId: base.sessionId,
          windowBindingId: base.windowBindingId,
          gameProfileRef: base.gameProfileRef,
          budget,
        });
      }
      // Workflow 解析失败：保留 rerun 标记与引用，让触发在 beginRun 里显式报错。
      return {
        ...base,
        mode: 'rerun',
        goal: { text: record.goalText, taskGoalType: 'scheduled' },
        workflowRef: ref,
      };
    }
    return {
      ...base,
      mode: 'explore',
      goal: { text: record.goalText, taskGoalType: 'scheduled' },
      modelProfileId: 'gui-runtime',
    };
  }

  /** 只接受本地资产库中「已发布且为当前版本」的 Workflow（PRD §11.2）。 */
  private async resolveWorkflow(ref: WorkflowRef): Promise<Workflow> {
    if (this.resolveWorkflowOverride !== undefined) {
      return this.resolveWorkflowOverride(ref);
    }
    const version = await this.assetStore.get(ref.id);
    if (version.kind !== 'workflow') {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, `${ref.id} 不是 Workflow 资产`);
    }
    if (version.version !== ref.version) {
      throw new LingyiError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `定时任务只能绑定当前版本：当前 ${version.version}，请求 ${ref.version}`,
      );
    }
    if (version.contentHash !== ref.contentHash) {
      throw new LingyiError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `Workflow ${ref.id}@${ref.version} 的内容哈希不匹配`,
      );
    }
    // `get(id)` 读 CURRENT 指针；能对上版本即当前已发布版本。索引里的 status
    // 只是缓存，索引损坏时不能据此把已发布 Workflow 误判为候选。
    const file = version.files.find((entry) => entry.path === 'workflow.json');
    if (file === undefined) {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, `Workflow ${ref.id} 缺少 workflow.json`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(file.data));
    } catch (cause) {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, 'workflow.json 不是合法 JSON', { cause });
    }
    const parsed = workflowSchema.safeParse(raw);
    if (!parsed.success) {
      throw new LingyiError(
        ERROR.CANDIDATE_INVALID,
        `workflow.json 不符合契约：${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
          .join('; ')}`,
      );
    }
    return parsed.data;
  }

  private async loadSessions(): Promise<StoredSession[]> {
    if (this.sessions !== undefined) return this.sessions;
    try {
      const text = await readFile(this.sessionsFile, 'utf8');
      this.sessions = parseSessionsFile(JSON.parse(text));
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        this.sessions = [];
      } else if (error instanceof LingyiError) {
        throw error;
      } else {
        throw new LingyiError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          '会话记录无法读取；为避免覆盖历史，已停止加载',
          { cause: error },
        );
      }
    }
    return this.sessions;
  }

  private async persistSessions(sessions: readonly StoredSession[]): Promise<void> {
    const payload: SessionsFile = {
      schemaVersion: 1,
      updatedAt: this.nowIso(),
      sessions: [...sessions],
    };
    const file = this.sessionsFile;
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
    });
    await this.writeChain;
  }

  private newSession(title: string, mode: SessionSummary['mode'], sequence: number): StoredSession {
    const at = this.nowIso();
    const clipped = title.length > 24 ? `${title.slice(0, 24)}…` : title;
    return {
      sessionId: `ses-${this.clock.now().toString(36)}-${sequence}`,
      title: clipped,
      mode,
      createdAt: at,
      updatedAt: at,
      items: [],
      runs: [],
      runExtras: {},
    };
  }

  private summaryOf(session: StoredSession): SessionSummary {
    return {
      sessionId: session.sessionId,
      title: session.title,
      mode: session.mode,
      ...(session.lastRun === undefined ? {} : { lastRun: session.lastRun }),
      updatedAt: session.updatedAt,
    };
  }

  private async mustSession(sessionId: string): Promise<StoredSession> {
    return this.mustSessionIn(await this.loadSessions(), sessionId);
  }

  private mustSessionIn(sessions: readonly StoredSession[], sessionId: string): StoredSession {
    const found = sessions.find((entry) => entry.sessionId === sessionId);
    if (found === undefined) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, `会话不存在：${sessionId}`);
    }
    return found;
  }

  /** 先落盘再替换内存缓存：调用方看到的状态一定是已持久化的状态。 */
  private async commitSession(next: StoredSession): Promise<void> {
    const current = this.sessions ?? (await this.loadSessions());
    const index = current.findIndex((entry) => entry.sessionId === next.sessionId);
    const copy =
      index === -1
        ? [...current, next]
        : current.map((entry) => (entry.sessionId === next.sessionId ? next : entry));
    await this.persistSessions(copy);
    this.sessions = copy;
  }

  private async findRunSession(runId: string): Promise<StoredSession | undefined> {
    const sessions = await this.loadSessions();
    return sessions.find((session) => session.runs.some((run) => run.runId === runId));
  }

  private emitRunEvent(gate: GuiAuthorizationGate, event: RunEvent): boolean {
    if (event.type === 'authorization.required' && gate.owns(event.authId)) {
      return true;
    }
    return this.broker.emit(event);
  }

  private inputSent(runId: string): boolean {
    const recent = this.broker.recent(runId);
    let dispatched = -1;
    let verified = -1;
    recent.forEach((entry, index) => {
      if (entry.event.type === 'action.dispatched') dispatched = index;
      if (entry.event.type === 'verify.completed') verified = index;
    });
    return dispatched > verified;
  }

  private currentSideEffect(
    runId: string,
  ): 'readOnly' | 'reversible' | 'irreversible' | 'dangerous' {
    const recent = this.broker.recent(runId);
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const event = recent[index]?.event;
      if (event === undefined) continue;
      if (event.type === 'decision.ready') return event.action.sideEffect;
      if (event.type === 'action.dispatched') return event.sideEffect;
    }
    return 'readOnly';
  }

  private stopBoundary(runId: string): StopReceipt['boundary'] {
    return this.inputSent(runId) ? 'after_input' : 'before_input';
  }

  private snapshotFromEvents(runId: string): BudgetSnapshot {
    const recent = this.broker.recent(runId);
    const last = [...recent]
      .reverse()
      .find((entry) => entry.event.type === 'budget.updated')?.event;
    if (last !== undefined && last.type === 'budget.updated') {
      return {
        stepsUsed: last.stepsUsed,
        durationMs: last.durationMs,
        tokensUsed: last.tokensUsed,
        costUsed: last.costUsed,
      };
    }
    const checkpoint = [...recent]
      .reverse()
      .find((entry) => entry.event.type === 'checkpoint.written')?.event;
    if (checkpoint !== undefined && checkpoint.type === 'checkpoint.written') {
      return checkpoint.budget;
    }
    return { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null };
  }

  private async finishRun(
    active: ActiveRun,
    result: LoopResult | undefined,
    error: unknown,
  ): Promise<void> {
    const endedAt = this.nowIso();
    active.gate.denyAll();
    this.activeRuns.delete(active.runId);

    const terminal: TerminalState = result?.terminal ?? 'Failed';
    const errorCode: ErrorCode | undefined =
      result?.errorCode ??
      (error instanceof LingyiError
        ? error.code
        : error === undefined
          ? undefined
          : ERROR.IPC_INTERNAL_ERROR);
    const reason =
      result?.reason ??
      (error === undefined ? undefined : error instanceof Error ? error.message : String(error));
    const tracePath = active.tracePath;

    // 组合根可能在发出任何事件前就失败（缺模型密钥、游戏档案不合法）。给渲染进程
    // 一条真实的结束事件，卡片才能显示失败原因，而不是停在空运行上。
    if (this.broker.lastEvent(active.runId)?.type !== 'run.ended') {
      this.broker.emit({
        runId: active.runId,
        stepId: '',
        state: terminal,
        timestamp: endedAt,
        type: 'run.ended',
        terminal,
        ...(reason === undefined ? {} : { reason }),
        ...(errorCode === undefined ? {} : { errorCode }),
      });
    }
    this.broker.finish(active.runId);

    const sessions = await this.loadSessions();
    const session = sessions.find((entry) => entry.sessionId === active.sessionId);
    if (session === undefined) return;

    const extras: StoredRunExtras = {
      sessionId: active.sessionId,
      mode: active.mode,
      startedAt: active.startedAt,
      ...(active.mode === 'work' || !('gameProfileRef' in active.config)
        ? {}
        : { gameProfileRef: active.config.gameProfileRef }),
      terminated: {
        terminal,
        ...(reason === undefined ? {} : { reason }),
        ...(errorCode === undefined ? {} : { errorCode }),
        endedAt,
        modelCalls: result?.modelCalls ?? 0,
        steps: result?.steps ?? 0,
        budget: result?.budget ?? { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null },
        ...(tracePath === undefined ? {} : { tracePath }),
        pendingSideEffects: result?.pendingSideEffects ?? [],
      },
    };

    const summary = result?.terminal === 'Done' ? '运行完成' : `运行结束：${terminal}`;
    const conclusion: ConversationItem = {
      kind: 'agent_conclusion',
      itemId: `concl-${active.runId}`,
      runId: active.runId,
      terminal,
      summary,
      at: endedAt,
    };
    const notice: ConversationItem[] =
      terminal === 'Done'
        ? []
        : [
            {
              kind: 'system_notice',
              itemId: `notice-${active.runId}`,
              severity: 'error',
              text:
                errorCode === undefined
                  ? `运行以 ${terminal} 结束${reason === undefined ? '' : `：${reason}`}`
                  : `运行以 ${terminal} 结束（${errorCode}）${reason === undefined ? '' : `：${reason}`}`,
              at: endedAt,
            },
          ];

    const updated: StoredSession = {
      ...session,
      items: [...session.items, conclusion, ...notice],
      runs: session.runs.map((run) => (run.runId === active.runId ? { ...run, terminal } : run)),
      runExtras: { ...session.runExtras, [active.runId]: extras },
      lastRun: { runId: active.runId, terminal, at: endedAt },
      updatedAt: endedAt,
    };
    await this.commitSession(updated);
  }

  private stepCounts(
    runId: string,
    totalSteps: number,
  ): { total: number; succeeded: number; failed: number; interrupted: number; skipped: number } {
    const recent = this.broker.recent(runId);
    const lastByStep = new Map<string, boolean>();
    let interrupted = 0;
    for (const entry of recent) {
      const event = entry.event;
      if (event.type === 'verify.completed') lastByStep.set(event.stepId, event.passed);
      if (event.type === 'side_effect.interrupted') interrupted += 1;
    }
    const succeeded = [...lastByStep.values()].filter((passed) => passed).length;
    const failed = [...lastByStep.values()].filter((passed) => !passed).length;
    return {
      total: totalSteps,
      succeeded,
      failed,
      interrupted,
      skipped: Math.max(0, totalSteps - succeeded - failed - interrupted),
    };
  }

  /**
   * GUI 服务级设备。真实路径必须和 CLI `createCliPorts` 一样注入
   * `StateChangeVerifier`：`WindowsDevice` 没有 verifier 时把每一次探测都判成
   * `stateChanged=false`（#92 的结构性误报），所以设备与 verifier 在这里一起装配。
   */
  private deviceOrCreate(): Promise<DevicePortLike> {
    if (this.injectedDevice !== undefined) return Promise.resolve(this.injectedDevice);
    this.devicePromise ??= this.createDefaultDevice();
    return this.devicePromise;
  }

  private async createDefaultDevice(): Promise<DevicePortLike> {
    const config = await this.configOrNull();
    const recognizer = (this.deviceSeams.createRecognizer ?? createRecognizer)(
      config?.recognizer ?? 'maa',
      { dataRoot: this.dataRoot },
    ).catch((error: unknown) => {
      // 失败不缓存：配置或原生依赖修好后下一次能力读取仍可恢复。
      this.devicePromise = undefined;
      throw error;
    });
    const recognition = await recognizer;
    try {
      const evaluate = this.deviceSeams.createEvaluator ?? createAssertionEvaluator;
      const verifier = new StateChangeVerifier({
        evaluator: evaluate({ recognizer: recognition.recognizer, clock: this.clock }),
      });
      const query = this.queryOrCreate();
      const device =
        this.deviceSeams.createDevice === undefined
          ? new WindowsDevice({ query, verifier })
          : this.deviceSeams.createDevice({ query, verifier });
      this.recognitionRuntime = recognition;
      this.device = device;
      return device;
    } catch (error) {
      recognition.dispose();
      this.devicePromise = undefined;
      throw error;
    }
  }

  private queryOrCreate(): WindowQueryBackend {
    if (this.injectedQuery !== undefined) return this.injectedQuery;
    this.query ??= new Win32Query();
    return this.query;
  }

  private async runProbeJob(jobId: string, binding: WindowBinding): Promise<void> {
    const config = await this.configOrNull();
    if (config === null) {
      this.lastCapabilityError = {
        code: ERROR.CONTRACT_PARAM_INVALID,
        message: '未接线：缺少 gui-runtime.json，无法探测输入方式',
      };
      this.lastCapabilityErrorSource = 'config';
      return;
    }
    try {
      const device = await this.deviceOrCreate();
      const capabilities = device.capabilities();
      const facts = await this.queryOrCreate().query(binding.hwndHex);
      const gameIntegrity = facts?.integrity ?? config.hostIntegrity;
      const cacheKey = buildProbeCacheKey({
        binding,
        gameProfileRef: config.gameProfileRef,
        capabilities,
        environment: {
          hostIntegrity: config.hostIntegrity,
          gameIntegrity,
          displayHandleResolution: 'matched',
          contentProtected: false,
        },
      });
      const target = config.probeTargets[0];
      const result = await device.probeInput(
        probePlanSchema.parse({
          binding,
          cacheKey,
          ...(target === undefined ? {} : { target }),
          allowForeground: false,
        }),
        new AbortController().signal,
      );
      this.lastProbe = result;
      this.sink.capabilityEvent({ type: 'probe.completed', jobId, result });
      this.lastCapabilityError = undefined;
      this.lastCapabilityErrorSource = undefined;
    } catch (error) {
      this.lastCapabilityError = {
        code: error instanceof LingyiError ? error.code : ERROR.DEVICE_PROBE_FAILED,
        message: error instanceof Error ? error.message : String(error),
      };
      this.lastCapabilityErrorSource = 'probe';
    }
  }

  private async frameExists(sha256: string): Promise<boolean> {
    const file = path.join(
      this.dataRoot,
      'frames',
      'blobs',
      'sha256',
      sha256.slice(0, 2),
      `${sha256}.png`,
    );
    try {
      await access(file);
      return true;
    } catch {
      return false;
    }
  }

  private async findCandidateRecord(candidateId: string): Promise<{
    candidate: WorkflowCandidate;
    assetId: string;
    version: string;
    publishBlockers: CandidateView['publishBlockers'];
  } | null> {
    const summaries = await this.assetStore.list({ kind: 'workflow' });
    for (const summary of summaries) {
      for (const version of summary.versions) {
        const asset = await this.assetStore.get(summary.id, version.version);
        const file = asset.files.find((entry) => entry.path === 'candidate.json');
        if (file === undefined) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(new TextDecoder().decode(file.data));
        } catch {
          continue;
        }
        const parsed = candidateSchema.safeParse(raw);
        if (!parsed.success || parsed.data.candidateType !== 'workflow') continue;
        if (parsed.data.candidateId !== candidateId) continue;
        return {
          candidate: parsed.data,
          assetId: summary.id,
          version: version.version,
          publishBlockers: [...asset.publishBlockers],
        };
      }
    }
    return null;
  }

  /** 等待所有运行收尾（报告、会话落盘）完成；测试与退出流程用。 */
  async waitForIdle(): Promise<void> {
    while (this.pendingStarts > 0 || this.finishing.size > 0 || this.activeRuns.size > 0) {
      if (this.finishing.size > 0) {
        await Promise.all([...this.finishing]);
      } else {
        // 启动中的任务还没登记 `finishing`；让出一轮事件循环等它进入运行。
        const yielded = Promise.withResolvers<void>();
        setImmediate(yielded.resolve);
        await yielded.promise;
      }
    }
    await this.writeChain;
  }

  async dispose(): Promise<void> {
    this.stopScheduleTicker();
    // 录制是人手动结束的；退出时先停掉并等 Trace 收尾，别让半条录制悬着。
    for (const entry of [...this.activeRecordings.values()]) {
      await this.stopRecording({ recordingId: entry.recordingId }).catch(() => undefined);
    }
    for (const active of this.activeRuns.values()) {
      active.gate.denyAll();
      active.controller.cancel();
    }
    for (const controller of this.candidateValidations.values()) {
      controller.abort('cancelled');
    }
    this.activeRuns.clear();
    this.broker.dispose();
    await this.devicePromise?.catch(() => undefined);
    await this.query?.close().catch(() => undefined);
    await this.device?.dispose().catch(() => undefined);
    this.recognitionRuntime?.dispose();
  }
}
