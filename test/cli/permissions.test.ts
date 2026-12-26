import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ConfigAuthority } from '../../src/app/config-authority.js';
import type { ChatContext } from '../../src/cli/chat-context.js';
import {
  createChatAuthorization,
  createChatPlanSession,
  permissionsCommand,
} from '../../src/cli/permissions.js';
import type { Effect } from '../../src/contracts/effect.js';
import type { PermissionMode } from '../../src/core/store/settings-store.js';

const T0 = Date.UTC(2026, 0, 1);

async function fixture(t: TestContext, mode: PermissionMode = 'ask') {
  const root = await mkdtemp(join(tmpdir(), 'capyagent-permissions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  let now = T0;
  const clock = { now: () => now };
  const controller = new AbortController();
  const printed: string[] = [];
  const prompts: string[] = [];
  const ctx: ChatContext = {
    dataRoot,
    workspaceRoot,
    sessionId: 'session-test',
    signal: controller.signal,
    interactive: true,
    print: (line) => printed.push(line),
    confirm: async (message) => {
      prompts.push(message);
      return false;
    },
  };
  const authority = new ConfigAuthority(dataRoot, { clock });
  const view = await authority.read();
  await authority.save(view.rev, { permissionMode: mode });
  const snapshot = async () => authority.snapshot((await authority.read()).rev);
  const effect = (scopeRev: number, changes: Partial<Effect> = {}): Effect => ({
    id: 'effect-1',
    runId: 'run-test',
    agentId: 'main',
    stepId: 'step-1',
    kind: 'writeFile',
    resource: join(workspaceRoot, 'report.txt'),
    workspace: workspaceRoot,
    cwdRealPath: workspaceRoot,
    normalizedArgsHash: 'a'.repeat(64),
    risk: 'irreversible',
    scopeRev,
    expiresAt: new Date(clock.now() + 60_000).toISOString(),
    ...changes,
  });
  return {
    ctx,
    clock,
    controller,
    effect,
    printed,
    prompts,
    snapshot,
    advance: (ms: number) => (now += ms),
  };
}

test('permission modes use committed revisions; foreground approval binds one exact step', async (t) => {
  const f = await fixture(t, 'observe');
  assert.equal(await permissionsCommand(f.ctx, '/other'), false);
  const observing = await createChatAuthorization(f.ctx, await f.snapshot(), f.clock);
  assert.equal(
    (await observing.authorizeEffect(f.effect(observing.scopeRev), f.ctx.signal)).granted,
    false,
  );
  assert.equal(f.prompts.length, 0);
  const read = f.effect(observing.scopeRev, { kind: 'readFile', risk: 'readOnly' });
  assert.equal((await observing.authorizeEffect(read, f.ctx.signal)).granted, true);

  assert.equal(await permissionsCommand(f.ctx, '/permissions mode ask'), true);
  const config = await f.snapshot();
  assert.equal(config.permissionMode, 'ask');
  const asking = await createChatAuthorization(
    {
      ...f.ctx,
      confirm: async (message) => {
        f.prompts.push(message);
        return true;
      },
    },
    config,
    f.clock,
  );
  const write = f.effect(config.rev, { diff: '\u001b[31m+新内容 token=fixture-secret\u001b[0m' });
  const receipt = await asking.authorizeEffect(write, f.ctx.signal);
  assert.ok(receipt.granted && receipt.grantId !== undefined);
  const grant = receipt.grantId;
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0] ?? '', /writeFile[\s\S]*report\.txt[\s\S]*新内容/u);
  assert.match(f.prompts[0] ?? '', /run-test.*main.*step-1/u);
  assert.equal(f.prompts[0]?.includes('\u001b'), false);
  assert.doesNotMatch(f.prompts[0] ?? '', /fixture-secret/u);
  assert.throws(() => asking.consumeEffect(grant, { ...write, stepId: 'step-2' }));
  asking.consumeEffect(grant, write);
  assert.throws(() => asking.consumeEffect(grant, write));
  assert.equal(
    (
      await asking.authorizeEffect(
        f.effect(config.rev, { workspace: join(f.ctx.workspaceRoot, '..', 'other') }),
        f.ctx.signal,
      )
    ).granted,
    false,
  );
  assert.equal(
    (
      await asking.authorizeEffect(
        f.effect(config.rev, { resource: '../run-outside.txt' }),
        f.ctx.signal,
      )
    ).granted,
    false,
  );
  assert.equal(f.prompts.length, 1);
  assert.equal(
    (
      await asking.request({
        runId: 'run-test',
        stepId: 'step-3',
        sideEffect: 'reversible',
        actionDigest: 'x',
      })
    ).granted,
    false,
  );
});

test('noninteractive input cannot approve and plugin effects never offer a rule', async (t) => {
  const f = await fixture(t, 'rules');
  const config = await f.snapshot();
  let pipePrompts = 0;
  const unavailable = await createChatAuthorization(
    {
      ...f.ctx,
      interactive: false,
      confirm: async () => {
        pipePrompts += 1;
        return true;
      },
    },
    config,
    f.clock,
    {
      choose: async () => {
        pipePrompts += 1;
        return 'approve_once';
      },
    },
  );
  assert.equal(
    (await unavailable.authorizeEffect(f.effect(config.rev), f.ctx.signal)).granted,
    false,
  );
  assert.equal(pipePrompts, 0);
  const interactive = await createChatAuthorization(f.ctx, config, f.clock, {
    choose: async (message, choices) => {
      assert.deepEqual(
        choices.map(({ value }) => value),
        ['approve_once', 'deny', 'stop'],
      );
      assert.match(message, /变更：.*lookup-only/u);
      assert.match(message, /预览：.*reads example catalog/u);
      return 'approve_once';
    },
  });
  for (const kind of ['pluginCall', 'invokePlugin']) {
    const call = f.effect(config.rev, {
      kind,
      resource: 'example.lookup',
      pluginId: 'example',
      diff: '{"query":"lookup-only"}',
      preview: 'reads example catalog',
    });
    delete call.workspace; // The plugin transport uses the run scope, not a path resource.
    const receipt = await interactive.authorizeEffect(call, f.ctx.signal);
    assert.ok(receipt.granted && receipt.grantId !== undefined);
    interactive.consumeEffect(receipt.grantId, call);
  }
});

test('exact rule persists without writing argv, does not expand to workers, and revokes live grants', async (t) => {
  const f = await fixture(t, 'rules');
  const config = await f.snapshot();
  const command = f.effect(config.rev, {
    kind: 'launchApp',
    resource: '/usr/bin/printf',
    exeRealPath: '/usr/bin/printf',
    exeHash: 'b'.repeat(64),
    argv: ['--', 'opaque-private-positional-value'],
    envDigest: 'c'.repeat(64),
    toolVersion: '0.2.0',
    risk: 'reversible',
  });
  const answers = [false, true];
  const creating = await createChatAuthorization(
    { ...f.ctx, confirm: async () => answers.shift() ?? false },
    config,
    f.clock,
  );
  const created = await creating.authorizeEffect(command, f.ctx.signal);
  assert.ok(created.granted && created.grantId !== undefined);
  creating.consumeEffect(created.grantId, command);
  assert.deepEqual(answers, []);
  assert.doesNotMatch(
    await readFile(join(f.ctx.dataRoot, 'work', 'permissions.json'), 'utf8'),
    /opaque-private-positional-value/u,
  );

  await permissionsCommand(f.ctx, '/permissions rules');
  const ruleId = f.printed.join('\n').match(/rule-[0-9a-f-]+/u)?.[0];
  assert.ok(ruleId);
  const reopened = await createChatAuthorization(f.ctx, await f.snapshot(), f.clock);
  const second = { ...command, id: 'effect-2', stepId: 'step-2' };
  const allowed = await reopened.authorizeEffect(second, f.ctx.signal);
  assert.ok(allowed.granted && allowed.grantId !== undefined && !allowed.prompted);
  assert.equal(
    (await reopened.authorizeEffect({ ...second, agentId: 'child-1' }, f.ctx.signal)).granted,
    false,
  );
  assert.equal(
    (await reopened.authorizeEffect({ ...second, runId: 'different-run' }, f.ctx.signal)).granted,
    false,
  );
  assert.equal(
    (
      await reopened.authorizeEffect(
        { ...second, normalizedArgsHash: 'd'.repeat(64) },
        f.ctx.signal,
      )
    ).granted,
    false,
  );
  const piped = await createChatAuthorization({ ...f.ctx, interactive: false }, config, f.clock);
  assert.equal((await piped.authorizeEffect(second, f.ctx.signal)).granted, false);
  await permissionsCommand(f.ctx, `/permissions revoke ${ruleId}`);
  const grant = allowed.grantId;
  assert.throws(() => reopened.consumeEffect(grant, second));
  const afterRevoke = await createChatAuthorization(f.ctx, await f.snapshot(), f.clock);
  assert.equal((await afterRevoke.authorizeEffect(second, f.ctx.signal)).granted, false);
  const fresh = await createChatAuthorization(
    { ...f.ctx, confirm: async () => true },
    config,
    f.clock,
  );
  const reapproved = await fresh.authorizeEffect(second, f.ctx.signal);
  assert.ok(reapproved.granted && reapproved.prompted && reapproved.grantId !== undefined);
  fresh.consumeEffect(reapproved.grantId, second);
});

test('a saved rule matches only the arguments and expiry shown before confirmation', async (t) => {
  const f = await fixture(t, 'rules');
  const config = await f.snapshot();
  const argv = ['reviewed'];
  const command = f.effect(config.rev, {
    kind: 'launchApp',
    resource: '/usr/bin/printf',
    exeRealPath: '/usr/bin/printf',
    exeHash: 'b'.repeat(64),
    argv,
    envDigest: 'c'.repeat(64),
    toolVersion: '0.2.0',
    risk: 'reversible',
  });
  const reviewed = { ...command, argv: ['reviewed'] };
  const gate = await createChatAuthorization(f.ctx, config, f.clock, {
    choose: async (message) => {
      assert.match(message, /参数 argv：\["reviewed"\]/u);
      argv[0] = 'changed';
      f.advance(5_000);
      return 'create_rule';
    },
  });
  const receipt = await gate.authorizeEffect(command, f.ctx.signal);
  assert.ok(receipt.granted && receipt.grantId !== undefined);
  const grantId = receipt.grantId;
  assert.throws(() => gate.consumeEffect(grantId, command));
  gate.consumeEffect(grantId, reviewed);

  const reopened = await createChatAuthorization(f.ctx, config, f.clock);
  assert.equal((await reopened.authorizeEffect(command, f.ctx.signal)).granted, false);
  assert.equal((await reopened.authorizeEffect(reviewed, f.ctx.signal)).granted, true);
  f.advance(24 * 60 * 60 * 1000 - 5_000);
  assert.equal(
    (
      await reopened.authorizeEffect(
        { ...reviewed, expiresAt: new Date(f.clock.now() + 60_000).toISOString() },
        f.ctx.signal,
      )
    ).granted,
    false,
  );
});

test('approval loses to expiry, abort, and settings revision changes', async (t) => {
  const f = await fixture(t);
  const config = await f.snapshot();
  const late = await createChatAuthorization(
    {
      ...f.ctx,
      confirm: async () => {
        f.advance(60_000);
        return true;
      },
    },
    config,
    f.clock,
  );
  assert.equal((await late.authorizeEffect(f.effect(config.rev), f.ctx.signal)).granted, false);
  const duringPrompt = await createChatAuthorization(
    {
      ...f.ctx,
      confirm: async () => {
        await permissionsCommand(f.ctx, '/permissions mode observe');
        return true;
      },
    },
    config,
    f.clock,
  );
  assert.equal(
    (await duringPrompt.authorizeEffect(f.effect(config.rev), f.ctx.signal)).granted,
    false,
  );
  await permissionsCommand(f.ctx, '/permissions mode ask');
  const updated = await f.snapshot();
  const allow = await createChatAuthorization(
    { ...f.ctx, confirm: async () => true },
    updated,
    f.clock,
  );
  const write = f.effect(updated.rev);
  const call = new AbortController();
  const receipt = await allow.authorizeEffect(write, call.signal);
  assert.ok(receipt.granted && receipt.grantId !== undefined);
  const grant = receipt.grantId;
  call.abort();
  assert.throws(() => allow.consumeEffect(grant, write));
  const second = await allow.authorizeEffect(write, f.ctx.signal);
  assert.ok(second.granted && second.grantId !== undefined);
  const secondGrant = second.grantId;
  await permissionsCommand(f.ctx, '/permissions mode rules');
  assert.throws(() => allow.consumeEffect(secondGrant, write));
});

test('replacing the workspace invalidates an existing approval; selecting stop aborts the run', async (t) => {
  const f = await fixture(t);
  const config = await f.snapshot();
  const allowed = await createChatAuthorization(
    { ...f.ctx, confirm: async () => true },
    config,
    f.clock,
  );
  const write = f.effect(config.rev);
  const receipt = await allowed.authorizeEffect(write, f.ctx.signal);
  assert.ok(receipt.granted && receipt.grantId !== undefined);
  const grant = receipt.grantId;
  await rename(f.ctx.workspaceRoot, `${f.ctx.workspaceRoot}-old`);
  await mkdir(f.ctx.workspaceRoot);
  assert.throws(() => allowed.consumeEffect(grant, write));

  const stopping = await createChatAuthorization(f.ctx, config, f.clock, {
    choose: async () => 'stop',
    stop: () => f.controller.abort(),
  });
  assert.equal((await stopping.authorizeEffect(write, f.ctx.signal)).granted, false);
  assert.equal(f.ctx.signal.aborted, true);
});

test('plan investigation blocks writes; revision and plan consent are separate from execution and effect consent', async (t) => {
  const f = await fixture(t);
  const phases: string[] = [];
  const ctx = { ...f.ctx, confirm: async (message: string) => message.startsWith('确认计划') };
  const cli = createChatPlanSession({
    clock: f.clock,
    run: async ({ ctx, phase, config, authorization, planMode, goal }) => {
      phases.push(phase);
      const effect = f.effect(config.rev);
      assert.equal((await authorization.authorizeEffect(effect, ctx.signal)).granted, false);
      assert.equal((await planMode.authorizeDispatch(effect, ctx.signal)).allowed, false);
      if (phase === 'investigate') {
        const read = f.effect(config.rev, { kind: 'readFile', risk: 'readOnly' });
        assert.equal((await planMode.authorizeDispatch(read, ctx.signal)).allowed, true);
        // The work loop closes any accepted plan on a terminal Done. Completing
        // a read-only revision round must not complete the plan being revised.
        const accepted = planMode.activePlan;
        if (accepted?.status === 'accepted') {
          await planMode.transition(accepted.id, accepted.rev, accepted.hash, 'start');
          await planMode.transition(accepted.id, accepted.rev, accepted.hash, 'complete');
        }
        return {
          ok: true,
          answer: JSON.stringify({
            assumptions: [goal.includes('保留标题') ? '保留标题' : '改写标题'],
            steps: [
              {
                id: 'edit',
                dependsOn: [],
                effects: [
                  { kind: 'writeFile', resource: 'report.txt', sideEffect: 'irreversible' },
                ],
                verify: '检查内容',
                rollback: '恢复原文',
              },
            ],
          }),
        };
      }
      assert.match(goal, /保留标题/u);
      assert.doesNotMatch(goal, /改写标题/u);
      return { ok: false };
    },
  });
  assert.equal(await cli.command(ctx, '/other'), false);
  assert.equal(await cli.command(ctx, '/plan start 修正报告'), true);
  assert.match(f.printed.join('\n'), /改写标题/u);
  await cli.command(ctx, '/plan accept 1');
  assert.deepEqual(phases, ['investigate']);
  await cli.command(ctx, '/plan revise 1 保留标题');
  await cli.command(ctx, '/plan execute 1');
  await cli.command(ctx, '/plan execute 2');
  assert.deepEqual(phases, ['investigate', 'investigate']);
  await cli.command(ctx, '/plan accept 2');
  assert.deepEqual(phases, ['investigate', 'investigate']);
  await cli.command(ctx, '/plan execute 2');
  await cli.command(ctx, '/plan execute 2');
  assert.deepEqual(phases, ['investigate', 'investigate', 'execute']);
});

test('plan cannot execute after rejection, expiry, workspace drift, or a settings change during consent', async (t) => {
  const f = await fixture(t);
  const cli = createChatPlanSession({
    clock: f.clock,
    run: async ({ phase }) => {
      assert.equal(phase, 'investigate');
      return {
        ok: true,
        answer: JSON.stringify({
          assumptions: [],
          steps: [
            { id: 'verify', dependsOn: [], effects: [], verify: '核对', rollback: '无需回退' },
          ],
        }),
      };
    },
  });
  const ctx = { ...f.ctx, confirm: async () => true };
  await cli.command(ctx, '/plan start 第一份');
  await cli.command(ctx, '/plan reject 1');
  await cli.command(ctx, '/plan execute 1');
  await cli.command(ctx, '/plan start 第二份');
  await cli.command(ctx, '/plan accept 1');
  await cli.command({ ...ctx, workspaceRoot: join(ctx.workspaceRoot, 'other') }, '/plan execute 1');
  await cli.command(ctx, '/plan execute 1');
  await cli.command(ctx, '/plan start 第三份');
  await cli.command(ctx, '/plan accept 1');
  f.advance(60_000);
  await cli.command(ctx, '/plan execute 1');
  await cli.command(ctx, '/plan start 第四份');
  await cli.command(ctx, '/plan accept 1');
  await cli.reset();
  await cli.command(ctx, '/plan execute 1');
  await cli.command(ctx, '/plan start 第五份');
  await cli.command(
    {
      ...ctx,
      confirm: async () => {
        await permissionsCommand(ctx, '/permissions mode observe');
        return true;
      },
    },
    '/plan accept 1',
  );
  await cli.command(ctx, '/plan execute 1');
});

test('an effect approval cannot outlive the confirmation of its plan', async (t) => {
  const f = await fixture(t);
  let effectPrompts = 0;
  const ctx = {
    ...f.ctx,
    confirm: async (message: string) => {
      if (!message.startsWith('确认计划')) {
        effectPrompts += 1;
        f.advance(200);
      }
      return true;
    },
  };
  const cli = createChatPlanSession({
    clock: f.clock,
    run: async ({ phase, config, ctx, planMode }) => {
      if (phase === 'investigate')
        return {
          ok: true,
          answer: JSON.stringify({
            assumptions: [],
            steps: [
              {
                id: 'write',
                dependsOn: [],
                effects: [
                  { kind: 'writeFile', resource: 'report.txt', sideEffect: 'irreversible' },
                ],
                verify: '核对',
                rollback: '恢复',
              },
            ],
          }),
        };
      const attempt = await planMode.authorizeDispatch(f.effect(config.rev), ctx.signal);
      assert.equal(attempt.allowed, false);
      return { ok: false };
    },
  });
  await cli.command(ctx, '/plan start 修订报告');
  await cli.command(ctx, '/plan accept 1');
  f.advance(59_900);
  await cli.command(ctx, '/plan execute 1');
  assert.equal(effectPrompts, 1);
});

test('noninteractive shell is denied with a remedy unless --allow-shell was explicit', async (t) => {
  const f = await fixture(t, 'ask');
  const config = await f.snapshot();
  const shell = f.effect(config.rev, {
    kind: 'shell',
    resource: 'printf hi',
    risk: 'dangerous',
  });
  const denied = await createChatAuthorization({ ...f.ctx, interactive: false }, config, f.clock);
  assert.equal((await denied.authorizeEffect(shell, f.ctx.signal)).granted, false);
  assert.match(f.printed.join('\n'), /shell 已拒绝[\s\S]*--allow-shell/u);

  const allowed = await createChatAuthorization({ ...f.ctx, interactive: false }, config, f.clock, {
    allowShell: true,
  });
  const receipt = await allowed.authorizeEffect(shell, f.ctx.signal);
  assert.ok(receipt.granted && receipt.grantId !== undefined);
  allowed.consumeEffect(receipt.grantId, shell);
  // The explicit switch covers shell only, not other producing effects.
  assert.equal((await allowed.authorizeEffect(f.effect(config.rev), f.ctx.signal)).granted, false);

  const observing = await fixture(t, 'observe');
  const observeConfig = await observing.snapshot();
  const observeGate = await createChatAuthorization(
    { ...observing.ctx, interactive: false },
    observeConfig,
    observing.clock,
    { allowShell: true },
  );
  assert.equal(
    (
      await observeGate.authorizeEffect(
        observing.effect(observeConfig.rev, {
          kind: 'shell',
          resource: 'printf hi',
          risk: 'dangerous',
        }),
        observing.ctx.signal,
      )
    ).granted,
    false,
  );
});
