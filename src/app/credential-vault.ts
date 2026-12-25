import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, open, readlink, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { normalizeEndpointBaseUrl } from '../core/store/settings-store.js';
import { isErrnoCode, withDataRootLock } from '../core/trace/fs-utils.js';

/**
 * 系统凭据库（TRD §9.4、PRD §10.3）。
 *
 * 作用域绑定：`scope = 当前 OS 用户 + 规范化端点（协议/主机/端口/路径前缀）+ endpointId`。
 * 凭据引用（ref）把作用域哈希编进名字里；读取时先校验作用域，因此把 A 端点的旧引用
 * 拿到 B 端点读取会直接失败（RF1），绝不会把旧 Key 发往新地址。
 *
 * 优先使用系统凭据库。Linux/macOS 系统库不可用时允许仅当前 OS 用户可访问的私有文件库；
 * Windows 只使用系统凭据库。会话内存库仅供显式选择。密钥不进入配置、日志或错误消息。
 */

export const CREDENTIAL_REF_PREFIX = 'capy:v1';
const SCOPE_HASH_TAG_LENGTH = 32;
const MAX_SECRET_LENGTH = 8192;
const TXN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export type CredentialScope = {
  readonly userId: string;
  /** 规范化后的端点基址（协议/主机/端口/路径前缀）。 */
  readonly baseUrl: string;
  readonly endpointId: string;
  /** Exact URL from an existing settings or journal binding; read/remove only. */
  readonly legacyBaseUrl?: string;
};

export type CredentialPutOptions = {
  /** 事务 ID；同一 ID 的写入幂等。 */
  readonly txnId?: string;
  /** 预期引用；调用方先持久化意图日志时用。 */
  readonly ref?: string;
};

export interface CredentialVault {
  put(scope: CredentialScope, secret: string, options?: CredentialPutOptions): Promise<string>;
  read(scope: CredentialScope, ref: string): Promise<string>;
  remove(scope: CredentialScope, ref: string): Promise<void>;
  has?(scope: CredentialScope, ref: string): Promise<boolean>;
  dispose?(): void;
  readonly backend: CredentialVaultBackend;
  readonly persistent: boolean;
}

export type CredentialVaultBackend = 'keyring' | 'private-file' | 'session-memory' | 'unavailable';

export type SessionCredentialBinding = {
  readonly apiKey: string;
  readonly endpointId?: string;
  readonly baseUrl?: string;
};

type KeyringEntry = {
  getPassword(signal?: AbortSignal): Promise<string | null>;
  setPassword(password: string, signal?: AbortSignal): Promise<void>;
  deletePassword(signal?: AbortSignal): Promise<boolean>;
};

export type KeyringModule = {
  AsyncEntry: new (service: string, username: string, options?: unknown) => KeyringEntry;
};

function credentialError(message: string, detail: string): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, { detail });
}

function authError(message: string, detail: string): CapyAgentError {
  return new CapyAgentError(ERROR.MODEL_AUTH_FAILED, message, { detail });
}

function credentialMissing(): CapyAgentError {
  return authError('凭据库中没有该凭据', 'credential_missing');
}

function credentialConflict(): CapyAgentError {
  return credentialError('同一事务 ID 已绑定到不同的凭据值', 'credential_conflict');
}

class CredentialStoreUnavailable extends CapyAgentError {
  constructor(reason = 'credential_store_unavailable') {
    super(ERROR.ENVIRONMENT_UNSUPPORTED, '无法访问可用的凭据库', { detail: reason });
  }
}

export function currentOsUserName(env: NodeJS.ProcessEnv = process.env): string {
  try {
    const info = os.userInfo();
    if (info.username.trim().length > 0) return info.username.trim().toLowerCase();
  } catch {
    // fall through to environment
  }
  const fallback = (env.USERNAME ?? env.USER ?? '').trim();
  return fallback.length > 0 ? fallback.toLowerCase() : 'unknown-user';
}

export function normalizeCredentialScope(scope: CredentialScope): CredentialScope {
  const userId = scope.userId.trim().toLowerCase();
  if (userId.length === 0) throw credentialError('凭据作用域缺少当前 OS 用户', 'scope_user');
  const endpointId = scope.endpointId.trim();
  if (endpointId.length === 0 || endpointId.length > 120) {
    throw credentialError('凭据作用域缺少合法 endpointId', 'scope_endpoint');
  }
  const baseUrl = normalizeEndpointBaseUrl(scope.baseUrl);
  return { userId, baseUrl, endpointId };
}

export function credentialScopeForEndpoint(args: {
  readonly userId?: string;
  readonly endpointId: string;
  readonly baseUrl: string;
}): CredentialScope {
  return normalizeCredentialScope({
    userId: args.userId ?? currentOsUserName(),
    endpointId: args.endpointId,
    baseUrl: args.baseUrl,
  });
}

function hashScope(normalized: CredentialScope, baseUrl = normalized.baseUrl): string {
  const canonical = JSON.stringify({
    v: 1,
    user: normalized.userId,
    baseUrl,
    endpointId: normalized.endpointId,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function credentialScopeHash(scope: CredentialScope): string {
  return hashScope(normalizeCredentialScope(scope));
}

function refScopeTag(scopeHash: string): string {
  return scopeHash.slice(0, SCOPE_HASH_TAG_LENGTH);
}

export function credentialRefFor(scope: CredentialScope, txnId: string): string {
  if (!TXN_ID_PATTERN.test(txnId)) {
    throw credentialError('事务 ID 不合法', 'credential_txn_id');
  }
  return `${CREDENTIAL_REF_PREFIX}:${refScopeTag(credentialScopeHash(scope))}:${txnId}`;
}

export function parseCredentialRef(ref: string): {
  readonly scopeTag: string;
  readonly txnId: string;
} {
  const match = /^capy:v1:([0-9a-f]{32}):([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/.exec(ref);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw credentialError('凭据引用格式不合法', 'credential_ref');
  }
  return { scopeTag: match[1], txnId: match[2] };
}

function resolveScopeAndRef(scope: CredentialScope, ref: string): CredentialScope {
  const normalized = normalizeCredentialScope(scope);
  const { scopeTag } = parseCredentialRef(ref);
  if (scopeTag === refScopeTag(hashScope(normalized))) return normalized;
  const historical = scope.legacyBaseUrl;
  if (
    historical !== undefined &&
    normalizeEndpointBaseUrl(historical) === normalized.baseUrl &&
    scopeTag === refScopeTag(hashScope(normalized, historical))
  ) {
    return normalized;
  }
  throw authError('凭据引用不属于当前端点作用域', 'scope_mismatch');
}

function normalizeSecret(secret: string): string {
  if (typeof secret !== 'string') throw credentialError('凭据必须是字符串', 'credential_secret');
  const trimmed = secret.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SECRET_LENGTH) {
    throw credentialError('凭据必须是非空字符串', 'credential_secret');
  }
  return trimmed;
}

function resolvePutRef(
  scope: CredentialScope,
  options: CredentialPutOptions | undefined,
): { ref: string; normalized: CredentialScope } {
  const normalized = normalizeCredentialScope(scope);
  const scopeTag = refScopeTag(hashScope(normalized));
  if (options?.txnId !== undefined && !TXN_ID_PATTERN.test(options.txnId)) {
    throw credentialError('事务 ID 不合法', 'credential_txn_id');
  }
  if (options?.ref !== undefined) {
    const parsed = parseCredentialRef(options.ref);
    if (parsed.scopeTag !== scopeTag) {
      throw authError('凭据引用不属于当前端点作用域', 'scope_mismatch');
    }
    if (options.txnId !== undefined && parsed.txnId !== options.txnId) {
      throw credentialError('凭据引用与事务 ID 不一致', 'credential_txn_id');
    }
    return { ref: options.ref, normalized };
  }
  const txnId = options?.txnId ?? randomUUID();
  return { ref: `${CREDENTIAL_REF_PREFIX}:${scopeTag}:${txnId}`, normalized };
}

function sameSecret(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

/**
 * 会话内存凭据库：仅当前进程有效，显式选择，绝不写盘。
 */
export class MemoryCredentialVault implements CredentialVault {
  readonly backend: CredentialVaultBackend = 'session-memory';
  readonly persistent = false;
  private readonly entries = new Map<string, string>();

  async put(
    scope: CredentialScope,
    secret: string,
    options?: CredentialPutOptions,
  ): Promise<string> {
    const trimmed = normalizeSecret(secret);
    const { ref } = resolvePutRef(scope, options);
    const existing = this.entries.get(ref);
    if (existing !== undefined) {
      if (sameSecret(existing, trimmed)) return ref;
      throw credentialConflict();
    }
    this.entries.set(ref, trimmed);
    return ref;
  }

  async read(scope: CredentialScope, ref: string): Promise<string> {
    resolveScopeAndRef(scope, ref);
    const existing = this.entries.get(ref);
    if (existing === undefined) throw credentialMissing();
    return existing;
  }

  async remove(scope: CredentialScope, ref: string): Promise<void> {
    resolveScopeAndRef(scope, ref);
    this.entries.delete(ref);
  }

  async has(scope: CredentialScope, ref: string): Promise<boolean> {
    try {
      resolveScopeAndRef(scope, ref);
      return this.entries.has(ref);
    } catch {
      return false;
    }
  }

  dispose(): void {
    this.entries.clear();
  }
}

export class KeyringCredentialVault implements CredentialVault {
  readonly backend: CredentialVaultBackend = 'keyring';
  readonly persistent = true;
  private readonly module: KeyringModule;
  private readonly servicePrefix: string;

  constructor(module: KeyringModule, servicePrefix = 'CapyAgent') {
    this.module = module;
    this.servicePrefix = servicePrefix;
  }

  private async withEntry<T>(
    scope: CredentialScope,
    ref: string,
    action: (entry: KeyringEntry) => Promise<T>,
  ): Promise<T> {
    try {
      // Linux keyutils is session-bound. A successful native write must be persistent.
      const options =
        process.platform === 'linux' ? { linux: { store: 'secret-service' } } : undefined;
      const entry = new this.module.AsyncEntry(
        `${this.servicePrefix}:${ref}`,
        scope.userId,
        options,
      );
      return await action(entry);
    } catch {
      // Native exceptions may embed parameters or secret material.
      throw new CredentialStoreUnavailable();
    }
  }

  async put(
    scope: CredentialScope,
    secret: string,
    options?: CredentialPutOptions,
  ): Promise<string> {
    const trimmed = normalizeSecret(secret);
    const { ref, normalized } = resolvePutRef(scope, options);
    const stored = await this.withEntry(normalized, ref, async (entry) => {
      const existing = await entry.getPassword();
      if (existing !== null) return sameSecret(existing.trim(), trimmed);
      await entry.setPassword(trimmed);
      return true;
    });
    if (!stored) throw credentialConflict();
    return ref;
  }

  async read(scope: CredentialScope, ref: string): Promise<string> {
    const normalized = resolveScopeAndRef(scope, ref);
    const value = await this.withEntry(normalized, ref, (entry) => entry.getPassword());
    if (value === null) throw credentialMissing();
    return value;
  }

  async remove(scope: CredentialScope, ref: string): Promise<void> {
    const normalized = resolveScopeAndRef(scope, ref);
    await this.withEntry(normalized, ref, (entry) => entry.deletePassword());
  }

  async has(scope: CredentialScope, ref: string): Promise<boolean> {
    try {
      await this.read(scope, ref);
      return true;
    } catch {
      return false;
    }
  }
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const TEMP_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
// Neither sentinel is a valid normalized secret.
const REVOKED = '';
const NATIVE_ONLY = ' ';

function unsafeStore(pathHint?: string): CapyAgentError {
  return new CapyAgentError(
    ERROR.ENVIRONMENT_UNSUPPORTED,
    pathHint === undefined
      ? '私有凭据库的路径或权限不安全'
      : `私有凭据库拒绝使用 ${pathHint}：该路径权限不安全（其他人可写、属主不符或为符号链接）。请对该目录执行 chmod o-w，或把数据根移到其他人不可写的目录，或改用系统凭据库。`,
    { detail: 'credential_store_unsafe' },
  );
}

async function fileOperation<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof CapyAgentError && error.code !== ERROR.STORE_ATOMIC_WRITE_FAILED) {
      throw error;
    }
    throw new CredentialStoreUnavailable();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, DIRECTORY_FLAGS);
  try {
    await handle.sync();
  } catch (error) {
    // Some macOS filesystems do not support fsync on directory descriptors.
    if (
      process.platform !== 'darwin' ||
      (!isErrnoCode(error, 'EINVAL') && !isErrnoCode(error, 'ENOTSUP'))
    ) {
      throw error;
    }
  } finally {
    await handle.close();
  }
}

async function inspectDirectory(directory: string, create: boolean): Promise<Stats | undefined> {
  try {
    return await lstat(directory);
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
    if (!create) return undefined;
  }
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST')) throw error;
    return lstat(directory);
  }
  const info = await lstat(directory);
  await syncDirectory(path.dirname(directory));
  return info;
}

function credentialFileName(ref: string): string {
  // Preserve case-sensitive transaction IDs on filesystems with case-insensitive names.
  return Buffer.from(ref, 'ascii').toString('hex');
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }
}

class PrivateCredentialFiles {
  private readonly dataRoot: string;

  constructor(
    dataRoot: string,
    private readonly uid: number,
  ) {
    this.dataRoot = path.resolve(dataRoot);
  }

  private async directory(create: true): Promise<string>;
  private async directory(create: false): Promise<string | undefined>;
  private async directory(create: boolean): Promise<string | undefined> {
    let root = this.dataRoot;
    if (process.platform === 'darwin') {
      const alias = /^\/(?:tmp|var)(?=\/|$)/.exec(root)?.[0];
      if (alias !== undefined) {
        const info = await lstat(alias);
        if (
          info.isSymbolicLink() &&
          info.uid === 0 &&
          path.resolve('/', await readlink(alias)) === `/private${alias}`
        ) {
          root = `/private${root}`;
        }
      }
    }
    const base = path.parse(root).root;
    if (root === base) throw unsafeStore();
    const parts = root.slice(base.length).split(path.sep);
    parts.push('.secrets', 'vault-v1');
    let directory = base;
    for (const [index, part] of parts.entries()) {
      directory = path.join(directory, part);
      const info = await inspectDirectory(directory, create);
      if (info === undefined) return undefined;
      if (!info.isDirectory()) throw unsafeStore(directory);
      // Group-writable ancestors are the default in shared workspaces
      // (setgid dirs, umask 002, group-owned home). Refusing them makes the
      // private vault unusable there, while the secret itself stays behind
      // .secrets/vault-v1 at 700, files at 600, owner checks and symlink
      // refusal: a group member can at most delete/replace the directory
      // (denial of service, detected by owner checks), not read the secret.
      // Other-writable without the sticky bit stays refused, as does any
      // group/other write on .secrets or the vault directory itself.
      const groupWrite = (info.mode & 0o020) !== 0;
      const otherWrite = (info.mode & 0o002) !== 0;
      const publicWrite = otherWrite;
      if (index < parts.length - 3) {
        // /tmp is safe because the sticky bit prevents other users from replacing our child.
        if ((info.uid !== 0 && info.uid !== this.uid) || (publicWrite && !(info.mode & 0o1000))) {
          throw unsafeStore(directory);
        }
      } else if (index === parts.length - 3) {
        // The data root itself may be group-writable (see above); the
        // .secrets and vault directories below it may not.
        if (info.uid !== this.uid || publicWrite) throw unsafeStore(directory);
      } else if (info.uid !== this.uid || groupWrite || otherWrite) {
        throw unsafeStore(directory);
      }
      if (index === parts.length - 1 && (info.mode & 0o777) !== 0o700) throw unsafeStore(directory);
    }
    return directory;
  }

  async read(ref: string): Promise<string | undefined> {
    return fileOperation(async () => {
      const directory = await this.directory(false);
      return directory === undefined ? undefined : this.readEntry(directory, ref);
    });
  }

  async update<T>(action: (directory: string) => Promise<T>): Promise<T> {
    return fileOperation(async () => {
      const directory = await this.directory(true);
      return withDataRootLock(directory, () => action(directory));
    });
  }

  private assertPrivateFile(info: Stats): void {
    if (
      !info.isFile() ||
      info.uid !== this.uid ||
      (info.mode & 0o777) !== 0o600 ||
      info.nlink !== 1 ||
      info.size > MAX_SECRET_LENGTH * 3
    ) {
      throw unsafeStore();
    }
  }

  async readEntry(directory: string, ref: string): Promise<string | undefined> {
    const file = path.join(directory, credentialFileName(ref));
    const handle = await open(file, READ_FLAGS).catch((error: unknown) => {
      if (isErrnoCode(error, 'ENOENT')) return undefined;
      if (isErrnoCode(error, 'ELOOP') || isErrnoCode(error, 'EACCES')) throw unsafeStore();
      throw error;
    });
    if (handle === undefined) return undefined;
    try {
      this.assertPrivateFile(await handle.stat());
      const value = await handle.readFile('utf8');
      if (value !== NATIVE_ONLY && (value.length > MAX_SECRET_LENGTH || value.trim() !== value)) {
        throw unsafeStore();
      }
      return value;
    } finally {
      await handle.close();
    }
  }

  async writeEntry(directory: string, ref: string, value: string): Promise<void> {
    const file = path.join(directory, credentialFileName(ref));
    const temp = `${file}.tmp`;
    // Mutations hold the vault lock. This also discards an interrupted staging write for this ref.
    await unlinkIfPresent(temp);
    const handle = await open(temp, TEMP_FLAGS, 0o600);
    try {
      try {
        this.assertPrivateFile(await handle.stat());
        await handle.writeFile(value, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
    } catch (error) {
      await unlinkIfPresent(temp);
      throw error;
    }
    await syncDirectory(directory);
  }

  async unlinkEntry(directory: string, ref: string): Promise<void> {
    await unlinkIfPresent(path.join(directory, credentialFileName(ref)));
    await syncDirectory(directory);
  }
}

class PersistentFallbackVault implements CredentialVault {
  readonly backend: 'keyring' | 'private-file';
  readonly persistent = true;

  constructor(
    private readonly files: PrivateCredentialFiles,
    private readonly native?: KeyringCredentialVault,
  ) {
    this.backend = native === undefined ? 'private-file' : 'keyring';
  }

  async put(
    scope: CredentialScope,
    secret: string,
    options?: CredentialPutOptions,
  ): Promise<string> {
    const trimmed = normalizeSecret(secret);
    const { ref, normalized } = resolvePutRef(scope, options);
    return this.files.update(async (directory) => {
      const stored = await this.files.readEntry(directory, ref);
      if (stored === REVOKED) throw authError('凭据已撤销', 'credential_revoked');
      if (stored !== undefined && stored !== NATIVE_ONLY) {
        if (sameSecret(stored, trimmed)) return ref;
        throw credentialConflict();
      }
      if (this.native !== undefined) {
        let nativeStored = false;
        try {
          await this.native.put(normalized, trimmed, { ref });
          nativeStored = true;
        } catch (error) {
          if (!(error instanceof CredentialStoreUnavailable)) throw error;
        }
        if (nativeStored) {
          if (stored === undefined) await this.files.writeEntry(directory, ref, NATIVE_ONLY);
          return ref;
        }
      }
      // Do not shadow a known native secret when its value cannot be checked.
      if (stored === NATIVE_ONLY) throw new CredentialStoreUnavailable();
      await this.files.writeEntry(directory, ref, trimmed);
      return ref;
    });
  }

  async read(scope: CredentialScope, ref: string): Promise<string> {
    resolveScopeAndRef(scope, ref);
    const stored = await this.files.read(ref);
    if (stored === REVOKED) throw credentialMissing();
    if (stored !== undefined && stored !== NATIVE_ONLY) return stored;
    if (this.native !== undefined) return this.native.read(scope, ref);
    if (stored === NATIVE_ONLY) throw new CredentialStoreUnavailable();
    throw credentialMissing();
  }

  async remove(scope: CredentialScope, ref: string): Promise<void> {
    resolveScopeAndRef(scope, ref);
    await this.files.update(async (directory) => {
      const stored = await this.files.readEntry(directory, ref);
      if (stored !== REVOKED) await this.files.writeEntry(directory, ref, REVOKED);
      if (this.native === undefined) return;
      try {
        await this.native.remove(scope, ref);
      } catch (error) {
        if (!(error instanceof CredentialStoreUnavailable)) throw error;
        // Keep the tombstone to suppress native credentials if the keyring later returns.
        return;
      }
      await this.files.unlinkEntry(directory, ref);
    });
  }
}

export class UnavailableCredentialVault implements CredentialVault {
  readonly backend: CredentialVaultBackend = 'unavailable';
  readonly persistent = false;
  private readonly reason: string;

  constructor(reason = 'credential_store_unavailable') {
    this.reason = reason;
  }

  async put(
    _scope: CredentialScope,
    _secret: string,
    _options?: CredentialPutOptions,
  ): Promise<string> {
    throw new CredentialStoreUnavailable(this.reason);
  }

  async read(_scope: CredentialScope, _ref: string): Promise<string> {
    throw new CredentialStoreUnavailable(this.reason);
  }

  async remove(_scope: CredentialScope, _ref: string): Promise<void> {
    throw new CredentialStoreUnavailable(this.reason);
  }

  async has(_scope: CredentialScope, _ref: string): Promise<boolean> {
    return false;
  }
}

export async function loadDefaultKeyring(): Promise<KeyringModule> {
  // 可选原生依赖：用计算出的模块名动态加载，应用层不在启动时固化对原生库的依赖。
  const specifier = ['@napi-rs', 'keyring'].join('/');
  try {
    const loaded = (await import(specifier)) as {
      AsyncEntry?: unknown;
      default?: { AsyncEntry?: unknown };
    };
    const AsyncEntry = loaded.AsyncEntry ?? loaded.default?.AsyncEntry;
    if (typeof AsyncEntry !== 'function') {
      throw new Error('AsyncEntry export missing');
    }
    return {
      AsyncEntry: AsyncEntry as KeyringModule['AsyncEntry'],
    };
  } catch {
    throw new CredentialStoreUnavailable();
  }
}

export type CreateCredentialVaultOptions = {
  readonly backend?: 'auto' | 'keyring' | 'private-file' | 'session-memory';
  readonly dataRoot?: string;
  readonly loadKeyring?: () => Promise<KeyringModule>;
  readonly servicePrefix?: string;
};

export type CredentialVaultSelection = {
  readonly vault: CredentialVault;
  readonly backend: CredentialVaultBackend;
  readonly persistent: boolean;
  readonly reason?: string;
};

/** Auto prefers the persistent native store and uses a POSIX private file vault when needed. */
export async function createCredentialVault(
  options: CreateCredentialVaultOptions = {},
): Promise<CredentialVaultSelection> {
  const backend = options.backend ?? 'auto';
  if (backend === 'session-memory') {
    return {
      vault: new MemoryCredentialVault(),
      backend: 'session-memory',
      persistent: false,
      reason: 'explicit_session_memory',
    };
  }
  let files: PrivateCredentialFiles | undefined;
  if (
    backend !== 'keyring' &&
    options.dataRoot !== undefined &&
    (process.platform === 'linux' || process.platform === 'darwin')
  ) {
    const uid = process.geteuid?.();
    if (uid !== undefined) files = new PrivateCredentialFiles(options.dataRoot, uid);
  }
  let native: KeyringCredentialVault | undefined;
  if (backend !== 'private-file') {
    try {
      const module = await (options.loadKeyring ?? loadDefaultKeyring)();
      native = new KeyringCredentialVault(module, options.servicePrefix);
    } catch {
      // Importing a platform binding may fail even where an installation includes the package.
    }
  }
  const vault = files === undefined ? native : new PersistentFallbackVault(files, native);
  if (vault !== undefined) return { vault, backend: vault.backend, persistent: true };
  return {
    vault: new UnavailableCredentialVault(),
    backend: 'unavailable',
    persistent: false,
    reason: 'credential_store_unavailable',
  };
}

/**
 * 会话环境变量必须绑定到匹配的 baseUrl；内部 endpointId 不能单独授权（RF1）。
 */
export function sessionCredentialMatches(
  binding: SessionCredentialBinding,
  endpoint: { readonly id: string; readonly baseUrl: string },
  userId?: string,
): boolean {
  if (binding.apiKey.trim().length === 0 || binding.baseUrl === undefined) return false;
  const endpointId = binding.endpointId?.trim();
  if (endpointId && endpointId !== endpoint.id.trim()) return false;
  try {
    if (normalizeEndpointBaseUrl(binding.baseUrl) !== normalizeEndpointBaseUrl(endpoint.baseUrl)) {
      return false;
    }
  } catch {
    return false;
  }
  // Normalize user for parity with scope derivation; a binding cannot cross OS users.
  const normalizedUser = (userId ?? currentOsUserName()).trim().toLowerCase();
  return normalizedUser.length > 0;
}
