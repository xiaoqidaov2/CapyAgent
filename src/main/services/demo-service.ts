import { ERROR, LingyiError } from '../../contracts/errors.js';
import type {
  AuthReceipt,
  CandidateView,
  CapabilitySnapshot,
  GoalAcceptance,
  InvokeRequestOf,
  InvokeResponseOf,
  SequencedRunEvent,
  SessionSummary,
  SessionView,
  StopReceipt,
} from '../../contracts/ipc.js';
import type { RunReport } from '../../contracts/run.js';
import {
  DEMO_NOW,
  demoActivity,
  demoAssetSummary,
  demoAssetView,
  demoBudgetPolicy,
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
  private demoSchedules: InvokeResponseOf<'lingyi:schedule:list'> = [...demoSchedules];
  private demoScheduleSequence = demoSchedules.length;
  private authStatus: 'pending' | 'approved' | 'denied' | 'invalid' = 'pending';
  private authRecordedAt: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cursor = 0;
  private stoppedAt: string | undefined;

  constructor(sink: EventSink) {
    this.sink = sink;
  }

  listSessions(): SessionSummary[] {
    return [...this.sessions];
  }

  openSession(_payload: InvokeRequestOf<'lingyi:session:open'>): SessionView {
    return demoSessionsView();
  }

  submitGoal(payload: InvokeRequestOf<'lingyi:goal:submit'>): GoalAcceptance {
    if (payload.mode === 'explore' && payload.budget === undefined) {
      return {
        sessionId: payload.sessionId ?? 'ses-01',
        messageId: 'msg-rejected',
        accepted: false,
        code: ERROR.CONTRACT_PARAM_INVALID,
      };
    }
    return {
      sessionId: payload.sessionId ?? 'ses-01',
      messageId: 'msg-01',
      runId: 'run-01',
      accepted: true,
    };
  }

  /** 演示模式没有文件夹对话框；工作区校验只按形状回答，不冒充真实磁盘检查。 */
  checkWorkspace(
    payload: InvokeRequestOf<'lingyi:workspace:check'>,
  ): InvokeResponseOf<'lingyi:workspace:check'> {
    const absolute = payload.path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(payload.path);
    return absolute ? { ok: true, path: payload.path } : { ok: false, reason: 'not_absolute' };
  }

  chooseWorkspace(
    _payload: InvokeRequestOf<'lingyi:workspace:choose'>,
  ): InvokeResponseOf<'lingyi:workspace:choose'> {
    return { path: 'C:/Games/SlayTheSpire2' };
  }

  choosePath(
    payload: InvokeRequestOf<'lingyi:path:choose'>,
  ): InvokeResponseOf<'lingyi:path:choose'> {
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
  startRecording(_payload: InvokeRequestOf<'lingyi:record:start'>): never {
    throw new LingyiError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      '演示模式不采集真实输入：录制需要真实 Windows 服务',
      { detail: 'input_hook_unavailable' },
    );
  }

  stopRecording(_payload: InvokeRequestOf<'lingyi:record:stop'>): never {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '演示模式没有可停止的录制');
  }

  recordingStatus(
    _payload: InvokeRequestOf<'lingyi:record:status'>,
  ): InvokeResponseOf<'lingyi:record:status'> {
    return { active: false };
  }

  subscribeRun(
    payload: InvokeRequestOf<'lingyi:run:subscribe'>,
  ): InvokeResponseOf<'lingyi:run:subscribe'> {
    const lastSeq = this.events.at(-1)?.seq ?? 0;
    this.cursor = Math.max(this.cursor, payload.fromSeq);
    this.schedule();
    return { lastSeq };
  }

  runSnapshot(
    _payload: InvokeRequestOf<'lingyi:run:snapshot'>,
  ): InvokeResponseOf<'lingyi:run:snapshot'> {
    return {
      report: this.buildReport(),
      lastSeq: this.events.at(-1)?.seq ?? 0,
      recent: this.events,
      pendingSideEffects: [],
    };
  }

  /** 演示数据：只展示一条示例工具证据，明确不是真实 Trace。 */
  runEvidence(
    payload: InvokeRequestOf<'lingyi:run:evidence'>,
  ): InvokeResponseOf<'lingyi:run:evidence'> {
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
    payload: InvokeRequestOf<'lingyi:run:correct'>,
  ): InvokeResponseOf<'lingyi:run:correct'> {
    return {
      accepted: true,
      boundary: this.stoppedAt === undefined ? 'before_input' : 'after_input',
      effectAt: this.stoppedAt === undefined ? 'next_decision' : 'after_verify',
      maxWaitMs: payload.text.length > 0 ? 8000 : undefined,
    };
  }

  stopRun(_payload: InvokeRequestOf<'lingyi:run:stop'>): StopReceipt {
    this.stoppedAt = new Date().toISOString();
    this.clearTimer();
    return { stopRequestedAt: this.stoppedAt, boundary: 'before_input' };
  }

  interruptStep(
    _payload: InvokeRequestOf<'lingyi:run:interruptStep'>,
  ): InvokeResponseOf<'lingyi:run:interruptStep'> {
    return 'cancelled_before_input';
  }

  pauseRun(_payload: InvokeRequestOf<'lingyi:run:pause'>): null {
    return null;
  }

  resumeRun(_payload: InvokeRequestOf<'lingyi:run:resume'>): InvokeResponseOf<'lingyi:run:resume'> {
    return { resumed: true, pendingSideEffects: [], kind: 'continued' };
  }

  getCandidate(_payload: InvokeRequestOf<'lingyi:candidate:get'>): CandidateView {
    return this.candidate;
  }

  editCandidate(payload: InvokeRequestOf<'lingyi:candidate:edit'>): { candidateId: string } {
    // 编辑生成新候选（TRD §7.5.2）：只允许 Workflow 候选；Skill 候选走进化或导入。
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow') {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, 'Skill 候选不能在卡片内直接编辑');
    }
    const nextId = `${payload.candidateId}-edit`;
    this.candidate = {
      ...this.candidate,
      candidate: { ...source, candidateId: nextId, status: 'ready_for_review' },
    };
    return { candidateId: nextId };
  }

  publishCandidate(
    payload: InvokeRequestOf<'lingyi:candidate:publish'>,
  ): InvokeResponseOf<'lingyi:candidate:publish'> {
    const blocker = this.candidate.publishBlockers[0];
    if (blocker !== undefined) {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, '存在发布阻塞项，不能发布', {
        detail: blocker.detail ?? blocker.code,
      });
    }
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow') {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, 'Skill 候选不能在卡片内发布');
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
    payload: InvokeRequestOf<'lingyi:candidate:validate'>,
  ): InvokeResponseOf<'lingyi:candidate:validate'> {
    if (this.candidate.candidate.candidateId !== payload.candidateId) {
      throw new LingyiError(ERROR.STORE_VERSION_NOT_FOUND, '候选记录不存在');
    }
    const source = this.candidate.candidate;
    if (source.candidateType !== 'workflow' || source.validation === undefined) {
      throw new LingyiError(ERROR.CANDIDATE_INVALID, '演示候选没有可复跑的验证记录', {
        detail: 'validation_no_workflow',
      });
    }
    return source.validation;
  }

  cancelCandidateValidation(
    _payload: InvokeRequestOf<'lingyi:candidate:validate:cancel'>,
  ): InvokeResponseOf<'lingyi:candidate:validate:cancel'> {
    // 演示服务没有真实复跑，取消是幂等空操作。
    return null;
  }

  rejectCandidate(_payload: InvokeRequestOf<'lingyi:candidate:reject'>): null {
    const source = this.candidate.candidate;
    if (source.candidateType === 'workflow') {
      this.candidate = { ...this.candidate, candidate: { ...source, status: 'rejected' } };
    }
    return null;
  }

  respondAuthorization(payload: InvokeRequestOf<'lingyi:auth:respond'>): AuthReceipt {
    const recordedAt = new Date().toISOString();
    this.authStatus = payload.decision === 'approve_once' ? 'approved' : 'denied';
    this.authRecordedAt = recordedAt;
    return { authId: payload.authId, decision: payload.decision, recordedAt };
  }

  getCapability(_payload: InvokeRequestOf<'lingyi:capability:get'>): CapabilitySnapshot {
    return demoCapability;
  }

  listWindows(
    _payload: InvokeRequestOf<'lingyi:capability:listWindows'>,
  ): InvokeResponseOf<'lingyi:capability:listWindows'> {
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

  bindWindow(_payload: InvokeRequestOf<'lingyi:capability:bind'>): { jobId: string } {
    return { jobId: 'job-bind-01' };
  }

  reprobe(_payload: InvokeRequestOf<'lingyi:capability:reprobe'>): { jobId: string } {
    return { jobId: 'job-reprobe-01' };
  }

  getBudget(_payload: InvokeRequestOf<'lingyi:budget:get'>): InvokeResponseOf<'lingyi:budget:get'> {
    return { policy: demoBudgetPolicy, snapshot: demoBudgetSnapshot };
  }

  listSchedules(
    _payload: InvokeRequestOf<'lingyi:schedule:list'>,
  ): InvokeResponseOf<'lingyi:schedule:list'> {
    return [...this.demoSchedules];
  }

  createSchedule(
    payload: InvokeRequestOf<'lingyi:schedule:create'>,
  ): InvokeResponseOf<'lingyi:schedule:create'> {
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
    payload: InvokeRequestOf<'lingyi:schedule:cancel'>,
  ): InvokeResponseOf<'lingyi:schedule:cancel'> {
    const next = this.demoSchedules.filter((entry) => entry.scheduleId !== payload.scheduleId);
    if (next.length === this.demoSchedules.length) {
      throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '示例调度任务不存在');
    }
    this.demoSchedules = next;
    return null;
  }

  todayActivity(
    _payload: InvokeRequestOf<'lingyi:activity:today'>,
  ): InvokeResponseOf<'lingyi:activity:today'> {
    return demoActivity;
  }

  /**
   * 演示只给出可评审的预填值，声明 `exists: false`；不会创建或读取任何真实
   * `gui-runtime.json`，保存也明确拒绝，避免把演示当成已经完成首启配置。
   */
  getRuntimeConfig(): InvokeResponseOf<'lingyi:runtime-config:get'> {
    return {
      path: 'demo/gui-runtime.json',
      exists: false,
      config: demoRuntimeConfig,
      error: null,
      credential: {
        envDetected: false,
        envNames: [],
        secretsDetected: false,
        keyFile: 'C:/LingYi/model-key.txt',
      },
    };
  }

  async saveRuntimeConfig(
    _payload: InvokeRequestOf<'lingyi:runtime-config:save'>,
  ): Promise<InvokeResponseOf<'lingyi:runtime-config:save'>> {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不会写入 gui-runtime.json');
  }

  openRuntimeConfig(): never {
    throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, '演示模式没有可打开的配置文件');
  }

  listAssets(payload: InvokeRequestOf<'lingyi:asset:list'>): InvokeResponseOf<'lingyi:asset:list'> {
    const assets = [demoAssetSummary, demoWorkflowSummary];
    const query = payload.query?.toLowerCase();
    return assets
      .filter((asset) => payload.kind === undefined || asset.kind === payload.kind)
      .filter((asset) => query === undefined || asset.assetId.toLowerCase().includes(query))
      .map((asset) => ({ ...asset, versions: asset.versions.map((entry) => ({ ...entry })) }));
  }

  getAsset(payload: InvokeRequestOf<'lingyi:asset:get'>): InvokeResponseOf<'lingyi:asset:get'> {
    const views = [demoAssetView, demoWorkflowView];
    const view = views.find((entry) => entry.assetId === payload.assetId);
    const version = payload.version ?? view?.version;
    if (view === undefined || version !== view.version) {
      throw new LingyiError(
        ERROR.STORE_VERSION_NOT_FOUND,
        `演示资产不存在：${payload.assetId}@${version ?? 'current'}`,
      );
    }
    return view;
  }

  assetVersions(
    payload: InvokeRequestOf<'lingyi:asset:versions'>,
  ): InvokeResponseOf<'lingyi:asset:versions'> {
    const asset = [demoAssetSummary, demoWorkflowSummary].find(
      (entry) => entry.assetId === payload.assetId,
    );
    if (asset === undefined) {
      throw new LingyiError(ERROR.STORE_VERSION_NOT_FOUND, `演示资产不存在：${payload.assetId}`);
    }
    return asset.versions.map((entry) => ({ ...entry }));
  }

  getSettings(
    _payload: InvokeRequestOf<'lingyi:settings:get'>,
  ): InvokeResponseOf<'lingyi:settings:get'> {
    return {
      ...demoSettings,
      defaultBudget: { ...demoSettings.defaultBudget },
    };
  }

  /** 演示模式不写设置，也不伪造审计；错误带 `unwired` 让路由层保留中文说明。 */
  async setSettings(
    _payload: InvokeRequestOf<'lingyi:settings:set'>,
  ): Promise<InvokeResponseOf<'lingyi:settings:set'>> {
    throw new LingyiError(ERROR.CONTRACT_PARAM_INVALID, '演示模式不会写入设置', {
      detail: 'unwired',
    });
  }

  listLogs(payload: InvokeRequestOf<'lingyi:logs:list'>): InvokeResponseOf<'lingyi:logs:list'> {
    return demoLogSources
      .map((source) => source.summary)
      .filter((summary) => payload.area === undefined || summary.area === payload.area);
  }

  readLog(payload: InvokeRequestOf<'lingyi:logs:read'>): InvokeResponseOf<'lingyi:logs:read'> {
    const source = demoLogSources.find((entry) => entry.summary.fileId === payload.fileId);
    if (source === undefined) {
      throw new LingyiError(ERROR.LOG_FILE_NOT_FOUND, `演示日志不存在：${payload.fileId}`);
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
  gameProfilePath: 'C:/LingYi/game-profile.json',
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
    apiKeyFile: 'C:/LingYi/model-key.txt',
  },
  budget: { maxSteps: 12, maxDurationMs: 600_000, maxTokens: 200_000 },
  settleMs: 0,
  foreground: false,
};
