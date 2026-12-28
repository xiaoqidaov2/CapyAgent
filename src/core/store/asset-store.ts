import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { WorkflowCandidate } from '../../contracts/candidate.js';
import type { CandidateRecord, PublishAuditBadge } from '../../contracts/candidate-record.js';
import { publishAuditBadgeSchema } from '../../contracts/candidate-record.js';
import { contentHashSchema } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { PublishBlocker } from '../../contracts/ipc.js';
import { publishBlockerSchema } from '../../contracts/ipc.js';
import { skillIdSchema } from '../../contracts/skill.js';
import { semverSchema } from '../../contracts/workflow.js';
import { isErrnoCode, writeFileAtomic } from '../trace/fs-utils.js';
import { isRecord } from '../trace/json.js';
import { CandidateStore, skillCandidateOf, workflowCandidateOf } from './candidate-store.js';
import { publishBlockersFor, publishBlockersForRecord } from './publish-gate.js';

/**
 * 本地资产库（PRD §3.1、TRD §5.8、§9.1–§9.3、LY-10）。
 *
 * 布局（Issue #26）：
 *
 *   <root>/assets/<id>/<version>/<sha256 前两位>/<relPath>   内容文件
 *   <root>/assets/<id>/<version>/meta.json                   版本清单（不可改写）
 *   <root>/assets/<id>/CURRENT                              当前版本指针（原子写）
 *   <root>/index/versions.json                               状态与指针缓存（可重建）
 *
 * 三条硬规则：
 *  - 已发布版本的内容文件永不改写；回滚只切换 CURRENT 指针；
 *  - 同一 `id@version` 内容哈希不同 → `SKILL_VERSION_CONFLICT`，同哈希重复保存幂等；
 *  - 版本目录先写 `<version>.tmp-<uuid>` 再整体 rename，崩溃后只有完整版本或没有版本。
 *
 * `index/versions.json` 只保存 `candidate/published/stale` 状态与 publishedAt；版本
 * 清单与文件才是真相。索引损坏时 `list()` 仍能从目录重建，不会拒绝启动。
 */

export const ASSET_KINDS = ['workflow', 'skill', 'profile'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const ASSET_VERSION_STATUSES = ['candidate', 'published', 'stale', 'archived'] as const;
export type AssetVersionStatus = (typeof ASSET_VERSION_STATUSES)[number];

const META_FILE = 'meta.json';
const POINTER_FILE = 'CURRENT';
const INDEX_FILE = 'versions.json';
const TMP_PREFIX = '.tmp-';

export type AssetFileInput = {
  /** 包内相对路径；`/` 分隔，不允许绝对路径、`..` 或空段。 */
  readonly path: string;
  readonly data: Uint8Array | string;
};

export type AssetFileEntry = {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
};

export type AssetVersionMeta = {
  readonly schemaVersion: 1;
  readonly assetId: string;
  readonly kind: AssetKind;
  readonly version: string;
  /** 版本内容哈希：`{assetId, kind, version, files}` 的规范化 JSON。 */
  readonly contentHash: string;
  readonly createdAt: string;
  readonly files: readonly AssetFileEntry[];
  readonly publishBlockers: readonly PublishBlocker[];
};

export type AssetFile = AssetFileEntry & { readonly data: Uint8Array };

export type AssetVersion = Omit<AssetVersionMeta, 'files'> & {
  readonly status: AssetVersionStatus;
  readonly files: readonly AssetFile[];
};

export type AssetVersionRecord = {
  readonly assetId: string;
  readonly kind: AssetKind;
  readonly version: string;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly status: AssetVersionStatus;
  readonly publishBlockers: readonly PublishBlocker[];
};

/** 只读元数据视图：与 `AssetVersion` 同形，但 `files` 只有清单，没有内容。 */
export type AssetVersionDescriptor = AssetVersionMeta & { readonly status: AssetVersionStatus };

/** `asset:versions` 的行：版本号、内容哈希、状态与发布时间。 */
export type AssetVersionListItem = {
  readonly version: string;
  readonly contentHash: string;
  readonly createdAt: string;
  readonly status: AssetVersionStatus;
  readonly publishedAt?: string;
};

export type SaveAssetInput = {
  readonly id: string;
  readonly version: string;
  readonly kind: AssetKind;
  readonly files: readonly AssetFileInput[];
  /** 写入时即确定的发布阻塞项；`publish()` 非空即拒绝。 */
  readonly publishBlockers?: readonly PublishBlocker[];
};

export type AssetPointer = {
  readonly schemaVersion: 1;
  readonly assetId: string;
  readonly currentVersion: string;
  readonly previousVersion?: string;
  readonly updatedAt: string;
  readonly reason: 'publish' | 'rollback' | 'archive';
};

export type PublishedRef = {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
  readonly publishedAt: string;
  readonly previousVersion?: string;
  /** 与候选记录关联时给出；用于 GUI 回执与审计关联。 */
  readonly candidateId?: string;
  /** 发布成功时恒为空数组；阻塞项在 `publish()` 的异常里。 */
  readonly publishBlockers: readonly PublishBlocker[];
  /** 发布审计徽标（版本/哈希/验证证据）；回滚后仍保留。 */
  readonly publishAudit?: PublishAuditBadge;
};

export type AssetSummary = {
  readonly id: string;
  readonly kind: AssetKind;
  readonly currentVersion: string | undefined;
  readonly currentStatus: AssetVersionStatus | undefined;
  readonly versions: {
    readonly version: string;
    readonly contentHash: string;
    readonly createdAt: string;
    readonly status: AssetVersionStatus;
    readonly publishedAt?: string;
  }[];
  readonly updatedAt: string;
};

export type AssetListFilter = {
  readonly kind?: AssetKind;
  readonly status?: AssetVersionStatus;
  readonly text?: string;
};

export type AssetStoreOptions = {
  /** 注入时钟，测试可得确定时间；默认系统时钟。 */
  readonly clock?: { now(): number };
};

type IndexVersion = {
  version: string;
  contentHash: string;
  createdAt: string;
  status: AssetVersionStatus;
  publishedAt?: string;
  staleAt?: string;
  staleReason?: string;
};

type IndexAsset = {
  assetId: string;
  kind: AssetKind;
  versions: IndexVersion[];
  currentVersion?: string;
  previousVersion?: string;
  updatedAt: string;
};

type StoreIndex = {
  schemaVersion: 1;
  updatedAt: string;
  assets: Record<string, IndexAsset>;
};

/** 跨实例串行化同一数据根上的读改写，避免两个 AssetStore 相互覆盖索引。 */
const ROOT_LOCKS = new Map<string, Promise<unknown>>();

async function withRootLock<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previous = ROOT_LOCKS.get(root) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  ROOT_LOCKS.set(root, settled);
  try {
    return await next;
  } finally {
    if (ROOT_LOCKS.get(root) === settled) ROOT_LOCKS.delete(root);
  }
}

function sha256(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 键排序的规范化 JSON；内容哈希与索引写入共用同一表示。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

/** 包内相对路径：统一 `/`，拒绝绝对路径、盘符、空段、`.` 与 `..`。 */
export function normalizeRelPath(raw: string): string {
  if (raw.length === 0) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'asset file path must not be empty');
  }
  const normalized = raw.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `asset file path must be relative, got ${JSON.stringify(raw)}`,
    );
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `asset file path has an unsafe segment: ${JSON.stringify(raw)}`,
      );
    }
    if (segment.includes('\0')) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'asset file path contains a NUL byte');
    }
  }
  return segments.join('/');
}

function assertAssetId(value: string): string {
  const parsed = skillIdSchema.safeParse(value);
  if (!parsed.success) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `asset id is not a safe directory name: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

function assertVersion(value: string): string {
  const parsed = semverSchema.safeParse(value);
  if (!parsed.success) {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `asset version is not SemVer: ${value}`);
  }
  return parsed.data;
}

function assertKind(value: string): AssetKind {
  if ((ASSET_KINDS as readonly string[]).includes(value)) return value as AssetKind;
  throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown asset kind: ${value}`);
}

function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}

function emptyIndex(now: string): StoreIndex {
  return { schemaVersion: 1, updatedAt: now, assets: {} };
}

export class AssetStore {
  readonly root: string;
  /** 与资产库同根：`<root>/candidates/<candidateId>/candidate.json`。 */
  readonly candidates: CandidateStore;
  private readonly clock: { now(): number };
  private readonly indexFile: string;

  constructor(root: string, options: AssetStoreOptions = {}) {
    this.root = path.resolve(root);
    this.clock = options.clock ?? { now: () => Date.now() };
    this.candidates = new CandidateStore(this.root, options);
    this.indexFile = path.join(this.root, 'index', INDEX_FILE);
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private assetDir(id: string): string {
    return path.join(this.root, 'assets', id);
  }

  private versionDir(id: string, version: string): string {
    return path.join(this.assetDir(id), version);
  }

  private pointerFile(id: string): string {
    return path.join(this.assetDir(id), POINTER_FILE);
  }

  /* --------------------------------------------------------------------- save */

  async save(input: SaveAssetInput): Promise<AssetVersionRecord> {
    const id = assertAssetId(input.id);
    const version = assertVersion(input.version);
    const kind = assertKind(input.kind);
    if (input.files.length === 0) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'an asset version needs at least one file',
      );
    }

    const seen = new Set<string>();
    const files: { path: string; bytes: Uint8Array; sha256: string }[] = [];
    for (const file of input.files) {
      const rel = normalizeRelPath(file.path);
      const key = rel.toLowerCase();
      if (seen.has(key)) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `duplicate asset file path: ${rel}`);
      }
      seen.add(key);
      const bytes = toBytes(file.data);
      files.push({ path: rel, bytes, sha256: sha256(bytes) });
    }
    files.sort((left, right) => left.path.localeCompare(right.path));

    const entries: AssetFileEntry[] = files.map((file) => ({
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes.byteLength,
    }));
    const contentHash = sha256(canonicalJson({ assetId: id, kind, version, files: entries }));
    const createdAt = this.nowIso();
    const blockers = (input.publishBlockers ?? []).map((blocker) =>
      publishBlockerSchema.parse(blocker),
    );

    return withRootLock(this.root, async () => {
      const versionDir = this.versionDir(id, version);
      const existing = await this.readMeta(versionDir);
      if (existing !== null) {
        if (existing.contentHash === contentHash) {
          return this.recordOf(existing, await this.statusOf(id, version));
        }
        throw new CapyAgentError(
          ERROR.SKILL_VERSION_CONFLICT,
          `${id}@${version} already exists with content ${existing.contentHash}, not ${contentHash}`,
        );
      }
      const knownKind = (await this.loadIndex()).assets[id]?.kind;
      if (knownKind !== undefined && knownKind !== kind) {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `asset ${id} is a ${knownKind}, not a ${kind}`,
        );
      }

      const tmp = path.join(this.assetDir(id), `${TMP_PREFIX}${version}-${randomUUID()}`);
      try {
        await mkdir(this.assetDir(id), { recursive: true });
        await mkdir(tmp, { recursive: true });
        for (const file of files) {
          const target = path.join(tmp, file.sha256.slice(0, 2), ...file.path.split('/'));
          await mkdir(path.dirname(target), { recursive: true });
          await writeFileAtomic(target, file.bytes);
        }
        const meta: AssetVersionMeta = {
          schemaVersion: 1,
          assetId: id,
          kind,
          version,
          contentHash,
          createdAt,
          files: entries,
          publishBlockers: blockers,
        };
        await writeFileAtomic(path.join(tmp, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
        await rename(tmp, versionDir);
      } catch (cause) {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        if (cause instanceof CapyAgentError) throw cause;
        throw new CapyAgentError(
          ERROR.STORE_ATOMIC_WRITE_FAILED,
          `cannot commit asset ${id}@${version}`,
          { cause },
        );
      }

      const index = await this.loadIndex();
      this.upsertIndexAsset(index, {
        assetId: id,
        kind,
        version,
        contentHash,
        createdAt,
        status: 'candidate',
      });
      await this.writeIndex(index);

      return {
        assetId: id,
        kind,
        version,
        contentHash,
        createdAt,
        status: 'candidate',
        publishBlockers: blockers,
      };
    });
  }

  /**
   * 把一个 Workflow Candidate 落成资产版本，并写入同根的候选审查记录。
   *
   * 资产版本只写确定性负载：`workflow.json`、编译报告与 diff。审查记录（status、
   * badges、review、publishAudit）随时间变化，放在 `candidates/<candidateId>/`，
   * 因此同一 Trace 的重复编译不会因为 `createdAt` 误报版本冲突（F-10 仍按负载判定）。
   */
  async saveCandidate(candidate: WorkflowCandidate): Promise<AssetVersionRecord> {
    const files: AssetFileInput[] = [
      { path: 'workflow.json', data: `${JSON.stringify(candidate.proposed, null, 2)}\n` },
    ];
    if (candidate.compileReport !== undefined) {
      files.push({
        path: 'compile-report.json',
        data: `${JSON.stringify(candidate.compileReport, null, 2)}\n`,
      });
    }
    if (candidate.diff.length > 0) {
      files.push({ path: 'diff.json', data: `${JSON.stringify(candidate.diff, null, 2)}\n` });
    }
    const saved = await this.save({
      id: candidate.proposed.id,
      version: candidate.proposed.version,
      kind: 'workflow',
      files,
      publishBlockers: publishBlockersFor(candidate),
    });
    await this.candidates.save(candidate, {
      assetRef: {
        assetId: saved.assetId,
        version: saved.version,
        contentHash: saved.contentHash,
      },
    });
    return saved;
  }

  /* ------------------------------------------------------------------- publish */

  async publish(
    id: string,
    version: string,
    options: {
      /** Checked before writing the immutable version index and pointer (RF5). */
      readonly signal?: AbortSignal;
      /** Fired synchronously after the CURRENT pointer write is committed. */
      readonly onPointerCommitted?: () => void;
      /** CAS against the exact asset content the candidate approved. */
      readonly expectedContentHash?: string;
    } = {},
  ): Promise<PublishedRef> {
    const assetId = assertAssetId(id);
    const targetVersion = assertVersion(version);
    const assertNotAborted = (phase: string): void => {
      if (options.signal?.aborted === true) {
        throw new CapyAgentError(
          ERROR.DEVICE_CANCELLED,
          `publish of ${assetId}@${targetVersion} was cancelled during ${phase}`,
        );
      }
    };

    return withRootLock(this.root, async () => {
      assertNotAborted('registration');
      const meta = await this.readMeta(this.versionDir(assetId, targetVersion));
      if (meta === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset version not found: ${assetId}@${targetVersion}`,
        );
      }
      if (
        options.expectedContentHash !== undefined &&
        options.expectedContentHash !== meta.contentHash
      ) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `candidate hash ${options.expectedContentHash} does not match asset content ${meta.contentHash}`,
          { detail: 'candidate_stale' },
        );
      }
      // 审查记录存在时以记录为准：draft 保存的 blockers 会随审查/验证推进而过期。
      const candidate = await this.candidates.findByAsset({
        assetId,
        version: targetVersion,
        contentHash: meta.contentHash,
      });
      const blockers =
        candidate === null
          ? meta.publishBlockers
          : publishBlockersForRecord(candidate, {
              acknowledgedDangerousStepIds: candidate.review?.acknowledgedDangerousStepIds ?? [],
            });
      if (blockers.length > 0) {
        if (candidate !== null) {
          await this.candidates.recordBlockedPublish(candidate.candidateId, blockers, {
            actor: 'system:store',
          });
        }
        const summary = blockers
          .map(
            (blocker) =>
              `${blocker.code}${blocker.detail === undefined ? '' : `/${blocker.detail}`}: ${blocker.message}`,
          )
          .join('; ');
        const firstDetail = blockers[0]?.detail;
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `${assetId}@${targetVersion} has publish blockers: ${summary}`,
          firstDetail === undefined ? {} : { detail: firstDetail },
        );
      }

      const index = await this.loadIndex();
      const asset = index.assets[assetId];
      const entry = asset?.versions.find((item) => item.version === targetVersion);
      const currentStatus = entry?.status ?? 'candidate';
      if (currentStatus === 'stale' || currentStatus === 'archived') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `${assetId}@${targetVersion} is ${currentStatus} and cannot be published`,
        );
      }

      const previousVersion = asset?.currentVersion;
      const publishedAt = this.nowIso();
      if (
        asset !== undefined &&
        previousVersion === targetVersion &&
        currentStatus === 'published'
      ) {
        const audit = await this.readPublishAudit(assetId, targetVersion);
        return {
          id: assetId,
          version: targetVersion,
          contentHash: meta.contentHash,
          publishedAt: entry?.publishedAt ?? publishedAt,
          publishBlockers: [],
          ...(candidate === null ? {} : { candidateId: candidate.candidateId }),
          ...(audit === null ? {} : { publishAudit: audit }),
        };
      }

      assertNotAborted('index write');
      const updated = this.upsertIndexAsset(index, {
        assetId,
        kind: meta.kind,
        version: targetVersion,
        contentHash: meta.contentHash,
        createdAt: meta.createdAt,
        status: 'published',
        publishedAt,
      });
      updated.currentVersion = targetVersion;
      if (previousVersion !== undefined && previousVersion !== targetVersion) {
        updated.previousVersion = previousVersion;
      }
      index.updatedAt = publishedAt;
      await this.writeIndex(index);

      const pointer: AssetPointer = {
        schemaVersion: 1,
        assetId,
        currentVersion: targetVersion,
        ...(updated.previousVersion === undefined
          ? {}
          : { previousVersion: updated.previousVersion }),
        updatedAt: publishedAt,
        reason: 'publish',
      };
      assertNotAborted('pointer CAS');
      await writeFileAtomic(this.pointerFile(assetId), `${JSON.stringify(pointer, null, 2)}\n`);
      options.onPointerCommitted?.();

      const audit = this.buildPublishAudit({
        assetId,
        version: targetVersion,
        meta,
        candidate,
        publishedAt,
      });
      await this.writePublishAudit(audit);
      if (candidate !== null) {
        await this.candidates.recordPublish(candidate.candidateId, audit);
      }

      return {
        id: assetId,
        version: targetVersion,
        contentHash: meta.contentHash,
        publishedAt,
        publishBlockers: [],
        ...(candidate === null ? {} : { candidateId: candidate.candidateId }),
        publishAudit: audit,
        ...(updated.previousVersion === undefined
          ? {}
          : { previousVersion: updated.previousVersion }),
      };
    });
  }

  /* ------------------------------------------------------------------ rollback */

  async rollback(id: string, toVersion: string): Promise<PublishedRef> {
    const assetId = assertAssetId(id);
    const targetVersion = assertVersion(toVersion);

    return withRootLock(this.root, async () => {
      const meta = await this.readMeta(this.versionDir(assetId, targetVersion));
      if (meta === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset version not found: ${assetId}@${targetVersion}`,
        );
      }
      const index = await this.loadIndex();
      const asset = index.assets[assetId];
      const entry = asset?.versions.find((item) => item.version === targetVersion);
      if (entry?.status !== 'published') {
        throw new CapyAgentError(
          ERROR.CONTRACT_PARAM_INVALID,
          `rollback target must be a published version, ${assetId}@${targetVersion} is ${entry?.status ?? 'unknown'}`,
        );
      }

      const previousVersion = asset?.currentVersion;
      if (previousVersion === targetVersion) {
        const audit = await this.readPublishAudit(assetId, targetVersion);
        return {
          id: assetId,
          version: targetVersion,
          contentHash: meta.contentHash,
          publishedAt: entry.publishedAt ?? this.nowIso(),
          publishBlockers: [],
          ...(audit === null ? {} : { publishAudit: audit }),
        };
      }

      const updatedAt = this.nowIso();
      const current = this.upsertIndexAsset(index, {
        assetId,
        kind: meta.kind,
        version: targetVersion,
        contentHash: meta.contentHash,
        createdAt: meta.createdAt,
        status: 'published',
      });
      current.currentVersion = targetVersion;
      if (previousVersion !== undefined) current.previousVersion = previousVersion;
      current.updatedAt = updatedAt;
      index.updatedAt = updatedAt;
      await this.writeIndex(index);

      const pointer: AssetPointer = {
        schemaVersion: 1,
        assetId,
        currentVersion: targetVersion,
        ...(previousVersion === undefined ? {} : { previousVersion }),
        updatedAt,
        reason: 'rollback',
      };
      await writeFileAtomic(this.pointerFile(assetId), `${JSON.stringify(pointer, null, 2)}\n`);

      const audit = await this.readPublishAudit(assetId, targetVersion);
      return {
        id: assetId,
        version: targetVersion,
        contentHash: meta.contentHash,
        publishedAt: updatedAt,
        publishBlockers: [],
        ...(audit === null ? {} : { publishAudit: audit }),
        ...(previousVersion === undefined ? {} : { previousVersion }),
      };
    });
  }

  /* --------------------------------------------------------------------- stale */

  async markStale(id: string, version: string, reason?: string): Promise<AssetVersionRecord> {
    const assetId = assertAssetId(id);
    const targetVersion = assertVersion(version);

    return withRootLock(this.root, async () => {
      const meta = await this.readMeta(this.versionDir(assetId, targetVersion));
      if (meta === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset version not found: ${assetId}@${targetVersion}`,
        );
      }
      const index = await this.loadIndex();
      const staleAt = this.nowIso();
      const updated = this.upsertIndexAsset(index, {
        assetId,
        kind: meta.kind,
        version: targetVersion,
        contentHash: meta.contentHash,
        createdAt: meta.createdAt,
        status: 'stale',
        staleAt,
        ...(reason === undefined ? {} : { staleReason: reason }),
      });
      updated.updatedAt = staleAt;
      index.updatedAt = staleAt;
      await this.writeIndex(index);

      return {
        assetId,
        kind: meta.kind,
        version: targetVersion,
        contentHash: meta.contentHash,
        createdAt: meta.createdAt,
        status: 'stale',
        publishBlockers: meta.publishBlockers,
      };
    });
  }

  /* ------------------------------------------------------------------- describe */

  /**
   * 只读元数据：读取版本清单与状态，不读取任何内容文件（GUI 的 `asset:get`）。
   * `publishBlockers` 与 `get()` 同规则：存在候选审查记录时按审查结果重算。
   */
  async describe(id: string, version?: string): Promise<AssetVersionDescriptor> {
    const assetId = assertAssetId(id);
    let targetVersion: string;
    if (version === undefined) {
      const pointer = await this.readPointer(assetId);
      if (pointer === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset has no current version: ${assetId}`,
        );
      }
      targetVersion = pointer.currentVersion;
    } else {
      targetVersion = assertVersion(version);
    }

    const meta = await this.readMeta(this.versionDir(assetId, targetVersion));
    if (meta === null) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `asset version not found: ${assetId}@${targetVersion}`,
      );
    }
    const status = await this.statusOf(assetId, targetVersion);
    const candidate = await this.candidates.findByAsset({
      assetId,
      version: targetVersion,
      contentHash: meta.contentHash,
    });
    return {
      ...meta,
      publishBlockers:
        candidate === null
          ? meta.publishBlockers
          : publishBlockersForRecord(candidate, {
              acknowledgedDangerousStepIds: candidate.review?.acknowledgedDangerousStepIds ?? [],
            }),
      status,
    };
  }

  /** 版本列表（GUI 的回滚入口）：只读元数据，按版本号字典序。 */
  async versions(id: string): Promise<AssetVersionListItem[]> {
    const assetId = assertAssetId(id);
    let names: string[];
    try {
      const entries = await readdir(this.assetDir(assetId), { withFileTypes: true });
      names = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) {
        throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `asset not found: ${assetId}`, {
          cause: error,
        });
      }
      throw error;
    }

    const index = await this.loadIndex();
    const items: AssetVersionListItem[] = [];
    for (const version of names.sort((left, right) => left.localeCompare(right))) {
      const meta = await this.readMeta(this.versionDir(assetId, version));
      if (meta === null) continue;
      const indexed = index.assets[assetId]?.versions.find((item) => item.version === version);
      items.push({
        version,
        contentHash: meta.contentHash,
        createdAt: meta.createdAt,
        status: indexed?.status ?? 'candidate',
        ...(indexed?.publishedAt === undefined ? {} : { publishedAt: indexed.publishedAt }),
      });
    }
    if (items.length === 0) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `asset not found: ${assetId}`);
    }
    return items;
  }

  /* ------------------------------------------------------------------------ get */

  async get(id: string, version?: string): Promise<AssetVersion> {
    const assetId = assertAssetId(id);
    let targetVersion: string;
    if (version === undefined) {
      const pointer = await this.readPointer(assetId);
      if (pointer === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset has no current version: ${assetId}`,
        );
      }
      targetVersion = pointer.currentVersion;
    } else {
      targetVersion = assertVersion(version);
    }

    const versionDir = this.versionDir(assetId, targetVersion);
    const meta = await this.readMeta(versionDir);
    if (meta === null) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `asset version not found: ${assetId}@${targetVersion}`,
      );
    }

    const files: AssetFile[] = [];
    for (const entry of meta.files) {
      const file = path.join(versionDir, entry.sha256.slice(0, 2), ...entry.path.split('/'));
      let data: Uint8Array;
      try {
        data = await readFile(file);
      } catch (cause) {
        if (isErrnoCode(cause, 'ENOENT')) {
          throw new CapyAgentError(
            ERROR.STORE_CHECKSUM_MISMATCH,
            `asset file missing: ${assetId}@${targetVersion}/${entry.path}`,
            { cause },
          );
        }
        throw cause;
      }
      const actual = sha256(data);
      if (actual !== entry.sha256 || data.byteLength !== entry.bytes) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `asset file corrupted: ${assetId}@${targetVersion}/${entry.path} (${actual} != ${entry.sha256})`,
        );
      }
      files.push({ ...entry, data: new Uint8Array(data) });
    }

    const status = await this.statusOf(assetId, targetVersion);
    const candidate = await this.candidates.findByAsset({
      assetId,
      version: targetVersion,
      contentHash: meta.contentHash,
    });
    if (candidate !== null) {
      // GUI 与导出包都按 `candidate.json` 查找候选；它是审查视图，不进入版本内容哈希。
      const projection =
        candidate.candidateType === 'skill'
          ? skillCandidateOf(candidate)
          : workflowCandidateOf(candidate);
      const data = new TextEncoder().encode(`${JSON.stringify(projection, null, 2)}\n`);
      files.push({ path: 'candidate.json', sha256: sha256(data), bytes: data.byteLength, data });
    }
    return {
      ...meta,
      // 审查记录存在时重算：保存时的 draft 阻塞项不应永远粘在版本上。
      publishBlockers:
        candidate === null
          ? meta.publishBlockers
          : publishBlockersForRecord(candidate, {
              acknowledgedDangerousStepIds: candidate.review?.acknowledgedDangerousStepIds ?? [],
            }),
      status,
      files,
    };
  }

  /**
   * 读取并校验版本内的单个文件。用于只消费一个文件的调用方（运行期加载
   * `SKILL.md`）：`get()` 会把整个版本读进内存，而 Skill 选择只能读取被选中
   * 那一份正文。
   */
  async readVersionFile(
    id: string,
    version: string | undefined,
    relPath: string,
  ): Promise<Uint8Array> {
    const assetId = assertAssetId(id);
    let targetVersion: string;
    if (version === undefined) {
      const pointer = await this.readPointer(assetId);
      if (pointer === null) {
        throw new CapyAgentError(
          ERROR.STORE_VERSION_NOT_FOUND,
          `asset has no current version: ${assetId}`,
        );
      }
      targetVersion = pointer.currentVersion;
    } else {
      targetVersion = assertVersion(version);
    }

    const versionDir = this.versionDir(assetId, targetVersion);
    const meta = await this.readMeta(versionDir);
    if (meta === null) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `asset version not found: ${assetId}@${targetVersion}`,
      );
    }
    const entry = meta.files.find((file) => file.path === relPath);
    if (entry === undefined) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `asset file not found: ${assetId}@${targetVersion}/${relPath}`,
      );
    }

    const file = path.join(versionDir, entry.sha256.slice(0, 2), ...entry.path.split('/'));
    let data: Uint8Array;
    try {
      data = await readFile(file);
    } catch (cause) {
      if (isErrnoCode(cause, 'ENOENT')) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `asset file missing: ${assetId}@${targetVersion}/${relPath}`,
          { cause },
        );
      }
      throw cause;
    }
    const actual = sha256(data);
    if (actual !== entry.sha256 || data.byteLength !== entry.bytes) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `asset file corrupted: ${assetId}@${targetVersion}/${relPath} (${actual} != ${entry.sha256})`,
      );
    }
    return new Uint8Array(data);
  }

  /* ------------------------------------------------------------- publish audit */

  private publishAuditFile(assetId: string, version: string): string {
    return path.join(this.root, 'publish-audits', assetId, `${version}.json`);
  }

  /** 发布审计徽标；回滚只切换 CURRENT 指针，不删除审计（TRD §8.9）。 */
  async readPublishAudit(id: string, version: string): Promise<PublishAuditBadge | null> {
    const assetId = assertAssetId(id);
    const targetVersion = assertVersion(version);
    let raw: string;
    try {
      raw = await readFile(this.publishAuditFile(assetId, targetVersion), 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `publish audit is not valid JSON: ${assetId}@${targetVersion}`,
        { cause },
      );
    }
    const result = publishAuditBadgeSchema.safeParse(parsed);
    if (!result.success) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `publish audit is malformed: ${assetId}@${targetVersion}`,
      );
    }
    return result.data;
  }

  private async writePublishAudit(audit: PublishAuditBadge): Promise<void> {
    await writeFileAtomic(
      this.publishAuditFile(audit.assetId, audit.version),
      `${JSON.stringify(audit, null, 2)}\n`,
    );
  }

  private buildPublishAudit(input: {
    assetId: string;
    version: string;
    meta: AssetVersionMeta;
    candidate: CandidateRecord | null;
    publishedAt: string;
  }): PublishAuditBadge {
    const { candidate, meta, publishedAt } = input;
    const auditId = `pub_${sha256(
      canonicalJson({
        assetId: input.assetId,
        version: input.version,
        contentHash: meta.contentHash,
        publishedAt,
      }),
    ).slice(0, 24)}`;
    return publishAuditBadgeSchema.parse({
      schemaVersion: 1,
      auditId,
      assetId: input.assetId,
      version: input.version,
      contentHash: meta.contentHash,
      ...(candidate?.compileReport?.executableHash === undefined
        ? {}
        : { executableHash: candidate.compileReport.executableHash }),
      publishedAt,
      ...(candidate === null ? {} : { candidateId: candidate.candidateId }),
      ...(candidate?.reviewRef === undefined ? {} : { reviewRef: candidate.reviewRef }),
      ...(candidate?.review === undefined ? {} : { reviewerId: candidate.review.reviewerId }),
      ...(candidate?.validation === undefined ? {} : { validation: { ...candidate.validation } }),
      acknowledgedBadges: candidate?.review?.acknowledgedBadges ?? candidate?.badges ?? [],
    });
  }

  /** 导出包文件：版本负载 + 发布审计徽标（发布后存在）。 */
  async exportFiles(id: string, version: string): Promise<{ path: string; data: Uint8Array }[]> {
    const asset = await this.get(id, version);
    const files = asset.files.map((file) => ({ path: file.path, data: file.data }));
    const audit = await this.readPublishAudit(id, version);
    if (audit !== null) {
      files.push({
        path: 'publish-audit.json',
        data: new TextEncoder().encode(`${JSON.stringify(audit, null, 2)}\n`),
      });
    }
    return files;
  }

  async readPointer(id: string): Promise<AssetPointer | null> {
    const assetId = assertAssetId(id);
    let text: string;
    try {
      text = await readFile(this.pointerFile(assetId), 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.STORE_ATOMIC_WRITE_FAILED,
        `CURRENT pointer is not valid JSON for ${assetId}`,
        { cause },
      );
    }
    if (!isRecord(raw) || raw.schemaVersion !== 1 || typeof raw.currentVersion !== 'string') {
      throw new CapyAgentError(
        ERROR.STORE_ATOMIC_WRITE_FAILED,
        `CURRENT pointer is malformed for ${assetId}`,
      );
    }
    return raw as unknown as AssetPointer;
  }

  /* ----------------------------------------------------------------------- list */

  async list(filter: AssetListFilter = {}): Promise<AssetSummary[]> {
    const index = await this.loadIndex();
    let ids: string[];
    try {
      const entries = await readdir(path.join(this.root, 'assets'), { withFileTypes: true });
      ids = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }

    const summaries: AssetSummary[] = [];
    for (const id of ids.sort((left, right) => left.localeCompare(right))) {
      let versionNames: string[];
      try {
        const entries = await readdir(this.assetDir(id), { withFileTypes: true });
        versionNames = entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => entry.name);
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) continue;
        throw error;
      }

      const versions: AssetSummary['versions'] = [];
      let kind: AssetKind | undefined;
      let latestUpdatedAt = '';
      for (const version of versionNames.sort((left, right) => left.localeCompare(right))) {
        const meta = await this.readMeta(this.versionDir(id, version));
        if (meta === null) continue;
        kind = meta.kind;
        const indexed = index.assets[id]?.versions.find((item) => item.version === version);
        versions.push({
          version,
          contentHash: meta.contentHash,
          createdAt: meta.createdAt,
          status: indexed?.status ?? 'candidate',
          ...(indexed?.publishedAt === undefined ? {} : { publishedAt: indexed.publishedAt }),
        });
        if (meta.createdAt > latestUpdatedAt) latestUpdatedAt = meta.createdAt;
      }
      if (kind === undefined) continue;

      const pointer = await this.readPointer(id);
      const currentVersion = pointer?.currentVersion;
      const currentStatus = versions.find((item) => item.version === currentVersion)?.status;

      if (filter.kind !== undefined && filter.kind !== kind) continue;
      if (
        filter.status !== undefined &&
        !versions.some((version) => version.status === filter.status)
      ) {
        continue;
      }
      if (filter.text !== undefined && !id.toLowerCase().includes(filter.text.toLowerCase())) {
        continue;
      }

      summaries.push({
        id,
        kind,
        currentVersion,
        currentStatus,
        versions,
        updatedAt: pointer?.updatedAt ?? latestUpdatedAt,
      });
    }
    return summaries;
  }

  /* ------------------------------------------------------------------- internals */

  private async readMeta(versionDir: string): Promise<AssetVersionMeta | null> {
    let raw: string;
    try {
      raw = await readFile(path.join(versionDir, META_FILE), 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `version metadata is not valid JSON: ${versionDir}`,
        { cause },
      );
    }
    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.assetId !== 'string' ||
      typeof parsed.kind !== 'string' ||
      typeof parsed.version !== 'string' ||
      typeof parsed.contentHash !== 'string' ||
      typeof parsed.createdAt !== 'string' ||
      !Array.isArray(parsed.files) ||
      !Array.isArray(parsed.publishBlockers)
    ) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `version metadata is malformed: ${versionDir}`,
      );
    }
    if (!contentHashSchema.safeParse(parsed.contentHash).success) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `version metadata has a malformed content hash: ${versionDir}`,
      );
    }
    return parsed as unknown as AssetVersionMeta;
  }

  private recordOf(meta: AssetVersionMeta, status: AssetVersionStatus): AssetVersionRecord {
    return {
      assetId: meta.assetId,
      kind: meta.kind,
      version: meta.version,
      contentHash: meta.contentHash,
      createdAt: meta.createdAt,
      status,
      publishBlockers: meta.publishBlockers,
    };
  }

  private async statusOf(id: string, version: string): Promise<AssetVersionStatus> {
    const index = await this.loadIndex();
    return (
      index.assets[id]?.versions.find((item) => item.version === version)?.status ?? 'candidate'
    );
  }

  private async loadIndex(): Promise<StoreIndex> {
    try {
      const raw = JSON.parse(await readFile(this.indexFile, 'utf8')) as unknown;
      if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.assets)) {
        return emptyIndex(this.nowIso());
      }
      const assets: Record<string, IndexAsset> = {};
      for (const [id, value] of Object.entries(raw.assets)) {
        if (!isRecord(value) || !Array.isArray(value.versions)) continue;
        assets[id] = value as unknown as IndexAsset;
      }
      return {
        schemaVersion: 1,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : this.nowIso(),
        assets,
      };
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || error instanceof SyntaxError) {
        return emptyIndex(this.nowIso());
      }
      throw error;
    }
  }

  private async writeIndex(index: StoreIndex): Promise<void> {
    const payload = `${JSON.stringify(index, null, 2)}\n`;
    await writeFileAtomic(this.indexFile, payload);
  }

  private upsertIndexAsset(
    index: StoreIndex,
    input: {
      assetId: string;
      kind: AssetKind;
      version: string;
      contentHash: string;
      createdAt: string;
      status: AssetVersionStatus;
      publishedAt?: string;
      staleAt?: string;
      staleReason?: string;
    },
  ): IndexAsset {
    const existing = index.assets[input.assetId] ?? {
      assetId: input.assetId,
      kind: input.kind,
      versions: [],
      updatedAt: this.nowIso(),
    };
    if (existing.kind !== input.kind) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `asset ${input.assetId} is a ${existing.kind}, not a ${input.kind}`,
      );
    }
    const version = existing.versions.find((item) => item.version === input.version);
    const next: IndexVersion = {
      version: input.version,
      contentHash: input.contentHash,
      createdAt: input.createdAt,
      status: input.status,
      ...(input.publishedAt === undefined ? {} : { publishedAt: input.publishedAt }),
      ...(input.staleAt === undefined ? {} : { staleAt: input.staleAt }),
      ...(input.staleReason === undefined ? {} : { staleReason: input.staleReason }),
    };
    if (version === undefined) {
      existing.versions.push(next);
    } else {
      existing.versions[existing.versions.indexOf(version)] = {
        ...version,
        ...next,
        ...(version.publishedAt !== undefined && input.publishedAt === undefined
          ? { publishedAt: version.publishedAt }
          : {}),
      };
    }
    existing.versions.sort((left, right) => left.version.localeCompare(right.version));
    index.assets[input.assetId] = existing;
    return existing;
  }
}
