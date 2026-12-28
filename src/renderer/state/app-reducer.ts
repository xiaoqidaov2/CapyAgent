import type { EffectDecision } from '../../contracts/effect.js';
import type {
  CapabilityEvent,
  RunSnapshot,
  SessionSummary,
  SessionView,
} from '../../contracts/ipc.js';
import {
  applyAuth,
  applyCandidateEdit,
  applyCandidateView,
  applyCapability,
  applyPublished,
  applyRejected,
  applyRunBatch,
  applyRunEvidence,
  applySessionView,
  applySnapshot,
  blockRunRecovery,
  failRunEvidence,
  type GuiAppState,
  markRunEvidenceLoading,
  markRunRebuilding,
  setDialog,
  setDraft,
  setRightRailCollapsed,
  setSectionCollapsed,
  settleRunRebuilt,
  toggleExpanded,
} from './gui-reducer.js';
import { mergeSessions, type RightRailSectionId } from './stores.js';

/**
 * GUI 应用动作与纯 reducer（TRD §7.8）。
 *
 * 这里只做「IPC 载荷 → 状态」，不持有 React 上下文；zustand store 直接把同一函数
 * 交给 `set`，因此状态行为与旧的 `useReducer` 容器逐字节一致，也仍可单测。
 */
export type AppAction =
  | { kind: 'session'; view: SessionView }
  | { kind: 'sessions'; sessions: readonly SessionSummary[] }
  | { kind: 'runBatch'; batch: Parameters<typeof applyRunBatch>[1] }
  | { kind: 'capability'; event: CapabilityEvent }
  | { kind: 'candidate'; view: Parameters<typeof applyCandidateView>[1] }
  | {
      kind: 'auth';
      runId: string;
      authId: string;
      decision: EffectDecision;
      at: string;
    }
  | { kind: 'published'; candidateId: string; version: string; at: string }
  | { kind: 'rejected'; candidateId: string; reason: string | undefined }
  | { kind: 'candidateEdit'; from: string; to: string }
  | { kind: 'snapshot'; runId: string; snapshot: RunSnapshot }
  | { kind: 'rebuildStart'; runId: string }
  | { kind: 'rebuildReceipt'; runId: string; resumedFrom: number | undefined }
  | {
      kind: 'rebuildBlocked';
      runId: string;
      reason: Parameters<typeof blockRunRecovery>[2];
      detail: string | undefined;
    }
  | { kind: 'evidenceStart'; runId: string }
  | { kind: 'evidence'; runId: string; steps: Parameters<typeof applyRunEvidence>[2] }
  | { kind: 'evidenceFailed'; runId: string; message: string }
  | { kind: 'toggle'; id: string }
  | { kind: 'rightRailCollapsed'; collapsed: boolean }
  | { kind: 'sectionCollapsed'; section: RightRailSectionId; collapsed: boolean }
  | { kind: 'dialog'; dialog: GuiAppState['dialog'] }
  | { kind: 'draft'; text: string }
  | { kind: 'notice'; severity: 'info' | 'warning' | 'error'; text: string };

export function reduceAppState(state: GuiAppState, action: AppAction): GuiAppState {
  switch (action.kind) {
    case 'session':
      return applySessionView(state, action.view);
    case 'sessions':
      return {
        ...state,
        gui: { ...state.gui, session: mergeSessions(state.gui.session, action.sessions) },
      };
    case 'runBatch':
      return applyRunBatch(state, action.batch).state;
    case 'capability':
      return applyCapability(state, action.event);
    case 'candidate':
      return applyCandidateView(state, action.view);
    case 'auth':
      return applyAuth(state, action.runId, action.authId, action.decision, action.at);
    case 'published':
      return applyPublished(state, action.candidateId, action.version, action.at);
    case 'rejected':
      return applyRejected(state, action.candidateId, action.reason);
    case 'candidateEdit':
      return applyCandidateEdit(state, action.from, action.to);
    case 'snapshot':
      return applySnapshot(state, action.runId, action.snapshot);
    case 'rebuildStart':
      return markRunRebuilding(state, action.runId);
    case 'rebuildReceipt':
      return settleRunRebuilt(state, action.runId, action.resumedFrom);
    case 'rebuildBlocked':
      return blockRunRecovery(state, action.runId, action.reason, action.detail);
    case 'evidenceStart':
      return markRunEvidenceLoading(state, action.runId);
    case 'evidence':
      return applyRunEvidence(state, action.runId, action.steps);
    case 'evidenceFailed':
      return failRunEvidence(state, action.runId, action.message);
    case 'toggle':
      return toggleExpanded(state, action.id);
    case 'rightRailCollapsed':
      return setRightRailCollapsed(state, action.collapsed);
    case 'sectionCollapsed':
      return setSectionCollapsed(state, action.section, action.collapsed);
    case 'dialog':
      return setDialog(state, action.dialog);
    case 'draft':
      return setDraft(state, action.text);
    case 'notice': {
      const at = new Date().toISOString();
      return {
        ...state,
        gui: {
          ...state.gui,
          session: {
            ...state.gui.session,
            items: [
              ...state.gui.session.items,
              {
                kind: 'system_notice',
                itemId: `notice-${at}`,
                severity: action.severity,
                text: action.text,
                at,
              },
            ],
          },
        },
      };
    }
    default:
      return state;
  }
}
