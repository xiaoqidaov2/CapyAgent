import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { scopeSchema } from '../../src/contracts/execution.js';
import type { Plan, PlanEvent } from '../../src/contracts/plan.js';
import { PlanModeController } from '../../src/core/loop/plan-mode.js';
import { PlanCard } from '../../src/renderer/components/PlanCard.js';

/** Plan card (0.2.0, T18): visible version, scope, graph, receipts and non-grant wording. */

const NO_CLOCK = { now: () => Date.UTC(2026, 0, 1) };

const SCOPE = scopeSchema.parse({
  workspaceRoots: ['/workspace'],
  appIds: ['app-a'],
  accountAliases: [],
  effects: ['readFile', 'writeFile'],
  networkOrigins: [],
  rev: 2,
});

function makePlan(controller: PlanModeController): Plan {
  return controller.createDraft({
    id: 'plan-ui',
    goal: '更新报告并验证',
    assumptions: ['用户已指出报告位置'],
    steps: [
      {
        id: 'read',
        dependsOn: [],
        effects: [{ kind: 'readFile', resource: '/workspace/report.md', sideEffect: 'readOnly' }],
        verify: '读取成功',
        rollback: '无需回退',
      },
      {
        id: 'write',
        dependsOn: ['read'],
        effects: [
          { kind: 'writeFile', resource: '/workspace/report.md', sideEffect: 'irreversible' },
        ],
        verify: '测试通过',
        rollback: '恢复原文件',
      },
    ],
    evidence: [{ id: 'ev-1', summary: '报告包含过期版本号', refs: [{ stepId: 'read', seq: 2 }] }],
  });
}

test('PlanCard shows draft fields, dependency graph, scope, evidence and rollback', () => {
  const events: PlanEvent[] = [];
  const controller = new PlanModeController({
    context: {
      sessionId: 'session-ui',
      target: {
        bindingId: 'binding-ui',
        hwndHex: '0x200',
        pid: 777,
        appId: 'app-a',
      },
      scope: SCOPE,
      configRev: 9,
    },
    clock: NO_CLOCK,
    events: { emit: (event) => events.push(event) },
    idFactory: () => 'plan-ui',
    confirmationIdFactory: () => 'confirm-ui-1',
  });
  const draft = makePlan(controller);
  const html = renderToStaticMarkup(
    PlanCard({ plan: draft, events, onReview: () => undefined, onEdit: () => undefined }),
  );
  assert.match(html, /data-card="plan"/);
  assert.match(html, /data-status="draft"/);
  assert.match(html, /data-plan-rev="1"/);
  assert.match(html, /更新报告并验证/);
  assert.match(html, /用户已指出报告位置/);
  assert.match(html, /\/workspace/);
  assert.match(html, /app-a/);
  assert.match(html, /report\.md/);
  assert.match(html, /readFile/);
  assert.match(html, /writeFile/);
  assert.match(html, /读取成功/);
  assert.match(html, /恢复原文件/);
  assert.doesNotMatch(html, /预算|Token 上限|最大步数/);
  assert.match(html, /报告包含过期版本号/);
  assert.match(html, /data-step-id="write"/);
  assert.match(html, /依赖：read/);
  assert.match(html, /提交审阅/);
  assert.match(html, /范围/);
  assert.match(html, /调查证据/);
  assert.doesNotMatch(html, /确认回执/);
});

test('PlanCard reviewing/accepted states show exact version, non-grant copy and receipts', async () => {
  const events: PlanEvent[] = [];
  const controller = new PlanModeController({
    context: {
      sessionId: 'session-ui',
      target: null,
      scope: SCOPE,
      configRev: 9,
    },
    clock: NO_CLOCK,
    events: { emit: (event) => events.push(event) },
    idFactory: () => 'plan-ui',
    confirmationIdFactory: () => 'confirm-ui-1',
  });
  const draft = makePlan(controller);
  const reviewed = await controller.transition(draft.id, draft.rev, draft.hash, 'review');
  assert.equal(reviewed.status, 'accepted');
  if (reviewed.status !== 'accepted') throw new Error('review failed');
  const reviewingHtml = renderToStaticMarkup(
    PlanCard({
      plan: reviewed.value,
      events,
      onAccept: () => undefined,
      onReject: () => undefined,
      onEdit: () => undefined,
    }),
  );
  assert.match(reviewingHtml, /data-status="reviewing"/);
  assert.match(reviewingHtml, /确认版本 1/);
  assert.match(reviewingHtml, /拒绝计划/);
  assert.match(reviewingHtml, /编辑计划/);
  assert.match(reviewingHtml, /T06/);
  assert.match(reviewingHtml, /旧确认失效/);
  assert.match(reviewingHtml, /data-event-type="review_started"/);
  assert.match(reviewingHtml, /data-event-type="draft_created"/);
  assert.match(reviewingHtml, /confirm-ui-1|确认版本 1/);

  const accepted = await controller.transition(
    reviewed.value.id,
    reviewed.value.rev,
    reviewed.value.hash,
    'accept',
  );
  assert.equal(accepted.status, 'accepted');
  if (accepted.status !== 'accepted') throw new Error('accept failed');
  const acceptedHtml = renderToStaticMarkup(
    PlanCard({
      plan: accepted.value,
      events,
      onStart: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(acceptedHtml, /data-status="accepted"/);
  assert.match(acceptedHtml, /确认回执/);
  assert.match(acceptedHtml, /confirm-ui-1/);
  assert.match(acceptedHtml, /data-event-type="accepted"/);
  assert.match(acceptedHtml, /计划确认不等于执行授权/);
  assert.match(acceptedHtml, /开始执行/);
  assert.match(acceptedHtml, /撤回计划/);
  assert.doesNotMatch(acceptedHtml, /确认版本 1/);
});

test('PlanCard cancelled state hides action buttons and shows refusal receipt', async () => {
  const events: PlanEvent[] = [];
  const controller = new PlanModeController({
    context: { sessionId: 'session-ui', target: null, scope: SCOPE, configRev: 9 },
    clock: NO_CLOCK,
    events: { emit: (event) => events.push(event) },
    idFactory: () => 'plan-ui',
  });
  const draft = makePlan(controller);
  const reviewed = await controller.transition(draft.id, draft.rev, draft.hash, 'review');
  if (reviewed.status !== 'accepted') throw new Error('review failed');
  const cancelled = await controller.transition(
    reviewed.value.id,
    reviewed.value.rev,
    reviewed.value.hash,
    'reject',
  );
  if (cancelled.status !== 'accepted') throw new Error('reject failed');
  const html = renderToStaticMarkup(
    PlanCard({
      plan: cancelled.value,
      events,
      onAccept: () => undefined,
      onReject: () => undefined,
      onCancel: () => undefined,
    }),
  );
  assert.match(html, /data-status="cancelled"/);
  assert.match(html, /已取消/);
  assert.match(html, /data-event-type="rejected"/);
  assert.doesNotMatch(html, /确认版本 1/);
  assert.doesNotMatch(html, /<button/);
});
