import type {
  ActivitySummary,
  AssetSummary,
  AssetView,
  CandidateView,
  CapabilitySnapshot,
  LogFileSummary,
  ScheduleSummary,
  SessionSummary,
  SessionView,
  SettingsView,
} from '../../contracts/ipc.js';
import type { BudgetSnapshot, RunEvent } from '../../contracts/run.js';
import type { Workflow } from '../../contracts/workflow.js';

/**
 * 首版 GUI 的示例数据（docs/ui/DESIGN.md §10：全部为示例值，不对应真实账号或运行）。
 *
 * 所有对象都按契约 Zod 构造，主进程出口校验会把任何不合规的示例数据拦下来，因此这些
 * 常量也是「渲染层看到的载荷」的形状证明。运行时接入真实服务层后整文件删除。
 */

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

export const DEMO_NOW = '2026-12-09T10:15:00.000Z';

export const demoGameProfileRef = { id: 'gp-demo-01', version: '1.0.0', contentHash: HASH_A };

export const demoEnvFingerprint = {
  schemaVersion: 1 as const,
  gameProfileRef: demoGameProfileRef,
  windowClass: 'DemoGameWindow',
  windowMode: 'windowed' as const,
  clientArea: { width: 1920, height: 1080 },
  dpi: 100,
  screenshotSpace: { width: 1920, height: 1080 },
  captureMode: 'frame_pool' as const,
  displayHandleResolution: 'matched' as const,
  monitorTopologySignature: 'single-1920x1080',
  contentProtected: false,
  inputMode: 'anchored_touch' as const,
  maaFrameworkVersion: { major: 5, minor: 14, patch: 2 },
  piVersion: '1.8.0',
  binding: { package: 'capyagent-device', version: '0.1.0' },
  hostIntegrity: 'medium' as const,
  gameIntegrity: 'medium' as const,
  windowsBuild: '10.0.26300',
  recordedAt: DEMO_NOW,
};

export const demoBudgetSnapshot: BudgetSnapshot = {
  stepsUsed: 18,
  durationMs: 134_000,
  tokensUsed: 24_600,
  costUsed: 0.32,
};

export const demoCapability: CapabilitySnapshot = {
  binding: {
    windowTitle: '示例游戏窗口',
    windowClass: 'DemoGameWindow',
    clientArea: { width: 1920, height: 1080 },
    dpi: 100,
    windowMode: 'windowed',
  },
  probe: {
    status: 'verified',
    inputMode: 'anchored_touch',
    keyMode: 'send_message_with_window_pos',
    captureMode: 'frame_pool',
    cacheHit: true,
    cacheKeyHash: HASH_B,
    anchoredTouch: 'verified',
    attempts: [],
    decidedAt: DEMO_NOW,
  },
  cache: { hit: true, keyHash: HASH_B, verifiedAt: DEMO_NOW },
};

export const demoSessions: SessionSummary[] = [
  {
    sessionId: 'ses-01',
    title: '领取每日奖励并完成一次日常',
    mode: 'explore',
    lastRun: { runId: 'run-01', at: DEMO_NOW },
    updatedAt: DEMO_NOW,
  },
  {
    sessionId: 'ses-02',
    title: 'Weekly Boss 失败修复',
    mode: 'rerun',
    lastRun: { runId: 'run-02', terminal: 'Failed', at: '2026-12-09T09:10:00.000Z' },
    updatedAt: '2026-12-09T09:10:00.000Z',
  },
];

const ocrRegion = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 };

const demoStep = (
  index: number,
  name: string,
  sideEffect: 'readOnly' | 'reversible' | 'dangerous',
) => ({
  stepId: `S${String(index).padStart(2, '0')}`,
  name,
  action: {
    kind: 'click' as const,
    target: {
      strategy: 'ocr' as const,
      text: name,
      mode: 'contains' as const,
      region: ocrRegion,
    },
  },
  preconditions: [
    { kind: 'ocr' as const, mode: 'contains' as const, text: '主界面', region: ocrRegion },
  ],
  postconditions: [
    { kind: 'ocr' as const, mode: 'contains' as const, text: name, region: ocrRegion },
  ],
  ledgerWrites: [] as string[],
  timeoutMs: 8000,
  maxRetries: 1,
  backoff: { baseMs: 500, factor: 2, maxMs: 4000 },
  sideEffect,
  unattendedAllowed: sideEffect !== 'dangerous',
  onFailure: 'retry' as const,
});

export const demoWorkflow: Workflow = {
  schemaVersion: 1,
  id: 'wf-daily',
  version: '1.5.0',
  name: '每日委托',
  compatibility: {
    platform: 'windows',
    gameProfileRef: demoGameProfileRef,
    windowMode: ['windowed'],
    referenceClientArea: { width: 1920, height: 1080 },
    aspectRatio: '16:9',
    dpi: 100,
    locale: 'zh-CN',
    screenshotSpace: { width: 1920, height: 1080 },
  },
  params: [{ key: 'claimLimitReward', type: 'boolean', required: false, default: true }],
  steps: [
    demoStep(7, '每日任务', 'readOnly'),
    demoStep(9, '领取限时奖励', 'reversible'),
    demoStep(12, '购买月卡', 'dangerous'),
  ],
  entryAssertions: [{ kind: 'ocr', mode: 'contains', text: '主界面', region: ocrRegion }],
  goalAssertions: [{ kind: 'ocr', mode: 'contains', text: '每日任务已完成', region: ocrRegion }],
  progressFields: ['每日任务进度'],
  noProgressWindowSteps: 4,
};

export const demoCandidateView: CandidateView = {
  candidate: {
    schemaVersion: 1,
    candidateType: 'workflow',
    candidateId: 'cand-01',
    origin: 'compile',
    baseRef: { id: 'wf-daily', version: '1.4.0', contentHash: HASH_A },
    proposed: demoWorkflow,
    diff: [
      { op: 'add', path: '/steps/1', value: demoStep(9, '领取限时奖励', 'reversible') },
      {
        op: 'replace',
        path: '/steps/0/name',
        value: '每日任务入口',
      },
      {
        op: 'replace',
        path: '/steps/2/sideEffect',
        value: 'dangerous',
      },
    ],
    evidence: [{ traceId: 'trace-01', stepId: 'S07' }],
    validation: { runs: 12, passRate: 0.916, performedAt: DEMO_NOW },
    uncertainty: [
      { stepId: 'S09', kind: 'fallback_anchor', note: '回退锚点依赖「活动」角标位置' },
      { stepId: 'S12', kind: 'dynamic_value', note: '价格随档位变化，未固定' },
    ],
    badges: ['not_golden_validated'],
    status: 'ready_for_review',
    createdAt: DEMO_NOW,
  },
  evidence: [
    { traceId: 'trace-01', stepId: 'S07', available: true, frameSha256: HASH_A },
    { traceId: 'trace-01', stepId: 'S09', available: false },
  ],
  publishBlockers: [],
};

export const demoSchedules: ScheduleSummary[] = [
  {
    scheduleId: 'sch-01',
    name: '每日委托 · 自动复跑',
    enabled: true,
    nextRunAt: '2026-12-10T01:00:00.000Z',
    lastResult: 'succeeded',
  },
  {
    scheduleId: 'sch-02',
    name: 'Weekly Boss · 周一',
    enabled: false,
    lockedBy: 'run-02',
    lastResult: 'failed',
  },
];

export const demoActivity: ActivitySummary = {
  runs: 6,
  succeeded: 4,
  failed: 1,
  stopped: 1,
  modelCalls: 42,
  tokens: 128_000,
  costUsd: 1.86,
};

/** 会话投影：用户目标 → 运行卡 → 进展 → Candidate 卡 → 危险动作卡。 */
export function demoSessionsView(): SessionView {
  return {
    session: demoSessions[0] as SessionSummary,
    items: [
      {
        kind: 'user_goal',
        itemId: 'item-01',
        text: '帮我把每日奖励领了，再完成一次日常，顺便把体力清到 40 以下。',
        mode: 'explore',
        at: '2026-12-09T10:00:00.000Z',
      },
      { kind: 'card', itemId: 'item-02', cardRef: { cardType: 'run', id: 'run-01' } },
      {
        kind: 'agent_progress',
        itemId: 'item-03',
        runId: 'run-01',
        at: '2026-12-09T10:02:00.000Z',
        lines: [
          {
            at: '2026-12-09T10:02:00.000Z',
            text: '已进入「每日任务」界面，识别到 4 个可领取奖励。',
            detailRef: { traceId: 'trace-01', stepId: 'S07', seq: 12 },
            modelReason: '优先领取限时奖励，16:00 后过期。',
          },
        ],
      },
      { kind: 'card', itemId: 'item-04', cardRef: { cardType: 'candidate', id: 'cand-01' } },
      { kind: 'card', itemId: 'item-05', cardRef: { cardType: 'authorization', id: 'auth_7f3a' } },
    ],
    runs: [
      { runId: 'run-01', mode: 'explore', startedAt: '2026-12-09T10:00:00.000Z' },
      {
        runId: 'run-02',
        mode: 'rerun',
        startedAt: '2026-12-09T09:00:00.000Z',
        terminal: 'Failed',
      },
    ],
    candidates: [demoCandidateView],
  };
}

/** 脚本化的运行事件序列：seq 从 1 起连续，驱动运行卡与危险动作卡。 */
export function demoRunEvents(): RunEvent[] {
  const at = (offsetSeconds: number): string =>
    new Date(Date.parse('2026-12-09T10:00:00.000Z') + offsetSeconds * 1000).toISOString();

  return [
    {
      type: 'run.started',
      runId: 'run-01',
      stepId: '',
      state: 'Probing',
      timestamp: at(0),
      mode: 'explore',
      envFingerprint: demoEnvFingerprint,
    },
    {
      type: 'probe.completed',
      runId: 'run-01',
      stepId: '',
      state: 'Probing',
      timestamp: at(2),
      inputMode: 'anchored_touch',
      captureMode: 'frame_pool',
      cacheHit: true,
      evidenceRefs: [],
    },
    {
      type: 'run.state',
      runId: 'run-01',
      stepId: '',
      state: 'Observing',
      timestamp: at(3),
      from: 'Probing',
      to: 'Observing',
      reason: 'probe_verified',
    },
    {
      type: 'observe.completed',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Observing',
      timestamp: at(4),
      frameRef: {
        sha256: HASH_A,
        relPath: 'frames/demo/01.png',
        width: 1920,
        height: 1080,
        space: 'screenshot',
        kind: 'full',
        capturedAt: at(4),
      },
      assertions: [],
      ledgerDiff: [],
    },
    {
      type: 'run.state',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Deciding',
      timestamp: at(5),
      from: 'Observing',
      to: 'Deciding',
      reason: 'observation_ready',
    },
    {
      type: 'decision.ready',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Deciding',
      timestamp: at(6),
      source: 'model',
      action: {
        kind: 'tap',
        target: {
          strategy: 'ocr',
          text: '每日任务',
          mode: 'contains',
          region: ocrRegion,
        },
        expectedPost: [],
        sideEffect: 'readOnly',
        reason: '每日任务入口在右上角',
      },
    },
    {
      type: 'run.state',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Guarding',
      timestamp: at(7),
      from: 'Deciding',
      to: 'Guarding',
      reason: 'guard_pending',
    },
    {
      type: 'action.dispatched',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Acting',
      timestamp: at(8),
      inputMode: 'anchored_touch',
      sideEffect: 'readOnly',
      dispatchMs: 12,
    },
    {
      type: 'verify.completed',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Verifying',
      timestamp: at(9),
      passed: true,
      assertions: [],
      attempt: 1,
    },
    {
      type: 'budget.updated',
      runId: 'run-01',
      stepId: 'S07',
      state: 'Verifying',
      timestamp: at(10),
      stepsUsed: 18,
      durationMs: 134_000,
      tokensUsed: 24_600,
      costUsed: 0.32,
    },
    {
      type: 'decision.ready',
      runId: 'run-01',
      stepId: 'S12',
      state: 'Deciding',
      timestamp: at(11),
      source: 'model',
      action: {
        kind: 'tap',
        target: {
          strategy: 'ocr',
          text: '购买',
          mode: 'contains',
          region: ocrRegion,
        },
        expectedPost: [],
        sideEffect: 'dangerous',
        reason: '用户目标包含体力补给，月卡是当前最便宜的补充方式',
      },
    },
    {
      type: 'authorization.required',
      runId: 'run-01',
      stepId: 'S12',
      state: 'Guarding',
      timestamp: at(12),
      authId: 'auth_7f3a',
      actionDigest: HASH_B,
      sideEffect: 'dangerous',
      workflowVersion: '1.5.0',
    },
  ];
}

/* ------------------------------------------------------------- asset/settings */

/** 演示资产：与真实资产库同形，文件清单只有元数据。 */
export const demoAssetSummary: AssetSummary = {
  assetId: 'skill.demo-quest',
  kind: 'skill',
  currentVersion: '1.0.0',
  currentStatus: 'published',
  versions: [
    {
      version: '1.0.0',
      contentHash: HASH_A,
      createdAt: DEMO_NOW,
      status: 'published',
      publishedAt: DEMO_NOW,
    },
    { version: '1.1.0', contentHash: HASH_B, createdAt: DEMO_NOW, status: 'candidate' },
  ],
  updatedAt: DEMO_NOW,
};

export const demoAssetView: AssetView = {
  assetId: demoAssetSummary.assetId,
  kind: 'skill',
  version: '1.0.0',
  contentHash: HASH_A,
  createdAt: DEMO_NOW,
  status: 'published',
  currentVersion: '1.0.0',
  files: [{ path: 'SKILL.md', sha256: HASH_A, bytes: 42 }],
  publishBlockers: [],
};

/** 已发布的演示 Workflow：左栏 Workflow 库与复跑选择器共用。 */
export const demoWorkflowSummary: AssetSummary = {
  assetId: 'workflow.daily',
  kind: 'workflow',
  currentVersion: '2.0.0',
  currentStatus: 'published',
  versions: [
    {
      version: '1.0.0',
      contentHash: HASH_A,
      createdAt: DEMO_NOW,
      status: 'archived',
      publishedAt: DEMO_NOW,
    },
    {
      version: '2.0.0',
      contentHash: HASH_B,
      createdAt: DEMO_NOW,
      status: 'published',
      publishedAt: DEMO_NOW,
    },
  ],
  updatedAt: DEMO_NOW,
};

export const demoWorkflowView: AssetView = {
  assetId: demoWorkflowSummary.assetId,
  kind: 'workflow',
  version: '2.0.0',
  contentHash: HASH_B,
  createdAt: DEMO_NOW,
  status: 'published',
  currentVersion: '2.0.0',
  files: [{ path: 'workflow.json', sha256: HASH_B, bytes: 88 }],
  publishBlockers: [],
};

/** 演示日志：明确是示例文本，只用于评审只读 Sheet 的形状。 */
export const demoLogSources: ReadonlyArray<{
  readonly summary: LogFileSummary;
  readonly lines: readonly string[];
}> = [
  {
    summary: {
      fileId: 'settings-audit.jsonl',
      area: 'settings',
      bytes: 214,
      modifiedAt: DEMO_NOW,
    },
    lines: [
      '{"schemaVersion":1,"at":"2026-12-09T10:00:00.000Z","who":"gui","changed":["modelProfileName"],"before":{},"after":{"modelProfileName":"示例模型档案"}}',
    ],
  },
  {
    summary: {
      fileId: 'traces/run-01/trace.jsonl',
      area: 'trace',
      bytes: 512,
      modifiedAt: DEMO_NOW,
    },
    lines: [
      '{"type":"run.started","runId":"run-01","seq":1,"timestamp":"2026-12-09T10:00:00.000Z"}',
      '{"type":"observe.completed","runId":"run-01","seq":2,"timestamp":"2026-12-09T10:00:02.000Z","frameSha256":"' +
        HASH_A +
        '"}',
      '{"type":"run.ended","runId":"run-01","seq":3,"timestamp":"2026-12-09T10:00:09.000Z","terminal":"Done"}',
    ],
  },
];

/** 演示设置：只用于评审界面形状，不读写真实 settings.json。 */
export const demoSettings: SettingsView = {
  modelProfileName: '示例模型档案',
  language: 'zh-CN',
};
