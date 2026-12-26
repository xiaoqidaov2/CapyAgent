import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  type CreatedWorkPorts,
  createWorkPorts,
  runWorkComposition,
} from '../../src/cli/composition.js';
import type { AgentAction } from '../../src/contracts/model.js';
import type { RunEvent } from '../../src/contracts/run.js';
import type { Clock, EventSink } from '../../src/core/loop/ports.js';
import {
  deriveHistoryLayer,
  deriveHistoryLayerWithProvenance,
  modelTurnSummarizer,
} from '../../src/core/session/history.js';
import type { WorkSession } from '../../src/core/session/work-session.js';
import {
  beginWorkRound,
  finishWorkRound,
  WorkSessionStore,
} from '../../src/core/session/work-session.js';
import { readTrace } from '../../src/core/trace/trace-sink.js';

/**
 * G5 / LY-24 acceptance (Issue #44): three rounds in one session, no game
 * window, and the second round's prompt carries what the first round read.
 *
 * The endpoint is a local OpenAI-compatible stub (deterministic, no real
 * provider). The workspace is a real temp folder: readFile, applyPatch and
 * `npm test` run through the production host layer.
 */

type ChatRequest = {
  messages?: { role?: string; content?: unknown }[];
  [key: string]: unknown;
};

const GOALS = [
  'Read package.json and report the project version.',
  'Change the test script in package.json to add --verbose.',
  'Run npm test; if it fails, fix test.js and run it again.',
];

const DONE = (reason: string): AgentAction => ({
  kind: 'done',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason,
});

const SCRIPT: AgentAction[] = [
  {
    kind: 'readFile',
    path: 'package.json',
    sideEffect: 'readOnly',
    reason: 'read the manifest first',
  },
  DONE('package.json is read'),
  {
    kind: 'applyPatch',
    path: 'package.json',
    oldText: '"test": "node test.js"',
    newText: '"test": "node test.js --verbose"',
    sideEffect: 'dangerous',
    reason: 'change the test script',
  },
  DONE('the test script is updated'),
  {
    kind: 'shell',
    command: 'npm test',
    sideEffect: 'dangerous',
    reason: 'run the test suite and look at the failure',
  },
  {
    kind: 'applyPatch',
    path: 'test.js',
    oldText: 'process.exit(1);',
    newText: 'process.exit(0);',
    sideEffect: 'dangerous',
    reason: 'fix the failing assertion',
  },
  {
    kind: 'shell',
    command: 'npm test',
    sideEffect: 'dangerous',
    reason: 'confirm the suite passes after the fix',
  },
  DONE('the suite passes'),
];

type Stub = {
  baseUrl: string;
  requests: ChatRequest[];
  close(): Promise<void>;
};

function sseAction(res: ServerResponse, action: AgentAction): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'stub-chat',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  res.write(chunk({ role: 'assistant', content: '' }, null));
  res.write(chunk({ content: JSON.stringify(action) }, null));
  res.write(
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1_700_000_000,
      model: 'stub-chat',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    })}\n\n`,
  );
  res.write('data: [DONE]\n\n');
  res.end();
}

function startStub(): Promise<Stub> {
  const requests: ChatRequest[] = [];
  const server: Server = createServer((req, res) => {
    const url = req.url ?? '';
    if (req.method === 'GET' && url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-chat', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && url.endsWith('/chat/completions')) {
      let body = '';
      req.on('data', (chunk: string) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed: ChatRequest;
        try {
          parsed = JSON.parse(body) as ChatRequest;
        } catch {
          parsed = { raw: body };
        }
        requests.push(parsed);
        const action = SCRIPT[requests.length - 1];
        if (action === undefined) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'script exhausted' } }));
          return;
        }
        sseAction(res, action);
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  const { promise, resolve } = Promise.withResolvers<Stub>();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo;
    resolve({
      baseUrl: `http://127.0.0.1:${port}`,
      requests,
      close: async () => {
        server.closeAllConnections();
        const { promise: closed, resolve: done } = Promise.withResolvers<void>();
        server.close(() => done());
        await closed;
      },
    });
  });
  return promise;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part !== 'object' || part === null || !('text' in part)) return '';
      return typeof part.text === 'string' ? part.text : '';
    })
    .join('\n');
}

function messageTexts(request: ChatRequest): { role: string; text: string }[] {
  return (request.messages ?? []).map((message) => ({
    role: message.role ?? '',
    text: textOfContent(message.content),
  }));
}

function newSession(sessionId: string, at: string): WorkSession {
  return {
    sessionId,
    title: 'work session',
    createdAt: at,
    updatedAt: at,
    items: [],
    runs: [],
    runExtras: {},
  };
}

const clock: Clock = { now: () => Date.now() };

test('three work rounds share one session and the next prompt carries the last result', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-work-e2e-'));
  const workspace = join(root, 'workspace');
  // Production default for `capyagent work`: the data root nests inside the workspace,
  // so the full tool results are inside the allowed roots (#79).
  const dataRoot = join(workspace, '.capyagent');
  const stub = await startStub();
  const store = new WorkSessionStore(dataRoot);
  const events: RunEvent[] = [];
  const sink: EventSink = { emit: (event) => events.push(event) };
  let created: CreatedWorkPorts | undefined;
  try {
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, 'package.json'),
      `${JSON.stringify(
        {
          name: 'work-fixture',
          version: '9.9.9',
          private: true,
          scripts: { test: 'node test.js' },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    await writeFile(
      join(workspace, 'test.js'),
      "console.error('expected 2, got 1');\nprocess.exit(1);\n",
      'utf8',
    );

    created = await createWorkPorts({
      dataRoot,
      allowRoots: [workspace],
      allowedExecutables: [],
      model: { baseUrl: stub.baseUrl, apiKey: 'stub-key' },
      events: sink,
      clock,
      unattended: false,
      confirm: async () => true,
    });

    let session = newSession('session-work-e2e', new Date(clock.now()).toISOString());
    const outcomes = [];
    for (const [index, goal] of GOALS.entries()) {
      const startedAt = new Date(clock.now()).toISOString();
      const messageId = `msg-${index + 1}`;
      const withGoal = beginWorkRound(session, { goal, itemId: messageId, at: startedAt });
      await store.save(withGoal);
      const history = await deriveHistoryLayer({
        session: withGoal,
        currentGoalItemId: messageId,
        summarize: modelTurnSummarizer(created.ports.model),
      });
      const outcome = await runWorkComposition({
        config: {
          dataRoot,
          workspaceRoot: workspace,
          allowedRoots: [workspace],
          goal,
          sessionId: withGoal.sessionId,
          runId: `run-work-${index + 1}`,
          modelProfileId: created.ports.model.profile.id,
          history,
        },
        ports: created.ports,
        signal: new AbortController().signal,
      });
      outcomes.push(outcome);
      assert.equal(outcome.result.terminal, 'Done');
      assert.equal(outcome.result.reason, 'unverified_work_completion');
      session = finishWorkRound(withGoal, {
        runId: outcome.result.runId,
        startedAt,
        terminal: outcome.result.terminal,
        summary: 'work round finished',
        tracePath: outcome.tracePath,
        endedAt: new Date(clock.now()).toISOString(),
      });
      await store.save(session);
    }

    assert.equal(stub.requests.length, SCRIPT.length);
    assert.equal(outcomes.length, 3);

    // Round 1 readFile: its artifact carries an absolute readPath the model can
    // hand back to readFile, and that read returns the complete file (#79).
    const readSteps = await readTrace(outcomes[0]?.tracePath ?? '');
    const readArtifact = readSteps[0]?.toolResult?.artifact;
    assert.ok(readArtifact?.readPath !== undefined);
    const fullRead = await created.ports.host.readFile({ path: readArtifact.readPath });
    assert.match(fullRead.content, /"version": "9\.9\.9"/);

    // Round 1: no history, the system prompt names the workspace and hosts schema.
    const round1 = messageTexts(stub.requests[0] as ChatRequest);
    assert.equal(round1[0]?.role, 'system');
    assert.match(round1[0]?.text ?? '', new RegExp(workspace.replace(/\\/g, '\\\\')));
    assert.match(round1[0]?.text ?? '', /"kind":"readFile"/);
    assert.match(round1[0]?.text ?? '', /"kind":"applyPatch"/);
    assert.match(round1[0]?.text ?? '', /"kind":"shell"/);
    assert.doesNotMatch(round1[0]?.text ?? '', /You never write code/);
    assert.equal(round1.filter((message) => message.role === 'user').length, 1);
    assert.ok(!(round1[0]?.text ?? '').includes('Round goal:'));

    // Round 2: the first request carries round 1's goal as a user message and the
    // package.json content as an assistant evidence line; the current goal follows.
    const round2 = messageTexts(stub.requests[2] as ChatRequest);
    assert.equal(round2[0]?.role, 'system');
    const userMessages = round2.filter((message) => message.role === 'user');
    const assistantMessages = round2.filter((message) => message.role === 'assistant');
    assert.equal(userMessages.length, 2);
    assert.equal(assistantMessages.length, 1);
    assert.match(userMessages[0]?.text ?? '', /Round goal:/);
    assert.match(userMessages[0]?.text ?? '', /Read package\.json/);
    assert.match(assistantMessages[0]?.text ?? '', /organized from that round's Trace/);
    assert.match(assistantMessages[0]?.text ?? '', /work-fixture/);
    assert.match(userMessages[1]?.text ?? '', /Change the test script/);

    // Round 3: both earlier goals are present, and the run-2 patch evidence too.
    const round3 = messageTexts(stub.requests[4] as ChatRequest);
    const round3Users = round3.filter((message) => message.role === 'user');
    assert.equal(round3Users.length, 3);
    assert.match(round3Users[0]?.text ?? '', /Read package\.json/);
    assert.match(round3Users[1]?.text ?? '', /Change the test script/);
    assert.match(round3Users[2]?.text ?? '', /Run npm test/);

    const finalPackage = JSON.parse(await readFile(join(workspace, 'package.json'), 'utf8')) as {
      scripts: { test: string };
    };
    assert.equal(finalPackage.scripts.test, 'node test.js --verbose');
    assert.match(await readFile(join(workspace, 'test.js'), 'utf8'), /process\.exit\(0\)/);

    // Round 3's trace keeps the failing shell tail and the fix, with host audit.
    const steps = await readTrace(outcomes[2]?.tracePath ?? '');
    assert.equal(steps.length, 4);
    const failing = steps[0];
    assert.ok(failing !== undefined);
    assert.equal(failing.action.kind, 'shell');
    assert.equal(failing.beforeFrame, undefined);
    assert.equal(failing.hostAction?.kind, 'shell');
    assert.equal(failing.hostAction?.command, 'npm test');
    assert.match(failing.toolResult?.summary ?? '', /expected 2, got 1/);
    const fixed = steps[1];
    assert.ok(fixed !== undefined);
    assert.equal(fixed.hostAction?.kind, 'applyPatch');
    assert.equal(fixed.hostAction?.path, 'test.js');
    assert.equal(steps[2]?.hostAction?.exitCode, 0);
    assert.equal(steps[3]?.action.kind, 'done');
    assert.ok(steps.every((step) => step.beforeFrame === undefined));

    // The session record still has all six items and the raw trace pointers.
    const stored = await store.load('session-work-e2e');
    assert.ok(stored !== undefined);
    assert.equal(stored.items.filter((item) => item.kind === 'user_goal').length, 3);
    assert.equal(stored.items.filter((item) => item.kind === 'agent_conclusion').length, 3);
    assert.equal(stored.runs.length, 3);
    for (const run of stored.runs) assert.ok(run.tracePath !== undefined);

    // No window frame, no device event, no screenshot anywhere in the run.
    assert.ok(events.every((event) => event.type !== 'probe.completed'));
    assert.ok(
      events
        .filter((event) => event.type === 'observe.completed')
        .every((event) => event.frameRef === undefined),
    );
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('history summary records model/deterministic provenance and stays out of long-term memory', async () => {
  const at = '2026-12-23T10:00:00.000Z';
  let session = newSession('session-provenance', at);
  for (let index = 1; index <= 4; index += 1) {
    const goalId = `msg-${index}`;
    session = beginWorkRound(session, { goal: `goal ${index}`, itemId: goalId, at });
    session = finishWorkRound(session, {
      runId: `run-${index}`,
      startedAt: at,
      terminal: 'Done',
      summary: `conclusion ${index}`,
      endedAt: at,
    });
  }
  const fromModel = await deriveHistoryLayerWithProvenance({
    session,
    summarize: async () => 'model-written summary',
  });
  assert.equal(fromModel.summarySource, 'model');
  assert.equal(fromModel.layer.summary, 'model-written summary');
  assert.equal(fromModel.layer.compressed, true);

  const fromFallback = await deriveHistoryLayerWithProvenance({
    session,
    summarize: async () => {
      throw new Error('provider down');
    },
  });
  assert.equal(fromFallback.summarySource, 'deterministic');
  assert.match(fromFallback.layer.summary ?? '', /goal 1/);

  const shortSession = newSession('session-short', at);
  const short = await deriveHistoryLayerWithProvenance({ session: shortSession });
  assert.equal(short.summarySource, undefined);
  assert.equal(short.layer.summary, undefined);
});

test('work session store serializes concurrent updates and keeps one conclusion per run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-work-store-'));
  try {
    const store = new WorkSessionStore(join(root, 'data'));
    const at = '2026-12-23T10:00:00.000Z';
    const initial = beginWorkRound(newSession('session-atomic', at), {
      goal: 'atomic updates',
      itemId: 'msg-1',
      at,
    });
    await store.save(initial);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        store.update('session-atomic', (current) => {
          assert.ok(current !== undefined);
          return {
            ...current,
            items: [
              ...current.items,
              {
                kind: 'system_notice',
                itemId: `notice-${index}`,
                severity: 'info',
                text: `notice ${index}`,
                at,
              },
            ],
            updatedAt: at,
          };
        }),
      ),
    );
    const updated = await store.load('session-atomic');
    assert.ok(updated !== undefined);
    assert.equal(updated.items.filter((item) => item.kind === 'system_notice').length, 8);

    const once = finishWorkRound(updated, {
      runId: 'run-atomic',
      startedAt: at,
      terminal: 'Done',
      summary: 'done',
      endedAt: at,
    });
    const twice = finishWorkRound(once, {
      runId: 'run-atomic',
      startedAt: at,
      terminal: 'Failed',
      summary: 'duplicate',
      endedAt: at,
    });
    assert.equal(twice, once);
    await store.save(twice);
    const reloaded = await store.load('session-atomic');
    assert.ok(reloaded !== undefined);
    assert.equal(
      reloaded.items.filter(
        (item) => item.kind === 'agent_conclusion' && item.runId === 'run-atomic',
      ).length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
