import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  SkillCandidate,
  ValidationSummary,
  WorkflowCandidate,
  WorkflowCandidateStatus,
} from '../../contracts/candidate.js';
import {
  MAX_ATOMIC_EDITS_PER_CANDIDATE,
  reviewBadgeSchema,
  skillCandidateSchema,
} from '../../contracts/candidate.js';
import type {
  CandidateAuditEntry,
  CandidateRecord,
  CandidateReview,
  CandidateSummary,
  PublishAuditBadge,
  SkillCandidateRecord,
  WorkflowCandidateRecord,
} from '../../contracts/candidate-record.js';
import {
  candidateAuditEntrySchema,
  candidateRecordSchema,
  candidateSummarySchema,
  skillCandidateRecordSchema,
} from '../../contracts/candidate-record.js';
import type { JsonPatchOp } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { PublishBlocker } from '../../contracts/ipc.js';
import type { SkillManifest } from '../../contracts/skill.js';
import { type Workflow, workflowSchema } from '../../contracts/workflow.js';
import { diffWorkflow } from '../compiler/candidate.js';
import { canonicalJson, sha256Hex } from '../compiler/canonical.js';
import {
  appendLineDurable,
  assertSafeSegment,
  isErrnoCode,
  writeFileAtomic,
} from '../trace/fs-utils.js';
import { publishBlockersFor, publishBlockersForRecord } from './publish-gate.js';

/**
 * Candidate 审查记录库（TRD §3.8、§5.7、§7.5.2）。
 *
 * 布局（与资产库同一数据根）：
 *
 *   <root>/candidates/<candidateId>/candidate.json   当前记录（原子写）
 *   <root>/candidates/<candidateId>/audit.jsonl      追加式审计（每行一条，永不改写）
 *
 * 三条硬规则：
 *  - 候选标识由内容派生：compile 用 traceId+compilerVersion+executableHash，edit 用
 *    父候选 + 编辑 + 新内容哈希；同一输入重复保存幂等，同 ID 不同内容拒绝；
 *  - `createdAt` 属于评审记录，不参与资产内容哈希，所以重复编译不会触发 F-10；
 *  - 审查状态只通过操作 API 推进，每次操作先落后一条审计，历史不覆盖。
 */

const RECORD_FILE = 'candidate.json';
const AUDIT_FILE = 'audit.jsonl';

/** 可编辑路径白名单（TRD §7.5.2）：参数默认值、断言阈值、超时、重试、窗口与进展字段。 */
const EDITABLE_LEAF_SEGMENTS: Readonly<Record<string, true>> = {
  threshold: true,
  timeoutMs: true,
  maxRetries: true,
  noProgressWindowSteps: true,
  progressFields: true,
  default: true,
};

/** diff 与编辑都不得触碰的元数据段（TRD §5.7）。 */
const FORBIDDEN_SEGMENTS: Readonly<Record<string, true>> = {
  permissions: true,
  version: true,
  schemaVersion: true,
  candidateId: true,
};

export type CandidateStoreOptions = {
  readonly clock?: { now(): number };
};

export type SaveCandidateOptions = {
  readonly actor?: string;
  readonly at?: string;
  readonly assetRef?: { assetId: string; version: string; contentHash: string };
};

export type ReviewInput = {
  readonly actor: string;
  readonly at?: string;
  readonly reviewerId?: string;
  readonly reviewRef?: string;
  readonly reason?: string;
  readonly acknowledgedBadges?: readonly string[];
  readonly acknowledgedDangerousStepIds?: readonly string[];
};

export type EditCandidateInput = {
  readonly edits: readonly JsonPatchOp[];
  readonly actor: string;
  readonly at?: string;
  readonly note?: string;
};

/** 同一数据根的读写串行化（与 AssetStore 同思路，互不共享实例状态）。 */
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

/** 幂等比较键：排除评审状态与时间戳，只比较编译产物语义。 */
function candidateIdentityKey(candidate: WorkflowCandidate): string {
  return canonicalJson({
    schemaVersion: candidate.schemaVersion,
    candidateType: candidate.candidateType,
    candidateId: candidate.candidateId,
    origin: candidate.origin,
    baseRef: candidate.baseRef,
    proposed: candidate.proposed,
    diff: candidate.diff,
    evidence: candidate.evidence,
    compileReport: candidate.compileReport,
    uncertainty: candidate.uncertainty,
  });
}

function auditIdFor(entry: Omit<CandidateAuditEntry, 'auditId'>): string {
  return `aud_${sha256Hex(canonicalJson(entry)).slice(0, 24)}`;
}

/** 记录 → 契约 Candidate 投影（去掉审查字段）；GUI 的 `candidate.json` 用这个视图。 */
export function workflowCandidateOf(record: CandidateRecord): WorkflowCandidate {
  if (record.candidateType === 'skill' || record.kind === 'skill') {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `candidate ${record.candidateId} is a skill; use the skill projection instead of workflowCandidateOf`,
      { detail: 'candidate_kind_mismatch' },
    );
  }
  return {
    schemaVersion: record.schemaVersion,
    candidateType: 'workflow',
    candidateId: record.candidateId,
    origin: record.origin,
    ...(record.baseRef === undefined ? {} : { baseRef: record.baseRef }),
    proposed: record.proposed,
    diff: record.diff,
    evidence: record.evidence,
    ...(record.compileReport === undefined ? {} : { compileReport: record.compileReport }),
    ...(record.validation === undefined ? {} : { validation: record.validation }),
    uncertainty: record.uncertainty,
    badges: record.badges,
    status: record.status,
    createdAt: record.createdAt,
  };
}

/** Project a skill review record onto the existing skill candidate view. */
export function skillCandidateOf(record: CandidateRecord): SkillCandidate {
  if (record.candidateType !== 'skill' && record.kind !== 'skill') {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `candidate ${record.candidateId} is not a skill`,
      { detail: 'candidate_kind_mismatch' },
    );
  }
  const evidenceRefs = record.evidenceRefs ?? [];
  const traces = evidenceRefs.length > 0 ? evidenceRefs : [{ traceId: 'missing-evidence' }];
  let benefit = `advisory skill ${record.skillId ?? record.candidateId}`;
  if (
    typeof record.source === 'object' &&
    record.source !== null &&
    'expectedBenefit' in record.source &&
    typeof record.source.expectedBenefit === 'string'
  ) {
    benefit = record.source.expectedBenefit;
  }
  let regressionSurface: string[] = [];
  if (
    typeof record.scope === 'object' &&
    record.scope !== null &&
    'regressionSurface' in record.scope &&
    Array.isArray(record.scope.regressionSurface)
  ) {
    regressionSurface = record.scope.regressionSurface.filter(
      (entry): entry is string => typeof entry === 'string',
    );
  }
  const view = {
    schemaVersion: 1 as const,
    candidateType: 'skill' as const,
    candidateId: record.candidateId,
    skillId: record.skillId ?? record.candidateId,
    baseVersion: record.baseVersion ?? '1.0.0',
    kind: record.changeKind ?? 'create',
    edits: [
      {
        section: 'SKILL.md',
        op: 'replace' as const,
        normalizedText: record.body ?? '',
      },
    ],
    evidence: {
      traces,
      editEvidence: [{ editIndex: 0, refs: traces }],
    },
    expectedBenefit: benefit,
    regressionSurface,
    badges: [...(record.badges ?? [])],
    status: record.status as SkillCandidate['status'],
    rejectionHistoryRefs: [],
    id: record.id ?? record.candidateId,
    ...(record.rev === undefined ? {} : { rev: record.rev }),
    ...(record.parentVersion === undefined ? {} : { parentVersion: record.parentVersion }),
    ...(record.contentHash === undefined ? {} : { contentHash: record.contentHash }),
    ...(record.sourceRunIds === undefined ? {} : { sourceRunIds: record.sourceRunIds }),
    ...(evidenceRefs.length === 0
      ? {}
      : { evidenceRefs: evidenceRefs.map((ref) => ref.traceId ?? ref.stepId ?? 'evidence') }),
  };
  const parsed = skillCandidateSchema.safeParse(view);
  if (!parsed.success) {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `skill candidate view is invalid: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

/** Content hash of a workflow payload, shared with review display and edits. */
export function workflowContentHash(workflow: Workflow): string {
  return sha256Hex(canonicalJson(workflow));
}

/** Unique trace/run references carried by evidence refs (deterministic order). */
function sourceRunIdsFromEvidence(evidence: readonly { traceId?: string | undefined }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of evidence) {
    if (ref.traceId === undefined || seen.has(ref.traceId)) continue;
    seen.add(ref.traceId);
    out.push(ref.traceId);
  }
  return out;
}

function recordOf(candidate: WorkflowCandidate): CandidateRecord {
  const contentHash = workflowContentHash(candidate.proposed);
  const sourceRunIds = sourceRunIdsFromEvidence(candidate.evidence);
  return {
    ...candidate,
    kind: 'workflow',
    id: candidate.candidateId,
    rev: 1,
    contentHash,
    sourceRunIds,
    evidenceRefs: candidate.evidence.map((ref) => ({ ...ref })),
    source: { kind: 'compile', traceId: candidate.compileReport?.traceId },
    badges: [...candidate.badges],
    publishBlockers: publishBlockersFor(candidate),
  };
}

export type SkillRecordInput = {
  readonly candidateId?: string;
  readonly id?: string;
  readonly rev?: number;
  readonly parentVersion?: number;
  readonly skillId: string;
  readonly baseVersion: string;
  readonly changeKind?: SkillCandidateRecord['changeKind'];
  readonly manifest: SkillManifest;
  readonly body: string;
  readonly diff?: readonly JsonPatchOp[];
  readonly sourceRunIds?: readonly string[];
  readonly evidenceRefs?: SkillCandidateRecord['evidenceRefs'];
  readonly status?: SkillCandidateRecord['status'];
  readonly badges?: SkillCandidateRecord['badges'];
  readonly publishBlockers?: readonly PublishBlocker[];
  readonly parentCandidateId?: string;
  readonly assetRef?: SkillCandidateRecord['assetRef'];
  readonly source?: unknown;
  readonly scope?: unknown;
  readonly tests?: unknown;
  readonly risks?: unknown;
  readonly createdAt?: string;
  readonly updatedAt?: string;
};

/** Deterministic identity for a skill package revision. */
export function skillContentHash(manifest: SkillManifest, body: string): string {
  return sha256Hex(canonicalJson({ manifest, body }));
}

function skillRecordOf(input: SkillRecordInput, at: string): SkillCandidateRecord {
  const contentHash = skillContentHash(input.manifest, input.body);
  const candidateId =
    input.candidateId ??
    (input.id !== undefined && input.rev !== undefined
      ? input.id
      : `cand_${sha256Hex(
          canonicalJson({
            candidateType: 'skill',
            skillId: input.skillId,
            version: input.manifest.version,
            contentHash,
          }),
        ).slice(0, 32)}`);
  const parsed = skillCandidateRecordSchema.parse({
    schemaVersion: 1,
    candidateType: 'skill',
    kind: 'skill',
    candidateId,
    id: input.id ?? candidateId,
    rev: input.rev ?? 1,
    ...(input.parentVersion === undefined ? {} : { parentVersion: input.parentVersion }),
    contentHash,
    sourceRunIds: [...(input.sourceRunIds ?? [])],
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    skillId: input.skillId,
    baseVersion: input.baseVersion,
    changeKind: input.changeKind ?? 'create',
    manifest: input.manifest,
    body: input.body,
    diff: [...(input.diff ?? [])],
    badges: [...(input.badges ?? [])],
    status: input.status ?? 'draft',
    publishBlockers: [...(input.publishBlockers ?? [])],
    ...(input.parentCandidateId === undefined
      ? {}
      : { parentCandidateId: input.parentCandidateId }),
    ...(input.assetRef === undefined ? {} : { assetRef: input.assetRef }),
    ...(input.source === undefined ? {} : { source: input.source }),
    ...(input.scope === undefined ? {} : { scope: input.scope }),
    ...(input.tests === undefined ? {} : { tests: input.tests }),
    ...(input.risks === undefined ? {} : { risks: input.risks }),
    createdAt: input.createdAt ?? at,
    updatedAt: input.updatedAt ?? at,
  });
  return parsed;
}

function assertCandidateId(value: string): string {
  try {
    assertSafeSegment(value, 'candidate id');
  } catch (cause) {
    throw new CapyAgentError(
      ERROR.CONTRACT_PARAM_INVALID,
      `candidate id is not a safe directory name: ${value}`,
      { cause },
    );
  }
  return value;
}

/* --------------------------------------------------------------------- edit */

function unescapeSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function parsePointer(pointer: string): string[] {
  if (!pointer.startsWith('/')) {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `edit path must be a JSON pointer: ${pointer}`,
    );
  }
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => unescapeSegment(segment));
}

/** 编辑白名单：只允许改参数默认值、阈值、超时、重试、窗口与进展字段。 */
function assertEditablePath(pointer: string): void {
  const segments = parsePointer(pointer);
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS[segment] === true) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `edit path may not touch ${segment}: ${pointer}`,
        { detail: 'edit_not_allowed' },
      );
    }
  }
  const leaf = segments.at(-1);
  const allowed =
    (leaf !== undefined && EDITABLE_LEAF_SEGMENTS[leaf] === true) ||
    segments.includes('progressFields');
  if (!allowed) {
    throw new CapyAgentError(
      ERROR.CANDIDATE_INVALID,
      `edit path is not in the review whitelist (params default, threshold, timeoutMs, ` +
        `maxRetries, noProgressWindowSteps, progressFields): ${pointer}`,
      { detail: 'edit_not_allowed' },
    );
  }
}

function applyEdit(root: unknown, edit: JsonPatchOp): unknown {
  const segments = parsePointer(edit.path);
  if (segments.length === 0) {
    throw new CapyAgentError(ERROR.CANDIDATE_INVALID, 'edit path may not replace the root');
  }
  let parent: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (Array.isArray(parent)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= parent.length) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `edit path does not resolve: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      parent = parent[index];
    } else if (typeof parent === 'object' && parent !== null) {
      const record = parent as Record<string, unknown>;
      if (!(segment in record)) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `edit path does not resolve: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      parent = record[segment];
    } else {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `edit path does not resolve: ${edit.path}`,
        {
          detail: 'edit_path_missing',
        },
      );
    }
  }
  const leaf = segments.at(-1) as string;
  if (Array.isArray(parent)) {
    if (edit.op === 'add' && leaf === '-') {
      parent.push(edit.value);
      return root;
    }
    const index = Number(leaf);
    if (!Number.isInteger(index) || index < 0 || index > parent.length) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `edit index is out of range: ${edit.path}`,
        {
          detail: 'edit_path_missing',
        },
      );
    }
    if (edit.op === 'remove') {
      if (index >= parent.length) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `remove target is missing: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      parent.splice(index, 1);
    } else if (edit.op === 'replace') {
      if (index >= parent.length) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `replace target is missing: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      parent[index] = edit.value;
    } else {
      parent.splice(index, 0, edit.value);
    }
    return root;
  }
  if (typeof parent === 'object' && parent !== null) {
    const record = parent as Record<string, unknown>;
    if (edit.op === 'remove') {
      if (!(leaf in record)) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `remove target is missing: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      delete record[leaf];
    } else if (edit.op === 'replace') {
      if (!(leaf in record)) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `replace target is missing: ${edit.path}`,
          {
            detail: 'edit_path_missing',
          },
        );
      }
      record[leaf] = edit.value;
    } else {
      record[leaf] = edit.value;
    }
    return root;
  }
  throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `edit path does not resolve: ${edit.path}`, {
    detail: 'edit_path_missing',
  });
}

function editCandidateId(
  parentId: string,
  edits: readonly JsonPatchOp[],
  proposed: Workflow,
): string {
  return `cand_${sha256Hex(canonicalJson({ parentId, edits, proposed })).slice(0, 32)}`;
}

/* -------------------------------------------------------------------- store */

export class CandidateStore {
  /** 数据根（与 `AssetStore` 相同）。 */
  readonly root: string;
  private readonly clock: { now(): number };

  constructor(root: string, options: CandidateStoreOptions = {}) {
    this.root = path.resolve(root);
    this.clock = options.clock ?? { now: () => Date.now() };
  }

  private candidatesDir(): string {
    return path.join(this.root, 'candidates');
  }

  private candidateDir(candidateId: string): string {
    return path.join(this.candidatesDir(), candidateId);
  }

  private recordFile(candidateId: string): string {
    return path.join(this.candidateDir(candidateId), RECORD_FILE);
  }

  private auditFile(candidateId: string): string {
    return path.join(this.candidateDir(candidateId), AUDIT_FILE);
  }

  private nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /* -------------------------------------------------------------------- save */

  /**
   * 保存候选记录。同一 `candidateId` 与同一编译产物重复保存幂等（保留首次
   * `createdAt` 与审查状态）；同 ID 不同内容抛 `SKILL_VERSION_CONFLICT`。
   */
  async save(
    candidate: WorkflowCandidate,
    options: SaveCandidateOptions = {},
  ): Promise<CandidateRecord> {
    const candidateId = assertCandidateId(candidate.candidateId);
    const at = options.at ?? this.nowIso();
    const actor = options.actor ?? 'system:compiler';

    return withRootLock(this.root, async () => {
      const existing = await this.readRecord(candidateId);
      if (existing !== null) {
        if (existing.candidateType !== 'workflow') {
          throw new CapyAgentError(
            ERROR.SKILL_VERSION_CONFLICT,
            `candidate ${candidateId} already exists with another kind`,
          );
        }
        const sameIdentity =
          candidateIdentityKey(workflowCandidateOf(existing)) === candidateIdentityKey(candidate);
        if (!sameIdentity) {
          throw new CapyAgentError(
            ERROR.SKILL_VERSION_CONFLICT,
            `candidate ${candidateId} already exists with different content`,
            { detail: 'candidate_content_conflict' },
          );
        }
        return existing;
      }

      const next: CandidateRecord = {
        ...recordOf(candidate),
        ...(options.assetRef === undefined ? {} : { assetRef: options.assetRef }),
      };
      const parsed = candidateRecordSchema.safeParse(next);
      if (!parsed.success) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate record failed schema validation: ${parsed.error.issues
            .map((issue) => `${issue.path.join('.')} — ${issue.message}`)
            .join('; ')}`,
        );
      }
      const record = parsed.data as unknown as CandidateRecord;
      await this.writeRecord(record);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId,
        action: 'created',
        actor,
        at,
        status: record.status,
        ...(record.origin === 'compile' ? {} : { note: `origin=${record.origin}` }),
      });
      return record;
    });
  }

  /**
   * Persist a Skill candidate package (T24). Identical package content is
   * idempotent; the revision stays a draft until reviewed and published
   * through the shared review/publish path.
   */
  async saveSkill(
    input: SkillRecordInput,
    options: { readonly actor?: string; readonly at?: string } = {},
  ): Promise<SkillCandidateRecord> {
    const at = options.at ?? this.nowIso();
    const actor = options.actor ?? 'system:evolution';
    const record = skillRecordOf(input, at);
    const candidateId = assertCandidateId(record.candidateId);
    return withRootLock(this.root, async () => {
      const existing = await this.readRecord(candidateId);
      if (existing !== null) {
        if (existing.candidateType !== 'skill') {
          throw new CapyAgentError(
            ERROR.SKILL_VERSION_CONFLICT,
            `candidate ${candidateId} already exists with another kind`,
          );
        }
        if (existing.contentHash !== record.contentHash) {
          throw new CapyAgentError(
            ERROR.SKILL_VERSION_CONFLICT,
            `candidate ${candidateId} already exists with different content`,
          );
        }
        return existing as unknown as SkillCandidateRecord;
      }
      const parsed = skillCandidateRecordSchema.parse(record);
      const stored = parsed as unknown as CandidateRecord;
      await this.writeRecord(stored);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId,
        action: 'created',
        actor,
        at,
        status: stored.status,
        note: `skill ${parsed.skillId}@${parsed.manifest.version} rev ${String(parsed.rev)}`,
      });
      return parsed;
    });
  }

  /**
   * Persist a fully formed record (used by migration/transaction recovery).
   * Same id + same content is idempotent; different content is a conflict.
   */
  async saveRecord(
    record: CandidateRecord,
    options: { readonly actor?: string; readonly at?: string } = {},
  ): Promise<CandidateRecord> {
    const candidateId = assertCandidateId(record.candidateId);
    const at = options.at ?? this.nowIso();
    const actor = options.actor ?? 'system:store';
    const parsed = candidateRecordSchema.parse(record);
    const next = parsed as CandidateRecord;
    return withRootLock(this.root, async () => {
      const existing = await this.readRecord(candidateId);
      if (existing !== null) {
        if (
          existing.candidateType === next.candidateType &&
          existing.contentHash === next.contentHash &&
          existing.status === next.status &&
          existing.rev === next.rev
        ) {
          return existing;
        }
      }
      await this.writeRecord(next);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId,
        action: 'created',
        actor,
        at,
        status: next.status,
      });
      return next;
    });
  }

  /* --------------------------------------------------------------------- get */

  async get(candidateId: string): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    const record = await this.readRecord(id);
    if (record === null) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `candidate not found: ${id}`);
    }
    return record;
  }

  async audit(candidateId: string): Promise<CandidateAuditEntry[]> {
    const id = assertCandidateId(candidateId);
    let raw: string;
    try {
      raw = await readFile(this.auditFile(id), 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT') || isErrnoCode(error, 'ENOTDIR')) return [];
      throw error;
    }
    const entries: CandidateAuditEntry[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (cause) {
        throw new CapyAgentError(
          ERROR.STORE_CHECKSUM_MISMATCH,
          `candidate audit log is not valid JSONL: ${id}`,
          { cause },
        );
      }
      entries.push(candidateAuditEntrySchema.parse(parsed));
    }
    return entries;
  }

  async list(
    filter: {
      status?: WorkflowCandidateStatus;
      origin?: string;
      assetId?: string;
      text?: string;
    } = {},
  ): Promise<CandidateSummary[]> {
    let entries: string[];
    try {
      entries = (await readdir(this.candidatesDir(), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return [];
      throw error;
    }

    const out: CandidateSummary[] = [];
    for (const candidateId of entries.sort((left, right) => left.localeCompare(right))) {
      const record = await this.readRecord(candidateId);
      if (record === null) continue;
      if (filter.status !== undefined && record.status !== filter.status) continue;
      if (filter.origin !== undefined) {
        const origin = record.candidateType === 'skill' ? 'evolution' : record.origin;
        if (origin !== filter.origin) continue;
      }
      if (filter.assetId !== undefined && record.assetRef?.assetId !== filter.assetId) continue;
      const proposedId =
        record.candidateType === 'skill'
          ? (record.skillId ?? record.candidateId)
          : record.proposed.id;
      if (
        filter.text !== undefined &&
        !record.candidateId.toLowerCase().includes(filter.text.toLowerCase()) &&
        !proposedId.toLowerCase().includes(filter.text.toLowerCase())
      ) {
        continue;
      }
      const skill = record.candidateType === 'skill' ? record : undefined;
      const proposed =
        skill === undefined
          ? {
              id: record.proposed.id,
              version: record.proposed.version,
              contentHash: sha256Hex(canonicalJson(record.proposed)),
            }
          : {
              id: skill.skillId ?? record.candidateId,
              version: skill.manifest?.version ?? skill.baseVersion ?? '1.0.0',
              contentHash:
                skill.contentHash ??
                sha256Hex(canonicalJson({ manifest: skill.manifest, body: skill.body })),
            };
      out.push(
        candidateSummarySchema.parse({
          candidateId: record.candidateId,
          ...(record.id === undefined ? {} : { id: record.id }),
          ...(record.kind === undefined ? {} : { kind: record.kind }),
          ...(record.rev === undefined ? {} : { rev: record.rev }),
          ...(record.parentVersion === undefined ? {} : { parentVersion: record.parentVersion }),
          ...(record.contentHash === undefined ? {} : { contentHash: record.contentHash }),
          ...(record.sourceRunIds === undefined ? {} : { sourceRunIds: record.sourceRunIds }),
          proposed,
          ...(record.assetRef === undefined ? {} : { assetRef: record.assetRef }),
          ...(record.parentCandidateId === undefined
            ? {}
            : { parentCandidateId: record.parentCandidateId }),
          origin: skill === undefined ? record.origin : 'evolution',
          status: record.status as WorkflowCandidateStatus,
          badges: record.badges,
          createdAt: record.createdAt,
          ...(record.reviewedAt === undefined ? {} : { reviewedAt: record.reviewedAt }),
          ...(record.publishAudit === undefined
            ? {}
            : { publishedAt: record.publishAudit.publishedAt }),
          blockerCount: record.publishBlockers.length,
        }),
      );
    }
    return out;
  }

  /** 按资产版本找候选；优先已发布，其次待审查，最后按审查时间/ID 确定性排序。 */
  async findByAsset(ref: {
    readonly assetId: string;
    readonly version: string;
    readonly contentHash?: string;
  }): Promise<CandidateRecord | null> {
    const candidates = (await this.list({ assetId: ref.assetId })).filter(
      (summary) =>
        summary.proposed.version === ref.version &&
        (ref.contentHash === undefined || summary.assetRef?.contentHash === ref.contentHash),
    );
    if (candidates.length === 0) return null;
    const priority = (status: WorkflowCandidateStatus): number => {
      if (status === 'published') return 0;
      if (status === 'ready_for_review') return 1;
      return 2;
    };
    candidates.sort((left, right) => {
      const statusDelta = priority(left.status) - priority(right.status);
      if (statusDelta !== 0) return statusDelta;
      const leftAt = left.reviewedAt ?? left.createdAt;
      const rightAt = right.reviewedAt ?? right.createdAt;
      if (leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
      return left.candidateId.localeCompare(right.candidateId);
    });
    const chosen = candidates[0];
    return chosen === undefined ? null : this.get(chosen.candidateId);
  }

  /* ------------------------------------------------------------------ review */

  async approve(candidateId: string, input: ReviewInput): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    const at = input.at ?? this.nowIso();
    return withRootLock(this.root, async () => {
      const record = await this.requireRecord(id);
      if (record.candidateType === 'skill') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is a skill; use the unified review lifecycle`,
          { detail: 'candidate_kind_mismatch' },
        );
      }
      if (record.origin === 'migration' || record.badges.includes('migration_read_only')) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is a read-only migration; it can only be viewed, exported or rolled back`,
          { detail: 'migration_read_only' },
        );
      }
      if (record.status === 'published') {
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `candidate ${id} is already published`);
      }
      if (record.status === 'rejected') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is rejected; compile a new candidate instead of re-approving`,
          { detail: 'candidate_rejected' },
        );
      }
      const reviewerId = input.reviewerId ?? input.actor;
      const review: CandidateReview = {
        decision: 'approved',
        reviewerId,
        reviewedAt: at,
        reviewRef:
          input.reviewRef ??
          `review_${sha256Hex(canonicalJson({ id, at, reviewerId })).slice(0, 24)}`,
        acknowledgedBadges: reviewBadgeSchema
          .array()
          .parse(input.acknowledgedBadges ?? record.badges),
        acknowledgedDangerousStepIds: [...(input.acknowledgedDangerousStepIds ?? [])],
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      };
      const next: CandidateRecord = {
        ...record,
        status: 'ready_for_review',
        reviewedAt: at,
        reviewRef: review.reviewRef,
        review,
        publishBlockers: [],
      };
      const parsed = candidateRecordSchema.parse({
        ...next,
        publishBlockers: publishBlockersForRecord(next, {
          acknowledgedDangerousStepIds: review.acknowledgedDangerousStepIds,
        }),
      }) as unknown as CandidateRecord;
      await this.writeRecord(parsed);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'approved',
        actor: input.actor,
        at,
        status: parsed.status,
        note: `reviewRef=${review.reviewRef}`,
      });
      return parsed;
    });
  }

  /**
   * 执行器验证结果落库：写入验证执行器的逐次复跑证据。`validation` 只由发布前的
   * 复跑执行体产生（见 `RealGuiService.publishCandidate`），审查 API 不再接受手填数字，
   * `approve` 也不接受验证。只改验证字段与重算的发布阻塞项；候选内容、审查记录与
   * 已发布资产都不改。
   */
  async recordValidation(
    candidateId: string,
    validation: ValidationSummary,
    input: { readonly actor: string; readonly at?: string },
  ): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    const at = input.at ?? this.nowIso();
    return withRootLock(this.root, async () => {
      const record = await this.requireRecord(id);
      if (record.status === 'published') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is published; validation no longer changes it`,
        );
      }
      if (record.status === 'rejected') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is rejected; compile a new candidate before validating`,
        );
      }
      const next: CandidateRecord = { ...record, validation: { ...validation } };
      const parsed = candidateRecordSchema.parse({
        ...next,
        publishBlockers: publishBlockersForRecord(next, {
          acknowledgedDangerousStepIds: record.review?.acknowledgedDangerousStepIds ?? [],
        }),
      }) as unknown as CandidateRecord;
      await this.writeRecord(parsed);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'validated',
        actor: input.actor,
        at,
        status: parsed.status,
        note: `validation ${validation.status ?? 'unknown'} (${validation.runs} run(s), passRate=${validation.passRate})`,
      });
      return parsed;
    });
  }

  async reject(candidateId: string, input: ReviewInput): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    const at = input.at ?? this.nowIso();
    return withRootLock(this.root, async () => {
      const record = await this.requireRecord(id);
      if (record.status === 'published') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is published; roll the version back before rejecting it`,
        );
      }
      const reviewerId = input.reviewerId ?? input.actor;
      const reason = input.reason ?? 'rejected during review';
      const reviewRef =
        input.reviewRef ??
        `review_${sha256Hex(canonicalJson({ id, at, reviewerId })).slice(0, 24)}`;
      const review: CandidateReview = {
        decision: 'rejected',
        reviewerId,
        reviewedAt: at,
        reviewRef,
        reason,
        acknowledgedBadges: [],
        acknowledgedDangerousStepIds: [],
      };
      const rejected: CandidateRecord = {
        ...record,
        status: 'rejected',
        reviewedAt: at,
        reviewRef,
        review,
        publishBlockers: [],
      };
      const parsed = candidateRecordSchema.parse({
        ...rejected,
        publishBlockers: publishBlockersForRecord(rejected),
      }) as unknown as CandidateRecord;
      await this.writeRecord(parsed);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'rejected',
        actor: input.actor,
        at,
        status: parsed.status,
        note: reason,
      });
      return parsed;
    });
  }

  /* -------------------------------------------------------------------- edit */

  /**
   * 审查内编辑：只改白名单路径，生成新 candidateId 并保留父链；父记录不变，
   * 父记录的审计追加一条 `edited`。新候选回到 `draft`，必须重新验证与审查。
   */
  async edit(candidateId: string, input: EditCandidateInput): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    if (input.edits.length === 0) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, 'an edit needs at least one operation');
    }
    if (input.edits.length > MAX_ATOMIC_EDITS_PER_CANDIDATE) {
      throw new CapyAgentError(
        ERROR.CANDIDATE_INVALID,
        `edit budget exceeded: ${input.edits.length} > ${MAX_ATOMIC_EDITS_PER_CANDIDATE}`,
        { detail: 'edit_budget_exceeded' },
      );
    }
    const at = input.at ?? this.nowIso();

    return withRootLock(this.root, async () => {
      const parent = await this.requireRecord(id);
      if (parent.candidateType === 'skill') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is a skill; edit skill packages through the review/edit API`,
          { detail: 'candidate_kind_mismatch' },
        );
      }
      if (parent.origin === 'migration' || parent.badges.includes('migration_read_only')) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is a read-only migration; it can only be viewed, exported or rolled back`,
          { detail: 'migration_read_only' },
        );
      }
      if (parent.status === 'published' || parent.status === 'rejected') {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} is ${parent.status}; only draft or reviewable candidates can be edited`,
        );
      }
      for (const edit of input.edits) assertEditablePath(edit.path);

      const working = structuredClone(parent.proposed) as unknown;
      for (const edit of input.edits) applyEdit(working, edit);
      const proposed = workflowSchema.safeParse(working);
      if (!proposed.success) {
        const detail = proposed.error.issues
          .map((issue) => `${issue.path.join('.')} — ${issue.message}`)
          .join('; ');
        await this.appendAudit({
          schemaVersion: 1,
          candidateId: id,
          action: 'edited',
          actor: input.actor,
          at,
          status: parent.status,
          note: `rejected edit: ${detail}`,
          changes: [...input.edits],
        });
        throw new CapyAgentError(ERROR.CANDIDATE_INVALID, `edited workflow is invalid: ${detail}`, {
          detail: 'edit_invalid',
        });
      }

      const childId = editCandidateId(id, input.edits, proposed.data);
      const existing = await this.readRecord(childId);
      if (existing !== null) return existing;

      const candidate: WorkflowCandidate = {
        schemaVersion: parent.schemaVersion,
        candidateType: parent.candidateType,
        candidateId: childId,
        origin: parent.origin,
        baseRef: {
          id: parent.proposed.id,
          version: parent.proposed.version,
          contentHash: sha256Hex(canonicalJson(parent.proposed)),
        },
        proposed: proposed.data,
        diff: diffWorkflow(parent.proposed, proposed.data),
        evidence: [...parent.evidence],
        ...(parent.compileReport === undefined ? {} : { compileReport: parent.compileReport }),
        uncertainty: [...parent.uncertainty],
        badges: [...parent.badges],
        status: 'draft',
        createdAt: at,
      };
      const baseChild: CandidateRecord = {
        ...candidate,
        kind: 'workflow',
        id: childId,
        rev: Number(parent.rev ?? 1) + 1,
        parentVersion: parent.rev ?? 1,
        contentHash: workflowContentHash(candidate.proposed),
        sourceRunIds: [...(parent.sourceRunIds ?? sourceRunIdsFromEvidence(candidate.evidence))],
        evidenceRefs: candidate.evidence.map((ref) => ({ ...ref })),
        parentCandidateId: id,
        publishBlockers: publishBlockersFor(candidate),
      };
      // Editing always clears prior review, validation and canary results.
      const {
        review: _review,
        reviewedAt: _reviewedAt,
        reviewRef: _reviewRef,
        validation: _validation,
        canary: _canary,
        publishAudit: _publishAudit,
        ...cleared
      } = baseChild as CandidateRecord & {
        review?: unknown;
        reviewedAt?: string;
        reviewRef?: string;
        validation?: unknown;
        canary?: unknown;
        publishAudit?: unknown;
      };
      const child = candidateRecordSchema.parse({
        ...cleared,
        status: 'draft',
        badges: [...candidate.badges],
      }) as unknown as CandidateRecord;
      await this.writeRecord(child);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: childId,
        action: 'created',
        actor: input.actor,
        at,
        status: child.status,
        note: `edited from ${id}`,
      });
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'edited',
        actor: input.actor,
        at,
        status: parent.status,
        ...(input.note === undefined ? {} : { note: input.note }),
        fromCandidateId: id,
        toCandidateId: childId,
        changes: [...input.edits],
      });
      return child;
    });
  }

  /* ----------------------------------------------------------------- publish */

  async recordPublish(candidateId: string, audit: PublishAuditBadge): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    return withRootLock(this.root, async () => {
      const record = await this.requireRecord(id);
      const published: CandidateRecord = {
        ...record,
        status: 'published',
        publishBlockers: [],
        publishAudit: audit,
      };
      const parsed = candidateRecordSchema.parse({
        ...published,
        publishBlockers: publishBlockersForRecord(published, {
          acknowledgedDangerousStepIds: record.review?.acknowledgedDangerousStepIds ?? [],
        }),
      }) as unknown as CandidateRecord;
      await this.writeRecord(parsed);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'published',
        actor: record.review?.reviewerId ?? 'system:store',
        at: audit.publishedAt,
        status: parsed.status,
        note: `published ${audit.assetId}@${audit.version} (${audit.contentHash})`,
      });
      return parsed;
    });
  }

  /** 发布被阻塞：把最新 blockers 写回记录并审计，历史保留。 */
  async recordBlockedPublish(
    candidateId: string,
    blockers: readonly PublishBlocker[],
    input: { readonly actor: string; readonly at?: string },
  ): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    const at = input.at ?? this.nowIso();
    return withRootLock(this.root, async () => {
      const record = await this.requireRecord(id);
      const parsed = candidateRecordSchema.parse({
        ...record,
        publishBlockers: [...blockers],
      }) as unknown as CandidateRecord;
      await this.writeRecord(parsed);
      await this.appendAudit({
        schemaVersion: 1,
        candidateId: id,
        action: 'blocked',
        actor: input.actor,
        at,
        status: parsed.status,
        note: `publish blocked by ${blockers.length} item(s)`,
        blockers: [...blockers],
      });
      return parsed;
    });
  }

  /* ---------------------------------------------------------------- internals */

  private async requireRecord(candidateId: string): Promise<CandidateRecord> {
    const record = await this.readRecord(candidateId);
    if (record === null) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `candidate not found: ${candidateId}`,
      );
    }
    return record;
  }

  private async readRecord(candidateId: string): Promise<CandidateRecord | null> {
    let raw: string;
    try {
      raw = await readFile(this.recordFile(candidateId), 'utf8');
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
        `candidate record is not valid JSON: ${candidateId}`,
        { cause },
      );
    }
    const result = candidateRecordSchema.safeParse(parsed);
    if (!result.success) {
      throw new CapyAgentError(
        ERROR.STORE_CHECKSUM_MISMATCH,
        `candidate record is malformed: ${candidateId} — ${result.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
    return result.data as CandidateRecord;
  }

  private async writeRecord(record: CandidateRecord): Promise<void> {
    const payload = `${JSON.stringify(record, null, 2)}\n`;
    await writeFileAtomic(this.recordFile(record.candidateId), payload);
  }

  /** Append a caller-authored audit entry (used by review transitions). */
  async appendAuditEntry(
    entry: Omit<CandidateAuditEntry, 'auditId'>,
  ): Promise<CandidateAuditEntry> {
    const parsed = await this.appendAudit(entry);
    return parsed;
  }

  /**
   * Compare-and-swap a candidate record: the expected `rev` and/or content
   * `hash` must match under the root lock before the mutator runs. Throws
   * `candidate_stale` when another writer won; nothing is written then.
   */
  async compareAndSwap(
    candidateId: string,
    expected: {
      readonly rev?: string | number | undefined;
      readonly hash?: string | undefined;
    },
    mutate: (current: CandidateRecord) => CandidateRecord | Promise<CandidateRecord>,
  ): Promise<CandidateRecord> {
    const id = assertCandidateId(candidateId);
    return withRootLock(this.root, async () => {
      const current = await this.requireRecord(id);
      const currentRev = current.rev ?? 1;
      const currentHash =
        current.contentHash ??
        (current.candidateType === 'skill'
          ? skillContentHash(current.manifest as SkillManifest, current.body ?? '')
          : workflowContentHash(current.proposed));
      if (
        (expected.rev !== undefined && String(expected.rev) !== String(currentRev)) ||
        (expected.hash !== undefined && expected.hash !== currentHash)
      ) {
        throw new CapyAgentError(
          ERROR.CANDIDATE_INVALID,
          `candidate ${id} revision/hash is stale`,
          { detail: 'candidate_stale' },
        );
      }
      const next = await mutate(current);
      const parsed = candidateRecordSchema.parse({ ...next, updatedAt: this.nowIso() });
      await this.writeRecord(parsed as CandidateRecord);
      return parsed as CandidateRecord;
    });
  }

  private async appendAudit(
    entry: Omit<CandidateAuditEntry, 'auditId'>,
  ): Promise<CandidateAuditEntry> {
    const withId = { ...entry, auditId: auditIdFor(entry) };
    const parsed = candidateAuditEntrySchema.parse(withId);
    await appendLineDurable(this.auditFile(entry.candidateId), `${JSON.stringify(parsed)}\n`);
    return parsed;
  }
}
