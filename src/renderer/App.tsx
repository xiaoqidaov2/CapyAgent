import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  ActivitySummary,
  AssetSummary,
  AssetVersionSummary,
  CandidateView,
  CapabilityEvent,
  CapabilitySnapshot,
  GoalAcceptance,
  PublishedRef,
  PolicyView,
  RecordStatusResponse,
  RecordStopResponse,
  RunSnapshot,
  RunEvidence,
  RuntimeConfigGetResponse,
  RuntimeConfigSaveResponse,
  ModelChoiceView,
  ModelDiscoverRequest,
  ModelDiscoverResponse,
  ModelSaveRequest,
  ModelSaveResponse,
  ModelStageResponse,
  ScheduleSummary,
  LogFileSummary,
  LogReadResponse,
  SessionSummary,
  SessionView,
  WorkspaceCheckReason,
  WorkspaceCheckResponse,
  WorkspaceChooseResponse,
} from '../contracts/ipc.js';
import { type RunMode, terminalStateSchema } from '../contracts/common.js';
import type { MemoryFact } from '../contracts/memory.js';
import type { EffectDecision, PolicyMode } from '../contracts/effect.js';
import { V4_ICONS } from './brand-logo.js';
import { Badge, BrandMark, Button, StatusDot } from './components/ui.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './components/ui/dialog.js';
import { Conversation, roundOfSession, sessionHeading } from './components/Conversation.js';
import type { GuiActions } from './components/actions.js';
import {
  EditCandidateDialog,
  PublishDialog,
  InterruptDialog,
  RejectDialog,
} from './components/Dialogs.js';
import { type ScheduleDraft } from './components/ScheduleSection.js';
import {
  AssetSheet,
  type AssetLibraryKind,
  type AssetLoadError,
} from './components/AssetSheet.js';
import { Composer } from './components/Composer.js';
import { DataPage } from './components/DataPage.js';
import { Dock } from './components/Dock.js';
import { HomePage, type HomeView } from './components/HomePage.js';
import { MemorySheet } from './components/MemorySheet.js';
import { ModelPage } from './components/ModelPage.js';
import { PlanCard } from './components/PlanCard.js';
import { LeftRail, type RailEntry } from './components/LeftRail.js';
import { LogsSheet, LogsView, type LogsError } from './components/LogsSheet.js';
import { ProviderSetupDialog } from './components/ProviderSetupDialog.js';
import { RecordingBar } from './components/RecordingBar.js';
import { RightRail } from './components/RightRail.js';
import {
  SettingsPanel,
  type SettingsPane,
} from './components/SettingsPanel.js';
import { WorkflowPicker } from './components/WorkflowPicker.js';
import { WindowPicker } from './components/WindowPicker.js';
import { WorkspacePicker } from './components/WorkspacePicker.js';
import { errorText, fill, T } from './i18n/zh-CN.js';
import { formatClock } from './format.js';
import { intentForComposerKey } from './state/keyboard.js';
import { readDeveloperMode, writeDeveloperMode } from './state/developer-mode.js';
import { loadInitialState, loadingResource, loadResource, type Snapshots } from './state/initial-load.js';
import {
  IDLE_RECORDING,
  recordingAfterAcceptance,
  recordingFailure,
  recordingFromStatus,
  recordingStopped,
  type RecordingState,
} from './state/recording.js';
import {
  buildGoalSubmitRequest,
  type WorkflowChoice,
} from './state/rerun-workflows.js';
import {
  collectWorkflowList,
  loadWorkflowVersionResults,
  readWorkflowVersions,
  type UnknownWorkflow,
  type WorkflowVersionsOutcome,
  type WorkflowVersionsResults,
} from './state/workflow-list.js';
import { windowCapabilities, type WindowPickerError } from './state/window-picker.js';
import {
  authorizationCardOf,
  dangerStepsOf,
} from './state/gui-reducer.js';
import type { AppAction } from './state/app-reducer.js';
import type { Plan, PlanEvent } from '../contracts/plan.js';
import type { PluginServerListing, ServerSpecInput } from '../contracts/plugin.js';
import { revealCard } from './state/card-navigation.js';
import {
  discoveryErrorLabel,
  isPendingModelRevision,
  sameModelScope,
  savedModelScope,
  setPendingModelRevision,
  type ModelCatalog,
  type ModelProbeCheck,
  type ModelProviderScope,
  type ModelReadResult,
  type SetupResult,
  writeOnboardingComplete,
} from './state/onboarding.js';
import { configuredModelFacts } from './state/runtime-config.js';
import { layoutForWidth, type LayoutBreakpoint } from './state/responsive.js';
import { readSavedPage, writeSavedPage, type AppPage } from './state/pages.js';
import { useGuiStore } from './state/gui-store.js';
import { deriveRunCard, latestRunIdOf, runCardStatus, type RunCardView } from './state/stores.js';

/**
 * 三栏壳（设计规范 §3）：左栏会话与 Workflow、中栏对话流与输入、右栏状态与用量。
 *
 * 所有事实经 preload 的 `window.capyagent` 进来；组件不直接发请求，动作集中在 `actions`。
 * 静态渲染测试只挂初始状态（`App` 的副作用在浏览器里才跑）。
 */

function initialSnapshot(): Snapshots {
  return { capability: undefined, schedules: [], activity: undefined };
}

/** 探测在后台跑；没有事件时用有界轮询收尾（失败只写 lastError，不发事件）。 */
const PROBE_POLL_INTERVAL_MS = 1500;
const PROBE_POLL_LIMIT_MS = 90_000;
/** 快照里已经有错误且没有别的变化：超过这个时间就停止「探测中」，避免无限转圈。 */
const PROBE_ERROR_GRACE_MS = 5000;

type TargetDialogState = {
  open: boolean;
  error: WindowPickerError | undefined;
  probing: boolean;
};

const INITIAL_TARGET_DIALOG: TargetDialogState = {
  open: false,
  error: undefined,
  probing: false,
};

/**
 * 复跑选择器：列表、选中项与读取失败原因都留在界面，提交前可刷新。
 * `unknown` 是单条 `asset:versions` 失败、状态未验证的 Workflow（Issue #66），
 * 与整体读取失败分开，绝不以摘要旧状态补成已发布。
 */
type WorkflowListState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly choices: readonly WorkflowChoice[];
  readonly unknown: readonly UnknownWorkflow[];
  readonly error: { readonly code: string; readonly message: string } | undefined;
};

const INITIAL_WORKFLOWS: WorkflowListState = {
  status: 'idle',
  choices: [],
  unknown: [],
  error: undefined,
};

/** 自动化库：按 Workflow / Skill 读取资产，版本只在右侧详情层加载。 */
type AssetSheetState = {
  readonly kind: AssetLibraryKind;
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly assets: readonly AssetSummary[];
  readonly error: AssetLoadError | undefined;
  readonly selectedAssetId: string | undefined;
  readonly versionsAssetId: string | undefined;
  readonly versionsStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly versions: readonly AssetVersionSummary[];
  readonly versionsError: AssetLoadError | undefined;
};

const INITIAL_ASSET_SHEET: AssetSheetState = {
  kind: 'workflow',
  status: 'idle',
  assets: [],
  error: undefined,
  selectedAssetId: undefined,
  versionsAssetId: undefined,
  versionsStatus: 'idle',
  versions: [],
  versionsError: undefined,
};

/** 日志 Sheet：列表与正文分开加载；只读，没有清空动作。 */
type LogsSheetState = {
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly files: readonly LogFileSummary[];
  readonly listError: LogsError | undefined;
  readonly selectedId: string | undefined;
  readonly readStatus: 'idle' | 'loading' | 'ready' | 'error';
  readonly read: LogReadResponse | undefined;
  readonly readError: LogsError | undefined;
};

const INITIAL_LOGS_SHEET: LogsSheetState = {
  status: 'idle',
  files: [],
  listError: undefined,
  selectedId: undefined,
  readStatus: 'idle',
  read: undefined,
  readError: undefined,
};

type SheetKind = 'assets' | 'versions' | 'logs' | 'memory';

function MemoryDirectory({ onClose }: { onClose: () => void }): ReactNode {
  const [resource, setResource] = useState(loadingResource<MemoryFact[]>);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let closed = false;
    void loadResource<MemoryFact[]>(window.capyagent, 'capyagent:memory:list', {}).then((next) => {
      if (!closed) setResource(next);
    });
    return () => { closed = true; };
  }, [attempt]);
  const error = resource.error;
  return (
    <MemorySheet
      readOnly
      facts={resource.data ?? []}
      status={resource.status}
      {...(error ? { error: { code: error.code, message: errorText(error.code) ?? error.code } } : {})}
      onReload={() => { setResource(loadingResource()); setAttempt((current) => current + 1); }}
      onClose={onClose}
    />
  );
}

const WORKSPACE_KEY = 'capyagent.workspace';

type WorkspaceState = {
  path: string;
  status: 'idle' | 'checking' | 'ready' | 'error';
  reason: WorkspaceCheckReason | undefined;
  message: string | undefined;
};

function savedWorkspacePath(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(WORKSPACE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function App(): ReactNode {
  const state = useGuiStore((store) => store.app);
  const dispatch = useGuiStore((store) => store.dispatch);
  const [layout, setLayout] = useState<LayoutBreakpoint>(() =>
    typeof window === 'undefined' ? 'wide' : layoutForWidth(window.innerWidth),
  );
  const [leftOpen, setLeftOpen] = useState(
    () =>
      typeof window === 'undefined' || layoutForWidth(window.innerWidth) !== 'narrow',
  );
  const [page, setPage] = useState<AppPage>(() => readSavedPage());
  const [homeView, setHomeView] = useState<HomeView>('status');
  const [setup, setSetup] = useState<{ address: string | undefined }>();
  const [switchRequest, setSwitchRequest] = useState<ModelProbeCheck>();
  const [modelSwitching, setModelSwitching] = useState(false);
  const [sending, setSending] = useState(false);
  const [workWindow, setWorkWindow] = useState<{ sessionId: string; capability: CapabilitySnapshot }>();
  const [modelSwitchError, setModelSwitchError] = useState<string | undefined>(undefined);
  const flowRef = useRef<HTMLDivElement | null>(null);
  const previousLayout = useRef<LayoutBreakpoint | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<Snapshots>(initialSnapshot);
  const [activityError, setActivityError] = useState<string>();
  const [refreshingData, setRefreshingData] = useState(false);
  const activityRead = useRef(0);
  const scheduleRead = useRef(0);
  /** 已在途的 checkpoint 重建；按钮禁用之外再加一道去重，绝不重复发 resume。 */
  const rebuilds = useRef<Set<string>>(new Set());
  const [selectedMode, setMode] = useState<RunMode | undefined>(undefined);
  const [planMode, setPlanMode] = useState(false);
  const [activePlan, setActivePlan] = useState<Plan | undefined>(undefined);
  const [planEvents, setPlanEvents] = useState<readonly PlanEvent[]>([]);
  const [planBusy, setPlanBusy] = useState(false);
  const [plugins, setPlugins] = useState<readonly PluginServerListing[] | undefined>(undefined);
  const [pluginsError, setPluginsError] = useState<string | undefined>(undefined);
  const [pluginsBusy, setPluginsBusy] = useState(false);
  const workspaceRevision = useRef(0);
  const [workspace, setWorkspace] = useState<WorkspaceState>(() => ({
    path: savedWorkspacePath(),
    status: 'idle',
    reason: undefined,
    message: undefined,
  }));
  const workReady = workspace.path.trim() === '' || workspace.status === 'ready';
  const [recording, setRecording] = useState<RecordingState>(IDLE_RECORDING);
  const [workflows, setWorkflows] = useState<WorkflowListState>(INITIAL_WORKFLOWS);
  /** 正在重试版本状态的条目；同一时间只保留一次在途请求。 */
  const [retryingWorkflows, setRetryingWorkflows] = useState<readonly string[]>([]);
  /** 最近一次成功列出的资产与逐条版本结果；单条重试只合并这一条。 */
  const workflowLoad = useRef<
    { readonly assets: readonly AssetSummary[]; readonly results: WorkflowVersionsResults } | undefined
  >(undefined);
  const [selectedWorkflow, setSelectedWorkflow] = useState<WorkflowChoice | undefined>(undefined);
  const [railQuery, setRailQuery] = useState('');
  const [sheet, setSheet] = useState<SheetKind | undefined>(undefined);
  const [assetSheet, setAssetSheet] = useState<AssetSheetState>(INITIAL_ASSET_SHEET);
  const [logsSheet, setLogsSheet] = useState<LogsSheetState>(INITIAL_LOGS_SHEET);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | undefined>(undefined);
  const [settingsPane, setSettingsPane] = useState<SettingsPane | undefined>(undefined);
  const [developerMode, setDeveloperMode] = useState(() => readDeveloperMode());
  const [policy, setPolicy] = useState<PolicyView | undefined>(undefined);
  const [policyError, setPolicyError] = useState<string | undefined>(undefined);
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfigGetResponse | undefined>(undefined);
  const [runtimeConfigLoadError, setRuntimeConfigLoadError] = useState<string | undefined>(undefined);
  const [runtimeConfigBusy, setRuntimeConfigBusy] = useState(false);
  const [runtimeConfigSaveError, setRuntimeConfigSaveError] = useState<string | undefined>(undefined);
  const [runtimeConfigSaved, setRuntimeConfigSaved] = useState<RuntimeConfigSaveResponse | undefined>(
    undefined,
  );
  /** 正在验证并发布的候选；对话框据此禁用确认并显示取消验证。 */
  const [publishingId, setPublishingId] = useState<string | undefined>(undefined);
  const [openConfigError, setOpenConfigError] = useState<string | undefined>(undefined);

  const changePage = useCallback((next: AppPage): void => {
    setPage(next);
    writeSavedPage(next);
    if (next !== 'chat') setLeftOpen(false);
  }, []);

  const bridge = typeof window === 'undefined' ? undefined : window.capyagent;
  const [targetDialog, setTargetDialog] = useState<TargetDialogState>(INITIAL_TARGET_DIALOG);
  const [stagedModelScope, setStagedModelScope] = useState<ModelProviderScope | undefined>(undefined);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | undefined>(undefined);
  const [modelProbe, setModelProbe] = useState<ModelProbeCheck | undefined>(undefined);
  const modelRevision = useRef(0);
  const runtimeRead = useRef(0);
  const catalogRequest = useRef<ModelCatalog | undefined>(undefined);
  const verificationRequest = useRef<ModelProbeCheck | undefined>(undefined);
  const savedProviderScope = useMemo(
    () => stagedModelScope === undefined ? savedModelScope(runtimeConfig) : undefined,
    [runtimeConfig, stagedModelScope],
  );
  const providerScope = stagedModelScope ?? savedProviderScope;
  const demoRuntimeConfig = runtimeConfig?.path === 'demo/gui-runtime.json';
  const session = state.gui.session.sessions.find(
    (entry) => entry.sessionId === state.gui.session.currentSessionId,
  );
  const mode = selectedMode ?? (session?.mode === 'work' || snapshot.capability?.binding === undefined ? 'work' : 'explore');
  const windowError: WindowPickerError | undefined = mode === 'work' ? undefined : targetDialog.error ??
    (snapshot.capability?.lastError?.code === 'DEVICE_WINDOW_LOST'
      ? { kind: 'lost', code: snapshot.capability.lastError.code }
      : undefined);
  const currentCapability = mode === 'work'
    ? workWindow && workWindow.sessionId === session?.sessionId ? workWindow.capability : undefined
    : windowError?.kind === 'lost' ? undefined : snapshot.capability;
  const windowBinding = currentCapability?.binding;
  const probeBaseline = useRef<string | undefined>(undefined);
  const probeErrorBaseline = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = (): void => setLayout(layoutForWidth(window.innerWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 窄于 1200px 默认收成 48px 图标条/抽屉；跨断点时关闭自动展开，宽屏恢复默认展开。
  useEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = layout;
    if (previous === undefined) {
      if (layout !== 'wide') dispatch({ kind: 'rightRailCollapsed', collapsed: true });
      return;
    }
    if (layout === previous) return;
    dispatch({ kind: 'rightRailCollapsed', collapsed: layout !== 'wide' });
    if (layout === 'narrow') setLeftOpen(false);
    else if (previous === 'narrow') setLeftOpen(true);
  }, [layout, dispatch]);

  const refreshCapability = useCallback(async (): Promise<CapabilitySnapshot | undefined> => {
    if (bridge === undefined) return undefined;
    const got = await bridge.invoke('capyagent:capability:get', {});
    if (!got.ok) return undefined;
    const next = got.data as CapabilitySnapshot;
    setSnapshot((previous) => ({ ...previous, capability: next }));
    return next;
  }, [bridge]);

  const readModels = useCallback(async (request: ModelDiscoverRequest): Promise<ModelReadResult> => {
    if (bridge === undefined) return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    try {
      const response = await bridge.invoke('capyagent:model:discover', request);
      if (!response.ok) {
        if (response.code === 'STORE_VERSION_NOT_FOUND') {
          return { ok: false, message: T.runtimeConfig.staleRevision, stale: true };
        }
        return { ok: false, message: fill(T.onboarding.discover.retryFailed, { code: response.code }) };
      }
      const data = response.data as ModelDiscoverResponse;
      if (data.revision !== request.revision || data.errorCode === 'credential_stale') {
        return { ok: false, message: T.runtimeConfig.staleRevision, stale: true };
      }
      return { ok: true, data };
    } catch {
      return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    }
  }, [bridge]);

  const discoverCatalog = useCallback(async (
    scope: ModelProviderScope,
    options?: { readonly credentialId?: string },
  ): Promise<void> => {
    const cached = catalogRequest.current;
    if (cached && sameModelScope(cached.scope, scope) &&
        (!cached.result || (cached.result.ok && cached.result.data.status === 'ok'))) return;
    const pending: ModelCatalog = { scope };
    catalogRequest.current = pending;
    setModelCatalog(pending);
    const result = await readModels({
      ...scope,
      ...(options?.credentialId === undefined ? {} : { credentialId: options.credentialId }),
    });
    if (catalogRequest.current === pending && modelRevision.current === scope.revision) {
      catalogRequest.current = { scope, result };
      setModelCatalog(catalogRequest.current);
    }
  }, [readModels]);

  const applyRuntimeConfig = useCallback((next: RuntimeConfigGetResponse): void => {
    const revision = next.modelRevision ?? 0;
    if (revision < modelRevision.current) return;
    modelRevision.current = revision;
    setRuntimeConfig(next);
    setRuntimeConfigLoadError(undefined);
    const scope = savedModelScope(next);
    const pending = isPendingModelRevision(revision);
    setStagedModelScope((staged) => staged?.revision === revision ? staged : pending ? scope : undefined);
    if (scope !== undefined) void discoverCatalog(scope);
  }, [discoverCatalog]);

  const refreshRuntimeConfig = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    const request = ++runtimeRead.current;
    try {
      const got = await bridge.invoke('capyagent:runtime-config:get', {});
      if (runtimeRead.current !== request) return;
      if (!got.ok) {
        setRuntimeConfigLoadError(fill(T.runtimeConfig.loadFailed, { message: errorText(got.code) ?? got.code }));
        return;
      }
      applyRuntimeConfig(got.data as RuntimeConfigGetResponse);
    } catch {
      if (runtimeRead.current === request) {
        setRuntimeConfigLoadError(T.runtimeConfig.model.discoverUnavailable);
      }
    }
  }, [applyRuntimeConfig, bridge]);

  /** 工作区校验：主进程按运行期同一套围栏回答；失败是数据，不是异常。 */
  const checkWorkspace = useCallback(
    async (raw: string): Promise<void> => {
      if (bridge === undefined) return;
      const revision = ++workspaceRevision.current;
      const value = raw.trim();
      if (value.length === 0) {
        setWorkspace({
          path: raw,
          status: 'idle',
          reason: undefined,
          message: undefined,
        });
        return;
      }
      setWorkspace({ path: raw, status: 'checking', reason: undefined, message: undefined });
      const result = await bridge.invoke('capyagent:workspace:check', { path: value });
      if (revision !== workspaceRevision.current) return;
      if (!result.ok) {
        setWorkspace({
          path: raw,
          status: 'error',
          reason: undefined,
          message: result.message,
        });
        return;
      }
      const checked = result.data as WorkspaceCheckResponse;
      if (checked.ok && checked.path !== undefined) {
        setWorkspace({ path: checked.path, status: 'ready', reason: undefined, message: undefined });
        try {
          window.localStorage.setItem(WORKSPACE_KEY, checked.path);
        } catch {
          // Storage can be disabled; the in-memory path still works this session.
        }
        return;
      }
      setWorkspace({
        path: raw,
        status: 'error',
        reason: checked.reason,
        message: undefined,
      });
    },
    [bridge],
  );

  const chooseWorkspace = useCallback((): void => {
    if (bridge === undefined) return;
    void (async () => {
      const chosen = await bridge.invoke('capyagent:workspace:choose', {});
      if (!chosen.ok) {
        dispatch({
          kind: 'notice',
          severity: 'error',
          text: fill(T.notice.submitFailedWithCode, {
            code: chosen.code,
            message: chosen.message,
          }),
        });
        return;
      }
      const picked = chosen.data as WorkspaceChooseResponse;
      if (picked.path !== undefined) await checkWorkspace(picked.path);
    })();
  }, [bridge, checkWorkspace, dispatch]);

  // Only the saved folder is checked on mount; later edits check on blur or submit.
  useEffect(() => {
    const saved = savedWorkspacePath();
    if (saved.length > 0) void checkWorkspace(saved);
  }, [checkWorkspace]);

  /** 单条 `asset:versions` 的失败转成数据；渲染层不抛异常、不静默吞错。 */
  const fetchWorkflowVersions = useCallback(
    async (assetId: string): Promise<WorkflowVersionsOutcome> => {
      if (bridge === undefined) {
        return {
          ok: false,
          error: { code: 'BRIDGE_UNAVAILABLE', message: T.rail.workflowBridgeUnavailable },
        };
      }
      const rows = await bridge.invoke('capyagent:asset:versions', { assetId });
      if (!rows.ok) {
        return { ok: false, error: { code: rows.code, message: rows.message } };
      }
      return { ok: true, versions: rows.data as AssetVersionSummary[] };
    },
    [bridge],
  );

  /** 复跑候选：先列 workflow，再用 `asset:versions` 逐条验证权威状态。 */
  const loadWorkflows = useCallback((): void => {
    if (bridge === undefined) return;
    setWorkflows({ status: 'loading', choices: [], unknown: [], error: undefined });
    void (async () => {
      const listed = await bridge.invoke('capyagent:asset:list', { kind: 'workflow' });
      if (!listed.ok) {
        workflowLoad.current = undefined;
        setWorkflows({
          status: 'error',
          choices: [],
          unknown: [],
          error: { code: listed.code, message: listed.message },
        });
        setSelectedWorkflow(undefined);
        return;
      }
      const assets = listed.data as AssetSummary[];
      const results = await loadWorkflowVersionResults(assets, fetchWorkflowVersions);
      workflowLoad.current = { assets, results };
      const next = collectWorkflowList(assets, results);
      setWorkflows({
        status: 'ready',
        choices: next.choices,
        unknown: next.unknown,
        error: undefined,
      });
      setSelectedWorkflow((previous) =>
        previous === undefined
          ? undefined
          : next.choices.find(
              (choice) =>
                choice.assetId === previous.assetId &&
                choice.version === previous.version &&
                choice.contentHash === previous.contentHash,
            ),
      );
    })();
  }, [bridge, fetchWorkflowVersions]);

  /** 单条重试：只重读该 Workflow 的版本行并合并；成功才恢复真实状态。 */
  const retryWorkflow = useCallback(
    (assetId: string): void => {
      const loaded = workflowLoad.current;
      if (loaded === undefined) {
        loadWorkflows();
        return;
      }
      if (retryingWorkflows.includes(assetId)) return;
      setRetryingWorkflows((previous) => [...previous, assetId]);
      void (async () => {
        const outcome = await readWorkflowVersions(assetId, fetchWorkflowVersions);
        setRetryingWorkflows((previous) => previous.filter((id) => id !== assetId));
        const current = workflowLoad.current;
        if (current === undefined || current.assets !== loaded.assets) return;
        const results: WorkflowVersionsResults = { ...current.results, [assetId]: outcome };
        workflowLoad.current = { assets: current.assets, results };
        const next = collectWorkflowList(current.assets, results);
        setWorkflows((previous) =>
          previous.status === 'ready'
            ? { ...previous, choices: next.choices, unknown: next.unknown }
            : previous,
        );
        setSelectedWorkflow((previous) =>
          previous === undefined
            ? undefined
            : next.choices.find(
                (choice) =>
                  choice.assetId === previous.assetId &&
                  choice.version === previous.version &&
                  choice.contentHash === previous.contentHash,
              ),
        );
      })();
    },
    [fetchWorkflowVersions, loadWorkflows, retryingWorkflows],
  );

  useEffect(() => {
    loadWorkflows();
  }, [loadWorkflows]);

  const changeMode = useCallback(
    (next: RunMode): void => {
      setMode(next);
      if (next === 'rerun' && workflows.status !== 'ready') loadWorkflows();
      if (next === 'work' && workspace.path.trim().length > 0 && workspace.status !== 'ready') {
        void checkWorkspace(workspace.path);
      }
    },
    [checkWorkspace, loadWorkflows, workflows.status, workspace.path, workspace.status],
  );

  /** 左栏点击 Workflow：进入复跑模式并选中该已发布版本，不重新拉列表。 */
  const chooseWorkflow = useCallback((choice: WorkflowChoice): void => {
    setMode('rerun');
    setSelectedWorkflow(choice);
  }, []);

  // 页面重开/刷新：主进程还记着的活跃录制要恢复成可停止的控制条。
  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    void (async () => {
      const status = await bridge.invoke('capyagent:record:status', {});
      if (cancelled || !status.ok) return;
      const next = recordingFromStatus(status.data as RecordStatusResponse);
      if (next.status !== 'active') return;
      setRecording(next);
      setMode((previous) => previous ?? 'record');
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const refreshPolicy = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    const result = await bridge.invoke('capyagent:policy:get', {});
    if (!result.ok) {
      setPolicyError(errorText(result.code) ?? result.message);
      return;
    }
    setPolicy(result.data as PolicyView);
    setPolicyError(undefined);
  }, [bridge]);

  const refreshPlugins = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    setPluginsBusy(true);
    try {
      const result = await bridge.invoke('capyagent:plugin:list', {});
      if (!result.ok) {
        setPluginsError(result.message);
        return;
      }
      setPlugins(result.data as readonly PluginServerListing[]);
      setPluginsError(undefined);
    } finally {
      setPluginsBusy(false);
    }
  }, [bridge]);

  const setPluginEnabled = useCallback(
    async (serverId: string, enabled: boolean): Promise<void> => {
      if (bridge === undefined) return;
      setPluginsBusy(true);
      try {
        const result = await bridge.invoke(
          enabled ? 'capyagent:plugin:enable' : 'capyagent:plugin:disable',
          { serverId },
        );
        if (!result.ok) {
          setPluginsError(result.message);
          return;
        }
        setPluginsError(undefined);
      } finally {
        setPluginsBusy(false);
      }
      await refreshPlugins();
    },
    [bridge, refreshPlugins],
  );

  const removePlugin = useCallback(
    async (serverId: string): Promise<void> => {
      if (bridge === undefined) return;
      setPluginsBusy(true);
      try {
        const result = await bridge.invoke('capyagent:plugin:remove', { serverId });
        if (!result.ok) {
          setPluginsError(result.message);
          return;
        }
        setPluginsError(undefined);
      } finally {
        setPluginsBusy(false);
      }
      await refreshPlugins();
    },
    [bridge, refreshPlugins],
  );

  const openSettings = useCallback(
    (pane: SettingsPane): void => {
      setSettingsPane(pane);
      setPolicy(undefined);
      setPolicyError(undefined);
      setRuntimeConfigSaveError(undefined);
      setRuntimeConfigSaved(undefined);
      setOpenConfigError(undefined);
      void refreshRuntimeConfig();
      void refreshPolicy();
      void refreshPlugins();
    },
    [refreshPolicy, refreshPlugins, refreshRuntimeConfig],
  );

  const closeSettings = useCallback((): void => {
    setSettingsPane(undefined);
  }, []);
  const registerPlugin = useCallback(
    (spec: ServerSpecInput) => {
      if (bridge === undefined) return;
      setPluginsBusy(true);
      setPluginsError(undefined);
      void (async () => {
        const result = await bridge.invoke('capyagent:plugin:register', spec);
        if (!result.ok) {
          setPluginsError(result.message);
          setPluginsBusy(false);
          return;
        }
        await refreshPlugins();
      })();
    },
    [bridge, refreshPlugins],
  );

  const changeDeveloperMode = useCallback((enabled: boolean): void => {
    writeDeveloperMode(enabled);
    setDeveloperMode(enabled);
  }, []);

  const changePolicyMode = useCallback(
    (mode: PolicyMode): void => {
      if (bridge === undefined) return;
      void bridge.invoke('capyagent:policy:setMode', { mode }).then((result) => {
        if (!result.ok) {
          setPolicyError(errorText(result.code) ?? result.message);
          return;
        }
        setPolicy(result.data as PolicyView);
        setPolicyError(undefined);
      });
    },
    [bridge],
  );

  const togglePolicyRule = useCallback(
    (ruleId: string, disabled: boolean): void => {
      if (bridge === undefined) return;
      void bridge.invoke('capyagent:policy:toggleRule', { ruleId, disabled }).then((result) => {
        if (!result.ok) {
          setPolicyError(errorText(result.code) ?? result.message);
          return;
        }
        setPolicy(result.data as PolicyView);
        setPolicyError(undefined);
      });
    },
    [bridge],
  );

  const deletePolicyRule = useCallback(
    (ruleId: string): void => {
      if (bridge === undefined) return;
      void bridge.invoke('capyagent:policy:deleteRule', { ruleId }).then((result) => {
        if (!result.ok) {
          setPolicyError(errorText(result.code) ?? result.message);
          return;
        }
        setPolicy(result.data as PolicyView);
        setPolicyError(undefined);
      });
    },
    [bridge],
  );

  const revokeAllPolicyRules = useCallback((): void => {
    if (bridge === undefined) return;
    void bridge.invoke('capyagent:policy:revokeAll', {}).then((result) => {
      if (!result.ok) {
        setPolicyError(errorText(result.code) ?? result.message);
        return;
      }
      setPolicy(result.data as PolicyView);
      setPolicyError(undefined);
    });
  }, [bridge]);

  const choosePath = useCallback(
    async (kind: 'file' | 'directory', title: string): Promise<string | undefined> => {
      if (bridge === undefined) return undefined;
      const chosen = await bridge.invoke('capyagent:path:choose', { kind, title });
      if (!chosen.ok) {
        dispatch({
          kind: 'notice',
          severity: 'error',
          text: fill(T.notice.submitFailedWithCode, {
            code: chosen.code,
            message: chosen.message,
          }),
        });
        return undefined;
      }
      return (chosen.data as WorkspaceChooseResponse).path;
    },
    [bridge, dispatch],
  );

  const openRuntimeConfigFile = useCallback((): void => {
    if (bridge === undefined) return;
    setOpenConfigError(undefined);
    void (async () => {
      const opened = await bridge.invoke('capyagent:runtime-config:open', {});
      if (opened.ok) return;
      setOpenConfigError(
        fill(T.settingsSheet.general.openConfigFailed, {
          message: errorText(opened.code) ?? opened.message,
        }),
      );
    })();
  }, [bridge]);

  const persistRuntimeConfig = useCallback(
    async (config: Record<string, unknown>): Promise<
      { ok: true; data: RuntimeConfigSaveResponse } | { ok: false; message: string }
    > => {
      if (bridge === undefined) {
        return { ok: false, message: T.rail.workflowBridgeUnavailable };
      }
      const saved = await bridge.invoke('capyagent:runtime-config:save', { config });
      if (!saved.ok) {
        if (saved.detail !== undefined) {
          return {
            ok: false,
            message: fill(T.runtimeConfig.fieldRejected, { field: saved.detail }),
          };
        }
        if (saved.code === 'CONTRACT_PARAM_INVALID') {
          return { ok: false, message: T.runtimeConfig.saveRejected };
        }
        return {
          ok: false,
          message: fill(T.runtimeConfig.saveFailed, {
            code: saved.code,
            message: errorText(saved.code) ?? saved.message,
          }),
        };
      }
      await refreshRuntimeConfig();
      return { ok: true, data: saved.data as RuntimeConfigSaveResponse };
    },
    [bridge, refreshRuntimeConfig],
  );

  const submitRuntimeConfig = useCallback(
    (config: Record<string, unknown>): void => {
      setRuntimeConfigBusy(true);
      setRuntimeConfigSaveError(undefined);
      setRuntimeConfigSaved(undefined);
      void persistRuntimeConfig(config)
        .then((result) => {
          if (result.ok) setRuntimeConfigSaved(result.data);
          else setRuntimeConfigSaveError(result.message);
        })
        .finally(() => setRuntimeConfigBusy(false));
    },
    [persistRuntimeConfig],
  );

  const openOnboarding = useCallback((address?: string): void => {
    setSettingsPane(undefined);
    setSetup({ address });
  }, []);

  const completeOnboarding = (): void => {
    writeOnboardingComplete(true);
    setSetup(undefined);
    changePage('chat');
  };

  const connectModelProvider = async (baseUrl: string, apiKey: string): Promise<SetupResult> => {
    if (bridge === undefined) return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    if (apiKey.length === 0) {
      if (providerScope?.baseUrl !== baseUrl) return { ok: false, message: T.onboarding.key.keyError };
      await discoverCatalog(providerScope);
      return { ok: true };
    }
    try {
      const stage = await bridge.invoke('capyagent:model:stage', {
        apiKey,
        baseUrl,
        revision: modelRevision.current,
      });
      if (!stage.ok) {
        if (stage.code === 'STORE_VERSION_NOT_FOUND') {
          return { ok: false, message: T.runtimeConfig.staleRevision, stale: true };
        }
        return { ok: false, message: fill(T.onboarding.key.connectFailed, { code: stage.code }) };
      }
      const staged = stage.data as ModelStageResponse;
      const scope = { baseUrl, revision: staged.revision };
      modelRevision.current = scope.revision;
      setPendingModelRevision(scope.revision);
      setStagedModelScope(scope);
      verificationRequest.current = undefined;
      setModelProbe(undefined);
      void discoverCatalog(scope, { credentialId: staged.credentialId });
      return { ok: true };
    } catch {
      return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    }
  };

  const probeModel = async (scope: ModelProviderScope, modelId: string): Promise<NonNullable<ModelProbeCheck['result']>> => {
    const response = await readModels({ ...scope, probe: true, probeModelId: modelId });
    if (!response.ok) return response;
    if (modelRevision.current !== scope.revision) return { ok: false, message: T.runtimeConfig.staleRevision, stale: true };
    const { probe, errorCode, models } = response.data;
    if (!probe?.ok || probe.modelId !== modelId) {
      return { ok: false, message: discoveryErrorLabel(probe?.errorCode ?? errorCode, T.discovery.errors.model_not_usable) };
    }
    const previous = sameModelScope(modelCatalog?.scope, scope) && modelCatalog?.result?.ok
      ? modelCatalog.result.data.models.find((choice) => choice.id === modelId) : undefined;
    const choice = models.find((entry) => entry.id === modelId) ?? previous ?? configuredModelFacts({ id: modelId });
    const { requestId, at, imageInput, tools, reasoning, costEstimate } = probe;
    const model: ModelChoiceView = {
      ...choice,
      status: 'verified',
      verification: { ok: true, requestId, requestedModelId: modelId, at, imageInput, tools, reasoning, costEstimate },
      imageInput: imageInput.value === null ? choice.imageInput : imageInput,
      tools: tools.value === null ? choice.tools : tools,
    };
    setModelCatalog((catalog) => {
      if (!catalog || !sameModelScope(catalog.scope, scope)) return catalog;
      const data = catalog.result?.ok ? catalog.result.data : response.data;
      const choices = data.models.some((entry) => entry.id === modelId)
        ? data.models.map((entry) => entry.id === modelId ? model : entry)
        : [...data.models, model];
      return { scope, result: { ok: true, data: { ...data, models: choices } } };
    });
    return { ok: true, costUsd: costEstimate.costUsd, model };
  };

  const verifyModel = (scope: ModelProviderScope, modelId: string): void => {
    const pending: ModelProbeCheck = { scope, modelId };
    verificationRequest.current = pending;
    setModelProbe(pending);
    void probeModel(scope, modelId).then((result) => {
      if (verificationRequest.current === pending) setModelProbe({ ...pending, result });
    });
  };

  const saveModelSelection = async (request: ModelSaveRequest & ModelProviderScope): Promise<SetupResult> => {
    if (bridge === undefined) return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    try {
      const saved = await bridge.invoke('capyagent:model:save', request);
      if (!saved.ok) {
        if (saved.code === 'STORE_VERSION_NOT_FOUND') {
          return { ok: false, message: T.runtimeConfig.staleRevision, stale: true };
        }
        return { ok: false, message: fill(T.onboarding.saveFailed, { code: saved.code }) };
      }
      const receipt = saved.data as ModelSaveResponse;
      modelRevision.current = receipt.revision;
      setRuntimeConfig((previous) => previous === undefined ? previous : {
        ...previous,
        credential: receipt.credential,
        modelSettings: receipt.settings,
        modelRevision: receipt.revision,
      });
      // Saving the selection advances the revision, but does not change the catalog's credential or address.
      if (catalogRequest.current && sameModelScope(catalogRequest.current.scope, request)) {
        const savedScope = { baseUrl: request.baseUrl, revision: receipt.revision };
        catalogRequest.current = { ...catalogRequest.current, scope: savedScope };
        setModelCatalog((previous) => previous === undefined ? previous : { ...previous, scope: savedScope });
      }
      setPendingModelRevision(undefined);
      setStagedModelScope(undefined);
      verificationRequest.current = undefined;
      setModelProbe(undefined);
      return { ok: true };
    } catch {
      return { ok: false, message: T.runtimeConfig.model.discoverUnavailable };
    }
  };

  const closeSheet = useCallback((): void => setSheet(undefined), []);

  const openSession = useCallback(
    (sessionId: string): void => {
      if (bridge === undefined) return;
      void (async () => {
        const opened = await bridge.invoke('capyagent:session:open', { sessionId });
        if (!opened.ok) {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.rail.sessionOpenFailed, {
              code: opened.code,
              message: opened.message,
            }),
          });
          return;
        }
        dispatch({ kind: 'session', view: opened.data as SessionView });
      })();
    },
    [bridge],
  );

  /** 版本按资产单独加载；切换资产后迟到的响应不能覆盖当前选择。 */
  const loadAssetVersions = useCallback(
    (assetId: string): void => {
      if (bridge === undefined) return;
      setAssetSheet((previous) => ({
        ...previous,
        versionsAssetId: assetId,
        versionsStatus: 'loading',
        versions: [],
        versionsError: undefined,
      }));
      void (async () => {
        const rows = await bridge.invoke('capyagent:asset:versions', { assetId });
        setAssetSheet((previous) => {
          if (previous.versionsAssetId !== assetId) return previous;
          if (!rows.ok) {
            return {
              ...previous,
              versionsStatus: 'error',
              versions: [],
              versionsError: { code: rows.code, message: rows.message },
            };
          }
          return {
            ...previous,
            versionsStatus: 'ready',
            versions: rows.data as AssetVersionSummary[],
          };
        });
      })();
    },
    [bridge],
  );

  const selectAsset = useCallback(
    (assetId: string): void => {
      setAssetSheet((previous) => ({ ...previous, selectedAssetId: assetId }));
      loadAssetVersions(assetId);
    },
    [loadAssetVersions],
  );

  const loadAssetsForKind = useCallback(
    (kind: AssetLibraryKind, preferAssetId?: string): void => {
      if (bridge === undefined) return;
      setAssetSheet((previous) => ({
        ...previous,
        kind,
        status: 'loading',
        assets: [],
        error: undefined,
        selectedAssetId: undefined,
        versionsAssetId: undefined,
        versionsStatus: 'idle',
        versions: [],
        versionsError: undefined,
      }));
      void (async () => {
        const listed = await bridge.invoke('capyagent:asset:list', { kind });
        if (!listed.ok) {
          setAssetSheet((previous) =>
            previous.kind !== kind
              ? previous
              : {
                  ...previous,
                  status: 'error',
                  assets: [],
                  error: { code: listed.code, message: listed.message },
                  selectedAssetId: undefined,
                  versionsAssetId: undefined,
                  versionsStatus: 'idle',
                  versions: [],
                  versionsError: undefined,
                },
          );
          return;
        }
        const rows = listed.data as AssetSummary[];
        setAssetSheet((previous) =>
          previous.kind !== kind
            ? previous
            : {
                ...previous,
                status: 'ready',
                assets: rows,
                error: undefined,
              },
        );
        const chosen =
          preferAssetId !== undefined && rows.some((asset) => asset.assetId === preferAssetId)
            ? preferAssetId
            : rows[0]?.assetId;
        if (chosen === undefined) {
          setAssetSheet((previous) =>
            previous.kind !== kind
              ? previous
              : {
                  ...previous,
                  selectedAssetId: undefined,
                  versionsAssetId: undefined,
                  versionsStatus: 'idle',
                  versions: [],
                  versionsError: undefined,
                },
          );
          return;
        }
        setAssetSheet((previous) =>
          previous.kind !== kind ? previous : { ...previous, selectedAssetId: chosen },
        );
        loadAssetVersions(chosen);
      })();
    },
    [bridge, loadAssetVersions],
  );

  const refreshAssets = useCallback((): void => {
    loadAssetsForKind(assetSheet.kind, assetSheet.selectedAssetId);
  }, [assetSheet.kind, assetSheet.selectedAssetId, loadAssetsForKind]);

  const changeAssetKind = useCallback(
    (kind: AssetLibraryKind): void => {
      if (kind === assetSheet.kind && assetSheet.status !== 'error') return;
      loadAssetsForKind(kind);
    },
    [assetSheet.kind, assetSheet.status, loadAssetsForKind],
  );

  const readLogFile = useCallback(
    (fileId: string): void => {
      if (bridge === undefined) return;
      setLogsSheet((previous) => ({
        ...previous,
        selectedId: fileId,
        readStatus: 'loading',
        read: undefined,
        readError: undefined,
      }));
      void (async () => {
        const got = await bridge.invoke('capyagent:logs:read', { fileId, maxLines: 200 });
        setLogsSheet((previous) => {
          if (previous.selectedId !== fileId) return previous;
          if (!got.ok) {
            return {
              ...previous,
              readStatus: 'error',
              read: undefined,
              readError: { code: got.code, message: got.message },
            };
          }
          return {
            ...previous,
            readStatus: 'ready',
            read: got.data as LogReadResponse,
            readError: undefined,
          };
        });
      })();
    },
    [bridge],
  );

  const refreshLogs = useCallback((): void => {
    if (bridge === undefined) return;
    setLogsSheet((previous) => ({
      ...previous,
      status: 'loading',
      listError: undefined,
      readStatus: 'idle',
      read: undefined,
      readError: undefined,
    }));
    void (async () => {
      const got = await bridge.invoke('capyagent:logs:list', {});
      if (!got.ok) {
        setLogsSheet((previous) => ({
          ...previous,
          status: 'error',
          files: [],
          listError: { code: got.code, message: got.message },
          selectedId: undefined,
          readStatus: 'idle',
          read: undefined,
          readError: undefined,
        }));
        return;
      }
      const files = got.data as LogFileSummary[];
      setLogsSheet((previous) => ({
        ...previous,
        status: 'ready',
        files,
        listError: undefined,
      }));
      const first = files[0]?.fileId;
      if (first === undefined) {
        setLogsSheet((previous) => ({
          ...previous,
          selectedId: undefined,
          readStatus: 'idle',
          read: undefined,
        }));
        return;
      }
      readLogFile(first);
    })();
  }, [bridge, readLogFile]);

  useEffect(() => {
    if (page === 'home' && logsSheet.status === 'idle') refreshLogs();
  }, [page, logsSheet.status, refreshLogs]);

  const openRailEntry = useCallback(
    (entry: RailEntry | 'memory'): void => {
      if (layout === 'narrow') setLeftOpen(false);
      if (entry === 'memory') {
        setSheet(entry);
        return;
      }
      if (entry === 'assets' || entry === 'versions') {
        setSheet(entry);
        refreshAssets();
        return;
      }
      if (entry === 'settings') {
        openSettings('general');
        return;
      }
      setSheet('logs');
      refreshLogs();
    },
    [layout, openSettings, refreshAssets, refreshLogs],
  );

  const markProbeBaseline = useCallback((): void => {
    const capability = snapshot.capability;
    probeBaseline.current = capability?.probe?.decidedAt;
    probeErrorBaseline.current =
      capability?.lastError === undefined
        ? undefined
        : `${capability.lastError.code}|${capability.lastError.message}`;
  }, [snapshot.capability]);

  /** 运行卡「展开证据」：按需读 Trace，只拿工具结果摘要（完整内容留在 artifact）。 */
  const loadEvidence = useCallback(
    (runId: string): void => {
      if (bridge === undefined) return;
      dispatch({ kind: 'evidenceStart', runId });
      void (async () => {
        const result = await bridge.invoke('capyagent:run:evidence', { runId });
        if (!result.ok) {
          dispatch({ kind: 'evidenceFailed', runId, message: result.message });
          return;
        }
        dispatch({
          kind: 'evidence',
          runId,
          steps: (result.data as RunEvidence).steps,
        });
      })();
    },
    [bridge],
  );

  /** 运行结束后刷新左栏摘要（状态与时间）；合并式更新不会清掉当前会话。 */
  const refreshSessionList = useCallback((): void => {
    if (bridge === undefined) return;
    void (async () => {
      const listed = await bridge.invoke('capyagent:session:list', {});
      if (listed.ok) {
        dispatch({ kind: 'sessions', sessions: listed.data as SessionSummary[] });
      }
    })();
  }, [bridge]);

  useEffect(() => {
    if (bridge === undefined) return;
    let cancelled = false;
    void (async () => {
      const runtimeReadAtMount = runtimeRead.current;
      const activityAtMount = activityRead.current;
      const schedulesAtMount = scheduleRead.current;
      const loaded = await loadInitialState(bridge, {
        onResource: (key, resource) => {
          if (cancelled || key !== 'model' || runtimeRead.current !== runtimeReadAtMount) return;
          if (resource.data !== undefined) {
            applyRuntimeConfig(resource.data as RuntimeConfigGetResponse);
          } else if (resource.error !== undefined) {
            const { code } = resource.error;
            setRuntimeConfigLoadError(fill(T.runtimeConfig.loadFailed, { message: errorText(code) ?? code }));
          }
        },
      });
      if (loaded === undefined || cancelled) return;
      dispatch({ kind: 'sessions', sessions: [...loaded.sessions] });
      if (loaded.sessionView !== undefined) {
        dispatch({ kind: 'session', view: loaded.sessionView });
      }
      const initialActivity = activityRead.current === activityAtMount;
      const initialSchedules = scheduleRead.current === schedulesAtMount;
      setSnapshot((previous) => ({
        capability: loaded.snapshot.capability,
        activity: initialActivity ? loaded.snapshot.activity : previous.activity,
        schedules: initialSchedules ? loaded.snapshot.schedules : previous.schedules,
      }));
      if (initialActivity && loaded.resources?.activity.error) setActivityError(T.dataPage.activityFailed);
      if (initialSchedules && loaded.scheduleError !== undefined) {
        setScheduleError(
          fill(T.scheduleDialog.loadFailed, { message: loaded.scheduleError }),
        );
      }
      if (loaded.lastRunId !== undefined) {
        // 重连时从已应用的最后 seq 继续；没有快照起点才从 0 开始。渲染层仍按
        // seq 去重（applyRunEvent），重复批次不会二次推进状态。
        const active = loaded.sessionView?.activeRun;
        const knownLastSeq =
          active !== undefined && active.report.runId === loaded.lastRunId
            ? (active.recent.at(-1)?.seq ?? 0)
            : 0;
        await bridge.invoke('capyagent:run:subscribe', {
          runId: loaded.lastRunId,
          fromSeq: knownLastSeq,
        });
      }
    })();

    const offRun = bridge.on('capyagent:run:event', (payload) => {
      const batch = payload as Extract<AppAction, { kind: 'runBatch' }>['batch'];
      dispatch({ kind: 'runBatch', batch });
      if (batch.events.some((entry) => entry.event.type === 'run.ended')) {
        refreshSessionList();
      }
    });
    const offCapability = bridge.on('capyagent:capability:event', (payload) => {
      const event = payload as CapabilityEvent;
      dispatch({ kind: 'capability', event });
      if (event.type === 'probe.completed') {
        setTargetDialog((previous) =>
          previous.probing || previous.error !== undefined
            ? { ...previous, probing: false, error: undefined }
            : previous,
        );
        void refreshCapability();
      }
      if (event.type === 'window.lost') {
        setTargetDialog((previous) => ({
          ...previous,
          probing: false,
          error: { kind: 'lost', code: event.code },
        }));
        void refreshCapability();
      }
    });
    return () => {
      cancelled = true;
      offRun();
      offCapability();
    };
  }, [applyRuntimeConfig, bridge, dispatch, refreshCapability, refreshSessionList]);

  // 绑定/重新探测后没有事件可等时，用有界轮询收尾；探测结果一出现就停。
  useEffect(() => {
    if (bridge === undefined || !targetDialog.probing) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      void (async () => {
        const next = await refreshCapability();
        if (next === undefined) return;
        const decidedAt = next.probe?.decidedAt;
        const errorKey =
          next.lastError === undefined
            ? undefined
            : `${next.lastError.code}|${next.lastError.message}`;
        const settled =
          (decidedAt !== undefined && decidedAt !== probeBaseline.current) ||
          (errorKey !== undefined && errorKey !== probeErrorBaseline.current) ||
          (next.lastError !== undefined && Date.now() - startedAt > PROBE_ERROR_GRACE_MS) ||
          Date.now() - startedAt > PROBE_POLL_LIMIT_MS;
        if (settled) setTargetDialog((previous) => ({ ...previous, probing: false }));
      })();
    }, PROBE_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [bridge, targetDialog.probing, refreshCapability]);

  const run = useMemo(() => {
    const scopedId = latestRunIdOf(state.gui.session.items);
    if (scopedId !== undefined) return state.gui.run.runs[scopedId];
    // 新会话的首个事件可能早于 session:open 到达；没有当前会话时才回退到最新运行。
    if (state.gui.session.currentSessionId !== undefined) return undefined;
    return Object.values(state.gui.run.runs).at(-1);
  }, [state.gui.session.currentSessionId, state.gui.session.items, state.gui.run.runs]);

  // 终态只在落盘后发布。切换会话或开始下一轮后，旧请求不得抢回当前会话。
  const finishedRunId = run?.terminal === undefined ? undefined : run.runId;
  const currentSessionId = state.gui.session.currentSessionId;
  useEffect(() => {
    if (!bridge || mode !== 'work' || !currentSessionId) return;
    let stale = false;
    void bridge.invoke('capyagent:capability:get', { sessionId: currentSessionId }).then((result) => {
      if (!stale) setWorkWindow(result.ok ? { sessionId: currentSessionId, capability: result.data as CapabilitySnapshot } : undefined);
    });
    return () => { stale = true; };
  }, [bridge, currentSessionId, mode, finishedRunId, targetDialog.open]);
  const needsConclusion = finishedRunId !== undefined && !state.gui.session.items.some(
    (item) => item.kind === 'agent_conclusion' && item.runId === finishedRunId,
  );
  useEffect(() => {
    if (bridge === undefined || currentSessionId === undefined || !needsConclusion) return;
    let stale = false;
    void bridge.invoke('capyagent:session:open', { sessionId: currentSessionId }).then((result) => {
      if (stale || !result.ok) return;
      const view = result.data as SessionView;
      if (view.session.lastRun?.runId === finishedRunId) dispatch({ kind: 'session', view });
    });
    return () => { stale = true; };
  }, [bridge, currentSessionId, dispatch, finishedRunId, needsConclusion]);

  const round = roundOfSession(state.gui.session.items);

  const runCard: RunCardView | undefined = run === undefined ? undefined : deriveRunCard(run);
  const pendingAuth = run?.pendingAuthIds[0];
  const pendingSideEffects =
    run === undefined
      ? 0
      : run.pendingSideEffects.length + (run.recovery?.pendingSideEffects.length ?? 0);
  const running = runCard !== undefined && runCardStatus(run as never) !== undefined && runCard.canStop;
  const finalizing = run !== undefined && !run.terminal && terminalStateSchema.safeParse(run.phase).success;

  const jumpToCard = useCallback((): void => {
    const target =
      pendingAuth !== undefined
        ? ({ cardType: 'authorization', id: pendingAuth } as const)
        : run === undefined
          ? undefined
          : ({ cardType: 'run', id: run.runId } as const);
    if (target === undefined) return;
    if (
      !revealCard(flowRef.current, target) &&
      target.cardType === 'authorization' &&
      run !== undefined
    ) {
      revealCard(flowRef.current, { cardType: 'run', id: run.runId });
    }
  }, [pendingAuth, run]);

  const actions: GuiActions = useMemo(() => {
    const send = (channel: string, payload: unknown): void => {
      if (bridge === undefined) return;
      void bridge.invoke(channel as never, payload);
    };
    return {
      deriveRun: deriveRunCard,
      authorizationCard: (authId) => authorizationCardOf(state, authId),
      stepLabel: (stepId) => state.actionLabels[stepId]?.label,
      authorizationActionLabel: (authId) => {
        const card = authorizationCardOf(state, authId);
        return card === undefined ? '—' : (state.actionLabels[card.stepId]?.label ?? '—');
      },
      authorizationAnchorLabel: (authId) => {
        const card = authorizationCardOf(state, authId);
        return card === undefined ? '—' : (state.actionLabels[card.stepId]?.anchor ?? '—');
      },
      dangerStepsOf: (candidateId) => dangerStepsOf(state, candidateId),
      candidateCard: (candidateId) => state.gui.candidate.cards[candidateId],
      toggleCard: (id) => {
        const expanding = state.expanded[id] !== true;
        dispatch({ kind: 'toggle', id });
        // 运行卡的证据按需读取；其它卡片（Candidate diff）只在本地位图展开。
        if (expanding && state.gui.run.runs[id] !== undefined) loadEvidence(id);
      },
      toggleAuthorizationEvidence: (authId) => {
        const card = authorizationCardOf(state, authId);
        if (card === undefined) return;
        const id = `auth-evidence:${authId}`;
        const expanding = state.expanded[id] !== true;
        dispatch({ kind: 'toggle', id });
        if (expanding) loadEvidence(card.runId);
      },
      stopRun: (runId) => send('capyagent:run:stop', { runId }),
      cancelWorker: (runId, agentId) =>
        send('capyagent:run:cancelWorker', { runId, agentId }),
      pauseRun: (runId) => send('capyagent:run:pause', { runId }),
      resumeRun: (runId) => {
        if (bridge === undefined) return;
        void (async () => {
          const receipt = await bridge.invoke('capyagent:run:resume', { runId });
          if (!receipt.ok) {
            dispatch({ kind: 'notice', severity: 'error', text: receipt.message });
            return;
          }
          const value = receipt.data as {
            kind: 'continued' | 'rebuilt';
            resumedFrom?: number;
          };
          dispatch({
            kind: 'notice',
            severity: 'info',
            text:
              value.kind === 'rebuilt'
                ? fill(T.notice.resumeRebuilt, { seq: value.resumedFrom ?? 0 })
                : T.notice.resumeContinued,
          });
        })();
      },
      rebuildRun: (runId) => {
        if (bridge === undefined || rebuilds.current.has(runId)) return;
        rebuilds.current.add(runId);
        dispatch({ kind: 'rebuildStart', runId });
        void (async () => {
          try {
            const receipt = await bridge.invoke('capyagent:run:resume', {
              runId,
              fromCheckpoint: true,
            });
            if (!receipt.ok) {
              const reason =
                receipt.code === 'RUN_RESUME_BLOCKED'
                  ? 'pending_side_effect'
                  : receipt.code === 'WORKFLOW_CHECKPOINT_MISMATCH' ||
                      receipt.code === 'STORE_CHECKSUM_MISMATCH'
                    ? 'checkpoint_invalid'
                    : 'resume_rejected';
              dispatch({
                kind: 'rebuildBlocked',
                runId,
                reason,
                detail: receipt.detail ?? receipt.code,
              });
              dispatch({
                kind: 'notice',
                severity: 'error',
                text: fill(T.notice.resumeBlocked, { code: receipt.code }),
              });
              return;
            }
            const value = receipt.data as {
              kind: 'continued' | 'rebuilt';
              resumedFrom?: number;
            };
            dispatch({
              kind: 'rebuildReceipt',
              runId,
              resumedFrom: value.kind === 'rebuilt' ? value.resumedFrom : undefined,
            });
            // 新进程的 broker 从头编号；重建后重新订阅，重放已产生的新分段事件。
            const subscribed = await bridge.invoke('capyagent:run:subscribe', {
              runId,
              fromSeq: 0,
            });
            if (!subscribed.ok) {
              dispatch({
                kind: 'notice',
                severity: 'error',
                text: fill(T.notice.resumeSubscribeFailed, { code: subscribed.code }),
              });
            }
            dispatch({
              kind: 'notice',
              severity: 'info',
              text:
                value.kind === 'rebuilt'
                  ? fill(T.notice.resumeRebuilt, { seq: value.resumedFrom ?? 0 })
                  : T.notice.resumeContinued,
            });
          } catch {
            dispatch({
              kind: 'rebuildBlocked',
              runId,
              reason: 'resume_rejected',
              detail: 'IPC_INTERNAL_ERROR',
            });
            dispatch({
              kind: 'notice',
              severity: 'error',
              text: fill(T.notice.resumeBlocked, { code: 'IPC_INTERNAL_ERROR' }),
            });
          } finally {
            rebuilds.current.delete(runId);
          }
        })();
      },
      requestInterrupt: (runId) => dispatch({ kind: 'dialog', dialog: { kind: 'interrupt', runId } }),
      publishCandidate: (candidateId) => dispatch({ kind: 'dialog', dialog: { kind: 'publish', candidateId } }),
      requestEditCandidate: (candidateId) =>
        dispatch({ kind: 'dialog', dialog: { kind: 'edit', candidateId } }),
      rejectCandidate: (candidateId) =>
        dispatch({ kind: 'dialog', dialog: { kind: 'reject', candidateId } }),
      respondAuthorization: async (authId, decision) => {
        const card = authorizationCardOf(state, authId);
        if (card === undefined) return;
        if (bridge === undefined) throw new Error(T.notice.channelUnavailable);
        const result = await bridge.invoke('capyagent:auth:respond', {
          authId,
          scope: {
            runId: card.runId,
            stepId: card.stepId,
            ...(card.workflowVersion === undefined
              ? {}
              : { workflowVersion: card.workflowVersion }),
          },
          decision,
        });
        if (!result.ok) {
          const message = fill(T.notice.submitFailedWithCode, {
            code: result.code,
            message: result.message,
          });
          dispatch({ kind: 'notice', severity: 'error', text: message });
          throw new Error(message);
        }
        const receipt = result.data as {
          readonly authId: string;
          readonly decision: EffectDecision;
          readonly recordedAt: string;
        };
        dispatch({
          kind: 'auth',
          runId: card.runId,
          authId,
          decision: receipt.decision,
          at: receipt.recordedAt,
        });
      },
    };
  }, [bridge, state, loadEvidence]);

  const rerunBlockedHint =
    mode !== 'rerun' || selectedWorkflow !== undefined
      ? undefined
      : workflows.status === 'ready' && workflows.choices.length === 0
        ? workflows.unknown.length > 0
          ? T.workflowPicker.unknownOnly
          : T.workflowPicker.empty
        : T.workflowPicker.selectFirst;

  const respondPlan = (decision: 'accept' | 'reject'): void => {
    if (bridge === undefined || activePlan === undefined) return;
    setPlanBusy(true);
    void (async () => {
      const response = await bridge.invoke(
        decision === 'accept' ? 'capyagent:plan:accept' : 'capyagent:plan:reject',
        { planId: activePlan.id, rev: activePlan.rev, hash: activePlan.hash },
      );
      if (!response.ok) {
        dispatch({
          kind: 'notice',
          severity: 'error',
          text: fill(T.notice.submitFailedWithCode, {
            code: response.code,
            message: response.message,
          }),
        });
        return;
      }
      const got = await bridge.invoke('capyagent:plan:get', { planId: activePlan.id });
      if (got.ok) {
        const view = got.data as { plan: Plan; events: PlanEvent[] };
        setActivePlan(view.plan);
        setPlanEvents(view.events);
      }
    })().finally(() => setPlanBusy(false));
  };

  const clearAcknowledged = (text: string): void => {
    const latest = useGuiStore.getState().app;
    if (latest.gui.session.draft === text && latest.gui.session.currentSessionId === currentSessionId) {
      dispatch({ kind: 'draft', text: '' });
    }
  };

  const sendPending = sending || finalizing || (modelSwitching && !running);
  const submit = (text: string): void => {
    if (bridge === undefined || sendPending) return;
    if (stagedModelScope !== undefined) {
      openOnboarding();
      return;
    }
    if (mode === 'work' && !workReady) {
      dispatch({ kind: 'notice', severity: 'error', text: T.notice.workspaceRequired });
      return;
    }
    let goalText = text.trim();
    let workflowRef: WorkflowChoice | undefined;
    if (mode === 'rerun') {
      if (selectedWorkflow === undefined) return;
      workflowRef = selectedWorkflow;
      if (goalText.length === 0) {
        goalText = fill(T.composer.rerunDefaultGoal, {
          id: selectedWorkflow.assetId,
          version: selectedWorkflow.version,
        });
      }
    }
    if (goalText.length === 0) return;
    // A work session continues in place so the next round sees the previous
    // round's goal, conclusion and tool evidence; other modes keep the old
    // one-session-per-goal behaviour.
    const workSessionId =
      mode === 'work' && session?.mode === 'work' ? session.sessionId : undefined;
    setSending(true);
    void (async () => {
      const submitted = await bridge.invoke(
        'capyagent:goal:submit',
        buildGoalSubmitRequest({
          text: goalText,
          mode,
          ...(mode === 'work' && workspace.status === 'ready' ? { workspaceRoot: workspace.path } : {}),
          ...(workflowRef === undefined ? {} : { workflowRef }),
          ...(workSessionId === undefined ? {} : { sessionId: workSessionId }),
          ...(planMode && (mode === 'explore' || mode === 'work') ? { planMode: true } : {}),
        }),
      );
      if (!submitted.ok) {
        if (mode === 'work' && submitted.code === 'ENVIRONMENT_UNSUPPORTED') {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: T.notice.workspaceUnavailable,
          });
        } else if (mode === 'explore') {
          const configField =
            submitted.code === 'CONTRACT_PARAM_INVALID' ? submitted.detail : undefined;
          dispatch({
            kind: 'notice',
            severity: 'error',
            text:
              configField === undefined
                ? submitted.message
                : fill(T.notice.configInvalid, { field: configField }),
          });
        } else {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.notice.submitFailedWithCode, {
              code: submitted.code,
              message: submitted.message,
            }),
          });
        }
        return;
      }
      const acceptance = submitted.data as GoalAcceptance;
      if (!acceptance.accepted) {
        dispatch({
          kind: 'notice',
          severity: 'warning',
          text:
            acceptance.code === undefined
              ? T.notice.goalRejected
              : fill(T.notice.goalRejectedWithCode, { code: acceptance.code }),
        });
        return;
      }
      clearAcknowledged(text);
      if (mode === 'record') {
        // 录制不是运行：受理结果没有 runId，录制标识与 Trace 路径来自 record:status。
        const status = await bridge.invoke('capyagent:record:status', {});
        if (!status.ok) {
          dispatch({
            kind: 'notice',
            severity: 'error',
            text: fill(T.notice.recordStatusFailed, {
              code: status.code,
              message: status.message,
            }),
          });
        } else {
          setRecording(
            recordingAfterAcceptance(acceptance, status.data as RecordStatusResponse, {
              goalText,
              now: new Date().toISOString(),
            }),
          );
        }
      } else if (acceptance.runId !== undefined) {
        await bridge.invoke('capyagent:run:subscribe', {
          runId: acceptance.runId,
          fromSeq: 0,
        });
      }
      if (acceptance.planId !== undefined) {
        const planResp = await bridge.invoke('capyagent:plan:get', {
          planId: acceptance.planId,
        });
        if (planResp.ok) {
          const view = planResp.data as { plan: Plan; events: PlanEvent[] };
          setActivePlan(view.plan);
          setPlanEvents(view.events);
        }
      }
      const opened = await bridge.invoke('capyagent:session:open', {
        sessionId: acceptance.sessionId,
      });
      if (opened.ok) dispatch({ kind: 'session', view: opened.data as SessionView });
    })().catch(() => {
      dispatch({ kind: 'notice', severity: 'error', text: T.notice.goalRejected });
    }).finally(() => setSending(false));
  };

  /** 停止录制并等 Trace 落盘；失败保留 recordingId，控制条可重试。 */
  const stopRecording = useCallback((): void => {
    if (bridge === undefined) return;
    const recordingId =
      recording.status === 'active'
        ? recording.recordingId
        : recording.status === 'error'
          ? recording.recordingId
          : undefined;
    if (recordingId === undefined) return;
    if (recording.status === 'active') {
      setRecording({ ...recording, stopping: true });
    } else if (recording.status === 'error') {
      setRecording({
        status: 'active',
        recordingId,
        tracePath: recording.tracePath ?? '',
        goalText: recording.goalText ?? '',
        startedAt: recording.startedAt ?? '',
        stopping: true,
      });
    }
    void (async () => {
      const stopped = await bridge.invoke('capyagent:record:stop', { recordingId });
      if (!stopped.ok) {
        setRecording((previous) =>
          recordingFailure(previous, { code: stopped.code, message: stopped.message }),
        );
        return;
      }
      setRecording(
        recordingStopped(
          recordingId,
          stopped.data as RecordStopResponse,
          new Date().toISOString(),
        ),
      );
    })();
  }, [bridge, recording]);

  const sendCorrection = (text: string): void => {
    if (bridge === undefined || !run || sending || finalizing || text.trim().length === 0) return;
    setSending(true);
    const rejected = () => dispatch({ kind: 'notice', severity: 'warning', text: T.notice.correctionRejected });
    void bridge.invoke('capyagent:run:correct', { runId: run.runId, text }).then((result) => {
      if (result.ok && (result.data as { accepted: boolean }).accepted) clearAcknowledged(text);
      else rejected();
    }, rejected).finally(() => setSending(false));
  };

  const openWindowInfo = useCallback((): void => {
    setTargetDialog((previous) => ({ ...previous, open: true }));
    if (mode !== 'work') void refreshCapability();
  }, [mode, refreshCapability]);

  const closeWindowInfo = useCallback((): void => {
    setTargetDialog((previous) => ({ ...previous, open: false }));
  }, []);

  const reprobe = useCallback(
    (reason: 'user_request' | 'input_anomaly'): void => {
      if (bridge === undefined) return;
      markProbeBaseline();
      setTargetDialog((previous) => ({ ...previous, probing: true, error: undefined }));
      void (async () => {
        const started = await bridge.invoke('capyagent:capability:reprobe', { reason });
        if (!started.ok) {
          setTargetDialog((previous) => ({
            ...previous,
            probing: false,
            error: { kind: 'probe', code: started.code },
          }));
        }
      })();
    },
    [bridge, markProbeBaseline],
  );

  const refreshSchedules = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    const serial = ++scheduleRead.current;
    const listed = await loadResource<ScheduleSummary[]>(bridge, 'capyagent:schedule:list', {});
    if (serial !== scheduleRead.current) return;
    if (listed.error) {
      setScheduleError(fill(T.scheduleDialog.loadFailed, { message: errorText(listed.error.code) ?? listed.error.code }));
      return;
    }
    setScheduleError(undefined);
    setSnapshot((previous) => ({ ...previous, schedules: listed.data ?? [] }));
  }, [bridge]);

  const refreshData = useCallback(async (): Promise<void> => {
    if (bridge === undefined) return;
    const serial = ++activityRead.current;
    setRefreshingData(true);
    const [activity] = await Promise.all([
      loadResource<ActivitySummary>(bridge, 'capyagent:activity:today', {}),
      refreshSchedules(),
    ]);
    if (serial !== activityRead.current) return;
    setRefreshingData(false);
    setActivityError(activity.error ? T.dataPage.activityFailed : undefined);
    if (activity.data) setSnapshot((previous) => ({ ...previous, activity: activity.data }));
  }, [bridge, refreshSchedules]);

  const previousPage = useRef(page);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (page === 'data' && (previousPage.current !== page || (wasRunning.current && !running))) {
      void refreshData();
    }
    previousPage.current = page;
    wasRunning.current = running;
  }, [page, running, refreshData]);

  const createSchedule = (draft: ScheduleDraft): void => {
    if (bridge === undefined) return;
    setScheduleBusy(true);
    setScheduleError(undefined);
    void (async () => {
      const created = await bridge.invoke('capyagent:schedule:create', draft);
      if (!created.ok) {
        setScheduleError(
          fill(T.scheduleDialog.createFailed, { message: created.message }),
        );
        return;
      }
      await refreshSchedules();
    })().finally(() => setScheduleBusy(false));
  };

  const cancelSchedule = (scheduleId: string): void => {
    if (bridge === undefined) return;
    setScheduleBusy(true);
    setScheduleError(undefined);
    void (async () => {
      const cancelled = await bridge.invoke('capyagent:schedule:cancel', { scheduleId });
      if (!cancelled.ok) {
        setScheduleError(
          fill(T.scheduleDialog.cancelFailed, { message: cancelled.message }),
        );
        return;
      }
      await refreshSchedules();
    })().finally(() => setScheduleBusy(false));
  };

  useEffect(() => {
    if (bridge === undefined) return;
    const onKey = (event: KeyboardEvent): void => {
      const intent = intentForComposerKey({
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });
      if (intent.kind === 'stop' && run !== undefined) {
        event.preventDefault();
        actions.stopRun(run.runId);
      }
      if (intent.kind === 'escape') {
        dispatch({ kind: 'dialog', dialog: undefined });
        closeSheet();
        setLeftOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, bridge, closeSheet, leftOpen, run]);

  // 事件流出现无法补齐的缺口时，用主进程快照全量重建这张运行卡（TRD §7.8）。
  useEffect(() => {
    if (bridge === undefined) {
      return;
    }
    const runId = state.snapshotRequested;
    if (runId === undefined) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const snapshot = await bridge.invoke('capyagent:run:snapshot', { runId });
      if (cancelled) {
        return;
      }
      if (!snapshot.ok) {
        dispatch({ kind: 'notice', severity: 'error', text: snapshot.message });
        return;
      }
      // 主进程路由按契约校验每个响应（validateInvokeResponse）；渲染层只做类型收窄。
      const live = snapshot.data as RunSnapshot;
      dispatch({ kind: 'snapshot', runId, snapshot: live });
    })();
    return () => {
      cancelled = true;
    };
  }, [bridge, state.snapshotRequested]);

  const dialog = state.dialog;
  const candidate = dialog?.kind === 'publish' ? state.gui.candidate.cards[dialog.candidateId] : undefined;
  const publishView = dialog?.kind === 'publish' ? state.candidateViews[dialog.candidateId] : undefined;
  const selectedAsset = assetSheet.assets.find(
    (asset) => asset.assetId === assetSheet.selectedAssetId,
  );

  const visibleConfig: RuntimeConfigGetResponse | undefined = stagedModelScope && runtimeConfig
    ? { ...runtimeConfig, modelSettings: { baseUrl: stagedModelScope.baseUrl, modelId: 'auto' } }
    : runtimeConfig;
  const modelSettingsNow = visibleConfig?.modelSettings ?? undefined;
  const activeCatalog = sameModelScope(modelCatalog?.scope, savedProviderScope) && modelCatalog?.result?.ok === true
    ? modelCatalog.result.data : undefined;
  const activeModelId = stagedModelScope === undefined && modelSettingsNow?.modelId !== 'auto'
    ? modelSettingsNow?.modelId : undefined;
  let runtimeModelFacts: readonly ModelChoiceView[] | undefined = activeCatalog?.models;
  if (activeModelId !== undefined && !runtimeModelFacts?.some((model) => model.id === activeModelId)) {
    runtimeModelFacts = [
      ...(runtimeModelFacts ?? []),
      configuredModelFacts({
        id: activeModelId,
        contextWindowTokens: modelSettingsNow?.contextWindowTokens,
        maxOutputTokens: modelSettingsNow?.maxOutputTokens,
      }),
    ];
  }

  const chatSelectedModel =
    savedProviderScope === undefined ? undefined : activeModelId ?? activeCatalog?.recommendedId;
  const chatModelOptions: { id: string; recommended?: boolean }[] = [];
  for (const model of runtimeModelFacts ?? []) {
    chatModelOptions.push({
      id: model.id,
      recommended: model.id === activeCatalog?.recommendedId,
    });
  }
  if (
    chatSelectedModel !== undefined &&
    !chatModelOptions.some((option) => option.id === chatSelectedModel)
  ) {
    chatModelOptions.push({ id: chatSelectedModel });
  }
  const switchChatModel = (modelId: string): void => {
    if (bridge === undefined) {
      setModelSwitchError(T.runtimeConfig.model.discoverUnavailable);
      return;
    }
    if (modelId.length === 0 || modelId === activeModelId) return;
    if (savedProviderScope === undefined) {
      setModelSwitchError(T.composer.modelNoProvider);
      return;
    }
    setSwitchRequest({ scope: savedProviderScope, modelId });
  };

  const confirmSwitch = async ({ scope, modelId }: ModelProbeCheck): Promise<void> => {
    setSwitchRequest(undefined);
    setModelSwitchError(undefined);
    if (!sameModelScope(scope, savedProviderScope)) {
      setModelSwitchError(T.runtimeConfig.staleRevision);
      return;
    }
    setModelSwitching(true);
    try {
      const check = await probeModel(scope, modelId);
      const found = check.ok ? check.model : undefined;
      const result = check.ok ? await saveModelSelection({
        ...scope,
        modelId,
        selection: 'pinned',
        ...(found?.contextWindow.value != null || modelSettingsNow?.contextWindowTokens !== undefined
          ? { contextWindowTokens: found?.contextWindow.value ?? null } : {}),
        ...(found?.maxOutputTokens.value != null || modelSettingsNow?.maxOutputTokens !== undefined
          ? { maxOutputTokens: found?.maxOutputTokens.value ?? null } : {}),
      }) : check;
      if (!result.ok) setModelSwitchError(fill(T.composer.modelSwitchFailed, { message: result.message }));
    } finally {
      setModelSwitching(false);
    }
  };

  const pageTitle =
    page === 'home'
      ? T.pages.home
      : page === 'model'
        ? T.pages.model
        : page === 'data'
          ? T.pages.data
          : T.pages.chat;
  const jumpAfterMount = useRef(false);
  const jumpToCardAnywhere = useCallback((): void => {
    if (page === 'chat') {
      jumpToCard();
      return;
    }
    jumpAfterMount.current = true;
    changePage('chat');
  }, [changePage, jumpToCard, page]);
  useEffect(() => {
    if (!jumpAfterMount.current) return;
    jumpAfterMount.current = false;
    if (page === 'chat') jumpToCard();
  }, [page, jumpToCard]);

  return (
    <div
      className="app-shell"
      data-page={page}
      data-left-open={leftOpen}
      data-layout={layout}
    >
      <header className="topbar">
        <Button
          variant="quiet"
          className="topbar-sessions"
          onClick={() => {
            if (page !== 'chat') {
              changePage('chat');
              setLeftOpen(true);
            } else {
              setLeftOpen((open) => !open);
            }
          }}
          ariaLabel={page === 'chat' && leftOpen ? T.app.closeNavigation : T.app.openNavigation}
          aria-expanded={page === 'chat' && leftOpen}
        >
          <img src={V4_ICONS.talk} width="20" height="20" alt="" />
          {T.app.sessions}
        </Button>
        <span className="topbar-brand">
          <BrandMark size={36} />
          <span className="topbar-brand-name" aria-hidden="true">{T.app.name}</span>
        </span>
        <h1 title={page === 'chat' ? sessionHeading(session, round) : pageTitle}>
          {page === 'chat' ? (session?.title ?? sessionHeading(session, round)) : pageTitle}
        </h1>
        {page === 'chat' && session !== undefined ? (
          <Badge tone="accent">{T.modes[session.mode]}</Badge>
        ) : null}
        {page === 'chat' ? (
          <span className="titlebar-meta">
            {run?.startedAt === undefined
              ? null
              : `${T.titlebar.round} ${round} · ${formatClock(run.startedAt)}`}
          </span>
        ) : null}
        <span className="titlebar-spacer" />
        {mode === 'work' ? <Badge tone="info">{T.rightRail.workMode}</Badge> : null}
        {windowBinding === undefined ? (
          <Button aria-haspopup="dialog" variant="quiet" onClick={openWindowInfo}>
            <img src={V4_ICONS.devices} width="20" height="20" alt="" />
            {T.titlebar.windowInfo}
          </Button>
        ) : (
          <button
            type="button"
            className="binding-chip"
            aria-haspopup="dialog"
            title={T.titlebar.windowInfo}
            onClick={openWindowInfo}
          >
            <img src={V4_ICONS.devices} width="20" height="20" alt="" />
            <span className="binding-chip-title">
              {windowBinding.windowTitle || T.windowPicker.untitled}
            </span>
            {targetDialog.probing ? (
              <span className="titlebar-meta">{T.windowPicker.probing}</span>
            ) : null}
          </button>
        )}
        <button
          type="button"
          className="topbar-model"
          onClick={() => changePage('model')}
          aria-label={T.topbar.modelEntry}
          title={T.topbar.modelEntry}
        >
          {activeModelId ?? T.topbar.modelUnset}
        </button>
        <Button
          variant="quiet"
          onClick={() => openSettings('general')}
          ariaLabel={T.topbar.settings}
          title={T.topbar.settings}
        >
          <img src={V4_ICONS.settings} width="20" height="20" alt="" />
          {T.topbar.settings}
        </Button>
      </header>

      <main className="page-host">
        {page === 'chat' ? (
          <section className="page chat-page" aria-label={T.pages.chat} data-page="chat">
            {layout === 'narrow' && leftOpen ? (
              <div
                className="drawer-backdrop"
                role="presentation"
                onClick={() => setLeftOpen(false)}
              />
            ) : null}
            <div className="chat-layout">
              {leftOpen ? (
                <aside className="chat-sidebar">
                  <LeftRail
                    sessions={state.gui.session.sessions}
                    currentSessionId={state.gui.session.currentSessionId}
                    workflows={workflows}
                    selectedWorkflow={selectedWorkflow}
                    retryingWorkflows={retryingWorkflows}
                    query={railQuery}
                    onQuery={setRailQuery}
                    onSelectSession={(sessionId) => {
                      if (layout === 'narrow') setLeftOpen(false);
                      openSession(sessionId);
                    }}
                    onSelectWorkflow={(choice) => {
                      if (layout === 'narrow') setLeftOpen(false);
                      chooseWorkflow(choice);
                    }}
                    onRefreshWorkflows={loadWorkflows}
                    onRetryWorkflow={retryWorkflow}
                    onOpenEntry={openRailEntry}
                    onClose={() => setLeftOpen(false)}
                  />
                </aside>
              ) : null}
              <div className="chat-main">
            <Conversation
              items={state.gui.session.items}
              runs={state.gui.run.runs}
              candidates={state.gui.candidate.cards}
              candidateViews={state.candidateViews}
              actions={actions}
              expandedCards={state.expanded}
              empty={state.gui.session.items.length === 0}
              unbound={mode !== 'work' && windowBinding === undefined}
              mode={mode}
              streamNotice={state.streamNotice}
              runtimeConfigMissing={mode !== 'work' && runtimeConfig?.exists === false}
              onOpenRuntimeConfig={() => openSettings('runtime')}
              flowRef={flowRef}
              onOpenOnboarding={() => changePage('model')}
              onUseExample={(text) => dispatch({ kind: 'draft', text })}
              modelMissing={chatSelectedModel === undefined}
            />

            <RecordingBar
              state={recording}
              onStop={stopRecording}
              onDismiss={() => setRecording(IDLE_RECORDING)}
            />

            {activePlan === undefined ? null : (
              <div className="plan-slot">
                <PlanCard
                  plan={activePlan}
                  events={planEvents}
                  busy={planBusy}
                  onReview={() => respondPlan('accept')}
                  onAccept={() => respondPlan('accept')}
                  onReject={() => respondPlan('reject')}
                  onCancel={() => respondPlan('reject')}
                />
              </div>
            )}

            <Composer
              mode={mode}
              onModeChange={changeMode}
              locked={running}
              running={running}
              recording={recording.status === 'active'}
              unbound={mode !== 'work' && windowBinding === undefined}
              workReady={workReady}
              workspacePath={mode === 'work' ? workspace.path : undefined}
              draft={state.gui.session.draft}
              onDraft={(text) => dispatch({ kind: 'draft', text })}
              sendPending={sendPending}
              onSubmit={running ? sendCorrection : submit}
              rerunSelected={selectedWorkflow !== undefined}
              blockedHint={rerunBlockedHint}
              picker={
                mode === 'rerun' ? (
                  <WorkflowPicker
                    status={
                      workflows.status === 'error'
                        ? 'error'
                        : workflows.status === 'ready'
                          ? 'ready'
                          : 'loading'
                    }
                    choices={workflows.choices}
                    unknownCount={workflows.unknown.length}
                    selected={selectedWorkflow}
                    error={workflows.error}
                    onSelect={setSelectedWorkflow}
                    onRefresh={loadWorkflows}
                  />
                ) : mode === 'work' ? (
                  <WorkspacePicker
                    path={workspace.path}
                    status={workspace.status}
                    reason={workspace.reason}
                    message={workspace.message}
                    onPath={(path) => {
                      workspaceRevision.current += 1;
                      if (!path.trim()) {
                        try {
                          window.localStorage.removeItem(WORKSPACE_KEY);
                        } catch {
                          // Storage may be disabled.
                        }
                      }
                      setWorkspace({ path, status: 'idle', reason: undefined, message: undefined });
                    }}
                    onCheck={() => void checkWorkspace(workspace.path)}
                    onChoose={chooseWorkspace}
                  />
                ) : undefined
              }
              planMode={planMode}
              onPlanModeChange={setPlanMode}
              onStop={() => {
                if (run !== undefined) actions.stopRun(run.runId);
              }}
              modelOptions={chatModelOptions.length > 0 ? chatModelOptions : undefined}
              selectedModelId={chatSelectedModel}
              onModelChange={switchChatModel}
              modelBusy={modelSwitching}
              modelError={modelSwitchError}
              onOpenModelPage={() => changePage('model')}
            />
              </div>
            </div>
          </section>
        ) : null}

        {page === 'home' ? (
          <HomePage
            mode={mode}
            workspacePath={workspace.path.trim().length === 0 ? undefined : workspace.path}
            capability={currentCapability}
            run={runCard}
            stepLabel={
              run?.currentStep === undefined
                ? undefined
                : actions.stepLabel(run.currentStep.stepId)
            }
            pendingAuthCount={run?.pendingAuthIds.length ?? 0}
            pendingSideEffectCount={pendingSideEffects}
            view={homeView}
            onView={setHomeView}
            onOpenWindowInfo={openWindowInfo}
            onOpenLogs={() => openRailEntry('logs')}
            onOpenAssets={() => openRailEntry('assets')}
            onGoChat={() => changePage('chat')}
            onJumpToCard={jumpToCardAnywhere}
            logs={
              <LogsView
                status={logsSheet.status}
                files={logsSheet.files}
                listError={logsSheet.listError}
                selectedId={logsSheet.selectedId}
                readStatus={logsSheet.readStatus}
                read={logsSheet.read}
                readError={logsSheet.readError}
                onReload={refreshLogs}
                onSelect={readLogFile}
                onRetryRead={() => {
                  if (logsSheet.selectedId !== undefined) readLogFile(logsSheet.selectedId);
                }}
              />
            }
            rail={
              <RightRail
                embedded
                only={['connection', 'currentRun']}
                collapsed={false}
                sectionsCollapsed={state.gui.ui.collapsedSections}
                mode={mode}
                workspacePath={workspace.path.trim().length === 0 ? undefined : workspace.path}
                capability={currentCapability}
                run={runCard}
                modelFacts={runtimeModelFacts}
                selectedModelId={activeModelId}
                modelReasons={activeCatalog?.reasons}
                onOpenOnboarding={() => changePage('model')}
                schedules={snapshot.schedules}
                activity={snapshot.activity}
                probing={targetDialog.probing}
                pendingAuthCount={run?.pendingAuthIds.length ?? 0}
                pendingSideEffectCount={pendingSideEffects}
                onExpand={() => undefined}
                onCollapse={() => undefined}
                onToggleSection={(section) =>
                  dispatch({
                    kind: 'sectionCollapsed',
                    section,
                    collapsed: !state.gui.ui.collapsedSections[section],
                  })
                }
                onOpenWindowInfo={openWindowInfo}
                onReprobe={() => reprobe('user_request')}
                onMarkAnomaly={() => reprobe('input_anomaly')}
                onJumpToCard={jumpToCardAnywhere}
                onManageSchedules={() => openSettings('schedule')}
                runtimeConfigMissing={mode !== 'work' && runtimeConfig?.exists === false}
                onOpenRuntimeConfig={() => openSettings('runtime')}
              />
            }
          />
        ) : null}

        {page === 'model' ? (
          <ModelPage
            runtimeConfig={visibleConfig}
            pendingSelection={stagedModelScope !== undefined}
            loadError={runtimeConfigLoadError}
            modelFacts={runtimeModelFacts}
            selectedModelId={chatSelectedModel}
            modelReasons={activeCatalog?.reasons}
            onOpenSetup={openOnboarding}
            onOpenSettings={() => openSettings('model')}
          />
        ) : null}

        {page === 'data' ? (
          <DataPage
            onOpenEntry={openRailEntry}
            budget={runCard?.budget}
            refreshing={refreshingData}
            onRefresh={refreshData}
            rail={
              <RightRail
                embedded
                only={['schedules', 'activity']}
                activityError={activityError}
                scheduleError={scheduleError}
                collapsed={false}
                sectionsCollapsed={state.gui.ui.collapsedSections}
                mode={mode}
                workspacePath={workspace.path.trim().length === 0 ? undefined : workspace.path}
                capability={currentCapability}
                run={runCard}
                modelFacts={runtimeModelFacts}
                selectedModelId={activeModelId}
                modelReasons={activeCatalog?.reasons}
                onOpenOnboarding={() => changePage('model')}
                schedules={snapshot.schedules}
                activity={snapshot.activity}
                probing={targetDialog.probing}
                pendingAuthCount={run?.pendingAuthIds.length ?? 0}
                pendingSideEffectCount={pendingSideEffects}
                onExpand={() => undefined}
                onCollapse={() => undefined}
                onToggleSection={(section) =>
                  dispatch({
                    kind: 'sectionCollapsed',
                    section,
                    collapsed: !state.gui.ui.collapsedSections[section],
                  })
                }
                onOpenWindowInfo={openWindowInfo}
                onReprobe={() => reprobe('user_request')}
                onMarkAnomaly={() => reprobe('input_anomaly')}
                onJumpToCard={jumpToCardAnywhere}
                onManageSchedules={() => openSettings('schedule')}
                runtimeConfigMissing={mode !== 'work' && runtimeConfig?.exists === false}
                onOpenRuntimeConfig={() => openSettings('runtime')}
              />
            }
          />
        ) : null}
      </main>

      <Dock
        page={page}
        onPage={(next) => {
          if (next === 'chat' && pendingAuth !== undefined) jumpToCardAnywhere();
          else changePage(next);
        }}
        onSettings={() => openSettings('general')}
        pendingAuthCount={run?.pendingAuthIds.length ?? 0}
        running={running}
      />

      {targetDialog.open ? (
        <WindowPicker
          binding={windowBinding}
          error={windowError}
          probing={targetDialog.probing}
          capabilities={windowCapabilities(currentCapability)}
          onClose={closeWindowInfo}
        />
      ) : null}

      {dialog?.kind === 'publish' && candidate !== undefined ? (
        <PublishDialog
          candidateId={dialog.candidateId}
          badges={candidate.badges}
          versionFrom={
            publishView?.candidate.candidateType === 'workflow'
              ? publishView.candidate.baseRef?.version
              : undefined
          }
          versionTo={
            publishView?.candidate.candidateType === 'workflow'
              ? publishView.candidate.proposed.version
              : undefined
          }
          dangerSteps={actions.dangerStepsOf(dialog.candidateId)}
          uncertainty={candidate.uncertaintyCount}
          blockers={candidate.blockers.map((blocker) => blocker.message)}
          validationRequired={candidate.validationRequired}
          confirmDisabled={!candidate.canPublish}
          busy={publishingId === dialog.candidateId}
          onCancel={() => {
            if (publishingId === dialog.candidateId && bridge !== undefined) {
              void bridge.invoke('capyagent:candidate:validate:cancel', {
                candidateId: dialog.candidateId,
              });
            }
            dispatch({ kind: 'dialog', dialog: undefined });
          }}
          onConfirm={() => {
            if (bridge === undefined || publishingId !== undefined) {
              return;
            }
            const candidateId = dialog.candidateId;
            setPublishingId(candidateId);
            void (async () => {
              try {
                const published = await bridge.invoke('capyagent:candidate:publish', {
                  candidateId,
                  acknowledgedBadges: [...candidate.badges],
                });
                if (!published.ok) {
                  dispatch({ kind: 'notice', severity: 'error', text: published.message });
                  // 失败也要刷新卡片：验证证据与阻塞项可能已经更新。
                  const view = await bridge.invoke('capyagent:candidate:get', { candidateId });
                  if (view.ok) {
                    dispatch({ kind: 'candidate', view: view.data as CandidateView });
                  }
                  return;
                }
                const ref = published.data as PublishedRef;
                dispatch({
                  kind: 'published',
                  candidateId,
                  version: ref.version,
                  at: ref.publishedAt,
                });
                dispatch({ kind: 'dialog', dialog: undefined });
                loadWorkflows();
              } finally {
                setPublishingId(undefined);
              }
            })();
          }}
        />
      ) : null}

      {dialog?.kind === 'edit' ? (
        <EditCandidateDialog
          candidateId={dialog.candidateId}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={(edits) => {
            if (bridge === undefined) {
              return;
            }
            const from = dialog.candidateId;
            void (async () => {
              const edited = await bridge.invoke('capyagent:candidate:edit', {
                candidateId: from,
                edits: [...edits],
              });
              if (!edited.ok) {
                dispatch({ kind: 'notice', severity: 'error', text: edited.message });
                return;
              }
              const created = edited.data;
              if (
                typeof created !== 'object' ||
                created === null ||
                !('candidateId' in created) ||
                typeof created.candidateId !== 'string'
              ) {
                dispatch({ kind: 'notice', severity: 'error', text: T.notice.badResponse });
                return;
              }
              dispatch({ kind: 'candidateEdit', from, to: created.candidateId });
              const view = await bridge.invoke('capyagent:candidate:get', {
                candidateId: created.candidateId,
              });
              if (view.ok) {
                dispatch({ kind: 'candidate', view: view.data as CandidateView });
              }
              const sessionId = state.gui.session.currentSessionId;
              if (sessionId !== undefined) {
                const opened = await bridge.invoke('capyagent:session:open', { sessionId });
                if (opened.ok) {
                  dispatch({ kind: 'session', view: opened.data as SessionView });
                }
              }
              dispatch({ kind: 'dialog', dialog: undefined });
            })();
          }}
        />
      ) : null}

      {dialog?.kind === 'reject' ? (
        <RejectDialog
          candidateId={dialog.candidateId}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={() => {
            const candidateId = dialog.candidateId;
            dispatch({ kind: 'dialog', dialog: undefined });
            if (bridge === undefined) return;
            void (async () => {
              const reason = T.candidateCard.rejectReason;
              const rejected = await bridge.invoke('capyagent:candidate:reject', {
                candidateId,
                reason,
              });
              if (!rejected.ok) {
                dispatch({ kind: 'notice', severity: 'error', text: rejected.message });
                return;
              }
              dispatch({ kind: 'rejected', candidateId, reason });
            })();
          }}
        />
      ) : null}

      {dialog?.kind === 'interrupt' && run?.currentStep !== undefined ? (
        <InterruptDialog
          stepId={run.currentStep.stepId}
          attempt={run.currentStep.attempt}
          onCancel={() => dispatch({ kind: 'dialog', dialog: undefined })}
          onConfirm={() => {
            if (bridge !== undefined) {
              void bridge.invoke('capyagent:run:interruptStep', { runId: dialog.runId });
            }
            dispatch({ kind: 'dialog', dialog: undefined });
          }}
        />
      ) : null}

      {sheet === 'assets' || sheet === 'versions' ? (
        <AssetSheet
          status={assetSheet.status}
          kind={assetSheet.kind}
          assets={assetSheet.assets}
          error={assetSheet.error}
          selectedAsset={selectedAsset}
          versionsStatus={assetSheet.versionsStatus}
          versions={assetSheet.versions}
          versionsError={assetSheet.versionsError}
          focus={sheet === 'versions' ? 'versions' : 'assets'}
          onKindChange={changeAssetKind}
          onSelectAsset={selectAsset}
          onReload={refreshAssets}
          onReloadVersions={() => {
            if (assetSheet.selectedAssetId !== undefined) {
              loadAssetVersions(assetSheet.selectedAssetId);
            }
          }}
          onClose={closeSheet}
        />
      ) : null}

      {sheet === 'memory' ? <MemoryDirectory onClose={closeSheet} /> : null}
      {sheet === 'logs' ? (
        <LogsSheet
          status={logsSheet.status}
          files={logsSheet.files}
          listError={logsSheet.listError}
          selectedId={logsSheet.selectedId}
          readStatus={logsSheet.readStatus}
          read={logsSheet.read}
          readError={logsSheet.readError}
          onReload={refreshLogs}
          onSelect={readLogFile}
          onRetryRead={() => {
            if (logsSheet.selectedId !== undefined) readLogFile(logsSheet.selectedId);
          }}
          onClose={closeSheet}
        />
      ) : null}

      {settingsPane === undefined ? null : (
        <SettingsPanel
          initialPane={settingsPane}
          runtime={visibleConfig}
          runtimeLoadError={runtimeConfigLoadError}
          runtimeBusy={runtimeConfigBusy}
          runtimeSaveError={runtimeConfigSaveError}
          runtimeSaved={runtimeConfigSaved}
          openConfigError={openConfigError}
          developerMode={developerMode}
          onDeveloperModeChange={changeDeveloperMode}
          onReloadRuntime={() => {
            setRuntimeConfigSaveError(undefined);
            setRuntimeConfigSaved(undefined);
            void refreshRuntimeConfig();
          }}
          onSaveRuntime={submitRuntimeConfig}
          onOpenConfigFile={openRuntimeConfigFile}
          onChoosePath={choosePath}
          onRerunOnboarding={() => openOnboarding()}
          modelFacts={runtimeModelFacts}
          selectedModelId={activeModelId}
          modelSelection={modelSettingsNow?.selection}
          schedules={snapshot.schedules}
          scheduleBusy={scheduleBusy}
          scheduleError={scheduleError}
          onCreateSchedule={createSchedule}
          onCancelSchedule={cancelSchedule}
          plugins={plugins}
          pluginsError={pluginsError}
          pluginsBusy={pluginsBusy}
          onRefreshPlugins={() => void refreshPlugins()}
          onSetPluginEnabled={(serverId, enabled) => void setPluginEnabled(serverId, enabled)}
          onRemovePlugin={(serverId) => void removePlugin(serverId)}
          onRegisterPlugin={registerPlugin}
          onClose={closeSettings}
          policyRulesError={policyError}
          {...(policy === undefined
            ? {}
            : {
                policyMode: policy.mode,
                onPolicyModeChange: changePolicyMode,
                policyRules: policy.rules,
                onToggleRule: togglePolicyRule,
                onDeleteRule: deletePolicyRule,
                onRevokeAllRules: revokeAllPolicyRules,
              })}
        />
      )}

      {switchRequest && (
        <Dialog open onOpenChange={(open) => { if (!open) setSwitchRequest(undefined); }}>
          <DialogContent data-dialog="switch-model">
            <DialogTitle>{fill(T.composer.switchTitle, { model: switchRequest.modelId })}</DialogTitle>
            <DialogDescription>{T.onboarding.discover.verifyHint}</DialogDescription>
            <div className="button-row">
              <Button onClick={() => setSwitchRequest(undefined)}>{T.composer.switchCancel}</Button>
              <Button variant="primary" onClick={() => void confirmSwitch(switchRequest)}>{T.composer.switchConfirm}</Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {setup ? (
        <ProviderSetupDialog
          initialAddress={setup.address}
          key={runtimeConfig?.modelRevision ?? (runtimeConfig === undefined ? 'loading' : 'ready')}
          available={runtimeConfig !== undefined && !demoRuntimeConfig}
          unavailable={demoRuntimeConfig || bridge === undefined}
          loadError={runtimeConfigLoadError}
          providerScope={providerScope}
          savedScope={savedProviderScope}
          settings={modelSettingsNow}
          catalog={modelCatalog}
          probe={modelProbe}
          onReload={() => void refreshRuntimeConfig()}
          onConnect={connectModelProvider}
          onVerify={verifyModel}
          onSave={saveModelSelection}
          onComplete={completeOnboarding}
          onDismiss={() => {
            setSetup(undefined);
            if (stagedModelScope !== undefined) void refreshRuntimeConfig();
          }}
        />
      ) : null}
    </div>
  );
}
