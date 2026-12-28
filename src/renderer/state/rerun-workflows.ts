import type { RunMode } from '../../contracts/common.js';
import type { AssetSummary, AssetVersionSummary, GoalSubmitRequest } from '../../contracts/ipc.js';

/**
 * 复跑候选（设计规范 §6.3）：只接受「当前指针版本且该版本已发布」的 Workflow。
 *
 * `asset:list` 的摘要可能落后于 `asset:versions`，所以哈希与状态只认版本行；
 * 摘要只用来拿 `updatedAt` 与当前指针。没有版本行就是「未验证」，
 * 绝不回退到摘要里的旧 published 状态（Issue #66）。
 */
export type WorkflowChoice = {
  readonly assetId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly updatedAt: string;
};

export function selectPublishedWorkflows(
  assets: readonly AssetSummary[],
  versions: Readonly<Record<string, readonly AssetVersionSummary[]>>,
): readonly WorkflowChoice[] {
  const choices: WorkflowChoice[] = [];
  for (const asset of assets) {
    if (asset.kind !== 'workflow') continue;
    if (asset.currentVersion === undefined) continue;

    const rows = versions[asset.assetId];
    if (rows === undefined) continue;
    const row = rows.find((entry) => entry.version === asset.currentVersion);
    if (row === undefined || row.status !== 'published') continue;

    choices.push({
      assetId: asset.assetId,
      version: asset.currentVersion,
      contentHash: row.contentHash,
      updatedAt: asset.updatedAt,
    });
  }
  return choices.sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) || left.assetId.localeCompare(right.assetId),
  );
}

export type GoalSubmitInput = {
  readonly text: string;
  readonly mode: RunMode;
  readonly workflowRef?: WorkflowChoice;
  /** work only: folder the service turns into the run's workspace fence. */
  readonly workspaceRoot?: string;
  /** Continue this session instead of starting a new one. */
  readonly sessionId?: string;
  /** Start in read-only plan mode (explore/work only). */
  readonly planMode?: boolean;
};

/**
 * 提交载荷的唯一构造点：rerun 带 workflowRef，work 带工作区路径，
 * 由服务端组装成 `WorkspaceContext`。
 */
export function buildGoalSubmitRequest(input: GoalSubmitInput): GoalSubmitRequest {
  return {
    text: input.text,
    mode: input.mode,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.planMode === true && (input.mode === 'explore' || input.mode === 'work')
      ? { planMode: true }
      : {}),
    ...(input.mode === 'work' && input.workspaceRoot !== undefined
      ? { workspaceRoot: input.workspaceRoot }
      : {}),
    ...(input.mode === 'rerun' && input.workflowRef !== undefined
      ? {
          workflowRef: {
            id: input.workflowRef.assetId,
            version: input.workflowRef.version,
            contentHash: input.workflowRef.contentHash,
          },
        }
      : {}),
  };
}
