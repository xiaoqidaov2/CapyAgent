import type {
  ActivitySummary,
  CapabilitySnapshot,
  InvokeChannelName,
  RuntimeConfigGetResponse,
  ScheduleSummary,
  SessionSummary,
  SessionView,
} from '../../contracts/ipc.js';

/**
 * 首屏加载（TRD §7.7）：会话、可选的首个会话视图、右栏快照与模型配置。
 *
 * 每个资源拥有独立的 `loading / error / data` 状态：会话列表失败不会挡住能力、
 * 日程、活动与模型配置；`session:open` 也独立成资源，失败后单独重试，
 * 不重新拉取整个首屏。
 */

export type InitialEnvelope =
  | { readonly ok: true; readonly data: unknown; readonly requestId?: string }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly requestId?: string;
    };

export type InitialBridge = {
  invoke<C extends InvokeChannelName>(channel: C, payload: unknown): Promise<InitialEnvelope>;
};

export type ResourceError = { readonly code: string; readonly message: string };

export type ResourceStatus = 'loading' | 'ready' | 'error';

export type Resource<T> = {
  readonly status: ResourceStatus;
  readonly loading: boolean;
  readonly data: T | undefined;
  readonly error: ResourceError | undefined;
};

export type InitialResourceKey =
  | 'sessions'
  | 'openSession'
  | 'capability'
  | 'schedules'
  | 'activity'
  | 'model';

export type InitialResources = {
  readonly sessions: Resource<readonly SessionSummary[]>;
  readonly openSession: Resource<SessionView | undefined>;
  readonly capability: Resource<CapabilitySnapshot | undefined>;
  readonly schedules: Resource<readonly ScheduleSummary[]>;
  readonly activity: Resource<ActivitySummary | undefined>;
  readonly model: Resource<RuntimeConfigGetResponse | undefined>;
};

export type Snapshots = {
  readonly capability: CapabilitySnapshot | undefined;
  readonly schedules: readonly ScheduleSummary[];
  readonly activity: ActivitySummary | undefined;
};

export type InitialLoad = {
  readonly sessions: readonly SessionSummary[];
  readonly sessionView: SessionView | undefined;
  readonly snapshot: Snapshots;
  /** 调度列表读取失败的原始消息；文案由调用方按语言字典组装。 */
  readonly scheduleError: string | undefined;
  readonly lastRunId: string | undefined;
  /** 逐资源状态，供界面独立展示 loading/error/data。 */
  readonly resources?: InitialResources;
  readonly sessionError?: string;
  readonly sessionOpenError?: string;
  readonly model?: RuntimeConfigGetResponse | undefined;
  readonly modelError?: string;
};

export function loadingResource<T>(): Resource<T> {
  return { status: 'loading', loading: true, data: undefined, error: undefined };
}

export function readyResource<T>(data: T): Resource<T> {
  return { status: 'ready', loading: false, data, error: undefined };
}

export function errorResource<T>(error: ResourceError): Resource<T> {
  return { status: 'error', loading: false, data: undefined, error };
}

export function isResourceLoading<T>(resource: Resource<T>): boolean {
  return resource.loading;
}

export function isResourceReady<T>(resource: Resource<T>): resource is Resource<T> & {
  readonly data: T;
} {
  return resource.status === 'ready' && resource.data !== undefined;
}

export function isResourceError<T>(resource: Resource<T>): boolean {
  return resource.status === 'error';
}

export function createInitialResources(): InitialResources {
  return {
    sessions: loadingResource<readonly SessionSummary[]>(),
    openSession: loadingResource<SessionView | undefined>(),
    capability: loadingResource<CapabilitySnapshot | undefined>(),
    schedules: loadingResource<readonly ScheduleSummary[]>(),
    activity: loadingResource<ActivitySummary | undefined>(),
    model: loadingResource<RuntimeConfigGetResponse | undefined>(),
  };
}

/** 调用单通道并归一成资源状态；信封失败与 bridge 抛错都成为资源错误。 */
export async function loadResource<T>(
  bridge: InitialBridge,
  channel: InvokeChannelName,
  payload: unknown,
): Promise<Resource<T>> {
  try {
    const response = await bridge.invoke(channel, payload);
    if (!response.ok) {
      return errorResource<T>({ code: response.code, message: response.message });
    }
    return readyResource(response.data as T);
  } catch (error) {
    return errorResource<T>({
      code: 'IPC_INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function loadSessionOpen(
  bridge: InitialBridge,
  sessionId: string,
): Promise<Resource<SessionView | undefined>> {
  return loadResource<SessionView | undefined>(bridge, 'capyagent:session:open', { sessionId });
}

export type InitialLoadOptions = {
  /** 指定要打开的会话；缺省取会话列表第一条。 */
  readonly openSessionId?: string;
  /** 每次资源状态变化（loading → ready/error）时回调。 */
  readonly onResource?: (key: InitialResourceKey, resource: Resource<unknown>) => void;
};

export type InitialLoadHandle = {
  /** Current resource snapshot (all resources start in loading state). */
  readonly resources: InitialResources;
  readonly ready: Promise<InitialResources>;
  reload(key: Exclude<InitialResourceKey, 'openSession'>): Promise<Resource<unknown>>;
  retryOpen(sessionId?: string): Promise<Resource<SessionView | undefined>>;
};

type MutableResources = {
  sessions: Resource<readonly SessionSummary[]>;
  openSession: Resource<SessionView | undefined>;
  capability: Resource<CapabilitySnapshot | undefined>;
  schedules: Resource<readonly ScheduleSummary[]>;
  activity: Resource<ActivitySummary | undefined>;
  model: Resource<RuntimeConfigGetResponse | undefined>;
};

/**
 * Start all first-screen resources concurrently. `ready` resolves only after
 * every independent resource settled, but no failure short-circuits another
 * resource. `retryOpen` re-runs only `session:open`.
 */
export function startInitialLoad(
  bridge: InitialBridge,
  options: InitialLoadOptions = {},
): InitialLoadHandle {
  const state: MutableResources = {
    sessions: loadingResource<readonly SessionSummary[]>(),
    openSession: loadingResource<SessionView | undefined>(),
    capability: loadingResource<CapabilitySnapshot | undefined>(),
    schedules: loadingResource<readonly ScheduleSummary[]>(),
    activity: loadingResource<ActivitySummary | undefined>(),
    model: loadingResource<RuntimeConfigGetResponse | undefined>(),
  };
  const emit = (key: InitialResourceKey, value: Resource<unknown>): void => {
    try {
      options.onResource?.(key, value);
    } catch {
      // Observer errors must not stop other resources from loading.
    }
  };
  const set = <K extends keyof MutableResources>(
    key: K,
    value: MutableResources[K],
  ): MutableResources[K] => {
    state[key] = value;
    emit(key, value as Resource<unknown>);
    return value;
  };

  const loadIndependent = async (
    key: Exclude<InitialResourceKey, 'openSession'>,
    channel: InvokeChannelName,
    payload: unknown,
  ): Promise<void> => {
    const next = await loadResource<unknown>(bridge, channel, payload);
    if (key === 'schedules') {
      set(key, next as Resource<readonly ScheduleSummary[]>);
    } else if (key === 'sessions') {
      set(key, next as Resource<readonly SessionSummary[]>);
    } else if (key === 'capability') {
      set(key, next as Resource<CapabilitySnapshot | undefined>);
    } else if (key === 'activity') {
      set(key, next as Resource<ActivitySummary | undefined>);
    } else {
      set(key, next as Resource<RuntimeConfigGetResponse | undefined>);
    }
  };

  const openSession = async (
    sessionId: string | undefined,
  ): Promise<Resource<SessionView | undefined>> => {
    if (sessionId === undefined) {
      return set('openSession', readyResource<SessionView | undefined>(undefined));
    }
    const next = await loadSessionOpen(bridge, sessionId);
    return set('openSession', next);
  };

  const retryOpen = async (sessionId?: string): Promise<Resource<SessionView | undefined>> => {
    set('openSession', loadingResource<SessionView | undefined>());
    const chosen = sessionId ?? options.openSessionId ?? state.sessions.data?.[0]?.sessionId;
    return openSession(chosen);
  };

  const sessionsTask = loadIndependent('sessions', 'capyagent:session:list', {}).then(async () => {
    if (state.sessions.status !== 'ready') {
      set('openSession', readyResource<SessionView | undefined>(undefined));
      return;
    }
    const chosen = options.openSessionId ?? state.sessions.data?.[0]?.sessionId;
    await openSession(chosen);
  });

  const tasks = [
    sessionsTask,
    loadIndependent('capability', 'capyagent:capability:get', {}),
    loadIndependent('schedules', 'capyagent:schedule:list', {}),
    loadIndependent('activity', 'capyagent:activity:today', {}),
    loadIndependent('model', 'capyagent:runtime-config:get', {}),
  ];

  const ready = Promise.all(tasks).then(() => state as InitialResources);

  const reload = async (
    key: Exclude<InitialResourceKey, 'openSession'>,
  ): Promise<Resource<unknown>> => {
    const channels: Record<
      Exclude<InitialResourceKey, 'openSession'>,
      { channel: InvokeChannelName; payload: unknown }
    > = {
      sessions: { channel: 'capyagent:session:list', payload: {} },
      capability: { channel: 'capyagent:capability:get', payload: {} },
      schedules: { channel: 'capyagent:schedule:list', payload: {} },
      activity: { channel: 'capyagent:activity:today', payload: {} },
      model: { channel: 'capyagent:runtime-config:get', payload: {} },
    };
    const spec = channels[key];
    if (key === 'sessions') set(key, loadingResource<readonly SessionSummary[]>());
    else if (key === 'capability') set(key, loadingResource<CapabilitySnapshot | undefined>());
    else if (key === 'schedules') set(key, loadingResource<readonly ScheduleSummary[]>());
    else if (key === 'activity') set(key, loadingResource<ActivitySummary | undefined>());
    else set(key, loadingResource<RuntimeConfigGetResponse | undefined>());
    const next = await loadResource<unknown>(bridge, spec.channel, spec.payload);
    if (key === 'sessions') set(key, next as Resource<readonly SessionSummary[]>);
    else if (key === 'capability') set(key, next as Resource<CapabilitySnapshot | undefined>);
    else if (key === 'schedules') set(key, next as Resource<readonly ScheduleSummary[]>);
    else if (key === 'activity') set(key, next as Resource<ActivitySummary | undefined>);
    else set(key, next as Resource<RuntimeConfigGetResponse | undefined>);
    return state[key] as Resource<unknown>;
  };

  return {
    get resources(): InitialResources {
      return state as InitialResources;
    },
    ready,
    reload,
    retryOpen,
  };
}

export async function loadInitialResources(
  bridge: InitialBridge,
  options: InitialLoadOptions = {},
): Promise<InitialResources> {
  return startInitialLoad(bridge, options).ready;
}

/** Backwards-compatible aggregate used by the current App hydration path. */
export async function loadInitialState(
  bridge: InitialBridge,
  options: InitialLoadOptions = {},
): Promise<InitialLoad | undefined> {
  const resources = await loadInitialResources(bridge, options);
  const sessions = resources.sessions.data ?? [];
  const first = sessions[0];
  return {
    sessions,
    sessionView: resources.openSession.data,
    snapshot: {
      capability: resources.capability.data,
      schedules: resources.schedules.data ?? [],
      activity: resources.activity.data,
    },
    scheduleError: resources.schedules.error?.message,
    lastRunId: first?.lastRun?.runId,
    resources,
    ...(resources.sessions.error === undefined
      ? {}
      : { sessionError: resources.sessions.error.message }),
    ...(resources.openSession.error === undefined
      ? {}
      : { sessionOpenError: resources.openSession.error.message }),
    model: resources.model.data,
    ...(resources.model.error === undefined ? {} : { modelError: resources.model.error.message }),
  };
}
