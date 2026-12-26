import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { Clock } from '../core/loop/ports.js';
import { RevisionedPromiseCache } from '../core/probe/cache.js';
import {
  appendAuditIdempotent,
  type ConfigPatch,
  type ConfigRule,
  type ConfigView,
  type CredentialStatusInfo,
  changedConfigFields,
  cloneStoredSettings,
  defaultStoredSettings,
  type ModelLimits,
  type PermissionMode,
  parseConfigPatch,
  parseStoredSettings,
  projectChangedState,
  readStoredSettingsFile,
  SETTINGS_AUDIT_FILE,
  SETTINGS_FILE,
  SETTINGS_HISTORY_FILE,
  type SelectionMode,
  type SettingsAuditLine,
  type SettingsLanguage,
  type StoredSettingsV2,
  sanitizedStateOf,
  settingsAuditPath,
  settingsFilePath,
  sweepSettingsTempFiles,
  viewOfStoredSettings,
  withDataRootLock,
} from '../core/store/settings-store.js';
import { isErrnoCode, writeFileAtomic } from '../core/trace/fs-utils.js';
import { isRecord } from '../core/trace/json.js';
import {
  type CredentialScope,
  type CredentialVault,
  credentialRefFor,
  credentialScopeForEndpoint,
  currentOsUserName,
  type SessionCredentialBinding,
  sessionCredentialMatches,
  UnavailableCredentialVault,
} from './credential-vault.js';

/**
 * 单一配置权威（T03）。
 *
 * - `settings.json` v2 是唯一可写配置源（`gui-runtime.json` 只作历史输入，不双写）。
 * - `save(expectedRev, patch)` 在数据根互斥锁内串行完成：比较 rev → 写不含 Key 的
 *   意图日志 → vault 写入并按事务 ID 回读验证 → 临时配置 fsync → 同目录原子替换 →
 *   审计按事务 ID 幂等补写 → 回收旧引用。
 * - 重启或下一次操作按当前配置指针完成已提交事务或删除未提交项；未完成的后台事务
 *   不会返回成功。
 * - `snapshot(rev)` 返回只读快照：旧运行保留旧模型配置，不热换；凭据解析每次经过
 *   撤销集合与作用域校验，撤权后后续请求立即失败。
 */

export const CREDENTIAL_TRANSACTIONS_FILE = 'credential-transactions.json';

export type ConfigTransactionStage =
  | 'intent'
  | 'vault_written'
  | 'vault_verified'
  | 'config_staged'
  | 'config_replaced'
  | 'audit_written'
  | 'committed'
  | 'aborted';

export type ConfigStageHookName =
  | 'intent_persisted'
  | 'vault_written'
  | 'vault_verified'
  | 'config_staged'
  | 'config_replaced'
  | 'audit_written'
  | 'committed';

export type ConfigTransactionStatus = 'pending' | 'committed' | 'aborted';

export type CredentialTransaction = {
  readonly txnId: string;
  readonly oldRev: number;
  readonly rev: number;
  stage: ConfigTransactionStage;
  status: ConfigTransactionStatus;
  readonly oldCredentialRef?: string;
  readonly newCredentialRef?: string;
  readonly createdCredentialRef?: string;
  readonly oldEndpoint?: { readonly id: string; readonly baseUrl: string };
  readonly newEndpoint?: { readonly id: string; readonly baseUrl: string };
  readonly newConfigDigest: string;
  readonly changed: readonly string[];
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
  errorCode?: string;
  readonly startedAt: string;
  updatedAt: string;
};

type JournalDocument = {
  schemaVersion: 1;
  transactions: CredentialTransaction[];
};

type HistoryDocument = {
  schemaVersion: 1;
  snapshots: StoredSettingsV2[];
};

export type ConfigStageHook = (
  stage: ConfigStageHookName,
  info: { readonly txnId: string; readonly rev: number },
) => void | Promise<void>;

export type ConfigAuthorityOptions = {
  readonly clock?: Clock;
  readonly actor?: string;
  /** 系统凭据库；缺省用 Unavailable 占位（非密钥读取仍可用）。 */
  readonly vault?: CredentialVault;
  readonly userId?: string;
  /** CLI 显式会话环境变量：只绑定到匹配的 endpoint，不落盘。 */
  readonly sessionCredential?: SessionCredentialBinding;
  readonly onStage?: ConfigStageHook;
  readonly idFactory?: () => string;
  readonly lock?: {
    readonly timeoutMs?: number;
    readonly staleMs?: number;
    readonly retryMs?: number;
  };
  readonly maxJournalEntries?: number;
};

export type ConfigResourceKind = 'catalog' | 'device' | 'probe' | 'recognizer';

export type RunConfig = {
  readonly rev: number;
  /** 已提交配置的只读视图（不含 credentialRef）。 */
  readonly view: Readonly<ConfigView>;
  readonly endpoint: Readonly<{ id: string; baseUrl: string }>;
  readonly credentialRef: string | null;
  readonly scope: CredentialScope;
  readonly language: SettingsLanguage;
  readonly modelId: string;
  readonly selection: SelectionMode;
  readonly limits: Readonly<ModelLimits>;
  readonly permissionMode: PermissionMode;
  readonly rules: readonly ConfigRule[];
  readonly updatedAt: string;
  readonly hasKey: boolean;
  readonly credentialSource: ConfigView['credentialSource'];
  /**
   * 每次调用都重新校验撤销集合与端点作用域；这是内部快照的一部分，
   * 绝不序列化给模型，也不进入 Trace/日志。
   */
  resolveApiKey(): Promise<string>;
};

type CredentialAction = 'write' | 'remove' | 'drop' | 'keep' | 'none';

type CommitPlan = {
  readonly nextDoc: StoredSettingsV2;
  readonly secretToStore?: {
    readonly scope: CredentialScope;
    readonly secret: string;
    readonly ref: string;
  };
  readonly oldRefToClean?: { readonly scope: CredentialScope; readonly ref: string };
  readonly beforeStatus: CredentialStatusInfo;
  readonly afterStatus: CredentialStatusInfo;
  readonly changed: readonly string[];
  readonly before: Record<string, unknown>;
  readonly after: Record<string, unknown>;
};

function stageError(message: string, detail: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.STORE_ATOMIC_WRITE_FAILED, message, {
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

function invalidConfig(message: string, detail?: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.CONTRACT_PARAM_INVALID,
    message,
    detail === undefined ? {} : { detail },
  );
}

function errorCodeOf(error: unknown): string {
  if (error instanceof CapyAgentError) return error.code;
  return ERROR.STORE_ATOMIC_WRITE_FAILED;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function digestSettingsDocument(doc: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(doc)))
    .digest('hex');
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

function cloneRules(rules: readonly ConfigRule[]): ConfigRule[] {
  return rules.map((rule) => ({ ...rule, argv: [...rule.argv] }));
}

function freezeRunConfig(args: {
  doc: StoredSettingsV2;
  view: ConfigView;
  scope: CredentialScope;
  resolveApiKey: () => Promise<string>;
}): RunConfig {
  const { doc, view, scope, resolveApiKey } = args;
  deepFreeze(view);
  return Object.freeze({
    rev: doc.rev,
    view,
    endpoint: view.endpoint,
    credentialRef: doc.endpoint.credentialRef ?? null,
    scope: Object.freeze({ ...scope }),
    language: doc.language,
    modelId: doc.modelId,
    selection: doc.selection,
    limits: Object.freeze({ ...doc.limits }),
    permissionMode: doc.permissionMode,
    rules: deepFreeze(cloneRules(doc.rules)),
    updatedAt: doc.updatedAt,
    hasKey: view.hasKey,
    credentialSource: view.credentialSource,
    resolveApiKey,
  });
}

/* ------------------------------------------------------------- journal I/O */

const JOURNAL_STAGES: readonly ConfigTransactionStage[] = [
  'intent',
  'vault_written',
  'vault_verified',
  'config_staged',
  'config_replaced',
  'audit_written',
  'committed',
  'aborted',
];

function parseJournalEntry(raw: unknown): CredentialTransaction {
  if (!isRecord(raw)) throw invalidConfig('credential-transactions.json 条目必须是对象');
  const txnId = raw.txnId;
  if (typeof txnId !== 'string' || txnId.length === 0) {
    throw invalidConfig('credential-transactions.json 缺少 txnId');
  }
  const oldRev = raw.oldRev;
  const rev = raw.rev;
  if (
    typeof oldRev !== 'number' ||
    !Number.isInteger(oldRev) ||
    oldRev < 0 ||
    typeof rev !== 'number' ||
    !Number.isInteger(rev) ||
    rev < 0
  ) {
    throw invalidConfig('credential-transactions.json rev 不合法');
  }
  const stage = raw.stage;
  if (typeof stage !== 'string' || !(JOURNAL_STAGES as readonly string[]).includes(stage)) {
    throw invalidConfig('credential-transactions.json stage 不合法');
  }
  const status = raw.status;
  if (status !== 'pending' && status !== 'committed' && status !== 'aborted') {
    throw invalidConfig('credential-transactions.json status 不合法');
  }
  const newConfigDigest = raw.newConfigDigest;
  if (typeof newConfigDigest !== 'string' || newConfigDigest.length === 0) {
    throw invalidConfig('credential-transactions.json 缺少 newConfigDigest');
  }
  const startedAt = raw.startedAt;
  const updatedAt = raw.updatedAt;
  if (typeof startedAt !== 'string' || typeof updatedAt !== 'string') {
    throw invalidConfig('credential-transactions.json 缺少时间');
  }
  if (!Array.isArray(raw.changed) || raw.changed.some((entry) => typeof entry !== 'string')) {
    throw invalidConfig('credential-transactions.json changed 不合法');
  }
  if (!isRecord(raw.before) || !isRecord(raw.after)) {
    throw invalidConfig('credential-transactions.json 审计投影不合法');
  }
  const optionalString = (value: unknown, label: string): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length === 0) {
      throw invalidConfig(`credential-transactions.json ${label} 不合法`);
    }
    return value;
  };
  const optionalEndpoint = (value: unknown): { id: string; baseUrl: string } | undefined => {
    if (value === undefined) return undefined;
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.baseUrl !== 'string') {
      throw invalidConfig('credential-transactions.json endpoint 不合法');
    }
    return { id: value.id, baseUrl: value.baseUrl };
  };
  const oldCredentialRef = optionalString(raw.oldCredentialRef, 'oldCredentialRef');
  const newCredentialRef = optionalString(raw.newCredentialRef, 'newCredentialRef');
  const createdCredentialRef = optionalString(raw.createdCredentialRef, 'createdCredentialRef');
  const errorCode = optionalString(raw.errorCode, 'errorCode');
  const oldEndpoint = optionalEndpoint(raw.oldEndpoint);
  const newEndpoint = optionalEndpoint(raw.newEndpoint);
  const { defaultBudget: _beforeBudget, ...before } = raw.before;
  const { defaultBudget: _afterBudget, ...after } = raw.after;
  return {
    txnId,
    oldRev,
    rev,
    stage: stage as ConfigTransactionStage,
    status,
    ...(oldCredentialRef === undefined ? {} : { oldCredentialRef }),
    ...(newCredentialRef === undefined ? {} : { newCredentialRef }),
    ...(createdCredentialRef === undefined ? {} : { createdCredentialRef }),
    ...(oldEndpoint === undefined ? {} : { oldEndpoint }),
    ...(newEndpoint === undefined ? {} : { newEndpoint }),
    newConfigDigest,
    changed: (raw.changed as string[]).filter((field) => field !== 'defaultBudget'),
    before,
    after,
    ...(errorCode === undefined ? {} : { errorCode }),
    startedAt,
    updatedAt,
  };
}

function parseJournal(raw: unknown): JournalDocument {
  if (!isRecord(raw)) throw invalidConfig('credential-transactions.json 必须是对象');
  if (raw.schemaVersion !== 1) {
    throw new CapyAgentError(
      ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
      `credential-transactions.json schemaVersion ${String(raw.schemaVersion)} 不受支持`,
    );
  }
  if (!Array.isArray(raw.transactions)) {
    throw invalidConfig('credential-transactions.json transactions 必须是数组');
  }
  return {
    schemaVersion: 1,
    transactions: raw.transactions.map(parseJournalEntry),
  };
}

function parseHistory(raw: unknown): HistoryDocument {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.snapshots)) {
    throw invalidConfig('settings-history.json 不合法');
  }
  const snapshots: StoredSettingsV2[] = [];
  for (const entry of raw.snapshots) {
    const parsed = parseStoredSettings(entry);
    if (parsed.migratedFrom !== undefined || parsed.doc.rev < 0) continue;
    snapshots.push(parsed.doc);
  }
  return { schemaVersion: 1, snapshots };
}

export class ConfigAuthority {
  private readonly root: string;
  private readonly clock: Clock;
  private readonly actor: string;
  private readonly vault: CredentialVault;
  private readonly userId: string;
  private readonly sessionCredential: SessionCredentialBinding | undefined;
  private readonly onStage: ConfigStageHook | undefined;
  private readonly idFactory: () => string;
  private readonly lockOptions: NonNullable<ConfigAuthorityOptions['lock']>;
  private readonly maxJournalEntries: number;
  private readonly revokedRefs = new Set<string>();
  private readonly resourceCaches: Record<ConfigResourceKind, RevisionedPromiseCache<unknown>> = {
    catalog: new RevisionedPromiseCache<unknown>(),
    device: new RevisionedPromiseCache<unknown>(),
    probe: new RevisionedPromiseCache<unknown>(),
    recognizer: new RevisionedPromiseCache<unknown>(),
  };

  constructor(root: string, options: ConfigAuthorityOptions = {}) {
    this.root = path.resolve(root);
    this.clock = options.clock ?? { now: () => Date.now() };
    this.actor = options.actor ?? 'local';
    this.vault = options.vault ?? new UnavailableCredentialVault();
    this.userId = (options.userId ?? currentOsUserName()).trim().toLowerCase();
    this.sessionCredential = options.sessionCredential;
    this.onStage = options.onStage;
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.lockOptions = options.lock ?? {};
    this.maxJournalEntries = options.maxJournalEntries ?? 32;
  }

  /* ------------------------------------------------------------ public API */

  async read(): Promise<ConfigView> {
    return withDataRootLock(
      this.root,
      async () => {
        await this.recoverUnlocked();
        const { doc } = await this.readDocumentUnlocked();
        return this.viewFor(doc);
      },
      this.lockOptions,
    );
  }

  async save(expectedRev: number, patch: ConfigPatch): Promise<ConfigView> {
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      throw invalidConfig('expectedRev 必须是非负整数', 'expectedRev');
    }
    // 先校验并拷贝补丁；校验失败不触碰磁盘，也不修改调用方输入对象。
    const parsedPatch = parseConfigPatch(patch);
    return withDataRootLock(
      this.root,
      async () => {
        await this.recoverUnlocked();
        const { doc: current } = await this.readDocumentUnlocked();
        if (current.rev !== expectedRev) {
          throw new CapyAgentError(
            ERROR.STORE_VERSION_NOT_FOUND,
            `配置版本已变化：期望 rev ${expectedRev}，当前 rev ${current.rev}`,
            { detail: 'stale_rev' },
          );
        }
        return this.applyPatchUnlocked(current, parsedPatch);
      },
      this.lockOptions,
    );
  }

  async snapshot(rev: number): Promise<RunConfig> {
    if (!Number.isInteger(rev) || rev < 0) {
      throw invalidConfig('rev 必须是非负整数', 'rev');
    }
    return withDataRootLock(
      this.root,
      async () => {
        await this.recoverUnlocked();
        const { doc } = await this.readDocumentUnlocked();
        if (doc.rev !== rev) {
          throw new CapyAgentError(
            ERROR.STORE_VERSION_NOT_FOUND,
            `配置版本 ${rev} 已过期（当前 rev ${doc.rev}）`,
            { detail: 'stale_rev' },
          );
        }
        return this.buildRunConfig(doc);
      },
      this.lockOptions,
    );
  }

  /** 回退到上个已核验配置；若旧 vault 引用不可读则要求重连，绝不恢复明文。 */
  async rollback(): Promise<ConfigView> {
    return withDataRootLock(
      this.root,
      async () => {
        await this.recoverUnlocked();
        const { doc: current } = await this.readDocumentUnlocked();
        const previous = await this.previousSnapshotUnlocked(current.rev);
        if (previous === null) {
          throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, '没有可回退的已核验配置', {
            detail: 'no_previous_config',
          });
        }
        let restored = cloneStoredSettings(previous);
        if (restored.endpoint.credentialRef !== undefined) {
          const scope = this.scopeForEndpoint(restored.endpoint);
          const readable = await this.vaultHas(scope, restored.endpoint.credentialRef);
          if (!readable) {
            restored = {
              ...restored,
              endpoint: { id: restored.endpoint.id, baseUrl: scope.baseUrl },
            };
          }
        }
        const nextDoc: StoredSettingsV2 = {
          ...restored,
          rev: current.rev + 1,
          updatedAt: this.nowIso(),
        };
        const beforeStatus = await this.credentialStatusFor(current);
        const afterStatus = await this.credentialStatusFor(nextDoc);
        let changed = changedConfigFields(current, beforeStatus, nextDoc, afterStatus);
        const oldRef = current.endpoint.credentialRef;
        const nextRef = nextDoc.endpoint.credentialRef;
        if (oldRef !== nextRef && !changed.includes('credential')) {
          changed = [...changed, 'credential'];
        }
        if (changed.length === 0) return viewOfStoredSettings(current, beforeStatus);
        const changedFields = changed;
        const beforeState = sanitizedStateOf(current, beforeStatus);
        const afterState = sanitizedStateOf(nextDoc, afterStatus);
        const oldScope = this.scopeForEndpoint(current.endpoint);
        const plan: CommitPlan = {
          nextDoc,
          ...(oldRef === undefined || oldRef === nextRef
            ? {}
            : { oldRefToClean: { scope: oldScope, ref: oldRef } }),
          beforeStatus,
          afterStatus,
          changed: changedFields,
          before: projectChangedState(beforeState, changedFields),
          after: projectChangedState(afterState, changedFields),
        };
        return this.runCommitUnlocked(current, plan, this.nextTxnId());
      },
      this.lockOptions,
    );
  }

  /**
   * 按配置版本缓存并淘汰资源 Promise（目录、device、probe、recognizer）。
   * 新版本会淘汰旧版本的条目（含 rejected）；旧 run 已持有的 Promise 不受影响。
   */
  resourcePromise<T>(
    resource: ConfigResourceKind,
    key: string,
    revision: number,
    factory: () => Promise<T>,
  ): Promise<T> {
    this.evictResourcePromisesBelow(revision);
    const cache = this.resourceCaches[resource] as RevisionedPromiseCache<T>;
    return cache.get(key, revision, factory);
  }

  evictResourcePromisesBelow(revision: number): number {
    let removed = 0;
    for (const cache of Object.values(this.resourceCaches)) {
      removed += cache.evictBelow(revision);
    }
    return removed;
  }

  /** 紧急撤权：立即阻止仍持有旧快照的运行继续解析该引用。 */
  revokeRef(ref: string): void {
    this.revokedRefs.add(ref);
  }

  isRefRevoked(ref: string): boolean {
    return this.revokedRefs.has(ref);
  }

  /* ------------------------------------------------------------ internals */

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private nextTxnId(): string {
    const txnId = this.idFactory();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(txnId)) {
      throw invalidConfig('事务 ID 生成器返回了不合法的 ID', 'txnId');
    }
    return txnId;
  }

  private scopeForEndpoint(endpoint: {
    readonly id: string;
    readonly baseUrl: string;
  }): CredentialScope {
    const scope = credentialScopeForEndpoint({
      userId: this.userId,
      endpointId: endpoint.id,
      baseUrl: endpoint.baseUrl,
    });
    // Only settings or journal input carries the exact historical binding.
    return scope.baseUrl === endpoint.baseUrl
      ? scope
      : { ...scope, legacyBaseUrl: endpoint.baseUrl };
  }

  private async vaultHas(scope: CredentialScope, ref: string): Promise<boolean> {
    try {
      if (this.vault.has !== undefined) return await this.vault.has(scope, ref);
      await this.vault.read(scope, ref);
      return true;
    } catch {
      return false;
    }
  }

  private sessionMatches(endpoint: { readonly id: string; readonly baseUrl: string }): boolean {
    return (
      this.sessionCredential !== undefined &&
      sessionCredentialMatches(this.sessionCredential, endpoint, this.userId)
    );
  }

  private async credentialStatusFor(doc: StoredSettingsV2): Promise<CredentialStatusInfo> {
    if (this.sessionMatches(doc.endpoint)) {
      return { hasKey: true, credentialSource: 'session-env' };
    }
    const ref = doc.endpoint.credentialRef;
    if (ref === undefined) return { hasKey: false, credentialSource: 'none' };
    const scope = this.scopeForEndpoint(doc.endpoint);
    const has = await this.vaultHas(scope, ref);
    return has
      ? { hasKey: true, credentialSource: 'vault' }
      : { hasKey: false, credentialSource: 'none' };
  }

  private predictAfterStatus(
    doc: StoredSettingsV2,
    action: CredentialAction,
    beforeStatus: CredentialStatusInfo,
  ): CredentialStatusInfo {
    if (this.sessionMatches(doc.endpoint)) {
      return { hasKey: true, credentialSource: 'session-env' };
    }
    if (doc.endpoint.credentialRef === undefined) {
      return { hasKey: false, credentialSource: 'none' };
    }
    if (action === 'write') return { hasKey: true, credentialSource: 'vault' };
    return beforeStatus;
  }

  private async viewFor(doc: StoredSettingsV2): Promise<ConfigView> {
    return viewOfStoredSettings(doc, await this.credentialStatusFor(doc));
  }

  private async buildRunConfig(doc: StoredSettingsV2): Promise<RunConfig> {
    const status = await this.credentialStatusFor(doc);
    const view = viewOfStoredSettings(doc, status);
    const scope = this.scopeForEndpoint(doc.endpoint);
    const credentialRef = doc.endpoint.credentialRef ?? null;
    const sessionMatched = this.sessionMatches(doc.endpoint);
    const sessionSecret =
      sessionMatched && this.sessionCredential !== undefined
        ? this.sessionCredential.apiKey.trim()
        : undefined;
    const revokedRefs = this.revokedRefs;
    const vault = this.vault;

    const resolveApiKey = async (): Promise<string> => {
      if (credentialRef !== null && revokedRefs.has(credentialRef)) {
        throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, '凭据已撤销：请重新连接模型端点后再试', {
          detail: 'credential_revoked',
        });
      }
      if (sessionSecret !== undefined && sessionSecret.length > 0) return sessionSecret;
      if (credentialRef !== null) {
        try {
          return await vault.read(scope, credentialRef);
        } catch (error) {
          if (error instanceof CapyAgentError) throw error;
          throw new CapyAgentError(
            ERROR.MODEL_AUTH_FAILED,
            'no model API key: 无法读取当前端点凭据',
            { detail: 'credential_missing' },
          );
        }
      }
      throw new CapyAgentError(ERROR.MODEL_AUTH_FAILED, 'no model API key: 当前端点没有配置凭据', {
        detail: 'credential_missing',
      });
    };

    return freezeRunConfig({ doc, view, scope, resolveApiKey });
  }

  /* ------------------------------------------------------------ document */

  private async readDocumentUnlocked(): Promise<{
    doc: StoredSettingsV2;
    exists: boolean;
  }> {
    const parsed = await readStoredSettingsFile(this.root);
    if (parsed === null) {
      return { doc: defaultStoredSettings(this.nowIso()), exists: false };
    }
    if (parsed.migratedFrom === 1) {
      // 显式解旧版后立即以 v2 原子写回；未知版本已在解析时拒绝。
      const migrated = parsed.doc;
      await writeFileAtomic(
        settingsFilePath(this.root),
        `${JSON.stringify(migrated, null, 2)}\n`,
        0o600,
      );
      const audit: SettingsAuditLine = {
        schemaVersion: 2,
        txnId: `migrate-v1-${digestSettingsDocument(migrated).slice(0, 16)}`,
        at: migrated.updatedAt,
        who: this.actor,
        rev: migrated.rev,
        changed: ['schemaVersion'],
        before: {},
        after: {},
      };
      await appendAuditIdempotent(settingsAuditPath(this.root), audit);
      return { doc: migrated, exists: true };
    }
    return { doc: parsed.doc, exists: true };
  }

  private journalPath(): string {
    return path.join(this.root, CREDENTIAL_TRANSACTIONS_FILE);
  }

  private historyPath(): string {
    return path.join(this.root, SETTINGS_HISTORY_FILE);
  }

  private async loadJournalUnlocked(): Promise<JournalDocument> {
    let raw: string;
    try {
      raw = await readFile(this.journalPath(), 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return { schemaVersion: 1, transactions: [] };
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'credential-transactions.json 无法读取',
        {
          cause: error,
        },
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'credential-transactions.json 不是合法 JSON',
        { cause },
      );
    }
    return parseJournal(parsed);
  }

  private async writeJournalUnlocked(journal: JournalDocument): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await writeFileAtomic(this.journalPath(), `${JSON.stringify(journal, null, 2)}\n`, 0o600);
  }

  private pruneJournal(journal: JournalDocument): JournalDocument {
    const pending = journal.transactions.filter((entry) => entry.status === 'pending');
    const terminal = journal.transactions.filter((entry) => entry.status !== 'pending');
    const keepTerminal =
      terminal.length > this.maxJournalEntries
        ? terminal.slice(terminal.length - this.maxJournalEntries)
        : terminal;
    return { schemaVersion: 1, transactions: [...keepTerminal, ...pending] };
  }

  private async rememberPreviousUnlocked(current: StoredSettingsV2): Promise<void> {
    let history: HistoryDocument = { schemaVersion: 1, snapshots: [] };
    try {
      const raw = await readFile(this.historyPath(), 'utf8');
      history = parseHistory(JSON.parse(raw) as unknown);
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        // 历史文件损坏不应阻止新的提交；从当前配置重新建立历史。
        history = { schemaVersion: 1, snapshots: [] };
      }
    }
    if (!history.snapshots.some((snapshot) => snapshot.rev === current.rev)) {
      history.snapshots.push(cloneStoredSettings(current));
    }
    history.snapshots.sort((left, right) => left.rev - right.rev);
    if (history.snapshots.length > 5) {
      history.snapshots = history.snapshots.slice(history.snapshots.length - 5);
    }
    await writeFileAtomic(this.historyPath(), `${JSON.stringify(history, null, 2)}\n`, 0o600);
  }

  private async previousSnapshotUnlocked(currentRev: number): Promise<StoredSettingsV2 | null> {
    try {
      const raw = await readFile(this.historyPath(), 'utf8');
      const history = parseHistory(JSON.parse(raw) as unknown);
      const candidates = history.snapshots
        .filter((snapshot) => snapshot.rev < currentRev)
        .sort((left, right) => right.rev - left.rev);
      return candidates[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 恢复未完成事务：
   *  - 当前配置指针已是新配置 → 幂等补审计、回收旧引用并标记提交；
   *  - 当前配置指针仍是旧配置 → 删除已写入的新引用并标记回滚；
   *  - 清理失败则保留 pending 并报错，后台未完成绝不返回成功。
   */
  private async recoverUnlocked(): Promise<void> {
    const journal = await this.loadJournalUnlocked();
    const pending = journal.transactions.filter((entry) => entry.status === 'pending');
    if (pending.length === 0) {
      await sweepSettingsTempFiles(this.root);
      return;
    }
    let currentDigest: string | undefined;
    const parsedCurrent = await readStoredSettingsFile(this.root, (raw) => {
      currentDigest = digestSettingsDocument(raw);
    });
    const currentDoc = parsedCurrent?.doc ?? null;
    let changed = false;
    for (const txn of pending) {
      const newConfigActive = currentDoc !== null && currentDigest === txn.newConfigDigest;
      try {
        if (newConfigActive) {
          const audit: SettingsAuditLine = {
            schemaVersion: 2,
            txnId: txn.txnId,
            at: currentDoc.updatedAt,
            who: this.actor,
            rev: txn.rev,
            changed: txn.changed,
            before: txn.before,
            after: txn.after,
          };
          await appendAuditIdempotent(settingsAuditPath(this.root), audit);
          if (txn.oldCredentialRef !== undefined && txn.oldCredentialRef !== txn.newCredentialRef) {
            this.revokedRefs.add(txn.oldCredentialRef);
            if (txn.oldEndpoint !== undefined) {
              const oldScope = this.scopeForEndpoint(txn.oldEndpoint);
              await this.vault.remove(oldScope, txn.oldCredentialRef);
            }
          }
          txn.stage = 'committed';
          txn.status = 'committed';
          delete txn.errorCode;
          txn.updatedAt = this.nowIso();
        } else {
          if (txn.createdCredentialRef !== undefined && txn.newEndpoint !== undefined) {
            const newScope = this.scopeForEndpoint(txn.newEndpoint);
            await this.vault.remove(newScope, txn.createdCredentialRef);
          }
          txn.stage = 'aborted';
          txn.status = 'aborted';
          txn.updatedAt = this.nowIso();
        }
        changed = true;
      } catch (error) {
        txn.errorCode = errorCodeOf(error);
        txn.updatedAt = this.nowIso();
        try {
          await this.writeJournalUnlocked(this.pruneJournal(journal));
        } catch {
          // 保留原始恢复错误。
        }
        throw stageError(
          `未完成的凭据事务 ${txn.txnId} 无法恢复，拒绝返回配置`,
          'recovery_failed',
          error,
        );
      }
    }
    if (changed) {
      await this.writeJournalUnlocked(this.pruneJournal(journal));
    }
    await sweepSettingsTempFiles(this.root);
  }

  /* --------------------------------------------------------------- commit */

  private async applyPatchUnlocked(
    current: StoredSettingsV2,
    patch: ConfigPatch,
  ): Promise<ConfigView> {
    const txnId = this.nextTxnId();
    const oldScope = this.scopeForEndpoint(current.endpoint);
    const nextBaseUrl = patch.endpoint?.baseUrl ?? oldScope.baseUrl;
    const oldRef = current.endpoint.credentialRef;
    const beforeStatus = await this.credentialStatusFor(current);

    const apiKeyPatch = patch.apiKey;
    let action: CredentialAction;
    let secretToStore: CommitPlan['secretToStore'];
    if (typeof apiKeyPatch === 'string') {
      action = 'write';
      const scope: CredentialScope = {
        userId: oldScope.userId,
        endpointId: current.endpoint.id,
        baseUrl: nextBaseUrl,
      };
      secretToStore = { scope, secret: apiKeyPatch, ref: credentialRefFor(scope, txnId) };
    } else if (apiKeyPatch === null) action = oldRef === undefined ? 'none' : 'remove';
    else if (nextBaseUrl !== oldScope.baseUrl) action = oldRef === undefined ? 'none' : 'drop';
    else action = 'keep';
    const nextRef = secretToStore?.ref ?? (action === 'keep' ? oldRef : undefined);

    const nextLimits: ModelLimits = {
      contextWindowTokens:
        patch.limits?.contextWindowTokens !== undefined
          ? patch.limits.contextWindowTokens
          : current.limits.contextWindowTokens,
      maxOutputTokens:
        patch.limits?.maxOutputTokens !== undefined
          ? patch.limits.maxOutputTokens
          : current.limits.maxOutputTokens,
    };
    const nextModelProfileName = patch.modelProfileName ?? current.modelProfileName;
    const nextDoc: StoredSettingsV2 = {
      schemaVersion: 2,
      rev: current.rev + 1,
      language: patch.language ?? current.language,
      endpoint: {
        id: current.endpoint.id,
        baseUrl:
          action === 'keep' && nextRef !== undefined ? current.endpoint.baseUrl : nextBaseUrl,
        ...(nextRef === undefined ? {} : { credentialRef: nextRef }),
      },
      modelId: patch.modelId ?? current.modelId,
      selection: patch.selection ?? current.selection,
      limits: nextLimits,
      permissionMode: patch.permissionMode ?? current.permissionMode,
      rules: patch.rules === undefined ? cloneRules(current.rules) : cloneRules(patch.rules),
      updatedAt: this.nowIso(),
      ...(nextModelProfileName === undefined ? {} : { modelProfileName: nextModelProfileName }),
    };
    const afterStatus = this.predictAfterStatus(nextDoc, action, beforeStatus);
    let changed = changedConfigFields(current, beforeStatus, nextDoc, afterStatus);
    if (oldRef !== nextRef && !changed.includes('credential')) {
      changed = [...changed, 'credential'];
    }
    if (changed.length === 0) {
      return viewOfStoredSettings(current, beforeStatus);
    }
    const changedFields = changed;
    const beforeState = sanitizedStateOf(current, beforeStatus);
    const afterState = sanitizedStateOf(nextDoc, afterStatus);
    const plan: CommitPlan = {
      nextDoc,
      ...(secretToStore === undefined ? {} : { secretToStore }),
      ...(oldRef !== undefined && oldRef !== nextRef
        ? { oldRefToClean: { scope: oldScope, ref: oldRef } }
        : {}),
      beforeStatus,
      afterStatus,
      changed: changedFields,
      before: projectChangedState(beforeState, changedFields),
      after: projectChangedState(afterState, changedFields),
    };
    return this.runCommitUnlocked(current, plan, txnId);
  }

  private async writeStagedSettings(tempFile: string, doc: StoredSettingsV2): Promise<void> {
    const data = `${JSON.stringify(doc, null, 2)}\n`;
    try {
      await mkdir(this.root, { recursive: true });
      const handle = await open(tempFile, 'w', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await unlink(tempFile).catch(() => undefined);
      throw stageError('配置临时文件写入失败', 'config_stage_failed', error);
    }
  }

  private async runCommitUnlocked(
    current: StoredSettingsV2,
    plan: CommitPlan,
    txnId: string,
  ): Promise<ConfigView> {
    const journal = await this.loadJournalUnlocked();
    const now = this.nowIso();
    const entry: CredentialTransaction = {
      txnId,
      oldRev: current.rev,
      rev: plan.nextDoc.rev,
      stage: 'intent',
      status: 'pending',
      ...(current.endpoint.credentialRef === undefined
        ? {}
        : { oldCredentialRef: current.endpoint.credentialRef }),
      ...(plan.nextDoc.endpoint.credentialRef === undefined
        ? {}
        : { newCredentialRef: plan.nextDoc.endpoint.credentialRef }),
      ...(plan.secretToStore === undefined ? {} : { createdCredentialRef: plan.secretToStore.ref }),
      oldEndpoint: { id: current.endpoint.id, baseUrl: current.endpoint.baseUrl },
      newEndpoint: { id: plan.nextDoc.endpoint.id, baseUrl: plan.nextDoc.endpoint.baseUrl },
      newConfigDigest: digestSettingsDocument(plan.nextDoc),
      changed: plan.changed,
      before: plan.before,
      after: plan.after,
      startedAt: now,
      updatedAt: now,
    };
    journal.transactions.push(entry);
    try {
      // 1) 持久化不含 Key 的意图日志。
      await this.writeJournalUnlocked(this.pruneJournal(journal));
      await this.hook('intent_persisted', entry);

      // 2) 存密钥并回读（vault 按 txnId 幂等）。
      if (plan.secretToStore !== undefined) {
        const { scope, secret, ref } = plan.secretToStore;
        const returned = await this.vault.put(scope, secret, { txnId, ref });
        if (returned !== ref) {
          throw stageError('凭据库返回了意外引用', 'credential_ref_mismatch');
        }
        await this.hook('vault_written', entry);
        entry.stage = 'vault_written';
        entry.updatedAt = this.nowIso();
        await this.writeJournalUnlocked(this.pruneJournal(journal));

        const readBack = await this.vault.read(scope, ref);
        if (readBack.trim() !== secret.trim()) {
          throw stageError('凭据回读校验失败', 'credential_verify_failed');
        }
        await this.hook('vault_verified', entry);
        entry.stage = 'vault_verified';
        entry.updatedAt = this.nowIso();
        await this.writeJournalUnlocked(this.pruneJournal(journal));
      }

      // 3) 记住上个已核验配置（不含密钥，用于回退）。
      await this.rememberPreviousUnlocked(current);

      // 4) 临时配置 fsync 后同目录原子替换。
      const tempFile = path.join(this.root, `${SETTINGS_FILE}.tmp-${txnId}`);
      await this.writeStagedSettings(tempFile, plan.nextDoc);
      await this.hook('config_staged', entry);
      entry.stage = 'config_staged';
      entry.updatedAt = this.nowIso();
      await this.writeJournalUnlocked(this.pruneJournal(journal));
      try {
        await rename(tempFile, settingsFilePath(this.root));
      } catch (error) {
        await unlink(tempFile).catch(() => undefined);
        throw stageError('配置原子替换失败', 'config_replace_failed', error);
      }
      if (plan.oldRefToClean !== undefined) {
        this.revokedRefs.add(plan.oldRefToClean.ref);
      }
      await this.hook('config_replaced', entry);
      entry.stage = 'config_replaced';
      entry.updatedAt = this.nowIso();
      await this.writeJournalUnlocked(this.pruneJournal(journal));

      // 5) 审计按事务 ID 幂等补写。
      const audit: SettingsAuditLine = {
        schemaVersion: 2,
        txnId,
        at: plan.nextDoc.updatedAt,
        who: this.actor,
        rev: plan.nextDoc.rev,
        changed: plan.changed,
        before: plan.before,
        after: plan.after,
      };
      await appendAuditIdempotent(settingsAuditPath(this.root), audit);
      await this.hook('audit_written', entry);
      entry.stage = 'audit_written';
      entry.updatedAt = this.nowIso();
      await this.writeJournalUnlocked(this.pruneJournal(journal));

      // 6) 成功后再回收旧引用；回收失败保持 pending，下次恢复继续，不静默成功。
      if (plan.oldRefToClean !== undefined) {
        await this.vault.remove(plan.oldRefToClean.scope, plan.oldRefToClean.ref);
      }
      entry.stage = 'committed';
      entry.status = 'committed';
      entry.updatedAt = this.nowIso();
      await this.writeJournalUnlocked(this.pruneJournal(journal));
      await this.hook('committed', entry);
      this.evictResourcePromisesBelow(plan.nextDoc.rev);
      return this.viewFor(plan.nextDoc);
    } catch (error) {
      entry.errorCode = errorCodeOf(error);
      entry.updatedAt = this.nowIso();
      try {
        await this.writeJournalUnlocked(this.pruneJournal(journal));
      } catch {
        // 保留原始错误；下一次操作会重新尝试恢复。
      }
      throw error;
    }
  }

  private async hook(stage: ConfigStageHookName, entry: CredentialTransaction): Promise<void> {
    if (this.onStage === undefined) return;
    await this.onStage(stage, { txnId: entry.txnId, rev: entry.rev });
  }
}

export type { ConfigPatch, ConfigView } from '../core/store/settings-store.js';
export { SETTINGS_AUDIT_FILE, SETTINGS_FILE, SETTINGS_HISTORY_FILE };
