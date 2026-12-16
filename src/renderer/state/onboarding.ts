import type {
  CapabilitySnapshot,
  CredentialStatus,
  RuntimeConfigGetResponse,
  WorkspaceCheckReason,
} from '../../contracts/ipc.js';
import {
  type ModelProvider,
  runtimeConfigDraft,
  type RuntimeConfigErrors,
  validateRuntimeConfigDraft,
} from './runtime-config.js';

/** 首次使用向导的步骤与完成状态；完成标记只存在渲染层本地存储。 */
export const ONBOARDING_STEPS = ['usage', 'model', 'target', 'window', 'complete'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export type OnboardingPath = 'window' | 'work';

export const ONBOARDING_COMPLETE_KEY = 'lingyi.onboarding.complete';

export function readOnboardingComplete(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(ONBOARDING_COMPLETE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeOnboardingComplete(complete: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (complete) window.localStorage.setItem(ONBOARDING_COMPLETE_KEY, '1');
    else window.localStorage.removeItem(ONBOARDING_COMPLETE_KEY);
  } catch {
    // 存储被禁用时退回当前会话状态，不阻止用户继续操作。
  }
}

export type OnboardingWorkspaceState = {
  path: string;
  status: 'idle' | 'checking' | 'ready' | 'error';
  reason: WorkspaceCheckReason | undefined;
  message: string | undefined;
};

export type OnboardingModelDraft = {
  provider: ModelProvider;
  apiKey: string;
  baseUrl: string;
  modelId: string;
  endpointId: string;
};

export type OnboardingTargetDraft = {
  executable: string;
  gameProfilePath: string;
};

export type OnboardingSaveResult = { ok: true } | { ok: false; message: string };

export type OnboardingSaveRequest = {
  path: OnboardingPath;
  config: Record<string, unknown> | null;
  errors: RuntimeConfigErrors;
  apiKey: string | undefined;
  workspacePath: string | undefined;
};

export function onboardingModelFromRuntime(
  runtime: RuntimeConfigGetResponse | undefined,
): OnboardingModelDraft {
  const draft = runtimeConfigDraft(runtime?.config ?? null);
  return {
    provider: draft.modelProvider,
    apiKey: '',
    baseUrl: draft.modelBaseUrl,
    modelId: draft.modelId,
    endpointId: draft.modelEndpointId,
  };
}

export function onboardingTargetFromRuntime(
  runtime: RuntimeConfigGetResponse | undefined,
): OnboardingTargetDraft {
  const draft = runtimeConfigDraft(runtime?.config ?? null);
  return {
    executable: draft.executable,
    gameProfilePath: draft.gameProfilePath,
  };
}

export function hasOnboardingCredential(
  credential: CredentialStatus | undefined,
  apiKey: string,
): boolean {
  if (apiKey.trim().length > 0) return true;
  if (credential === undefined) return false;
  return (
    credential.envDetected ||
    credential.secretsDetected ||
    (credential.keyFile !== undefined && credential.keyFile.trim().length > 0)
  );
}

export function onboardingModelReady(
  credential: CredentialStatus | undefined,
  model: OnboardingModelDraft,
): boolean {
  if (!hasOnboardingCredential(credential, model.apiKey)) return false;
  if (model.provider === 'custom') {
    return /^https?:\/\/\S+$/i.test(model.baseUrl.trim());
  }
  return true;
}

export function onboardingTargetReady(
  path: OnboardingPath,
  target: OnboardingTargetDraft,
  workspace: OnboardingWorkspaceState,
): boolean {
  if (path === 'window') {
    return target.executable.trim().length > 0 && target.gameProfilePath.trim().length > 0;
  }
  return workspace.status === 'ready' && workspace.path.trim().length > 0;
}

export function onboardingWindowReady(
  path: OnboardingPath,
  capability: CapabilitySnapshot | undefined,
  probing: boolean,
): boolean {
  if (path === 'work') return true;
  return (
    !probing &&
    capability?.binding !== undefined &&
    capability.probe?.status === 'verified'
  );
}

export function onboardingCanFinish(args: {
  path: OnboardingPath;
  credential: CredentialStatus | undefined;
  model: OnboardingModelDraft;
  target: OnboardingTargetDraft;
  workspace: OnboardingWorkspaceState;
  capability: CapabilitySnapshot | undefined;
  probing: boolean;
}): boolean {
  return (
    onboardingModelReady(args.credential, args.model) &&
    onboardingTargetReady(args.path, args.target, args.workspace) &&
    onboardingWindowReady(args.path, args.capability, args.probing)
  );
}

/**
 * 合并向导字段到现有运行配置并走同一套表单校验。
 * 未在向导出现的识别器、断言、预算等高级字段原样保留，不凭空编造。
 */
export function buildOnboardingRuntimeConfig(
  existing: Record<string, unknown> | null,
  path: OnboardingPath,
  model: OnboardingModelDraft,
  target: OnboardingTargetDraft,
): { config: Record<string, unknown> | null; errors: RuntimeConfigErrors } {
  const draft = runtimeConfigDraft(existing);
  return validateRuntimeConfigDraft({
    ...draft,
    ...(path === 'window'
      ? {
          executable: target.executable.trim(),
          gameProfilePath: target.gameProfilePath.trim(),
        }
      : {}),
    modelProvider: model.provider,
    modelBaseUrl: model.provider === 'custom' ? model.baseUrl.trim() : '',
    modelId: model.modelId.trim(),
    modelEndpointId: model.endpointId.trim(),
  });
}
