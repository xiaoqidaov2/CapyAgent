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
  listSessions(): Awaitable<InvokeResponseOf<'capyagent:session:list'>>;
  openSession(payload: InvokeRequestOf<'capyagent:session:open'>): Awaitable<SessionView>;
  resumeSession(
    payload: InvokeRequestOf<'capyagent:session:resume'>,
  ): Awaitable<InvokeResponseOf<'capyagent:session:resume'>>;
  submitGoal(payload: GoalSubmitRequest): Awaitable<GoalAcceptance>;
  checkWorkspace(
    payload: InvokeRequestOf<'capyagent:workspace:check'>,
  ): Awaitable<InvokeResponseOf<'capyagent:workspace:check'>>;
  chooseWorkspace(
    payload: InvokeRequestOf<'capyagent:workspace:choose'>,
  ): Awaitable<InvokeResponseOf<'capyagent:workspace:choose'>>;
  choosePath(
    payload: InvokeRequestOf<'capyagent:path:choose'>,
  ): Awaitable<InvokeResponseOf<'capyagent:path:choose'>>;
  startRecording(
    payload: InvokeRequestOf<'capyagent:record:start'>,
  ): Awaitable<InvokeResponseOf<'capyagent:record:start'>>;
  stopRecording(
    payload: InvokeRequestOf<'capyagent:record:stop'>,
  ): Awaitable<InvokeResponseOf<'capyagent:record:stop'>>;
  recordingStatus(
    payload: InvokeRequestOf<'capyagent:record:status'>,
  ): Awaitable<InvokeResponseOf<'capyagent:record:status'>>;
  subscribeRun(
    payload: InvokeRequestOf<'capyagent:run:subscribe'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:subscribe'>>;
  runSnapshot(
    payload: InvokeRequestOf<'capyagent:run:snapshot'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:snapshot'>>;
  runEvidence(
    payload: InvokeRequestOf<'capyagent:run:evidence'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:evidence'>>;
  correctRun(
    payload: InvokeRequestOf<'capyagent:run:correct'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:correct'>>;
  stopRun(payload: InvokeRequestOf<'capyagent:run:stop'>): Awaitable<StopReceipt>;
  interruptStep(
    payload: InvokeRequestOf<'capyagent:run:interruptStep'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:interruptStep'>>;
  cancelWorker(
    payload: InvokeRequestOf<'capyagent:run:cancelWorker'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:cancelWorker'>>;
  pauseRun(payload: InvokeRequestOf<'capyagent:run:pause'>): Awaitable<null>;
  resumeRun(
    payload: InvokeRequestOf<'capyagent:run:resume'>,
  ): Awaitable<InvokeResponseOf<'capyagent:run:resume'>>;
  getCandidate(payload: InvokeRequestOf<'capyagent:candidate:get'>): Awaitable<CandidateView>;
  editCandidate(
    payload: InvokeRequestOf<'capyagent:candidate:edit'>,
  ): Awaitable<{ candidateId: string }>;
  publishCandidate(
    payload: InvokeRequestOf<'capyagent:candidate:publish'>,
  ): Awaitable<InvokeResponseOf<'capyagent:candidate:publish'>>;
  validateCandidate(
    payload: InvokeRequestOf<'capyagent:candidate:validate'>,
  ): Awaitable<InvokeResponseOf<'capyagent:candidate:validate'>>;
  cancelCandidateValidation(
    payload: InvokeRequestOf<'capyagent:candidate:validate:cancel'>,
  ): Awaitable<InvokeResponseOf<'capyagent:candidate:validate:cancel'>>;
  rejectCandidate(payload: InvokeRequestOf<'capyagent:candidate:reject'>): Awaitable<null>;
  respondAuthorization(
    payload: InvokeRequestOf<'capyagent:auth:respond'>,
  ): Awaitable<InvokeResponseOf<'capyagent:auth:respond'>>;
  getPolicy(
    payload: InvokeRequestOf<'capyagent:policy:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:policy:get'>>;
  setPolicyMode(
    payload: InvokeRequestOf<'capyagent:policy:setMode'>,
  ): Awaitable<InvokeResponseOf<'capyagent:policy:setMode'>>;
  togglePolicyRule(
    payload: InvokeRequestOf<'capyagent:policy:toggleRule'>,
  ): Awaitable<InvokeResponseOf<'capyagent:policy:toggleRule'>>;
  deletePolicyRule(
    payload: InvokeRequestOf<'capyagent:policy:deleteRule'>,
  ): Awaitable<InvokeResponseOf<'capyagent:policy:deleteRule'>>;
  revokeAllPolicyRules(
    payload: InvokeRequestOf<'capyagent:policy:revokeAll'>,
  ): Awaitable<InvokeResponseOf<'capyagent:policy:revokeAll'>>;
  getCapability(
    payload: InvokeRequestOf<'capyagent:capability:get'>,
  ): Awaitable<CapabilitySnapshot>;
  listWindows(
    payload: InvokeRequestOf<'capyagent:capability:listWindows'>,
  ): Awaitable<InvokeResponseOf<'capyagent:capability:listWindows'>>;
  bindWindow(payload: InvokeRequestOf<'capyagent:capability:bind'>): Awaitable<{ jobId: string }>;
  reprobe(payload: InvokeRequestOf<'capyagent:capability:reprobe'>): Awaitable<{ jobId: string }>;
  getBudget(
    payload: InvokeRequestOf<'capyagent:budget:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:budget:get'>>;
  listSchedules(
    payload: InvokeRequestOf<'capyagent:schedule:list'>,
  ): Awaitable<InvokeResponseOf<'capyagent:schedule:list'>>;
  createSchedule(
    payload: InvokeRequestOf<'capyagent:schedule:create'>,
  ): Awaitable<InvokeResponseOf<'capyagent:schedule:create'>>;
  cancelSchedule(
    payload: InvokeRequestOf<'capyagent:schedule:cancel'>,
  ): Awaitable<InvokeResponseOf<'capyagent:schedule:cancel'>>;
  todayActivity(
    payload: InvokeRequestOf<'capyagent:activity:today'>,
  ): Awaitable<InvokeResponseOf<'capyagent:activity:today'>>;
  getRuntimeConfig(
    payload: InvokeRequestOf<'capyagent:runtime-config:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:runtime-config:get'>>;
  saveRuntimeConfig(
    payload: InvokeRequestOf<'capyagent:runtime-config:save'>,
  ): Awaitable<InvokeResponseOf<'capyagent:runtime-config:save'>>;
  openRuntimeConfig(
    payload: InvokeRequestOf<'capyagent:runtime-config:open'>,
  ): Awaitable<InvokeResponseOf<'capyagent:runtime-config:open'>>;
  stageModel(
    payload: InvokeRequestOf<'capyagent:model:stage'>,
    senderId?: string,
  ): Awaitable<InvokeResponseOf<'capyagent:model:stage'>>;
  discoverModels(
    payload: InvokeRequestOf<'capyagent:model:discover'>,
    senderId?: string,
  ): Awaitable<InvokeResponseOf<'capyagent:model:discover'>>;
  saveModelConfig(
    payload: InvokeRequestOf<'capyagent:model:save'>,
    senderId?: string,
  ): Awaitable<InvokeResponseOf<'capyagent:model:save'>>;
  /** Main-process window lifecycle hook: revoke staged handles and abort discovery. */
  releaseModelSender(senderId: string): Awaitable<void>;
  listAssets(
    payload: InvokeRequestOf<'capyagent:asset:list'>,
  ): Awaitable<InvokeResponseOf<'capyagent:asset:list'>>;
  getAsset(
    payload: InvokeRequestOf<'capyagent:asset:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:asset:get'>>;
  assetVersions(
    payload: InvokeRequestOf<'capyagent:asset:versions'>,
  ): Awaitable<InvokeResponseOf<'capyagent:asset:versions'>>;
  getSettings(
    payload: InvokeRequestOf<'capyagent:settings:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:settings:get'>>;
  setSettings(
    payload: InvokeRequestOf<'capyagent:settings:set'>,
  ): Awaitable<InvokeResponseOf<'capyagent:settings:set'>>;
  listLogs(
    payload: InvokeRequestOf<'capyagent:logs:list'>,
  ): Awaitable<InvokeResponseOf<'capyagent:logs:list'>>;
  readLog(
    payload: InvokeRequestOf<'capyagent:logs:read'>,
  ): Awaitable<InvokeResponseOf<'capyagent:logs:read'>>;
  listMemory(
    payload: InvokeRequestOf<'capyagent:memory:list'>,
  ): Awaitable<InvokeResponseOf<'capyagent:memory:list'>>;
  saveMemory(
    payload: InvokeRequestOf<'capyagent:memory:save'>,
  ): Awaitable<InvokeResponseOf<'capyagent:memory:save'>>;
  forgetMemory(
    payload: InvokeRequestOf<'capyagent:memory:forget'>,
  ): Awaitable<InvokeResponseOf<'capyagent:memory:forget'>>;
  registerPlugin(
    payload: InvokeRequestOf<'capyagent:plugin:register'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:register'>>;
  listPlugins(
    payload: InvokeRequestOf<'capyagent:plugin:list'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:list'>>;
  enablePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:enable'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:enable'>>;
  disablePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:disable'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:disable'>>;
  removePlugin(
    payload: InvokeRequestOf<'capyagent:plugin:remove'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:remove'>>;
  pluginDisclosure(
    payload: InvokeRequestOf<'capyagent:plugin:disclosure'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plugin:disclosure'>>;
  getPlan(
    payload: InvokeRequestOf<'capyagent:plan:get'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plan:get'>>;
  revisePlan(
    payload: InvokeRequestOf<'capyagent:plan:revise'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plan:revise'>>;
  acceptPlan(
    payload: InvokeRequestOf<'capyagent:plan:accept'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plan:accept'>>;
  rejectPlan(
    payload: InvokeRequestOf<'capyagent:plan:reject'>,
  ): Awaitable<InvokeResponseOf<'capyagent:plan:reject'>>;
};

/** 事件推送出口：主进程 → 渲染进程，只走两个白名单事件通道。 */
export type EventSink = {
  runEvent(batch: RunEventBatch): void;
  capabilityEvent(event: CapabilityEvent): void;
};

/** 通道 → 服务方法名。类型检查保证每个白名单通道都有落点。 */
export const CHANNEL_METHOD: Readonly<Record<InvokeChannelName, keyof GuiService>> = {
  'capyagent:session:list': 'listSessions',
  'capyagent:session:open': 'openSession',
  'capyagent:session:resume': 'resumeSession',
  'capyagent:goal:submit': 'submitGoal',
  'capyagent:workspace:check': 'checkWorkspace',
  'capyagent:workspace:choose': 'chooseWorkspace',
  'capyagent:path:choose': 'choosePath',
  'capyagent:record:start': 'startRecording',
  'capyagent:record:stop': 'stopRecording',
  'capyagent:record:status': 'recordingStatus',
  'capyagent:run:subscribe': 'subscribeRun',
  'capyagent:run:snapshot': 'runSnapshot',
  'capyagent:run:evidence': 'runEvidence',
  'capyagent:run:correct': 'correctRun',
  'capyagent:run:stop': 'stopRun',
  'capyagent:run:interruptStep': 'interruptStep',
  'capyagent:run:cancelWorker': 'cancelWorker',
  'capyagent:run:pause': 'pauseRun',
  'capyagent:run:resume': 'resumeRun',
  'capyagent:candidate:get': 'getCandidate',
  'capyagent:candidate:edit': 'editCandidate',
  'capyagent:candidate:publish': 'publishCandidate',
  'capyagent:candidate:validate': 'validateCandidate',
  'capyagent:candidate:validate:cancel': 'cancelCandidateValidation',
  'capyagent:candidate:reject': 'rejectCandidate',
  'capyagent:auth:respond': 'respondAuthorization',
  'capyagent:policy:get': 'getPolicy',
  'capyagent:policy:setMode': 'setPolicyMode',
  'capyagent:policy:toggleRule': 'togglePolicyRule',
  'capyagent:policy:deleteRule': 'deletePolicyRule',
  'capyagent:policy:revokeAll': 'revokeAllPolicyRules',
  'capyagent:capability:get': 'getCapability',
  'capyagent:capability:listWindows': 'listWindows',
  'capyagent:capability:bind': 'bindWindow',
  'capyagent:capability:reprobe': 'reprobe',
  'capyagent:budget:get': 'getBudget',
  'capyagent:schedule:list': 'listSchedules',
  'capyagent:schedule:create': 'createSchedule',
  'capyagent:schedule:cancel': 'cancelSchedule',
  'capyagent:activity:today': 'todayActivity',
  'capyagent:runtime-config:get': 'getRuntimeConfig',
  'capyagent:runtime-config:save': 'saveRuntimeConfig',
  'capyagent:runtime-config:open': 'openRuntimeConfig',
  'capyagent:model:stage': 'stageModel',
  'capyagent:model:discover': 'discoverModels',
  'capyagent:model:save': 'saveModelConfig',
  'capyagent:asset:list': 'listAssets',
  'capyagent:asset:get': 'getAsset',
  'capyagent:asset:versions': 'assetVersions',
  'capyagent:settings:get': 'getSettings',
  'capyagent:settings:set': 'setSettings',
  'capyagent:logs:list': 'listLogs',
  'capyagent:logs:read': 'readLog',
  'capyagent:memory:list': 'listMemory',
  'capyagent:memory:save': 'saveMemory',
  'capyagent:memory:forget': 'forgetMemory',
  'capyagent:plugin:register': 'registerPlugin',
  'capyagent:plugin:list': 'listPlugins',
  'capyagent:plugin:enable': 'enablePlugin',
  'capyagent:plugin:disable': 'disablePlugin',
  'capyagent:plugin:remove': 'removePlugin',
  'capyagent:plugin:disclosure': 'pluginDisclosure',
  'capyagent:plan:get': 'getPlan',
  'capyagent:plan:revise': 'revisePlan',
  'capyagent:plan:accept': 'acceptPlan',
  'capyagent:plan:reject': 'rejectPlan',
};
