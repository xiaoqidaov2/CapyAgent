import type { EffectDecision, RulePreview } from '../../contracts/effect.js';
import type {
  AuthorizationCardView,
  CandidateCardView,
  RunCardView,
  RunViewState,
} from '../state/stores.js';

/**
 * 卡片与对话流的数据入口：组件只声明「读哪个投影」与「用户点了什么」，由 App 提供实现。
 *
 * 投影全部来自状态层（`deriveRunCard` / `deriveCandidateCard` / 授权卡按 authId 查表），
 * 组件不做状态机判断；动作只描述意图，IPC 调用集中在 App。
 */
export type GuiActions = {
  /** 运行卡投影（可用操作与状态由状态层算好）。 */
  deriveRun(run: RunViewState): RunCardView;
  authorizationCard(authId: string): AuthorizationCardView | undefined;
  authorizationActionLabel(authId: string): string;
  /** 步骤的中文动作摘要；未记录时返回 undefined。 */
  stepLabel(stepId: string): string | undefined;
  authorizationAnchorLabel(authId: string): string;
  dangerStepsOf(candidateId: string): number;
  candidateCard(candidateId: string): CandidateCardView | undefined;

  toggleCard(id: string): void;
  /** 授权卡的「查看动作证据」：展开该卡面板并按需读取所属运行的 Trace 摘要。 */
  toggleAuthorizationEvidence(authId: string): void;
  stopRun(runId: string): void;
  pauseRun(runId: string): void;
  resumeRun(runId: string): void;
  /** 进程重启后的运行：显式从 checkpoint 重建（`run:resume.fromCheckpoint=true`）。 */
  rebuildRun(runId: string): void;
  requestInterrupt(runId: string): void;
  cancelWorker?(runId: string, agentId: string): void;
  publishCandidate(candidateId: string): void;
  requestEditCandidate(candidateId: string): void;
  rejectCandidate(candidateId: string): void;
  /** Resolves only after the main process accepted the auth receipt. */
  respondAuthorization(
    authId: string,
    decision: EffectDecision,
    rulePreview?: RulePreview,
  ): Promise<unknown>;
};
