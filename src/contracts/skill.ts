import { z } from 'zod';
import { reviewBadgeSchema } from './candidate.js';
import { contentHashSchema } from './common.js';
import { errorCodeSchema } from './errors.js';
import { gameProfileRefSchema } from './game.js';
import { semverSchema } from './workflow.js';

/**
 * Skill 契约（TRD §3.7、§5.8–§5.10）。
 *
 * Skill 是模型读取的文本资产：`SKILL.md` 正文 + 清单 + 可选静态资源；首版权限固定
 * 为 `readOnlyText`，包内脚本一律不执行。版本身份 = 包内容哈希，`<id>/<version>`
 * 永不覆盖。
 */

/** 包内相对路径：不允许绝对路径与 `..` 段。 */
export const packageRelativePathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith('/') && !value.startsWith('\\') && !value.split(/[\\/]/).includes('..'),
    'expected a relative path inside the skill package',
  );

export type PackageRelativePath = z.infer<typeof packageRelativePathSchema>;

/** Skill 资产标识：用作目录名，禁止路径分隔与 `..`。 */
export const skillIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => !value.includes('/') && !value.includes('\\') && !value.includes('..'),
    'skill id must not contain path separators or ..',
  )
  .refine((value) => value.trim() === value, 'skill id must not have surrounding whitespace');

export type SkillId = z.infer<typeof skillIdSchema>;

export const skillStatusSchema = z.enum(['candidate', 'published', 'archived']);
export type SkillStatus = z.infer<typeof skillStatusSchema>;

export const skillAssetSchema = z.strictObject({
  path: packageRelativePathSchema,
  sha256: contentHashSchema,
  kind: z.enum(['text', 'image']),
});
export type SkillAsset = z.infer<typeof skillAssetSchema>;

export const skillManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: skillIdSchema,
    name: z.string().min(1),
    description: z.string().min(1),
    /** 空数组或 `["*"]` 表示通用。 */
    applicableGames: z.array(z.string().min(1)),
    /** 空数组或 `["*"]` 表示通用。 */
    taskGoalTypes: z.array(z.string().min(1)),
    tags: z.array(z.string().min(1)),
    /** 与名称、描述、tags 一并进入词项匹配（TRD §5.10A）。 */
    keywords: z.array(z.string().min(1)),
    version: semverSchema,
    author: z.string().min(1),
    /** 首版唯一取值。 */
    permissions: z.literal('readOnlyText'),
    assets: z.array(skillAssetSchema).optional(),
    /** 0.2.0 T24 advisory skill facets. All optional for existing packages. */
    accountAliases: z.array(z.string().min(1)).optional(),
    expiresAt: z.iso.datetime().optional(),
    disabled: z.boolean().optional(),
    preconditions: z.array(z.string().min(1)).optional(),
    /** Suggested steps are advisory text, never executable script fragments. */
    steps: z.array(z.string().min(1)).optional(),
    failureSignals: z.array(z.string().min(1)).optional(),
    validationMethod: z.string().min(1).optional(),
    sourceRunIds: z.array(z.string().min(1)).optional(),
    scope: z.unknown().optional(),
    provenance: z.unknown().optional(),
  })
  .refine(
    (manifest) =>
      new Set((manifest.assets ?? []).map((asset) => asset.path)).size ===
      (manifest.assets ?? []).length,
    { message: 'duplicate asset paths' },
  );

export type SkillManifest = z.infer<typeof skillManifestSchema>;

export const skillFileEntrySchema = z.strictObject({
  path: packageRelativePathSchema,
  sha256: contentHashSchema,
  bytes: z.number().int().nonnegative(),
});
export type SkillFileEntry = z.infer<typeof skillFileEntrySchema>;

/** `CHECKS.json`：文件清单、逐文件 sha256、包校验和（§5.8）。 */
export const skillChecksSchema = z
  .strictObject({
    files: z.array(skillFileEntrySchema).min(1),
    packageSha256: contentHashSchema,
  })
  .refine((checks) => new Set(checks.files.map((file) => file.path)).size === checks.files.length, {
    message: 'duplicate file paths in CHECKS.json',
  });

export type SkillChecks = z.infer<typeof skillChecksSchema>;

/** 相关性查询上下文固定为游戏档案 ID、任务目标类型与用户目标文本（PRD §9.3）。 */
export const skillQuerySchema = z.strictObject({
  gameProfileRef: gameProfileRefSchema,
  taskGoalType: z.string().min(1),
  userGoalText: z.string(),
  explicitSkillId: skillIdSchema.optional(),
  /** Optional account alias used to enforce per-account applicability. */
  accountAlias: z.string().min(1).optional(),
});

export type SkillQuery = z.infer<typeof skillQuerySchema>;

export const hardFilterResultSchema = z.enum([
  'passed',
  'unpublished',
  'archived',
  'permission',
  'game_mismatch',
  'task_mismatch',
  'disabled',
  'expired',
  'account_mismatch',
]);
export type HardFilterResult = z.infer<typeof hardFilterResultSchema>;

export const relevanceCandidateSchema = z
  .strictObject({
    skillId: skillIdSchema,
    version: semverSchema,
    hardFilter: hardFilterResultSchema,
    gameScore: z.number().min(0).max(1),
    taskScore: z.number().min(0).max(1),
    termScore: z.number().min(0).max(1),
    total: z.number().min(0).max(1),
    matchedTerms: z.array(z.string().min(1)),
    userTokenCount: z.number().int().nonnegative(),
    /** 只记录，不参与总分或平局（PRD §9.3）。 */
    strengthSnapshot: z.number().min(0).max(1),
    /** 候选清单哈希，供离线复算（TRD §5.10A）。 */
    manifestHash: contentHashSchema.optional(),
  })
  .refine(
    (candidate) =>
      candidate.hardFilter !== 'passed' ||
      Math.abs(
        candidate.total - (candidate.gameScore + candidate.taskScore + candidate.termScore),
      ) < 1e-9,
    { message: 'total must equal the sum of the three component scores' },
  )
  .refine(
    (candidate) =>
      candidate.matchedTerms.length === 0 ||
      candidate.matchedTerms.length <= candidate.userTokenCount,
    { message: 'matched terms cannot outnumber user tokens' },
  );

export type RelevanceCandidate = z.infer<typeof relevanceCandidateSchema>;

/**
 * 相关性选择结果。除 §5.9 的排序字段外，另带查询上下文与规范化用户词项，
 * 使审计可离线复算（LY-09、TRD §5.10A）。
 */
export const relevanceDecisionSchema = z
  .strictObject({
    selectedSkillId: skillIdSchema.nullable(),
    candidates: z.array(relevanceCandidateSchema),
    threshold: z.literal(0.3),
    tieBreakPath: z.array(z.string().min(1)),
    userOverride: z.boolean(),
    auditId: z.string().min(1),
    query: skillQuerySchema,
    /** 排序后的规范化词项。 */
    userTokens: z.array(z.string().min(1)),
  })
  .refine(
    (decision) =>
      decision.selectedSkillId === null ||
      decision.candidates.some(
        (candidate) =>
          candidate.skillId === decision.selectedSkillId &&
          candidate.hardFilter === 'passed' &&
          candidate.total >= decision.threshold,
      ),
    { message: 'selected skill must be a passed candidate at or above the threshold' },
  )
  .refine((decision) => !decision.userOverride || decision.selectedSkillId !== null, {
    message: 'a user override always selects a skill',
  });

export type RelevanceDecision = z.infer<typeof relevanceDecisionSchema>;

/**
 * 运行期选择审计（LY-09；写入 `<dataRoot>/skill-selection.jsonl`，一行一次选择）。
 *
 * 与 Skill 资产 schema 无关：它记录一次运行的查询、完整决策与真正加载过的正文，
 * 让审计者离线复算排序并确认未选中的正文没有被读取。
 */
export const skillSelectionAuditSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** 选择时刻（运行时钟，不是系统时钟）。 */
  at: z.iso.datetime(),
  runId: z.string().min(1),
  mode: z.string().min(1),
  goal: z.strictObject({
    text: z.string(),
    taskGoalType: z.string().min(1),
  }),
  gameProfileRef: gameProfileRefSchema,
  decision: relevanceDecisionSchema,
  /** 被选中并加载的 section；无选择时为空数组。 */
  selectedSections: z.array(
    z.strictObject({
      sectionId: z.string().min(1),
      skillId: skillIdSchema,
      version: semverSchema,
      title: z.string(),
      contentHash: contentHashSchema,
      estimatedTokens: z.number().int().nonnegative(),
    }),
  ),
  /** 本次真正读取过正文的 Skill ID；未选中的正文不读取。 */
  bodiesLoaded: z.array(skillIdSchema),
  /** 0.2.0: why the selection was made, its result and token consumption. */
  selectedVersion: semverSchema.nullable().optional(),
  hitReason: z.string().min(1).optional(),
  result: z.string().min(1).optional(),
  consumption: z
    .strictObject({
      sections: z.number().int().nonnegative(),
      estimatedTokens: z.number().int().nonnegative(),
      bodyBytes: z.number().int().nonnegative(),
    })
    .optional(),
});

export type SkillSelectionAudit = z.infer<typeof skillSelectionAuditSchema>;

/** 导入校验顺序：结构 → 校验和 → 权限 → 兼容性 → 依赖（§5.8）。 */
export const importStageSchema = z.enum([
  'structure',
  'checksum',
  'permission',
  'compatibility',
  'dependency',
]);
export type ImportStage = z.infer<typeof importStageSchema>;

export const importCheckSchema = z.strictObject({
  stage: importStageSchema,
  passed: z.boolean(),
  code: errorCodeSchema.optional(),
  detail: z.string().min(1).optional(),
});
export type ImportCheck = z.infer<typeof importCheckSchema>;

export const importResultSchema = z
  .strictObject({
    ok: z.boolean(),
    status: z.enum(['pending_review', 'rejected', 'migration_read_only']),
    skillId: skillIdSchema.optional(),
    version: semverSchema.optional(),
    checks: z.array(importCheckSchema),
    /** 待审查记录 ID；导入只生成记录，不自动发布。 */
    recordId: z.string().min(1).optional(),
    /** 来源展示：校验和只证明文件未损坏，不证明作者可信（PRD §10.2）。 */
    source: z.string().min(1).optional(),
    warnings: z.array(z.string().min(1)),
    badges: z.array(reviewBadgeSchema),
  })
  .refine((result) => (result.ok ? result.status !== 'rejected' : result.status === 'rejected'), {
    message: 'ok results are pending or read-only; failed imports are rejected',
  })
  .refine((result) => !result.ok || result.checks.every((check) => check.passed), {
    message: 'ok imports must pass every check',
  });

export type ImportResult = z.infer<typeof importResultSchema>;

/** One baseline/candidate paired trial used by `evaluateSkill`. */
export const skillPairOutcomeSchema = z.strictObject({
  taskId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  traceId: z.string().min(1).optional(),
  success: z.boolean(),
  tokens: z.number().nonnegative(),
  manualInterventions: z.number().int().nonnegative().optional(),
  privilegeEscalations: z.number().int().nonnegative().optional(),
  assertionErrors: z.number().int().nonnegative().optional(),
});
export type SkillPairOutcome = z.infer<typeof skillPairOutcomeSchema>;

export const skillEvaluationPairSchema = z.strictObject({
  pairId: z.string().min(1).optional(),
  taskId: z.string().min(1).optional(),
  baseline: skillPairOutcomeSchema,
  candidate: skillPairOutcomeSchema,
});
export type SkillEvaluationPair = z.infer<typeof skillEvaluationPairSchema>;

/**
 * Measured validation report for a skill candidate (T24). It is the record
 * used by the T23 human review gate; even a passing report never auto-publishes.
 */
export const skillValidationReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  skillId: skillIdSchema,
  rev: z.union([z.number().int().nonnegative(), z.string().min(1)]),
  pairs: z.number().int().nonnegative(),
  passed: z.boolean(),
  baselineSuccessRate: z.number().min(0).max(1),
  candidateSuccessRate: z.number().min(0).max(1),
  newPrivilegeEscalations: z.number().int().nonnegative(),
  newAssertionErrors: z.number().int().nonnegative(),
  baselineTokens: z.number().nonnegative(),
  candidateTokens: z.number().nonnegative(),
  savings: z.number(),
  manualInterventionDelta: z.number(),
  reasons: z.array(z.string().min(1)),
  canaryAllowed: z.boolean(),
  consentRequired: z.boolean(),
  evaluatedAt: z.iso.datetime(),
});
export type SkillValidationReport = z.infer<typeof skillValidationReportSchema>;

/** Advice outcome reported against one published skill version (T24). */
export const skillFeedbackOutcomeSchema = z.enum([
  'success',
  'failure',
  'wrong_advice',
  'validation_failure',
]);
export type SkillFeedbackOutcome = z.infer<typeof skillFeedbackOutcomeSchema>;

export const skillFeedbackActionSchema = z.enum(['none', 'disabled', 'rolled_back']);
export type SkillFeedbackAction = z.infer<typeof skillFeedbackActionSchema>;

/**
 * Append-only feedback record. Explicit wrong advice disables the version;
 * two consecutive associated validation failures roll it back to the previous
 * published version without rewriting any historical version content.
 */
export const skillFeedbackRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.iso.datetime(),
  skillId: skillIdSchema,
  version: semverSchema,
  outcome: skillFeedbackOutcomeSchema,
  runId: z.string().min(1).optional(),
  note: z.string().min(1).optional(),
  consecutiveValidationFailures: z.number().int().nonnegative(),
  action: skillFeedbackActionSchema,
  restoredVersion: semverSchema.optional(),
});
export type SkillFeedbackRecord = z.infer<typeof skillFeedbackRecordSchema>;
