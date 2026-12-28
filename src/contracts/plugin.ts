import { z } from 'zod';
import { contentHashSchema, sideEffectLevelSchema } from './common.js';

/**
 * MCP server / plugin contracts (0.2.0, T21).
 *
 * A plugin is declared data first: the spec pins the transport, version and
 * approved tool manifest hash. Registration alone never starts a process or
 * opens a network connection; only an enabled server with a matching manifest
 * gets a live catalog. Credentials are referenced by an opaque `credentialRef`
 * and injected per server scope by the host; the secret never appears in a
 * spec, view, error or log.
 */

/** Handshake ceiling for initialize/list startup (10 s). */
export const MCP_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Per tool call ceiling. */
export const MCP_CALL_TIMEOUT_MS = 30_000;
/** Maximum tools exposed by one server; larger catalogs are rejected. */
export const MCP_MAX_TOOLS = 128;
export const MCP_MAX_TOOL_ID_CHARS = 64;
export const MCP_MAX_TOOL_NAME_CHARS = 160;
export const MCP_MAX_TOOL_DESCRIPTION_CHARS = 2000;
/** Maximum serialized JSON-Schema bytes for a single tool input schema. */
export const MCP_MAX_SCHEMA_BYTES = 64 * 1024;
/** Maximum serialized call-arguments size. */
export const MCP_MAX_ARGS_BYTES = 256 * 1024;
/** Maximum serialized tool-result content size. */
export const MCP_MAX_RESULT_BYTES = 1024 * 1024;

export const PLUGIN_TOOL_PREFIX = 'mcp';
export const PLUGIN_EFFECT_KIND = 'pluginCall';

/** Stable, non-secret plugin failure details used for control flow and UI. */
export const PLUGIN_ERROR = {
  INVALID_SPEC: 'plugin_invalid_spec',
  DUPLICATE_SERVER: 'plugin_duplicate_server',
  UNKNOWN_SERVER: 'plugin_unknown_server',
  DISABLED: 'plugin_disabled',
  NOT_CONNECTED: 'plugin_not_connected',
  CONNECT_FAILED: 'plugin_connect_failed',
  CREDENTIAL_FAILED: 'plugin_credential_failed',
  HANDSHAKE_TIMEOUT: 'plugin_handshake_timeout',
  VERSION_MISMATCH: 'plugin_version_mismatch',
  MANIFEST_MISMATCH: 'plugin_manifest_mismatch',
  INVALID_TOOL: 'plugin_invalid_tool',
  TOOL_LIMIT_EXCEEDED: 'plugin_tool_limit_exceeded',
  TOOL_COLLISION: 'plugin_tool_collision',
  INVALID_ARGUMENTS: 'plugin_invalid_arguments',
  RESULT_INVALID: 'plugin_result_invalid',
  RESULT_TOO_LARGE: 'plugin_result_too_large',
  PERMISSION_REQUIRED: 'plugin_permission_required',
  PERMISSION_DENIED: 'plugin_permission_denied',
  DISCONNECTED: 'plugin_disconnected',
  CALL_TIMEOUT: 'plugin_call_timeout',
  CALL_ABORTED: 'plugin_call_aborted',
  MANIFEST_NOT_REVIEWED: 'plugin_manifest_not_reviewed',
  MANIFEST_OVER_CEILING: 'plugin_manifest_over_ceiling',
  DESTINATION_UNREVIEWED: 'plugin_destination_unreviewed',
  UNKNOWN_EFFECT: 'plugin_effect_unknown',
  HOOK_DENIED: 'plugin_hook_denied',
  HOOK_FAILED: 'plugin_hook_failed',
  HOOK_TIMEOUT: 'plugin_hook_timeout',
  HOOK_INVALID_RESULT: 'plugin_hook_invalid_result',
  HOOK_RECURSION: 'plugin_hook_recursion',
  ISOLATED: 'plugin_isolated',
} as const;

export type PluginErrorDetail = (typeof PLUGIN_ERROR)[keyof typeof PLUGIN_ERROR];

export const pluginServerIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/u, 'expected a lowercase server id without dots or spaces');
export type PluginServerId = z.infer<typeof pluginServerIdSchema>;

/** Tool ids are mapped into `mcp.<serverId>.<toolId>`; dots are reserved. */
export const pluginToolIdSchema = z
  .string()
  .min(1)
  .max(MCP_MAX_TOOL_ID_CHARS)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u, 'expected a tool id without dots or spaces');
export type PluginToolId = z.infer<typeof pluginToolIdSchema>;

export const pluginVersionSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value.trim() === value && !/[\s\p{Cc}]/u.test(value), {
    message: 'expected a non-empty version without whitespace or control characters',
  });
export type PluginVersion = z.infer<typeof pluginVersionSchema>;

const httpsEndpointSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          url.protocol === 'https:' &&
          url.hostname.length > 0 &&
          url.username === '' &&
          url.password === ''
        );
      } catch {
        return false;
      }
    },
    { message: 'expected an https:// endpoint without embedded credentials' },
  );

export const serverTransportSchema = z.enum(['stdio', 'https']);
export type ServerTransport = z.infer<typeof serverTransportSchema>;

/**
 * Declarative MCP server spec. `enabled` defaults to false so a newly
 * registered server neither spawns a child nor opens a connection until the
 * user explicitly enables it and its manifest hash matches the live catalog.
 */
export const serverSpecSchema = z
  .strictObject({
    id: pluginServerIdSchema,
    version: pluginVersionSchema,
    transport: serverTransportSchema,
    exeAndArgs: z.array(z.string().min(1).max(4096)).min(1).max(64).optional(),
    endpoint: httpsEndpointSchema.optional(),
    credentialRef: z.string().min(1).max(256).optional(),
    manifestHash: contentHashSchema,
    enabled: z.boolean().default(false),
  })
  .refine(
    (spec) =>
      spec.transport === 'stdio'
        ? spec.exeAndArgs !== undefined && spec.endpoint === undefined
        : spec.endpoint !== undefined && spec.exeAndArgs === undefined,
    {
      message:
        'stdio requires exeAndArgs and forbids endpoint; https requires endpoint and forbids exeAndArgs',
    },
  );

export type ServerSpec = z.output<typeof serverSpecSchema>;
/** Accepted registration shape; `enabled` may be omitted (defaults to false). */
export type ServerSpecInput = z.input<typeof serverSpecSchema>;

/** Strict persisted plugin server list envelope (schemaVersion 1). */
export const persistedPluginServersSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    servers: z.array(serverSpecSchema),
  })
  .refine((doc) => new Set(doc.servers.map((server) => server.id)).size === doc.servers.length, {
    message: 'duplicate server ids',
  });
export type PersistedPluginServers = z.infer<typeof persistedPluginServersSchema>;

export const pluginServerStateSchema = z.enum(['disabled', 'connecting', 'connected', 'failed']);
export type PluginServerState = z.infer<typeof pluginServerStateSchema>;

export const pluginServerEffectSchema = z.strictObject({
  kind: z.enum(['spawnProcess', 'networkConnect', 'injectCredential']),
  target: z.string().min(1),
  description: z.string().min(1),
});
export type PluginServerEffect = z.infer<typeof pluginServerEffectSchema>;

export const pluginServerEffectListSchema = z.array(pluginServerEffectSchema);

export const mcpToolAnnotationsSchema = z.strictObject({
  title: z.string().max(200).optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});
export type McpToolAnnotations = z.infer<typeof mcpToolAnnotationsSchema>;

export function pluginToolName(serverId: string, toolId: string): string {
  return `${PLUGIN_TOOL_PREFIX}.${serverId}.${toolId}`;
}

export const pluginToolDescriptorSchema = z
  .strictObject({
    serverId: pluginServerIdSchema,
    toolId: pluginToolIdSchema,
    name: z.string().min(1).max(MCP_MAX_TOOL_NAME_CHARS),
    version: pluginVersionSchema,
    manifestHash: contentHashSchema,
    description: z.string().max(MCP_MAX_TOOL_DESCRIPTION_CHARS),
    inputSchema: z.record(z.string(), z.unknown()),
    annotations: mcpToolAnnotationsSchema.optional(),
  })
  .refine((tool) => tool.name === pluginToolName(tool.serverId, tool.toolId), {
    message: 'tool name must equal mcp.<serverId>.<toolId>',
  });
export type PluginToolDescriptor = z.infer<typeof pluginToolDescriptorSchema>;

export const pluginToolSummarySchema = z.strictObject({
  serverId: pluginServerIdSchema,
  toolId: pluginToolIdSchema,
  name: z.string().min(1).max(MCP_MAX_TOOL_NAME_CHARS),
  version: pluginVersionSchema,
  description: z.string().max(MCP_MAX_TOOL_DESCRIPTION_CHARS),
  risk: sideEffectLevelSchema,
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
});
export type PluginToolSummary = z.infer<typeof pluginToolSummarySchema>;

export const pluginToolContentSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'),
    mimeType: z.string().min(1),
    data: z.string(),
  }),
  z.strictObject({
    type: z.literal('resource'),
    uri: z.string().min(1),
    mimeType: z.string().min(1).optional(),
    text: z.string().optional(),
    blob: z.string().optional(),
  }),
]);
export type PluginToolContent = z.infer<typeof pluginToolContentSchema>;

export const pluginToolCallResultSchema = z.strictObject({
  toolName: z.string().min(1),
  isError: z.boolean(),
  content: z.array(pluginToolContentSchema),
  truncated: z.boolean(),
});
export type PluginToolCallResult = z.infer<typeof pluginToolCallResultSchema>;

export const pluginErrorViewSchema = z.strictObject({
  code: z.string().min(1),
  detail: z.string().min(1).optional(),
  message: z.string().min(1),
});
export type PluginErrorView = z.infer<typeof pluginErrorViewSchema>;

/**
 * Safe view returned to the UI/IPC layer. It contains per-server effects and
 * tool summaries, never a credential value or resolved environment.
 */
export const serverViewSchema = z
  .strictObject({
    id: pluginServerIdSchema,
    version: pluginVersionSchema,
    transport: serverTransportSchema,
    enabled: z.boolean(),
    state: pluginServerStateSchema,
    sandbox: z.literal('linux_landlock_seccomp').optional(),
    manifestHash: contentHashSchema,
    credentialConfigured: z.boolean(),
    toolCount: z.number().int().nonnegative(),
    tools: z.array(pluginToolSummarySchema),
    effects: pluginServerEffectListSchema,
    lastError: pluginErrorViewSchema.optional(),
  })
  .refine(
    (view) =>
      !view.sandbox || (view.enabled && view.state === 'connected' && view.transport === 'stdio'),
    {
      message: 'only a connected stdio process can have a local sandbox',
    },
  )
  .refine((view) => view.toolCount === view.tools.length, {
    message: 'toolCount must equal tools.length',
  });
export type ServerView = z.infer<typeof serverViewSchema>;

/** Minimal request bodies for the future `capyagent:plugin:*` IPC channels. */
export const pluginServerRefSchema = z.strictObject({ serverId: pluginServerIdSchema });
export type PluginServerRef = z.infer<typeof pluginServerRefSchema>;

export const pluginListRequestSchema = z.strictObject({});
export type PluginListRequest = z.infer<typeof pluginListRequestSchema>;

/** Disclosure lookup: whole server, or one tool of that server. */
export const pluginDisclosureRequestSchema = z.strictObject({
  serverId: pluginServerIdSchema,
  toolId: pluginToolIdSchema.optional(),
});
export type PluginDisclosureRequest = z.infer<typeof pluginDisclosureRequestSchema>;

const pluginDisclosureBase = {
  serverId: pluginServerIdSchema,
  version: pluginVersionSchema,
  manifestHash: contentHashSchema,
  reviewedBy: z.string().min(1).max(128),
  reviewedAt: z.iso.datetime(),
  dataDestinations: z.array(z.string().min(1).max(300)).max(16),
  possiblePowers: z.array(z.string().min(1).max(300)).max(16),
  serverEffects: z.array(z.string().min(1).max(300)).max(8),
  effectCeilings: z
    .array(
      z.strictObject({
        capability: z.string().min(1).max(64),
        maxRisk: sideEffectLevelSchema,
        description: z.string().min(1).max(300),
        dataDestination: z.string().min(1).max(300).optional(),
      }),
    )
    .max(32),
  enforcement: z.enum(['manifest_declaration_not_os_sandbox', 'linux_landlock_seccomp']),
  sandboxEnforced: z.boolean(),
  note: z.string().min(1).max(500),
} as const;

// The same invariant applies to both the server listing and the per-tool approval.
const consistentEnforcement = ({
  sandboxEnforced,
  enforcement,
}: {
  sandboxEnforced: boolean;
  enforcement: string;
}) => sandboxEnforced === (enforcement === 'linux_landlock_seccomp');

export const pluginServerDisclosureSchema = z
  .strictObject({
    ...pluginDisclosureBase,
    tools: z
      .array(
        z.strictObject({
          toolId: pluginToolIdSchema,
          toolName: z.string().min(1).max(MCP_MAX_TOOL_NAME_CHARS),
          declaredEffects: z
            .array(
              z.strictObject({
                capability: z.string().min(1).max(64),
                risk: sideEffectLevelSchema,
                dataDestination: z.string().min(1).max(300).optional(),
              }),
            )
            .max(32),
          requiredRisk: sideEffectLevelSchema,
          unknownEffect: z.boolean(),
        }),
      )
      .max(MCP_MAX_TOOLS),
  })
  .refine(consistentEnforcement);
export type PluginServerDisclosure = z.infer<typeof pluginServerDisclosureSchema>;

export const pluginDisclosureSchema = z
  .strictObject({
    ...pluginDisclosureBase,
    toolId: pluginToolIdSchema,
    toolName: z.string().min(1).max(MCP_MAX_TOOL_NAME_CHARS),
    declaredEffects: z
      .array(
        z.strictObject({
          capability: z.string().min(1).max(64),
          risk: sideEffectLevelSchema,
          dataDestination: z.string().min(1).max(300).optional(),
        }),
      )
      .max(32),
    requiredRisk: sideEffectLevelSchema,
    unknownEffect: z.boolean(),
  })
  .refine(consistentEnforcement);
export type PluginDisclosureView = z.infer<typeof pluginDisclosureSchema>;

export const pluginToolViewSchema = z.strictObject({
  tool: pluginToolSummarySchema,
  disclosure: pluginDisclosureSchema.optional(),
});
export type PluginToolView = z.infer<typeof pluginToolViewSchema>;

export const pluginServerListingSchema = z.strictObject({
  view: serverViewSchema,
  disclosure: pluginServerDisclosureSchema.optional(),
  tools: z.array(pluginToolViewSchema).max(MCP_MAX_TOOLS),
});
export type PluginServerListing = z.infer<typeof pluginServerListingSchema>;
