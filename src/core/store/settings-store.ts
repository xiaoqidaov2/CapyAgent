import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { EndpointUrlError, normalizeEndpointUrl } from '../../contracts/endpoint.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  type SettingsUpdate,
  type SettingsView,
  settingsLanguageSchema,
  settingsUpdateSchema,
} from '../../contracts/ipc.js';
import type { Clock } from '../loop/ports.js';
import { appendLineDurable, isErrnoCode, writeFileAtomic } from '../trace/fs-utils.js';
import { isRecord } from '../trace/json.js';

/**
 * 单一配置源：`<dataRoot>/settings.json` v2（TRD §3.12、§9.3、§9.4）。
 *
 * 持久化形状（0.2.0，schemaVersion 2）：
 *
 *   { schemaVersion: 2, rev, language, endpoint: { id, baseUrl, credentialRef? },
 *     modelId, selection, limits, permissionMode, rules, updatedAt }
 *
 * 边界：
 *  - `credentialRef` 只是主进程/CLI 内部的凭据引用；`ConfigView` 永不暴露它，
 *    只暴露 `hasKey`、非敏感字段与凭据来源。
 *  - 密钥永远不进入本文件、审计、事务日志或错误消息。
 *  - v1 文件按显式解码后迁移为 v2；未知版本只读拒绝（不覆盖原文件）。
 *  - 所有读改写经数据根互斥锁（进程内队列 + 跨进程锁文件）串行化。
 */

export const SETTINGS_FILE = 'settings.json';
export const SETTINGS_AUDIT_FILE = 'settings-audit.jsonl';
export const SETTINGS_LOCK_FILE = '.config.lock';
export const SETTINGS_HISTORY_FILE = 'settings-history.json';

export const DEFAULT_ENDPOINT_ID = 'default';
export const DEFAULT_ENDPOINT_BASE_URL = 'https://api.deepseek.com';
export const DEFAULT_MODEL_ID = 'auto';

export const DEFAULT_SETTINGS: SettingsView = Object.freeze({ language: 'zh-CN' });

const MAX_BASE_URL_LENGTH = 2048;
const MAX_ENDPOINT_ID_LENGTH = 120;
const MAX_MODEL_ID_LENGTH = 256;
const MAX_CREDENTIAL_REF_LENGTH = 512;
const MAX_SECRET_LENGTH = 8192;

export type SettingsLanguage = 'zh-CN';
export type SelectionMode = 'auto' | 'pinned';
export type PermissionMode = 'observe' | 'ask' | 'rules';
export type CredentialSource = 'vault' | 'session-env' | 'none';

export type ModelLimits = {
  readonly contextWindowTokens: number | null;
  readonly maxOutputTokens: number | null;
};

export type EndpointConfig = {
  readonly id: string;
  /** An existing ref may still be bound to this exact persisted URL. Views use the canonical URL. */
  readonly baseUrl: string;
  readonly credentialRef?: string;
};

export type ConfigRule = {
  readonly ruleId: string;
  readonly principal: string;
  readonly workspace: string;
  readonly exeRealPath: string;
  readonly exeHash: string;
  readonly argv: readonly string[];
  readonly cwdRealPath: string;
  readonly envDigest: string;
  readonly toolVersion: string;
  readonly scopeRev: number;
  readonly expiresAt: string;
  readonly unattended: boolean;
};

export type StoredSettingsV2 = {
  readonly schemaVersion: 2;
  readonly rev: number;
  readonly language: SettingsLanguage;
  readonly endpoint: EndpointConfig;
  readonly modelId: string;
  readonly selection: SelectionMode;
  readonly limits: ModelLimits;
  readonly permissionMode: PermissionMode;
  readonly rules: readonly ConfigRule[];
  readonly updatedAt: string;
  /** 仅用于从 v1 迁移保留的旧显示名；新配置不再写它。 */
  readonly modelProfileName?: string;
};

/** 对外只读配置视图：不含 `credentialRef` 或任何密钥。 */
export type ConfigView = {
  readonly schemaVersion: 2;
  readonly rev: number;
  readonly language: SettingsLanguage;
  readonly endpoint: { readonly id: string; readonly baseUrl: string };
  readonly modelId: string;
  readonly selection: SelectionMode;
  readonly limits: ModelLimits;
  readonly permissionMode: PermissionMode;
  readonly rules: readonly ConfigRule[];
  readonly updatedAt: string;
  readonly hasKey: boolean;
  readonly credentialSource: CredentialSource;
  readonly modelProfileName?: string;
};

export type EndpointPatch = { readonly baseUrl: string };

export type LimitsPatch = {
  readonly contextWindowTokens?: number | null;
  readonly maxOutputTokens?: number | null;
};

/**
 * 配置补丁。`apiKey` 是只写字段：只进入凭据库，绝不写入 settings/审计/事务日志；
 * `null` 表示撤销当前凭据。
 */
export type ConfigPatch = {
  readonly language?: SettingsLanguage;
  readonly endpoint?: EndpointPatch;
  readonly modelId?: string;
  readonly selection?: SelectionMode;
  readonly limits?: LimitsPatch;
  readonly permissionMode?: PermissionMode;
  readonly rules?: readonly ConfigRule[];
  readonly modelProfileName?: string;
  readonly apiKey?: string | null;
};

export type CredentialStatusInfo = {
  readonly hasKey: boolean;
  readonly credentialSource: CredentialSource;
};

export type SettingsAuditLine = {
  readonly schemaVersion: 2;
  readonly txnId: string;
  readonly at: string;
  readonly who: string;
  readonly rev: number;
  readonly changed: readonly string[];
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
};

const DEFAULT_LIMITS: ModelLimits = Object.freeze({
  contextWindowTokens: null,
  maxOutputTokens: null,
});

function invalid(message: string, detail?: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.CONTRACT_PARAM_INVALID,
    message,
    detail === undefined ? {} : { detail },
  );
}

function assertAllowedKeys(
  source: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(source)) {
    if (!allowed.includes(key)) {
      throw invalid(`${label} 含未知字段 ${key}`, key);
    }
  }
}

function parseStringField(
  source: Record<string, unknown>,
  key: string,
  label: string,
  maxLength: number,
): string {
  const value = source[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid(`${label}.${key} 必须是非空字符串`, key);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw invalid(`${label}.${key} 超过 ${maxLength} 字符`, key);
  }
  return trimmed;
}

function optionalStringField(
  source: Record<string, unknown>,
  key: string,
  label: string,
  maxLength: number,
): string | undefined {
  if (!(key in source) || source[key] === undefined) return undefined;
  return parseStringField(source, key, label, maxLength);
}

function parseNonNegativeInt(value: unknown, label: string, key?: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalid(`${label} 必须是非负整数`, key);
  }
  return value;
}

function parsePositiveIntOrNull(value: unknown, label: string, key?: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalid(`${label} 必须是正整数或 null`, key);
  }
  return value;
}

function parseIsoDateTime(value: unknown, label: string, key?: string): string {
  if (typeof value !== 'string' || value.length === 0 || Number.isNaN(Date.parse(value))) {
    throw invalid(`${label} 必须是 ISO 时间字符串`, key);
  }
  return value;
}

/** Apply config input bounds and translate endpoint validation to the settings contract. */
export function normalizeEndpointBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_BASE_URL_LENGTH) {
    throw invalid(`endpoint.baseUrl 超过 ${MAX_BASE_URL_LENGTH} 字符`, 'baseUrl');
  }
  try {
    return normalizeEndpointUrl(trimmed);
  } catch (error) {
    if (error instanceof EndpointUrlError) throw invalid(error.message, 'baseUrl');
    throw error;
  }
}

function parseModelLimits(value: unknown, label: string): ModelLimits {
  if (!isRecord(value)) throw invalid(`${label} 必须是对象`, 'limits');
  assertAllowedKeys(value, ['contextWindowTokens', 'maxOutputTokens'], label);
  return {
    contextWindowTokens: parsePositiveIntOrNull(
      value.contextWindowTokens,
      `${label}.contextWindowTokens`,
      'contextWindowTokens',
    ),
    maxOutputTokens: parsePositiveIntOrNull(
      value.maxOutputTokens,
      `${label}.maxOutputTokens`,
      'maxOutputTokens',
    ),
  };
}

function parseLimitsPatch(value: unknown): LimitsPatch {
  if (!isRecord(value)) throw invalid('limits 必须是对象', 'limits');
  assertAllowedKeys(value, ['contextWindowTokens', 'maxOutputTokens'], 'limits');
  const patch: { contextWindowTokens?: number | null; maxOutputTokens?: number | null } = {};
  if ('contextWindowTokens' in value) {
    patch.contextWindowTokens = parsePositiveIntOrNull(
      value.contextWindowTokens,
      'limits.contextWindowTokens',
      'limits',
    );
  }
  if ('maxOutputTokens' in value) {
    patch.maxOutputTokens = parsePositiveIntOrNull(
      value.maxOutputTokens,
      'limits.maxOutputTokens',
      'limits',
    );
  }
  if (Object.keys(patch).length === 0) throw invalid('limits 至少需要一个字段', 'limits');
  return patch;
}

const RULE_KEYS = [
  'ruleId',
  'principal',
  'workspace',
  'exeRealPath',
  'exeHash',
  'argv',
  'cwdRealPath',
  'envDigest',
  'toolVersion',
  'scopeRev',
  'expiresAt',
  'unattended',
] as const;

function parseConfigRule(value: unknown, label: string): ConfigRule {
  if (!isRecord(value)) throw invalid(`${label} 必须是对象`, 'rules');
  assertAllowedKeys(value, RULE_KEYS, label);
  if (!Array.isArray(value.argv) || value.argv.some((entry) => typeof entry !== 'string')) {
    throw invalid(`${label}.argv 必须是字符串数组`, 'rules');
  }
  if (typeof value.unattended !== 'boolean') {
    throw invalid(`${label}.unattended 必须是布尔值`, 'rules');
  }
  return {
    ruleId: parseStringField(value, 'ruleId', label, 128),
    principal: parseStringField(value, 'principal', label, 256),
    workspace: parseStringField(value, 'workspace', label, 1024),
    exeRealPath: parseStringField(value, 'exeRealPath', label, 1024),
    exeHash: parseStringField(value, 'exeHash', label, 128),
    argv: [...value.argv],
    cwdRealPath: parseStringField(value, 'cwdRealPath', label, 1024),
    envDigest: parseStringField(value, 'envDigest', label, 128),
    toolVersion: parseStringField(value, 'toolVersion', label, 128),
    scopeRev: parseNonNegativeInt(value.scopeRev, `${label}.scopeRev`, 'rules'),
    expiresAt: parseIsoDateTime(value.expiresAt, `${label}.expiresAt`, 'rules'),
    unattended: value.unattended,
  };
}

function parseRules(value: unknown): readonly ConfigRule[] {
  if (!Array.isArray(value)) throw invalid('rules 必须是数组', 'rules');
  return value.map((entry, index) => parseConfigRule(entry, `rules[${index}]`));
}

function parseEndpoint(value: unknown): EndpointConfig {
  if (!isRecord(value)) throw invalid('endpoint 必须是对象', 'endpoint');
  assertAllowedKeys(value, ['id', 'baseUrl', 'credentialRef'], 'endpoint');
  const id = parseStringField(value, 'id', 'endpoint', MAX_ENDPOINT_ID_LENGTH);
  const baseUrlRaw = parseStringField(value, 'baseUrl', 'endpoint', MAX_BASE_URL_LENGTH);
  const baseUrl = normalizeEndpointBaseUrl(baseUrlRaw);
  const credentialRef = optionalStringField(
    value,
    'credentialRef',
    'endpoint',
    MAX_CREDENTIAL_REF_LENGTH,
  );
  return credentialRef === undefined ? { id, baseUrl } : { id, baseUrl: baseUrlRaw, credentialRef };
}

function viewOfEndpoint(endpoint: EndpointConfig): ConfigView['endpoint'] {
  return { id: endpoint.id, baseUrl: normalizeEndpointBaseUrl(endpoint.baseUrl) };
}

export function defaultStoredSettings(updatedAt: string): StoredSettingsV2 {
  return {
    schemaVersion: 2,
    rev: 0,
    language: 'zh-CN',
    endpoint: { id: DEFAULT_ENDPOINT_ID, baseUrl: DEFAULT_ENDPOINT_BASE_URL },
    modelId: DEFAULT_MODEL_ID,
    selection: 'auto',
    limits: { ...DEFAULT_LIMITS },
    permissionMode: 'ask',
    rules: [],
    updatedAt,
  };
}

export type ParsedStoredSettings =
  | { readonly doc: StoredSettingsV2; readonly migratedFrom: undefined }
  | { readonly doc: StoredSettingsV2; readonly migratedFrom: 1 };

/** 解码持久化形状：v2 直接校验；v1 显式转换并保留旧字段。 */
export function parseStoredSettings(raw: unknown): ParsedStoredSettings {
  if (!isRecord(raw)) throw invalid('settings.json 必须是对象');
  const version = raw.schemaVersion;
  if (version === 1) {
    assertAllowedKeys(
      raw,
      ['schemaVersion', 'modelProfileName', 'defaultBudget', 'language', 'updatedAt'],
      'settings.json',
    );
    const languageParsed = settingsLanguageSchema.safeParse(raw.language);
    if (!languageParsed.success) throw invalid('settings.json.language 只支持 zh-CN', 'language');
    const updatedAt = parseIsoDateTime(raw.updatedAt, 'settings.json.updatedAt', 'updatedAt');
    const modelProfileName = optionalStringField(raw, 'modelProfileName', 'settings.json', 120);
    const base = defaultStoredSettings(updatedAt);
    const doc: StoredSettingsV2 = {
      ...base,
      rev: 1,
      language: languageParsed.data,
      ...(modelProfileName === undefined ? {} : { modelProfileName }),
    };
    return { doc, migratedFrom: 1 };
  }
  if (version !== 2) {
    throw new CapyAgentError(
      ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
      `settings.json schemaVersion ${String(version)} 不受支持（只读隔离）`,
    );
  }
  assertAllowedKeys(
    raw,
    [
      'schemaVersion',
      'rev',
      'language',
      'endpoint',
      'modelId',
      'selection',
      'limits',
      'defaultBudget',
      'permissionMode',
      'rules',
      'updatedAt',
      'modelProfileName',
    ],
    'settings.json',
  );
  const rev = parseNonNegativeInt(raw.rev, 'settings.json.rev', 'rev');
  const languageParsed = settingsLanguageSchema.safeParse(raw.language);
  if (!languageParsed.success) throw invalid('settings.json.language 只支持 zh-CN', 'language');
  const endpoint = parseEndpoint(raw.endpoint);
  const modelId = parseStringField(raw, 'modelId', 'settings.json', MAX_MODEL_ID_LENGTH);
  if (raw.selection !== 'auto' && raw.selection !== 'pinned') {
    throw invalid('settings.json.selection 必须是 auto 或 pinned', 'selection');
  }
  const limits = parseModelLimits(raw.limits, 'settings.json.limits');
  if (
    raw.permissionMode !== 'observe' &&
    raw.permissionMode !== 'ask' &&
    raw.permissionMode !== 'rules'
  ) {
    throw invalid('settings.json.permissionMode 必须是 observe/ask/rules', 'permissionMode');
  }
  const rules = parseRules(raw.rules);
  const updatedAt = parseIsoDateTime(raw.updatedAt, 'settings.json.updatedAt', 'updatedAt');
  const modelProfileName = optionalStringField(raw, 'modelProfileName', 'settings.json', 120);
  const doc: StoredSettingsV2 = {
    schemaVersion: 2,
    rev,
    language: languageParsed.data,
    endpoint,
    modelId,
    selection: raw.selection,
    limits,
    permissionMode: raw.permissionMode,
    rules,
    updatedAt,
    ...(modelProfileName === undefined ? {} : { modelProfileName }),
  };
  return { doc, migratedFrom: undefined };
}

const PATCH_KEYS = [
  'language',
  'endpoint',
  'modelId',
  'selection',
  'limits',
  'permissionMode',
  'rules',
  'modelProfileName',
  'apiKey',
] as const;

/** 严格校验配置补丁；拒绝未知字段、原始 `credentialRef` 与空补丁。 */
export function parseConfigPatch(raw: unknown): ConfigPatch {
  if (!isRecord(raw)) throw invalid('配置补丁必须是对象');
  assertAllowedKeys(raw, PATCH_KEYS, 'configPatch');
  const present = PATCH_KEYS.filter((key) => raw[key] !== undefined);
  if (present.length === 0) throw invalid('配置补丁至少需要一个字段');

  const patch: {
    language?: SettingsLanguage;
    endpoint?: EndpointPatch;
    modelId?: string;
    selection?: SelectionMode;
    limits?: LimitsPatch;
    permissionMode?: PermissionMode;
    rules?: readonly ConfigRule[];
    modelProfileName?: string;
    apiKey?: string | null;
  } = {};

  if ('language' in raw && raw.language !== undefined) {
    if (raw.language !== 'zh-CN') throw invalid('language 只支持 zh-CN', 'language');
    patch.language = 'zh-CN';
  }
  if ('endpoint' in raw && raw.endpoint !== undefined) {
    if (!isRecord(raw.endpoint)) throw invalid('endpoint 必须是对象', 'endpoint');
    assertAllowedKeys(raw.endpoint, ['baseUrl'], 'endpoint');
    const baseUrl = parseStringField(raw.endpoint, 'baseUrl', 'endpoint', MAX_BASE_URL_LENGTH);
    patch.endpoint = { baseUrl: normalizeEndpointBaseUrl(baseUrl) };
  }
  if ('modelId' in raw && raw.modelId !== undefined) {
    patch.modelId = parseStringField(raw, 'modelId', 'configPatch', MAX_MODEL_ID_LENGTH);
  }
  if ('selection' in raw && raw.selection !== undefined) {
    if (raw.selection !== 'auto' && raw.selection !== 'pinned') {
      throw invalid('selection 必须是 auto 或 pinned', 'selection');
    }
    patch.selection = raw.selection;
  }
  if ('limits' in raw && raw.limits !== undefined) {
    patch.limits = parseLimitsPatch(raw.limits);
  }
  if ('permissionMode' in raw && raw.permissionMode !== undefined) {
    if (
      raw.permissionMode !== 'observe' &&
      raw.permissionMode !== 'ask' &&
      raw.permissionMode !== 'rules'
    ) {
      throw invalid('permissionMode 必须是 observe/ask/rules', 'permissionMode');
    }
    patch.permissionMode = raw.permissionMode;
  }
  if ('rules' in raw && raw.rules !== undefined) {
    patch.rules = parseRules(raw.rules);
  }
  if ('modelProfileName' in raw && raw.modelProfileName !== undefined) {
    patch.modelProfileName = parseStringField(raw, 'modelProfileName', 'configPatch', 120);
  }
  if ('apiKey' in raw && raw.apiKey !== undefined) {
    if (raw.apiKey === null) {
      patch.apiKey = null;
    } else if (typeof raw.apiKey !== 'string') {
      throw invalid('apiKey 必须是字符串或 null', 'apiKey');
    } else {
      const trimmed = raw.apiKey.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_SECRET_LENGTH) {
        throw invalid('apiKey 必须是非空字符串', 'apiKey');
      }
      patch.apiKey = trimmed;
    }
  }
  return patch;
}

function cloneRules(rules: readonly ConfigRule[]): ConfigRule[] {
  return rules.map((rule) => ({ ...rule, argv: [...rule.argv] }));
}

export function cloneStoredSettings(doc: StoredSettingsV2): StoredSettingsV2 {
  return {
    schemaVersion: 2,
    rev: doc.rev,
    language: doc.language,
    endpoint: {
      id: doc.endpoint.id,
      baseUrl: doc.endpoint.baseUrl,
      ...(doc.endpoint.credentialRef === undefined
        ? {}
        : { credentialRef: doc.endpoint.credentialRef }),
    },
    modelId: doc.modelId,
    selection: doc.selection,
    limits: { ...doc.limits },
    permissionMode: doc.permissionMode,
    rules: cloneRules(doc.rules),
    updatedAt: doc.updatedAt,
    ...(doc.modelProfileName === undefined ? {} : { modelProfileName: doc.modelProfileName }),
  };
}

/** View 只包含非敏感字段、hasKey 与凭据来源；不含 credentialRef。 */
export function viewOfStoredSettings(
  doc: StoredSettingsV2,
  status: CredentialStatusInfo,
): ConfigView {
  return {
    schemaVersion: 2,
    rev: doc.rev,
    language: doc.language,
    endpoint: viewOfEndpoint(doc.endpoint),
    modelId: doc.modelId,
    selection: doc.selection,
    limits: { ...doc.limits },
    permissionMode: doc.permissionMode,
    rules: cloneRules(doc.rules),
    updatedAt: doc.updatedAt,
    hasKey: status.hasKey,
    credentialSource: status.credentialSource,
    ...(doc.modelProfileName === undefined ? {} : { modelProfileName: doc.modelProfileName }),
  };
}

export function sanitizedStateOf(
  doc: StoredSettingsV2,
  status: CredentialStatusInfo,
): Record<string, unknown> {
  return {
    language: doc.language,
    endpoint: viewOfEndpoint(doc.endpoint),
    modelId: doc.modelId,
    selection: doc.selection,
    limits: { ...doc.limits },
    permissionMode: doc.permissionMode,
    rules: cloneRules(doc.rules),
    credential: { hasKey: status.hasKey, credentialSource: status.credentialSource },
    ...(doc.modelProfileName === undefined ? {} : { modelProfileName: doc.modelProfileName }),
  };
}

export function projectChangedState(
  state: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (state[field] !== undefined) out[field] = state[field];
  }
  if (fields.includes('endpoint') && state.endpoint !== undefined) {
    // 双保险：审计投影永远不带 credentialRef。
    const endpoint = state.endpoint as { id?: unknown; baseUrl?: unknown };
    out.endpoint = { id: endpoint.id, baseUrl: endpoint.baseUrl };
  }
  return out;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const CONFIG_FIELDS = [
  'language',
  'endpoint',
  'modelId',
  'selection',
  'limits',
  'permissionMode',
  'rules',
  'credential',
  'modelProfileName',
] as const;

export function changedConfigFields(
  before: StoredSettingsV2,
  beforeStatus: CredentialStatusInfo,
  after: StoredSettingsV2,
  afterStatus: CredentialStatusInfo,
): string[] {
  const beforeState = sanitizedStateOf(before, beforeStatus);
  const afterState = sanitizedStateOf(after, afterStatus);
  return CONFIG_FIELDS.filter((field) => !sameJson(beforeState[field], afterState[field]));
}

export type SettingsStoreOptions = {
  readonly clock?: Clock;
  /** 审计里的操作者：`gui` 或 `cli`；不接受来自 IPC 载荷的自报身份。 */
  readonly actor?: string;
};

type LegacyField = 'modelProfileName' | 'language';

function legacyViewOf(doc: StoredSettingsV2): SettingsView {
  return {
    ...(doc.modelProfileName === undefined ? {} : { modelProfileName: doc.modelProfileName }),
    language: doc.language,
  };
}

function legacySliceOf(view: SettingsView, fields: readonly LegacyField[]): Partial<SettingsView> {
  const slice: Partial<SettingsView> = {};
  if (fields.includes('modelProfileName') && view.modelProfileName !== undefined) {
    slice.modelProfileName = view.modelProfileName;
  }
  if (fields.includes('language')) slice.language = view.language;
  return slice;
}

/* ------------------------------------------------------------------ locking */

const lockQueues = new Map<string, Promise<void>>();

export type DataRootLockOptions = {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly retryMs?: number;
};

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, 'EPERM');
  }
}

async function acquireFileLock(
  root: string,
  options: DataRootLockOptions,
): Promise<{ readonly release: () => Promise<void> }> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryMs = options.retryMs ?? 25;
  const lockPath = path.join(root, SETTINGS_LOCK_FILE);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  const payload = `${JSON.stringify({ token, pid: process.pid, at: Date.now() })}\n`;

  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      return {
        release: async () => {
          try {
            const raw = await readFile(lockPath, 'utf8');
            const parsed = JSON.parse(raw) as { token?: unknown };
            if (parsed.token === token) await unlink(lockPath);
          } catch (error) {
            if (!isErrnoCode(error, 'ENOENT')) {
              // Another owner may have reclaimed a stale lock; never delete it blindly.
            }
          }
        },
      };
    } catch (error) {
      if (!isErrnoCode(error, 'EEXIST')) {
        throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, '无法获取配置锁', {
          detail: 'config_lock',
          cause: error,
        });
      }
      try {
        // A crashed owner (e.g. SIGKILL mid-write) leaves a fresh lock file
        // behind; reclaim it as soon as its pid is provably dead instead of
        // waiting out staleMs past the acquire timeout. Same rule as the
        // trace data-root lock in fs-utils.
        const owner = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: unknown };
        if (
          typeof owner.pid === 'number' &&
          Number.isInteger(owner.pid) &&
          owner.pid > 0 &&
          owner.pid !== process.pid &&
          !isProcessAlive(owner.pid)
        ) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch {
        // Torn/malformed lock payload: fall through to the mtime rule.
      }
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
      } catch (statError) {
        if (isErrnoCode(statError, 'ENOENT')) continue;
      }
      if (Date.now() >= deadline) {
        throw new CapyAgentError(ERROR.SCHED_LOCK_CONFLICT, '配置锁被其他进程占用', {
          detail: 'config_lock',
        });
      }
      await delay(retryMs);
    }
  }
}

/**
 * 数据根互斥锁：同一路径先在进程内排队，再用 O_EXCL 锁文件跨进程互斥。
 * 读、比较 rev、写与审计都必须在这把锁内完成。
 */
export async function withDataRootLock<T>(
  root: string,
  fn: () => Promise<T>,
  options: DataRootLockOptions = {},
): Promise<T> {
  const resolved = path.resolve(root);
  const previous = lockQueues.get(resolved) ?? Promise.resolve();
  const { promise: gate, resolve: releaseGate } = Promise.withResolvers<void>();
  const tail = previous.then(
    () => gate,
    () => gate,
  );
  lockQueues.set(resolved, tail);
  await previous.catch(() => undefined);
  let releaseFile: (() => Promise<void>) | undefined;
  try {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
    const lock = await acquireFileLock(resolved, options);
    releaseFile = lock.release;
    return await fn();
  } finally {
    try {
      await releaseFile?.();
    } finally {
      releaseGate();
      if (lockQueues.get(resolved) === tail) lockQueues.delete(resolved);
    }
  }
}

/* -------------------------------------------------------------- file access */

export function settingsFilePath(root: string): string {
  return path.join(path.resolve(root), SETTINGS_FILE);
}

export function settingsAuditPath(root: string): string {
  return path.join(path.resolve(root), SETTINGS_AUDIT_FILE);
}

export async function readStoredSettingsFile(
  root: string,
  onStoredV2?: (raw: unknown) => void,
): Promise<ParsedStoredSettings | null> {
  let raw: string;
  try {
    raw = await readFile(settingsFilePath(root), 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'settings.json 无法读取', {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'settings.json 不是合法 JSON', {
      cause,
    });
  }
  const result = parseStoredSettings(parsed);
  // Recovery digests the installed bytes' JSON shape, not the upgraded live document.
  if (result.migratedFrom === undefined) onStoredV2?.(parsed);
  return result;
}

/**
 * 审计按事务 ID 幂等补写：已有同 txnId 的行直接跳过，避免恢复重放制造重复记录。
 */
export async function appendAuditIdempotent(
  auditFile: string,
  line: SettingsAuditLine,
): Promise<'appended' | 'exists'> {
  let existing = '';
  try {
    existing = await readFile(auditFile, 'utf8');
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      throw new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, 'settings 审计无法读取', {
        cause: error,
      });
    }
  }
  if (existing.length > 0) {
    for (const rawLine of existing.split('\n')) {
      if (rawLine.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(rawLine) as { txnId?: unknown };
        if (parsed.txnId === line.txnId) return 'exists';
      } catch {
        // 损坏的旧行不阻塞新的审计写入；修复属于 T07 的日志工具。
      }
    }
  }
  await appendLineDurable(auditFile, `${JSON.stringify(line)}\n`);
  return 'appended';
}

export async function sweepSettingsTempFiles(root: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return;
    throw error;
  }
  const prefix = `${SETTINGS_FILE}.tmp-`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    await unlink(path.join(root, entry)).catch(() => undefined);
  }
}

/* --------------------------------------------------------- legacy v1 facade */

/**
 * 旧版 `SettingsStore` 兼容门面：主进程旧调用点仍可读写
 * `modelProfileName/language`，底层已统一落到 v2 settings.json。
 * 新代码应使用 `ConfigAuthority`（含凭据事务与 rev 比较）。
 */
export class SettingsStore {
  private readonly root: string;
  private readonly file: string;
  private readonly auditFile: string;
  private readonly clock: Clock;
  private readonly actor: string;

  constructor(root: string, options: SettingsStoreOptions = {}) {
    this.root = path.resolve(root);
    this.file = path.join(this.root, SETTINGS_FILE);
    this.auditFile = path.join(this.root, SETTINGS_AUDIT_FILE);
    this.clock = options.clock ?? { now: () => Date.now() };
    this.actor = options.actor ?? 'local';
  }

  async get(): Promise<SettingsView> {
    return withDataRootLock(this.root, async () => {
      const parsed = await readStoredSettingsFile(this.root);
      return parsed === null ? { ...DEFAULT_SETTINGS } : legacyViewOf(parsed.doc);
    });
  }

  /**
   * 更新 v2 文档并递增 rev，审计含 txnId/who/at/changed。
   * 非法字段先被 Zod 拒绝；同值写入是 no-op。
   */
  async set(input: SettingsUpdate): Promise<SettingsView> {
    const parsedInput = settingsUpdateSchema.safeParse(input);
    if (!parsedInput.success) {
      const detail = parsedInput.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ');
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `设置不合法：${detail}`);
    }
    const patch = parsedInput.data;

    return withDataRootLock(this.root, async () => {
      const stored = await readStoredSettingsFile(this.root);
      const currentDoc = stored === null ? defaultStoredSettings(this.nowIso()) : stored.doc;
      const currentView = legacyViewOf(currentDoc);
      const fields = Object.keys(patch) as LegacyField[];
      const changed = fields.filter((field) => !sameJson(patch[field], currentView[field]));
      if (changed.length === 0) return currentView;

      const nextDoc: StoredSettingsV2 = {
        ...currentDoc,
        rev: currentDoc.rev + 1,
        language: patch.language ?? currentDoc.language,
        updatedAt: this.nowIso(),
        ...(patch.modelProfileName === undefined
          ? currentDoc.modelProfileName === undefined
            ? {}
            : { modelProfileName: currentDoc.modelProfileName }
          : { modelProfileName: patch.modelProfileName }),
      };
      const nextView = legacyViewOf(nextDoc);
      await writeFileAtomic(this.file, `${JSON.stringify(nextDoc, null, 2)}\n`, 0o600);
      const audit: SettingsAuditLine = {
        schemaVersion: 2,
        txnId: randomUUID(),
        at: nextDoc.updatedAt,
        who: this.actor,
        rev: nextDoc.rev,
        changed,
        before: legacySliceOf(currentView, changed) as Record<string, unknown>,
        after: legacySliceOf(nextView, changed) as Record<string, unknown>,
      };
      await appendAuditIdempotent(this.auditFile, audit);
      return nextView;
    });
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }
}
