import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { type ConfirmHandler, EffectAuthorizationGate } from '../../src/app/authorization.js';
import {
  McpTransport,
  type PluginCredentialProvider,
  type PluginToolAuthorizer,
} from '../../src/app/mcp-transport.js';
import { sandboxStdio } from '../../src/app/plugin-sandbox.js';
import type { Effect } from '../../src/contracts/effect.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import type { Scope } from '../../src/contracts/execution.js';
import {
  MCP_HANDSHAKE_TIMEOUT_MS,
  PLUGIN_ERROR,
  pluginToolName,
} from '../../src/contracts/plugin.js';
import {
  computeToolManifestHash,
  type PluginToolCatalogEntry,
  ToolRegistry,
} from '../../src/core/loop/tool-registry.js';
import { fixtureCatalog, insecureHttpsFetch, startHttpsFixture } from '../fixtures/mcp-server.js';

const FIXTURE_PATH = fileURLToPath(new URL('../fixtures/mcp-server.js', import.meta.url));
const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);

function fixtureManifestHash(entries: PluginToolCatalogEntry[] = fixtureCatalog()): string {
  return computeToolManifestHash(entries);
}

function fixtureSpec(
  id: string,
  options: {
    readonly version?: string;
    readonly serverVersion?: string;
    readonly mode?: string;
    readonly catalogFile?: string;
    readonly manifestHash?: string;
    readonly enabled?: boolean;
  } = {},
) {
  const version = options.version ?? '1.0.0';
  const args = ['--mode', options.mode ?? 'normal', '--version', options.serverVersion ?? version];
  if (options.catalogFile !== undefined) args.push('--catalog-file', options.catalogFile);
  return {
    id,
    version,
    transport: 'stdio' as const,
    exeAndArgs: [process.execPath, FIXTURE_PATH, ...args],
    manifestHash: options.manifestHash ?? fixtureManifestHash(),
    ...(options.enabled === undefined ? {} : { enabled: options.enabled }),
  };
}

function t06Scope(): Scope {
  return {
    workspaceRoots: ['/workspace'],
    appIds: [],
    accountAliases: [],
    effects: ['pluginCall'],
    networkOrigins: [],
    rev: 0,
  };
}

function makeAuthorizer(
  options: {
    readonly decision?: 'approve_once' | 'deny';
    readonly onEffect?: (effect: Effect) => void;
    readonly onConsume?: (grantId: string, effect: Effect) => void;
    readonly onPrompt?: () => void;
  } = {},
): PluginToolAuthorizer {
  const prompt: ConfirmHandler = async () => {
    options.onPrompt?.();
    return options.decision ?? 'approve_once';
  };
  const gate = new EffectAuthorizationGate({
    mode: 'rules',
    scope: t06Scope(),
    clock: { now: () => T0 },
    confirm: prompt,
  });
  return {
    authorize: async ({ effect }, signal) => {
      options.onEffect?.(effect);
      const decision = await gate.authorizeEffect(effect, signal);
      if (!decision.granted) {
        return decision.reason === undefined
          ? { granted: false }
          : { granted: false, reason: decision.reason };
      }
      return decision.grantId === undefined
        ? { granted: true }
        : { granted: true, grantId: decision.grantId };
    },
    consume: (grantId, effect) => {
      options.onConsume?.(grantId, effect);
      gate.consumeEffect(grantId, effect);
    },
  };
}

async function expectPluginError(
  promise: Promise<unknown>,
  detail: string,
  code?: string,
): Promise<CapyAgentError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CapyAgentError, `expected CapyAgentError, got ${String(caught)}`);
  assert.equal(caught.detail, detail);
  if (code !== undefined) assert.equal(caught.code, code);
  return caught;
}

async function cleanupTransport(transport: McpTransport): Promise<void> {
  for (const server of transport.listServers()) {
    try {
      await transport.removeServer(server.id);
    } catch {
      // best effort cleanup
    }
  }
}

test('realTransportRoundtrip: stdio and HTTPS MCP transports validate lifecycle, manifests and pending calls', async () => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'capyagent-mcp-'));
  const registry = new ToolRegistry();
  registry.registerBuiltin({
    name: 'builtin.echo',
    description: 'Built-in echo must never be shadowed.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    risk: 'readOnly',
  });
  const clock = { now: () => T0 };
  const transport = new McpTransport({
    registry,
    clock,
    fetch: insecureHttpsFetch(),
    handshakeTimeoutMs: 2000,
    callTimeoutMs: 1500,
  });
  const httpsFixtures: Array<Awaited<ReturnType<typeof startHttpsFixture>>> = [];
  try {
    /* ------------------------------------------------ local stdio roundtrip */
    assert.equal(MCP_HANDSHAKE_TIMEOUT_MS, 10_000);
    const registered = await transport.registerServer(fixtureSpec('local'));
    assert.equal(registered.enabled, false);
    assert.equal(registered.state, 'disabled');
    assert.equal(registered.toolCount, 0);
    assert.equal(registered.effects[0]?.kind, 'spawnProcess');
    assert.equal(registered.effects[0]?.target, process.execPath);
    await expectPluginError(
      transport.listTools('local'),
      PLUGIN_ERROR.DISABLED,
      ERROR.CONTRACT_PARAM_INVALID,
    );

    const enabled = await transport.enableServer('local');
    assert.equal(enabled.state, 'connected');
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.toolCount, fixtureCatalog().length);
    assert.deepEqual(
      enabled.tools.map((tool) => tool.name).sort(),
      fixtureCatalog()
        .map((tool) => pluginToolName('local', tool.toolId))
        .sort(),
    );
    const listed = await transport.listTools('local');
    assert.equal(listed.length, fixtureCatalog().length);
    assert.equal(registry.get(pluginToolName('local', 'echo'))?.source, 'plugin');
    assert.equal(registry.get('builtin.echo')?.source, 'builtin');

    const effects: Effect[] = [];
    let consumes = 0;
    let prompts = 0;
    const authorizer = makeAuthorizer({
      onEffect: (effect) => effects.push(effect),
      onConsume: () => {
        consumes += 1;
      },
      onPrompt: () => {
        prompts += 1;
      },
    });
    const callArgs = {
      toolName: pluginToolName('local', 'echo'),
      arguments: { text: 'hello' },
      principal: { runId: 'run-1', agentId: 'agent-1' },
      stepId: 'step-1',
      scopeRev: 0,
      authorization: authorizer,
    };
    const echoed = await transport.callTool(callArgs);
    assert.equal(echoed.isError, false);
    assert.deepEqual(echoed.content, [{ type: 'text', text: 'echo:hello' }]);
    assert.equal(effects.length, 1);
    assert.equal(effects[0]?.kind, 'pluginCall');
    assert.equal(effects[0]?.pluginId, 'local');
    assert.equal(effects[0]?.pluginVersion, '1.0.0');
    assert.equal(effects[0]?.resource, pluginToolName('local', 'echo'));
    assert.match(effects[0]?.normalizedArgsHash ?? '', /^[0-9a-f]{64}$/u);
    assert.equal(prompts, 1, 'T06 must ask before a plugin call even in rules mode');
    assert.equal(consumes, 1);

    const { authorization: _omitted, ...callWithoutAuthorization } = callArgs;
    await expectPluginError(
      transport.callTool(callWithoutAuthorization),
      PLUGIN_ERROR.PERMISSION_REQUIRED,
      ERROR.MODEL_TOOL_NOT_ALLOWED,
    );
    await expectPluginError(
      transport.callTool({
        ...callArgs,
        authorization: makeAuthorizer({ decision: 'deny' }),
      }),
      PLUGIN_ERROR.PERMISSION_DENIED,
      ERROR.AUTHORIZATION_REQUIRED,
    );
    await expectPluginError(
      transport.callTool({
        ...callArgs,
        arguments: { text: 42 },
      }),
      PLUGIN_ERROR.INVALID_ARGUMENTS,
      ERROR.CONTRACT_VALIDATION_FAILED,
    );

    await transport.disconnect('local');
    assert.equal(transport.pendingCalls, 0);
    assert.equal(
      registry.list().some((tool) => tool.descriptor.name.startsWith('mcp.local.')),
      false,
    );
    assert.equal(transport.getServerView('local')?.state, 'disabled');

    /* ---------------------------------------- pending call rejected on disconnect */
    await transport.enableServer('local');
    const pendingSlow = transport.callTool({
      ...callArgs,
      toolName: pluginToolName('local', 'slow'),
      arguments: { ms: 5000 },
      authorization: makeAuthorizer(),
    });
    pendingSlow.catch(() => undefined);
    await delay(25);
    assert.equal(transport.pendingCalls, 1);
    assert.equal(transport.pendingCallsFor('local'), 1);
    await transport.disconnect('local');
    assert.equal(transport.pendingCalls, 0, 'disconnect clears pending calls synchronously');
    await expectPluginError(pendingSlow, PLUGIN_ERROR.DISCONNECTED, ERROR.MODEL_REQUEST_FAILED);

    /* --------------------------------------------------- child crash isolation */
    await transport.enableServer('local');
    const crashing = transport.callTool({
      ...callArgs,
      toolName: pluginToolName('local', 'crash'),
      arguments: {},
      authorization: makeAuthorizer(),
    });
    crashing.catch(() => undefined);
    await delay(20);
    assert.equal(transport.pendingCalls, 1);
    await expectPluginError(crashing, PLUGIN_ERROR.DISCONNECTED, ERROR.MODEL_REQUEST_FAILED);
    assert.equal(transport.pendingCalls, 0);
    const crashedView = transport.getServerView('local');
    assert.equal(crashedView?.state, 'failed');
    assert.equal(crashedView?.enabled, false);
    assert.equal(
      registry.list().some((tool) => tool.descriptor.name.startsWith('mcp.local.')),
      false,
    );

    /* ------------------------------------------------------- controlled HTTPS */
    const httpsFixture = await startHttpsFixture({
      version: '1.0.0',
      requireBearer: 'remote-token-value',
    });
    httpsFixtures.push(httpsFixture);
    const removedCredentials: Array<{ serverId: string; credentialRef: string }> = [];
    const credentials: PluginCredentialProvider = {
      resolve: async ({ serverId, credentialRef }) => {
        assert.equal(serverId, 'remote');
        assert.equal(credentialRef, 'ref-remote');
        return 'remote-token-value';
      },
      remove: async ({ serverId, credentialRef }) => {
        removedCredentials.push({ serverId, credentialRef });
      },
    };
    const remoteTransport = new McpTransport({
      registry,
      credentials,
      clock,
      fetch: insecureHttpsFetch(),
      handshakeTimeoutMs: 2000,
      callTimeoutMs: 1500,
    });
    try {
      const remoteHash = fixtureManifestHash();
      const remoteRegistered = await remoteTransport.registerServer({
        id: 'remote',
        version: '1.0.0',
        transport: 'https',
        endpoint: httpsFixture.url,
        credentialRef: 'ref-remote',
        manifestHash: remoteHash,
      });
      assert.equal(remoteRegistered.state, 'disabled');
      assert.equal(remoteRegistered.credentialConfigured, true);
      assert.deepEqual(
        remoteRegistered.effects.map((effect) => effect.kind),
        ['networkConnect', 'injectCredential'],
      );
      assert.equal(JSON.stringify(remoteRegistered).includes('remote-token-value'), false);
      assert.equal(JSON.stringify(remoteRegistered).includes('remote-token'), false);

      const remoteConnected = await remoteTransport.enableServer('remote');
      assert.equal(remoteConnected.state, 'connected');
      assert.equal(remoteConnected.sandbox, undefined);
      assert.equal(remoteConnected.toolCount, fixtureCatalog().length);
      assert.ok(
        httpsFixture.authHeaders.length > 0 &&
          httpsFixture.authHeaders.every((header) => header === 'Bearer remote-token-value'),
        'every HTTPS request must carry the per-server credential',
      );
      const sum = await remoteTransport.callTool({
        toolName: pluginToolName('remote', 'add'),
        arguments: { a: 2, b: 3 },
        principal: { runId: 'run-remote', agentId: 'agent-remote' },
        stepId: 'step-remote',
        scopeRev: 0,
        authorization: makeAuthorizer(),
      });
      assert.deepEqual(sum.content, [{ type: 'text', text: '5' }]);
      await remoteTransport.removeServer('remote');
      assert.deepEqual(removedCredentials, [{ serverId: 'remote', credentialRef: 'ref-remote' }]);
      assert.equal(
        registry.list().some((tool) => tool.descriptor.name.startsWith('mcp.remote.')),
        false,
      );
      await expectPluginError(
        remoteTransport.enableServer('remote'),
        PLUGIN_ERROR.UNKNOWN_SERVER,
        ERROR.CONTRACT_PARAM_INVALID,
      );
    } finally {
      await cleanupTransport(remoteTransport);
    }

    /* --------------------------------------------- reject connection failures */
    const closedFixture = await startHttpsFixture({ version: '1.0.0' });
    const closedUrl = closedFixture.url;
    await closedFixture.close();
    const closedTransport = new McpTransport({
      registry: new ToolRegistry(),
      clock,
      fetch: insecureHttpsFetch(),
      handshakeTimeoutMs: 1500,
    });
    try {
      await closedTransport.registerServer({
        id: 'closed',
        version: '1.0.0',
        transport: 'https',
        endpoint: closedUrl,
        manifestHash: fixtureManifestHash(),
      });
      await expectPluginError(
        closedTransport.enableServer('closed'),
        PLUGIN_ERROR.CONNECT_FAILED,
        ERROR.MODEL_REQUEST_FAILED,
      );
    } finally {
      await cleanupTransport(closedTransport);
    }

    await expectPluginError(
      transport.registerServer({
        ...fixtureSpec('crash-start', { mode: 'crash-on-start' }),
        enabled: true,
      }),
      PLUGIN_ERROR.CONNECT_FAILED,
      ERROR.MODEL_REQUEST_FAILED,
    );
    assert.equal(
      transport.listServers().some((view) => view.id === 'crash-start'),
      false,
    );

    await expectPluginError(
      transport.registerServer({
        id: 'bad-http',
        version: '1.0.0',
        transport: 'https',
        endpoint: 'http://127.0.0.1:9/mcp',
        manifestHash: fixtureManifestHash(),
      }),
      PLUGIN_ERROR.INVALID_SPEC,
      ERROR.CONTRACT_VALIDATION_FAILED,
    );
    await expectPluginError(
      transport.registerServer({
        id: 'both-transports',
        version: '1.0.0',
        transport: 'stdio',
        exeAndArgs: [process.execPath, FIXTURE_PATH],
        endpoint: 'https://127.0.0.1:9/mcp',
        manifestHash: fixtureManifestHash(),
      }),
      PLUGIN_ERROR.INVALID_SPEC,
      ERROR.CONTRACT_VALIDATION_FAILED,
    );

    /* --------------------------------------------------------- handshake timeout */
    const hangTransport = new McpTransport({
      registry: new ToolRegistry(),
      clock,
      handshakeTimeoutMs: 120,
    });
    try {
      await hangTransport.registerServer({
        ...fixtureSpec('hang', { mode: 'hang' }),
      });
      const startedAt = Date.now();
      await expectPluginError(
        hangTransport.enableServer('hang'),
        PLUGIN_ERROR.HANDSHAKE_TIMEOUT,
        ERROR.MODEL_TIMEOUT,
      );
      assert.ok(Date.now() - startedAt < 1500, 'handshake timeout must be enforced promptly');
    } finally {
      await cleanupTransport(hangTransport);
    }

    /* ------------------------------------------ version, duplicate and bad schema */
    const mismatchTransport = new McpTransport({ registry: new ToolRegistry(), clock });
    try {
      await mismatchTransport.registerServer(
        fixtureSpec('mismatch', { version: '1.0.0', serverVersion: '2.0.0' }),
      );
      await expectPluginError(
        mismatchTransport.enableServer('mismatch'),
        PLUGIN_ERROR.VERSION_MISMATCH,
        ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
      );
    } finally {
      await cleanupTransport(mismatchTransport);
    }

    await expectPluginError(
      transport.registerServer(fixtureSpec('local')),
      PLUGIN_ERROR.DUPLICATE_SERVER,
      ERROR.CONTRACT_PARAM_INVALID,
    );

    const badCatalogTransport = new McpTransport({
      registry: (() => {
        const collisionRegistry = new ToolRegistry();
        collisionRegistry.registerBuiltin({
          name: pluginToolName('collide', 'echo'),
          description: 'Pre-existing tool that must not be shadowed.',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          risk: 'readOnly',
        });
        return collisionRegistry;
      })(),
      clock,
    });
    try {
      await badCatalogTransport.registerServer(fixtureSpec('bad-schema', { mode: 'bad-schema' }));
      await expectPluginError(
        badCatalogTransport.enableServer('bad-schema'),
        PLUGIN_ERROR.INVALID_TOOL,
        ERROR.CONTRACT_VALIDATION_FAILED,
      );
      await badCatalogTransport.registerServer(fixtureSpec('too-many', { mode: 'too-many-tools' }));
      await expectPluginError(
        badCatalogTransport.enableServer('too-many'),
        PLUGIN_ERROR.TOOL_LIMIT_EXCEEDED,
        ERROR.CONTRACT_VALIDATION_FAILED,
      );
      await badCatalogTransport.registerServer(
        fixtureSpec('duplicates', { mode: 'duplicate-tool' }),
      );
      await expectPluginError(
        badCatalogTransport.enableServer('duplicates'),
        PLUGIN_ERROR.TOOL_COLLISION,
        ERROR.MODEL_TOOL_NOT_ALLOWED,
      );
      await badCatalogTransport.registerServer(fixtureSpec('collide'));
      await expectPluginError(
        badCatalogTransport.enableServer('collide'),
        PLUGIN_ERROR.TOOL_COLLISION,
        ERROR.MODEL_TOOL_NOT_ALLOWED,
      );
    } finally {
      await cleanupTransport(badCatalogTransport);
    }

    /* ------------------------------------------ manifest change invalidates approval */
    const catalogFile = path.join(tempRoot, 'catalog.json');
    await writeFile(catalogFile, JSON.stringify(fixtureCatalog()), 'utf8');
    await transport.registerServer(
      fixtureSpec('changing', { catalogFile, manifestHash: fixtureManifestHash() }),
      [catalogFile],
    );
    assert.equal((await transport.enableServer('changing')).state, 'connected');
    assert.equal(registry.get(pluginToolName('changing', 'echo'))?.source, 'plugin');

    const changedCatalog: PluginToolCatalogEntry[] = [
      ...fixtureCatalog(),
      {
        toolId: 'extra',
        description: 'Added after approval.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ];
    await writeFile(catalogFile, JSON.stringify(changedCatalog), 'utf8');
    await expectPluginError(
      transport.listTools('changing'),
      PLUGIN_ERROR.MANIFEST_MISMATCH,
      ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.equal(transport.getServerView('changing')?.state, 'failed');
    assert.equal(transport.getServerView('changing')?.enabled, false);
    assert.equal(
      registry.list().some((tool) => tool.descriptor.name.startsWith('mcp.changing.')),
      false,
    );
    await expectPluginError(
      transport.enableServer('changing'),
      PLUGIN_ERROR.MANIFEST_MISMATCH,
      ERROR.CONTRACT_VALIDATION_FAILED,
    );
    assert.equal(transport.pendingCalls, 0);

    /* ---------------------------------------------- delete is invisible after restart */
    await transport.removeServer('changing');
    assert.equal(
      transport.listServers().some((view) => view.id === 'changing'),
      false,
    );
    assert.equal(
      registry.list().some((tool) => tool.descriptor.name.startsWith('mcp.changing.')),
      false,
    );
    await expectPluginError(
      transport.enableServer('changing'),
      PLUGIN_ERROR.UNKNOWN_SERVER,
      ERROR.CONTRACT_PARAM_INVALID,
    );
    const restarted = new McpTransport({ registry: new ToolRegistry(), clock });
    assert.deepEqual(restarted.listServers(), []);
    await expectPluginError(
      restarted.enableServer('changing'),
      PLUGIN_ERROR.UNKNOWN_SERVER,
      ERROR.CONTRACT_PARAM_INVALID,
    );

    // A late close from the deleted record must not affect a re-registered id.
    await transport.registerServer(fixtureSpec('changing'));
    const reRegistered = transport.getServerView('changing');
    assert.equal(reRegistered?.state, 'disabled');
    await transport.removeServer('changing');
  } finally {
    await cleanupTransport(transport);
    for (const fixture of httpsFixtures) {
      await fixture.close();
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('stdio accepts only a server-specific read grant; paths in argv and tool calls grant nothing', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'capy-mcp-inputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = path.join(root, 'allowed.txt');
  const other = path.join(root, 'other.txt');
  await writeFile(input, 'explicit input');
  await writeFile(other, 'private');
  const transport = new McpTransport({
    registry: new ToolRegistry(),
    credentials: { resolve: async () => 'scoped-marker' },
  });
  t.after(() => cleanupTransport(transport));
  const spec = fixtureSpec('reader');
  const before = await transport.registerServer(
    {
      ...spec,
      exeAndArgs: [...spec.exeAndArgs, '--', other],
      credentialRef: 'reader-only',
    },
    [input],
  );
  assert.equal(before.sandbox, undefined);
  const view = await transport.enableServer('reader');
  assert.equal(
    view.sandbox,
    process.platform === 'linux' && process.arch === 'x64' ? 'linux_landlock_seccomp' : undefined,
  );
  const call = (id: string, tool: string, args: Record<string, string>) =>
    transport.callTool({
      toolName: pluginToolName(id, tool),
      arguments: args,
      principal: { runId: 'run-local', agentId: 'agent-local' },
      stepId: 'step-1',
      scopeRev: 0,
      authorization: makeAuthorizer(),
    });
  assert.deepEqual((await call('reader', 'readText', { path: input })).content, [
    { type: 'text', text: 'explicit input' },
  ]);
  assert.equal((await call('reader', 'readText', { path: other })).isError, true);
  assert.deepEqual((await call('reader', 'credential', {})).content, [
    { type: 'text', text: 'scoped-marker' },
  ]);
  assert.equal((await transport.disableServer('reader')).sandbox, undefined);
  await transport.registerServer(fixtureSpec('peer', { enabled: true }));
  assert.equal((await call('peer', 'readText', { path: input })).isError, true);
  assert.deepEqual((await call('peer', 'credential', {})).content, [{ type: 'text', text: '' }]);
  await expectPluginError(
    transport.registerServer(fixtureSpec('directory', { enabled: true }), [root]),
    PLUGIN_ERROR.CONNECT_FAILED,
  );
  assert.equal(transport.getServerView('directory'), undefined);
});

for (const [description, installed, commonjs, browser, nodeFlags] of [
  ['a Node server that imports sibling modules', false, false],
  ['an installed Node package with a hoisted SDK', true, false],
  ['a CommonJS server with a regular expression before require', true, true],
  ['a Node server with a conditional browser-only import', false, false, true],
  ['a Node server after --no-warnings', false, false, false, () => ['--no-warnings']],
  ['a Node server after --', false, false, false, () => ['--']],
  [
    'a Node server after runtime options and --',
    false,
    false,
    false,
    (unreferenced: string) => [
      '--no-warnings',
      '--title',
      unreferenced,
      '--disable-warning=DEP0000',
      '--',
    ],
  ],
] as const) {
  test(`stdio runs ${description}`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'capy mcp modules-'));
    const transport = new McpTransport({
      registry: new ToolRegistry(),
      handshakeTimeoutMs: 2000,
    });
    t.after(async () => {
      await cleanupTransport(transport);
      await rm(root, { recursive: true, force: true });
    });
    const sdk = fileURLToPath(
      new URL('../../../', import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')),
    );
    const scope = path.join(root, 'node_modules', '@modelcontextprotocol');
    await mkdir(scope, { recursive: true });
    await symlink(sdk, path.join(scope, 'sdk'), 'junction');
    const pkg = installed ? path.join(root, 'node_modules', 'example-mcp') : root;
    const launchDir = installed ? path.join(pkg, 'dist') : pkg;
    await mkdir(launchDir, { recursive: true });
    await writeFile(
      path.join(pkg, 'package.json'),
      JSON.stringify({
        name: 'example-mcp',
        type: 'module',
        dependencies: { '@modelcontextprotocol/sdk': '*' },
      }),
    );

    const catalog = fixtureCatalog().filter(
      ({ toolId }) => toolId === 'echo' || toolId === 'readText',
    );
    const entry = path.join(launchDir, commonjs ? 'server.cjs' : 'server.mjs');
    const data = path.join(launchDir, 'data.json');
    const unusedModule = path.join(launchDir, 'unreferenced.mjs');
    const dependencyData = path.join(root, 'node_modules', 'unrelated.json');
    const runtimeArgs = nodeFlags?.(unusedModule) ?? [];
    const serverArgs = [data, unusedModule];
    if (browser) {
      await writeFile(
        path.join(launchDir, 'browser.js'),
        "import './unreferenced.mjs';\nexport const view = <main />;\n",
      );
    }
    const imports = commonjs
      ? `
const apostrophe = /'/g;
const { deepEqual } = require('node:assert/strict');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { callTool } = require('./tools.mjs');
`
      : `
import { deepEqual } from 'node:assert/strict';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callTool } from './tools.mjs';
`;
    await Promise.all([
      writeFile(
        entry,
        `${imports}
deepEqual(process.execArgv, ${JSON.stringify(runtimeArgs.filter((arg) => arg !== '--'))});
deepEqual(process.argv.slice(2), ${JSON.stringify(serverArgs)});
${browser ? "if (typeof window !== 'undefined') import('./browser.js');" : ''}
// import './unreferenced.mjs';
const server = new Server({ name: 'example-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ${JSON.stringify(
          catalog.map(({ toolId, ...tool }) => ({ name: toolId, ...tool })),
        )} }));
server.setRequestHandler(CallToolRequestSchema, ({ params }) => callTool(params));
${commonjs ? '' : 'await '}server.connect(new StdioServerTransport());
`,
      ),
      writeFile(
        path.join(launchDir, 'tools.mjs'),
        `
import { readFileSync } from 'node:fs';
import format from '${installed ? '../format.cjs' : './format.cjs'}';
export function callTool({ name, arguments: args }) {
  try {
    const text = name === 'echo' ? format(args.text) : readFileSync(args.path, 'utf8');
    return { content: [{ type: 'text', text }] };
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'unreadable' }] };
  }
}
`,
      ),
      writeFile(path.join(pkg, 'format.cjs'), `module.exports = text => 'module:' + text;`),
      writeFile(data, JSON.stringify({ text: 'not a runtime module' })),
      writeFile(unusedModule, `export const text = 'not used by the server';`),
      writeFile(dependencyData, JSON.stringify({ text: 'not a dependency' })),
    ]);
    await transport.registerServer({
      id: 'modules',
      version: '1.0.0',
      transport: 'stdio',
      exeAndArgs: [process.execPath, ...runtimeArgs, entry, ...serverArgs],
      manifestHash: fixtureManifestHash(catalog),
    });
    assert.equal((await transport.enableServer('modules')).state, 'connected');
    const call = (tool: string, args: Record<string, string>) =>
      transport.callTool({
        toolName: pluginToolName('modules', tool),
        arguments: args,
        principal: { runId: 'run-local', agentId: 'agent-local' },
        stepId: 'step-module',
        scopeRev: 0,
        authorization: makeAuthorizer(),
      });
    assert.deepEqual((await call('echo', { text: 'hello' })).content, [
      { type: 'text', text: 'module:hello' },
    ]);
    for (const file of [data, unusedModule, dependencyData]) {
      assert.equal((await call('readText', { path: file })).isError, true, file);
    }
  });
}

test('stdio grants no script input to Node eval or print modes', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'capy mcp eval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'argument.mjs');
  await writeFile(file, "export const text = 'not a server script';");
  const probe = `(() => {
    let readable;
    try {
      require('node:fs').readFileSync(process.argv[1], 'utf8');
      readable = true;
    } catch {
      readable = false;
    }
    return JSON.stringify([process.argv[1], readable]);
  })()`;
  const exec = promisify(execFile);
  for (const flag of ['-e', '--eval', '-p', '--print']) {
    const expression = flag === '-p' || flag === '--print' ? probe : `console.log(${probe})`;
    const { command, args, env } = sandboxStdio(
      process.execPath,
      ['--no-warnings', flag, `${expression}\n// source.mjs`, '--', file],
      [],
      undefined,
    );
    const { stdout } = await exec(command, args, { env, timeout: 2000 });
    assert.deepEqual(JSON.parse(stdout), [file, false], flag);
  }
});

test('plugin credentials are injected only into their own server scope', async () => {
  const fixture = await startHttpsFixture({ version: '1.0.0' });
  const registry = new ToolRegistry();
  const credentials: PluginCredentialProvider = {
    resolve: async ({ serverId }) => (serverId === 'scoped-a' ? 'secret-a' : 'secret-b'),
  };
  const transport = new McpTransport({
    registry,
    credentials,
    clock: { now: () => T0 },
    fetch: insecureHttpsFetch(),
    handshakeTimeoutMs: 2000,
    callTimeoutMs: 1500,
  });
  try {
    const hash = fixtureManifestHash();
    await transport.registerServer({
      id: 'scoped-a',
      version: '1.0.0',
      transport: 'https',
      endpoint: fixture.url,
      credentialRef: 'ref-a',
      manifestHash: hash,
    });
    await transport.registerServer({
      id: 'scoped-b',
      version: '1.0.0',
      transport: 'https',
      endpoint: fixture.url,
      manifestHash: hash,
    });
    await transport.enableServer('scoped-a');
    await transport.enableServer('scoped-b');

    const call = (id: string) =>
      transport.callTool({
        toolName: pluginToolName(id, 'credential'),
        arguments: {},
        principal: { runId: `run-${id}`, agentId: `agent-${id}` },
        stepId: 'step-1',
        scopeRev: 0,
        authorization: makeAuthorizer(),
      });
    const a = await call('scoped-a');
    const b = await call('scoped-b');
    assert.deepEqual(a.content, [{ type: 'text', text: 'Bearer secret-a' }]);
    assert.deepEqual(b.content, [{ type: 'text', text: '' }]);
    assert.equal(fixture.authHeaders.includes('Bearer secret-a'), true);
    assert.equal(fixture.authHeaders.includes(undefined), true);
    assert.equal(
      JSON.stringify(transport.listServers()).includes('secret-a'),
      false,
      'views never expose secrets',
    );
  } finally {
    await cleanupTransport(transport);
    await fixture.close();
  }
});
