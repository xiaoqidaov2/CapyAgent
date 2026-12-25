import { createHash, randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import {
  type ConfigPatch,
  DEFAULT_ENDPOINT_BASE_URL,
  DEFAULT_ENDPOINT_ID,
  normalizeEndpointBaseUrl,
  parseStoredSettings,
  SETTINGS_FILE,
  type StoredSettingsV2,
} from '../core/store/settings-store.js';
import { isErrnoCode, writeFileAtomic } from '../core/trace/fs-utils.js';
import { isRecord } from '../core/trace/json.js';
import { ConfigAuthority } from './config-authority.js';
import type { CredentialVault } from './credential-vault.js';

/**
 * CapyAgent 0.2.0 first-launch migration from a verified 0.1.x data root.
 *
 * Boundaries:
 *  - The old root is passed explicitly (or resolved from the verified legacy
 *    coordinates); it is never guessed by replacing the new product name.
 *  - The secret file (`.secrets/model-key`) is never copied into staging, the
 *    new root, or the read-only backup. It can only be imported by the main
 *    process after explicit user confirmation into a matching endpoint vault.
 *  - Old permissions (`rules`) are reset, pending effects stay blocked by the
 *    checkpoint gate, and migrated schedules are parked for review instead of
 *    being activated by a launch.
 *  - Every state transition is recorded in `<newRoot>/migration-v2.json`;
 *    crashes resume idempotently from the recorded re-entry point.
 */

export const MIGRATION_FILE = 'migration-v2.json';
export const MIGRATION_STATE_DIR = '.migration-v2';
export const MIGRATION_BACKUP_DIR = 'migration-backup';
export const MIGRATION_RECOVERY_DIR = 'recovery';

export const MIGRATION_CATEGORIES = [
  'settings',
  'model',
  'sessions',
  'traces',
  'evidence',
  'checkpoints',
  'assets',
  'candidates',
  'workspaces',
  'schedule',
  'audit',
  'onboarding',
  'other',
] as const;
export type MigrationCategory = (typeof MIGRATION_CATEGORIES)[number];

export type MigrationState = 'staged' | 'verified' | 'committed' | 'recovered' | 'conflict';
export type MigrationReentry =
  | 'none'
  | 'stage'
  | 'verify'
  | 'commit'
  | 'legacy-secret'
  | 'resolve-conflicts'
  | 'locate-source';

export type MigrationSourceIdentity = {
  readonly product: 'lingyi';
  readonly displayName: '灵弈';
  readonly packageName: 'lingyi';
  readonly version?: string;
  readonly appId?: string;
  readonly nsisGuid?: string;
  readonly detectedBy: readonly string[];
};

export type MigrationConflict = {
  readonly path: string;
  readonly reason: string;
  readonly existingSha256?: string;
  readonly incomingSha256?: string;
  readonly recoveryPath?: string;
};

export type LegacySecretReport = {
  readonly present: boolean;
  readonly keyFile: string;
  readonly imported: boolean;
  readonly deleted: boolean;
  readonly blocked: boolean;
  readonly reason?: string;
  readonly endpoint?: { readonly id: string; readonly baseUrl: string };
};

export type MigrationReport = {
  readonly schemaVersion: 1;
  readonly migrationId: string;
  readonly state: MigrationState;
  readonly reentry: MigrationReentry;
  readonly source: MigrationSourceIdentity;
  readonly oldRoot: string;
  readonly newRoot: string;
  readonly counts: Record<MigrationCategory, number> & {
    readonly total: number;
    readonly bytes: number;
  };
  readonly nonSecretHashes: Record<string, string>;
  readonly conflicts: readonly MigrationConflict[];
  readonly legacySecret: LegacySecretReport;
  readonly backup: {
    readonly path: string | null;
    readonly readOnly: boolean;
    readonly secretExcluded: true;
  };
  readonly schedules: {
    readonly migrated: number;
    readonly pendingReviewPath: string | null;
    readonly active: false;
  };
  readonly permissionsInherited: false;
  readonly pendingActionsInherited: false;
  readonly migrationFile: string;
  readonly recoveryDir: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly committedAt?: string;
};

export type InventoryFile = {
  readonly path: string;
  readonly category: MigrationCategory;
  readonly bytes: number;
  readonly sha256: string;
  readonly nonSecretHash: string;
};

export type DataInventory = {
  readonly schemaVersion: 1;
  readonly root: string;
  readonly files: readonly InventoryFile[];
  readonly counts: Record<MigrationCategory, number>;
  readonly bytes: number;
  readonly manifestHash: string;
  readonly nonSecretHashes: Record<string, string>;
};

export type MigrationEntry = {
  /** Target path relative to the new data root, `/` separated. */
  readonly path: string;
  /** Source path relative to the old data root, `/` separated. */
  readonly sourcePath: string;
  readonly category: MigrationCategory;
  readonly bytes: number;
  readonly sha256: string;
  readonly nonSecretHash: string;
  readonly transform?: 'settings' | 'model-config' | 'gui-runtime' | 'legacy-names' | 'onboarding';
};

type MigrationRecord = MigrationReport & {
  readonly entries: readonly MigrationEntry[];
  readonly sourceFingerprint: string;
  readonly stageDir: string;
  readonly dataCommitted: boolean;
};

export type LegacySecretRequest = {
  readonly keyFile: string;
  /** Present only when the legacy model configuration identifies a matched endpoint. */
  readonly endpoint?: { readonly id: string; readonly baseUrl: string };
  readonly modelId?: string;
};

export type LegacySecretAction = 'import' | 'delete' | 'defer';

export type LegacySecretOption =
  | {
      readonly mode: 'confirm';
      readonly confirm: (
        request: LegacySecretRequest,
      ) => LegacySecretAction | Promise<LegacySecretAction>;
      readonly vault?: CredentialVault;
      readonly userId?: string;
    }
  | { readonly mode: 'delete' }
  | { readonly mode: 'defer' };

export type MigrateDataOptions = {
  readonly clock?: { now(): number };
  readonly hooks?: {
    readonly onState?: (
      state: MigrationState,
      info: { readonly migrationId: string; readonly reentry: MigrationReentry },
    ) => void | Promise<void>;
    readonly onCommit?: (path: string, index: number) => void | Promise<void>;
  };
  readonly legacySecret?: LegacySecretOption;
};

type Clock = { now(): number };

export const LEGACY_ONBOARDING_KEY = 'lingyi.onboarding.complete';
export const NEW_ONBOARDING_KEY = 'capyagent.onboarding.complete';
export const LEGACY_WORKSPACE_KEY = 'lingyi.workspace';
export const NEW_WORKSPACE_KEY = 'capyagent.workspace';
const LEGACY_SECRET_FILE = '.secrets/model-key';

const SKIP_TOP_LEVEL = new Set([
  '.secrets',
  MIGRATION_STATE_DIR,
  MIGRATION_BACKUP_DIR,
  MIGRATION_RECOVERY_DIR,
  'node_modules',
]);
const SKIP_FILES = new Set([
  MIGRATION_FILE,
  '.capyagent.lock',
  '.config.lock',
  'credential-transactions.json',
]);

function nowIso(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}

function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }
  return value;
}

function stableJsonText(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function nonSecretHashFor(relPath: string, bytes: Uint8Array): string {
  if (relPath.endsWith('.json')) {
    try {
      const text = Buffer.from(bytes).toString('utf8');
      return sha256Bytes(stableJsonText(JSON.parse(text)));
    } catch {
      // Fall through to the raw content hash; corrupt JSON still migrates as bytes.
    }
  }
  return sha256Bytes(bytes);
}

function emptyCounts(): Record<MigrationCategory, number> {
  return Object.fromEntries(MIGRATION_CATEGORIES.map((category) => [category, 0])) as Record<
    MigrationCategory,
    number
  >;
}

function categoryFor(relPath: string): MigrationCategory {
  const normalized = relPath.replace(/\\/g, '/');
  if (normalized === SETTINGS_FILE) return 'settings';
  if (normalized === 'model-config.json' || normalized === 'gui-runtime.json') return 'model';
  if (normalized === 'gui/sessions.json' || normalized.startsWith('work/')) return 'sessions';
  if (normalized.startsWith('traces/')) return 'traces';
  if (
    normalized.startsWith('frames/') ||
    normalized.startsWith('recordings/') ||
    normalized.startsWith('tool-results/')
  ) {
    return 'evidence';
  }
  if (normalized.startsWith('checkpoints/')) return 'checkpoints';
  if (normalized.startsWith('assets/') || normalized.startsWith('index/')) return 'assets';
  if (normalized.startsWith('candidates/')) return 'candidates';
  if (
    normalized === 'workspaces.json' ||
    normalized === 'workspace-refs.json' ||
    normalized.startsWith('workspaces/')
  ) {
    return 'workspaces';
  }
  if (normalized === 'schedules.json' || normalized === 'schedule-history.jsonl') {
    return 'schedule';
  }
  if (
    normalized === 'settings-audit.jsonl' ||
    normalized === 'settings-history.json' ||
    normalized === 'skill-selection.jsonl' ||
    normalized.startsWith('logs/')
  ) {
    return 'audit';
  }
  if (
    normalized === 'onboarding.json' ||
    normalized === 'onboarding-complete' ||
    normalized === 'ui-state.json'
  ) {
    return 'onboarding';
  }
  return 'other';
}

function isSkipped(relPath: string): boolean {
  const parts = relPath.split('/');
  const first = parts[0];
  if (first !== undefined && SKIP_TOP_LEVEL.has(first)) return true;
  if (parts.length === 1 && first !== undefined && SKIP_FILES.has(first)) return true;
  const base = parts[parts.length - 1] ?? '';
  if (base.includes('.tmp-') || base.startsWith('migration-v2.json.tmp-')) return true;
  if (relPath.startsWith(`${MIGRATION_RECOVERY_DIR}/`)) return true;
  return false;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(directory: string, prefix: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (isSkipped(rel)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(absolute, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      out.push(rel);
    }
  }
  await walk(root, '');
  return out;
}

/**
 * Non-secret data inventory. Secrets, locks, generated migration state and
 * backups are excluded so before/after manifests compare the same universe.
 */
export async function inventoryDataRoot(root: string): Promise<DataInventory> {
  const resolved = path.resolve(root);
  const paths = await walkFiles(resolved);
  const files: InventoryFile[] = [];
  const counts = emptyCounts();
  let bytes = 0;
  for (const rel of paths) {
    const absolute = path.join(resolved, ...rel.split('/'));
    let content: Buffer;
    try {
      content = await readFile(absolute);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) continue;
      throw error;
    }
    const category = categoryFor(rel);
    const file: InventoryFile = {
      path: rel,
      category,
      bytes: content.byteLength,
      sha256: sha256Bytes(content),
      nonSecretHash: nonSecretHashFor(rel, content),
    };
    files.push(file);
    counts[category] += 1;
    bytes += content.byteLength;
  }
  const nonSecretHashes: Record<string, string> = {};
  for (const file of files) nonSecretHashes[file.path] = file.nonSecretHash;
  const manifestHash = sha256Bytes(
    stableJsonText(files.map((file) => ({ path: file.path, sha256: file.sha256 }))),
  );
  return {
    schemaVersion: 1,
    root: resolved,
    files,
    counts,
    bytes,
    manifestHash,
    nonSecretHashes,
  };
}

/* --------------------------------------------------------------- data roots */

export function hostAppDataRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    if (appData !== undefined && appData.length > 0) return path.resolve(appData);
    return path.join(os.homedir(), 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg !== undefined && xdg.length > 0
    ? path.resolve(xdg)
    : path.join(os.homedir(), '.config');
}

/** Neither host imports Electron for this: default is `%APPDATA%/CapyAgent/data`. */
export function resolveDefaultDataRoot(
  options: {
    readonly explicitRoot?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly platform?: NodeJS.Platform;
  } = {},
): string {
  const env = options.env ?? process.env;
  const explicit = options.explicitRoot?.trim() || env.CAPYAGENT_DATA_ROOT?.trim();
  if (explicit !== undefined && explicit.length > 0) return path.resolve(explicit);
  return path.join(hostAppDataRoot(env, options.platform ?? process.platform), 'CapyAgent', 'data');
}

/**
 * Verified 0.1.x coordinates only: old productName was 灵弈 and old
 * userData/data live under `%APPDATA%/灵弈[/data]`. Explicit override wins;
 * we never derive the old path from the new CapyAgent name.
 */
export function legacyDataRootCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const candidates: string[] = [];
  const explicit = env.CAPYAGENT_LEGACY_DATA_ROOT?.trim();
  if (explicit !== undefined && explicit.length > 0) candidates.push(path.resolve(explicit));
  // Verified from the real 0.1.2 installer/config: old defaultDataRoot was
  // app.getPath('userData')/data = %APPDATA%/灵弈/data. The parent profile
  // directory is NOT a data root.
  candidates.push(path.join(hostAppDataRoot(env, platform), '灵弈', 'data'));
  return [...new Set(candidates)];
}

/** Verified 0.1.x Electron profile directory (Chromium Local Storage lives here). */
export function legacyProfileRootCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const candidates: string[] = [];
  const explicit = env.CAPYAGENT_LEGACY_PROFILE_ROOT?.trim();
  if (explicit !== undefined && explicit.length > 0) candidates.push(path.resolve(explicit));
  candidates.push(path.join(hostAppDataRoot(env, platform), '灵弈'));
  return [...new Set(candidates)];
}

/** Import-time conversion of old renderer localStorage keys (never used at runtime). */
export function convertLegacyRendererKeys(
  entries: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(entries)) {
    const key = convertLegacyKey(rawKey);
    if (key === LEGACY_ONBOARDING_KEY || key === LEGACY_WORKSPACE_KEY) continue;
    out[key] = convertLegacyString(rawValue);
  }
  return out;
}

/** Injected into the renderer once after importing a legacy profile's Local Storage. */
export function legacyRendererStorageScript(): string {
  const pairs = JSON.stringify([
    [LEGACY_ONBOARDING_KEY, NEW_ONBOARDING_KEY],
    [LEGACY_WORKSPACE_KEY, NEW_WORKSPACE_KEY],
  ]);
  return `(() => {
    const pairs = ${pairs};
    for (const [legacyKey, newKey] of pairs) {
      let value = null;
      try { value = window.localStorage.getItem(legacyKey); } catch { return false; }
      if (value === null) continue;
      try {
        if (window.localStorage.getItem(newKey) === null) window.localStorage.setItem(newKey, value);
        window.localStorage.removeItem(legacyKey);
      } catch { return false; }
    }
    return true;
  })()`;
}

export type RendererStorageMigration = {
  readonly copied: boolean;
  readonly conflict: boolean;
  readonly files: number;
  readonly marker: string;
  readonly oldLocalStorage: string;
  readonly newLocalStorage: string;
};

/**
 * Copy only the legacy Chromium `Local Storage` subtree into the new profile
 * (never cookies/cache/whole profile). Existing new-profile storage is never
 * overwritten; a conflict is reported and conversion is skipped.
 */
export async function migrateLegacyRendererStorage(args: {
  readonly oldProfileRoot: string;
  readonly newProfileRoot: string;
}): Promise<RendererStorageMigration> {
  const oldLocalStorage = path.join(path.resolve(args.oldProfileRoot), 'Local Storage');
  const newLocalStorage = path.join(path.resolve(args.newProfileRoot), 'Local Storage');
  const marker = path.join(path.resolve(args.newProfileRoot), '.capyagent-legacy-storage.json');
  if (await pathExists(marker)) {
    return {
      copied: false,
      conflict: false,
      files: 0,
      marker,
      oldLocalStorage,
      newLocalStorage,
    };
  }
  if (!(await directoryExists(oldLocalStorage))) {
    return {
      copied: false,
      conflict: false,
      files: 0,
      marker,
      oldLocalStorage,
      newLocalStorage,
    };
  }
  if (await directoryExists(newLocalStorage)) {
    const entries = await readdir(newLocalStorage).catch(() => [] as string[]);
    if (entries.length > 0) {
      return {
        copied: false,
        conflict: true,
        files: 0,
        marker,
        oldLocalStorage,
        newLocalStorage,
      };
    }
  }
  await mkdir(newLocalStorage, { recursive: true });
  const oldLevelDb = path.join(oldLocalStorage, 'leveldb');
  const newLevelDb = path.join(newLocalStorage, 'leveldb');
  if (await directoryExists(oldLevelDb)) {
    await mkdir(newLevelDb, { recursive: true });
    const files = await readdir(oldLevelDb, { withFileTypes: true });
    let copied = 0;
    for (const file of files) {
      if (!file.isFile()) continue;
      if (file.name === 'LOCK') continue;
      await copyFile(path.join(oldLevelDb, file.name), path.join(newLevelDb, file.name));
      copied += 1;
    }
    await writeFileAtomic(
      marker,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          source: oldLocalStorage,
          copiedFiles: copied,
          convertedAt: null,
        },
        null,
        2,
      )}
`,
      0o600,
    );
    return {
      copied: copied > 0,
      conflict: false,
      files: copied,
      marker,
      oldLocalStorage,
      newLocalStorage,
    };
  }
  return {
    copied: false,
    conflict: false,
    files: 0,
    marker,
    oldLocalStorage,
    newLocalStorage,
  };
}

/* ------------------------------------------------------------ transformations */

function convertLegacyString(value: string): string {
  return value
    .replaceAll('lingyi-frame://', 'capyagent-frame://')
    .replaceAll('LINGYI_', 'CAPYAGENT_')
    .replace(/\blingyi:/g, 'capyagent:');
}

function convertLegacyKey(key: string): string {
  if (key === LEGACY_ONBOARDING_KEY) return NEW_ONBOARDING_KEY;
  if (key === LEGACY_WORKSPACE_KEY) return NEW_WORKSPACE_KEY;
  return convertLegacyString(key);
}

function convertLegacyValue(value: unknown): unknown {
  if (typeof value === 'string') return convertLegacyString(value);
  if (Array.isArray(value)) return value.map(convertLegacyValue);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[convertLegacyKey(key)] = convertLegacyValue(entry);
    }
    return out;
  }
  return value;
}

type LegacyModelSelection = {
  readonly baseUrl?: string;
  readonly endpointId?: string;
  readonly modelId?: string;
  readonly sawConfig: boolean;
};

async function readLegacyModelSelection(oldRoot: string): Promise<LegacyModelSelection> {
  let baseUrl: string | undefined;
  let endpointId: string | undefined;
  let modelId: string | undefined;
  let sawConfig = false;
  try {
    const raw: unknown = JSON.parse(
      await readFile(path.join(oldRoot, 'model-config.json'), 'utf8'),
    );
    if (isRecord(raw)) {
      sawConfig = true;
      if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim().length > 0) {
        baseUrl = raw.baseUrl.trim();
      }
      if (typeof raw.endpointId === 'string' && raw.endpointId.trim().length > 0) {
        endpointId = raw.endpointId.trim();
      }
      if (typeof raw.modelId === 'string' && raw.modelId.trim().length > 0) {
        modelId = raw.modelId.trim();
      }
    }
  } catch {
    // Missing or invalid legacy model config is handled by the caller.
  }
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(oldRoot, 'gui-runtime.json'), 'utf8'));
    if (isRecord(raw)) {
      const model = isRecord(raw.model) ? raw.model : undefined;
      if (model !== undefined) {
        if (
          baseUrl === undefined &&
          typeof model.baseUrl === 'string' &&
          model.baseUrl.trim().length > 0
        ) {
          baseUrl = model.baseUrl.trim();
        }
        if (
          endpointId === undefined &&
          typeof model.endpointId === 'string' &&
          model.endpointId.trim().length > 0
        ) {
          endpointId = model.endpointId.trim();
        }
        if (
          modelId === undefined &&
          typeof model.modelId === 'string' &&
          model.modelId.trim().length > 0
        ) {
          modelId = model.modelId.trim();
        }
      }
    }
  } catch {
    // gui-runtime.json is historical input only.
  }
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(oldRoot, SETTINGS_FILE), 'utf8'));
    if (isRecord(raw)) {
      sawConfig = true;
      if (isRecord(raw.endpoint)) {
        if (baseUrl === undefined && typeof raw.endpoint.baseUrl === 'string') {
          baseUrl = raw.endpoint.baseUrl;
        }
        if (endpointId === undefined && typeof raw.endpoint.id === 'string') {
          endpointId = raw.endpoint.id;
        }
      }
      if (modelId === undefined && typeof raw.modelId === 'string') modelId = raw.modelId;
    }
  } catch {
    // Settings conversion reports malformed files as conflicts separately.
  }
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(endpointId === undefined ? {} : { endpointId }),
    ...(modelId === undefined ? {} : { modelId }),
    sawConfig,
  };
}

function convertSettings(rawText: string, selection: LegacyModelSelection): string {
  const { doc } = parseStoredSettings(JSON.parse(rawText));
  const sanitized: StoredSettingsV2 = {
    schemaVersion: 2,
    rev: doc.rev,
    language: doc.language,
    endpoint: {
      id: selection.endpointId ?? doc.endpoint.id,
      baseUrl: normalizeEndpointBaseUrl(selection.baseUrl ?? doc.endpoint.baseUrl),
    },
    modelId: selection.modelId ?? doc.modelId,
    selection: doc.selection,
    limits: doc.limits,
    // Permissions never cross the migration boundary.
    permissionMode: 'ask',
    rules: [],
    updatedAt: doc.updatedAt,
    ...(doc.modelProfileName === undefined ? {} : { modelProfileName: doc.modelProfileName }),
  };
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

function stripLegacyKeyFile(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  delete out.apiKeyFile;
  if (isRecord(raw.model)) {
    const model: Record<string, unknown> = { ...raw.model };
    delete model.apiKeyFile;
    out.model = model;
  }
  return out;
}

function transformContent(
  relPath: string,
  raw: Buffer,
  selection: LegacyModelSelection,
): { readonly bytes: Buffer; readonly transform?: MigrationEntry['transform'] } {
  const text = raw.toString('utf8');
  if (relPath === SETTINGS_FILE) {
    try {
      return {
        bytes: Buffer.from(convertSettings(text, selection), 'utf8'),
        transform: 'settings',
      };
    } catch {
      return { bytes: raw, transform: 'settings' };
    }
  }
  if (relPath === 'model-config.json') {
    try {
      const rawJson: unknown = JSON.parse(text);
      const converted = convertLegacyValue(stripLegacyKeyFile(rawJson));
      return {
        bytes: Buffer.from(`${JSON.stringify(converted, null, 2)}\n`, 'utf8'),
        transform: 'model-config',
      };
    } catch {
      return { bytes: raw };
    }
  }
  if (relPath === 'gui-runtime.json') {
    try {
      const rawJson: unknown = JSON.parse(text);
      const converted = convertLegacyValue(stripLegacyKeyFile(rawJson));
      return {
        bytes: Buffer.from(`${JSON.stringify(converted, null, 2)}\n`, 'utf8'),
        transform: 'gui-runtime',
      };
    } catch {
      return { bytes: raw };
    }
  }
  if (
    relPath === 'onboarding.json' ||
    relPath === 'ui-state.json' ||
    relPath === 'workspaces.json' ||
    relPath === 'workspace-refs.json' ||
    relPath.startsWith('workspaces/')
  ) {
    if (relPath.endsWith('.json')) {
      try {
        const converted = convertLegacyValue(JSON.parse(text));
        return {
          bytes: Buffer.from(`${JSON.stringify(converted, null, 2)}\n`, 'utf8'),
          transform: 'legacy-names',
        };
      } catch {
        return { bytes: raw };
      }
    }
  }
  if (relPath === 'onboarding-complete') {
    const complete = ['1', 'true', 'yes'].includes(text.trim().toLowerCase());
    return {
      bytes: Buffer.from(
        `${JSON.stringify({ [NEW_ONBOARDING_KEY]: complete }, null, 2)}\n`,
        'utf8',
      ),
      transform: 'onboarding',
    };
  }
  return { bytes: raw };
}

function canonicalValueFor(relPath: string, bytes: Uint8Array): string {
  return nonSecretHashFor(relPath, bytes);
}

function targetPathFor(sourceRel: string): string {
  if (sourceRel === 'schedules.json') return 'schedules.pending-review.json';
  if (sourceRel === 'onboarding-complete') return 'onboarding.json';
  return sourceRel;
}

async function buildPlan(
  oldRoot: string,
  inventory: DataInventory,
  clock: Clock,
): Promise<readonly MigrationEntry[]> {
  const selection = await readLegacyModelSelection(oldRoot);
  const entries: MigrationEntry[] = [];
  for (const file of inventory.files) {
    if (file.path === LEGACY_SECRET_FILE || file.path.startsWith('.secrets/')) continue;
    const sourceAbs = path.join(oldRoot, ...file.path.split('/'));
    let raw: Buffer;
    try {
      raw = await readFile(sourceAbs);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) continue;
      throw error;
    }
    const transformed = transformContent(file.path, raw, selection);
    const targetPath = targetPathFor(file.path);
    const bytes = transformed.bytes;
    entries.push({
      path: targetPath,
      sourcePath: file.path,
      category: categoryFor(file.path),
      bytes: bytes.byteLength,
      sha256: sha256Bytes(bytes),
      nonSecretHash: canonicalValueFor(targetPath, bytes),
      ...(transformed.transform === undefined ? {} : { transform: transformed.transform }),
    });
  }
  entries.sort((left, right) => left.path.localeCompare(right.path));
  void clock;
  return entries;
}

function countsFor(entries: readonly MigrationEntry[]): Record<MigrationCategory, number> & {
  readonly total: number;
  readonly bytes: number;
} {
  const counts = emptyCounts();
  let bytes = 0;
  for (const entry of entries) {
    counts[entry.category] += 1;
    bytes += entry.bytes;
  }
  return { ...counts, total: entries.length, bytes };
}

function sourceIdentityFor(
  inventory: DataInventory,
  legacyIdentity: Record<string, unknown> | undefined,
): MigrationSourceIdentity {
  const detectedBy: string[] = [];
  const paths = new Set(inventory.files.map((file) => file.path));
  if (paths.has(SETTINGS_FILE)) detectedBy.push('settings.json');
  if (paths.has('model-config.json')) detectedBy.push('model-config.json');
  if (paths.has('gui-runtime.json')) detectedBy.push('gui-runtime.json');
  if (paths.has('gui/sessions.json') || paths.has('work/sessions.json'))
    detectedBy.push('sessions');
  if (paths.has('assets')) detectedBy.push('assets');
  const rawIdentity = legacyIdentity;
  const version =
    rawIdentity !== undefined && typeof rawIdentity.version === 'string'
      ? rawIdentity.version
      : undefined;
  const appId =
    rawIdentity !== undefined && typeof rawIdentity.appId === 'string'
      ? rawIdentity.appId
      : undefined;
  const nsisGuid =
    rawIdentity !== undefined && typeof rawIdentity.nsisGuid === 'string'
      ? rawIdentity.nsisGuid
      : undefined;
  if (rawIdentity !== undefined) detectedBy.push('legacy-identity.json');
  return {
    product: 'lingyi',
    displayName: '灵弈',
    packageName: 'lingyi',
    ...(version === undefined ? {} : { version }),
    ...(appId === undefined ? {} : { appId }),
    ...(nsisGuid === undefined ? {} : { nsisGuid }),
    detectedBy,
  };
}

async function readLegacyIdentity(oldRoot: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = JSON.parse(
      await readFile(path.join(oldRoot, 'legacy-identity.json'), 'utf8'),
    );
    return isRecord(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------- record file */

function isMigrationRecord(value: unknown): value is MigrationRecord {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === 1 &&
    typeof value.migrationId === 'string' &&
    typeof value.state === 'string' &&
    Array.isArray(value.entries) &&
    typeof value.sourceFingerprint === 'string' &&
    typeof value.newRoot === 'string' &&
    typeof value.oldRoot === 'string'
  );
}

async function readMigrationRecord(newRoot: string): Promise<MigrationRecord | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(newRoot, MIGRATION_FILE), 'utf8'));
    return isMigrationRecord(raw) ? raw : undefined;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function writeRecord(newRoot: string, record: MigrationRecord): Promise<void> {
  await writeFileAtomic(
    path.join(newRoot, MIGRATION_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
    0o600,
  );
}

function reportOf(record: MigrationRecord): MigrationReport {
  const {
    entries: _entries,
    sourceFingerprint: _fingerprint,
    stageDir: _stageDir,
    dataCommitted: _dataCommitted,
    ...report
  } = record;
  return report;
}

/* ---------------------------------------------------------------- staging */

async function hashFileOrUndefined(filePath: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(filePath);
    return sha256Bytes(bytes);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

async function ensureStagedEntry(
  oldRoot: string,
  stageDir: string,
  entry: MigrationEntry,
  selection: LegacyModelSelection,
): Promise<void> {
  const staged = path.join(stageDir, ...entry.path.split('/'));
  const current = await hashFileOrUndefined(staged);
  if (current === entry.sha256) return;
  const source = path.join(oldRoot, ...entry.sourcePath.split('/'));
  let raw: Buffer;
  try {
    raw = await readFile(source);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `迁移源文件缺失：${entry.sourcePath}`);
    }
    throw error;
  }
  const transformed = transformContent(entry.sourcePath, raw, selection);
  const digest = sha256Bytes(transformed.bytes);
  if (digest !== entry.sha256) {
    throw new CapyAgentError(
      ERROR.STORE_CHECKSUM_MISMATCH,
      `迁移源文件在计划后发生变化：${entry.sourcePath}`,
    );
  }
  await mkdir(path.dirname(staged), { recursive: true });
  const temp = `${staged}.tmp-${randomUUID()}`;
  const handle = await open(temp, 'w', entry.sourcePath === SETTINGS_FILE ? 0o600 : 0o644);
  try {
    await handle.writeFile(transformed.bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, staged);
}

async function verifyStaged(
  oldRoot: string,
  stageDir: string,
  entries: readonly MigrationEntry[],
  selection: LegacyModelSelection,
): Promise<MigrationConflict[]> {
  const conflicts: MigrationConflict[] = [];
  for (const entry of entries) {
    const staged = path.join(stageDir, ...entry.path.split('/'));
    let digest = await hashFileOrUndefined(staged);
    if (digest === undefined) {
      try {
        await ensureStagedEntry(oldRoot, stageDir, entry, selection);
        digest = await hashFileOrUndefined(staged);
      } catch {
        // Fall through to a structured conflict below.
      }
    }
    if (digest !== entry.sha256) {
      conflicts.push({
        path: entry.path,
        reason: 'stage_verify_failed',
        incomingSha256: entry.sha256,
        ...(digest === undefined ? {} : { existingSha256: digest }),
      });
    }
  }
  return conflicts;
}

async function writeConflictCopy(
  recoveryRoot: string,
  relPath: string,
  bytes: Buffer | undefined,
  stageFile: string,
): Promise<string> {
  const recoveryPath = path.join(recoveryRoot, ...relPath.split('/'));
  await mkdir(path.dirname(recoveryPath), { recursive: true });
  if (bytes !== undefined) {
    await writeFileAtomic(recoveryPath, bytes);
  } else if (await pathExists(stageFile)) {
    await copyFile(stageFile, recoveryPath);
  }
  return recoveryPath;
}

async function commitEntries(
  newRoot: string,
  oldRoot: string,
  stageDir: string,
  recoveryRoot: string,
  entries: readonly MigrationEntry[],
  selection: LegacyModelSelection,
  options: MigrateDataOptions,
): Promise<MigrationConflict[]> {
  const conflicts: MigrationConflict[] = [];
  let index = 0;
  for (const entry of entries) {
    index += 1;
    const target = path.join(newRoot, ...entry.path.split('/'));
    const staged = path.join(stageDir, ...entry.path.split('/'));
    let targetDigest = await hashFileOrUndefined(target);
    if (targetDigest === entry.sha256) {
      await options.hooks?.onCommit?.(entry.path, index);
      continue;
    }
    // Make sure we have verified bytes even after an interrupted commit.
    if ((await hashFileOrUndefined(staged)) !== entry.sha256) {
      try {
        await ensureStagedEntry(oldRoot, stageDir, entry, selection);
      } catch {
        conflicts.push({ path: entry.path, reason: 'stage_missing', incomingSha256: entry.sha256 });
        continue;
      }
    }
    await mkdir(path.dirname(target), { recursive: true });
    // Re-check right before the atomic rename; existing data is never overwritten.
    targetDigest = await hashFileOrUndefined(target);
    if (targetDigest === entry.sha256) {
      await options.hooks?.onCommit?.(entry.path, index);
      continue;
    }
    if (targetDigest !== undefined || (await pathExists(target))) {
      const recoveryPath = await writeConflictCopy(recoveryRoot, entry.path, undefined, staged);
      conflicts.push({
        path: entry.path,
        reason: 'target_exists',
        existingSha256: targetDigest ?? 'non_file',
        incomingSha256: entry.sha256,
        recoveryPath,
      });
      continue;
    }
    const tempTarget = `${target}.migrating-${randomUUID()}`;
    await copyFile(staged, tempTarget);
    try {
      await rename(tempTarget, target);
    } catch (error) {
      await unlink(tempTarget).catch(() => undefined);
      throw error;
    }
    await options.hooks?.onCommit?.(entry.path, index);
  }
  return conflicts;
}

/* ------------------------------------------------------------------ backup */

const BACKUP_MARKER = '.migration-backup.json';

async function chmodReadOnlyTree(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await chmodReadOnlyTree(absolute);
      await chmod(absolute, 0o555).catch(() => undefined);
    } else if (entry.isFile()) {
      await chmod(absolute, 0o444).catch(() => undefined);
    }
  }
}

async function createReadOnlyBackup(
  newRoot: string,
  migrationId: string,
  stageDir: string,
  entries: readonly MigrationEntry[],
  clock: Clock,
): Promise<string> {
  const backupRoot = path.join(newRoot, MIGRATION_BACKUP_DIR, migrationId);
  const marker = path.join(backupRoot, BACKUP_MARKER);
  if (await pathExists(marker)) return backupRoot;
  await mkdir(backupRoot, { recursive: true });
  for (const entry of entries) {
    const staged = path.join(stageDir, ...entry.path.split('/'));
    const destination = path.join(backupRoot, ...entry.path.split('/'));
    const digest = await hashFileOrUndefined(staged);
    if (digest !== entry.sha256) continue;
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(staged, destination);
    await chmod(destination, 0o444).catch(() => undefined);
  }
  await writeFileAtomic(
    marker,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        migrationId,
        secretExcluded: true,
        createdAt: nowIso(clock),
        entries: entries.map((entry) => ({ path: entry.path, sha256: entry.sha256 })),
      },
      null,
      2,
    )}\n`,
    0o444,
  );
  await chmodReadOnlyTree(backupRoot);
  return backupRoot;
}

/* ------------------------------------------------------------ legacy secret */

async function detectLegacySecret(oldRoot: string): Promise<string | undefined> {
  const candidate = path.join(oldRoot, '.secrets', 'model-key');
  try {
    const info = await stat(candidate);
    if (info.isFile()) return candidate;
  } catch {
    // No legacy secret.
  }
  return undefined;
}

function endpointForLegacySecret(
  selection: LegacyModelSelection,
): { id: string; baseUrl: string } | undefined {
  if (!selection.sawConfig && selection.baseUrl === undefined) return undefined;
  let baseUrl = selection.baseUrl ?? DEFAULT_ENDPOINT_BASE_URL;
  try {
    baseUrl = normalizeEndpointBaseUrl(baseUrl);
  } catch {
    return undefined;
  }
  return { id: selection.endpointId ?? DEFAULT_ENDPOINT_ID, baseUrl };
}

function secretErrorReason(error: unknown): string {
  if (error instanceof CapyAgentError) return error.detail ?? error.code;
  return 'credential_commit_failed';
}

async function resolveLegacySecret(args: {
  oldRoot: string;
  newRoot: string;
  selection: LegacyModelSelection;
  option: LegacySecretOption;
  clock: Clock;
  vaultOverride?: { vault?: CredentialVault; userId?: string };
}): Promise<LegacySecretReport> {
  const secretFile = await detectLegacySecret(args.oldRoot);
  if (secretFile === undefined) {
    return {
      present: false,
      keyFile: LEGACY_SECRET_FILE,
      imported: false,
      deleted: false,
      blocked: false,
    };
  }
  const endpoint = endpointForLegacySecret(args.selection);
  const base: LegacySecretReport = {
    present: true,
    keyFile: LEGACY_SECRET_FILE,
    imported: false,
    deleted: false,
    blocked: true,
    reason: 'confirmation_required',
    ...(endpoint === undefined ? {} : { endpoint }),
  };
  if (args.option.mode === 'defer') return base;
  if (args.option.mode === 'delete') {
    try {
      await unlink(secretFile);
      return {
        present: true,
        keyFile: LEGACY_SECRET_FILE,
        imported: false,
        deleted: true,
        blocked: false,
        ...(endpoint === undefined ? {} : { endpoint }),
      };
    } catch {
      return { ...base, reason: 'legacy_secret_delete_failed' };
    }
  }
  let action: LegacySecretAction;
  try {
    action = await args.option.confirm({
      keyFile: LEGACY_SECRET_FILE,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(args.selection.modelId === undefined ? {} : { modelId: args.selection.modelId }),
    });
  } catch {
    return { ...base, reason: 'confirmation_failed' };
  }
  if (action === 'defer') return base;
  if (action === 'delete') {
    try {
      await unlink(secretFile);
      return {
        present: true,
        keyFile: LEGACY_SECRET_FILE,
        imported: false,
        deleted: true,
        blocked: false,
        ...(endpoint === undefined ? {} : { endpoint }),
      };
    } catch {
      return { ...base, reason: 'legacy_secret_delete_failed' };
    }
  }
  if (endpoint === undefined) {
    return { ...base, reason: 'endpoint_unmatched' };
  }
  const vault = args.vaultOverride?.vault ?? args.option.vault;
  if (vault === undefined) {
    return { ...base, reason: 'credential_vault_unavailable' };
  }
  let secret: string;
  try {
    secret = (await readFile(secretFile, 'utf8')).trim();
    if (secret.length === 0 || secret.length > 8192) {
      return { ...base, reason: 'legacy_secret_invalid' };
    }
  } catch {
    return { ...base, reason: 'legacy_secret_unreadable' };
  }
  try {
    const authority = new ConfigAuthority(args.newRoot, {
      clock: args.clock,
      actor: 'migration',
      vault,
      ...(args.vaultOverride?.userId === undefined
        ? args.option.userId === undefined
          ? {}
          : { userId: args.option.userId }
        : { userId: args.vaultOverride.userId }),
    });
    const current = await authority.read();
    const patch: ConfigPatch = {
      apiKey: secret,
      endpoint: { baseUrl: endpoint.baseUrl },
      ...(args.selection.modelId === undefined ? {} : { modelId: args.selection.modelId }),
    };
    const saved = await authority.save(current.rev, patch);
    const snapshot = await authority.snapshot(saved.rev);
    const readBack = await snapshot.resolveApiKey();
    if (readBack.trim() !== secret) {
      return { ...base, reason: 'credential_verify_failed' };
    }
  } catch (error) {
    return { ...base, reason: secretErrorReason(error) };
  }
  try {
    await unlink(secretFile);
  } catch {
    return {
      ...base,
      imported: true,
      blocked: true,
      reason: 'legacy_secret_delete_failed',
    };
  }
  return {
    present: true,
    keyFile: LEGACY_SECRET_FILE,
    imported: true,
    deleted: true,
    blocked: false,
    endpoint,
  };
}

/* ---------------------------------------------------------------- migration */

function emptyLegacySecret(): LegacySecretReport {
  return {
    present: false,
    keyFile: LEGACY_SECRET_FILE,
    imported: false,
    deleted: false,
    blocked: false,
  };
}

function recordReentryForState(
  state: MigrationState,
  hasConflicts: boolean,
  legacySecret: LegacySecretReport,
): MigrationReentry {
  if (legacySecret.blocked) return 'legacy-secret';
  if (hasConflicts) return 'resolve-conflicts';
  if (state === 'staged') return 'verify';
  if (state === 'verified') return 'commit';
  return 'none';
}

async function withBothRootLocks<T>(
  oldRoot: string,
  newRoot: string,
  run: () => Promise<T>,
): Promise<T> {
  // Defer importing withDataRootLock? It lives in core; import is safe at module top.
  const { withDataRootLock } = await import('../core/trace/fs-utils.js');
  const roots = [...new Set([oldRoot, newRoot])].sort();
  const first = roots[0];
  if (first === undefined) return run();
  if (roots.length === 1) return withDataRootLock(first, run);
  return withDataRootLock(first, () => withDataRootLock(roots[1] as string, run));
}

async function migrateLocked(
  oldRoot: string,
  newRoot: string,
  options: MigrateDataOptions,
): Promise<MigrationReport> {
  const clock = options.clock ?? { now: () => Date.now() };
  const existing = await readMigrationRecord(newRoot);
  if (!(await directoryExists(oldRoot))) {
    if (
      existing !== undefined &&
      (existing.state === 'committed' || existing.state === 'recovered')
    ) {
      return reportOf(existing);
    }
    const now = nowIso(clock);
    const conflict: MigrationConflict = { path: '<root>', reason: 'source_missing' };
    return {
      schemaVersion: 1,
      migrationId: existing?.migrationId ?? `mig-${randomUUID()}`,
      state: 'conflict',
      reentry: 'locate-source',
      source: {
        product: 'lingyi',
        displayName: '灵弈',
        packageName: 'lingyi',
        detectedBy: [],
      },
      oldRoot,
      newRoot,
      counts: { ...emptyCounts(), total: 0, bytes: 0 },
      nonSecretHashes: {},
      conflicts: [conflict],
      legacySecret: emptyLegacySecret(),
      backup: { path: existing?.backup.path ?? null, readOnly: true, secretExcluded: true },
      schedules: { migrated: 0, pendingReviewPath: null, active: false },
      permissionsInherited: false,
      pendingActionsInherited: false,
      migrationFile: path.join(newRoot, MIGRATION_FILE),
      recoveryDir: path.join(newRoot, MIGRATION_RECOVERY_DIR, existing?.migrationId ?? 'unknown'),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }
  const oldInventory = await inventoryDataRoot(oldRoot);
  const legacyIdentity = await readLegacyIdentity(oldRoot);
  const sourceIdentity = sourceIdentityFor(oldInventory, legacyIdentity);
  const sourceFingerprint = oldInventory.manifestHash;
  const secretPresent = (await detectLegacySecret(oldRoot)) !== undefined;
  if (
    existing !== undefined &&
    (existing.state === 'committed' || existing.state === 'recovered') &&
    existing.sourceFingerprint === sourceFingerprint &&
    !secretPresent
  ) {
    return reportOf(existing);
  }
  const selection = await readLegacyModelSelection(oldRoot);
  const migrationId = existing?.migrationId ?? `mig-${randomUUID()}`;
  const resumed = existing !== undefined;
  const stageDir =
    existing?.stageDir !== undefined
      ? existing.stageDir
      : path.join(newRoot, MIGRATION_STATE_DIR, migrationId, 'staged');
  const recoveryRoot = path.join(newRoot, MIGRATION_RECOVERY_DIR, migrationId);
  const createdAt = existing?.createdAt ?? nowIso(clock);
  const scheduleCount = oldInventory.files.filter((file) => file.path === 'schedules.json').length;

  const baseRecord = (args: {
    state: MigrationState;
    entries: readonly MigrationEntry[];
    conflicts: readonly MigrationConflict[];
    legacySecret: LegacySecretReport;
    reentry?: MigrationReentry;
    dataCommitted: boolean;
    backupPath?: string | null;
    nonSecretHashes?: Record<string, string>;
    committedAt?: string;
  }): MigrationRecord => {
    const now = nowIso(clock);
    const counts = countsFor(args.entries);
    const nonSecretHashes =
      args.nonSecretHashes ??
      Object.fromEntries(args.entries.map((entry) => [entry.path, entry.nonSecretHash]));
    const conflicts = args.conflicts;
    const reentry =
      args.reentry ?? recordReentryForState(args.state, conflicts.length > 0, args.legacySecret);
    return {
      schemaVersion: 1,
      migrationId,
      state: args.state,
      reentry,
      source: sourceIdentity,
      oldRoot,
      newRoot,
      counts,
      nonSecretHashes,
      conflicts,
      legacySecret: args.legacySecret,
      backup: {
        path: args.backupPath ?? existing?.backup.path ?? null,
        readOnly: true,
        secretExcluded: true,
      },
      schedules: {
        migrated: scheduleCount,
        pendingReviewPath: scheduleCount > 0 ? 'schedules.pending-review.json' : null,
        active: false,
      },
      permissionsInherited: false,
      pendingActionsInherited: false,
      migrationFile: path.join(newRoot, MIGRATION_FILE),
      recoveryDir: recoveryRoot,
      createdAt,
      updatedAt: now,
      ...(args.committedAt === undefined ? {} : { committedAt: args.committedAt }),
      entries: args.entries,
      sourceFingerprint,
      stageDir,
      dataCommitted: args.dataCommitted,
    };
  };

  const publish = async (
    state: MigrationState,
    record: MigrationRecord,
  ): Promise<MigrationRecord> => {
    await writeRecord(newRoot, record);
    await options.hooks?.onState?.(state, {
      migrationId,
      reentry: record.reentry,
    });
    return record;
  };

  // Reuse the manifest for an idempotent re-entry; otherwise plan from the old root.
  const entries =
    existing !== undefined &&
    existing.sourceFingerprint === sourceFingerprint &&
    existing.entries.length > 0
      ? existing.entries
      : await buildPlan(oldRoot, oldInventory, clock);

  const initialSecret = existing?.legacySecret ?? emptyLegacySecret();
  let record = await publish(
    'staged',
    baseRecord({
      state: 'staged',
      entries,
      conflicts: [],
      legacySecret: initialSecret,
      reentry: 'verify',
      dataCommitted: existing?.dataCommitted ?? false,
    }),
  );

  for (const entry of entries) {
    await ensureStagedEntry(oldRoot, stageDir, entry, selection);
  }

  const verifyConflicts = await verifyStaged(oldRoot, stageDir, entries, selection);
  if (verifyConflicts.length > 0) {
    record = await publish(
      'conflict',
      baseRecord({
        state: 'conflict',
        entries,
        conflicts: verifyConflicts,
        legacySecret: initialSecret,
        reentry: 'resolve-conflicts',
        dataCommitted: false,
      }),
    );
    return reportOf(record);
  }

  record = await publish(
    'verified',
    baseRecord({
      state: 'verified',
      entries,
      conflicts: [],
      legacySecret: initialSecret,
      reentry: 'commit',
      dataCommitted: false,
    }),
  );

  // Snapshot the transformed, secret-free legacy content before secrets can mutate settings.
  const backupPath = await createReadOnlyBackup(newRoot, migrationId, stageDir, entries, clock);
  const relativeBackup = path.relative(newRoot, backupPath).split(path.sep).join('/');

  const commitConflicts = await commitEntries(
    newRoot,
    oldRoot,
    stageDir,
    recoveryRoot,
    entries,
    selection,
    options,
  );
  const dataCommitted = commitConflicts.length === 0;

  const legacySecret = await resolveLegacySecret({
    oldRoot,
    newRoot,
    selection,
    option: options.legacySecret ?? { mode: 'defer' },
    clock,
  });

  // Re-scan the actual new root (migration state/backups excluded) so the
  // report reflects committed data, including credentialRef-only config updates.
  const finalInventory = await inventoryDataRoot(newRoot);
  const finalNonSecretHashes: Record<string, string> = { ...finalInventory.nonSecretHashes };

  const blocked = legacySecret.blocked;
  const hasConflicts = commitConflicts.length > 0;
  let finalState: MigrationState;
  if (blocked || hasConflicts) finalState = 'conflict';
  else if (resumed) finalState = 'recovered';
  else finalState = 'committed';

  record = baseRecord({
    state: finalState,
    entries,
    conflicts: commitConflicts,
    legacySecret,
    reentry: blocked ? 'legacy-secret' : hasConflicts ? 'resolve-conflicts' : 'none',
    dataCommitted,
    backupPath: relativeBackup,
    nonSecretHashes: finalNonSecretHashes,
    ...(finalState === 'committed' || finalState === 'recovered'
      ? { committedAt: nowIso(clock) }
      : {}),
  });
  await writeRecord(newRoot, record);
  await options.hooks?.onState?.(finalState, {
    migrationId,
    reentry: record.reentry,
  });
  if (!hasConflicts && !blocked) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return reportOf(record);
}

/** Migrate a verified 0.1.x data root into the CapyAgent 0.2.0 data root. */
export async function migrateData(
  oldRoot: string,
  newRoot: string,
  options: MigrateDataOptions = {},
): Promise<MigrationReport> {
  const resolvedOld = path.resolve(oldRoot);
  const resolvedNew = path.resolve(newRoot);
  if (resolvedOld === resolvedNew) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '旧数据根与新数据根不能是同一个路径', {
      detail: 'same_root',
    });
  }
  await mkdir(resolvedNew, { recursive: true, mode: 0o700 });
  return withBothRootLocks(resolvedOld, resolvedNew, () =>
    migrateLocked(resolvedOld, resolvedNew, options),
  );
}
