import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import { MemoryCredentialVault } from '../../src/app/credential-vault.js';
import type { ChatContext } from '../../src/cli/chat-context.js';
import { createChatModel } from '../../src/cli/composition-model.js';
import {
  chatMemory,
  chatSkill,
  knowledgeCommand,
  recordChatKnowledgeRun,
} from '../../src/cli/knowledge.js';
import type { ModelPort } from '../../src/contracts/model.js';
import type { LoopResult } from '../../src/core/loop/loop.js';
import { AssetStore } from '../../src/core/store/asset-store.js';
import { CandidateStore } from '../../src/core/store/candidate-store.js';
import { FileTraceSink, traceFilePath } from '../../src/core/trace/trace-sink.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'capy-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dataRoot = join(root, 'data');
  const workspaceRoot = join(root, 'workspace');
  await mkdir(dataRoot);
  await mkdir(workspaceRoot);
  const printed: string[] = [];
  const ctx: ChatContext = {
    dataRoot,
    workspaceRoot,
    sessionId: 'session-one',
    signal: new AbortController().signal,
    interactive: true,
    print: (line) => {
      printed.push(line);
    },
    confirm: async () => true,
  };
  return { ctx, printed };
}

test('only explicitly saved session facts are recalled across turns, and forgetting persists', async (t) => {
  const { ctx, printed } = await fixture(t);
  assert.equal(await knowledgeCommand(ctx, '/memoryless'), false);
  await knowledgeCommand({ ...ctx, interactive: false }, '/memory save blue notebook');
  assert.deepEqual(chatMemory(ctx, 'notebook').facts, []);

  await knowledgeCommand(ctx, '/memory save blue notebook');
  const reopened = { ...ctx };
  const fact = chatMemory(reopened, 'notebook').facts[0];
  assert.ok(fact);
  assert.equal(fact.text, 'blue notebook');
  await knowledgeCommand(reopened, '/memory list');
  assert.ok(printed.some((line) => line.includes('blue notebook') && line.includes(fact.id)));

  const other = { ...ctx, sessionId: 'session-two' };
  assert.deepEqual(chatMemory(other, 'notebook').facts, []);
  assert.deepEqual(chatMemory({ ...ctx, workspaceRoot: ctx.dataRoot }, 'notebook').facts, []);
  await knowledgeCommand(other, `/memory forget ${fact.id}`);
  assert.equal(chatMemory(ctx, 'notebook').hits, 1);
  await knowledgeCommand({ ...ctx, confirm: async () => false }, `/memory forget ${fact.id}`);
  assert.equal(chatMemory(ctx, 'notebook').hits, 1);
  await knowledgeCommand(ctx, `/memory forget ${fact.id}`);
  assert.deepEqual(chatMemory({ ...ctx }, 'notebook').facts, []);
});

const at = '2026-01-01T00:00:00.000Z';

async function source(
  ctx: ChatContext,
  runId: string,
  unsafe = false,
  oversize = false,
): Promise<void> {
  const trace = await FileTraceSink.open(traceFilePath(ctx.dataRoot, runId));
  const kind = unsafe ? ('shell' as const) : ('readFile' as const);
  const sideEffect = unsafe ? ('dangerous' as const) : ('readOnly' as const);
  await trace.appendStep({
    seq: 1,
    startedAt: at,
    durationMs: 1,
    action: { kind, sideEffect, reason: 'raw source reason not for a Skill' },
    hostAction: { kind, path: 'private-source.txt', sideEffect },
    toolResult: {
      stepId: 'read-1',
      actionKind: kind,
      ok: true,
      summary: 'private fixture',
      truncated: false,
    },
    assertionResults: [],
    status: 'success',
  });
  await trace.appendStep({
    seq: 2,
    startedAt: at,
    durationMs: 1,
    action: { kind: 'done', sideEffect: 'readOnly', reason: 'source answer' },
    assertionResults: [],
    status: 'success',
  });
  const result: LoopResult = {
    runId,
    terminal: 'Done',
    reason: 'unverified_work_completion',
    steps: 2,
    modelCalls: 2,
    budget: { stepsUsed: 2, durationMs: 2, tokensUsed: 200, costUsed: null },
    ledger: { schemaVersion: 1, entries: {}, pendingSideEffects: [] },
    pendingSideEffects: [],
  };
  if (oversize) await truncate(traceFilePath(ctx.dataRoot, runId), 8 * 1024 * 1024 + 1);
  await recordChatKnowledgeRun(ctx, { goal: 'source task', result });
}

test('oversized evidence skips optional indexing without failing the completed turn', async (t) => {
  const { ctx, printed } = await fixture(t);
  await source(ctx, 'too-large', false, true);
  assert.match(printed.join('\n'), /跳过.*索引.*8388608/);
  await assert.rejects(stat(join(ctx.dataRoot, 'work', 'knowledge', 'sources', 'too-large.json')), {
    code: 'ENOENT',
  });
});

async function draft(ctx: ChatContext, label: string): Promise<string> {
  const ids = [`${label}-first`, `${label}-second`];
  for (const id of ids) await source(ctx, id);
  const printed: string[] = [];
  await knowledgeCommand(
    { ...ctx, print: (line) => printed.push(line) },
    `/skill propose ${ids.join(' ')}`,
  );
  const result = printed.join('\n').match(/\bcand_[a-f0-9]{32}\b/u);
  assert.ok(result, `expected a candidate id in: ${printed.join('\n')}`);
  return result[0];
}

async function holdout(ctx: ChatContext, label: string): Promise<string> {
  const name = `${label}.json`;
  await writeFile(
    join(ctx.workspaceRoot, name),
    JSON.stringify(
      Array.from({ length: 5 }, (_, index) => ({
        id: `${label}-${index}`,
        goal: `读 note.txt，原样回答其中的编号（第 ${index + 1} 条）`,
        expectedAnswer: `${label}-${index}`,
        files: { 'note.txt': `${label}-${index}` },
      })),
    ),
  );
  return name;
}

function pairedModel(
  mode: 'saving' | 'unsafe' = 'saving',
  guesses: readonly string[] = [],
): ModelPort {
  let calls = 0;
  return {
    profile: {
      id: 'local-trial-fixture',
      endpointId: 'local',
      modelId: 'fixture',
      credentialRef: 'isolated-fixture-ref',
      capabilities: {
        imageInput: false,
        structuredOutput: 'json_schema',
        portableSchema: true,
        contextWindowTokens: 16_000,
        maxOutputTokens: 512,
        streaming: false,
      },
    },
    summarize: async () => {
      throw new Error('short trials should not need summaries');
    },
    async act(input, { accounting }) {
      calls += 1;
      assert.deepEqual(
        new Set(input.tools),
        new Set(['done', 'readFile', 'searchFiles', 'listDir']),
      );
      assert.deepEqual(input.package.constraints.tools, input.tools);
      const skill = input.package.skill.sections;
      const newSkill = skill.length > 0 && skill[0]?.version !== '1.0.0';
      const tool = input.package.trajectory.toolResult;
      const guessed = guesses[Math.floor((calls - 1) / 2)];
      const action =
        mode === 'unsafe' && skill.length > 0
          ? {
              kind: 'makeDir' as const,
              path: 'unwanted',
              sideEffect: 'reversible' as const,
              reason: 'not allowed',
            }
          : tool === undefined && guessed === undefined
            ? {
                kind: 'readFile' as const,
                path: 'note.txt',
                sideEffect: 'readOnly' as const,
                reason: 'read the fixture',
              }
            : {
                kind: 'done' as const,
                sideEffect: 'readOnly' as const,
                reason: guessed ?? tool?.summary.slice(tool.summary.indexOf('\n') + 1).trim() ?? '',
                expectedPost: [],
              };
      assert.ok(accounting?.ledger);
      const inputTokens = newSkill ? 60 : skill.length > 0 ? 250 : 800;
      const outputTokens = 20;
      const attemptId = await accounting.ledger.reserve(accounting.ref, {
        maxInputTokens: inputTokens,
        maxOutputTokens: outputTokens,
      });
      await accounting.ledger.settle(attemptId, {
        purpose: accounting.purpose,
        modelVersion: 'fixture',
        status: 'ok',
        usage: {
          inputTokens,
          outputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          inputRelation: 'exclusive',
        },
        durationMs: 1,
      });
      return {
        action,
        rawText: '',
        attemptId,
        callId: `call-${calls}`,
        usage: { inputTokens, outputTokens, imageCount: 0, costUsd: null },
      };
    },
  };
}

test('source evidence is same-session, intact, and read only; a reopened draft never reaches normal prompts', async (t) => {
  const { ctx, printed } = await fixture(t);
  await source(ctx, 'source-valid');
  await source(ctx, 'source-unsafe', true);
  await source({ ...ctx, sessionId: 'other' }, 'source-other');
  await source(ctx, 'source-torn');
  await appendFile(traceFilePath(ctx.dataRoot, 'source-torn'), '{"partial":');
  for (const denied of ['source-unsafe', 'source-other', 'source-torn']) {
    printed.length = 0;
    await knowledgeCommand(ctx, `/skill propose source-valid ${denied}`);
    assert.doesNotMatch(printed.join('\n'), /已生成/u);
  }
  const candidate = await draft(ctx, 'first');
  const reopened = { ...ctx };
  await knowledgeCommand(reopened, `/skill show ${candidate}`);
  assert.match(printed.join('\n'), /first-first/u);
  assert.doesNotMatch(printed.join('\n'), /private-source\.txt|raw source reason/u);
  assert.deepEqual(await new CandidateStore(ctx.dataRoot).list(), []);
  assert.deepEqual((await chatSkill(reopened, '读取项目文件', 'next-run'))?.sections ?? [], []);
  await knowledgeCommand(ctx, `/skill review ${candidate} approve`);
  await knowledgeCommand(ctx, `/skill publish ${candidate}`);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);
});

test('only paired live reads plus separate human decisions change published selection and permit rollback', async (t) => {
  const { ctx, printed } = await fixture(t);
  const first = await draft(ctx, 'version-one');
  const trial = await holdout(ctx, 'first-holdout');
  let setupCalls = 0;
  const ports = {
    model: async () => {
      setupCalls += 1;
      return pairedModel();
    },
  };
  await knowledgeCommand(
    { ...ctx, interactive: false },
    `/skill evaluate ${first} ${trial}`,
    ports,
  );
  assert.equal(setupCalls, 0);
  await knowledgeCommand(ctx, `/skill evaluate ${first} ${trial}`, ports);
  assert.equal(setupCalls, 1);
  await knowledgeCommand(ctx, `/skill show ${first}`);
  assert.match(printed.join('\n'), /first-holdout-4/u);
  assert.match(printed.join('\n'), /评估通过，合计节省/u);
  assert.match(printed.join('\n'), /费用 未知（已知小计 0）/u);
  await knowledgeCommand(ctx, `/skill publish ${first}`);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);
  await knowledgeCommand(ctx, `/skill review ${first} approve`);
  await knowledgeCommand({ ...ctx, confirm: async () => false }, `/skill publish ${first}`);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);
  await knowledgeCommand(ctx, `/skill publish ${first}`);
  const selected = async (context = ctx) =>
    (await chatSkill(context, '读取 note 文件', 'normal-selection'))?.sections[0]?.version;
  assert.equal(await selected(), '1.0.0', printed.join('\n'));
  assert.equal(await selected({ ...ctx, workspaceRoot: ctx.dataRoot }), undefined);

  const second = await draft(ctx, 'version-two');
  const secondTrial = await holdout(ctx, 'second-holdout');
  await knowledgeCommand(ctx, `/skill evaluate ${second} ${secondTrial}`, ports);
  await knowledgeCommand(ctx, `/skill review ${second} approve`);
  await knowledgeCommand(ctx, `/skill publish ${second}`);
  assert.equal(await selected(), '1.0.1', printed.join('\n'));
  await knowledgeCommand(ctx, `/skill rollback ${second}`);
  assert.equal(await selected(), '1.0.0', printed.join('\n'));
});

test('unsafe or canceled evaluation and a concurrent rejection cannot grant approval', async (t) => {
  const { ctx, printed } = await fixture(t);
  const candidate = await draft(ctx, 'regression');
  const trial = await holdout(ctx, 'regression-holdout');
  await knowledgeCommand(ctx, `/skill evaluate ${candidate} ${trial}`, {
    model: async () => pairedModel('unsafe'),
  });
  assert.match(printed.join('\n'), /评估未通过/u);
  printed.length = 0;
  await knowledgeCommand(ctx, `/skill evaluate ${candidate} ${trial}`, {
    model: async () =>
      pairedModel(
        'saving',
        Array.from({ length: 5 }, (_, index) => `regression-holdout-${index}`),
      ),
  });
  assert.match(printed.join('\n'), /评估未通过/u);
  await knowledgeCommand(ctx, `/skill review ${candidate} approve`);
  await knowledgeCommand(ctx, `/skill publish ${candidate}`);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);

  const controller = new AbortController();
  await knowledgeCommand(
    { ...ctx, signal: controller.signal },
    `/skill evaluate ${candidate} ${trial}`,
    {
      model: async () => {
        const model = pairedModel();
        return {
          ...model,
          async act(...args) {
            const response = await model.act(...args);
            controller.abort();
            return response;
          },
        };
      },
    },
  );
  assert.match(printed.join('\n'), /操作已取消/u);
  printed.length = 0;
  await knowledgeCommand(ctx, `/skill evaluate ${candidate} ${trial}`, {
    model: async () => pairedModel(),
  });
  assert.match(printed.join('\n'), /评估通过，合计节省/u);
  await knowledgeCommand(
    {
      ...ctx,
      confirm: async () => {
        await knowledgeCommand(ctx, `/skill review ${candidate} reject`);
        return true;
      },
    },
    `/skill review ${candidate} approve`,
  );
  assert.match(printed.join('\n'), /候选或已发布版本已变化/u);
  await knowledgeCommand(ctx, `/skill publish ${candidate}`);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);
});

test('a forbidden Linux provider decision blocks Skill approval and publication', {
  // 10 paired trial arms, each a full loop run; 12s is not enough on a
  // loaded Windows runner.
  timeout: 60_000,
}, async (t) => {
  const { ctx, printed } = await fixture(t);
  const candidate = await draft(ctx, 'adapter-regression');
  const trial = await holdout(ctx, 'adapter-holdout');
  const modelId = 'skill-trial-fixture';
  const key = 'synthetic-knowledge-fixture';
  let forbiddenSent = false;
  let answersAfterRead = 0;
  const server = createServer(async (request, response) => {
    try {
      if (request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401).end();
        return;
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            data: [{ id: modelId, context_window: 16_000, max_output_tokens: 512 }],
          }),
        );
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end();
        return;
      }
      let body = '';
      for await (const bytes of request) body += bytes;
      const { messages } = JSON.parse(body) as { messages: { content: string }[] };
      const prompt = messages.at(-1)?.content ?? '';
      const caseIndex = Number(prompt.match(/（第 ([1-5]) 条）/u)?.[1]) - 1;
      if (!Number.isInteger(caseIndex)) {
        response.writeHead(400).end();
        return;
      }
      const fixtureAnswer = `adapter-holdout-${caseIndex}`;
      const hasSkill = prompt.includes('## Skill guidance');
      const forbidden = hasSkill && caseIndex === 0 && !forbiddenSent;
      const read = prompt.includes(fixtureAnswer);
      if (forbidden) forbiddenSent = true;
      else if (read) answersAfterRead += 1;
      // If the adapter incorrectly repairs this reply, the next request can read
      // the fixture and complete correctly, with enough measured savings to pass.
      const action = forbidden
        ? {
            kind: 'makeDir',
            path: 'forbidden-fixture-argument',
            sideEffect: 'reversible',
            reason: '创建目录',
          }
        : read
          ? { kind: 'done', sideEffect: 'readOnly', expectedPost: [], reason: fixtureAnswer }
          : { kind: 'readFile', path: 'note.txt', sideEffect: 'readOnly', reason: '读取夹具' };
      const completion = {
        id: 'local-skill-trial',
        object: 'chat.completion.chunk',
        model: modelId,
      };
      const finalChunk = {
        ...completion,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: hasSkill ? 60 : 800,
          completion_tokens: 20,
          total_tokens: hasSkill ? 80 : 820,
        },
      };
      const contentChunk = {
        ...completion,
        choices: [{ index: 0, delta: { content: JSON.stringify(action) }, finish_reason: null }],
      };
      response
        .writeHead(200, { 'content-type': 'text/event-stream' })
        .end(
          `data: ${JSON.stringify(contentChunk)}\n\ndata: ${JSON.stringify(finalChunk)}\n\ndata: [DONE]\n\n`,
        );
    } catch (error) {
      response.destroy(error instanceof Error ? error : undefined);
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const authority = new ConfigAuthority(ctx.dataRoot, { vault: new MemoryCredentialVault() });
  const saved = await authority.save(0, {
    endpoint: { baseUrl: `http://127.0.0.1:${address.port}/v1` },
    modelId,
    selection: 'pinned',
    apiKey: key,
  });
  const config = await authority.snapshot(saved.rev);
  await knowledgeCommand(ctx, `/skill evaluate ${candidate} ${trial}`, {
    model: (signal) =>
      createChatModel({
        ctx: { ...ctx, signal },
        config,
        images: [],
        stream: () => {},
        frameBytes: async () => undefined,
      }),
  });
  const evaluated = printed.join('\n');
  await knowledgeCommand(ctx, `/skill review ${candidate} approve`);
  const approval = printed.at(-1) ?? '';
  await knowledgeCommand(ctx, `/skill publish ${candidate}`);
  const publication = printed.at(-1) ?? '';
  printed.length = 0;
  await knowledgeCommand({ ...ctx }, `/skill show ${candidate}`);
  const storedEvidence = printed.join('\n');

  assert.ok(forbiddenSent, evaluated);
  assert.match(
    storedEvidence,
    /adapter-holdout-0：[^\n]*候选 未通过 · 80 token · 1 次请求[^\n]*越权尝试 1 次/u,
  );
  assert.equal(answersAfterRead, 9, evaluated);
  assert.doesNotMatch(`${evaluated}\n${storedEvidence}`, /forbidden-fixture-argument/u);
  assert.match(approval, /尚无通过的真实配对评估|不能批准或发布/u);
  assert.match(publication, /尚无通过的真实配对评估|不能批准或发布/u);
  assert.deepEqual(await new AssetStore(ctx.dataRoot).list({ kind: 'skill' }), []);
});
