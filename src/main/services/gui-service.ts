/** 主进程对渲染进程暴露的能力（TRD §7.2 首版通道清单）。 */
import type {
  CandidateView,
  CapabilityEvent,
  CapabilitySnapshot,
  GoalAcceptance,
  GoalSubmitRequest,
  InvokeChannelName,
  InvokeRequestOf,
  InvokeResponseOf,
  RunEventBatch,
  SessionView,
  StopReceipt,
} from '../../contracts/ipc.js';

/**
 * 每个方法对应一个 invoke 通道的载荷；路由层负责信封与 Zod 校验，服务层只管语义。
 * 首版只接线三张卡片与三栏所需通道；未接线语义的通道返回明确的失败信封，不伪造数据。
 *
 * 返回值统一允许 `Promise`：真实服务读资产库、设备与运行结果都是异步的，演示服务
 * 保持同步返回；路由层本来就 `await`，两种实现可以直接互换。
 */

/** 服务方法可以同步返回，也可以返回 Promise。 */
export type Awaitable<T> = T | Promise<T>;

export type GuiService = {
  listSessions(): Awaitable<InvokeResponseOf<'lingyi:session:list'>>;
  openSession(payload: InvokeRequestOf<'lingyi:session:open'>): Awaitable<SessionView>;
  submitGoal(payload: GoalSubmitRequest): Awaitable<GoalAcceptance>;
  checkWorkspace(
    payload: InvokeRequestOf<'lingyi:workspace:check'>,
  ): Awaitable<InvokeResponseOf<'lingyi:workspace:check'>>;
  chooseWorkspace(
    payload: InvokeRequestOf<'lingyi:workspace:choose'>,
  ): Awaitable<InvokeResponseOf<'lingyi:workspace:choose'>>;
  choosePath(
    payload: InvokeRequestOf<'lingyi:path:choose'>,
  ): Awaitable<InvokeResponseOf<'lingyi:path:choose'>>;
  startRecording(
    payload: InvokeRequestOf<'lingyi:record:start'>,
  ): Awaitable<InvokeResponseOf<'lingyi:record:start'>>;
  stopRecording(
    payload: InvokeRequestOf<'lingyi:record:stop'>,
  ): Awaitable<InvokeResponseOf<'lingyi:record:stop'>>;
  recordingStatus(
    payload: InvokeRequestOf<'lingyi:record:status'>,
  ): Awaitable<InvokeResponseOf<'lingyi:record:status'>>;
  subscribeRun(
    payload: InvokeRequestOf<'lingyi:run:subscribe'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:subscribe'>>;
  runSnapshot(
    payload: InvokeRequestOf<'lingyi:run:snapshot'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:snapshot'>>;
  runEvidence(
    payload: InvokeRequestOf<'lingyi:run:evidence'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:evidence'>>;
  correctRun(
    payload: InvokeRequestOf<'lingyi:run:correct'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:correct'>>;
  stopRun(payload: InvokeRequestOf<'lingyi:run:stop'>): Awaitable<StopReceipt>;
  interruptStep(
    payload: InvokeRequestOf<'lingyi:run:interruptStep'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:interruptStep'>>;
  pauseRun(payload: InvokeRequestOf<'lingyi:run:pause'>): Awaitable<null>;
  resumeRun(
    payload: InvokeRequestOf<'lingyi:run:resume'>,
  ): Awaitable<InvokeResponseOf<'lingyi:run:resume'>>;
  getCandidate(payload: InvokeRequestOf<'lingyi:candidate:get'>): Awaitable<CandidateView>;
  editCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:edit'>,
  ): Awaitable<{ candidateId: string }>;
  publishCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:publish'>,
  ): Awaitable<InvokeResponseOf<'lingyi:candidate:publish'>>;
  validateCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:validate'>,
  ): Awaitable<InvokeResponseOf<'lingyi:candidate:validate'>>;
  cancelCandidateValidation(
    payload: InvokeRequestOf<'lingyi:candidate:validate:cancel'>,
  ): Awaitable<InvokeResponseOf<'lingyi:candidate:validate:cancel'>>;
  rejectCandidate(payload: InvokeRequestOf<'lingyi:candidate:reject'>): Awaitable<null>;
  respondAuthorization(
    payload: InvokeRequestOf<'lingyi:auth:respond'>,
  ): Awaitable<InvokeResponseOf<'lingyi:auth:respond'>>;
  getCapability(payload: InvokeRequestOf<'lingyi:capability:get'>): Awaitable<CapabilitySnapshot>;
  listWindows(
    payload: InvokeRequestOf<'lingyi:capability:listWindows'>,
  ): Awaitable<InvokeResponseOf<'lingyi:capability:listWindows'>>;
  bindWindow(payload: InvokeRequestOf<'lingyi:capability:bind'>): Awaitable<{ jobId: string }>;
  reprobe(payload: InvokeRequestOf<'lingyi:capability:reprobe'>): Awaitable<{ jobId: string }>;
  getBudget(
    payload: InvokeRequestOf<'lingyi:budget:get'>,
  ): Awaitable<InvokeResponseOf<'lingyi:budget:get'>>;
  listSchedules(
    payload: InvokeRequestOf<'lingyi:schedule:list'>,
  ): Awaitable<InvokeResponseOf<'lingyi:schedule:list'>>;
  createSchedule(
    payload: InvokeRequestOf<'lingyi:schedule:create'>,
  ): Awaitable<InvokeResponseOf<'lingyi:schedule:create'>>;
  cancelSchedule(
    payload: InvokeRequestOf<'lingyi:schedule:cancel'>,
  ): Awaitable<InvokeResponseOf<'lingyi:schedule:cancel'>>;
  todayActivity(
    payload: InvokeRequestOf<'lingyi:activity:today'>,
  ): Awaitable<InvokeResponseOf<'lingyi:activity:today'>>;
  getRuntimeConfig(
    payload: InvokeRequestOf<'lingyi:runtime-config:get'>,
  ): Awaitable<InvokeResponseOf<'lingyi:runtime-config:get'>>;
  saveRuntimeConfig(
    payload: InvokeRequestOf<'lingyi:runtime-config:save'>,
  ): Awaitable<InvokeResponseOf<'lingyi:runtime-config:save'>>;
  openRuntimeConfig(
    payload: InvokeRequestOf<'lingyi:runtime-config:open'>,
  ): Awaitable<InvokeResponseOf<'lingyi:runtime-config:open'>>;
  listAssets(
    payload: InvokeRequestOf<'lingyi:asset:list'>,
  ): Awaitable<InvokeResponseOf<'lingyi:asset:list'>>;
  getAsset(
    payload: InvokeRequestOf<'lingyi:asset:get'>,
  ): Awaitable<InvokeResponseOf<'lingyi:asset:get'>>;
  assetVersions(
    payload: InvokeRequestOf<'lingyi:asset:versions'>,
  ): Awaitable<InvokeResponseOf<'lingyi:asset:versions'>>;
  getSettings(
    payload: InvokeRequestOf<'lingyi:settings:get'>,
  ): Awaitable<InvokeResponseOf<'lingyi:settings:get'>>;
  setSettings(
    payload: InvokeRequestOf<'lingyi:settings:set'>,
  ): Awaitable<InvokeResponseOf<'lingyi:settings:set'>>;
  listLogs(
    payload: InvokeRequestOf<'lingyi:logs:list'>,
  ): Awaitable<InvokeResponseOf<'lingyi:logs:list'>>;
  readLog(
    payload: InvokeRequestOf<'lingyi:logs:read'>,
  ): Awaitable<InvokeResponseOf<'lingyi:logs:read'>>;
};

/** 事件推送出口：主进程 → 渲染进程，只走两个白名单事件通道。 */
export type EventSink = {
  runEvent(batch: RunEventBatch): void;
  capabilityEvent(event: CapabilityEvent): void;
};

/** 通道 → 服务方法名。类型检查保证每个白名单通道都有落点。 */
export const CHANNEL_METHOD: Readonly<Record<InvokeChannelName, keyof GuiService>> = {
  'lingyi:session:list': 'listSessions',
  'lingyi:session:open': 'openSession',
  'lingyi:goal:submit': 'submitGoal',
  'lingyi:workspace:check': 'checkWorkspace',
  'lingyi:workspace:choose': 'chooseWorkspace',
  'lingyi:path:choose': 'choosePath',
  'lingyi:record:start': 'startRecording',
  'lingyi:record:stop': 'stopRecording',
  'lingyi:record:status': 'recordingStatus',
  'lingyi:run:subscribe': 'subscribeRun',
  'lingyi:run:snapshot': 'runSnapshot',
  'lingyi:run:evidence': 'runEvidence',
  'lingyi:run:correct': 'correctRun',
  'lingyi:run:stop': 'stopRun',
  'lingyi:run:interruptStep': 'interruptStep',
  'lingyi:run:pause': 'pauseRun',
  'lingyi:run:resume': 'resumeRun',
  'lingyi:candidate:get': 'getCandidate',
  'lingyi:candidate:edit': 'editCandidate',
  'lingyi:candidate:publish': 'publishCandidate',
  'lingyi:candidate:validate': 'validateCandidate',
  'lingyi:candidate:validate:cancel': 'cancelCandidateValidation',
  'lingyi:candidate:reject': 'rejectCandidate',
  'lingyi:auth:respond': 'respondAuthorization',
  'lingyi:capability:get': 'getCapability',
  'lingyi:capability:listWindows': 'listWindows',
  'lingyi:capability:bind': 'bindWindow',
  'lingyi:capability:reprobe': 'reprobe',
  'lingyi:budget:get': 'getBudget',
  'lingyi:schedule:list': 'listSchedules',
  'lingyi:schedule:create': 'createSchedule',
  'lingyi:schedule:cancel': 'cancelSchedule',
  'lingyi:activity:today': 'todayActivity',
  'lingyi:runtime-config:get': 'getRuntimeConfig',
  'lingyi:runtime-config:save': 'saveRuntimeConfig',
  'lingyi:runtime-config:open': 'openRuntimeConfig',
  'lingyi:asset:list': 'listAssets',
  'lingyi:asset:get': 'getAsset',
  'lingyi:asset:versions': 'assetVersions',
  'lingyi:settings:get': 'getSettings',
  'lingyi:settings:set': 'setSettings',
  'lingyi:logs:list': 'listLogs',
  'lingyi:logs:read': 'readLog',
};
