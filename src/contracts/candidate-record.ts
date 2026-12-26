import { z } from 'zod';
import {
  candidateLifecycleStatusSchema,
  candidateOriginSchema,
  reviewBadgeSchema,
  skillCandidateKindSchema,
  validationSummarySchema,
  workflowCandidateSchema,
  workflowCandidateStatusSchema,
} from './candidate.js';
import { contentHashSchema, evidenceRefSchema, jsonPatchOpSchema } from './common.js';
import { publishBlockerSchema } from './ipc.js';
import { skillIdSchema, skillManifestSchema } from './skill.js';
import { semverSchema } from './workflow.js';

/** A candidate identity revision: monotonic per candidate id. */
export const candidateRevSchema = z.union([z.number().int().nonnegative(), z.string().min(1)]);
export type CandidateRev = z.infer<typeof candidateRevSchema>;

export const candidateKindSchema = z.enum(['skill', 'workflow']);
export type CandidateKind = z.infer<typeof candidateKindSchema>;

/**
 * Candidate 审查记录（TRD §3.8、§5.7、§7.5.2、§8.9）。
 *
 * 资产版本只保存确定性负载（`workflow.json` / `compile-report.json` / `diff.json`），
 * 审查状态（status、review、publishAudit、blockers）随时间变化，不能塞进内容定址
 * 版本——否则同一 Trace 的重复编译会因为 `createdAt` 等字段误报 F-10。因此记录单独
 * 落盘：`candidates/<candidateId>/candidate.json` + 追加式 `audit.jsonl`。
 *
 * 记录就是契约 Candidate 的超集：顶层字段与 `WorkflowCandidate` 完全一致（含
 * `proposed`、`diff`、`evidence`、`compileReport`），另加审查与发布字段，读取方可
 * 一份文件拿到全部审查信息。
 */

/** `Workflow` 的身份摘要：id + 版本 + 规范化内容哈希（list/摘要用）。 */
export const candidateProposedRefSchema = z.strictObject({
  id: z.string().min(1),
  version: semverSchema,
  contentHash: contentHashSchema,
});
export type CandidateProposedRef = z.infer<typeof candidateProposedRefSchema>;

/** 记录对应的资产版本；edit 产生的新候选在保存为新版本前没有 assetRef。 */
export const candidateAssetRefSchema = z.strictObject({
  assetId: z.string().min(1),
  version: semverSchema,
  /** 资产库版本内容哈希，用于 `publish(id, version)` 精确匹配候选。 */
  contentHash: contentHashSchema,
});
export type CandidateAssetRef = z.infer<typeof candidateAssetRefSchema>;

export const candidateReviewSchema = z.strictObject({
  decision: z.enum(['approved', 'rejected']),
  reviewerId: z.string().min(1),
  reviewedAt: z.iso.datetime(),
  /** 审查记录引用；进入发布审计徽标。 */
  reviewRef: z.string().min(1),
  reason: z.string().min(1).optional(),
  /** 审查时展示并确认的徽标（TRD §7.5.2 发布确认）。 */
  acknowledgedBadges: z.array(reviewBadgeSchema),
  /** 逐项确认的 `dangerous` 步骤；为空表示尚未确认。 */
  acknowledgedDangerousStepIds: z.array(z.string().min(1)),
});
export type CandidateReview = z.infer<typeof candidateReviewSchema>;

/** 发布审计徽标：版本、内容哈希、验证证据与审查引用（回滚不删除）。 */
export const publishAuditBadgeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  auditId: z.string().min(1),
  assetId: z.string().min(1),
  version: semverSchema,
  contentHash: contentHashSchema,
  executableHash: contentHashSchema.optional(),
  publishedAt: z.iso.datetime(),
  candidateId: z.string().min(1).optional(),
  reviewRef: z.string().min(1).optional(),
  reviewerId: z.string().min(1).optional(),
  validation: validationSummarySchema.optional(),
  acknowledgedBadges: z.array(reviewBadgeSchema),
});
export type PublishAuditBadge = z.infer<typeof publishAuditBadgeSchema>;

/**
 * Shared fields present on both candidate kinds (0.2.0 T23). They are optional
 * on the wire so pre-0.2 workflow records remain readable; every new record
 * written by the store populates them.
 */
const commonCandidateFields = {
  /** Human-readable alias of `candidateId`. */
  id: z.string().min(1).optional(),
  /** Monotonic revision of this candidate's materialized content. */
  rev: candidateRevSchema.optional(),
  parentVersion: candidateRevSchema.optional(),
  contentHash: contentHashSchema.optional(),
  sourceRunIds: z.array(z.string().min(1)).optional(),
  evidenceRefs: z.array(evidenceRefSchema).optional(),
  /** Review display facets: provenance, applicability, tests and risks. */
  source: z.unknown().optional(),
  scope: z.unknown().optional(),
  tests: z.unknown().optional(),
  risks: z.unknown().optional(),
  updatedAt: z.iso.datetime().optional(),
};

/**
 * 审查记录 = `WorkflowCandidate` 的全字段 + 审查字段。`candidateId`、`status`、
 * `badges`、`createdAt`、`proposed`、`diff`、`evidence`、`compileReport` 都来自契约。
 */
export const workflowCandidateRecordSchema = workflowCandidateSchema
  .safeExtend({
    kind: z.literal('workflow').optional(),
    ...commonCandidateFields,
    assetRef: candidateAssetRefSchema.optional(),
    /** edit 产生的新候选指回父候选；父记录永不改写。 */
    parentCandidateId: z.string().min(1).optional(),
    reviewedAt: z.iso.datetime().optional(),
    reviewRef: z.string().min(1).optional(),
    review: candidateReviewSchema.optional(),
    /** 当前发布门；审查推进后重算，发布失败时写回。 */
    publishBlockers: z.array(publishBlockerSchema),
    publishAudit: publishAuditBadgeSchema.optional(),
    canary: z.unknown().optional(),
  })
  .refine((record) => record.review === undefined || record.reviewedAt !== undefined, {
    message: 'a review always carries reviewedAt',
  })
  .refine((record) => record.review?.decision !== 'rejected' || record.status === 'rejected', {
    message: 'a rejected review must leave the candidate rejected',
  });

export type WorkflowCandidateRecord = z.infer<typeof workflowCandidateRecordSchema>;

/**
 * Skill candidate record (Task T24): the reviewable package is `manifest.json`
 * plus `SKILL.md`; it is advisory text, never an executable script. Both kinds
 * share identity/review/audit fields with the workflow record.
 */
export const skillCandidateRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    candidateType: z.literal('skill'),
    kind: z.literal('skill'),
    candidateId: z.string().min(1),
    id: z.string().min(1),
    rev: candidateRevSchema,
    parentVersion: candidateRevSchema.optional(),
    contentHash: contentHashSchema,
    sourceRunIds: z.array(z.string().min(1)),
    evidenceRefs: z.array(evidenceRefSchema),
    skillId: skillIdSchema,
    baseVersion: semverSchema,
    changeKind: skillCandidateKindSchema,
    manifest: skillManifestSchema,
    body: z.string().min(1),
    diff: z.array(jsonPatchOpSchema),
    badges: z.array(reviewBadgeSchema),
    status: candidateLifecycleStatusSchema,
    publishBlockers: z.array(publishBlockerSchema),
    review: candidateReviewSchema.optional(),
    reviewedAt: z.iso.datetime().optional(),
    reviewRef: z.string().min(1).optional(),
    validation: validationSummarySchema.optional(),
    canary: z.unknown().optional(),
    publishAudit: publishAuditBadgeSchema.optional(),
    assetRef: candidateAssetRefSchema.optional(),
    parentCandidateId: z.string().min(1).optional(),
    source: z.unknown().optional(),
    scope: z.unknown().optional(),
    tests: z.unknown().optional(),
    risks: z.unknown().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime().optional(),
  })
  .refine((record) => record.review === undefined || record.reviewedAt !== undefined, {
    message: 'a review always carries reviewedAt',
  })
  .refine((record) => record.review?.decision !== 'rejected' || record.status === 'rejected', {
    message: 'a rejected review must leave the candidate rejected',
  });

export type SkillCandidateRecord = z.infer<typeof skillCandidateRecordSchema>;

const candidateRecordUnion = z.union([workflowCandidateRecordSchema, skillCandidateRecordSchema]);
export type CandidateRecordUnion = z.infer<typeof candidateRecordUnion>;

/**
 * Parse union for storage; the public TS type stays workflow-compatible so
 * existing workflow consumers continue to compile, while runtime checks both
 * candidate kinds.
 */
export const candidateRecordSchema = z
  .preprocess((value) => value, candidateRecordUnion)
  .transform((value) => value as CandidateRecord);

/**
 * Public record type. Workflow consumers keep the required workflow fields;
 * skill records are distinguished at runtime by `candidateType === 'skill'`
 * and expose the skill fields below when present.
 */
type CandidateRecordEvidence = z.infer<typeof evidenceRefSchema>;

export type CandidateRecord = Omit<WorkflowCandidateRecord, 'candidateType' | 'kind'> & {
  candidateType: 'workflow' | 'skill';
  kind?: CandidateKind | undefined;
  id?: string | undefined;
  rev?: CandidateRev | undefined;
  parentVersion?: CandidateRev | undefined;
  contentHash?: string | undefined;
  sourceRunIds?: string[] | undefined;
  evidenceRefs?: CandidateRecordEvidence[] | undefined;
  skillId?: string | undefined;
  baseVersion?: string | undefined;
  changeKind?: z.infer<typeof skillCandidateKindSchema> | undefined;
  manifest?: z.infer<typeof skillManifestSchema> | undefined;
  body?: string | undefined;
  canary?: unknown;
  updatedAt?: string | undefined;
};

export const candidateAuditActionSchema = z.enum([
  'created',
  'edited',
  'reviewed',
  'validated',
  'approved',
  'rejected',
  'published',
  'blocked',
  'disabled',
  'rolled_back',
  'cancelled',
]);
export type CandidateAuditAction = z.infer<typeof candidateAuditActionSchema>;

/** 一条追加式审计记录：谁、何时、做了什么、改了什么；历史不覆盖。 */
export const candidateAuditEntrySchema = z.strictObject({
  schemaVersion: z.literal(1),
  auditId: z.string().min(1),
  candidateId: z.string().min(1),
  action: candidateAuditActionSchema,
  actor: z.string().min(1),
  at: z.iso.datetime(),
  status: workflowCandidateStatusSchema,
  note: z.string().min(1).optional(),
  /** edit：父候选 → 新候选。 */
  fromCandidateId: z.string().min(1).optional(),
  toCandidateId: z.string().min(1).optional(),
  /** edit：实际应用的 RFC 6902 编辑。 */
  changes: z.array(jsonPatchOpSchema).optional(),
  /** 发布尝试被拒时记录的阻塞项。 */
  blockers: z.array(publishBlockerSchema).optional(),
});
export type CandidateAuditEntry = z.infer<typeof candidateAuditEntrySchema>;

/** `list()` 的摘要；不重复携带完整 Workflow。 */
export const candidateSummarySchema = z.strictObject({
  candidateId: z.string().min(1),
  id: z.string().min(1).optional(),
  kind: candidateKindSchema.optional(),
  rev: candidateRevSchema.optional(),
  parentVersion: candidateRevSchema.optional(),
  contentHash: contentHashSchema.optional(),
  sourceRunIds: z.array(z.string().min(1)).optional(),
  proposed: candidateProposedRefSchema,
  assetRef: candidateAssetRefSchema.optional(),
  parentCandidateId: z.string().min(1).optional(),
  origin: candidateOriginSchema,
  status: workflowCandidateStatusSchema,
  badges: z.array(reviewBadgeSchema),
  createdAt: z.iso.datetime(),
  reviewedAt: z.iso.datetime().optional(),
  publishedAt: z.iso.datetime().optional(),
  blockerCount: z.number().int().nonnegative(),
});
export type CandidateSummary = z.infer<typeof candidateSummarySchema>;
