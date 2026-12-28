import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  MCP_MAX_SCHEMA_BYTES,
  PLUGIN_ERROR,
  persistedPluginServersSchema,
  pluginToolDescriptorSchema,
  pluginToolName,
  serverSpecSchema,
  serverViewSchema,
} from '../../src/contracts/plugin.js';
import {
  computeToolManifestHash,
  normalizePluginToolCatalog,
  pluginToolRisk,
  ToolRegistry,
  validateJsonValue,
  validateToolSchema,
} from '../../src/core/loop/tool-registry.js';

const MANIFEST_HASH = 'a'.repeat(64);

test('a remote or disconnected server cannot claim a local sandbox', () => {
  const local = {
    id: 'probe',
    version: '1',
    transport: 'stdio',
    enabled: true,
    state: 'connected',
    manifestHash: MANIFEST_HASH,
    credentialConfigured: false,
    toolCount: 0,
    tools: [],
    effects: [],
    sandbox: 'linux_landlock_seccomp',
  };
  assert.ok(serverViewSchema.safeParse(local).success);
  for (const change of [
    { transport: 'https' },
    { enabled: false },
    { state: 'failed' },
    { state: 'connecting' },
  ]) {
    assert.equal(serverViewSchema.safeParse({ ...local, ...change }).success, false);
  }
});

function specInput(overrides: Record<string, unknown> = {}) {
  return {
    id: 'local',
    version: '1.0.0',
    transport: 'stdio',
    exeAndArgs: ['node', 'server.js'],
    manifestHash: MANIFEST_HASH,
    ...overrides,
  };
}

function expectDetail(action: () => unknown, detail: string): CapyAgentError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CapyAgentError, `expected CapyAgentError, got ${String(caught)}`);
  assert.equal(caught.detail, detail);
  return caught;
}

test('serverSpecSchema defaults disabled, enforces transport exclusivity and HTTPS endpoints', () => {
  const parsed = serverSpecSchema.safeParse(specInput());
  assert.equal(parsed.success, true);
  if (parsed.success) assert.equal(parsed.data.enabled, false);

  assert.equal(
    serverSpecSchema.safeParse(
      specInput({ transport: 'https', endpoint: 'https://example.com/mcp', exeAndArgs: undefined }),
    ).success,
    true,
  );
  assert.equal(
    serverSpecSchema.safeParse(
      specInput({ transport: 'https', endpoint: 'https://example.com/mcp' }),
    ).success,
    false,
    'stdio and https fields are mutually exclusive',
  );
  assert.equal(
    serverSpecSchema.safeParse(specInput({ transport: 'https', exeAndArgs: undefined })).success,
    false,
    'https requires endpoint',
  );
  assert.equal(
    serverSpecSchema.safeParse(
      specInput({ transport: 'https', exeAndArgs: undefined, endpoint: 'http://example.com/mcp' }),
    ).success,
    false,
    'plain HTTP is rejected',
  );
  assert.equal(
    serverSpecSchema.safeParse(
      specInput({
        transport: 'https',
        exeAndArgs: undefined,
        endpoint: 'https://user:pass@example.com/mcp',
      }),
    ).success,
    false,
    'embedded endpoint credentials are rejected',
  );
  assert.equal(
    serverSpecSchema.safeParse(specInput({ id: 'Bad.Id' })).success,
    false,
    'server ids are lowercase and dot-free',
  );

  const duplicated = persistedPluginServersSchema.safeParse({
    schemaVersion: 1,
    servers: [serverSpecSchema.parse(specInput()), serverSpecSchema.parse(specInput())],
  });
  assert.equal(duplicated.success, false);
});

test('tool names map to mcp.<serverId>.<toolId> and descriptors enforce the mapping', () => {
  assert.equal(pluginToolName('local', 'echo'), 'mcp.local.echo');
  const parsed = pluginToolDescriptorSchema.safeParse({
    serverId: 'local',
    toolId: 'echo',
    name: 'mcp.local.echo',
    version: '1.0.0',
    manifestHash: MANIFEST_HASH,
    description: 'Echo',
    inputSchema: { type: 'object', properties: {} },
  });
  assert.equal(parsed.success, true);
  assert.equal(
    pluginToolDescriptorSchema.safeParse({
      serverId: 'local',
      toolId: 'echo',
      name: 'echo',
      version: '1.0.0',
      manifestHash: MANIFEST_HASH,
      description: 'Echo',
      inputSchema: { type: 'object', properties: {} },
    }).success,
    false,
  );
});

test('manifest hash is stable across order and changes with schema, description or annotations', () => {
  const first = normalizePluginToolCatalog('local', [
    {
      name: 'echo',
      description: 'Echo text.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    {
      name: 'add',
      description: 'Add numbers.',
      inputSchema: { type: 'object', properties: { a: { type: 'number' } } },
    },
  ]);
  const reordered = normalizePluginToolCatalog('local', [
    {
      name: 'add',
      description: 'Add numbers.',
      inputSchema: { type: 'object', properties: { a: { type: 'number' } } },
    },
    {
      name: 'echo',
      description: 'Echo text.',
      inputSchema: {
        properties: { text: { type: 'string' } },
        required: ['text'],
        type: 'object',
      },
      annotations: { readOnlyHint: true },
    },
  ]);
  const hashA = computeToolManifestHash(first);
  const hashB = computeToolManifestHash(reordered);
  assert.match(hashA, /^[0-9a-f]{64}$/u);
  assert.notEqual(hashA, hashB);
  assert.equal(computeToolManifestHash([...first].reverse()), hashA);

  const changedDescription = first.map((entry, index) =>
    index === 0 ? { ...entry, description: 'Changed.' } : entry,
  );
  assert.notEqual(computeToolManifestHash(changedDescription), hashA);

  const readOnlyEntry = normalizePluginToolCatalog('local', [
    {
      name: 'echo',
      description: 'Echo text.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  ]);
  assert.equal(pluginToolRisk(readOnlyEntry[0]?.annotations), 'reversible');
  assert.equal(
    pluginToolRisk({ destructiveHint: true }),
    'irreversible',
    'destructive hint raises the floor but never lowers it',
  );
});

test('catalog normalization rejects duplicate ids, bad names, invalid and oversized schemas', () => {
  expectDetail(
    () =>
      normalizePluginToolCatalog('local', [
        { name: 'echo', inputSchema: { type: 'object' } },
        { name: 'echo', inputSchema: { type: 'object' } },
      ]),
    PLUGIN_ERROR.TOOL_COLLISION,
  );
  expectDetail(
    () =>
      normalizePluginToolCatalog('local', [{ name: 'bad.name', inputSchema: { type: 'object' } }]),
    PLUGIN_ERROR.INVALID_TOOL,
  );
  expectDetail(
    () => normalizePluginToolCatalog('local', [{ name: 'echo', inputSchema: { type: 'string' } }]),
    PLUGIN_ERROR.INVALID_TOOL,
  );
  expectDetail(
    () =>
      normalizePluginToolCatalog('local', [
        {
          name: 'ref',
          inputSchema: { type: 'object', properties: { x: { $ref: '#/definitions/x' } } },
        },
      ]),
    PLUGIN_ERROR.INVALID_TOOL,
  );
  expectDetail(
    () =>
      normalizePluginToolCatalog('local', [
        {
          name: 'bad-type',
          inputSchema: { type: 'object', properties: { x: { type: 'not-a-type' } } },
        },
      ]),
    PLUGIN_ERROR.INVALID_TOOL,
  );
  expectDetail(
    () =>
      normalizePluginToolCatalog('local', [
        {
          name: 'huge',
          inputSchema: { type: 'object', description: 'x'.repeat(MCP_MAX_SCHEMA_BYTES + 1) },
        },
      ]),
    PLUGIN_ERROR.INVALID_TOOL,
  );
  expectDetail(
    () =>
      normalizePluginToolCatalog(
        'local',
        Array.from({ length: 129 }, (_, index) => ({
          name: `tool${index}`,
          inputSchema: { type: 'object', properties: {} },
        })),
      ),
    PLUGIN_ERROR.TOOL_LIMIT_EXCEEDED,
  );
});

test('argument validation enforces required properties, types, bounds and additionalProperties', () => {
  const schema = {
    type: 'object',
    properties: {
      text: { type: 'string', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' },
      count: { type: 'integer', minimum: 1, maximum: 3 },
      flag: { type: 'boolean' },
      mode: { enum: ['a', 'b'] },
      nested: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    required: ['text', 'count'],
    additionalProperties: false,
  };
  assert.equal(validateToolSchema(schema), undefined);
  assert.equal(validateJsonValue(schema, { text: 'abc', count: 2 }), undefined);
  assert.equal(validateJsonValue(schema, { text: 'abc', count: 2, mode: 'b' }), undefined);
  assert.match(validateJsonValue(schema, { text: 'abc' }) ?? '', /count.*missing/u);
  assert.match(validateJsonValue(schema, { text: 'ABCDE', count: 2 }) ?? '', /pattern/u);
  assert.match(
    validateJsonValue(schema, { text: 'ab', count: 2, extra: true }) ?? '',
    /additional/u,
  );
  assert.match(validateJsonValue(schema, { text: 'ab', count: 9 }) ?? '', /maximum/u);
  assert.match(validateJsonValue(schema, { text: 'ab', count: 2, flag: 'yes' }) ?? '', /boolean/u);
  assert.match(validateJsonValue(schema, { text: 'ab', count: 2, mode: 'c' }) ?? '', /enum/u);
  assert.match(
    validateJsonValue(schema, { text: 'ab', count: 2, nested: { id: 1 } }) ?? '',
    /nested\.id/u,
  );
  assert.equal(
    validateJsonValue(
      { type: 'object', properties: { a: { anyOf: [{ type: 'string' }, { type: 'integer' }] } } },
      { a: 3 },
    ),
    undefined,
  );
  assert.match(
    validateToolSchema({ type: 'object', properties: { x: { type: 'bogus' } } }) ?? '',
    /unknown JSON type/u,
  );
  assert.match(validateToolSchema({ type: 'object', required: ['a', 'a'] }) ?? '', /duplicate/u);
});

test('ToolRegistry rejects shadows, maps risk and builds exact pluginCall effects', () => {
  const registry = new ToolRegistry();
  registry.registerBuiltin({
    name: 'readFile',
    description: 'Builtin file read.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    risk: 'readOnly',
  });
  const entries = normalizePluginToolCatalog('local', [
    {
      name: 'echo',
      description: 'Echo text.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
  ]);
  const descriptors = registry.registerPluginCatalog({
    serverId: 'local',
    version: '1.0.0',
    manifestHash: computeToolManifestHash(entries),
    rawTools: [
      {
        name: 'echo',
        description: 'Echo text.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      },
    ],
  });
  assert.equal(descriptors[0]?.name, 'mcp.local.echo');
  assert.equal(registry.list().length, 2);
  expectDetail(
    () =>
      registry.registerPluginCatalog({
        serverId: 'local',
        version: '1.0.0',
        manifestHash: computeToolManifestHash(entries),
        rawTools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }],
      }),
    PLUGIN_ERROR.DUPLICATE_SERVER,
  );
  expectDetail(() => registry.validateCall('mcp.unknown.echo', {}), 'unknown_tool');
  expectDetail(
    () => registry.validateCall('mcp.local.echo', { text: 1 }),
    PLUGIN_ERROR.INVALID_ARGUMENTS,
  );
  const effect = registry.buildPluginEffect({
    toolName: 'mcp.local.echo',
    args: { text: 'hi' },
    runId: 'run-1',
    agentId: 'agent-1',
    stepId: 'step-1',
    scopeRev: 4,
    now: Date.UTC(2026, 0, 1),
    effectId: 'eff-plugin-1',
  });
  assert.equal(effect.kind, 'pluginCall');
  assert.equal(effect.resource, 'mcp.local.echo');
  assert.equal(effect.pluginId, 'local');
  assert.equal(effect.pluginVersion, '1.0.0');
  assert.equal(effect.risk, 'reversible');
  assert.equal(effect.scopeRev, 4);
  assert.equal(effect.id, 'eff-plugin-1');
  assert.equal(effect.target, 'echo');
  assert.match(effect.normalizedArgsHash, /^[0-9a-f]{64}$/u);
  assert.equal(effect.expiresAt, new Date(Date.UTC(2026, 0, 1) + 60_000).toISOString());

  expectDetail(
    () =>
      registry.buildPluginEffect({
        toolName: 'readFile',
        args: { path: '/tmp/a' },
        runId: 'run-1',
        agentId: 'agent-1',
        stepId: 'step-1',
        scopeRev: 4,
        now: Date.UTC(2026, 0, 1),
      }),
    PLUGIN_ERROR.INVALID_TOOL,
  );

  const shadowRegistry = new ToolRegistry();
  shadowRegistry.registerBuiltin({
    name: 'mcp.local.echo',
    description: 'Reserved mapped name.',
    inputSchema: { type: 'object', properties: {} },
    risk: 'readOnly',
  });
  expectDetail(
    () =>
      shadowRegistry.registerPluginCatalog({
        serverId: 'local',
        version: '1.0.0',
        manifestHash: computeToolManifestHash(entries),
        rawTools: [
          {
            name: 'echo',
            description: 'Echo text.',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
          },
        ],
      }),
    PLUGIN_ERROR.TOOL_COLLISION,
  );

  const entriesWithoutEcho = normalizePluginToolCatalog('local', [
    {
      name: 'other',
      description: 'Other.',
      inputSchema: { type: 'object', properties: {} },
    },
  ]);
  const unregisterRegistry = new ToolRegistry();
  unregisterRegistry.registerPluginCatalog({
    serverId: 'local',
    version: '1.0.0',
    manifestHash: computeToolManifestHash(entriesWithoutEcho),
    rawTools: [
      { name: 'other', description: 'Other.', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  assert.equal(unregisterRegistry.unregisterPluginServer('local'), 1);
  assert.equal(unregisterRegistry.get('mcp.local.other'), undefined);
  assert.equal(unregisterRegistry.unregisterPluginServer('local'), 0);
});
