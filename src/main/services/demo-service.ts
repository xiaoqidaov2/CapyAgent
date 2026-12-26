import type { EffectRule, PolicyMode } from '../../contracts/effect.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { scopeSchema } from '../../contracts/execution.js';
import type {
  AuthReceipt,
  CandidateView,
  CapabilitySnapshot,
  GoalAcceptance,
  InvokeRequestOf,
  InvokeResponseOf,
  PolicyView,
  SequencedRunEvent,
  SessionSummary,
  SessionView,
  StopReceipt,
} from '../../contracts/ipc.js';
import {
  type MemoryFact,
  type MemoryTombstone,
  memoryPrivacyViolation,
  memoryScopeMatches,
} from '../../contracts/memory.js';
import type { RunReport } from '../../contracts/run.js';
import { PlanModeController } from '../../core/loop/plan-mode.js';
import {
  DEMO_NOW,
  demoActivity,
  demoAssetSummary,
  demoAssetView,
  demoBudgetSnapshot,
  demoCandidateView,
  demoCapability,
  demoEnvFingerprint,
  demoGameProfileRef,
  demoLogSources,
  demoRunEvents,
  demoSchedules,
  demoSessions,
  demoSessionsView,
  demoSettings,
  demoWorkflowSummary,
  demoWorkflowView,
} from './demo-fixtures.js';
import type { EventSink, GuiService } from './gui-service.js';

/**
 * 首版 GUI 服务（示例数据）：把 `docs/ui/DESIGN.md` 的三卡场景跑成一条可回放的事件流。
 *
 * 它是真实服务层（app/*）接线前的替身，契约不变：所有返回值都会在路由层过
 * `validateInvokeResponse`，因此示例数据不合规会当场失败而不是被界面悄悄吞掉。
 * 事件按 120ms 一条推送，seq 从 1 连续递增，渲染进程只用 `applyRunEvent` 折叠。
 */
export class DemoGuiService implements GuiService {
  private readonly sessions: SessionSummary[] = [...demoSessions];
  private readonly events: SequencedRunEvent[] = demoRunEvents().map((event, index) => ({
    seq: index + 1,
    event,
  }));
  private readonly delivered = new Set<string>();
  private readonly sink: EventSink;
  private candidate: CandidateView = demoCandidateView;
  private demoSchedules: InvokeResponseOf<'capyagent:schedule:list'> = [...demoSchedules];
  private demoScheduleSequence = demoSchedules.length;
  private authStatus: 'pending' | 'approved' | 'denied' | 'invalid' = 'pending';
  private authRecordedAt: string | undefined;
  private policyMode: PolicyMode = 'ask';
  private policyRules: EffectRule[] = [];
  private readonly memoryFacts = new Map<string, MemoryFact>();
  private readonly memoryTombstones = new Map<string, MemoryTombstone>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cursor = 0;
  private stoppedAt: string | undefined;
  private readonly planController: PlanModeController;

  constructor(sink: EventSink) {
    this.sink = sink;
    const demoScope = scopeSchema.parse({
      workspaceRoots: [],
      appIds: [],
      accountAliases: [],
      effects: ['readFile', 'writeFile', 'tap', 'spawnAgent', 'invokePlugin'],
      networkOrigins: [],
      rev: 1,
    });
    this.planController = new PlanModeController({
      context: { sessionId: 'ses-01', target: null, scope: demoScope, configRev: 1 },
      clock: { now: () => Date.parse(DEMO_NOW) },
      events: { emit: () => undefined },
      idFactory: () => 'plan-demo',
      confirmationIdFactory: () => 'plan-confirm-demo',
    });
    this.planController.createDraft({
      goal: '只读调查后确认演示步骤',
      assumptions: ['演示环境没有真实窗口'],
      steps: [
        {
          id: 'inspect',
          dependsOn: [],
          effects: [{ kind: 'readFile', resource: 'demo', sideEffect: 'readOnly' }],
          verify: '读取演示数据',
          rollback: '无需回退',
        },
      ],
    });
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions];
  }

  openSession(_payload: InvokeRequestOf<'capyagent:session:open'>): SessionView {
    return demoSessionsView();
  }

  /**
   * 演示会话的恢复视图：只按示例数据回答 ready/terminal/missing，不伪造
   * checkpoint 或待确认副作用；真实恢复状态只来自 `restoreSession`。
   */
  resumeSession(
    payload: InvokeRequestOf<'capyagent:session:resume'>,
  ): InvokeResponseOf<'capyagent:session:resume'> {
    const view = demoSessionsView();
    const session = demoSessions.find((entry) => entry.sessionId === payload.sessionId);
    if (session === undefined) {
      return {
        schemaVersion: 1,
        sessionId: payload.sessionId,
        runId: payload.runId,
        status: 'missing',
        available: false,
        readOnly: true,
        blockedReason: 'session_missing',
        tailRepaired: false,
        pendingSideEffects: [],
        pendingActions: [],
        recoveredNotSent: [],
        items: [],
        requiresProbe: true,
        discarded: { leases: true, handles: true, approvals: true },
        checkpointPreserved: false,
      };
    }
    const run = view.runs.find((entry) => entry.runId === payload.runId);
    if (run === undefined) {
      return {
        schemaVersion: 1,
        sessionId: payload.sessionId,
        runId: payload.runId,
        source: 'gui',
        mode: session.mode,
        status: 'missing',
        available: false,
        readOnly: true,
        blockedReason: 'run_missing',
        tailRepaired: false,
        pendingSideEffects: [],
        pendingActions: [],
        recoveredNotSent: [],
        items: [],
        requiresProbe: true,
        discarded: { leases: true, handles: true, approvals: true },
        checkpointPreserved: false,
        sessionUpdatedAt: session.updatedAt,
      };
    }
    const base = {
      schemaVersion: 1 as const,
      sessionId: payload.sessionId,
      runId: payload.runId,
      source: 'gui' as const,
      mode: run.mode,
      tailRepaired: false,
      pendingSideEffects: [],
      pendingActions: [],
      recoveredNotSent: [],
      items: [...view.items],
      requiresProbe: true,
      discarded: { leases: true, handles: true, approvals: true } as const,
      checkpointPreserved: false,
      sessionUpdatedAt: session.updatedAt,
    };
    if (run.terminal !== undefined) {
      return {
        ...base,
        status: 'terminal',
        available: false,
        readOnly: true,
        terminal: run.terminal,
      };
    }
    return {
      ...base,
      status: 'ready',
      available: true,
      readOnly: false,
      resumedFrom: 0,
      traceSeq: 0,
    };
  }

  submitGoal(payload: InvokeRequestOf<'capyagent:goal:submit'>): GoalAcceptance {
    return {
      sessionId: payload.sessionId ?? 'ses-01',
      messageId: 'msg-01',
      runId: 'run-01',
      accepted: true,
    };
  }

  /** 演示模式没有文件夹对话框；工作区校验只按形状回答，不冒充真实磁盘检查。 */
  checkWorkspace(
    payload: InvokeRequestOf<'capyagent:workspace:check'>,
  ): InvokeResponseOf<'capyagent:workspace:check'> {
    const absolute = payload.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(payload.path);
    return absolute ? { ok: true, path: payload.path } : { ok: false, reason: 'not_absolute' };
  }

  chooseWorkspace(
    _payload: InvokeRequestOf<'capyagent:workspace:choose'>,
  ): InvokeResponseOf<'capyagent:workspace:choose'> {
    return { path: 'C:/Games/SlayTheSpire2' };
  }

  choosePath(
    payload: InvokeRequestOf<'capyagent:path:choose'>,
  ): InvokeResponseOf<'capyagent:path:choose'> {
    return {
      path:
        payload.kind === 'file'
          ? 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe'
          : 'C:/Games/SlayTheSpire2',
    };
  }

  /**
   * 演示数据里没有真实钩子：开始录制显式失败，绝不返回一段假 trace。
   * 状态如实回答「没有录制」，界面照常轮询不会炸。
   */
  startRecording(_payload: InvokeRequestOf<'capyagent:record:start'>): never {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      '演示模式不采集真实输入：录制需要真实 Windows 服务',
      { detail: 'input_hook_unavailable' },
    );
  }

  stopRecording(_payload: InvokeRequestOf<'capyagent:record:stop'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式没有可停止的录制');
  }

  recordingStatus(
    _payload: InvokeRequestOf<'capyagent:record:status'>,
  ): InvokeResponseOf<'capyagent:record:status'> {
    return { active: false };
  }

  subscribeRun(
    payload: InvokeRequestOf<'capyagent:run:subscribe'>,
  ): InvokeResponseOf<'capyagent:run:subscribe'> {
    const lastSeq = this.events.at(-1)?.seq ?? 0;
    this.cursor = Math.max(this.cursor, payload.fromSeq);
    this.schedule();
    return { lastSeq };
  }

  runSnapshot(
    _payload: InvokeRequestOf<'capyagent:run:snapshot'>,
  ): InvokeResponseOf<'capyagent:run:snapshot'> {
    return {
      report: this.buildReport(),
      lastSeq: this.events.at(-1)?.seq ?? 0,
      recent: this.events,
      pendingSideEffects: [],
    };
  }

  /** 演示数据：只展示一条示例工具证据，明确不是真实 Trace。 */
  runEvidence(
    payload: InvokeRequestOf<'capyagent:run:evidence'>,
  ): InvokeResponseOf<'capyagent:run:evidence'> {
    return {
      runId: payload.runId,
      steps: [
        {
          seq: 1,
          stepId: 'step-001',
          actionKind: 'readFile',
          status: 'success',
          sideEffect: 'readOnly',
          durationMs: 12,
          startedAt: '2026-12-11T04:54:18.000Z',
          summary: 'read package.json lines 1-7 of 7 (113B, file 113B)',
          truncated: false,
        },
      ],
    };
  }

  correctRun(
    payload: InvokeRequestOf<'capyagent:run:correct'>,
  ): InvokeResponseOf<'capyagent:run:correct'> {
    return {
      accepted: true,
      boundary: this.stoppedAt === undefined ? 'before_input' : 'after_input',
      effectAt: this.stoppedAt === undefined ? 'next_decision' : 'after_verify',
      maxWaitMs: payload.text.length > 0 ? 8000 : undefined,
    };
  }

  stopRun(_payload: InvokeRequestOf<'capyagent:run:stop'>): StopReceipt {
    this.stoppedAt = new Date().toISOString();
    this.clearTimer();
    return { stopRequestedAt: this.stoppedAt, boundary: 'before_input' };
  }

  interruptStep(
    _payload: InvokeRequestOf<'capyagent:run:interruptStep'>,
  ): InvokeResponseOf<'capyagent:run:interruptStep'> {
    return 'cancelled_before_input';
  }

  cancelWorker(
    _payload: InvokeRequestOf<'capyagent:run:cancelWorker'>,
  ): InvokeResponseOf<'capyagent:run:cancelWorker'> {
    return { accepted: false };
  }

  pauseRun(_payload: InvokeRequestOf<'capyagent:run:pause'>): null {
    return null;
  }

  resumeRun(
    _payload: InvokeRequestOf<'capyagent:run:resume'>,
  ): InvokeResponseOf<'capyagent:run:resume'> {
    return { resumed: true, pendingSideEffects: [], kind: 'continued' };
  }

  getCandidate(_payload: InvokeRequestOf<'capyagent:candidate:get'>): CandidateView {
    return this.candidate;
  }

  editCandidate(payload: InvokeRequestOf<'capyagent:candidate:edit'>): { candidateId: string } {
    // 编辑生成新候选（TRD §7.5.2）：只允许 Workflow 候选；Skill 候选走进化或导入。
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow') {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, 'Skill 候选不能在卡片内直接编辑');
    }
    const nextId = `${payload.candidateId}-edit`;
    this.candidate = {
      ...this.candidate,
      candidate: { ...source, candidateId: nextId, status: 'ready_for_review' },
    };
    return { candidateId: nextId };
  }

  publishCandidate(
    payload: InvokeRequestOf<'capyagent:candidate:publish'>,
  ): InvokeResponseOf<'capyagent:candidate:publish'> {
    const blocker = this.candidate.publishBlockers[0];
    if (blocker !== undefined) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, '存在发布阻塞项，不能发布', {
        detail: blocker.detail ?? blocker.code,
      });
    }
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow') {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, 'Skill 候选不能在卡片内发布');
    }
    this.candidate = {
      ...this.candidate,
      candidate: { ...source, status: 'published' },
    };
    return {
      candidateId: payload.candidateId,
      version: source.proposed.version,
      publishedAt: new Date().toISOString(),
    };
  }

  validateCandidate(
    payload: InvokeRequestOf<'capyagent:candidate:validate'>,
  ): InvokeResponseOf<'capyagent:candidate:validate'> {
    if (this.candidate.candidate.candidateId !== payload.candidateId) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, '候选记录不存在');
    }
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow' || source.validation === undefined) {
      throw new CapyAgentError(ERROR.CANDIDATE_INVALID, '演示候选没有可复跑的验证记录', {
        detail: 'validation_no_workflow',
      });
    }
    return source.validation;
  }

  cancelCandidateValidation(
    _payload: InvokeRequestOf<'capyagent:candidate:validate:cancel'>,
  ): InvokeResponseOf<'capyagent:candidate:validate:cancel'> {
    // 演示服务没有真实复跑，取消是幂等空操作。
    return null;
  }

  rejectCandidate(_payload: InvokeRequestOf<'capyagent:candidate:reject'>): null {
    const source = this.candidate.candidate;
    if (source.candidateType === 'workflow') {
      this.candidate = { ...this.candidate, candidate: { ...source, status: 'rejected' } };
    }
    return null;
  }

  respondAuthorization(payload: InvokeRequestOf<'capyagent:auth:respond'>): AuthReceipt {
    const recordedAt = new Date().toISOString();
    this.authStatus =
      payload.decision === 'approve_once' || payload.decision === 'create_rule'
        ? 'approved'
        : 'denied';
    this.authRecordedAt = recordedAt;
    return { authId: payload.authId, decision: payload.decision, recordedAt };
  }

  getPolicy(_payload: InvokeRequestOf<'capyagent:policy:get'>): PolicyView {
    return {
      mode: this.policyMode,
      rules: this.policyRules.map((rule) => ({ ...rule, argv: [...rule.argv] })),
    };
  }

  setPolicyMode(payload: InvokeRequestOf<'capyagent:policy:setMode'>): PolicyView {
    this.policyMode = payload.mode;
    return this.getPolicy({});
  }

  togglePolicyRule(payload: InvokeRequestOf<'capyagent:policy:toggleRule'>): PolicyView {
    const index = this.policyRules.findIndex((rule) => rule.ruleId === payload.ruleId);
    if (index === -1) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示规则不存在', {
        detail: 'rule_not_found',
      });
    }
    this.policyRules = this.policyRules.map((rule, index_) =>
      index_ === index ? { ...rule, disabled: payload.disabled } : rule,
    );
    return this.getPolicy({});
  }

  deletePolicyRule(payload: InvokeRequestOf<'capyagent:policy:deleteRule'>): PolicyView {
    if (!this.policyRules.some((rule) => rule.ruleId === payload.ruleId)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示规则不存在', {
        detail: 'rule_not_found',
      });
    }
    this.policyRules = this.policyRules.filter((rule) => rule.ruleId !== payload.ruleId);
    return this.getPolicy({});
  }

  revokeAllPolicyRules(_payload: InvokeRequestOf<'capyagent:policy:revokeAll'>): PolicyView {
    this.policyRules = [];
    return this.getPolicy({});
  }

  getCapability(_payload: InvokeRequestOf<'capyagent:capability:get'>): CapabilitySnapshot {
    return demoCapability;
  }

  listWindows(
    _payload: InvokeRequestOf<'capyagent:capability:listWindows'>,
  ): InvokeResponseOf<'capyagent:capability:listWindows'> {
    return [
      {
        hwndHex: '0x1a2b3c',
        pid: 4242,
        title: '示例游戏窗口',
        className: 'DemoGameWindow',
        processName: 'demo-game.exe',
        clientArea: { width: 1920, height: 1080 },
        dpi: 100,
        minimized: false,
      },
    ];
  }

  bindWindow(_payload: InvokeRequestOf<'capyagent:capability:bind'>): { jobId: string } {
    return { jobId: 'job-bind-01' };
  }

  reprobe(_payload: InvokeRequestOf<'capyagent:capability:reprobe'>): { jobId: string } {
    return { jobId: 'job-reprobe-01' };
  }

  getBudget(
    _payload: InvokeRequestOf<'capyagent:budget:get'>,
  ): InvokeResponseOf<'capyagent:budget:get'> {
    return { snapshot: demoBudgetSnapshot };
  }

  listSchedules(
    _payload: InvokeRequestOf<'capyagent:schedule:list'>,
  ): InvokeResponseOf<'capyagent:schedule:list'> {
    return [...this.demoSchedules];
  }

  createSchedule(
    payload: InvokeRequestOf<'capyagent:schedule:create'>,
  ): InvokeResponseOf<'capyagent:schedule:create'> {
    const scheduleId = `sch-demo-${++this.demoScheduleSequence}`;
    const summary = {
      scheduleId,
      name: payload.name,
      enabled: true,
      nextRunAt: new Date(Date.parse(DEMO_NOW) + 60_000).toISOString(),
    };
    this.demoSchedules = [...this.demoSchedules, summary];
    return summary;
  }

  cancelSchedule(
    payload: InvokeRequestOf<'capyagent:schedule:cancel'>,
  ): InvokeResponseOf<'capyagent:schedule:cancel'> {
    const next = this.demoSchedules.filter((entry) => entry.scheduleId !== payload.scheduleId);
    if (next.length === this.demoSchedules.length) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '示例调度任务不存在');
    }
    this.demoSchedules = next;
    return null;
  }

  todayActivity(
    _payload: InvokeRequestOf<'capyagent:activity:today'>,
  ): InvokeResponseOf<'capyagent:activity:today'> {
    return demoActivity;
  }

  /**
   * 演示只给出可评审的预填值，声明 `exists: false`；不会创建或读取任何真实
   * `gui-runtime.json`，保存也明确拒绝，避免把演示当成已经完成首启配置。
   */
  getRuntimeConfig(): InvokeResponseOf<'capyagent:runtime-config:get'> {
    return {
      path: 'demo/gui-runtime.json',
      exists: false,
      config: demoRuntimeConfig,
      error: null,
      credential: {
        envDetected: false,
        envNames: [],
        secretsDetected: false,
        keyFile: 'C:/CapyAgent/model-key.txt',
      },
    };
  }

  async saveRuntimeConfig(
    _payload: InvokeRequestOf<'capyagent:runtime-config:save'>,
  ): Promise<InvokeResponseOf<'capyagent:runtime-config:save'>> {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不会写入 gui-runtime.json');
  }

  openRuntimeConfig(): never {
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '演示模式没有可打开的配置文件');
  }

  stageModel(_payload: InvokeRequestOf<'capyagent:model:stage'>, _senderId?: string): never {
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      '演示模式不接收真实模型密钥：请使用真实服务配置端点',
      { detail: 'demo_stage_unavailable' },
    );
  }

  discoverModels(
    payload: InvokeRequestOf<'capyagent:model:discover'>,
  ): InvokeResponseOf<'capyagent:model:discover'> {
    return {
      revision: payload.revision,
      status: 'ok',
      models: [
        {
          id: 'demo-model',
          name: 'Demo Model',
          contextWindow: { value: 128_000, source: 'configured' },
          maxOutputTokens: { value: 8_192, source: 'configured' },
          imageInput: { value: true, source: 'configured' },
          tools: { value: true, source: 'configured' },
          pricing: {
            value: {
              inputPerMTok: 0,
              outputPerMTok: 0,
              cacheReadPerMTok: null,
              cacheWritePerMTok: null,
              currency: 'USD',
            },
            source: 'configured',
          },
          cache: { value: null, source: 'unknown' },
          status: 'candidate',
        },
      ],
      recommendedId: 'demo-model',
      requestId: 'demo-discovery',
      path: '/demo/models',
      reasons: ['demo_only'],
      catalogReadable: true,
      usable: true,
    };
  }

  saveModelConfig(
    payload: InvokeRequestOf<'capyagent:model:save'>,
  ): InvokeResponseOf<'capyagent:model:save'> {
    const selection = payload.selection ?? (payload.modelId.trim() === 'auto' ? 'auto' : 'pinned');
    return {
      savedAt: DEMO_NOW,
      revision: payload.revision,
      settings: {
        modelId: payload.modelId,
        selection,
        ...(payload.baseUrl === undefined ? {} : { baseUrl: payload.baseUrl }),
        ...(payload.contextWindowTokens === undefined || payload.contextWindowTokens === null
          ? {}
          : { contextWindowTokens: payload.contextWindowTokens }),
        ...(payload.maxOutputTokens === undefined || payload.maxOutputTokens === null
          ? {}
          : { maxOutputTokens: payload.maxOutputTokens }),
      },
      credential: {
        envDetected: false,
        envNames: [],
        secretsDetected: false,
      },
    };
  }

  releaseModelSender(_senderId: string): void {
    // Demo mode never stages model credentials.
  }

  listAssets(
    payload: InvokeRequestOf<'capyagent:asset:list'>,
  ): InvokeResponseOf<'capyagent:asset:list'> {
    const assets = [demoAssetSummary, demoWorkflowSummary];
    const query = payload.query?.toLowerCase();
    return assets
      .filter((asset) => payload.kind === undefined || asset.kind === payload.kind)
      .filter((asset) => query === undefined || asset.assetId.toLowerCase().includes(query))
      .map((asset) => ({ ...asset, versions: asset.versions.map((entry) => ({ ...entry })) }));
  }

  getAsset(
    payload: InvokeRequestOf<'capyagent:asset:get'>,
  ): InvokeResponseOf<'capyagent:asset:get'> {
    const views = [demoAssetView, demoWorkflowView];
    const view = views.find((entry) => entry.assetId === payload.assetId);
    const version = payload.version ?? view?.version;
    if (view === undefined || version !== view.version) {
      throw new CapyAgentError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `演示资产不存在：${payload.assetId}@${version ?? 'current'}`,
      );
    }
    return view;
  }

  assetVersions(
    payload: InvokeRequestOf<'capyagent:asset:versions'>,
  ): InvokeResponseOf<'capyagent:asset:versions'> {
    const asset = [demoAssetSummary, demoWorkflowSummary].find(
      (entry) => entry.assetId === payload.assetId,
    );
    if (asset === undefined) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `演示资产不存在：${payload.assetId}`);
    }
    return asset.versions.map((entry) => ({ ...entry }));
  }

  getSettings(
    _payload: InvokeRequestOf<'capyagent:settings:get'>,
  ): InvokeResponseOf<'capyagent:settings:get'> {
    return { ...demoSettings };
  }

  /** 演示模式不写设置，也不伪造审计；错误带 `unwired` 让路由层保留中文说明。 */
  async setSettings(
    _payload: InvokeRequestOf<'capyagent:settings:set'>,
  ): Promise<InvokeResponseOf<'capyagent:settings:set'>> {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不会写入设置', {
      detail: 'unwired',
    });
  }

  listLogs(
    payload: InvokeRequestOf<'capyagent:logs:list'>,
  ): InvokeResponseOf<'capyagent:logs:list'> {
    return demoLogSources
      .map((source) => source.summary)
      .filter((summary) => payload.area === undefined || summary.area === payload.area);
  }

  readLog(
    payload: InvokeRequestOf<'capyagent:logs:read'>,
  ): InvokeResponseOf<'capyagent:logs:read'> {
    const source = demoLogSources.find((entry) => entry.summary.fileId === payload.fileId);
    if (source === undefined) {
      throw new CapyAgentError(ERROR.LOG_FILE_NOT_FOUND, `演示日志不存在：${payload.fileId}`);
    }
    const maxLines = Math.min(payload.maxLines ?? 200, 1000);
    const start = Math.max(0, source.lines.length - maxLines);
    return {
      fileId: source.summary.fileId,
      area: source.summary.area,
      lines: source.lines
        .slice(start)
        .map((line) => (line.length > 2000 ? line.slice(0, 2000) : line)),
      truncated: start > 0,
      bytes: source.summary.bytes,
      modifiedAt: source.summary.modifiedAt,
    };
  }

  listMemory(
    payload: InvokeRequestOf<'capyagent:memory:list'>,
  ): InvokeResponseOf<'capyagent:memory:list'> {
    const facts = [...this.memoryFacts.values()].map((fact) => structuredClone(fact));
    return payload.scope === undefined
      ? facts
      : facts.filter((fact) => memoryScopeMatches(fact.scope, payload.scope!));
  }

  saveMemory(
    payload: InvokeRequestOf<'capyagent:memory:save'>,
  ): InvokeResponseOf<'capyagent:memory:save'> {
    const privacy = memoryPrivacyViolation(payload.fact.text);
    if (privacy !== undefined) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `演示记忆拒绝隐私内容：${privacy.reason}`,
      );
    }
    if (this.memoryTombstones.has(payload.fact.id)) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `记忆 ${payload.fact.id} 已删除`);
    }
    const existing = this.memoryFacts.get(payload.fact.id);
    if (existing === undefined ? payload.expectedRev !== 0 : existing.rev !== payload.expectedRev) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `记忆 ${payload.fact.id} 版本冲突`);
    }
    const confirmedAt =
      payload.fact.confirmedAt ?? (payload.fact.status === 'suggested' ? null : DEMO_NOW);
    const fact: MemoryFact = {
      ...payload.fact,
      confirmedAt,
      expiresAt: payload.fact.expiresAt ?? null,
    };
    this.memoryFacts.set(fact.id, fact);
    return structuredClone(fact);
  }

  forgetMemory(
    payload: InvokeRequestOf<'capyagent:memory:forget'>,
  ): InvokeResponseOf<'capyagent:memory:forget'> {
    const existing = this.memoryFacts.get(payload.id);
    const tombstone = this.memoryTombstones.get(payload.id);
    if (tombstone !== undefined) {
      if (tombstone.rev !== payload.expectedRev) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `记忆 ${payload.id} 删除版本冲突`);
      }
      return { ...tombstone };
    }
    if (existing === undefined || existing.rev !== payload.expectedRev) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `记忆 ${payload.id} 不存在或版本冲突`);
    }
    const removed: MemoryTombstone = {
      id: payload.id,
      rev: existing.rev,
      deletedAt: DEMO_NOW,
    };
    this.memoryFacts.delete(payload.id);
    this.memoryTombstones.set(payload.id, removed);
    return { ...removed };
  }

  /** 演示模式没有真实插件宿主：列表为空，注册/启停/移除显式失败，不伪造成功。 */
  registerPlugin(_payload: InvokeRequestOf<'capyagent:plugin:register'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不支持注册插件', {
      detail: 'unwired',
    });
  }

  listPlugins(
    _payload: InvokeRequestOf<'capyagent:plugin:list'>,
  ): InvokeResponseOf<'capyagent:plugin:list'> {
    return [];
  }

  enablePlugin(_payload: InvokeRequestOf<'capyagent:plugin:enable'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不会启用插件', {
      detail: 'unwired',
    });
  }

  disablePlugin(_payload: InvokeRequestOf<'capyagent:plugin:disable'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式没有可停用的插件', {
      detail: 'unwired',
    });
  }

  removePlugin(_payload: InvokeRequestOf<'capyagent:plugin:remove'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式没有可移除的插件', {
      detail: 'unwired',
    });
  }

  pluginDisclosure(_payload: InvokeRequestOf<'capyagent:plugin:disclosure'>): never {
    throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '演示模式没有插件清单', {
      detail: 'unwired',
    });
  }

  getPlan(payload: InvokeRequestOf<'capyagent:plan:get'>): InvokeResponseOf<'capyagent:plan:get'> {
    const plan = this.planController.get(payload.planId);
    if (plan === undefined) {
      throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `计划不存在：${payload.planId}`);
    }
    return {
      plan,
      events: this.planController.events().filter((event) => event.planId === payload.planId),
    };
  }

  revisePlan(
    payload: InvokeRequestOf<'capyagent:plan:revise'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:revise'>> {
    return this.planController.revise(payload.planId, payload.rev, payload.hash, payload.patch);
  }

  async acceptPlan(
    payload: InvokeRequestOf<'capyagent:plan:accept'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:accept'>> {
    const current = this.planController.get(payload.planId);
    if (current !== undefined && current.status === 'draft') {
      const reviewed = await this.planController.transition(
        payload.planId,
        payload.rev,
        payload.hash,
        'review',
      );
      if (reviewed.status !== 'accepted') return reviewed;
      return this.planController.transition(payload.planId, payload.rev, payload.hash, 'accept');
    }
    return this.planController.transition(payload.planId, payload.rev, payload.hash, 'accept');
  }

  rejectPlan(
    payload: InvokeRequestOf<'capyagent:plan:reject'>,
  ): Promise<InvokeResponseOf<'capyagent:plan:reject'>> {
    return this.planController.transition(payload.planId, payload.rev, payload.hash, 'reject');
  }

  /** 授权卡与运行卡的状态由事件流驱动；测试与手工评审用只读快照。 */
  debugState(): {
    authStatus: 'pending' | 'approved' | 'denied' | 'invalid';
    authRecordedAt: string | undefined;
    candidateStatus: string;
    delivered: number;
    total: number;
    stoppedAt: string | undefined;
  } {
    return {
      authStatus: this.authStatus,
      authRecordedAt: this.authRecordedAt,
      candidateStatus: this.candidate.candidate.status,
      delivered: this.delivered.size,
      total: this.events.length,
      stoppedAt: this.stoppedAt,
    };
  }

  /** 每 120ms 推一条事件，批内 seq 连续；停止后不再推送。 */
  private schedule(): void {
    if (this.timer !== undefined || this.stoppedAt !== undefined) return;
    const step = (): void => {
      this.timer = undefined;
      if (this.stoppedAt !== undefined) return;
      const next = this.events[this.cursor];
      if (next === undefined) return;
      this.cursor += 1;
      this.delivered.add(`run-01:${next.seq}`);
      this.sink.runEvent({
        runId: 'run-01',
        seqFrom: next.seq,
        seqTo: next.seq,
        events: [next],
        emittedAt: new Date().toISOString(),
      });
      this.timer = setTimeout(step, 120);
    };
    this.timer = setTimeout(step, 120);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private buildReport(): RunReport {
    return {
      schemaVersion: 1,
      runId: 'run-01',
      sessionId: 'ses-01',
      mode: 'explore',
      gameProfileRef: demoGameProfileRef,
      startedAt: '2026-12-09T10:00:00.000Z',
      terminal: this.stoppedAt === undefined ? 'Done' : 'Aborted',
      modelCalls: 3,
      steps: { total: 18, succeeded: 17, failed: 0, interrupted: 0, skipped: 1 },
      budget: demoBudgetSnapshot,
      envFingerprint: demoEnvFingerprint,
      traceRef: { traceId: 'trace-01', path: 'traces/trace-01.jsonl' },
      pendingSideEffects: [],
    };
  }
}

/** 运行配置表单的演示预填值；路径与数值都是示例，界面会标注示例来源。 */
export const demoRuntimeConfig: Record<string, unknown> = {
  executable: 'C:/Games/SlayTheSpire2/SlayTheSpire2.exe',
  executableArgs: [],
  gameProfilePath: 'C:/CapyAgent/game-profile.json',
  allowRoots: ['C:/Games/SlayTheSpire2'],
  hostIntegrity: 'medium',
  recognizer: 'maa',
  taskGoalType: 'custom',
  goalAssertions: [
    {
      kind: 'pixel',
      mode: 'point',
      color: '#7b1b15',
      region: { x: 0, y: 0, width: 1, height: 1 },
      point: { x: 0.05, y: 0.2 },
    },
  ],
  model: {
    baseUrl: 'https://api.deepseek.com',
    modelId: 'auto',
    apiKeyFile: 'C:/CapyAgent/model-key.txt',
  },
  settleMs: 0,
  foreground: false,
};
