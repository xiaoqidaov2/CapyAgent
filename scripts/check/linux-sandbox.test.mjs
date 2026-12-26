import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const source = fileURLToPath(
  new URL('../../src/device/linux/native/capyagent-sandbox.c', import.meta.url),
);
const modules = fileURLToPath(new URL('../../node_modules', import.meta.url));
const sandboxModule = new URL('../../src/shared/sandbox.ts', import.meta.url);
const native = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
const env = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  CAPYAGENT_MCP_CREDENTIAL: 'fixture-credential',
  NODE_OPTIONS: '--no-warnings',
  FIXTURE_TOKEN: 'not-for-the-child',
};
let root;
let helper;

function compile(output, args, input) {
  const cc = spawnSync(
    'cc',
    ['-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', output, ...args],
    { env, input, encoding: 'utf8', timeout: 6000 },
  );
  assert.equal(cc.status, 0, `compile ${output}: ${cc.error ?? cc.stderr}`);
}

before(() => {
  if (!native) return;
  root = mkdtempSync(join(tmpdir(), 'capyagent-sandbox-'));
  helper = join(root, 'capyagent-sandbox');
  compile(helper, [source]);
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture(t) {
  const base = mkdtempSync(join(root, 'case-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'workspace with spaces');
  const resources = join(base, 'runtime');
  mkdirSync(cwd);
  mkdirSync(resources);
  return { base, cwd, resources };
}

function run(cwd, args, options = {}) {
  const result = spawnSync(helper, args, { cwd, env, encoding: 'utf8', timeout: 4000, ...options });
  assert.ifError(result.error);
  return result;
}

function output(result, status = 0) {
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, status, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout;
}

test('shell supports Node, foreground commands and workspace rename without exposing outside files or env', {
  skip: !native,
}, async (t) => {
  const { base, cwd, resources } = fixture(t);
  const external = join(base, 'outside.txt');
  const readonly = join(resources, 'read-only.txt');
  writeFileSync(external, 'outside fixture');
  writeFileSync(readonly, 'approved fixture');
  symlinkSync(external, join(cwd, 'outside-link'));
  const code = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [outside, approved] = process.argv.slice(1);
    // npm and other Node tools consult os.homedir() before running any script.
    assert.equal(require('node:os').homedir(), '/nonexistent');
    const denied = (op) => assert.throws(op, { code: /^(EACCES|EPERM)$/ });
    denied(() => fs.readFileSync(outside));
    denied(() => fs.readFileSync('outside-link'));
    denied(() => fs.writeFileSync(outside, 'wrong'));
    denied(() => fs.chmodSync(outside, 0o777));
    denied(() => fs.writeFileSync(approved, 'wrong'));
    assert.equal(fs.readFileSync(approved, 'utf8'), 'approved fixture');
    for (const name of ['FIXTURE_TOKEN', 'NODE_OPTIONS', 'CAPYAGENT_MCP_CREDENTIAL']) {
      assert.equal(process.env[name], undefined);
    }
  `;
  const raw =
    'set -e; pwd; mkdir first second; printf "inside" >first/original; ' +
    'mv first/original second/moved; sleep 0.01; node -e "$1" "$2" "$3"; exit 37';
  const { sandboxShell } = await import(sandboxModule.href);
  const launch = sandboxShell(raw);
  const result = run(
    cwd,
    ['shell', resources, ...launch.args.slice(1), 'sandbox-test', code, external, readonly],
    { env: { ...env, ...launch.env, HOME: base } },
  );
  assert.equal(output(result, 37), `${cwd}\n`);
  assert.equal(readFileSync(join(cwd, 'second', 'moved'), 'utf8'), 'inside');
  assert.equal(readFileSync(external, 'utf8'), 'outside fixture');
  assert.equal(readFileSync(readonly, 'utf8'), 'approved fixture');
});

test('shell uses the non-system host Node without granting access to its install directory', {
  skip: !native,
}, (t) => {
  const { base, cwd } = fixture(t);
  const install = join(base, "Node's bin:fixture");
  mkdirSync(install);
  const node = join(install, 'node');
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  writeFileSync(join(install, 'neighbor.txt'), 'private fixture');
  const command = `node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const assert = require("node:assert/strict");
    assert.equal(process.env.CAPYAGENT_SHELL_NODE, undefined);
    assert.equal(process.env.CAPYAGENT_SANDBOX_HOST_PID, undefined);
    assert.throws(() => fs.readFileSync(path.join(path.dirname(process.execPath), "neighbor.txt")), { code: "EACCES" });
    console.log(process.execPath);
  ' && printf 'shell continued\\n'`;
  const host = `
    import { spawnSync } from 'node:child_process';
    import { sandboxShell } from ${JSON.stringify(sandboxModule.href)};
    const { args, env } = sandboxShell(${JSON.stringify(command)});
    const result = spawnSync(process.argv[1], args, { env, stdio: 'inherit', timeout: 1800 });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  `;
  // Use the actual shell launcher with the freshly compiled helper instead of dist.
  const result = spawnSync(node, ['--input-type=module', '-e', host, helper], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 4000,
  });
  assert.ifError(result.error);
  assert.equal(output(result), `${node}\nshell continued\n`);
});

test('stdio grants only declared reads and the MCP credential; no cwd or inherited descriptors', {
  skip: !native,
}, (t) => {
  const { base, cwd, resources } = fixture(t);
  const outside = join(base, 'outside.txt');
  const local = join(cwd, 'local.txt');
  const script = join(resources, 'stdio.cjs');
  writeFileSync(outside, 'outside fixture');
  writeFileSync(local, 'local fixture');
  writeFileSync(
    script,
    `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const [outside] = process.argv.slice(2);
    const denied = (op) => assert.throws(op, { code: /^(EACCES|EPERM)$/ });
    denied(() => fs.readFileSync(outside));
    denied(() => fs.readFileSync('local.txt'));
    denied(() => fs.writeFileSync('new.txt', 'wrong'));
    assert.equal(process.env.CAPYAGENT_MCP_CREDENTIAL, 'fixture-credential');
    assert.equal(process.env.HOME, undefined);
    assert.equal(process.env.FIXTURE_TOKEN, undefined);
    assert.equal(process.env.NODE_OPTIONS, undefined);
    assert.throws(() => fs.fstatSync(42), { code: 'EBADF' });
    process.stdin.pipe(process.stdout);
  `,
  );
  const fd = openSync(outside, 'r');
  try {
    const result = run(cwd, ['stdio', script, '--', process.execPath, script, outside], {
      input: 'from stdin\n',
      stdio: ['pipe', 'pipe', 'pipe', ...Array(39).fill('ignore'), fd],
    });
    assert.equal(output(result), 'from stdin\n');
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(local, 'utf8'), 'local fixture');
});

test('stdio can initialize a real Node MCP server and exchange a tool call', {
  skip: !native,
  timeout: 5000,
}, async (t) => {
  const { cwd, resources } = fixture(t);
  const script = join(resources, 'server.mjs');
  // Resolve the real SDK from the checkout, not through an undeclared path from the fixture.
  writeFileSync(
    script,
    `
    import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/index.js'))};
    import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js'))};
    import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/types.js'))};
    if (process.env.CAPYAGENT_SANDBOX_HOST_PID !== undefined) throw new Error('unexpected helper environment');
    const server = new Server({ name: 'linux-policy-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'message', inputSchema: { type: 'object' } }] }));
    server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: 'text', text: process.env.CAPYAGENT_MCP_CREDENTIAL }] }));
    await server.connect(new StdioServerTransport());
  `,
  );
  const { sandboxPlugin } = await import(sandboxModule.href);
  const launch = sandboxPlugin(
    process.execPath,
    [script],
    [resources, modules],
    'fixture-credential',
  );
  const transport = new StdioClientTransport({ ...launch, command: helper, cwd, stderr: 'pipe' });
  const client = new Client({ name: 'linux-policy-client', version: '1.0.0' });
  let stderr = '';
  transport.stderr.on('data', (data) => {
    stderr += data;
  });
  try {
    await client.connect(transport, { timeout: 1500 });
    const { tools } = await client.listTools(undefined, { timeout: 1500 });
    assert.deepEqual(
      tools.map(({ name }) => name),
      ['message'],
    );
    const result = await client.callTool({ name: 'message', arguments: {} }, undefined, {
      timeout: 1500,
    });
    assert.deepEqual(result.content, [{ type: 'text', text: 'fixture-credential' }]);
  } catch (error) {
    if (stderr) error.message += `\n${stderr}`;
    throw error;
  } finally {
    await client.close();
  }
  assert.equal(stderr, '');
});

test('socket use and signalling a process outside the sandbox are denied', {
  skip: !native,
}, async (t) => {
  const { cwd } = fixture(t);
  const listener = createServer((socket) => socket.destroy());
  t.after(() => listener.close());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const code = `
    const assert = require('node:assert/strict');
    const { once } = require('node:events');
    const [port, target] = process.argv.slice(1).map(Number);
    const denied = { code: /^(EACCES|EPERM)$/ };
    assert.throws(() => process.kill(target, 0), denied);
    (async () => {
      const tcp = require('node:net').connect({ host: '127.0.0.1', port });
      await assert.rejects(once(tcp, 'connect'), denied);
      const udp = require('node:dgram').createSocket('udp4');
      udp.bind(0, '127.0.0.1');
      await assert.rejects(once(udp, 'listening'), denied);
      udp.close();
      console.log('isolated');
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  const result = run(cwd, [
    'stdio',
    '--',
    process.execPath,
    '-e',
    code,
    String(listener.address().port),
    String(process.pid),
  ]);
  assert.equal(output(result), 'isolated\n');
});

test('invalid grants fail closed without executing the command or disclosing the bad path', {
  skip: !native,
}, (t) => {
  const { cwd, base } = fixture(t);
  const result = run(cwd, [
    'shell',
    join(base, 'sensitive-nonexistent-name'),
    '--',
    '/bin/sh',
    '-c',
    'echo started',
  ]);
  assert.equal(result.status, 125);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^capyagent-sandbox: [^\n]+\n$/);
  assert.doesNotMatch(result.stderr, /sensitive-nonexistent-name/);
});

test('helper built with Linux 6.1 Landlock definitions works on a supported kernel', {
  skip: !native,
}, (t) => {
  const { base, cwd } = fixture(t);
  const include = join(base, 'include');
  mkdirSync(join(include, 'linux'), { recursive: true });
  writeFileSync(
    join(include, 'linux', 'landlock.h'),
    `
    #include_next <linux/landlock.h>
    #undef LANDLOCK_ACCESS_FS_TRUNCATE
    #undef LANDLOCK_ACCESS_NET_BIND_TCP
    #undef LANDLOCK_ACCESS_NET_CONNECT_TCP
  `,
  );
  const legacy = join(base, 'capyagent-sandbox');
  compile(legacy, ['-I', include, source]);
  const result = spawnSync(legacy, ['shell', '--', '/bin/sh', '-c', 'printf supported'], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 4000,
  });
  assert.ifError(result.error);
  assert.equal(output(result), 'supported');
});

test('an expected host that is not the launcher parent prevents execution', {
  skip: !native,
}, (t) => {
  const { cwd } = fixture(t);
  const result = run(cwd, ['shell', '--', '/bin/sh', '-c', 'printf started'], {
    env: { ...env, CAPYAGENT_SANDBOX_HOST_PID: '1' },
  });
  assert.equal(result.status, 125);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^capyagent-sandbox: [^\n]+\n$/);
});

test('kernel refusal to configure Landlock, seccomp, or supervision prevents execution', {
  skip: !native,
}, (t) => {
  const { base, cwd } = fixture(t);
  const wrapper = join(base, 'deny-setup');
  compile(
    wrapper,
    ['-x', 'c', '-'],
    `
    #include <errno.h>
    #include <stddef.h>
    #include <linux/filter.h>
    #include <linux/seccomp.h>
    #include <signal.h>
    #include <sys/prctl.h>
    #include <sys/syscall.h>
    #include <unistd.h>
    int main(int argc, char **argv) {
      if (argc < 3) return 1;
      if (argv[1][0] == 'c') {
        int fds[2];
        if (pipe(fds) < 0 || dup2(fds[1], STDERR_FILENO) < 0 || signal(SIGPIPE, SIG_DFL) == SIG_ERR) return 2;
        close(fds[0]);
        close(fds[1]);
      }
      unsigned int nr = argv[1][0] == 's' ? SYS_seccomp :
                        argv[1][0] == 'p' ? SYS_pidfd_open : SYS_landlock_create_ruleset;
      struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, nr, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EOPNOTSUPP),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
      };
      struct sock_fprog p = { .len = sizeof(filter) / sizeof(*filter), .filter = filter };
      if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0 || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p) < 0) return 2;
      execv(argv[2], &argv[2]);
      return 3;
    }
  `,
  );
  for (const failure of ['landlock', 'seccomp', 'pidfd', 'closed-stderr']) {
    const result = spawnSync(
      wrapper,
      [failure, helper, 'shell', '--', '/bin/sh', '-c', 'echo started'],
      { cwd, env, encoding: 'utf8', timeout: 4000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 125, `${failure}: ${result.stderr || result.signal}`);
    assert.equal(result.stdout, '');
    assert.equal(
      result.stderr,
      failure === 'closed-stderr' ? '' : 'capyagent-sandbox: isolation unavailable\n',
    );
  }
});

test('Node can spawn a foreground child but cannot leave a detached descendant', {
  skip: !native,
}, (t) => {
  const { cwd } = fixture(t);
  const code = `
    const assert = require('node:assert/strict');
    const { spawn, spawnSync } = require('node:child_process');
    const child = spawnSync('/bin/sh', ['-c', 'printf joined'], { encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.stdout, 'joined');
    const background = spawn('/bin/sh', ['-c', 'exec sleep 4'], { detached: true, stdio: 'ignore' });
    background.once('error', (error) => {
      assert.equal(error.code, 'EPERM');
      console.log('denied');
    });
    // libuv may proceed after setsid fails; the process must still be reaped.
    background.once('spawn', () => {
      console.log(background.pid);
      background.unref();
    });
  `;
  const status = output(run(cwd, ['stdio', '--', process.execPath, '-e', code])).trim();
  if (status === 'denied') return;
  assert.match(status, /^\d+$/);
  assert.throws(() => process.kill(Number(status), 0), { code: 'ESRCH' });
});

test('background work is reaped on exit, shell group abort and stdio termination', {
  skip: !native,
  timeout: 7000,
}, async (t) => {
  const { cwd } = fixture(t);
  for (const abort of [null, 'SIGKILL', 'SIGTERM']) {
    const stdio = abort === 'SIGTERM';
    const raw = `sleep 4 </dev/null >/dev/null 2>&1 & printf '%s\\n' "$!"; ${abort ? 'wait' : 'exit 41'}`;
    const child = spawn(helper, [stdio ? 'stdio' : 'shell', '--', '/bin/sh', '-c', raw], {
      cwd,
      env,
      detached: !stdio,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const signal = AbortSignal.timeout(1800);
    const closed = once(child, 'close', { signal });
    // Attach immediately: a failure to read the PID must not leave an unhandled rejection.
    closed.catch(() => {});
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const lines = createInterface({ input: child.stdout });
    const [line] = await once(lines, 'line', { signal });
    assert.match(line, /^\d+$/);
    if (abort) process.kill(stdio ? child.pid : -child.pid, abort);
    assert.deepEqual(await closed, abort ? [null, abort] : [41, null]);
    assert.throws(() => process.kill(Number(line), 0), { code: 'ESRCH' });
    lines.close();
  }
});

test('a detached shell and its background child are reaped after the actual Node host dies', {
  skip: !native,
  timeout: 5000,
}, async (t) => {
  const { cwd } = fixture(t);
  const raw = 'sleep 4 </dev/null >/dev/null 2>&1 & printf "%s %s\\n" "$$" "$!"; wait';
  const code = `
    import { spawn } from 'node:child_process';
    import { sandboxShell } from ${JSON.stringify(sandboxModule.href)};
    const { args, env } = sandboxShell(process.argv[2]);
    const launcher = spawn(process.argv[1], args, {
      env, detached: true, stdio: ['ignore', 'inherit', 'inherit'],
    });
    launcher.once('spawn', () => process.send(launcher.pid));
  `;
  const host = spawn(process.execPath, ['--input-type=module', '-e', code, helper, raw], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  });
  const signal = AbortSignal.timeout(1800);
  const exited = once(host, 'exit', { signal });
  const closed = once(host, 'close', { signal });
  exited.catch(() => {});
  closed.catch(() => {});
  const lines = createInterface({ input: host.stdout });
  let launcher;
  const launched = once(host, 'message', { signal }).then(([pid]) => {
    launcher = pid;
  });
  t.after(() => {
    lines.close();
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    if (launcher !== undefined && !host.stdout.readableEnded) {
      try {
        process.kill(launcher, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  });
  // The target has started before we kill the host; its inherited stdout keeps
  // the pipe open until the helper closes it and finishes reaping descendants.
  const [, [line]] = await Promise.all([launched, once(lines, 'line', { signal })]);
  assert.match(line, /^\d+ \d+$/);
  assert.equal(host.kill('SIGKILL'), true);
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await closed;
  for (const target of line.split(' ').map(Number)) {
    assert.throws(() => process.kill(target, 0), { code: 'ESRCH' });
  }
});
