import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { GameProfileRef } from '../../src/contracts/game.js';
import type { ConstraintsLayer, GoalLayer, TrajectoryLayer } from '../../src/contracts/model.js';
import type { StateLedger } from '../../src/contracts/run.js';
import type { SkillManifest, SkillQuery, SkillSelectionAudit } from '../../src/contracts/skill.js';
import { skillManifestSchema, skillSelectionAuditSchema } from '../../src/contracts/skill.js';
import { assembleDecisionPackage } from '../../src/core/loop/context.js';
import type { Clock } from '../../src/core/loop/ports.js';
import { computeAuditId } from '../../src/core/skill/relevance.js';
import {
  SKILL_AUDIT_FILE,
  type SkillRunSelection,
  selectSkillForRun,
  splitSkillBody,
} from '../../src/core/skill/runtime.js';
import { AssetStore } from '../../src/core/store/asset-store.js';

/**
 * 运行期 Skill 加载（Issue #41；PRD §9.3；TRD §5.9、§5.10A）。
 *
 * F-34 的两个已发布 Skill：A 精确匹配（0.35 + 0.30 + 0.21 = 0.86），B 通用
 * （0.15 + 0.10 + 0 = 0.25）。只命中 A 时，决策包与 prompt 只含 A 的正文；
 * B 的正文一次都不读取；审计可离线复算。
 */

const GAME: GameProfileRef = {
  id: 'mock-game',
  version: '1.0.0',
  contentHash: 'a'.repeat(64),
};

const CLOCK: Clock = { now: () => Date.UTC(2026, 0, 1, 0, 0, 0) };

/** 目标词项：bag / now / open / potion / use（5 个）。 */
const GOAL_TEXT = 'open bag use potion now';
const TASK_TYPE = 'inventory_manage';

const BODY_A = [
  '# Bag Opener',
  '',
  'A-BODY-MARKER: open the bag before using a potion.',
  '',
  '## Open the bag',
  '',
  'Press B, wait for the grid, then pick the potion.',
].join('\n');

const BODY_B = [
  '# Generic Checklist',
  '',
  'B-BODY-MARKER: this walkthrough must never reach the prompt.',
].join('\n');

function manifest(overrides: Partial<SkillManifest> & Pick<SkillManifest, 'id'>): SkillManifest {
  return skillManifestSchema.parse({
    schemaVersion: 1,
    name: 'Placeholder',
    description: 'Placeholder description',
    applicableGames: [],
    taskGoalTypes: [],
    tags: [],
    keywords: [],
    version: '1.0.0',
    author: 'fixture',
    permissions: 'readOnlyText',
    ...overrides,
  });
}

const SKILL_A = manifest({
  id: 'skill-a',
  name: 'Bag Opener',
  description: 'Opens the bag quickly.',
  applicableGames: [GAME.id],
  taskGoalTypes: [TASK_TYPE],
  tags: ['inventory'],
  keywords: ['open', 'bag', 'potion'],
});

const SKILL_B = manifest({
  id: 'skill-b',
  name: 'Generic Checklist',
  description: 'A generic walkthrough.',
});

async function publishSkill(store: AssetStore, skill: SkillManifest, body: string): Promise<void> {
  await store.save({
    id: skill.id,
    version: skill.version,
    kind: 'skill',
    files: [
      { path: 'manifest.json', data: JSON.stringify(skill, null, 2) },
      { path: 'SKILL.md', data: body },
    ],
    publishBlockers: [],
  });
  await store.publish(skill.id, skill.version);
}

/** 记录每一次版本文件读取，用来证明未选中 Skill 的正文没有被加载。 */
class RecordingStore extends AssetStore {
  readonly reads: string[] = [];

  override async readVersionFile(
    id: string,
    version: string | undefined,
    relPath: string,
  ): Promise<Uint8Array> {
    this.reads.push(`${id}@${version ?? 'current'}/${relPath}`);
    return super.readVersionFile(id, version, relPath);
  }
}

function query(overrides: Partial<SkillQuery> = {}): SkillQuery {
  return {
    gameProfileRef: GAME,
    taskGoalType: TASK_TYPE,
    userGoalText: GOAL_TEXT,
    ...overrides,
  };
}

async function auditLines(dataRoot: string): Promise<SkillSelectionAudit[]> {
  const text = await readFile(join(dataRoot, SKILL_AUDIT_FILE), 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => skillSelectionAuditSchema.parse(JSON.parse(line)));
}

test('only the selected published skill body reaches the decision layer', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-skill-runtime-'));
  try {
    const store = new RecordingStore(dataRoot, { clock: CLOCK });
    await publishSkill(store, SKILL_A, BODY_A);
    await publishSkill(store, SKILL_B, BODY_B);

    const selection = await selectSkillForRun({
      dataRoot,
      query: query(),
      runId: 'run-skill-1',
      mode: 'explore',
      clock: CLOCK,
      store,
    });

    assert.equal(selection.decision.selectedSkillId, 'skill-a');
    const scores = new Map(
      selection.decision.candidates.map((candidate) => [candidate.skillId, candidate]),
    );
    const totalA = scores.get('skill-a')?.total ?? -1;
    const totalB = scores.get('skill-b')?.total ?? -1;
    assert.ok(Math.abs(totalA - 0.86) < 1e-9, `skill-a total was ${String(totalA)}`);
    assert.ok(Math.abs(totalB - 0.25) < 1e-9, `skill-b total was ${String(totalB)}`);

    // 决策层只有 A；B 的正文既不在层里，也没有被读取。
    assert.deepEqual(
      selection.layer.sections.map((section) => section.skillId),
      ['skill-a', 'skill-a'],
    );
    const layerText = JSON.stringify(selection.layer);
    assert.match(layerText, /A-BODY-MARKER/);
    assert.doesNotMatch(layerText, /B-BODY-MARKER/);
    assert.deepEqual(store.reads, [
      'skill-a@1.0.0/manifest.json',
      'skill-b@1.0.0/manifest.json',
      'skill-a@1.0.0/SKILL.md',
    ]);

    // 审计行记录查询、候选与选中 section；auditId 可离线复算。
    const lines = await auditLines(dataRoot);
    assert.equal(lines.length, 1);
    const audit = lines[0];
    assert.ok(audit !== undefined);
    assert.deepEqual(audit.goal, { text: GOAL_TEXT, taskGoalType: TASK_TYPE });
    assert.deepEqual(audit.bodiesLoaded, ['skill-a']);
    const selectedSections = audit.selectedSections;
    assert.deepEqual(
      selectedSections.map((section) => section.sectionId),
      selection.sections.map((section) => section.sectionId),
    );

    const { auditId, ...payload } = audit.decision;
    assert.equal(computeAuditId(payload), auditId);

    // 同一输入再选一次：排序、分数与 auditId 完全一致（审计可复算）。
    const again = await selectSkillForRun({
      dataRoot,
      query: query(),
      runId: 'run-skill-2',
      mode: 'explore',
      clock: CLOCK,
      store,
    });
    assert.equal(again.decision.auditId, selection.decision.auditId);
    assert.deepEqual(again.decision.candidates, selection.decision.candidates);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('no candidate above the threshold loads no body and still writes an audit line', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-skill-runtime-'));
  try {
    const store = new RecordingStore(dataRoot, { clock: CLOCK });
    await publishSkill(store, SKILL_A, BODY_A);

    const selection = await selectSkillForRun({
      dataRoot,
      query: query({ taskGoalType: 'unknown_task', userGoalText: 'zzz qqq' }),
      runId: 'run-skill-3',
      mode: 'explore',
      clock: CLOCK,
      store,
    });

    assert.equal(selection.decision.selectedSkillId, null);
    assert.deepEqual(selection.layer.sections, []);
    assert.deepEqual(store.reads, ['skill-a@1.0.0/manifest.json']);
    const lines = await auditLines(dataRoot);
    assert.deepEqual(lines[0]?.bodiesLoaded, []);
    assert.deepEqual(lines[0]?.selectedSections, []);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('section splitting is deterministic and ignores headings inside code fences', () => {
  const body = [
    'Intro line.',
    '',
    '## First',
    '',
    'alpha',
    '',
    '```ts',
    '## not a heading',
    '```',
    '',
    '## Second',
    '',
    'beta',
  ].join('\n');

  const sections = splitSkillBody({
    skillId: 'skill-a',
    version: '1.0.0',
    name: 'Skill A',
    body,
  });

  assert.deepEqual(
    sections.map((section) => section.sectionId),
    ['skill-a@1.0.0#1', 'skill-a@1.0.0#2', 'skill-a@1.0.0#3'],
  );
  assert.deepEqual(
    sections.map((section) => section.title),
    ['Skill A', 'First', 'Second'],
  );
  assert.equal(sections[1]?.content, 'alpha\n\n```ts\n## not a heading\n```');
  assert.deepEqual(
    splitSkillBody({ skillId: 'skill-a', version: '1.0.0', name: 'Skill A', body }),
    sections,
  );
});

test('a long selected body is still cut by the context assembler', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'capyagent-skill-runtime-'));
  try {
    const store = new AssetStore(dataRoot, { clock: CLOCK });
    const longBody = Array.from(
      { length: 4 },
      (_, index) => `## Part ${String(index + 1)}\n\n${'x'.repeat(8_000)}`,
    ).join('\n');
    await publishSkill(store, SKILL_A, longBody);

    const selection: SkillRunSelection = await selectSkillForRun({
      dataRoot,
      query: query(),
      runId: 'run-skill-4',
      mode: 'explore',
      clock: CLOCK,
      store,
    });
    assert.equal(selection.layer.sections.length, 4, 'selection must not pre-trim the body');

    const constraints: ConstraintsLayer = {
      systemPolicy: 'Structured actions only.',
      dangerousElements: [],
      tools: ['tap'],
    };
    const goal: GoalLayer = {
      goalText: GOAL_TEXT,
      taskGoalType: TASK_TYPE,
      goalAssertions: [],
      authorizations: [],
    };
    const ledger: StateLedger = { schemaVersion: 1, entries: {}, pendingSideEffects: [] };
    const trajectory: TrajectoryLayer = { steps: [], summaries: [] };

    const { package: decisionPackage, report } = assembleDecisionPackage({
      budget: { contextWindowTokens: 8_000, maxOutputTokens: 1_000 },
      constraints,
      goal,
      skill: selection.layer,
      ledger,
      latest: {
        frame: null,
        anchors: [],
        ocr: [],
        assertions: [],
        capturedAt: new Date(CLOCK.now()).toISOString(),
      },
      trajectory,
    });

    assert.equal(report.compressed, true);
    assert.equal(decisionPackage.skill.sections.length, 1);
    assert.equal(decisionPackage.skill.sections[0]?.truncated, true);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});
