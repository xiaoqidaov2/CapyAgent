import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DecisionInput, DecisionPackage } from '../../src/contracts/model.js';
import { workSystemPolicy } from '../../src/core/loop/loop.js';
import { buildHistoryMessages, buildSystemPrompt, buildUserText } from '../../src/model/prompt.js';

function decisionInput(): DecisionInput {
  const pkg: DecisionPackage = {
    constraints: {
      systemPolicy: 'structured actions only',
      dangerousElements: [],
      tools: ['applyPatch'],
    },
    goal: {
      goalText: 'fix the failing test',
      taskGoalType: 'coding',
      goalAssertions: [],
      authorizations: [],
    },
    skill: { sections: [] },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    observation: {
      frame: null,
      anchors: [],
      ocr: [],
      assertions: [],
      capturedAt: new Date(0).toISOString(),
    },
    trajectory: {
      steps: [],
      summaries: [],
      toolResult: {
        stepId: 'step-002',
        actionKind: 'shell',
        ok: true,
        summary: 'exit=1\nstderr:\nAssertionError: expected 1 to equal 2',
        truncated: true,
        artifact: {
          relPath: 'tool-results/run-1/step-002/shell.json',
          bytes: 20_000,
          sha256: 'a'.repeat(64),
        },
      },
    },
    history: { turns: [], tokens: 0, compressed: false, droppedTurns: 0 },
  };
  return {
    mode: 'explore',
    package: pkg,
    tools: ['applyPatch', 'readFile'],
  };
}

test('the system prompt teaches patches, ranges, and tail-preserving results', () => {
  const prompt = buildSystemPrompt(['applyPatch', 'readFile', 'searchFiles']);
  assert.match(prompt, /"kind":"applyPatch"/);
  assert.match(prompt, /"offset":120,"limit":80/);
  assert.match(prompt, /Never rewrite a whole file/);
  assert.match(prompt, /keep the END/);
  assert.match(prompt, /readFile\(readPath\)/);
  assert.match(prompt, /an artifact without readPath is human-readable only/);
});

test('the decision message carries the goal and constraints without task limits', () => {
  const text = buildUserText(decisionInput());
  assert.match(text, /fix the failing test/u);
  assert.match(text, /structured actions only/u);
  assert.doesNotMatch(text, /^## Budget$|^ {2}(?:steps|duration|tokens|cost) left:/mu);
});

test('the decision message carries the latest tool result and its artifact', () => {
  const text = buildUserText(decisionInput());
  assert.match(text, /last tool result #step-002 shell/);
  assert.match(text, /AssertionError: expected 1 to equal 2/);
  assert.match(text, /artifact tool-results\/run-1\/step-002\/shell\.json/);
  assert.match(text, /no readPath: this artifact cannot be read with readFile/);
  assert.doesNotMatch(text, /full result:/);
});

test('a readable artifact names the absolute path the model can readFile', () => {
  const input = decisionInput();
  const result = input.package.trajectory.toolResult;
  assert.ok(result !== undefined);
  assert.ok(result.artifact !== undefined);
  result.artifact = {
    ...result.artifact,
    readPath: 'C:/work/.capyagent/tool-results/run-1/step-002/shell.json',
  };

  const text = buildUserText(input);
  assert.match(
    text,
    /full result: C:\/work\/\.capyagent\/tool-results\/run-1\/step-002\/shell\.json \(read it with readFile\)/,
  );
  assert.doesNotMatch(text, /cannot be read with readFile/);
});

test('stage summaries and repeated steps reach the decision message', () => {
  const input = decisionInput();
  input.package.trajectory.summaries = ['earlier: three reads, no changes'];
  input.package.trajectory.steps = [
    {
      stepId: 'step-003',
      seq: 3,
      actionKind: 'readFile',
      result: 'success',
      brief: 'readFile: src/app.ts',
      repeatCount: 3,
    },
  ];
  const text = buildUserText(input);
  assert.match(text, /Stage summaries of earlier steps:/);
  assert.match(text, /earlier: three reads, no changes/);
  assert.match(text, /readFile: src\/app\.ts \(×3\)/);
});

test('the work system prompt names the workspace and the host tool schema', () => {
  const prompt = buildSystemPrompt(['readFile', 'applyPatch', 'shell', 'done'], {
    mode: 'work',
    systemPolicy: workSystemPolicy({
      root: 'C:/work',
      cwd: 'C:/work',
      allowedRoots: ['C:/work'],
    }),
  });
  assert.match(prompt, /C:\/work/);
  assert.match(prompt, /"kind":"readFile"/);
  assert.match(prompt, /"kind":"applyPatch"/);
  assert.match(prompt, /"kind":"shell"/);
  assert.doesNotMatch(prompt, /"kind":"tap"/);
  assert.doesNotMatch(prompt, /"kind":"key"/);
  assert.doesNotMatch(prompt, /You never write code/);
  assert.match(prompt, /Approval rules/);
});

test('the work system prompt treats the done reason as the user-facing answer', () => {
  const prompt = buildSystemPrompt(['done'], { mode: 'work' });
  assert.match(prompt, /reason of a done action is your final answer/);
  assert.match(prompt, /greeting, small talk/);
  assert.match(prompt, /one or two short sentences/);
  assert.match(prompt, /Never mention the machinery/);
  assert.match(prompt, /evidence-based summary/);
  // The game prompt keeps the terse contract; answering rules are work-only.
  assert.doesNotMatch(buildSystemPrompt(['done']), /final answer/);
});

test('the decision message does not leak the goal-assertion count', () => {
  assert.doesNotMatch(buildUserText(decisionInput()), /goal assertions/);
});

test('history messages alternate user and assistant and keep the summary in the first user turn', () => {
  const messages = buildHistoryMessages({
    turns: [
      {
        goalText: 'read package.json',
        conclusion: { terminal: 'Done', summary: 'read it' },
        closingReason: 'manifest is read',
        evidence: ['{"name":"fixture"}'],
        at: new Date(0).toISOString(),
      },
      {
        goalText: 'change the script',
        conclusion: { terminal: 'Done', summary: 'changed it' },
        evidence: ['patched package.json'],
        at: new Date(1).toISOString(),
      },
    ],
    summary: 'earlier work',
    tokens: 10,
    compressed: true,
    droppedTurns: 1,
  });
  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.role, 'user');
  assert.match(messages[0]?.text ?? '', /Session summary so far:\nearlier work/);
  assert.match(messages[0]?.text ?? '', /Round goal:\nread package\.json/);
  assert.equal(messages[1]?.role, 'assistant');
  assert.match(messages[1]?.text ?? '', /manifest is read/);
  assert.match(messages[1]?.text ?? '', /fixture/);
  assert.equal(messages[2]?.role, 'user');
  assert.equal(messages[3]?.role, 'assistant');
});
