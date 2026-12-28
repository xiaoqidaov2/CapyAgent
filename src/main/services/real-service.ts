import { randomUUID } from 'node:crypto';
import { existsSync, type Stats } from 'node:fs';
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { EffectAuthorizationGate, PolicyAuthorizationGate } from '../../app/authorization.js';
import { validateCandidate as executeCandidateValidation } from '../../app/candidate-validation.js';
import {
  type RunConfig as AuthorityRunConfig,
  ConfigAuthority,
  type ConfigPatch,
  type ConfigView,
} from '../../app/config-authority.js';
import { type CredentialVault, createCredentialVault } from '../../app/credential-vault.js';
import { McpTransport } from '../../app/mcp-transport.js';
import { type PluginDisclosure, PluginHost, pluginIsolation } from '../../app/plugin-host.js';
import { buildEnvFingerprint, buildProbeCacheKey } from '../../app/probe.js';
import { StateChangeVerifier } from '../../app/probe-verifier.js';
import { listStoredSessions, restoreSession } from '../../app/restore-session.js';
import { snapshotFromProgress } from '../../app/run-progress.js';
import type { GuiWindowIdentity } from '../../app/target-resolver.js';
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
  type WorkRunConfig,
} from '../../cli/composition.js';
import {
  candidateSchema,
  type ValidationSummary,
  type WorkflowCandidate,
} from '../../contracts/candidate.js';
import type { CandidateRecord } from '../../contracts/candidate-record.js';
import { type RunMode, type TerminalState, terminalStateSchema } from '../../contracts/common.js';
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
import type {
  AuthorizationPrompt,
  Effect,
  EffectDecision,
  PersistedPolicyState,
  PolicyMode,
} from '../../contracts/effect.js';
import { persistedPolicyStateSchema } from '../../contracts/effect.js';
import { CapyAgentError, ERROR, type ErrorCode } from '../../contracts/errors.js';
import type { Scope } from '../../contracts/execution.js';
import type { GameProfile, GameProfileRef, ProbeTarget } from '../../contracts/game.js';
import { redactSensitiveText } from '../../contracts/host.js';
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
  ModelSettings,
  PolicyView,
  RunRecovery,
  RunSnapshot,
  ScheduleCreateRequest,
  SessionSummary,
  SessionView,
  StopReceipt,
  StoredSchedule,
  WorkspaceCheckResponse,
} from '../../contracts/ipc.js';
import {
  authorizationDecisionSchema,
  conversationItemSchema,
  resumeViewSchema,
} from '../../contracts/ipc.js';
import type { HistoryLayer } from '../../contracts/model.js';
import type { Plan, PlanEvent } from '../../contracts/plan.js';
import {
  type PersistedPluginServers,
  type PluginDisclosureView,
  type PluginServerListing,
  persistedPluginServersSchema,
  type ServerSpec,
  type ServerView,
} from '../../contracts/plugin.js';
import type { PluginManifest } from '../../contracts/plugin-manifest.js';
import type {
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
import { sanitizeSummaryText } from '../../core/loop/context.js';
import { LoopControl, type LoopControlChannel } from '../../core/loop/control.js';
import { RunController, type RunHandle } from '../../core/loop/controller.js';
import { isPathInsideRoots } from '../../core/loop/host-guard.js';
import type { LoopResult } from '../../core/loop/loop.js';
import {
  type PlanAuthorizationPort,
  PlanModeController,
  planEventJsonl,
} from '../../core/loop/plan-mode.js';
import { defaultScopeForRoots, EffectRuleStore } from '../../core/loop/policy.js';
import type {
  AssertionEvaluator,
  AuthorizationDecision,
  AuthorizationGate,
  AuthorizationRequest,
  Clock,
  EventSink as LoopEventSink,
} from '../../core/loop/ports.js';
import { ToolRegistry } from '../../core/loop/tool-registry.js';
import { ScheduleHistory } from '../../core/scheduler/history.js';
import {
  findUnattendedViolation,
  type ScheduleJob,
  Scheduler,
} from '../../core/scheduler/scheduler.js';
import { deriveHistoryLayer } from '../../core/session/history.js';
import { type WorkSession, WorkSessionStore } from '../../core/session/work-session.js';
import type { AssetSummary as StoredAssetSummary } from '../../core/store/asset-store.js';
import { AssetStore } from '../../core/store/asset-store.js';
import { CandidateStore, workflowCandidateOf } from '../../core/store/candidate-store.js';
import { MemoryStore } from '../../core/store/memory-store.js';
import { validationIsMachinePassing } from '../../core/store/publish-gate.js';
import { SettingsStore } from '../../core/store/settings-store.js';
import { FileArtifactStore } from '../../core/trace/artifact-store.js';
import { FileCheckpointStore } from '../../core/trace/checkpoint.js';
import { FileFrameStore } from '../../core/trace/frame-store.js';
import {
  appendLineDurable,
  assertSafeSegment,
  isErrnoCode,
  writeFileAtomic,
} from '../../core/trace/fs-utils.js';
import { isRecord } from '../../core/trace/json.js';
import { FileTraceSink, readTrace } from '../../core/trace/trace-sink.js';
import { createAssertionEvaluator } from '../../core/verify/assertions.js';
import { buildRerunRequest, RERUN_TASK_GOAL_TYPE } from '../../core/workflow/runner.js';
import {
  createPowerShellHookLauncher,
  type RecordingOptions,
  type RecordingResult,
  WindowsInputRecorder,
} from '../../device/windows/input-recorder.js';
import { Win32Query, type WindowQueryBackend } from '../../device/windows/win32-query.js';
import { WindowsDevice } from '../../device/windows/windows-device.js';
import { sessionCredentialFromEnv } from '../../model/config.js';
import {
  checkDiscoveryBaseUrl,
  type Discovery,
  type DiscoveryAction,
  type DiscoveryErrorCode,
  discoverModels as discoverModelsFromEndpoint,
  discoverWithApiKey,
  revokeModelCredentialsBelowRevision,
  revokeModelCredentialsForAddress,
  revokeModelCredentialsForSender,
  stageModelCredential,
  writeDiscoveryRecord,
} from '../../model/discovery.js';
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

type GuiModelOptions = Omit<CliModelOptions, 'apiKey'>;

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
  readonly model: GuiModelOptions;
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
function configFieldError(key: string, message: string): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `gui-runtime.json: ${message}`, {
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

/**
 * 已知字段白名单，与 `settings.json` 的严格校验对齐：拼错/过时的字段名必须当场
 * 报错定位到字段，不能静默忽略、更不能在保存时被白名单悄悄删掉还报成功。
 * `budget` 与 `model.endpointId/allowLoopback/apiKey` 是已退役的旧字段：识别后
 * 剥离（`apiKey` 明文绝不落盘），不算未知；其余一律拒绝。
 */
const RUNTIME_CONFIG_KEYS: readonly string[] = [
  'executable',
  'executableArgs',
  'gameProfilePath',
  'allowRoots',
  'hostIntegrity',
  'recognizer',
  'taskGoalType',
  'goalAssertions',
  'model',
  'modelTimeoutMs',
  'settleMs',
  'foreground',
  'budget',
];
const RUNTIME_MODEL_KEYS: readonly string[] = [
  'baseUrl',
  'modelId',
  'apiKeyFile',
  'contextWindowTokens',
  'maxOutputTokens',
  'endpointId',
  'allowLoopback',
  'apiKey',
];

function assertKnownConfigKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      throw configFieldError(
        prefix === '' ? key : `${prefix}.${key}`,
        `含未知字段 ${prefix === '' ? key : `${prefix}.${key}`}（拼写错误或已退役，改掉或删掉再保存）`,
      );
    }
  }
}

type GuiConfigCommon = {
  readonly dataRoot: string;
  readonly allowRoots: readonly string[];
  readonly hostIntegrity: IntegrityLevel;
  readonly model: GuiModelOptions;
  readonly modelTimeoutMs: number;
  readonly foreground: boolean;
};

/** Fields shared by window and work runs; `work` never needs a game profile. */
function parseGuiConfigCommon(raw: Record<string, unknown>, dataRoot: string): GuiConfigCommon {
  const base = dataRoot;
  const allowRoots = optionalStringArray(raw, 'allowRoots').map((root) => {
    // 空字符串按相对路径解析会静默变成数据根，等于悄悄放宽允许范围，必须拒绝。
    if (root.trim().length === 0) {
      throw configFieldError('allowRoots', 'allowRoots 不能含空字符串');
    }
    return resolveFrom(base, root.trim());
  });

  const hostIntegrityRaw = optionalString(raw, 'hostIntegrity') ?? 'medium';
  const hostIntegrity = INTEGRITY_LEVELS.find((level) => level === hostIntegrityRaw);
  if (hostIntegrity === undefined) {
    throw configFieldError(
      'hostIntegrity',
      `hostIntegrity 必须是 ${INTEGRITY_LEVELS.join('|')} 之一`,
    );
  }

  const modelRaw = raw.model;
  if (modelRaw !== undefined && !isRecord(modelRaw)) {
    throw configFieldError('model', 'model 必须是对象');
  }
  const modelSource = isRecord(modelRaw) ? modelRaw : {};
  assertKnownConfigKeys(modelSource, RUNTIME_MODEL_KEYS, 'model');
  const optionalPositive = (
    key: 'contextWindowTokens' | 'maxOutputTokens',
  ): { [K in typeof key]?: number } => {
    const value = modelSource[key];
    if (value === undefined) return {};
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw configFieldError(`model.${key}`, `model.${key} 必须是正整数`);
    }
    return { [key]: value } as { [K in typeof key]?: number };
  };
  const baseUrlText = optionalString(modelSource, 'baseUrl');
  const endpoint = baseUrlText === undefined ? undefined : checkDiscoveryBaseUrl(baseUrlText);
  if (endpoint?.ok === false) throw configFieldError('model.baseUrl', endpoint.message);
  const modelId = optionalString(modelSource, 'modelId');
  const apiKeyFile = optionalString(modelSource, 'apiKeyFile');
  const model: GuiModelOptions = {
    ...(endpoint === undefined ? {} : { baseUrl: endpoint.normalized }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(apiKeyFile === undefined ? {} : { apiKeyFile: resolveFrom(base, apiKeyFile) }),
    ...optionalPositive('contextWindowTokens'),
    ...optionalPositive('maxOutputTokens'),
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

  if (raw.foreground !== undefined && typeof raw.foreground !== 'boolean') {
    throw configFieldError('foreground', 'foreground 必须是布尔值（true/false）');
  }
  return {
    dataRoot,
    allowRoots: allowRoots.length > 0 ? allowRoots : [dataRoot],
    hostIntegrity,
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
  assertKnownConfigKeys(raw, RUNTIME_CONFIG_KEYS, '');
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
    throw new CapyAgentError(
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
 * `work` 不需要 executable、游戏档案或目标断言。配置文件存在时只校验 work 使用的字段。
 */
export type GuiWorkConfig = GuiConfigCommon;

export async function loadGuiWorkConfig(dataRoot: string): Promise<GuiWorkConfig> {
  let text: string;
  try {
    text = await readFile(path.join(dataRoot, RUNTIME_CONFIG_FILE), 'utf8');
  } catch (cause) {
    if (isErrnoCode(cause, 'ENOENT')) {
      return parseGuiConfigCommon({}, dataRoot);
    }
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '读取 gui-runtime.json 失败', {
      cause,
      detail: '<root>',
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'gui-runtime.json 不是合法 JSON', {
      cause,
      detail: '<root>',
    });
  }
  if (!isRecord(raw)) throw configFieldError('<root>', '必须是对象');
  // 与窗口配置同一文件格式：未知字段同样拒绝，不能因为 work 不用就放过拼写错误。
  assertKnownConfigKeys(raw, RUNTIME_CONFIG_KEYS, '');
  return parseGuiConfigCommon(raw, dataRoot);
}

/** 读文件并委托 `parseGuiRuntimeConfig`；缺文件保留可操作的「未接线」文案。 */
export async function loadGuiRuntimeConfig(dataRoot: string): Promise<GuiRuntimeConfig> {
  const file = path.join(dataRoot, RUNTIME_CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    // 只有真缺文件才是「未接线」；权限/IO 错误误报成缺文件会把人带偏去重填配置。
    if (!isErrnoCode(cause, 'ENOENT')) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '读取 gui-runtime.json 失败', {
        cause,
        detail: '<root>',
      });
    }
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      '未接线：缺少 gui-runtime.json。请在标题栏「运行配置」中填写 executable、gameProfilePath 与目标断言，详见 docs/GUI-RUNTIME.md。',
      { cause, detail: 'unwired' },
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'gui-runtime.json 不是合法 JSON', {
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
  const probeDir = await mkdtemp(path.join(resolved, '.capyagent-probe-')).catch(() => undefined);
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
  model: GuiModelOptions;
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
    modelTimeoutMs: config.modelTimeoutMs,
    ...(config.settleMs === undefined ? {} : { settleMs: config.settleMs }),
    foreground: config.foreground,
  };
}

/** Keep validated settings, preserving any user-supplied relative paths on disk. */
function runtimeConfigDocumentForSave(
  raw: Record<string, unknown>,
  parsed: GuiRuntimeConfig,
): Record<string, unknown> {
  const { baseUrl, modelId, apiKeyFile, contextWindowTokens, maxOutputTokens } = parsed.model;
  const rawModel = isRecord(raw.model) ? raw.model : undefined;
  return {
    executable: raw.executable,
    gameProfilePath: raw.gameProfilePath,
    goalAssertions: parsed.goalAssertions,
    ...(raw.executableArgs === undefined ? {} : { executableArgs: parsed.executableArgs }),
    ...(raw.allowRoots === undefined ? {} : { allowRoots: raw.allowRoots }),
    ...(raw.hostIntegrity === undefined ? {} : { hostIntegrity: parsed.hostIntegrity }),
    ...(raw.recognizer === undefined ? {} : { recognizer: parsed.recognizer }),
    ...(raw.taskGoalType === undefined ? {} : { taskGoalType: parsed.taskGoalType }),
    ...(raw.modelTimeoutMs === undefined ? {} : { modelTimeoutMs: parsed.modelTimeoutMs }),
    ...(parsed.settleMs === undefined ? {} : { settleMs: parsed.settleMs }),
    ...(raw.foreground === undefined ? {} : { foreground: parsed.foreground }),
    ...(rawModel === undefined
      ? {}
      : {
          model: {
            ...(baseUrl === undefined ? {} : { baseUrl }),
            ...(modelId === undefined ? {} : { modelId }),
            ...(apiKeyFile === undefined ? {} : { apiKeyFile: rawModel.apiKeyFile }),
            ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          },
        }),
  };
}

/** 资产库摘要 → IPC 视图（`assetId` 字段名与 `asset:get` 请求一致）。 */
function assetSummaryOf(
  asset: StoredAssetSummary,
): InvokeResponseOf<'capyagent:asset:list'>[number] {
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
  /** work only: chosen folder; restore rebuilds the workspace context from it. */
  workspaceRoot?: string;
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
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, '会话记录文件结构不合法');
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
      throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, '会话记录条目结构不合法');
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
  private readonly promptPending = new Map<
    string,
    { runId: string; stepId: string; resolve: (decision: EffectDecision) => void }
  >();
  private readonly stepByAuthId = new Map<string, string>();
  private readonly receipts = new Map<string, AuthReceipt>();
  private readonly emitted = new Set<string>();
  private readonly exact: EffectAuthorizationGate;

  constructor(
    private readonly deps: {
      runId: string;
      workflowVersion: string | undefined;
      emit: (event: RunEvent) => boolean;
      state: () => RunState | undefined;
      now: () => string;
      clock: Clock;
      mode: PolicyMode;
      scope: Scope;
      rules: EffectRuleStore;
      recheck?: ((effect: Effect) => boolean) | undefined;
      onRuleCreated?: (() => void) | undefined;
      onStop?: (() => void) | undefined;
    },
  ) {
    this.exact = new EffectAuthorizationGate({
      clock: deps.clock,
      mode: deps.mode,
      scope: deps.scope,
      rules: deps.rules,
      ...(deps.recheck === undefined ? {} : { recheck: deps.recheck }),
      ...(deps.onRuleCreated === undefined ? {} : { onRuleCreated: deps.onRuleCreated }),
      ...(deps.onStop === undefined ? {} : { onStop: deps.onStop }),
      onPrompt: (prompt: AuthorizationPrompt, _signal, effect) => {
        this.stepByAuthId.set(prompt.authId, effect?.stepId ?? '');
        this.emitted.add(prompt.authId);
        const emitted = this.deps.emit({
          runId: prompt.requester.runId,
          stepId: effect?.stepId ?? '',
          state: this.deps.state() ?? 'AwaitingAuthorization',
          timestamp: this.deps.now(),
          type: 'authorization.required',
          authId: prompt.authId,
          actionDigest: effect?.normalizedArgsHash ?? prompt.effectId,
          sideEffect: prompt.risk,
          prompt,
          ...(this.deps.workflowVersion === undefined
            ? {}
            : { workflowVersion: this.deps.workflowVersion }),
        });
        if (!emitted) {
          throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '授权事件未送达', {
            detail: 'event_rejected',
          });
        }
      },
      confirm: async (prompt, signal) => {
        const deferred = Promise.withResolvers<EffectDecision>();
        this.promptPending.set(prompt.authId, {
          runId: prompt.requester.runId,
          stepId: this.stepByAuthId.get(prompt.authId) ?? '',
          resolve: deferred.resolve,
        });
        const onAbort = (): void => {
          this.promptPending.delete(prompt.authId);
          deferred.resolve('deny');
        };
        if (signal.aborted) deferred.resolve('deny');
        else signal.addEventListener('abort', onAbort, { once: true });
        try {
          return await deferred.promise;
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
    });
  }

  get scopeRev(): number {
    return this.exact.scopeRev;
  }

  async authorizeEffect(effect: Effect, signal: AbortSignal): Promise<AuthorizationDecision> {
    return await this.exact.authorizeEffect(effect, signal);
  }

  consumeEffect(grantId: string, effect: Effect): void {
    this.exact.consumeEffect(grantId, effect);
  }

  /** PlanModeController adapter over the same exact-effect gate (single source of grants). */
  planAuthorization(): PlanAuthorizationPort {
    return {
      authorize: (effect, signal) => this.exact.service.authorize(effect, signal),
      consume: (grantId, effect) => this.exact.service.consume(grantId, effect),
      setPlanMode: (enabled) => this.exact.service.setPlanMode(enabled),
    };
  }

  setMode(mode: PolicyMode): void {
    this.exact.service.setMode(mode);
  }

  revokeAll(): void {
    this.exact.service.revokeAll();
  }

  /** Legacy step-level path kept for old executors and tests. */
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
    return this.emitted.has(authId) || this.exact.owns(authId);
  }

  respond(input: InvokeRequestOf<'capyagent:auth:respond'>): AuthReceipt {
    const parsed = authorizationDecisionSchema.parse(input);
    const existing = this.receipts.get(parsed.authId);
    if (existing !== undefined) return existing;

    const prompt = this.promptPending.get(parsed.authId);
    const legacy = this.pending.get(parsed.authId);
    if (prompt === undefined && legacy === undefined) {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '授权已失效或不存在', {
        detail: 'dangerous_step_unconfirmed',
      });
    }
    const entry = prompt ?? legacy!;
    if (parsed.scope.runId !== entry.runId || parsed.scope.stepId !== entry.stepId) {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '授权范围与待确认步骤不匹配');
    }
    if (prompt !== undefined) {
      this.promptPending.delete(parsed.authId);
      this.stepByAuthId.delete(parsed.authId);
      prompt.resolve(parsed.decision);
    } else {
      this.pending.delete(parsed.authId);
      legacy!.resolve(parsed.decision === 'approve_once');
    }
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
    for (const [authId, entry] of this.promptPending) {
      this.promptPending.delete(authId);
      this.stepByAuthId.delete(authId);
      entry.resolve('deny');
    }
    this.exact.service.stop();
  }

  hasPending(): boolean {
    return this.pending.size > 0 || this.promptPending.size > 0;
  }
}

/* ------------------------------------------------------------------ run ports */

/** 默认执行器：真实组合根。测试可注入替身，但服务层语义不变。 */
export type GuiRunExecutorArgs = {
  readonly guiWindow?: WorkRunConfig['guiWindow'];
  readonly runId: string;
  readonly sessionId: string;
  readonly mode: RunMode;
  readonly goalText: string;
  readonly taskGoalType: string;
  readonly goalAssertions: readonly Assertion[];
  readonly config: GuiRuntimeConfig | GuiWorkConfig;
  /** Committed endpoint, model selection and credential scope for this run. */
  readonly modelSnapshot?: AuthorityRunConfig;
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
  /** 从 checkpoint 重建（Issue #40）；组合根据此重新观察并延续用量统计。 */
  readonly resume?: RunCheckpoint;
  /** Plan mode gate for this run, when started in plan mode. */
  readonly planMode?: PlanModeController;
  /** MCP/plugin invocation facade for this run. */
  readonly pluginHost?: Pick<PluginHost, 'invokePlugin'>;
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
    if (
      !(error instanceof CapyAgentError) ||
      error.code !== ERROR.DEVICE_RECOGNITION_MODEL_MISSING
    ) {
      throw error;
    }
    const dir = summary.ocrModelDir ?? '(未知目录)';
    const hint =
      summary.ocrUnavailableMessage === undefined ? '' : `；${summary.ocrUnavailableMessage}`;
    throw new CapyAgentError(
      ERROR.DEVICE_RECOGNITION_MODEL_MISSING,
      `OCR 模型缺失：${dir}${hint}`,
      {
        cause: error,
        ...(error.detail === undefined ? {} : { detail: error.detail }),
      },
    );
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
    const snapshot = args.modelSnapshot === undefined ? {} : { snapshot: args.modelSnapshot };
    const model = args.modelSnapshot === undefined ? args.config.model : {};
    if (args.mode === 'work') {
      const workspace = args.workspace;
      if (workspace === undefined) {
        throw new CapyAgentError(ERROR.IPC_INTERNAL_ERROR, 'work 运行缺少工作区上下文');
      }
      const created = await createWork({
        guiRun: { runId: args.runId, signal: args.signal },
        dataRoot: args.config.dataRoot,
        allowRoots: [...workspace.allowedRoots],
        allowedExecutables: [],
        model,
        ...snapshot,
        events: args.events,
        clock: args.clock,
        unattended: false,
        foreground: args.config.foreground,
        authorization: args.authorization,
      });
      try {
        const outcome = await runWork({
          config: {
            dataRoot: args.config.dataRoot,
            guiWindow: args.guiWindow ?? {},
            workspaceRoot: workspace.root,
            allowedRoots: [...workspace.allowedRoots],
            goal: args.goalText,
            sessionId: args.sessionId,
            runId: args.runId,
            ...snapshot,
            modelProfileId: created.ports.model.profile.id,
            modelTimeoutMs: args.config.modelTimeoutMs,
            ...(args.history === undefined ? {} : { history: args.history }),
          },
          ports: created.ports,
          signal: args.signal,
          ...(args.control === undefined ? {} : { control: args.control }),
          ...(args.planMode === undefined ? {} : { planMode: args.planMode }),
          ...(args.pluginHost === undefined ? {} : { pluginHost: args.pluginHost }),
        });
        return { result: outcome.result, tracePath: outcome.tracePath };
      } finally {
        await created.close?.();
      }
    }

    const windowConfig = args.config;
    if (!('executable' in windowConfig)) {
      throw new CapyAgentError(ERROR.IPC_INTERNAL_ERROR, '窗口运行缺少 gui-runtime.json 配置');
    }
    const ports = await createPorts({
      dataRoot: windowConfig.dataRoot,
      allowRoots: windowConfig.allowRoots,
      executable: windowConfig.executable,
      model,
      ...snapshot,
      skipModel: args.rerun !== undefined,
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
        ...snapshot,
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
        ...(args.planMode === undefined ? {} : { planMode: args.planMode }),
        ...(args.pluginHost === undefined ? {} : { pluginHost: args.pluginHost }),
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

type ModelVerification = {
  readonly baseUrl: string;
  readonly revision: number;
  readonly modelIds: Set<string>;
};

function modelBaseUrlOrThrow(baseUrl: string): string {
  const checked = checkDiscoveryBaseUrl(baseUrl);
  if (!checked.ok) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, checked.message, {
      detail: checked.code,
    });
  }
  return checked.normalized;
}

function discoveryResponseOf(discovery: Discovery): InvokeResponseOf<'capyagent:model:discover'> {
  const response: InvokeResponseOf<'capyagent:model:discover'> = {
    revision: discovery.revision,
    status: discovery.status,
    models: discovery.models as unknown as InvokeResponseOf<'capyagent:model:discover'>['models'],
    requestId: discovery.requestId,
    path: discovery.path,
    reasons: [...discovery.reasons],
    catalogReadable: discovery.catalogReadable,
    at: discovery.at,
  };
  return {
    ...response,
    ...(discovery.recommendedId === undefined ? {} : { recommendedId: discovery.recommendedId }),
    ...(discovery.errorCode === undefined ? {} : { errorCode: discovery.errorCode }),
    ...(discovery.message === undefined ? {} : { message: discovery.message }),
    ...(discovery.actions === undefined ? {} : { actions: [...discovery.actions] }),
    ...(discovery.usable === undefined ? {} : { usable: discovery.usable }),
    ...(discovery.requestedModelId === undefined
      ? {}
      : { requestedModelId: discovery.requestedModelId }),
    ...(discovery.probe === undefined
      ? {}
      : {
          probe:
            discovery.probe as unknown as InvokeResponseOf<'capyagent:model:discover'>['probe'],
        }),
  };
}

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
  /** 复跑时存在：请求的 goal/断言来自 Workflow，执行体走 replay。 */
  readonly rerun?: { readonly workflow: Workflow; readonly workflowRef: WorkflowRef };
  /** 从 checkpoint 重建时存在；执行器据此续接账本与用量统计。 */
  readonly resume?: RunCheckpoint;
  /** Plan mode controller for this run, when started with planMode. */
  readonly planMode?: PlanModeController;
  /** Run-start ConfigAuthority snapshot (never serialized to model or persisted). */
  readonly modelSnapshot?: AuthorityRunConfig;
  readonly gate: GuiAuthorizationGate;
  readonly controller: RunController;
  readonly stopActions: (() => void)[];
  reply?: string;
  endStepId?: string;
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
  /** 测试注入 T03 配置权威；缺省用 CredentialVault + ConfigAuthority 懒创建。 */
  readonly authority?: ConfigAuthority;
  /** 测试注入凭据库；缺省按平台 keyring 创建，失败不回退明文。 */
  readonly vault?: CredentialVault;
  /** 已审核的插件 manifest 列表（主机侧存储加载）；缺省读 `<dataRoot>/plugin-manifests.json`。 */
  readonly pluginManifests?: readonly PluginManifest[];
  /** 测试注入插件宿主（真实 MCP 传输）；缺省由服务按 dataRoot 创建。 */
  readonly pluginHost?: PluginHost;
  /** 测试注入插件传输；仅在未注入 pluginHost 时使用。 */
  readonly pluginTransport?: McpTransport;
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
  | { readonly ok: true; readonly receipt: InvokeResponseOf<'capyagent:record:stop'> }
  | { readonly ok: false; readonly error: unknown };

type ActiveRecording = {
  readonly recordingId: string;
  readonly tracePath: string;
  /** `record()` 起来后交回的停止入口；钩子没起来时以 `record()` 的失败兑现。 */
  readonly stopControl: Promise<{ stop(): Promise<void> }>;
  readonly done: Promise<RecordingResult>;
  stopping: Promise<InvokeResponseOf<'capyagent:record:stop'>> | undefined;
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

/* ------------------------------------------------------- plugin disclosure */

function toDisclosureView(disclosure: PluginDisclosure): PluginDisclosureView {
  return {
    serverId: disclosure.serverId,
    version: disclosure.version,
    manifestHash: disclosure.manifestHash,
    reviewedBy: disclosure.reviewedBy,
    reviewedAt: disclosure.reviewedAt,
    dataDestinations: [...disclosure.dataDestinations],
    possiblePowers: [...disclosure.possiblePowers],
    serverEffects: [...disclosure.serverEffects],
    effectCeilings: disclosure.effectCeilings.map((ceiling) => ({
      capability: ceiling.capability,
      maxRisk: ceiling.maxRisk,
      description: ceiling.description,
      ...(ceiling.dataDestination === undefined
        ? {}
        : { dataDestination: ceiling.dataDestination }),
    })),
    toolId: disclosure.toolId,
    toolName: disclosure.toolName,
    declaredEffects: disclosure.declaredEffects.map((effect) => ({
      capability: effect.capability,
      risk: effect.risk,
      ...(effect.dataDestination === undefined ? {} : { dataDestination: effect.dataDestination }),
    })),
    requiredRisk: disclosure.requiredRisk,
    unknownEffect: disclosure.unknownEffect,
    enforcement: disclosure.enforcement,
    sandboxEnforced: disclosure.sandboxEnforced,
    note: disclosure.note,
  };
}

function serverDisclosureOf(
  manifest: PluginManifest,
  view: ServerView,
  registry: ToolRegistry,
  host: PluginHost,
): InvokeResponseOf<'capyagent:plugin:disclosure'> {
  const descriptors = registry.listPluginTools(manifest.serverId);
  const tools = [];
  for (const descriptor of descriptors) {
    const one = host.disclosureFor(descriptor.serverId, descriptor.toolId);
    if (one !== undefined) tools.push(one);
  }
  return {
    serverId: manifest.serverId,
    version: manifest.version,
    manifestHash: manifest.manifestHash,
    reviewedBy: manifest.reviewedBy,
    reviewedAt: manifest.reviewedAt,
    dataDestinations: [...manifest.dataDestinations],
    possiblePowers: [...manifest.possiblePowers],
    serverEffects: [...manifest.serverEffects],
    effectCeilings: manifest.effectCeilings.map((ceiling) => ({
      capability: ceiling.capability,
      maxRisk: ceiling.maxRisk,
      description: ceiling.description,
      ...(ceiling.dataDestination === undefined
        ? {}
        : { dataDestination: ceiling.dataDestination }),
    })),
    tools: tools.map((one) => ({
      toolId: one.toolId,
      toolName: one.toolName,
      declaredEffects: one.declaredEffects.map((effect) => ({
        capability: effect.capability,
        risk: effect.risk,
        ...(effect.dataDestination === undefined
          ? {}
          : { dataDestination: effect.dataDestination }),
      })),
      requiredRisk: one.requiredRisk,
      unknownEffect: one.unknownEffect,
    })),
    ...pluginIsolation(manifest, view),
  };
}

export class RealGuiService implements GuiService {
  private readonly sink: EventSink;
  private readonly dataRoot: string;
  private readonly clock: Clock;
  private readonly executor: GuiRunExecutor;
  private readonly planControllers: PlanModeController[] = [];
  private readonly broker: RunEventBroker;
  private readonly sessionsFile: string;
  private readonly assetStore: AssetStore;
  private readonly candidateStore: CandidateStore;
  private readonly settingsStore: SettingsStore;
  private readonly policyRules: EffectRuleStore;
  private policyMode: PolicyMode = 'ask';
  private policyLoadPromise: Promise<void> | undefined;
  private policyWriteChain: Promise<void> = Promise.resolve();
  private readonly logReader: LocalLogReader;
  /** T21/T22: shared registry, MCP transport, reviewed-manifest host and plugin store. */
  private readonly pluginRegistry: ToolRegistry;
  private readonly pluginTransport: McpTransport;
  private readonly pluginHost: PluginHost;
  private readonly pluginStorePath: string;
  private readonly pluginManifestsPath: string;
  private pluginStoreLoaded: Promise<void> | undefined;
  private pluginStoreServers: ServerSpec[] = [];
  private pluginWriteChain: Promise<void> = Promise.resolve();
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
  private starting: Promise<unknown> | undefined;
  private closing = false;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly activeRuns = new Map<string, ActiveRun>();
  // Main-process evidence and display metadata only; run-owned leases and approvals are not retained.
  private readonly workWindows = new Map<
    string,
    {
      identity: GuiWindowIdentity;
      binding: NonNullable<CapabilitySnapshot['binding']>;
    }
  >();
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
  private binding: InvokeResponseOf<'capyagent:capability:get'>['binding'];
  private lastProbe: InvokeResponseOf<'capyagent:capability:get'>['probe'];
  private lastCapabilityError: InvokeResponseOf<'capyagent:capability:get'>['lastError'];
  /** 最近错误的来源：设备加载错误在设备恢复后清除，探测错误保留到下一次探测成功。 */
  private lastCapabilityErrorSource: 'device' | 'probe' | 'config' | undefined;
  private runSequence = 0;
  private readonly recordingSeams: GuiRecordingSeams;
  private readonly injectedAuthority: ConfigAuthority | undefined;
  private readonly injectedVault: CredentialVault | undefined;
  private authorityPromise: Promise<ConfigAuthority> | undefined;
  private readonly modelDiscoveryControllers = new Map<string | undefined, AbortController>();
  private readonly modelVerifications = new Map<string | undefined, ModelVerification>();
  private readonly modelSenders = new Set<string>();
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
    this.injectedAuthority = options.authority;
    this.injectedVault = options.vault;
    this.sessionsFile = path.join(this.dataRoot, 'gui', 'sessions.json');
    this.assetStore = new AssetStore(this.dataRoot);
    this.candidateStore = new CandidateStore(this.dataRoot, { clock: this.clock });
    this.settingsStore = new SettingsStore(this.dataRoot, { clock: this.clock, actor: 'gui' });
    this.policyRules = new EffectRuleStore();
    this.logReader = new LocalLogReader(this.dataRoot);
    this.pluginStorePath = path.join(this.dataRoot, 'plugins.json');
    this.pluginManifestsPath = path.join(this.dataRoot, 'plugin-manifests.json');
    this.pluginRegistry = new ToolRegistry();
    this.pluginTransport =
      options.pluginTransport ??
      new McpTransport({ registry: this.pluginRegistry, clock: this.clock });
    this.pluginHost =
      options.pluginHost ??
      new PluginHost({
        registry: this.pluginRegistry,
        transport: this.pluginTransport,
        // Every plugin effect is authorized against the active GUI run's exact
        // gate, so it shares that run's policy mode, scope, rules and prompt.
        authorization: {
          authorizeEffect: async (effect, signal) => {
            const active = this.activeRuns.get(effect.runId);
            if (active === undefined) {
              return {
                authId: `auth-${effect.id}`,
                granted: false,
                reason: 'no_active_run',
              };
            }
            return await active.gate.authorizeEffect(effect, signal);
          },
          consumeEffect: (grantId, effect) => {
            const active = this.activeRuns.get(effect.runId);
            if (active === undefined) {
              throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '插件运行已结束', {
                detail: 'no_active_run',
              });
            }
            active.gate.consumeEffect(grantId, effect);
          },
        },
        artifacts: new FileArtifactStore(this.dataRoot),
        clock: this.clock,
        ...(options.pluginManifests === undefined ? {} : { manifests: options.pluginManifests }),
        onLifecycle: (record) => this.recordPluginLifecycle(record),
      });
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
          // 绑定 Workflow 的定时任务按 rerun 触发：goal 与断言来自 Workflow，
          // 执行体是确定性回放，不经过模型；绝不能在触发时退回 explore，让模型把
          // 已发布的流程重新探索一遍。危险步骤在加载时已由调度核心拦截；这里在
          // 启动前再解析一次，覆盖「加载时解析失败、触发时又能解析」的空步骤窗口。
          const request = args.request;
          const ref = request.mode === 'rerun' ? request.workflowRef : undefined;
          if (ref !== undefined) {
            const workflow = await this.resolveWorkflow(ref);
            const violation = findUnattendedViolation(workflow.steps);
            if (violation !== undefined) {
              throw new CapyAgentError(
                ERROR.AUTHORIZATION_REQUIRED,
                `定时任务未启动：${violation}`,
                {
                  detail: 'dangerous_step_unconfirmed',
                },
              );
            }
          }
          return this.beginRun({
            text: request.goal.text,
            mode: request.mode === 'rerun' ? 'rerun' : 'explore',
            ...(ref === undefined ? {} : { workflowRef: ref }),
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

  async listSessions(): Promise<InvokeResponseOf<'capyagent:session:list'>> {
    const sessions = await this.loadSessions();
    const summaries = sessions.map((session) => this.summaryOf(session));
    const known = new Set(summaries.map((entry) => entry.sessionId));
    // Work rounds live in `work/sessions.json`; merge them through the shared
    // stored-session lister so restart shows both sources in one list.
    for (const row of await listStoredSessions({ dataRoot: this.dataRoot })) {
      if (row.source !== 'work' || known.has(row.sessionId)) continue;
      if (row.title === undefined || row.updatedAt === undefined) continue;
      summaries.push({
        sessionId: row.sessionId,
        title: row.title,
        mode: 'work',
        updatedAt: row.updatedAt,
      });
      known.add(row.sessionId);
    }
    return summaries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async openSession(payload: InvokeRequestOf<'capyagent:session:open'>): Promise<SessionView> {
    const session = (await this.loadSessions()).find(
      (entry) => entry.sessionId === payload.sessionId,
    );
    if (session === undefined) {
      const work = await new WorkSessionStore(this.dataRoot).load(payload.sessionId);
      if (work === undefined) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `会话不存在：${payload.sessionId}`);
      }
      return this.openWorkSessionView(work);
    }
    return this.openStoredSessionView(session);
  }

  async resumeSession(
    payload: InvokeRequestOf<'capyagent:session:resume'>,
  ): Promise<InvokeResponseOf<'capyagent:session:resume'>> {
    return this.restoreView(payload.sessionId, payload.runId);
  }

  /** T16 authoritative restore view for GUI/Work sessions; read-only and side-effect free. */
  private async restoreView(
    sessionId: string,
    runId: string,
  ): Promise<InvokeResponseOf<'capyagent:session:resume'>> {
    const context = await this.restoreContextOf(sessionId, runId);
    const view = await restoreSession(sessionId, runId, {
      dataRoot: this.dataRoot,
      clock: this.clock,
      ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
      ...(context.probe === undefined ? {} : { probe: context.probe }),
    });
    return resumeViewSchema.parse(view);
  }

  /** Work runs rebuild their workspace digest from the persisted chosen folder, then re-probe. */
  private async restoreContextOf(
    sessionId: string,
    runId: string,
  ): Promise<{
    workspace?: WorkspaceContext;
    probe?: { run(args: { workspace: WorkspaceContext; signal: AbortSignal }): Promise<void> };
  }> {
    const active = this.activeRuns.get(runId);
    let workspaceRoot = active?.sessionId === sessionId ? active.workspace?.root : undefined;
    if (workspaceRoot === undefined) {
      try {
        const sessions = await this.loadSessions();
        const session = sessions.find((entry) => entry.sessionId === sessionId);
        workspaceRoot = session?.runExtras[runId]?.workspaceRoot;
      } catch {
        return {};
      }
    }
    if (workspaceRoot === undefined) return {};
    const workspace = workspaceContextSchema.parse({
      root: workspaceRoot,
      cwd: workspaceRoot,
      allowedRoots: [workspaceRoot],
    });
    return {
      workspace,
      probe: {
        run: async ({ workspace: target, signal }) => {
          if (signal.aborted) throw signal.reason;
          for (const root of target.allowedRoots) {
            const checked = await checkWorkspacePath(root);
            if (!checked.ok || checked.path !== root) {
              throw new CapyAgentError(
                ERROR.ENVIRONMENT_UNSUPPORTED,
                `工作区不可用：${checked.reason ?? 'unknown'}`,
                { detail: 'workspace_unavailable' },
              );
            }
          }
          if (signal.aborted) throw signal.reason;
        },
      },
    };
  }

  private async openStoredSessionView(session: StoredSession): Promise<SessionView> {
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
        // 已完成运行：只读重建所需的终止信息与最终用量随摘要返回（Issue #82）。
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
        return {
          ...run,
          recovery: await this.recoveryOf(session.sessionId, run.runId, run.mode),
        };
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

  private async openWorkSessionView(session: WorkSession): Promise<SessionView> {
    const active = [...this.activeRuns.values()].find(
      (entry) => entry.sessionId === session.sessionId,
    );
    const activeRun = active === undefined ? undefined : this.liveSnapshotOf(active);
    const items: ConversationItem[] = session.items.map((item) =>
      conversationItemSchema.parse(item.kind === 'user_goal' ? { ...item, mode: 'work' } : item),
    );
    const runs = await Promise.all(
      session.runs.map(async (run) => {
        const extras = session.runExtras[run.runId];
        const base = {
          runId: run.runId,
          mode: 'work' as const,
          startedAt: run.startedAt,
          ...(run.terminal === undefined ? {} : { terminal: run.terminal }),
        };
        if (
          run.terminal !== undefined ||
          extras?.terminated !== undefined ||
          run.runId === active?.runId
        ) {
          return base;
        }
        return {
          ...base,
          recovery: await this.recoveryOf(session.sessionId, run.runId, 'work'),
        };
      }),
    );
    const lastRun = runs.at(-1);
    return {
      session: {
        sessionId: session.sessionId,
        title: session.title.length > 0 ? session.title : session.sessionId,
        mode: 'work',
        ...(lastRun === undefined
          ? {}
          : {
              lastRun: {
                runId: lastRun.runId,
                ...(lastRun.terminal === undefined ? {} : { terminal: lastRun.terminal }),
                at: lastRun.startedAt,
              },
            }),
        updatedAt: session.updatedAt,
      },
      items,
      runs,
      candidates: await this.candidateViews(),
      ...(activeRun === undefined ? {} : { activeRun }),
    };
  }

  /** 只读恢复分类，为重启后的运行卡给出可重建状态；损坏不影响会话打开。 */
  private async recoveryOf(
    sessionId: string,
    runId: string,
    mode: SessionRecordRun['mode'],
  ): Promise<RunRecovery> {
    let view: InvokeResponseOf<'capyagent:session:resume'>;
    try {
      view = await this.restoreView(sessionId, runId);
    } catch {
      return { available: false, pendingSideEffects: [], blockedReason: 'checkpoint_invalid' };
    }
    const resumedFrom = view.resumedFrom ?? view.checkpoint?.traceSeq;
    const base = {
      ...(resumedFrom === undefined ? {} : { resumedFrom }),
      ...(view.workflowRef === undefined ? {} : { workflowRef: view.workflowRef }),
      pendingSideEffects: [...view.pendingSideEffects],
    };
    if (view.status === 'ready') {
      if (mode !== 'explore' && mode !== 'rerun') {
        return { ...base, available: false, blockedReason: 'mode_unwired' };
      }
      return { ...base, available: true };
    }
    if (view.status === 'terminal') {
      return { available: false, pendingSideEffects: [], blockedReason: 'checkpoint_missing' };
    }
    if (view.status === 'missing') {
      return { ...base, available: false, blockedReason: 'checkpoint_missing' };
    }
    if (view.pendingSideEffects.length > 0 || view.blockedReason === 'pending_side_effect') {
      return { ...base, available: false, blockedReason: 'pending_side_effect' };
    }
    if (view.blockedReason === 'action_outcome_unknown' || view.pendingActions.length > 0) {
      return { ...base, available: false, blockedReason: 'pending_side_effect' };
    }
    if (
      view.blockedReason === 'checkpoint_missing' ||
      view.blockedReason === 'session_missing' ||
      view.blockedReason === 'run_missing'
    ) {
      return { ...base, available: false, blockedReason: 'checkpoint_missing' };
    }
    return { ...base, available: false, blockedReason: 'checkpoint_invalid' };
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
        ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
        ...(payload.planMode === undefined ? {} : { planMode: payload.planMode }),
      }),
    );
    return started.acceptance;
  }

  checkWorkspace(
    payload: InvokeRequestOf<'capyagent:workspace:check'>,
  ): Promise<WorkspaceCheckResponse> {
    return checkWorkspacePath(payload.path);
  }

  async chooseWorkspace(
    _payload: InvokeRequestOf<'capyagent:workspace:choose'>,
  ): Promise<InvokeResponseOf<'capyagent:workspace:choose'>> {
    const choose = this.chooseWorkspaceDialog;
    if (choose === undefined) return {};
    const chosen = await choose();
    return chosen === undefined ? {} : { path: chosen };
  }

  async choosePath(
    payload: InvokeRequestOf<'capyagent:path:choose'>,
  ): Promise<InvokeResponseOf<'capyagent:path:choose'>> {
    const choose = this.choosePathDialog;
    if (choose === undefined) return {};
    const chosen = await choose(payload.kind, payload.title);
    return chosen === undefined ? {} : { path: chosen };
  }

  /* -------------------------------------------------------------------- record */

  async startRecording(
    payload: InvokeRequestOf<'capyagent:record:start'>,
  ): Promise<InvokeResponseOf<'capyagent:record:start'>> {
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
    payload: InvokeRequestOf<'capyagent:record:stop'>,
  ): Promise<InvokeResponseOf<'capyagent:record:stop'>> {
    const entry = this.activeRecordings.get(payload.recordingId);
    if (entry !== undefined) {
      entry.stopping ??= this.finishRecording(entry);
      return entry.stopping;
    }
    const outcome = this.recordOutcomes.get(payload.recordingId);
    if (outcome === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `录制不存在或已结束：${payload.recordingId}`,
      );
    }
    if (!outcome.ok) throw outcome.error;
    return outcome.receipt;
  }

  /** 真实状态：只报主进程记得的录制，不推断磁盘上可能存在的文件。 */
  async recordingStatus(
    payload: InvokeRequestOf<'capyagent:record:status'>,
  ): Promise<InvokeResponseOf<'capyagent:record:status'>> {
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
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `已有录制进行中：${running.recordingId}，请先停止再开始新的录制`,
      );
    }
    const binding = this.rawBinding;
    if (binding === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        '尚未绑定窗口：请先选择目标窗口并绑定，再开始录制',
      );
    }
    const platform = this.recordingSeams.platform ?? process.platform;
    if (platform !== 'win32') {
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        `被动录制需要 Windows 低级钩子；当前平台是 ${platform}`,
        { detail: 'input_hook_unavailable' },
      );
    }

    const device = await this.deviceOrCreate();
    const capture = device.screenshot?.bind(device);
    if (capture === undefined) {
      throw new CapyAgentError(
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
      throw new CapyAgentError(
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

    if (this.closing) throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '应用正在退出');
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

  private finishRecording(
    entry: ActiveRecording,
  ): Promise<InvokeResponseOf<'capyagent:record:stop'>> {
    const finish = async (): Promise<InvokeResponseOf<'capyagent:record:stop'>> => {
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
   * 复跑的目标与断言都来自这一份 Workflow。
   */
  private async requireRerunWorkflow(
    ref: WorkflowRef | undefined,
  ): Promise<{ workflow: Workflow; workflowRef: WorkflowRef }> {
    if (ref === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '复跑缺少 workflowRef');
    }
    return { workflow: await this.resolveWorkflow(ref), workflowRef: ref };
  }

  /**
   * 目标运行与定时触发的共同入口：会话、运行卡、事件代理、授权门、运行锁与
   * `finishRun` 都在这里装配。调用方必须先通过 `startReserved` 取得启动名额。
   *
   * `mode='rerun'` 只换执行体（Workflow replay）与请求来源（Workflow 自身的
   * goal/断言），运行装配与 explore 完全共用。
   */
  private async beginRun(input: {
    readonly text: string;
    readonly mode: GoalSubmitRequest['mode'];
    readonly workflowRef?: WorkflowRef;
    readonly sessionId?: string;
    /** `work` only: the folder the user chose in the composer. */
    readonly workspaceRoot?: string;
    readonly runId?: string;
    /** 从该 checkpoint 重建；会话与运行记录必须已经存在（Issue #40）。 */
    readonly resume?: RunCheckpoint;
    /** Start in read-only plan mode with a visible draft. */
    readonly planMode?: boolean;
  }): Promise<{ acceptance: GoalAcceptance; done: Promise<LoopResult> }> {
    if (input.mode !== 'explore' && input.mode !== 'rerun' && input.mode !== 'work') {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        '未接线：仅 explore/rerun/work 进入运行循环；录制请用 record:start',
        { detail: 'unwired' },
      );
    }
    if (
      input.resume !== undefined &&
      (input.runId === undefined || input.sessionId === undefined)
    ) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        '从 checkpoint 重建需要原 runId 与 sessionId',
      );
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
    let modelSnapshot: AuthorityRunConfig | undefined;
    if (rerun === undefined) {
      const authority = await this.modelAuthority();
      const view = await authority.read();
      if (view.rev > 0 || view.hasKey) modelSnapshot = await authority.snapshot(view.rev);
    }
    const sequence = ++this.runSequence;
    const session: StoredSession =
      input.sessionId === undefined
        ? this.newSession(input.text, input.mode, sequence)
        : this.mustSessionIn(sessions, input.sessionId);

    // 未指定目录不等于授权应用数据根。只复用当前会话的子目录，不沿用上次手选的项目。
    let workspace: WorkspaceContext | undefined;
    if (input.mode === 'work') {
      let root = input.workspaceRoot;
      if (root === undefined) {
        assertSafeSegment(session.sessionId, 'sessionId');
        await mkdir(this.dataRoot, { recursive: true });
        root = path.join(await realpath(this.dataRoot), `work-${session.sessionId}`);
        await mkdir(root, { recursive: true, mode: 0o700 });
        if ((await realpath(root)) !== root) {
          throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '会话工作区指向其他目录');
        }
      }
      const checked = await checkWorkspacePath(root);
      if (
        !checked.ok ||
        checked.path === undefined ||
        ((input.workspaceRoot === undefined || input.resume !== undefined) && checked.path !== root)
      ) {
        throw new CapyAgentError(
          ERROR.ENVIRONMENT_UNSUPPORTED,
          `工作区不可用：${checked.reason ?? '路径已变更'}`,
          { detail: 'workspace_unavailable' },
        );
      }
      workspace = workspaceContextSchema.parse({
        root: checked.path,
        cwd: checked.path,
        allowedRoots: [checked.path],
      });
    }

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

    await this.ensurePolicyLoaded();
    this.broker.createRun(runId);
    const allowedRoots = workspace?.allowedRoots ?? config.allowRoots;
    let gate: GuiAuthorizationGate;
    gate = new GuiAuthorizationGate({
      runId,
      workflowVersion: rerun?.workflowRef.version,
      emit: (event) => this.emitRunEvent(gate, event),
      state: () => this.broker.lastState(runId),
      now: () => this.nowIso(),
      clock: this.clock,
      mode: this.policyMode,
      scope: defaultScopeForRoots(allowedRoots),
      rules: this.policyRules,
      recheck: (effect) => {
        const until = Date.parse(effect.expiresAt);
        if (!Number.isFinite(until) || this.clock.now() >= until) return false;
        if (
          effect.workspace !== undefined &&
          effect.workspace.trim().length > 0 &&
          allowedRoots.length > 0 &&
          !isPathInsideRoots(effect.workspace, allowedRoots)
        ) {
          return false;
        }
        return true;
      },
      onRuleCreated: () => {
        void this.persistPolicy().catch(() => undefined);
      },
      onStop: () => {
        this.activeRuns.get(runId)?.controller.cancel();
      },
    });
    let planMode: PlanModeController | undefined;
    let planId: string | undefined;
    if (input.planMode === true) {
      const raw = this.rawBinding;
      const target =
        raw === undefined
          ? null
          : {
              bindingId: raw.bindingId,
              hwndHex: raw.hwndHex,
              pid: raw.pid,
              ...(raw.processStartedAt === undefined
                ? {}
                : { processStartedAt: raw.processStartedAt }),
            };
      planMode = new PlanModeController({
        context: {
          sessionId: session.sessionId,
          target,
          scope: defaultScopeForRoots(allowedRoots, gate.scopeRev),
          configRev: modelSnapshot?.rev ?? 0,
        },
        clock: this.clock,
        authorization: gate.planAuthorization(),
        events: {
          emit: (event) => {
            void this.appendPlanEvent(event);
          },
        },
        confirmationIdFactory: () => `plan-confirm-${randomUUID()}`,
      });
      const draft = planMode.createDraft({
        goal: input.text,
        assumptions: [],
        steps: [
          {
            id: 'investigate',
            dependsOn: [],
            effects: [],
            verify: 'Read-only investigation reviewed before execution',
            rollback: 'No changes before execution',
          },
        ],
      });
      planId = draft.id;
      this.planControllers.push(planMode);
      await this.persistPlan(draft);
    }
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
        modelProfileId: 'gui-runtime',
      });
    } else {
      const window = windowConfig;
      if (window === undefined) {
        throw new CapyAgentError(ERROR.IPC_INTERNAL_ERROR, '窗口运行缺少 gui-runtime.json');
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
              modelProfileId: 'gui-runtime',
            })
          : buildRerunRequest({
              workflow: rerun.workflow,
              workflowRef: rerun.workflowRef,
              sessionId: session.sessionId,
              windowBindingId: 'gui-pending-binding',
              gameProfileRef: window.gameProfileRef,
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
      ...(modelSnapshot === undefined ? {} : { modelSnapshot }),
      ...(rerun === undefined ? {} : { rerun }),
      ...(input.resume === undefined ? {} : { resume: input.resume }),
      ...(planMode === undefined ? {} : { planMode }),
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
                ...(workspace === undefined ? {} : { workspaceRoot: workspace.root }),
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
                ...(workspace === undefined ? {} : { workspaceRoot: workspace.root }),
                resumedFrom: input.resume.traceSeq,
              },
            },
            lastRun: { runId, at: this.nowIso() },
            updatedAt: this.nowIso(),
          };
    await this.commitSession(updated);

    this.activeRuns.set(runId, active);
    try {
      await this.pluginHost.beginRun({
        runId,
        agentId: 'main',
        stepId: 'run-start',
        scopeRev: gate.scopeRev,
      });
    } catch {
      // Provider beginRun hook failures are surfaced by the hook outcome on
      // invocation; the run itself proceeds fail-closed at tool time.
    }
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
        ...(planId === undefined ? {} : { planId }),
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
      throw new CapyAgentError(ERROR.IPC_INTERNAL_ERROR, '运行上下文丢失');
    }
    const outcome = await this.executor({
      runId: args.runId,
      sessionId: active.sessionId,
      guiWindow: {
        previous: this.workWindows.get(active.sessionId)?.identity,
        update: (target) => {
          if (this.closing || this.activeRuns.get(args.runId) !== active) return;
          if (!target) {
            this.workWindows.delete(active.sessionId);
            return;
          }
          const { identity, binding } = target;
          this.workWindows.set(active.sessionId, {
            identity,
            binding: {
              windowTitle: binding.title,
              windowClass: binding.className,
              clientArea: binding.clientArea,
              dpi: binding.dpi,
              windowMode: binding.windowMode,
            },
          });
        },
      },
      mode: active.mode,
      goalText: active.goalText,
      taskGoalType:
        active.mode === 'work'
          ? 'work'
          : active.rerun === undefined
            ? (active.config as GuiRuntimeConfig).taskGoalType
            : 'workflow_rerun',
      goalAssertions: active.goalAssertions,
      config: active.config,
      ...(active.modelSnapshot === undefined ? {} : { modelSnapshot: active.modelSnapshot }),
      ...(active.workspace === undefined ? {} : { workspace: active.workspace }),
      ...(active.history === undefined ? {} : { history: active.history }),
      ...(active.rerun === undefined ? {} : { rerun: active.rerun }),
      ...(active.resume === undefined ? {} : { resume: active.resume }),
      ...(active.planMode === undefined ? {} : { planMode: active.planMode }),
      pluginHost: this.pluginHost,
      events: {
        emit: (event: RunEvent) => {
          // 执行器还可能在写报告、关闭设备时失败，不能先把卡片冻结为成功。
          if (event.type === 'run.ended') {
            active.endStepId = event.stepId;
            return;
          }
          if (active.mode === 'work' && event.type === 'decision.ready') {
            if (event.source === 'model' && event.action.kind === 'done') {
              active.reply = sanitizeSummaryText(redactSensitiveText(event.action.reason)).text;
            } else {
              delete active.reply;
            }
          }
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
    if (this.closing) throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '应用正在退出');
    if (this.starting || this.activeRuns.size > 0) {
      throw new CapyAgentError(ERROR.RUN_ALREADY_ACTIVE, '已有运行在进行，停止后才能启动新目标');
    }
    const starting = work().finally(() => {
      this.starting = undefined;
    });
    this.starting = starting;
    return starting;
  }

  async subscribeRun(
    payload: InvokeRequestOf<'capyagent:run:subscribe'>,
  ): Promise<InvokeResponseOf<'capyagent:run:subscribe'>> {
    if (!this.broker.hasRun(payload.runId)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已被清理');
    }
    return this.broker.subscribe(payload.runId, payload.fromSeq);
  }

  async runSnapshot(
    payload: InvokeRequestOf<'capyagent:run:snapshot'>,
  ): Promise<InvokeResponseOf<'capyagent:run:snapshot'>> {
    // 运行中：报告取循环最近一次发布的进度，事件水位/近期事件取代理，
    // 状态取事件流的最新值（进度只在安全点发布，事件更及时）。
    const active = this.activeRuns.get(payload.runId);
    if (active !== undefined) {
      const live = this.liveSnapshotOf(active);
      if (live === undefined) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          '运行尚未产生快照（绑定/探测阶段），请稍后再取',
        );
      }
      return live;
    }

    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在');
    }
    const extras = session.runExtras[payload.runId];
    if (extras === undefined || extras.terminated === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        '运行尚未结束，报告未生成（运行中请按事件流重建卡片）',
      );
    }
    if (!this.broker.hasRun(payload.runId)) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        '运行事件已超出内存窗口，无法重建快照',
      );
    }

    if (extras.terminated.tracePath === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行没有生成 Trace，无法生成报告');
    }

    const recent = this.broker.recent(payload.runId);
    const started = recent.find((entry) => entry.event.type === 'run.started');
    if (started === undefined || started.event.type !== 'run.started') {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '缺少 run.started，无法生成报告');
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
    payload: InvokeRequestOf<'capyagent:run:evidence'>,
  ): Promise<InvokeResponseOf<'capyagent:run:evidence'>> {
    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在');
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

  async stopRun(payload: InvokeRequestOf<'capyagent:run:stop'>): Promise<StopReceipt> {
    // 幂等先于回执生成：第二次 stop 必须返回第一次的时间戳与边界，不能换新值。
    const recorded = this.stopReceipts.get(payload.runId);
    if (recorded !== undefined) return recorded;

    const active = this.activeRuns.get(payload.runId);
    if (active === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已经停止');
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
    payload: InvokeRequestOf<'capyagent:run:correct'>,
  ): Promise<InvokeResponseOf<'capyagent:run:correct'>> {
    const active = await this.activeRunOrThrow(payload.runId);
    if (
      active.endStepId !== undefined ||
      active.stopReceipt ||
      terminalStateSchema.safeParse(this.broker.lastState(payload.runId)).success
    ) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行正在收尾，纠正尚未发送');
    }
    const boundary = this.correctionBoundary(payload.runId);
    const accepted = active.controller.correct({
      text: payload.text,
      applyAt: 'nextDecision',
      ...(payload.refs === undefined ? {} : { refs: [...payload.refs] }),
    });
    if (!accepted) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，纠正未被接受');
    }
    return { accepted, boundary, effectAt: 'next_decision' };
  }

  /** 立即中断当前步骤；四种结果由循环回填的运行内状态判定（TRD §4.3）。 */
  async interruptStep(
    payload: InvokeRequestOf<'capyagent:run:interruptStep'>,
  ): Promise<InvokeResponseOf<'capyagent:run:interruptStep'>> {
    const active = await this.activeRunOrThrow(payload.runId);
    return active.controller.cancelStep({ immediate: true });
  }

  /** Queue cancellation of one subagent in the active run. */
  async cancelWorker(
    payload: InvokeRequestOf<'capyagent:run:cancelWorker'>,
  ): Promise<InvokeResponseOf<'capyagent:run:cancelWorker'>> {
    const active = this.activeRuns.get(payload.runId);
    if (active === undefined) return { accepted: false };
    return { accepted: active.controller.cancelWorker(payload.agentId) };
  }

  /** 暂停在下一个安全点生效并写 checkpoint；重复调用幂等。 */
  async pauseRun(payload: InvokeRequestOf<'capyagent:run:pause'>): Promise<null> {
    const active = await this.activeRunOrThrow(payload.runId);
    if (!active.controller.pause()) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法暂停');
    }
    return null;
  }

  /**
   * 恢复有两种：活跃运行解除暂停锁（`continued`），或进程重启后从磁盘
   * checkpoint 重建（`rebuilt`）。两者都不在待确认副作用未清除时放行。
   */
  async resumeRun(
    payload: InvokeRequestOf<'capyagent:run:resume'>,
  ): Promise<InvokeResponseOf<'capyagent:run:resume'>> {
    const active = this.activeRuns.get(payload.runId);
    if (active !== undefined) {
      if (payload.fromCheckpoint === true) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          '运行仍在进行；从 checkpoint 重建前请先停止当前运行',
        );
      }
      const pending = active.controller.snapshot()?.pendingSideEffects ?? [];
      if (pending.length > 0) {
        throw new CapyAgentError(ERROR.RUN_RESUME_BLOCKED, '存在待确认副作用，恢复被阻断', {
          detail: pending.map((effect) => effect.stepId).join(','),
        });
      }
      const resumed = active.controller.resume();
      if (!resumed) {
        throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法恢复');
      }
      return { resumed, pendingSideEffects: [...pending], kind: 'continued' };
    }

    const session = await this.findRunSession(payload.runId);
    if (session === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行不存在或已被清理');
    }
    const extras = session.runExtras[payload.runId];
    if (extras === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '运行缺少会话记录，无法重建');
    }
    if (extras.terminated !== undefined) {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法恢复');
    }
    // Gate through the same verified restore view the GUI shows: pending journal
    // actions, trace continuity and unconfirmed side effects all block before
    // `beginRun` allocates a fresh loop, identity, leases and approvals.
    const view = await this.restoreView(session.sessionId, payload.runId);
    if (view.status === 'terminal') {
      throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法恢复');
    }
    if (view.status === 'missing') {
      throw new CapyAgentError(
        view.blockedReason === 'session_invalid'
          ? ERROR.CONTRACT_VALIDATION_FAILED
          : ERROR.CONTRACT_PARAM_INVALID,
        '运行不存在或已被清理',
      );
    }
    if (view.status === 'blocked') {
      if (view.pendingSideEffects.length > 0) {
        const pending = view.pendingSideEffects[0];
        throw new CapyAgentError(ERROR.RUN_RESUME_BLOCKED, '存在待确认副作用，恢复被阻断', {
          ...(pending === undefined ? {} : { detail: pending.stepId }),
        });
      }
      if (view.pendingActions.length > 0 || view.blockedReason === 'action_outcome_unknown') {
        const action = view.pendingActions[0];
        throw new CapyAgentError(ERROR.RUN_RESUME_BLOCKED, '存在未决动作，恢复被阻断', {
          ...(action === undefined ? {} : { detail: action.actionId }),
        });
      }
      switch (view.blockedReason) {
        case 'checkpoint_missing':
          throw new CapyAgentError(
            ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
            `运行 ${payload.runId} 没有可恢复的 checkpoint`,
          );
        case 'trace_mismatch':
        case 'trace_invalid':
        case 'ledger_invalid':
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            view.detail ?? `运行 ${payload.runId} 的恢复校验失败`,
          );
        case 'journal_invalid':
        case 'session_invalid':
          throw new CapyAgentError(
            ERROR.CONTRACT_VALIDATION_FAILED,
            view.detail ?? `运行 ${payload.runId} 的会话记录不合法`,
          );
        default:
          throw new CapyAgentError(
            ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
            view.detail ?? `运行 ${payload.runId} 的 checkpoint 与运行不匹配`,
          );
      }
    }
    const checkpoint = view.checkpoint;
    if (checkpoint === undefined) {
      throw new CapyAgentError(
        ERROR.WORKFLOW_CHECKPOINT_MISMATCH,
        `运行 ${payload.runId} 没有可恢复的 checkpoint`,
      );
    }
    if (checkpoint.mode !== 'explore' && checkpoint.mode !== 'rerun') {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `未接线：${checkpoint.mode} 运行不能从 checkpoint 重建`,
        { detail: 'unwired' },
      );
    }

    const rerun =
      checkpoint.mode === 'rerun'
        ? await this.requireRerunWorkflow(checkpoint.workflowRef)
        : undefined;
    const goal = [...session.items]
      .reverse()
      .find(
        (item): item is Extract<ConversationItem, { kind: 'user_goal' }> =>
          item.kind === 'user_goal' && item.mode === checkpoint.mode,
      );
    const text = extras.goalText ?? goal?.text ?? session.title;

    const started = await this.startReserved(() =>
      this.beginRun({
        text,
        mode: checkpoint.mode,
        sessionId: session.sessionId,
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
      resumedFrom: view.resumedFrom ?? checkpoint.traceSeq,
    };
  }

  /* ------------------------------------------------------------------ candidate */

  async getCandidate(payload: InvokeRequestOf<'capyagent:candidate:get'>): Promise<CandidateView> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record !== null) return this.viewOfCandidate(record);

    // 兼容只有资产库版本的候选（编译/修复产物先落资产库的做法）；审查库优先。
    const found = await this.findCandidateRecord(payload.candidateId);
    if (found === null) {
      throw new CapyAgentError(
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
    payload: InvokeRequestOf<'capyagent:candidate:publish'>,
  ): Promise<InvokeResponseOf<'capyagent:candidate:publish'>> {
    let record = await this.candidateRecordOrNull(payload.candidateId);
    if (record !== null) {
      if (record.status !== 'ready_for_review') {
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `候选状态为 ${record.status}，不能发布`);
      }
      if (record.origin === 'migration' || record.badges.includes('migration_read_only')) {
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, '只读迁移候选不能发布');
      }
      const missingBadges = record.badges.filter(
        (badge) => !payload.acknowledgedBadges.includes(badge),
      );
      if (missingBadges.length > 0) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `发布确认缺少徽标：${missingBadges.join(', ')}`,
        );
      }
      // 与验证无关的阻塞项先拒绝：缺断言或危险步骤未确认时没有复跑的意义。
      const otherBlocker = record.publishBlockers.find(
        (blocker) => VALIDATION_BLOCKER_DETAILS[blocker.detail ?? ''] !== true,
      );
      if (otherBlocker !== undefined) {
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, otherBlocker.message, {
          ...(otherBlocker.detail === undefined ? {} : { detail: otherBlocker.detail }),
        });
      }
      // 发布前自动验证：已有一条完整的执行器通过记录就复用，否则当场跑 ≥3 次复跑。
      if (!validationIsMachinePassing(record.validation)) {
        record = await this.ensureCandidateValidation(record);
      }
      const blocker = record.publishBlockers[0];
      if (blocker !== undefined) {
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, blocker.message, {
          ...(blocker.detail === undefined ? {} : { detail: blocker.detail }),
        });
      }
      const assetRef = record.assetRef;
      if (assetRef === undefined) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          '候选还没有对应的资产版本：先保存为资产版本再发布',
        );
      }
      const asset = await this.assetStore.get(assetRef.assetId, assetRef.version);
      if (asset.contentHash !== assetRef.contentHash) {
        throw new CapyAgentError(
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
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, '候选记录不存在');
    }
    if (found.candidate.status !== 'ready_for_review') {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `候选状态为 ${found.candidate.status}，不能发布`,
      );
    }
    if (found.candidate.badges.includes('migration_read_only')) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, '只读迁移候选不能发布');
    }
    const missingBadges = found.candidate.badges.filter(
      (badge) => !payload.acknowledgedBadges.includes(badge),
    );
    if (missingBadges.length > 0) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `发布确认缺少徽标：${missingBadges.join(', ')}`,
      );
    }
    if (found.publishBlockers.length > 0) {
      const blocker = found.publishBlockers[0];
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, blocker?.message ?? '存在发布阻塞项', {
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
    payload: InvokeRequestOf<'capyagent:candidate:validate'>,
  ): Promise<InvokeResponseOf<'capyagent:candidate:validate'>> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `候选 ${payload.candidateId} 没有可复跑的 Workflow 记录`,
        { detail: 'validation_no_workflow' },
      );
    }
    return this.beginCandidateValidation(record);
  }

  /** 取消正在进行的候选验证；没有进行中的验证时是幂等空操作。 */
  cancelCandidateValidation(
    payload: InvokeRequestOf<'capyagent:candidate:validate:cancel'>,
  ): InvokeResponseOf<'capyagent:candidate:validate:cancel'> {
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
    throw new CapyAgentError(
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
    const acknowledged = new Set(record.review?.acknowledgedDangerousStepIds ?? []);
    // 只有审查时逐项确认过的危险步骤才允许在验证里执行；其余按拒绝处理。
    const authorization = new PolicyAuthorizationGate({
      confirm: async (request) => acknowledged.has(request.stepId),
    });
    const controller = new AbortController();
    this.candidateValidations.set(record.candidateId, controller);
    try {
      const config = await this.configOrThrow();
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
        throw new CapyAgentError(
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
    payload: InvokeRequestOf<'capyagent:candidate:edit'>,
  ): Promise<{ candidateId: string }> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new CapyAgentError(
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

  async rejectCandidate(payload: InvokeRequestOf<'capyagent:candidate:reject'>): Promise<null> {
    const record = await this.candidateRecordOrNull(payload.candidateId);
    if (record === null) {
      throw new CapyAgentError(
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
    payload: InvokeRequestOf<'capyagent:auth:respond'>,
  ): Promise<AuthReceipt> {
    const active = this.activeRuns.get(payload.scope.runId);
    if (active === undefined) {
      throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, '运行已结束，授权失效');
    }
    return active.gate.respond(payload);
  }

  /* ---------------------------------------------------------------- capability */

  async getCapability(
    payload: InvokeRequestOf<'capyagent:capability:get'> = {},
  ): Promise<CapabilitySnapshot> {
    if (payload.sessionId !== undefined) {
      const target = this.workWindows.get(payload.sessionId);
      return target ? { binding: target.binding } : {};
    }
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
        code: error instanceof CapyAgentError ? error.code : ERROR.DEVICE_MAA_LOAD_FAILED,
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
    payload: InvokeRequestOf<'capyagent:capability:listWindows'>,
  ): Promise<InvokeResponseOf<'capyagent:capability:listWindows'>> {
    const config = await this.configOrNull();
    const filter =
      config === null ? payload : { ...payload, gameProfileRef: config.gameProfileRef };
    let windows: WindowSummary[];
    try {
      const device = await this.deviceOrCreate();
      windows = await device.listWindows(filter);
    } catch (error) {
      if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_NOT_FOUND) {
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

  async bindWindow(
    payload: InvokeRequestOf<'capyagent:capability:bind'>,
  ): Promise<{ jobId: string }> {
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

  async reprobe(
    payload: InvokeRequestOf<'capyagent:capability:reprobe'>,
  ): Promise<{ jobId: string }> {
    const binding = this.rawBinding;
    if (binding === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '尚未绑定窗口，无法重新探测');
    }
    const jobId = `job-reprobe-${this.clock.now().toString(36)}-${payload.reason}`;
    void this.runProbeJob(jobId, binding);
    return { jobId };
  }

  /* ------------------------------------------------------------ budget/activity */

  async getBudget(
    payload: InvokeRequestOf<'capyagent:budget:get'>,
  ): Promise<InvokeResponseOf<'capyagent:budget:get'>> {
    const runId = payload.runId;
    if (runId !== undefined) {
      const session = await this.findRunSession(runId);
      const extras = session?.runExtras[runId];
      const active = this.activeRuns.get(runId);
      const snapshot =
        extras?.terminated?.budget ??
        (this.broker.hasRun(runId) ? this.snapshotFromEvents(runId) : undefined) ??
        active?.controller.snapshot()?.budget ??
        active?.resume?.budget ??
        (active === undefined &&
        session?.runs.some((run) => run.runId === runId && run.terminal === undefined) === true
          ? (await new FileCheckpointStore(this.dataRoot).read(runId))?.budget
          : undefined);
      if (snapshot !== undefined) return { snapshot };
    }
    return { snapshot: { stepsUsed: 0, durationMs: 0, tokensUsed: 0, costUsed: null } };
  }

  async listSchedules(): Promise<InvokeResponseOf<'capyagent:schedule:list'>> {
    await this.ensureSchedulesLoaded();
    return [...this.scheduler.list()];
  }

  async createSchedule(
    payload: ScheduleCreateRequest,
  ): Promise<InvokeResponseOf<'capyagent:schedule:create'>> {
    await this.ensureSchedulesLoaded();
    return this.serializeScheduleMutation(() => this.createScheduleLocked(payload));
  }

  private async createScheduleLocked(
    payload: ScheduleCreateRequest,
  ): Promise<InvokeResponseOf<'capyagent:schedule:create'>> {
    const workflow =
      payload.workflowRef === undefined
        ? undefined
        : await this.resolveWorkflow(payload.workflowRef);
    if (workflow !== undefined) {
      const violation = findUnattendedViolation(workflow.steps);
      if (violation !== undefined) {
        throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, `定时任务未创建：${violation}`, {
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
    payload: InvokeRequestOf<'capyagent:schedule:cancel'>,
  ): Promise<InvokeResponseOf<'capyagent:schedule:cancel'>> {
    await this.ensureSchedulesLoaded();
    return this.serializeScheduleMutation(() => this.cancelScheduleLocked(payload.scheduleId));
  }

  private async cancelScheduleLocked(
    scheduleId: string,
  ): Promise<InvokeResponseOf<'capyagent:schedule:cancel'>> {
    const previous = this.schedules ?? [];
    const next = previous.filter((record) => record.scheduleId !== scheduleId);
    if (next.length === previous.length) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `定时任务不存在：${scheduleId}`);
    }
    if (!this.scheduler.remove(scheduleId)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `定时任务未注册：${scheduleId}`);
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

  async todayActivity(): Promise<InvokeResponseOf<'capyagent:activity:today'>> {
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

  /* ------------------------------------------------------- model authority/vault */

  private modelAuthority(): Promise<ConfigAuthority> {
    if (this.injectedAuthority !== undefined) return Promise.resolve(this.injectedAuthority);
    this.authorityPromise ??= (async () => {
      const session = sessionCredentialFromEnv(process.env);
      if (this.injectedVault !== undefined) {
        return new ConfigAuthority(this.dataRoot, {
          clock: this.clock,
          actor: 'gui',
          vault: this.injectedVault,
          ...(session === undefined ? {} : { sessionCredential: session }),
        });
      }
      const selected = await createCredentialVault({ dataRoot: this.dataRoot, backend: 'auto' });
      return new ConfigAuthority(this.dataRoot, {
        clock: this.clock,
        actor: 'gui',
        vault: selected.vault,
        ...(session === undefined ? {} : { sessionCredential: session }),
      });
    })();
    return this.authorityPromise;
  }

  private async currentAuthorityViewOrNull(): Promise<ConfigView | null> {
    try {
      return await (await this.modelAuthority()).read();
    } catch {
      return null;
    }
  }

  private credentialStatusOf(view: ConfigView | null): CredentialStatus {
    if (view === null) return { envDetected: false, envNames: [], secretsDetected: false };
    const envDetected = view.credentialSource === 'session-env';
    return {
      envDetected,
      envNames: envDetected ? ['CAPYAGENT_SESSION_API_KEY'] : [],
      secretsDetected: view.hasKey && !envDetected,
      hasKey: view.hasKey,
      credentialSource: view.credentialSource,
    };
  }

  private modelSettingsOf(view: ConfigView): ModelSettings {
    return {
      baseUrl: view.endpoint.baseUrl,
      modelId: view.modelId,
      selection: view.selection,
      ...(view.limits.contextWindowTokens === null
        ? {}
        : { contextWindowTokens: view.limits.contextWindowTokens }),
      ...(view.limits.maxOutputTokens === null
        ? {}
        : { maxOutputTokens: view.limits.maxOutputTokens }),
    };
  }

  private abortModelDiscovery(senderId: string | undefined): void {
    const controller = this.modelDiscoveryControllers.get(senderId);
    if (controller === undefined) return;
    this.modelDiscoveryControllers.delete(senderId);
    controller.abort();
  }

  private invalidateModelDiscoveryAfterSave(before: ConfigView, saved: ConfigView): void {
    if (before.rev === saved.rev) return;
    for (const senderId of this.modelDiscoveryControllers.keys())
      this.abortModelDiscovery(senderId);
    this.modelVerifications.clear();
    revokeModelCredentialsBelowRevision(saved.rev);
    if (before.endpoint.baseUrl !== saved.endpoint.baseUrl) {
      revokeModelCredentialsForAddress(before.endpoint.baseUrl);
    }
  }

  private requireModelSender(senderId: string | undefined): void {
    if (senderId !== undefined && !this.modelSenders.has(senderId)) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '发起模型请求的窗口已关闭', {
        detail: 'sender_released',
      });
    }
  }

  private recordModelVerification(
    senderId: string | undefined,
    baseUrl: string,
    discovery: Discovery,
  ): void {
    const { probe, revision } = discovery;
    if (probe === undefined) return;
    let verified = this.modelVerifications.get(senderId);
    if (verified?.baseUrl !== baseUrl || verified.revision !== revision) {
      verified = { baseUrl, revision, modelIds: new Set<string>() };
      this.modelVerifications.set(senderId, verified);
    }
    if (probe.ok) verified.modelIds.add(probe.modelId);
    else verified.modelIds.delete(probe.modelId);
  }

  async getRuntimeConfig(): Promise<InvokeResponseOf<'capyagent:runtime-config:get'>> {
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    const view = await this.currentAuthorityViewOrNull();
    const settings = {
      credential: this.credentialStatusOf(view),
      modelSettings: view === null ? null : this.modelSettingsOf(view),
      ...(view === null ? {} : { modelRevision: view.rev }),
    };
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
          ...settings,
        };
      }
      return {
        path: file,
        exists: true,
        config: null,
        error: { code: ERROR.CONTRACT_PARAM_INVALID, message: 'gui-runtime.json 无法读取' },
        ...settings,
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
        ...settings,
      };
    }

    try {
      const parsed = await parseGuiRuntimeConfig(raw, this.dataRoot);
      return {
        path: file,
        exists: true,
        config: runtimeConfigDocumentOf(parsed),
        error: null,
        ...settings,
      };
    } catch (error) {
      return {
        path: file,
        exists: true,
        config: null,
        error:
          error instanceof CapyAgentError
            ? { code: error.code, message: error.message }
            : { code: ERROR.CONTRACT_PARAM_INVALID, message: 'gui-runtime.json 无法解析' },
        ...settings,
      };
    }
  }

  /**
   * One-time key staging: commit the key through ConfigAuthority/CredentialVault
   * bound to the trusted sender window and current revision, then exchange it for
   * a short-lived handle. The IPC layer never persists or returns plaintext.
   */
  async stageModel(
    payload: InvokeRequestOf<'capyagent:model:stage'>,
    senderId?: string,
  ): Promise<InvokeResponseOf<'capyagent:model:stage'>> {
    if (senderId === undefined || senderId.trim().length === 0) {
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '模型凭据必须由主进程窗口发起', {
        detail: 'sender_missing',
      });
    }
    this.modelSenders.add(senderId);
    const authority = await this.modelAuthority();
    const view = await authority.read();
    this.requireModelSender(senderId);
    if (payload.revision !== view.rev) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `配置版本已变化：期望 rev ${payload.revision}，当前 rev ${view.rev}`,
        { detail: 'stale_rev' },
      );
    }
    const baseUrl = modelBaseUrlOrThrow(payload.baseUrl ?? view.endpoint.baseUrl);
    this.abortModelDiscovery(senderId);
    const saved = await authority.save(view.rev, { endpoint: { baseUrl }, apiKey: payload.apiKey });
    this.invalidateModelDiscoveryAfterSave(view, saved);
    this.requireModelSender(senderId);
    const snapshot = await authority.snapshot(saved.rev);
    const apiKey = await snapshot.resolveApiKey();
    this.requireModelSender(senderId);
    revokeModelCredentialsForSender(senderId);
    this.modelVerifications.delete(senderId);
    const credentialId = stageModelCredential({
      apiKey,
      baseUrl: saved.endpoint.baseUrl,
      endpointId: saved.endpoint.id,
      senderId,
      revision: saved.rev,
    });
    return { credentialId, revision: saved.rev };
  }

  /** Credentials are resolved only for the exact committed endpoint and revision. */
  async discoverModels(
    payload: InvokeRequestOf<'capyagent:model:discover'>,
    senderId?: string,
  ): Promise<InvokeResponseOf<'capyagent:model:discover'>> {
    if (senderId !== undefined) this.modelSenders.add(senderId);
    this.abortModelDiscovery(senderId);
    const controller = new AbortController();
    this.modelDiscoveryControllers.set(senderId, controller);
    const { signal } = controller;
    const isCurrent = () => this.modelDiscoveryControllers.get(senderId) === controller;
    const failure = (
      errorCode: DiscoveryErrorCode,
      message: string,
      actions: readonly DiscoveryAction[],
      revision = payload.revision,
    ) =>
      discoveryResponseOf({
        revision,
        status: 'failed',
        models: [],
        errorCode,
        message,
        actions,
        requestId: randomUUID(),
        path: '',
        reasons: [],
        catalogReadable: false,
        at: this.nowIso(),
      });
    const aborted = () => failure('aborted', '请求已取消', ['retry']);
    const stale = (revision: number) =>
      failure(
        'credential_stale',
        '配置地址或凭据已变更；请重新发现模型',
        ['retry', 'check_address', 'change_key'],
        revision,
      );
    try {
      const authority = await this.modelAuthority();
      const view = await authority.read();
      if (!isCurrent()) return aborted();
      if (payload.revision !== view.rev) return stale(view.rev);
      const base = checkDiscoveryBaseUrl(payload.baseUrl);
      if (!base.ok) return failure(base.code, base.message, base.actions);
      if (base.normalized !== view.endpoint.baseUrl) {
        return failure('credential_scope_mismatch', '凭据仅适用于已保存的模型服务地址', [
          'check_address',
          'change_key',
        ]);
      }
      const options = {
        baseUrl: base.normalized,
        endpointId: view.endpoint.id,
        revision: view.rev,
        ...(payload.probeModelId === undefined ? {} : { probeModelId: payload.probeModelId }),
        ...(payload.probe === undefined ? {} : { probe: payload.probe }),
      };
      let discovery: Discovery;
      if (payload.credentialId !== undefined) {
        discovery = await discoverModelsFromEndpoint(
          {
            ...options,
            credentialId: payload.credentialId,
            ...(senderId === undefined ? {} : { senderId }),
          },
          signal,
        );
      } else {
        let apiKey: string;
        try {
          const snapshot = await authority.snapshot(view.rev);
          if (!isCurrent()) return aborted();
          apiKey = await snapshot.resolveApiKey();
        } catch (error) {
          if (!isCurrent()) return aborted();
          if (error instanceof CapyAgentError && error.detail === 'stale_rev') {
            const current = await authority.read();
            return isCurrent() ? stale(current.rev) : aborted();
          }
          if (error instanceof CapyAgentError && error.code === ERROR.MODEL_AUTH_FAILED) {
            return failure('credential_missing', '未找到有效的模型凭据；请重新输入 Key', [
              'change_key',
            ]);
          }
          throw error;
        }
        if (!isCurrent()) return aborted();
        discovery = await discoverWithApiKey(
          {
            ...options,
            apiKey,
            excludeCredentialEcho: true,
            credentialGuard: { isCurrent },
          },
          signal,
        );
      }
      if (!isCurrent()) return aborted();
      const current = await authority.read();
      if (!isCurrent()) return aborted();
      if (current.rev !== view.rev) return stale(current.rev);
      await writeDiscoveryRecord(path.join(this.dataRoot, 'discovery.json'), discovery).catch(
        () => undefined,
      );
      if (!isCurrent()) return aborted();
      this.recordModelVerification(senderId, base.normalized, discovery);
      return discoveryResponseOf(discovery);
    } finally {
      if (isCurrent()) this.modelDiscoveryControllers.delete(senderId);
    }
  }

  async saveModelConfig(
    payload: InvokeRequestOf<'capyagent:model:save'>,
    senderId?: string,
  ): Promise<InvokeResponseOf<'capyagent:model:save'>> {
    if (senderId !== undefined) this.modelSenders.add(senderId);
    const authority = await this.modelAuthority();
    const view = await authority.read();
    this.requireModelSender(senderId);
    if (payload.revision !== view.rev) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `配置版本已变化：期望 rev ${payload.revision}，当前 rev ${view.rev}`,
        { detail: 'stale_rev' },
      );
    }
    const baseUrl = modelBaseUrlOrThrow(payload.baseUrl ?? view.endpoint.baseUrl);
    const modelId = payload.modelId.trim();
    const selection = payload.selection ?? (modelId === 'auto' ? 'auto' : 'pinned');
    if (selection === 'pinned' && (modelId.length === 0 || modelId === 'auto')) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'pinned 选择必须提供精确模型 ID', {
        detail: 'modelId',
      });
    }
    if (selection === 'pinned') {
      const verified = this.modelVerifications.get(senderId);
      if (
        verified?.baseUrl !== baseUrl ||
        verified.revision !== view.rev ||
        !verified.modelIds.has(modelId)
      ) {
        throw new CapyAgentError(
          ERROR.MODEL_CAPABILITY_UNSUPPORTED,
          `模型 ${modelId} 尚未通过最小请求验证；请先探测再保存`,
          { detail: 'model_not_verified' },
        );
      }
    }
    const patch: ConfigPatch = {
      modelId,
      selection,
      ...(payload.baseUrl === undefined ? {} : { endpoint: { baseUrl } }),
      ...(payload.contextWindowTokens === undefined && payload.maxOutputTokens === undefined
        ? {}
        : {
            limits: {
              ...(payload.contextWindowTokens === undefined
                ? {}
                : { contextWindowTokens: payload.contextWindowTokens }),
              ...(payload.maxOutputTokens === undefined
                ? {}
                : { maxOutputTokens: payload.maxOutputTokens }),
            },
          }),
    };
    const saved = await authority.save(view.rev, patch);
    this.invalidateModelDiscoveryAfterSave(view, saved);
    return {
      savedAt: saved.updatedAt,
      revision: saved.rev,
      settings: this.modelSettingsOf(saved),
      credential: this.credentialStatusOf(saved),
    };
  }

  releaseModelSender(senderId: string): void {
    this.abortModelDiscovery(senderId);
    revokeModelCredentialsForSender(senderId);
    this.modelVerifications.delete(senderId);
    this.modelSenders.delete(senderId);
  }

  /** 保存白名单内的窗口配置；凭据只经 ConfigAuthority 写入凭据库。 */
  async saveRuntimeConfig(
    payload: InvokeRequestOf<'capyagent:runtime-config:save'>,
  ): Promise<InvokeResponseOf<'capyagent:runtime-config:save'>> {
    const parsed = await parseGuiRuntimeConfig(payload.config, this.dataRoot);
    // Legacy documents may still name a working key file. Only explicit provider
    // setup can replace that binding or advance the shared settings revision.
    const view = await this.currentAuthorityViewOrNull();
    const config = runtimeConfigDocumentForSave(payload.config, parsed);
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    await writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`);
    this.configPromise = undefined;
    this.workConfigPromise = undefined;
    return {
      path: file,
      savedAt: this.nowIso(),
      credential: this.credentialStatusOf(view),
    };
  }

  async openRuntimeConfig(): Promise<InvokeResponseOf<'capyagent:runtime-config:open'>> {
    const file = path.join(this.dataRoot, RUNTIME_CONFIG_FILE);
    if (this.openPathFile === undefined) {
      throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '当前环境不支持打开配置文件');
    }
    await this.openPathFile(file);
    return null;
  }

  /* ------------------------------------------------------------ assets/settings */

  async listAssets(
    payload: InvokeRequestOf<'capyagent:asset:list'>,
  ): Promise<InvokeResponseOf<'capyagent:asset:list'>> {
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
    payload: InvokeRequestOf<'capyagent:asset:get'>,
  ): Promise<InvokeResponseOf<'capyagent:asset:get'>> {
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
    payload: InvokeRequestOf<'capyagent:asset:versions'>,
  ): Promise<InvokeResponseOf<'capyagent:asset:versions'>> {
    return await this.assetStore.versions(payload.assetId);
  }

  async getSettings(
    _payload: InvokeRequestOf<'capyagent:settings:get'>,
  ): Promise<InvokeResponseOf<'capyagent:settings:get'>> {
    return await this.settingsStore.get();
  }

  /**
   * 设置写入口（TRD §3.12）：只在本机主进程内可达（`ipcMain` 路由 + CLI 同进程
   * store），不接受载荷里的路径或身份。审计的 `who` 由服务端固定为 `gui`。
   */
  async setSettings(
    payload: InvokeRequestOf<'capyagent:settings:set'>,
  ): Promise<InvokeResponseOf<'capyagent:settings:set'>> {
    return await this.settingsStore.set(payload);
  }

  /* ---------------------------------------------------------- policy rules */

  private policyStatePath(): string {
    return path.join(this.dataRoot, 'policy.json');
  }

  private async ensurePolicyLoaded(): Promise<void> {
    this.policyLoadPromise ??= (async () => {
      let raw: string;
      try {
        raw = await readFile(this.policyStatePath(), 'utf8');
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) return;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'policy.json 不是合法 JSON', {
          cause,
        });
      }
      const doc = persistedPolicyStateSchema.safeParse(parsed);
      if (!doc.success) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'policy.json 不合法或版本未知');
      }
      this.policyMode = doc.data.mode;
      this.policyRules.load({ schemaVersion: 1, rules: doc.data.rules });
    })();
    await this.policyLoadPromise;
  }

  private policyView(): PolicyView {
    return {
      mode: this.policyMode,
      rules: this.policyRules.list().map((rule) => ({ ...rule, argv: [...rule.argv] })),
    };
  }

  private persistPolicy(): Promise<void> {
    const state: PersistedPolicyState = {
      schemaVersion: 1,
      mode: this.policyMode,
      rules: this.policyRules.toPersisted().rules,
    };
    const write = this.policyWriteChain.then(() =>
      writeFileAtomic(this.policyStatePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600),
    );
    this.policyWriteChain = write.catch(() => undefined);
    return write;
  }

  async getPolicy(
    _payload: InvokeRequestOf<'capyagent:policy:get'>,
  ): Promise<InvokeResponseOf<'capyagent:policy:get'>> {
    await this.ensurePolicyLoaded();
    return this.policyView();
  }

  async setPolicyMode(
    payload: InvokeRequestOf<'capyagent:policy:setMode'>,
  ): Promise<InvokeResponseOf<'capyagent:policy:setMode'>> {
    await this.ensurePolicyLoaded();
    this.policyMode = payload.mode;
    for (const active of this.activeRuns.values()) active.gate.setMode(payload.mode);
    await this.persistPolicy();
    return this.policyView();
  }

  async togglePolicyRule(
    payload: InvokeRequestOf<'capyagent:policy:toggleRule'>,
  ): Promise<InvokeResponseOf<'capyagent:policy:toggleRule'>> {
    await this.ensurePolicyLoaded();
    const updated = payload.disabled
      ? this.policyRules.disable(payload.ruleId)
      : this.policyRules.enable(payload.ruleId);
    if (updated === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '规则不存在', {
        detail: 'rule_not_found',
      });
    }
    await this.persistPolicy();
    return this.policyView();
  }

  async deletePolicyRule(
    payload: InvokeRequestOf<'capyagent:policy:deleteRule'>,
  ): Promise<InvokeResponseOf<'capyagent:policy:deleteRule'>> {
    await this.ensurePolicyLoaded();
    if (!this.policyRules.remove(payload.ruleId)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '规则不存在', {
        detail: 'rule_not_found',
      });
    }
    await this.persistPolicy();
    return this.policyView();
  }

  async revokeAllPolicyRules(
    _payload: InvokeRequestOf<'capyagent:policy:revokeAll'>,
  ): Promise<InvokeResponseOf<'capyagent:policy:revokeAll'>> {
    await this.ensurePolicyLoaded();
    for (const active of this.activeRuns.values()) active.gate.revokeAll();
    this.policyRules.clear();
    await this.persistPolicy();
    return this.policyView();
  }

  /* ------------------------------------------------------ plugins (T21/T22) */

  /** Host-only lifecycle journal line: hashes/codes, never args, secrets or raw output. */
  private recordPluginLifecycle(record: { readonly [key: string]: unknown }): void {
    const file = path.join(this.dataRoot, 'logs', 'plugins.jsonl');
    const line = `${JSON.stringify({
      at: this.nowIso(),
      kind: 'terminal' in record && record.terminal === true ? 'terminal' : 'hook',
      ...record,
    })}\n`;
    void appendLineDurable(file, line).catch(() => undefined);
  }

  /** `plugins.json`: locally registered server specs (strict schemaVersion 1). Never auto-enables. */
  private async ensurePluginStoreLoaded(): Promise<void> {
    this.pluginStoreLoaded ??= (async () => {
      await this.loadReviewedPluginManifests();
      let raw: string;
      try {
        raw = await readFile(this.pluginStorePath, 'utf8');
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) return;
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'plugins.json 不是合法 JSON', {
          cause,
        });
      }
      const doc = persistedPluginServersSchema.safeParse(parsed);
      if (!doc.success) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'plugins.json 不合法或版本未知');
      }
      for (const spec of doc.data.servers) {
        // Persisted `enabled` is never honored across restart: rollback and
        // crash recovery must not auto-enable a previously trusted version.
        const view = await this.pluginTransport
          .registerServer({ ...spec, enabled: false })
          .catch(() => undefined);
        if (view === undefined) continue;
        this.pluginStoreServers.push({ ...spec, enabled: false });
      }
    })();
    await this.pluginStoreLoaded;
  }

  /**
   * Load locally reviewed manifests from host-side storage once. A malformed
   * manifest is never ignored silently: it fails the plugin store load closed.
   */
  private async loadReviewedPluginManifests(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.pluginManifestsPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'plugin-manifests.json 不是合法 JSON',
        {
          cause,
        },
      );
    }
    const list = Array.isArray(parsed)
      ? parsed
      : typeof parsed === 'object' &&
          parsed !== null &&
          'manifests' in parsed &&
          Array.isArray(parsed.manifests)
        ? parsed.manifests
        : undefined;
    if (list === undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'plugin-manifests.json 必须是清单数组',
      );
    }
    for (const manifest of list) {
      this.pluginHost.installManifest(manifest);
    }
  }

  private persistPlugins(): Promise<void> {
    const doc: PersistedPluginServers = {
      schemaVersion: 1,
      servers: this.pluginStoreServers.map((spec) => ({ ...spec })),
    };
    const write = this.pluginWriteChain.then(() =>
      writeFileAtomic(this.pluginStorePath, `${JSON.stringify(doc, null, 2)}\n`, 0o600),
    );
    this.pluginWriteChain = write.catch(() => undefined);
    return write;
  }

  private pluginListingOf(view: ServerView): PluginServerListing {
    const manifest = this.pluginHost.getManifest(view.id);
    const disclosure =
      manifest === undefined
        ? undefined
        : serverDisclosureOf(manifest, view, this.pluginRegistry, this.pluginHost);
    const tools = this.pluginRegistry.listPluginTools(view.id).map((descriptor) => {
      const one = this.pluginHost.disclosureFor(descriptor.serverId, descriptor.toolId);
      return {
        tool: this.pluginRegistry.summaryOf(descriptor),
        ...(one === undefined ? {} : { disclosure: toDisclosureView(one) }),
      };
    });
    return { view, ...(disclosure === undefined ? {} : { disclosure }), tools };
  }

  private requirePluginView(serverId: string): ServerView {
    const view = this.pluginTransport.getServerView(serverId);
    if (view === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `插件服务不存在：${serverId}`, {
        detail: 'plugin_unknown_server',
      });
    }
    return view;
  }

  async registerPlugin(
    payload: InvokeRequestOf<'capyagent:plugin:register'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:register'>> {
    await this.ensurePluginStoreLoaded();
    const view = await this.pluginTransport.registerServer(payload);
    this.pluginStoreServers = [
      ...this.pluginStoreServers.filter((spec) => spec.id !== payload.id),
      payload,
    ];
    await this.persistPlugins();
    this.auditPlugin('register', payload.id, view.state);
    return this.pluginListingOf(view);
  }

  async listPlugins(
    _payload: InvokeRequestOf<'capyagent:plugin:list'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:list'>> {
    await this.ensurePluginStoreLoaded();
    return this.pluginTransport.listServers().map((view) => this.pluginListingOf(view));
  }

  async enablePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:enable'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:enable'>> {
    await this.ensurePluginStoreLoaded();
    const result = await this.pluginHost.enableServer(payload.serverId);
    const listing = this.pluginListingOf(result);
    this.auditPlugin('enable', payload.serverId, result.state);
    return listing;
  }

  async disablePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:disable'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:disable'>> {
    await this.ensurePluginStoreLoaded();
    this.requirePluginView(payload.serverId);
    await this.pluginHost.disableServer(payload.serverId, 'user_disabled');
    this.auditPlugin('disable', payload.serverId, 'disabled');
    return this.pluginListingOf(this.requirePluginView(payload.serverId));
  }

  async removePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:remove'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:remove'>> {
    await this.ensurePluginStoreLoaded();
    this.requirePluginView(payload.serverId);
    await this.pluginHost.disableServer(payload.serverId, 'user_removed');
    await this.pluginTransport.removeServer(payload.serverId);
    this.pluginStoreServers = this.pluginStoreServers.filter(
      (spec) => spec.id !== payload.serverId,
    );
    await this.persistPlugins();
    this.auditPlugin('remove', payload.serverId, 'removed');
    return null;
  }

  async pluginDisclosure(
    payload: InvokeRequestOf<'capyagent:plugin:disclosure'>,
  ): Promise<InvokeResponseOf<'capyagent:plugin:disclosure'>> {
    await this.ensurePluginStoreLoaded();
    const view = this.requirePluginView(payload.serverId);
    const manifest = this.pluginHost.getManifest(view.id);
    if (manifest === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '插件缺少本地审核清单', {
        detail: 'plugin_manifest_not_reviewed',
      });
    }
    const descriptor =
      payload.toolId === undefined
        ? undefined
        : this.pluginRegistry
            .listPluginTools(view.id)
            .find((tool) => tool.toolId === payload.toolId);
    if (payload.toolId !== undefined) {
      if (descriptor === undefined) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '插件工具不存在', {
          detail: 'plugin_invalid_tool',
        });
      }
      const one = this.pluginHost.disclosureFor(view.id, payload.toolId);
      if (one !== undefined) {
        const base = toDisclosureView(one);
        return {
          serverId: one.serverId,
          version: one.version,
          manifestHash: one.manifestHash,
          reviewedBy: one.reviewedBy,
          reviewedAt: one.reviewedAt,
          dataDestinations: base.dataDestinations,
          possiblePowers: base.possiblePowers,
          serverEffects: base.serverEffects,
          effectCeilings: base.effectCeilings,
          tools: [
            {
              toolId: one.toolId,
              toolName: one.toolName,
              declaredEffects: base.declaredEffects,
              requiredRisk: one.requiredRisk,
              unknownEffect: one.unknownEffect,
            },
          ],
          enforcement: one.enforcement,
          sandboxEnforced: one.sandboxEnforced,
          note: one.note,
        };
      }
    }
    return serverDisclosureOf(manifest, view, this.pluginRegistry, this.pluginHost);
  }

  private findPlanController(planId: string): PlanModeController {
    const controller = this.planControllers.find((entry) => entry.get(planId) !== undefined);
    if (controller === undefined) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `plan not found: ${planId}`);
    }
    return controller;
  }

  private async persistPlan(plan: Plan): Promise<void> {
    try {
      const dir = path.join(this.dataRoot, 'plans');
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, `${plan.id}.json`),
        `${JSON.stringify(plan, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // Plan evidence also lives in the JSONL stream; a write failure must not hide the plan.
    }
  }

  private async appendPlanEvent(event: PlanEvent): Promise<void> {
    try {
      const dir = path.join(this.dataRoot, 'plans');
      await mkdir(dir, { recursive: true });
      await appendFile(path.join(dir, `${event.planId}.jsonl`), planEventJsonl(event), 'utf8');
    } catch {
      // Best-effort evidence; never break the run on a log write failure.
    }
  }

  async getPlan(
    payload: InvokeRequestOf<'capyagent:plan:get'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:get'>> {
    const controller = this.findPlanController(payload.planId);
    const plan = controller.get(payload.planId);
    if (plan === undefined) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `plan not found: ${payload.planId}`);
    }
    return {
      plan,
      events: controller.events().filter((event) => event.planId === payload.planId),
    };
  }

  async revisePlan(
    payload: InvokeRequestOf<'capyagent:plan:revise'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:revise'>> {
    const controller = this.findPlanController(payload.planId);
    const receipt = await controller.revise(
      payload.planId,
      payload.rev,
      payload.hash,
      payload.patch,
    );
    if (receipt.status === 'accepted') await this.persistPlan(receipt.value);
    return receipt;
  }

  async acceptPlan(
    payload: InvokeRequestOf<'capyagent:plan:accept'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:accept'>> {
    const controller = this.findPlanController(payload.planId);
    const current = controller.get(payload.planId);
    if (current !== undefined && current.status === 'draft') {
      const reviewed = await controller.transition(
        payload.planId,
        payload.rev,
        payload.hash,
        'review',
      );
      if (reviewed.status !== 'accepted') return reviewed;
    }
    const receipt = await controller.transition(
      payload.planId,
      payload.rev,
      payload.hash,
      'accept',
    );
    if (receipt.status === 'accepted') await this.persistPlan(receipt.value);
    return receipt;
  }

  async rejectPlan(
    payload: InvokeRequestOf<'capyagent:plan:reject'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:reject'>> {
    const controller = this.findPlanController(payload.planId);
    const receipt = await controller.transition(
      payload.planId,
      payload.rev,
      payload.hash,
      'reject',
    );
    if (receipt.status === 'accepted') await this.persistPlan(receipt.value);
    return receipt;
  }

  /** Host-side audit line for enable/disable/remove (no args, secrets or raw output). */
  private auditPlugin(action: string, serverId: string, state: string): void {
    const file = path.join(this.dataRoot, 'logs', 'plugins.jsonl');
    const line = `${JSON.stringify({ at: this.nowIso(), kind: 'control', action, serverId, state })}\n`;
    void appendLineDurable(file, line).catch(() => undefined);
  }

  /** 日志只读（Issue #42）：围栏、大小与行数上限都在 LocalLogReader。 */
  async listLogs(
    payload: InvokeRequestOf<'capyagent:logs:list'>,
  ): Promise<InvokeResponseOf<'capyagent:logs:list'>> {
    return await this.logReader.list(payload.area === undefined ? {} : { area: payload.area });
  }

  async readLog(
    payload: InvokeRequestOf<'capyagent:logs:read'>,
  ): Promise<InvokeResponseOf<'capyagent:logs:read'>> {
    return await this.logReader.read(payload);
  }

  private withMemoryStore<T>(fn: (store: MemoryStore) => T): T {
    const store = new MemoryStore(this.dataRoot, { clock: this.clock });
    try {
      return fn(store);
    } finally {
      store.close();
    }
  }

  async listMemory(
    payload: InvokeRequestOf<'capyagent:memory:list'>,
  ): Promise<InvokeResponseOf<'capyagent:memory:list'>> {
    return this.withMemoryStore((store) => store.list(payload.scope));
  }

  async saveMemory(
    payload: InvokeRequestOf<'capyagent:memory:save'>,
  ): Promise<InvokeResponseOf<'capyagent:memory:save'>> {
    return this.withMemoryStore((store) => store.remember(payload.fact, payload.expectedRev));
  }

  async forgetMemory(
    payload: InvokeRequestOf<'capyagent:memory:forget'>,
  ): Promise<InvokeResponseOf<'capyagent:memory:forget'>> {
    return this.withMemoryStore((store) => store.forget(payload.id, payload.expectedRev));
  }

  /* ------------------------------------------------------------------ internals */

  private async configOrThrow(): Promise<GuiRuntimeConfig> {
    if (this.injectedConfig !== undefined) return this.injectedConfig;
    if (this.configPromise === undefined) {
      const loading = loadGuiRuntimeConfig(this.dataRoot);
      this.configPromise = loading;
      // 失败不缓存：用户按报错把文件补好/改对后，下一次调用必须直接重试，
      // 不能拿旧的 rejected promise 一直报「未接线」逼人重启。
      loading.catch(() => {
        if (this.configPromise === loading) this.configPromise = undefined;
      });
    }
    return this.configPromise;
  }

  /**
   * work uses the same file when present but never requires window fields; a
   * missing file means work defaults, not the window "unwired" refusal.
   */
  private async workConfigOrLoad(): Promise<GuiWorkConfig> {
    const injected = this.injectedConfig;
    if (this.workConfigPromise === undefined) {
      const loading =
        injected === undefined
          ? loadGuiWorkConfig(this.dataRoot)
          : Promise.resolve({
              dataRoot: injected.dataRoot,
              allowRoots: injected.allowRoots,
              hostIntegrity: injected.hostIntegrity,
              model: injected.model,
              modelTimeoutMs: injected.modelTimeoutMs,
              foreground: injected.foreground,
            });
      this.workConfigPromise = loading;
      // 同 configOrThrow：失败不缓存，改对文件后下一次直接重试。
      loading.catch(() => {
        if (this.workConfigPromise === loading) this.workConfigPromise = undefined;
      });
    }
    return this.workConfigPromise;
  }

  private async configOrNull(): Promise<GuiRuntimeConfig | null> {
    try {
      return await this.configOrThrow();
    } catch (error) {
      if (error instanceof CapyAgentError && isErrnoCode(error.cause, 'ENOENT')) return null;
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
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `运行不存在：${runId}`);
    }
    throw new CapyAgentError(ERROR.RUN_TRANSITION_INVALID, '运行已结束，无法执行该控制');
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
      if (error instanceof CapyAgentError && error.code === ERROR.STORE_VERSION_NOT_FOUND)
        return null;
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
      throw new CapyAgentError(
        error instanceof CapyAgentError ? error.code : ERROR.CONTRACT_VALIDATION_FAILED,
        `定时任务「${record.name}」(${record.scheduleId}) 绑定的 Workflow ${ref.id}@${ref.version} 无法解析：${reason}`,
        { cause: error, detail: 'schedule_workflow_unresolved' },
      );
    }
  }

  private jobOf(record: StoredSchedule, workflow: Workflow | undefined): ScheduleJob {
    if (record.workflowRef !== undefined && workflow === undefined) {
      throw new CapyAgentError(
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
   * 目标与断言构造 rerun 请求，触发路径不再猜一个 explore 目标；未绑定的
   * 仍是 explore。种子请求不参与断言评估，因此不塞占位像素。绑定任务的
   * Workflow 解析失败已在加载时显式报错（见 `resolveScheduledWorkflow`），
   * 这里保留 rerun 标记与引用只是防御，触发时仍会显式失败、不降级 explore。
   */
  private scheduleRequest(record: StoredSchedule, workflow: Workflow | undefined): RunRequest {
    const ref = record.workflowRef;
    const base = {
      schemaVersion: 1 as const,
      sessionId: `schedule:${record.scheduleId}`,
      gameProfileRef: { id: 'scheduled', version: '0.0.0', contentHash: '0'.repeat(64) },
      windowBindingId: 'scheduled',
      params: {},
      goalAssertions: [] as Assertion[],
      authorizationRefs: [],
    };
    if (ref !== undefined) {
      if (workflow !== undefined) {
        return buildRerunRequest({
          workflow,
          workflowRef: ref,
          sessionId: base.sessionId,
          windowBindingId: base.windowBindingId,
          gameProfileRef: base.gameProfileRef,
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
    const workflow = await this.loadWorkflowVersion(ref);
    if (workflow.compatibility.platform !== 'windows')
      throw new CapyAgentError(
        ERROR.ENVIRONMENT_UNSUPPORTED,
        'Linux 工作流不能在 Windows 桌面执行',
      );
    return workflow;
  }

  private async loadWorkflowVersion(ref: WorkflowRef): Promise<Workflow> {
    if (this.resolveWorkflowOverride !== undefined) {
      return this.resolveWorkflowOverride(ref);
    }
    const version = await this.assetStore.get(ref.id);
    if (version.kind !== 'workflow') {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `${ref.id} 不是 Workflow 资产`);
    }
    if (version.version !== ref.version) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `定时任务只能绑定当前版本：当前 ${version.version}，请求 ${ref.version}`,
      );
    }
    if (version.contentHash !== ref.contentHash) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `Workflow ${ref.id}@${ref.version} 的内容哈希不匹配`,
      );
    }
    // `get(id)` 读 CURRENT 指针；能对上版本即当前已发布版本。索引里的 status
    // 只是缓存，索引损坏时不能据此把已发布 Workflow 误判为候选。
    const file = version.files.find((entry) => entry.path === 'workflow.json');
    if (file === undefined) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `Workflow ${ref.id} 缺少 workflow.json`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(file.data));
    } catch (cause) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, 'workflow.json 不是合法 JSON', { cause });
    }
    const parsed = workflowSchema.safeParse(raw);
    if (!parsed.success) {
      throw new CapyAgentError(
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
      } else if (error instanceof CapyAgentError) {
        throw error;
      } else {
        throw new CapyAgentError(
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
    const write = this.writeChain.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`);
    });
    // 失败交给本次提交者；队列只负责串行化，不能让后续写入和退出一并失败。
    this.writeChain = write.catch(() => undefined);
    await write;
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

  private mustSessionIn(sessions: readonly StoredSession[], sessionId: string): StoredSession {
    const found = sessions.find((entry) => entry.sessionId === sessionId);
    if (found === undefined) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `会话不存在：${sessionId}`);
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
    // The authoritative prompt carries `prompt` and must reach the renderer;
    // only the loop's later duplicate (same authId, no prompt) is suppressed.
    if (
      event.type === 'authorization.required' &&
      event.prompt === undefined &&
      gate.owns(event.authId)
    ) {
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

  private snapshotFromEvents(runId: string): BudgetSnapshot | undefined {
    const recent = this.broker.recent(runId);
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      const event = recent[i]?.event;
      if (event?.type === 'checkpoint.written') return event.budget;
      if (event?.type === 'budget.updated') {
        const { stepsUsed, durationMs, tokensUsed, costUsed } = event;
        return { stepsUsed, durationMs, tokensUsed, costUsed };
      }
    }
    return undefined;
  }

  private async finishRun(
    active: ActiveRun,
    result: LoopResult | undefined,
    error: unknown,
  ): Promise<void> {
    const endedAt = this.nowIso();
    active.gate.denyAll();
    await this.pluginHost.endRun().catch(() => undefined);

    const terminal: TerminalState = result?.terminal ?? 'Failed';
    const errorCode: ErrorCode | undefined =
      result?.errorCode ??
      (error instanceof CapyAgentError
        ? error.code
        : error === undefined
          ? undefined
          : ERROR.IPC_INTERNAL_ERROR);
    const reason =
      result?.reason ??
      (error === undefined ? undefined : error instanceof Error ? error.message : String(error));
    const tracePath = active.tracePath;

    const session = this.mustSessionIn(await this.loadSessions(), active.sessionId);

    const extras: StoredRunExtras = {
      sessionId: active.sessionId,
      mode: active.mode,
      startedAt: active.startedAt,
      ...(active.mode === 'work' || !('gameProfileRef' in active.config)
        ? {}
        : { gameProfileRef: active.config.gameProfileRef }),
      ...(active.workspace === undefined ? {} : { workspaceRoot: active.workspace.root }),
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

    const summary = terminal === 'Done' ? active.reply || '运行完成' : `运行结束：${terminal}`;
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
    const end = {
      type: 'run.ended' as const,
      runId: active.runId,
      stepId: active.endStepId ?? '',
      timestamp: endedAt,
    };
    let event: RunEvent = {
      ...end,
      state: terminal,
      terminal,
      ...(reason === undefined ? {} : { reason }),
      ...(errorCode === undefined ? {} : { errorCode }),
    };
    try {
      await this.commitSession(updated);
    } catch (cause) {
      event = {
        ...end,
        state: 'Failed',
        terminal: 'Failed',
        reason: '无法保存运行结果，请检查数据目录',
        errorCode: ERROR.IPC_INTERNAL_ERROR,
      };
      throw cause;
    } finally {
      this.activeRuns.delete(active.runId);
      this.broker.emit(event);
      this.broker.finish(active.runId);
    }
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
        code: error instanceof CapyAgentError ? error.code : ERROR.DEVICE_PROBE_FAILED,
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
    while (this.starting || this.finishing.size > 0) {
      if (this.starting) await this.starting.catch(() => undefined);
      else await Promise.all(this.finishing);
    }
    await this.writeChain;
  }

  async dispose(): Promise<void> {
    this.closing = true;
    this.workWindows.clear();
    this.stopScheduleTicker();
    for (const senderId of this.modelSenders) this.releaseModelSender(senderId);
    this.abortModelDiscovery(undefined);
    this.modelVerifications.clear();
    // 录制是人手动结束的；退出时先停掉并等 Trace 收尾，别让半条录制悬着。
    for (const entry of [...this.activeRecordings.values()]) {
      await this.stopRecording({ recordingId: entry.recordingId }).catch(() => undefined);
    }
    // 候选验证占用启动槽直到复跑结束，必须先取消才能等待；普通运行只等到控制器登记。
    for (const controller of this.candidateValidations.values()) {
      controller.abort('cancelled');
    }
    await this.starting?.catch(() => undefined);
    for (const { runId } of this.activeRuns.values()) await this.stopRun({ runId });
    await this.waitForIdle();
    for (const view of this.pluginTransport.listServers()) {
      if (view.state === 'connected' || view.enabled) {
        await this.pluginHost.disableServer(view.id, 'service_disposed').catch(() => undefined);
      }
    }
    this.broker.dispose();
    await this.devicePromise?.catch(() => undefined);
    await this.query?.close().catch(() => undefined);
    await this.device?.dispose().catch(() => undefined);
    this.recognitionRuntime?.dispose();
  }
}
