import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installer = fileURLToPath(new URL('../build/linux-cli-install.mjs', import.meta.url));
const builder = fileURLToPath(new URL('../build/linux-cli.mjs', import.meta.url));
const manifestFile = 'PACKAGE-MANIFEST.json';
const sandboxBinary = 'dist/src/shared/capyagent-sandbox';
const sandboxSource = 'sources/capyagent-sandbox.c';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'capyagent-linux-smoke-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'unrelated cwd');
  const prefix = join(root, 'user prefix');
  const data = join(root, 'data');
  const home = join(root, 'home');
  mkdirSync(cwd);
  mkdirSync(home);
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: home,
    CAPYAGENT_DATA_ROOT: data,
    LANG: 'C.UTF-8',
  };
  const opts = { env, cwd, encoding: 'utf8', timeout: 6000 };
  // Building, verifying and installing the full runtime touch thousands of files.
  const packageOpts = { ...opts, timeout: 60_000 };
  const node = (file, ...args) => execFileSync(process.execPath, [file, ...args], packageOpts);
  const manage = (command, ...args) => node(installer, command, ...args, '--prefix', prefix);
  const cli = (...args) => execFileSync(join(prefix, 'bin', 'capyagent'), args, opts);
  return { root, cwd, prefix, data, env, opts, packageOpts, manage, cli };
}

function writeFixture(root, version, output, omit) {
  const report = process.report;
  report.excludeEnv = true;
  const libc = report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl';
  const manifest = {
    format: 'capyagent-linux-dir-v1',
    version,
    arch: process.arch,
    libc,
    desktop: false,
    files: [],
  };
  const files = {
    'INSTALL.txt': 'local test package\n',
    LICENSE: 'local test package\n',
    'THIRD_PARTY_NOTICES.txt': 'local test package\n',
    'bin/capyagent':
      '#!/bin/sh\nexec node "$(dirname "$(readlink -f -- "$0")")/../dist/src/cli/index.js" "$@"\n',
    'dist/src/app/worker-entry.js': 'export {};\n',
    'dist/src/cli/chat.js': 'export {};\n',
    'dist/src/cli/index.js': `console.log(${JSON.stringify(output)});\n`,
    'dist/src/cli/worker.js': 'export {};\n',
    [sandboxBinary]: '#!/bin/sh\nexit 125\n',
    'install.mjs': 'export {};\n',
    'package.json': JSON.stringify({ name: 'capyagent', version, type: 'module' }),
    'resources/templates/README.md': 'local test package\n',
    [sandboxSource]: '/* local test package */\n',
  };
  for (const [name, body] of Object.entries(files).sort()) {
    if (omit?.includes(name)) continue;
    const path = join(root, name);
    const mode = name === 'bin/capyagent' || name === sandboxBinary ? 0o755 : 0o644;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, mode);
    manifest.files.push({ path: name, mode, bytes: Buffer.byteLength(body), sha256: digest(body) });
  }
  return manifest;
}

function seal(root, manifest) {
  const body = `${JSON.stringify(manifest)}\n`;
  writeFileSync(join(root, manifestFile), body);
  chmodSync(join(root, manifestFile), 0o644);
  return digest(body);
}

function install(manage, bundle, checksum) {
  return manage('install', bundle, '--manifest-sha256', checksum);
}

function upgradeFromLegacy(t) {
  const fixture = sandbox(t);
  const { root, prefix, manage } = fixture;
  const store = join(prefix, 'lib', 'capyagent-linux');
  const bundle = join(root, 'legacy bundle');
  const manifest = writeFixture(bundle, '1.0.0', 'legacy', [sandboxBinary, sandboxSource]);
  const id = `${manifest.version}-${seal(bundle, manifest)}`;
  const legacy = join(store, 'versions', id);
  mkdirSync(dirname(legacy), { recursive: true });
  renameSync(bundle, legacy);
  writeFileSync(join(store, '.managed-by-capyagent-linux'), 'capyagent-linux-dir-v1\n');
  const launcher = join(prefix, 'bin', 'capyagent');
  mkdirSync(dirname(launcher));
  symlinkSync('../lib/capyagent-linux/current/bin/capyagent', launcher);
  symlinkSync(`versions/${id}`, join(store, 'current'));

  const upgrade = join(root, 'sandbox bundle');
  install(manage, upgrade, seal(upgrade, writeFixture(upgrade, '1.0.1', 'upgraded')));
  return { ...fixture, id, legacy, launcher, store };
}

test('the installer creates a launcher when Node does not expose import.meta.main', (t) => {
  const { root, prefix, opts, cli } = sandbox(t);
  const bundle = join(root, 'bundle');
  const sha = seal(bundle, writeFixture(bundle, '1.0.0', 'installed on compatible Node'));
  const loader = join(root, 'without-main.mjs');
  writeFileSync(
    loader,
    `
    export async function load(url, context, next) {
      const loaded = await next(url, context);
      if (url !== ${JSON.stringify(pathToFileURL(installer).href)}) return loaded;
      const source = Buffer.from(loaded.source).toString('utf8').replace(/^#![^\\n]*\\n/, '');
      return { ...loaded, source: 'delete import.meta.main;\\n' + source };
    }
  `,
  );
  const register = `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(loader).href)});`;
  execFileSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(register)}`,
      installer,
      'install',
      bundle,
      '--manifest-sha256',
      sha,
      '--prefix',
      prefix,
    ],
    opts,
  );
  assert.equal(cli().trim(), 'installed on compatible Node');
});

test('importing the package tools does not run their command lines', (t) => {
  const { opts } = sandbox(t);
  const imports = [installer, builder]
    .map((path) => `await import(${JSON.stringify(pathToFileURL(path).href)});`)
    .join('');
  const output = execFileSync(
    process.execPath,
    ['--input-type=module', '--eval', imports, '--', 'consumer.mjs', '--help'],
    opts,
  );
  assert.equal(output, '');
});

test('local upgrade changes the active CLI; rollback and uninstall preserve user files', (t) => {
  const { root, prefix, data, manage, cli } = sandbox(t);
  const first = join(root, 'carried v1');
  const second = join(root, 'carried v2');
  const manifest = writeFixture(first, '1.2.3', 'first bundle');
  const original = seal(first, manifest);
  const upgrade = seal(second, writeFixture(second, '1.2.4', 'second bundle'));
  mkdirSync(data);
  writeFileSync(join(data, 'settings.json'), 'saved data');
  install(manage, first, original);
  assert.equal(cli().trim(), 'first bundle');
  const current = join(prefix, 'lib', 'capyagent-linux', 'current');
  const previous = readlinkSync(current);
  install(manage, second, upgrade);
  assert.equal(cli().trim(), 'second bundle');
  assert.match(manage('status'), /1\.2\.3[\s\S]*1\.2\.4/);
  const latest = readlinkSync(current);
  assert.notEqual(previous, latest);
  install(manage, second, upgrade);
  assert.equal(readlinkSync(current), latest);
  const previousId = previous.split('/').at(-1);
  const previousEntry = join(dirname(current), previous, 'dist', 'src', 'cli', 'index.js');
  const previousBytes = readFileSync(previousEntry);
  writeFileSync(previousEntry, 'console.log("tampered rollback");');
  assert.throws(() => manage('rollback', previousId));
  assert.equal(cli().trim(), 'second bundle');
  writeFileSync(previousEntry, previousBytes);
  manage('rollback', previousId);
  assert.equal(cli().trim(), 'first bundle');
  writeFileSync(join(prefix, 'bin', 'my-tool'), 'not managed');
  manage('uninstall');
  assert.equal(existsSync(join(prefix, 'bin', 'capyagent')), false);
  assert.equal(existsSync(current), false);
  assert.equal(readFileSync(join(prefix, 'bin', 'my-tool'), 'utf8'), 'not managed');
  assert.equal(readFileSync(join(data, 'settings.json'), 'utf8'), 'saved data');
});

test('explicit rollback verifies and restores a complete retained legacy version', (t) => {
  const { id, legacy, manage, cli } = upgradeFromLegacy(t);
  const entry = join(legacy, 'dist', 'src', 'cli', 'index.js');
  const original = readFileSync(entry);
  writeFileSync(entry, 'console.log("edited");\n');
  assert.throws(() => manage('rollback', id));
  assert.equal(cli().trim(), 'upgraded');

  writeFileSync(entry, original);
  manage('rollback', id);
  assert.equal(cli().trim(), 'legacy');
});

test('uninstall verifies and removes inactive legacy versions after an upgrade', (t) => {
  const { legacy, launcher, store, manage, cli } = upgradeFromLegacy(t);
  const oldLauncher = join(legacy, 'bin', 'capyagent');
  chmodSync(oldLauncher, 0o644);
  assert.throws(() => manage('uninstall'));
  assert.equal(cli().trim(), 'upgraded');

  chmodSync(oldLauncher, 0o755);
  manage('uninstall');
  assert.equal(existsSync(store), false);
  assert.throws(() => readlinkSync(launcher), { code: 'ENOENT' });
});

test('new packages require the sandbox pair and a partial installed pair cannot roll back', (t) => {
  const { root, prefix, opts, manage, cli } = sandbox(t);
  const good = join(root, 'good');
  install(manage, good, seal(good, writeFixture(good, '1.0.0', 'kept')));
  const missing = [[sandboxBinary, sandboxSource], [sandboxBinary], [sandboxSource]];
  for (const [i, omit] of missing.entries()) {
    const bundle = join(root, `incomplete-${i}`);
    const manifest = writeFixture(bundle, '1.0.1', 'incomplete', omit);
    const sha = seal(bundle, manifest);
    for (const command of ['verify', 'install']) {
      const args = [installer, command, bundle, '--manifest-sha256', sha];
      if (command === 'install') args.push('--prefix', prefix);
      const out = spawnSync(process.execPath, args, opts);
      assert.equal(out.status, 1, `${command} without ${omit.join(', ')}: ${out.stderr}`);
    }
    if (omit.length === 1) {
      const id = `${manifest.version}-${sha}`;
      renameSync(bundle, join(prefix, 'lib', 'capyagent-linux', 'versions', id));
      assert.throws(() => manage('rollback', id));
    }
  }
  assert.equal(cli().trim(), 'kept');
});

test('missing sandbox files in an installed new version prevent reactivation', (t) => {
  const { root, prefix, manage, cli } = sandbox(t);
  const first = join(root, 'first');
  const second = join(root, 'second');
  const older = seal(first, writeFixture(first, '1.0.0', 'kept'));
  const newer = seal(second, writeFixture(second, '1.0.1', 'damaged'));
  install(manage, first, older);
  install(manage, second, newer);
  manage('rollback', `1.0.0-${older}`);

  const id = `1.0.1-${newer}`;
  const installed = join(prefix, 'lib', 'capyagent-linux', 'versions', id);
  rmSync(join(installed, sandboxBinary));
  rmSync(join(installed, sandboxSource));
  assert.throws(() => manage('rollback', id));
  assert.throws(() => install(manage, second, newer));
  assert.equal(cli().trim(), 'kept');
});

test('unsafe and damaged local packages never replace a working install', (t) => {
  const { root, prefix, opts, manage, cli } = sandbox(t);
  const good = join(root, 'good');
  const sentinel = join(root, 'outside');
  writeFileSync(sentinel, 'untouched');
  install(manage, good, seal(good, writeFixture(good, '1.0.0', 'kept')));
  const reject = (bundle, sha, how) => {
    const out = spawnSync(
      process.execPath,
      [installer, 'install', bundle, '--manifest-sha256', sha, '--prefix', prefix],
      opts,
    );
    assert.equal(out.status, 1, `${how}: ${out.stdout} ${out.stderr} ${out.error ?? ''}`);
    assert.equal(cli().trim(), 'kept', how);
  };
  const malformed = join(root, 'damaged');
  const manifest = writeFixture(malformed, '1.0.1', 'damaged');
  const sha = seal(malformed, manifest);
  reject(malformed, '0'.repeat(64), 'digest not supplied by trusted source');
  const add = (path) => ({ path, mode: 0o644, bytes: 0, sha256: digest('') });
  for (const path of ['../outside', '/etc/passwd', 'dist/../out', 'dist\\..\\outside']) {
    reject(
      malformed,
      seal(malformed, { ...manifest, files: [...manifest.files, add(path)] }),
      path,
    );
  }
  reject(
    malformed,
    seal(malformed, { ...manifest, files: [...manifest.files, manifest.files[0]] }),
    'duplicate path',
  );
  reject(
    malformed,
    seal(malformed, { ...manifest, arch: process.arch === 'x64' ? 'arm64' : 'x64' }),
    'foreign architecture',
  );
  assert.equal(seal(malformed, manifest), sha);
  const shim = join(malformed, 'bin', 'capyagent');
  chmodSync(shim, 0o644);
  reject(malformed, sha, 'non-executable launcher');
  chmodSync(shim, 0o755);
  const helper = join(malformed, sandboxBinary);
  chmodSync(helper, 0o644);
  reject(malformed, sha, 'non-executable sandbox helper');
  chmodSync(helper, 0o755);
  const surprise = join(malformed, 'unlisted');
  writeFileSync(surprise, 'not declared');
  reject(malformed, sha, 'extra file');
  rmSync(surprise);
  const payload = join(malformed, 'dist', 'src', 'cli', 'index.js');
  writeFileSync(payload, 'console.log("not trusted");');
  reject(malformed, sha, 'tampered payload');
  rmSync(payload);
  symlinkSync(sentinel, payload);
  reject(malformed, sha, 'symlink payload');
  assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
});

test('install and uninstall do not take over an existing unrelated command', (t) => {
  const { root, prefix, manage } = sandbox(t);
  const bundle = join(root, 'bundle');
  const sha = seal(bundle, writeFixture(bundle, '1.0.0', 'not installed'));
  const bin = join(prefix, 'bin', 'capyagent');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, 'unrelated command');
  assert.throws(() => install(manage, bundle, sha));
  assert.throws(() => manage('uninstall'));
  assert.equal(readFileSync(bin, 'utf8'), 'unrelated command');
});

test('locally built headless bundle resolves model and MCP runtimes outside the checkout', (t) => {
  const { root, prefix, packageOpts: opts, cli } = sandbox(t);
  const buildInput = join(root, 'test compilation');
  const compiled = join(buildInput, 'dist');
  const output = join(root, 'artifacts');
  writeFixture(buildInput, '1.0.0', 'not packaged');
  writeFileSync(join(compiled, 'src', 'cli', 'run.js'), 'export {};\n');
  writeFileSync(
    join(compiled, 'src', 'app', 'credential-vault.js'),
    `
    const id = ['@napi-rs', 'keyring'].join('/');
    export const binding = () => import(id);
  `,
  );
  const search = join(compiled, 'src', 'device', 'linux');
  mkdirSync(search, { recursive: true });
  writeFileSync(
    join(search, 'host-search-worker.js'),
    `
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage('offline runtime loaded');
  `,
  );
  writeFileSync(
    join(compiled, 'src', 'cli', 'index.js'),
    `
    import { once } from 'node:events';
    import { Worker } from 'node:worker_threads';
    import { binding } from '../app/credential-vault.js';
    import { Client } from '@modelcontextprotocol/sdk/client/index.js';
    import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
    import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
    import { createModels } from '@earendil-works/pi-ai';
    await import('@earendil-works/pi-ai/api/openai-completions');
    const keyring = await binding();
    if (![Client, StdioClientTransport, StreamableHTTPClientTransport, createModels, keyring.AsyncEntry].every((x) => typeof x === 'function')) process.exit(2);
    const path = new URL('../device/linux/host-search-worker.js', import.meta.url);
    const [message] = await once(new Worker(path), 'message');
    console.log(message);
  `,
  );
  execFileSync(
    process.execPath,
    [builder, '--compiled', compiled, '--output', output, '--headless'],
    opts,
  );
  const [name, ...unexpected] = readdirSync(output);
  assert.deepEqual(unexpected, []);
  const bundle = join(output, name);
  const checksum = digest(readFileSync(join(bundle, manifestFile)));
  rmSync(buildInput, { recursive: true });
  execFileSync(
    process.execPath,
    [installer, 'verify', bundle, '--manifest-sha256', checksum],
    opts,
  );
  const linked = join(root, 'trusted installer.mjs');
  symlinkSync(join(bundle, 'install.mjs'), linked);
  execFileSync(
    process.execPath,
    [linked, 'install', bundle, '--manifest-sha256', checksum, '--prefix', prefix],
    opts,
  );
  assert.equal(cli().trim(), 'offline runtime loaded');
  const installed = join(prefix, 'lib', 'capyagent-linux', 'current');
  assert.equal(statSync(join(installed, sandboxSource)).mode & 0o111, 0);
  assert.equal(statSync(join(installed, sandboxBinary)).mode & 0o111, 0o111);
});

function checkWorker(entry, cwd, env) {
  return new Promise((resolveRun, reject) => {
    const child = fork(entry, [], {
      cwd,
      env,
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('安装包的子代理未完成 IPC 握手'));
    }, 3000);
    let ready = false;
    let result;
    child.on('message', (message) => {
      if (message.type === 'worker.ready' && message.agentId === 'smoke-child') ready = true;
      if (message.type === 'worker.rpc' && message.method === 'task.decide') {
        child.send({
          type: 'worker.rpc.response',
          method: message.method,
          requestId: message.requestId,
          ok: true,
          result: { kind: 'done', summary: 'installed worker reply' },
        });
      }
      if (message.type === 'worker.result') result = message.result;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (
        code === 0 &&
        ready &&
        result?.status === 'completed' &&
        result?.summary === 'installed worker reply'
      ) {
        resolveRun();
      } else {
        reject(new Error(`安装包的子代理 IPC 不完整: ${code}, ${JSON.stringify(result)}`));
      }
    });
    const ref = {
      agentId: 'smoke-child',
      runId: 'smoke-run',
      parentAgentId: 'smoke-parent',
      rootAgentId: 'smoke-parent',
      role: 'investigate',
      depth: 1,
      traceId: 'smoke-child-trace',
      parentTraceId: 'smoke-parent-trace',
    };
    const scope = {
      workspaceRoots: [],
      appIds: [],
      accountAliases: [],
      effects: [],
      networkOrigins: [],
      rev: 0,
    };
    child.send({
      type: 'worker.bootstrap',
      schemaVersion: 1,
      worker: { ...ref, status: 'running', createdAt: '2026-01-01T00:00:00.000Z' },
      grant: { ...ref, scope, tools: [], windows: [] },
      task: { goal: '安装包子代理检查' },
      workspaceDir: cwd,
    });
  });
}

const bundleInput = process.env.CAPYAGENT_LINUX_BUNDLE;
test('real bundle runs CLI, persisted settings, provider/MCP imports and worker IPC outside checkout', {
  skip: bundleInput ? false : '请指定 CAPYAGENT_LINUX_BUNDLE 与 CAPYAGENT_LINUX_MANIFEST_SHA256',
}, async (t) => {
  const { prefix, data, cwd, env, opts, manage, cli } = sandbox(t);
  const bundle = resolve(bundleInput);
  const sha = process.env.CAPYAGENT_LINUX_MANIFEST_SHA256;
  assert.match(sha ?? '', /^[a-f0-9]{64}$/);
  install(manage, bundle, sha);
  const installed = join(prefix, 'lib', 'capyagent-linux', 'current');
  const manifest = JSON.parse(readFileSync(join(installed, manifestFile), 'utf8'));
  assert.equal(cli('--version').trim(), manifest.version);
  assert.match(cli('--help'), /\bchat\b/);
  assert.match(cli('chat', '--help'), /\/sessions/);
  assert.match(cli('-p', '/help'), /\/sessions/);
  cli('settings', 'set', '--base-url', 'http://127.0.0.1:3425/v1/models');
  const settings = JSON.parse(cli('settings', 'get'));
  assert.deepEqual(settings.endpoint, { baseUrl: 'http://127.0.0.1:3425/v1' });
  const assets = new Set(manifest.files.map(({ path }) => path));
  assert.equal(
    [...assets].some((p) =>
      /(^|\/)(renderer|electron|dist-gui|compliance|@maaxyz)(\/|$)|\.(dll|exe|ps1)$/i.test(p),
    ),
    false,
  );
  assert.equal(assets.has(sandboxBinary), true);
  assert.equal(assets.has(sandboxSource), true);
  assert.equal(statSync(join(installed, sandboxBinary)).mode & 0o111, 0o111);
  const notices = readFileSync(join(installed, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
  assert.match(notices, /@earendil-works\/pi-ai@\S+\s+MIT/);
  assert.match(notices, /@modelcontextprotocol\/sdk@\S+\s+MIT/);
  assert.match(notices, /Windows|MaaFramework/);
  const guide = readFileSync(join(installed, 'INSTALL.txt'), 'utf8');
  assert.match(guide, /node.+22\.19/is);
  for (const name of [
    'dist/src/device/linux/native/capyagent-x11',
    'dist/src/device/linux/capyagent-portal',
  ]) {
    assert.equal(assets.has(name), manifest.desktop);
    if (manifest.desktop) assert.equal(statSync(join(installed, name)).mode & 0o111, 0o111);
  }
  const url = (file) => JSON.stringify(pathToFileURL(join(installed, file)).href);
  const worker = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    const runtime = await import(${url('dist/src/model/runtime.js')});
    await runtime.loadOpenAICompletions();
    const model = await import(${url('dist/src/model/port.js')});
    if (typeof model.PiModelPort !== 'function') throw new Error('missing model entry');
    await import(${url('dist/src/app/mcp-transport.js')});
    const vault = await import(${url('dist/src/app/credential-vault.js')});
    await vault.loadDefaultKeyring();
    const { resolveCliWorkerEntryPath } = await import(${url('dist/src/cli/worker.js')});
    console.log(resolveCliWorkerEntryPath());
  `,
    ],
    opts,
  ).trim();
  await checkWorker(worker, cwd, env);
  manage('uninstall');
  assert.equal(existsSync(join(data, 'settings.json')), true);
});
