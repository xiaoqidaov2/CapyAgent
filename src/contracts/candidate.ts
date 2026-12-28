import { z } from 'zod';
import {
  contentHashSchema,
  evidenceRefSchema,
  jsonPatchOpSchema,
  terminalStateSchema,
} from './common.js';
import type { ErrorCode } from './errors.js';
import { errorCodeSchema } from './errors.js';
import { semverSchema, workflowSchema } from './workflow.js';

/**
 * Candidate 契约（TRD §3.8、§5.6、§5.7、§5.10）。
 *
 * 所有模型补丁只能进入 Candidate，不能直接发布或运行。判别联合用 `candidateType`
 * 区分 Workflow 与 Skill；`SkillCandidate.kind` 保留为进化操作（create/revise/…）。
 */

/** 单次 diff 的原子编辑预算（§5.10）。超限须由语义校验返回 edit_budget_exceeded。 */
export const MAX_ATOMIC_EDITS_PER_CANDIDATE = 4;

export const reviewBadgeSchema = z.enum(['not_golden_validated', 'migration_read_only']);
export type ReviewBadge = z.infer<typeof reviewBadgeSchema>;

/** 编译拒绝码：首版只有 5 个顶层码，细分原因在 `detail`（PRD §7.3）。 */
const REJECTION_CODES = [
  'TRACE_INSUFFICIENT',
  'CANDIDATE_INVALID',
  'AUTHORIZATION_REQUIRED',
  'ENVIRONMENT_UNSUPPORTED',
  'BUDGET_EXCEEDED',
] as const satisfies readonly ErrorCode[];
export const rejectionCodeSchema = z.enum(REJECTION_CODES);
export type RejectionCode = z.infer<typeof rejectionCodeSchema>;

/** `progress_fields_missing` 的子原因，只进诊断与审查卡（§5.4）。 */
export const progressSubReasonSchema = z.enum(['missing', 'empty', 'unknown_field', 'unrelated']);
export type ProgressSubReason = z.infer<typeof progressSubReasonSchema>;

export const candidateOriginSchema = z.enum(['compile', 'repair', 'evolution', 'migration']);
export type CandidateOrigin = z.infer<typeof candidateOriginSchema>;

export const uncertaintyFlagSchema = z.strictObject({
  stepId: z.string().min(1),
  kind: z.enum(['fallback_anchor', 'ambiguous_assertion', 'optional_step', 'dynamic_value']),
  note: z.string().min(1),
});
export type UncertaintyFlag = z.infer<typeof uncertaintyFlagSchema>;

/** `progressFields` 建议的证据来源，按证据强度排序（§5.4）。 */
export const progressFieldSourceSchema = z.enum([
  'goal_assertion',
  'side_effect_step',
  'trace_variance',
  'observed_page',
]);
export type ProgressFieldSource = z.infer<typeof progressFieldSourceSchema>;

export const suggestedProgressFieldSchema = z.strictObject({
  field: z.string().min(1),
  source: progressFieldSourceSchema,
  evidenceCount: z.number().int().nonnegative(),
});
export type SuggestedProgressField = z.infer<typeof suggestedProgressFieldSchema>;

export const compileReportSchema = z.strictObject({
  compilerVersion: z.string().min(1),
  traceId: z.string().min(1),
  /** 模型只允许产出名称/断言建议标注，不进入可执行字段（§5.6）。 */
  assist: z.enum(['off', 'annotations_only']),
  executableHash: contentHashSchema.optional(),
  stepCount: z.number().int().nonnegative(),
  assertionCount: z.number().int().nonnegative(),
  warnings: z.array(z.string().min(1)),
  rejection: z
    .strictObject({
      code: rejectionCodeSchema,
      detail: z.string().min(1),
      subReason: progressSubReasonSchema.optional(),
    })
    .optional(),
  suggestedProgressFields: z.array(suggestedProgressFieldSchema),
  uncertainStepIds: z.array(z.string().min(1)),
});
export type CompileReport = z.infer<typeof compileReportSchema>;

export const validationOutcomeSchema = z.enum(['passed', 'failed', 'cancelled', 'timeout']);
export type ValidationOutcome = z.infer<typeof validationOutcomeSchema>;

/** 一次复跑的证据：结果、Trace 与时间；发布门按逐次证据判定，不认汇总数字。 */
export const validationAttemptSchema = z.strictObject({
  attempt: z.number().int().min(1),
  runId: z.string().min(1),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  outcome: validationOutcomeSchema,
  terminal: terminalStateSchema.optional(),
  modelCalls: z.number().int().nonnegative(),
  steps: z.number().int().nonnegative(),
  tracePath: z.string().min(1).optional(),
  errorCode: errorCodeSchema.optional(),
  detail: z.string().min(1).optional(),
});
export type ValidationAttempt = z.infer<typeof validationAttemptSchema>;

export const validationSummarySchema = z.strictObject({
  runs: z.number().int().min(1),
  passRate: z.number().min(0).max(1),
  performedAt: z.iso.datetime().optional(),
  /** 验证执行器写；手填/旧记录没有这一项，发布门视为未验证。 */
  status: validationOutcomeSchema.optional(),
  /** 每次复跑的结果与证据；发布门要求条数不少于 runs。 */
  attempts: z.array(validationAttemptSchema).optional(),
});
export type ValidationSummary = z.infer<typeof validationSummarySchema>;

export const candidateBaseRefSchema = z.strictObject({
  id: z.string().min(1),
  version: semverSchema,
  contentHash: contentHashSchema,
});
export type CandidateBaseRef = z.infer<typeof candidateBaseRefSchema>;

/**
 * Unified review lifecycle used by both candidate kinds (T23). Legacy
 * workflow states (`verifying`, `ready_for_review`) and skill states
 * (`queued`, `active`, `shelved`) remain readable so older records and the
 * existing IPC projection keep parsing.
 */
export const candidateLifecycleStatusSchema = z.enum([
  'draft',
  'reviewing',
  'validating',
  'verified',
  'approved',
  'published',
  'disabled',
  'rolledBack',
  'rejected',
]);
export type CandidateLifecycleStatus = z.infer<typeof candidateLifecycleStatusSchema>;

export const workflowCandidateStatusSchema = z.enum([
  'draft',
  'verifying',
  'ready_for_review',
  'published',
  'rejected',
  'reviewing',
  'validating',
  'verified',
  'approved',
  'disabled',
  'rolledBack',
]);
export type WorkflowCandidateStatus = z.infer<typeof workflowCandidateStatusSchema>;

/** diff 路径不得指向元数据或权限字段（§5.7）。 */
const FORBIDDEN_DIFF_SEGMENTS: Readonly<Record<string, true>> = {
  permissions: true,
  version: true,
  schemaVersion: true,
  candidateId: true,
};

export const workflowCandidateSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    candidateType: z.literal('workflow'),
    candidateId: z.string().min(1),
    origin: candidateOriginSchema,
    baseRef: candidateBaseRefSchema.optional(),
    proposed: workflowSchema,
    /** RFC 6902，路径限定在负载白名单子树。 */
    diff: z.array(jsonPatchOpSchema),
    evidence: z.array(evidenceRefSchema),
    compileReport: compileReportSchema.optional(),
    validation: validationSummarySchema.optional(),
    uncertainty: z.array(uncertaintyFlagSchema),
    badges: z.array(reviewBadgeSchema),
    status: workflowCandidateStatusSchema,
    createdAt: z.iso.datetime(),
  })
  .refine(
    (candidate) =>
      candidate.diff.every(
        (patch) =>
          !patch.path.split('/').some((segment) => FORBIDDEN_DIFF_SEGMENTS[segment] === true),
      ),
    { message: 'diff must not touch metadata or permission fields' },
  )
  .refine(
    (candidate) =>
      candidate.origin !== 'migration' ||
      (candidate.status !== 'ready_for_review' && candidate.status !== 'published'),
    { message: 'migration candidates are read-only: not publishable, runnable or schedulable' },
  )
  .refine(
    (candidate) =>
      candidate.origin !== 'migration' || candidate.badges.includes('migration_read_only'),
    { message: 'migration candidates carry the migration_read_only badge' },
  );

export type WorkflowCandidate = z.infer<typeof workflowCandidateSchema>;

export const atomicEditSchema = z.strictObject({
  /** 目标章节。 */
  section: z.string().min(1),
  op: z.enum(['add', 'replace', 'remove', 'move']),
  path: z.string().min(1).optional(),
  /** 规范化文本：序列对齐与相似度计算只用此字段（§5.10）。 */
  normalizedText: z.string(),
});
export type AtomicEdit = z.infer<typeof atomicEditSchema>;

/** 证据包：每处原子编辑都必须有直接支持的 Trace 步骤或用户反馈（LY-17）。 */
export const evidencePackageSchema = z
  .strictObject({
    traces: z.array(evidenceRefSchema).min(1),
    editEvidence: z.array(
      z.strictObject({
        editIndex: z.number().int().nonnegative(),
        refs: z.array(evidenceRefSchema).min(1),
      }),
    ),
  })
  .refine((pack) => pack.editEvidence.every((entry) => entry.editIndex >= 0), {
    message: 'edit evidence indexes must be non-negative',
  });
export type EvidencePackage = z.infer<typeof evidencePackageSchema>;

export const skillCandidateKindSchema = z.enum([
  'create',
  'revise',
  'merge',
  'split',
  'obsolete',
  'no_evolution',
]);
export type SkillCandidateKind = z.infer<typeof skillCandidateKindSchema>;

export const skillCandidateStatusSchema = z.enum([
  'queued',
  'active',
  'ready_for_review',
  'published',
  'rejected',
  'shelved',
  'draft',
  'reviewing',
  'validating',
  'verified',
  'approved',
  'disabled',
  'rolledBack',
]);
export type SkillCandidateStatus = z.infer<typeof skillCandidateStatusSchema>;

export const skillCandidateSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    candidateType: z.literal('skill'),
    candidateId: z.string().min(1),
    skillId: z.string().min(1),
    baseVersion: semverSchema,
    kind: skillCandidateKindSchema,
    /** 编辑预算由语义校验执行，以保证超过 4 处时返回 edit_budget_exceeded。 */
    edits: z.array(atomicEditSchema),
    evidence: evidencePackageSchema,
    expectedBenefit: z.string().min(1),
    regressionSurface: z.array(z.string().min(1)),
    badges: z.array(reviewBadgeSchema).optional(),
    status: skillCandidateStatusSchema,
    rejectionHistoryRefs: z.array(z.string().min(1)),
    /** Optional identity fields shared with the 0.2 candidate record. */
    id: z.string().min(1).optional(),
    rev: z.union([z.number().int().nonnegative(), z.string().min(1)]).optional(),
    parentVersion: z.union([z.number().int().nonnegative(), z.string().min(1)]).optional(),
    contentHash: contentHashSchema.optional(),
    sourceRunIds: z.array(z.string().min(1)).optional(),
    evidenceRefs: z.array(z.string().min(1)).optional(),
  })
  .refine(
    (candidate) =>
      candidate.kind === 'no_evolution' ? candidate.edits.length === 0 : candidate.edits.length > 0,
    { message: 'no_evolution has no edits; every other kind needs at least one edit' },
  );

export type SkillCandidate = z.infer<typeof skillCandidateSchema>;

export const candidateSchema = z.discriminatedUnion('candidateType', [
  workflowCandidateSchema,
  skillCandidateSchema,
]);
export type Candidate = z.infer<typeof candidateSchema>;
