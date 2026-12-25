import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AttemptLedger } from '../../src/core/loop/attempt-ledger.js';
import { WorkSessionStore } from '../../src/core/session/work-session.js';
import { FileActionJournal } from '../../src/core/trace/checkpoint.js';
import { readTrace, traceFilePath } from '../../src/core/trace/trace-sink.js';

const linux = process.platform === 'linux';
const cli = fileURLToPath(new URL('../../src/cli/index.js', import.meta.url));
const overflow = Symbol('context_length_exceeded');
const done = (reason: string) => ({
  kind: 'done',
  expectedPost: [],
  sideEffect: 'readOnly',
  reason,
});
const read = { ...done('读取工作区证据'), kind: 'readFile', path: 'sample.txt' };

function answer(res: ServerResponse, value: unknown, promptTokens = 123) {
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: 31,
    total_tokens: promptTokens + 31,
  };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const text = JSON.stringify(value);
  for (const [delta, finish_reason] of [
    [{ role: 'assistant', content: text.slice(0, 12) }, null],
    [{ content: text.slice(12) }, null],
    [{}, 'stop'],
  ]) {
    res.write(
      `data: ${JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 1, model: 'fixture-model', choices: [{ index: 0, delta, finish_reason }], ...(finish_reason ? { usage } : {}) })}\n\n`,
    );
  }
  res.end('data: [DONE]\n\n');
}

async function fixture(t: TestContext, promptTokens?: number) {
  const dir = await mkdtemp(join(tmpdir(), 'capy-chat-'));
  const root = join(dir, 'data');
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'sample.txt'), 'proof-7329');
  const requests: string[] = [];
  const script: { decide: (body: string, n: number) => unknown } = { decide: () => done('结束') };
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer local-fixture') {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'fixture-model', image_input: true, context_window: 131_072 }],
        }),
      );
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = '';
    for await (const data of req) body += data;
    requests.push(body);
    const action = script.decide(body, requests.length);
    if (action === overflow) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 'context_length_exceeded', message: 'context too long' } }),
      );
    } else if (action !== undefined) answer(res, action, promptTokens);
  });
  const ready = Promise.withResolvers<void>();
  server.once('error', ready.reject);
  server.listen(0, '127.0.0.1', ready.resolve);
  await ready.promise;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/v1`;
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TERM: 'xterm',
    LANG: 'C.UTF-8',
    CAPYAGENT_DATA_ROOT: root,
    CAPY_FIXTURE_ONCE: 'local-fixture' as string | undefined,
  };
  const start = (
    args: string[],
    options: {
      tty?: boolean;
      cwd?: string;
      stdin?: string;
      onText?: (text: string, write: (line: string) => void) => void;
    } = {},
  ) => {
    const command = options.tty ? 'script' : process.execPath;
    const params = options.tty
      ? [
          '-qefc',
          `printf 'fixture-cli-pid=%s\\n' "$$"; exec ${[process.execPath, cli, ...args]
            .map((word) => `'${word.replaceAll("'", "'\\''")}'`)
            .join(' ')}`,
          '/dev/null',
        ]
      : [cli, ...args];
    const child = spawn(command, params, {
      cwd: options.cwd ?? workspace,
      env,
      stdio: 'pipe',
      timeout: 18000,
    });
    let output = '';
    const {
      promise: result,
      resolve,
      reject,
    } = Promise.withResolvers<{ code: number | null; output: string }>();
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding('utf8').on('data', (text: string) => {
        output += text;
        options.onText?.(text, (line) => child.stdin.write(line));
      });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
    if (!options.tty) child.stdin.end(options.stdin);
    return { child, result };
  };
  const run = async (...args: string[]) => {
    const value = await start(args).result;
    assert.equal(value.code, 0, value.output);
    return value.output;
  };
  await run(
    'settings',
    'set',
    '--root',
    root,
    '--base-url',
    `${url}/models`,
    '--api-key-env',
    'CAPY_FIXTURE_ONCE',
  );
  env.CAPY_FIXTURE_ONCE = undefined;
  const saved = await run('settings', 'get', '--root', root);
  assert.deepEqual(JSON.parse(saved).endpoint, { baseUrl: url });
  assert.equal(JSON.parse(saved).hasKey, true);
  assert.doesNotMatch(saved, /local-fixture/);
  return { root, workspace, script, requests, start, run, store: new WorkSessionStore(root) };
}

test('Linux chat: per-call context is independent of cumulative usage, including after restart', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t, 105_000);
  await writeFile(join(f.workspace, 'second.txt'), 'second-419');
  f.script.decide = (_, n) => {
    if (n === 1) return read;
    if (n === 2) return { ...read, path: 'second.txt' };
    return done('两份证据均已读取');
  };
  assert.match(await f.run('-p', '读取两个示例'), /两份证据均已读取/);
  assert.match(f.requests[2] ?? '', /second-419/);
  const [session] = await f.store.list();
  assert.ok(session);
  const usage = await f.run('chat', '--resume', session.sessionId, '-p', '/usage');
  assert.match(usage, /315093 token · 3 次请求 · 费用未知/);
  assert.equal(f.requests.length, 3);
});

test('Linux chat: real read feeds next decision, one conclusion, restart/resume retains answer, no accidental approval', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  f.script.decide = (_, n) =>
    n === 1
      ? read
      : n === 2
        ? done('样本已核对 7329')
        : n === 3
          ? {
              ...done('请求改写'),
              kind: 'writeFile',
              path: 'sample.txt',
              content: '不得写入',
              sideEffect: 'dangerous',
            }
          : done('已保留文件');
  const source = 'proof-7329\npassword=not-an-actual-secret';
  await writeFile(join(f.workspace, 'sample.txt'), source);
  const first = await f.run('-p', '读取样本');
  assert.match(first, /样本已核对 7329/);
  assert.match(first, /readFile/);
  assert.match(f.requests[1] ?? '', /proof-7329/);
  const session = (await f.store.list())[0];
  assert.ok(session);
  assert.ok(session.runs[0]);
  assert.doesNotMatch(f.requests[1] ?? '', /not-an-actual-secret/);
  assert.doesNotMatch(
    await readFile(traceFilePath(f.root, session.runs[0].runId), 'utf8'),
    /not-an-actual-secret/,
  );
  const listing = await f.run('chat', '-p', '/sessions');
  assert.ok(listing.includes(session.sessionId));
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await writeFile(join(f.workspace, 'attachment.png'), Buffer.from(png, 'base64'));
  const second = await f.run(
    'chat',
    '--resume',
    session.sessionId,
    '--image',
    'attachment.png',
    '-p',
    '尝试改写',
  );
  assert.ok(f.requests[2]?.includes(`data:image/png;base64,${png}`));
  assert.match(second, /已保留文件/);
  assert.match(f.requests[2] ?? '', /样本已核对 7329/);
  assert.equal(await readFile(join(f.workspace, 'sample.txt'), 'utf8'), source);
  const restored = await f.store.load(session.sessionId);
  assert.ok(restored);
  assert.deepEqual(
    restored.items.filter((i) => i.kind === 'agent_conclusion').map((i) => i.summary),
    ['样本已核对 7329', '已保留文件'],
  );
  assert.ok(session.runs[0]);
  const invalid = await f.start([
    'chat',
    '--resume',
    session.sessionId,
    '--recover',
    session.runs[0].runId,
  ]).result;
  assert.notEqual(invalid.code, 0);
  assert.equal(f.requests.length, 4);
});

test('Linux chat: SIGKILL after a committed step, reject foreign workspace/run and resume with evidence and budget', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  f.script.decide = (_, n) => {
    if (n === 1) return read;
    if (n === 2) {
      killed.child.kill('SIGKILL');
      return undefined;
    }
    return done('恢复后已核对');
  };
  const killed = f.start(['chat', '-p', '读后请核对']);
  const interrupted = await killed.result;
  assert.equal(interrupted.code, null, interrupted.output);
  const session = (await f.store.list())[0];
  assert.ok(session?.runs[0]);
  const id = session.runs[0].runId;
  const args = ['chat', '--resume', session.sessionId, '--recover', id];
  assert.notEqual((await f.start([...args, '--workspace', f.root]).result).code, 0);
  assert.notEqual((await f.start([...args.slice(0, -1), 'other-run']).result).code, 0);
  await rename(f.workspace, `${f.workspace}-original`);
  await mkdir(f.workspace);
  assert.notEqual((await f.start(args).result).code, 0);
  await rename(`${f.workspace}-original`, f.workspace);
  assert.equal(f.requests.length, 2);
  assert.match(await f.run(...args), /恢复后已核对/);
  assert.match(f.requests[2] ?? '', /proof-7329/);
  const steps = await readTrace(traceFilePath(f.root, id));
  assert.deepEqual(
    steps.map((s) => s.action.kind),
    ['readFile', 'done'],
  );
  assert.equal(steps[1]?.resumedFrom, 1);
  const saved = await f.store.load(session.sessionId);
  assert.equal(saved?.items.length, 2);
  assert.equal(saved?.runs.length, 1);
  const usage = await f.run('chat', '--resume', session.sessionId, '-p', '/usage');
  assert.match(usage, /token/i);
});

test('Linux chat: pending dispatch and damaged Trace stop recovery before any provider send', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  f.script.decide = (_, n) => {
    if (n === 1) return read;
    child.kill('SIGKILL');
    return undefined;
  };
  const { child, result } = f.start(['-p', '断点']);
  await result;
  const session = (await f.store.list())[0];
  assert.ok(session?.runs[0]);
  const runId = session.runs[0].runId;
  const journal = new FileActionJournal(f.root);
  const recordedAt = new Date().toISOString();
  await journal.recordIntent({
    runId,
    actionId: 'in-flight',
    stepId: 'step-2',
    intent: '待对账',
    sideEffect: 'dangerous',
    recordedAt,
    actionDigest: 'a'.repeat(64),
  });
  await journal.recordDispatch(runId, 'in-flight', 'dispatching', { recordedAt });
  const args = ['chat', '--resume', session.sessionId, '--recover', runId];
  const pending = await f.start(args).result;
  assert.notEqual(pending.code, 0);
  assert.match(pending.output, /对账|pending/);
  await journal.recordDispatch(runId, 'in-flight', 'not_sent', { recordedAt });
  await writeFile(traceFilePath(f.root, runId), '');
  const damaged = await f.start(args).result;
  assert.notEqual(damaged.code, 0);
  assert.match(damaged.output, /trace/i);
  assert.equal(f.requests.length, 2);
});

test('Linux chat: failed done assertions are recoverable but a successful done checkpoint is terminal', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  f.script.decide = (_, n) => {
    if (n === 1) {
      return {
        ...done('等待断言'),
        expectedPost: [
          { kind: 'element', state: 'appears', target: { strategy: 'normalized', x: 0.5, y: 0.5 } },
        ],
      };
    }
    if (n === 2) {
      interrupted.child.kill('SIGKILL');
      return undefined;
    }
    return done('恢复后确认完成');
  };
  const interrupted = f.start(['chat', '-p', '断言失败后恢复']);
  const killed = await interrupted.result;
  assert.equal(killed.code, null, killed.output);
  const [session] = await f.store.list();
  assert.ok(session?.runs[0]);
  const { runId } = session.runs[0];
  const path = traceFilePath(f.root, runId);
  assert.deepEqual(
    (await readTrace(path)).map((step) => [step.action.kind, step.status]),
    [['done', 'failed']],
  );
  const args = ['chat', '--resume', session.sessionId, '--recover', runId];
  assert.match(await f.run(...args), /恢复后确认完成/);
  const steps = await readTrace(path);
  assert.equal(steps[1]?.resumedFrom, 1);
  assert.equal(steps[1]?.status, 'success');

  // Simulate an interruption after committing the successful Trace, before publishing the conclusion.
  await f.store.save(session);
  const terminal = await f.start(args).result;
  assert.notEqual(terminal.code, 0, terminal.output);
  assert.match(terminal.output, /Trace 已有终态/);
  assert.equal(f.requests.length, 3);
});

test('Linux chat: recovery allows context recompression only when no risky dispatch was sent', {
  skip: !linux,
}, async (t) => {
  const cases = [
    { name: 'write declared readOnly', mainWrite: true, outcome: 'sent' },
    { name: 'worker command sent but failed', mainWrite: false, outcome: 'sent' },
    { name: 'worker command proved not sent', mainWrite: false, outcome: 'not_sent' },
  ] as const;
  for (const { name, mainWrite, outcome } of cases) {
    await t.test(name, async (t) => {
      const f = await fixture(t);
      let prompt = '';
      let cliPid: string | undefined;
      f.script.decide = (_, n) => {
        if (n === 1) {
          return mainWrite
            ? {
                ...done('新增证据'),
                kind: 'writeFile',
                path: 'result.txt',
                content: 'written-before-crash',
              }
            : read;
        }
        if (n === 2) {
          if (mainWrite) {
            if (cliPid === undefined) return done('测试未取得 CLI 进程号');
            process.kill(Number(cliPid), 'SIGKILL');
          } else {
            interrupted.child.kill('SIGKILL');
          }
          return undefined;
        }
        return n === 3 ? overflow : done('压缩后已核对');
      };
      const interrupted = f.start(
        ['chat', '恢复后测试上下文溢出'],
        mainWrite
          ? {
              tty: true,
              onText(text, write) {
                prompt += text;
                cliPid ??= /^fixture-cli-pid=([1-9]\d*)\r?\n/mu.exec(prompt)?.[1];
                const code = /\[(\d+)\] 允许一次/u.exec(prompt)?.[1];
                if (code) {
                  prompt = '';
                  write(`${code}\r`);
                }
              },
            }
          : undefined,
      );
      await interrupted.result;
      const [session] = await f.store.list();
      assert.ok(session?.runs[0]);
      const { runId, terminal } = session.runs[0];
      assert.equal(terminal, undefined);
      assert.equal(f.requests.length, 2);
      if (mainWrite) {
        const [step] = await readTrace(traceFilePath(f.root, runId));
        assert.equal(step?.action.sideEffect, 'readOnly');
        assert.equal(
          await readFile(join(f.workspace, 'result.txt'), 'utf8'),
          'written-before-crash',
        );
      } else {
        // Worker dispatches are independent of the main Trace's latest commit.
        const journal = new FileActionJournal(f.root);
        const recordedAt = new Date().toISOString();
        const actionId = 'worker-shell';
        await journal.recordIntent({
          runId,
          actionId,
          stepId: 'worker-step-1',
          actionDigest: 'a'.repeat(64),
          intent: 'worker-1:shell',
          sideEffect: 'dangerous',
          recordedAt,
        });
        await journal.recordDispatch(runId, actionId, 'dispatching', { recordedAt });
        await journal.recordDispatch(runId, actionId, outcome, { recordedAt });
        if (outcome === 'sent') {
          await journal.recordVerification(runId, actionId, {
            passed: false,
            assertions: [],
            recordedAt,
          });
        }
      }
      const recovered = await f.start(['chat', '--resume', session.sessionId, '--recover', runId])
        .result;
      if (outcome === 'sent') {
        assert.notEqual(recovered.code, 0, recovered.output);
        assert.match(recovered.output, /过长的上下文/);
        assert.equal(f.requests.length, 3);
      } else {
        assert.equal(recovered.code, 0, recovered.output);
        assert.match(recovered.output, /压缩后已核对/);
        assert.equal(f.requests.length, 4);
      }
    });
  }
});

test('Linux chat: usage freezes completed duration and keeps open rounds on the live clock', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  const start = Date.now() - 10_000;
  let now = start;
  const startedAt = new Date(start).toISOString();
  const endedAt = new Date(start + 1_700).toISOString();
  const runs = [
    { runId: 'legacy', startedAt, terminal: 'Done' },
    { runId: 'completed', startedAt, terminal: 'Done' },
    { runId: 'open', startedAt },
  ] as const;
  for (const { runId } of runs) {
    const ledger = await AttemptLedger.open({
      runId,
      runDir: join(f.root, 'runs', runId),
      startedAt: start,
      clock: { now: () => now },
    });
    if (runId === 'completed') {
      now = start + 100;
      await ledger.pause();
      now = start + 600;
      await ledger.resume();
    }
  }
  await f.store.save({
    sessionId: 'usage-session',
    title: '用量',
    createdAt: startedAt,
    updatedAt: endedAt,
    runs: [...runs],
    runExtras: {},
    items: [
      {
        kind: 'agent_conclusion',
        itemId: 'conclusion',
        runId: 'completed',
        terminal: 'Done',
        summary: '已完成',
        at: endedAt,
      },
    ],
  });
  const usage = await f.run('chat', '--resume', 'usage-session', '-p', '/usage');
  assert.match(usage, /^completed · .* · 1200 ms$/mu);
  assert.match(usage, /^legacy · .* · 耗时未知$/mu);
  const live = /^open · .* · (\d+) ms$/mu.exec(usage);
  assert.ok(live && Number(live[1]) >= 10_000, usage);
});

test('Linux PTY: approved shell and write, real child read/join, cross-process worker history', {
  skip: !linux,
}, async (t) => {
  const f = await fixture(t);
  const spawnWorker = {
    ...done('独立核对'),
    kind: 'spawnAgent',
    sideEffect: 'irreversible',
    goal: 'child-only-verify',
    role: 'verify',
    scope: { workspaceRoots: [f.workspace], tools: ['readFile'], effects: ['readFile'] },
  };
  await writeFile(join(f.workspace, 'sample.txt'), 'proof-7329\npassword=child-secret-test');
  let childRead = false;
  f.script.decide = (body, n) => {
    if (n === 1)
      return {
        ...done('运行命令'),
        kind: 'shell',
        sideEffect: 'dangerous',
        command: 'printf shell-proof',
      };
    if (n === 2)
      return {
        ...done('新增测试文件'),
        kind: 'writeFile',
        sideEffect: 'dangerous',
        path: 'result.txt',
        content: 'approved-output',
      };
    if (n === 3) return body.includes(f.workspace) ? spawnWorker : done('缺少工作区范围');
    if (body.includes('child-only-verify') && !body.includes('spawned worker-')) {
      if (!childRead) {
        childRead = true;
        return read;
      }
      return done(body.includes('proof-7329') ? '子任务证据 7329' : '缺少证据');
    }
    const id = /spawned (worker-[a-f0-9-]+)/.exec(body)?.[1];
    if (id && !body.includes('子任务证据 7329') && n < 8)
      return { ...done('等待结果'), kind: 'joinAgent', agentId: id };
    return done(body.includes('子任务证据 7329') ? '父子一致 7329' : '子任务未完成');
  };
  let pending = '';
  const outcome = await f.start(['chat', '核对工作区'], {
    tty: true,
    onText: (text, write) => {
      pending += text;
      const code = /\[(\d+)\] 允许一次/.exec(pending)?.[1];
      if (code) {
        pending = '';
        write(`${code}\r`);
      }
    },
  }).result;
  assert.equal(outcome.code, 0, outcome.output);
  assert.match(outcome.output, /父子一致 7329/);
  assert.doesNotMatch(f.requests.join(''), /child-secret-test/);
  assert.match(f.requests[1] ?? '', /shell-proof/);
  assert.equal(await readFile(join(f.workspace, 'result.txt'), 'utf8'), 'approved-output');
  const [session] = await f.store.list();
  assert.ok(session);
  const workers = await f.run('chat', '--resume', session.sessionId, '-p', '/agents');
  assert.match(workers, /main.*worker-.*completed/);
});
