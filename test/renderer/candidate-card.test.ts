import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CandidateView } from '../../src/contracts/ipc.js';
import { demoCandidateView } from '../../src/main/services/demo-fixtures.js';
import { CandidateCard } from '../../src/renderer/components/CandidateCard.js';
import {
  applyCandidateView,
  applyPublished,
  applyRejected,
  initialAppState,
} from '../../src/renderer/state/gui-reducer.js';
import type { CandidateCardView } from '../../src/renderer/state/stores.js';

/** Candidate 审查卡（设计规范 §5.2）：徽标强制显示、阻塞可见、发布/拒绝后的只读态。 */

function render(view: CandidateCardView, raw: CandidateView, expanded = false): string {
  return renderToStaticMarkup(
    CandidateCard({
      view,
      versionFrom:
        raw.candidate.candidateType === 'workflow' ? raw.candidate.baseRef?.version : undefined,
      versionTo:
        raw.candidate.candidateType === 'workflow' ? raw.candidate.proposed.version : undefined,
      dangerStepCount:
        raw.candidate.candidateType === 'workflow'
          ? raw.candidate.proposed.steps.filter((step) => step.sideEffect === 'dangerous').length
          : 0,
      ops: raw.candidate.candidateType === 'workflow' ? raw.candidate.diff : [],
      expanded,
      onToggleExpanded: () => undefined,
      onPublish: () => undefined,
      onEdit: () => undefined,
      onReject: () => undefined,
    }),
  );
}

function stateWithCandidate(): { view: CandidateCardView; raw: CandidateView } {
  const state = applyCandidateView(initialAppState(), demoCandidateView);
  const view = state.gui.candidate.cards['cand-01'];
  assert.ok(view !== undefined);
  return { view, raw: demoCandidateView };
}

test('候选卡展示强制徽标、版本链、证据与验证率、不确定项', () => {
  const { view, raw } = stateWithCandidate();
  const html = render(view, raw);

  assert.match(html, /Candidate 审查/);
  assert.match(html, /未经 Golden 验证/);
  assert.match(html, /1\.4\.0 → 1\.5\.0/);
  assert.match(html, /含 1 个危险步骤/);
  assert.match(html, /证据 2/);
  assert.match(html, /验证 12 次 · 通过 91\.6%/);
  assert.match(html, /2 项不确定/);
  assert.match(html, /待审查/);
});

test('ready_for_review 且无阻塞时发布可用，其余操作按状态开放', () => {
  const { view, raw } = stateWithCandidate();
  assert.equal(view.canPublish, true);
  assert.equal(view.canEdit, true);
  assert.equal(view.canReject, true);

  const html = render(view, raw);
  assert.match(html, /data-variant="primary"/);
  assert.doesNotMatch(html, /data-variant="primary"[^>]*disabled=""/);
  assert.match(html, />编辑参数</);
  const editButton = html.match(/<button[^>]*>编辑参数<\/button>/)?.[0] ?? '';
  assert.ok(editButton, '找不到编辑参数按钮');
  assert.doesNotMatch(editButton, /disabled=""/);
});

test('存在发布阻塞时发布按钮禁用且原因可见', () => {
  const blocked: CandidateView = {
    ...demoCandidateView,
    publishBlockers: [
      {
        code: 'CANDIDATE_INVALID',
        detail: 'progress_fields_missing',
        message: '缺少 progressFields',
      },
    ],
  };
  const state = applyCandidateView(initialAppState(), blocked);
  const view = state.gui.candidate.cards['cand-01'];
  assert.ok(view !== undefined);
  assert.equal(view.canPublish, false);

  const html = render(view, blocked);
  assert.match(html, /发布阻塞/);
  assert.match(html, /缺少 progressFields/);
  assert.match(html, /disabled/);
});

test('Skill 候选：渲染 Skill 徽标与 Golden 警告，不显示版本链/危险步骤', () => {
  const skill: CandidateView = {
    candidate: {
      schemaVersion: 1,
      candidateType: 'skill',
      candidateId: 'cand-skill',
      skillId: 'skill-daily',
      baseVersion: '0.8.0',
      kind: 'revise',
      edits: [{ section: '步骤', op: 'replace', normalizedText: '补充异常路径' }],
      evidence: {
        traces: [{ traceId: 'trace-02' }],
        editEvidence: [{ editIndex: 0, refs: [{ traceId: 'trace-02' }] }],
      },
      expectedBenefit: '覆盖异常路径',
      regressionSurface: ['每日任务'],
      badges: ['not_golden_validated'],
      status: 'ready_for_review',
      rejectionHistoryRefs: [],
    },
    evidence: [{ traceId: 'trace-02', available: false }],
    publishBlockers: [],
  };
  const state = applyCandidateView(initialAppState(), skill);
  const view = state.gui.candidate.cards['cand-skill'];
  assert.ok(view !== undefined);

  const html = render(view, skill);
  assert.match(html, /未经 Golden 验证/);
  assert.match(html, /Skill/);
  // Skill 候选没有版本链与危险步骤。
  assert.doesNotMatch(html, /→/);
  assert.doesNotMatch(html, /危险步骤/);
  assert.match(html, /data-tone="warning"/);
});

test('Skill 候选详情使用真实 Candidate 生命周期，不借用资产状态', () => {
  const cases = [
    ['queued', '排队中'],
    ['active', '活跃'],
    ['shelved', '已搁置'],
    ['ready_for_review', '待审查'],
    ['published', '已发布'],
    ['rejected', '已拒绝'],
  ] as const;
  for (const [status, label] of cases) {
    const skill: CandidateView = {
      candidate: {
        schemaVersion: 1,
        candidateType: 'skill',
        candidateId: `cand-${status}`,
        skillId: 'skill-daily',
        baseVersion: '0.8.0',
        kind: 'revise',
        edits: [{ section: '步骤', op: 'replace', normalizedText: '补充异常路径' }],
        evidence: {
          traces: [{ traceId: 'trace-02' }],
          editEvidence: [{ editIndex: 0, refs: [{ traceId: 'trace-02' }] }],
        },
        expectedBenefit: '覆盖异常路径',
        regressionSurface: ['每日任务'],
        badges: ['not_golden_validated'],
        status,
        rejectionHistoryRefs: [],
      },
      evidence: [{ traceId: 'trace-02', available: false }],
      publishBlockers: [],
    } as CandidateView;
    const state = applyCandidateView(initialAppState(), skill);
    const view = state.gui.candidate.cards[`cand-${status}`];
    assert.ok(view !== undefined);
    const html = render(view, skill);
    assert.match(html, new RegExp(label));
    assert.doesNotMatch(html, /候选版本|已过期|已归档/);
  }
});

test('展开后渲染 diff 分组（+/~ 标签，不只靠颜色）', () => {
  const { view, raw } = stateWithCandidate();
  const html = render(view, raw, true);
  assert.match(html, /变更摘要/);
  assert.match(html, /data-op="add"/);
  assert.match(html, /data-op="replace"/);
  assert.match(html, /新增步骤/);
  assert.match(html, /证据与验证/);
  assert.match(html, /class="frame-thumb"/);
  assert.match(html, /src="capyagent-frame:\/\/sha256\/a{64}"/);
  assert.match(html, /loading="lazy"/);
});

test('证据帧不可用时不渲染 img，只显示不可用文案', () => {
  const unavailable: CandidateView = {
    ...demoCandidateView,
    evidence: demoCandidateView.evidence.map((entry) => ({ ...entry, available: false })),
  };
  const state = applyCandidateView(initialAppState(), unavailable);
  const view = state.gui.candidate.cards['cand-01'];
  assert.ok(view !== undefined);
  const html = render(view, unavailable, true);
  assert.doesNotMatch(html, /frame-thumb/);
  assert.doesNotMatch(html, /capyagent-frame:/);
  assert.match(html, /帧不可用/);
});

test('发布后卡片只读并显示发布时间', () => {
  const { view, raw } = stateWithCandidate();
  const state = applyPublished(
    applyCandidateView(initialAppState(), raw),
    'cand-01',
    '1.5.0',
    '2026-12-09T11:00:00.000Z',
  );
  const published = state.gui.candidate.cards['cand-01'];
  assert.ok(published !== undefined);
  assert.equal(published.cardStatus, 'published');
  assert.equal(published.canPublish, false);
  assert.equal(published.canEdit, false);
  assert.equal(published.canReject, false);
  assert.equal(published.canRerun, true);

  const html = render(published, raw);
  assert.match(html, /已发布/);
  assert.match(html, /发布于/);
  assert.match(html, /disabled/);
  assert.ok(view.canPublish, '原视图不受影响');
});

test('拒绝后卡片只读并显示拒绝原因', () => {
  const { raw } = stateWithCandidate();
  const state = applyRejected(applyCandidateView(initialAppState(), raw), 'cand-01', '断言过窄');
  const rejected = state.gui.candidate.cards['cand-01'];
  assert.ok(rejected !== undefined);
  assert.equal(rejected.cardStatus, 'rejected');
  assert.equal(rejected.rejectionReason, '断言过窄');
  assert.equal(rejected.canPublish, false);
});

test('重复发布回执不改变卡片（幂等）', () => {
  const { raw } = stateWithCandidate();
  const once = applyPublished(
    applyCandidateView(initialAppState(), raw),
    'cand-01',
    '1.5.0',
    '2026-12-09T11:00:00.000Z',
  );
  const twice = applyPublished(once, 'cand-01', '1.6.0', '2026-12-09T12:00:00.000Z');
  assert.equal(twice, once);
});

test('只有验证类阻塞时发布仍可用：卡片改为「验证并发布」并提示自动复跑', () => {
  const missing: CandidateView = {
    ...demoCandidateView,
    publishBlockers: [
      {
        code: 'CANDIDATE_INVALID',
        detail: 'validation_missing',
        message: 'candidate has no replay validation',
      },
    ],
  };
  const state = applyCandidateView(initialAppState(), missing);
  const view = state.gui.candidate.cards['cand-01'];
  assert.ok(view !== undefined);
  assert.equal(view.canPublish, true);
  assert.equal(view.validationRequired, true);

  const html = render(view, missing);
  assert.match(html, /验证并发布/);
  assert.match(html, /发布前自动复跑 3 次/);
  const publishButton = html.match(/<button[^>]*>验证并发布<\/button>/)?.[0] ?? '';
  assert.ok(publishButton.length > 0, '找不到验证并发布按钮');
  assert.doesNotMatch(publishButton, /disabled=""/);
});

test('验证失败的候选显示未通过与阻塞原因，发布按钮仍可重试验证', () => {
  const failed: CandidateView = {
    ...demoCandidateView,
    candidate: {
      ...demoCandidateView.candidate,
      validation: {
        runs: 3,
        passRate: 2 / 3,
        performedAt: '2026-12-09T09:00:00.000Z',
        status: 'failed',
      },
    },
    publishBlockers: [
      {
        code: 'CANDIDATE_INVALID',
        detail: 'validation_failed',
        message: 'validation pass rate is 0.6666666666666666, expected 1.0',
      },
    ],
  } as CandidateView;
  const state = applyCandidateView(initialAppState(), failed);
  const view = state.gui.candidate.cards['cand-01'];
  assert.ok(view !== undefined);
  assert.equal(view.canPublish, true);
  const html = render(view, failed);
  assert.match(html, /验证未通过/);
  assert.match(html, /pass rate is 0\.66/);
});

test('候选卡键盘可达：发布/编辑/拒绝/展开都是原生按钮', () => {
  const { view, raw } = stateWithCandidate();
  const html = render(view, raw);
  assert.equal((html.match(/<button type="button"/g) ?? []).length, 4);
  assert.match(html, /role="region"/);
  assert.match(html, /aria-label="Candidate 审查 · 待审查"/);
});
