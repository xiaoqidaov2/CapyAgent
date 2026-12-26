import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CAPYAGENT_TOOL_VERSION, type Effect } from '../contracts/effect.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import {
  MCP_CALL_TIMEOUT_MS,
  MCP_HANDSHAKE_TIMEOUT_MS,
  MCP_MAX_RESULT_BYTES,
  MCP_MAX_TOOLS,
  PLUGIN_ERROR,
  type PluginErrorView,
  type PluginServerEffect,
  type PluginServerState,
  type PluginToolCallResult,
  type PluginToolContent,
  type PluginToolDescriptor,
  pluginToolCallResultSchema,
  type ServerSpec,
  type ServerSpecInput,
  type ServerTransport,
  type ServerView,
  serverSpecSchema,
  serverViewSchema,
} from '../contracts/plugin.js';
import type { Clock } from '../core/loop/ports.js';
import {
  computeToolManifestHash,
  normalizePluginToolCatalog,
  type PluginToolCatalogEntry,
  pluginToolSummaries,
  type ToolRegistry,
} from '../core/loop/tool-registry.js';
import { sandboxStdio } from './plugin-sandbox.js';

/**
 * MCP server transport and lifecycle (0.2.0, T21).
 *
 * Uses the official `@modelcontextprotocol/sdk` client for local stdio and
 * HTTPS Streamable HTTP. Registration is inert; `enableServer` connects,
 * verifies the server version and approved manifest hash, then installs the
 * validated catalog in the shared `ToolRegistry`. Every disconnect/crash, or
 * a refreshed catalog that differs from the approved hash, unregisters the
 * server's tools and fails all in-flight calls so `pendingCalls` returns to 0.
 *
 * Plugin tool execution is not exposed here as a raw call: `callTool` requires
 * a T22-style permission proxy, builds a T06 exact-effect `pluginCall`, and
 * only dispatches after authorization + one-time consumption.
 */

export type PluginCredentialProvider = {
  resolve(input: {
    readonly serverId: string;
    readonly credentialRef: string;
  }): Promise<string | undefined>;
  remove?(input: { readonly serverId: string; readonly credentialRef: string }): Promise<void>;
};

export type PluginToolAuthorizationDecision =
  | { readonly granted: true; readonly grantId?: string }
  | { readonly granted: false; readonly reason?: string };

export type PluginToolAuthorizationInput = {
  readonly effect: Effect;
  readonly tool: PluginToolDescriptor;
  readonly args: Record<string, unknown>;
};

/** T22 permission proxy; without it every plugin tool call is rejected. */
export type PluginToolAuthorizer = {
  authorize(
    input: PluginToolAuthorizationInput,
    signal: AbortSignal,
  ): Promise<PluginToolAuthorizationDecision>;
  consume?(grantId: string, effect: Effect): void;
};

export type McpTransportOptions = {
  readonly registry: ToolRegistry;
  readonly credentials?: PluginCredentialProvider;
  readonly clock?: Clock;
  /** Startup handshake + initial catalog deadline; default 10 s. */
  readonly handshakeTimeoutMs?: number;
  readonly listTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  /** Test seam for a controlled HTTPS server; production uses global fetch. */
  readonly fetch?: FetchLike;
};

export type PluginToolCallRequest = {
  readonly toolName: string;
  readonly arguments: unknown;
  readonly principal: { readonly runId: string; readonly agentId: string };
  readonly stepId: string;
  readonly scopeRev: number;
  readonly authorization?: PluginToolAuthorizer;
  readonly signal?: AbortSignal;
  readonly ttlMs?: number;
  readonly effectId?: string;
  readonly intent?: string;
};

type PendingCall = {
  readonly reject: (error: Error) => void;
  readonly controller: AbortController;
};

type ServerRecord = {
  readonly spec: ServerSpec;
  readonly approvedFiles: readonly string[];
  state: PluginServerState;
  enabled: boolean;
  generation: number;
  client: Client | undefined;
  transport: Transport | undefined;
  catalog: PluginToolDescriptor[];
  pending: Map<string, PendingCall>;
  lastError: PluginErrorView | undefined;
  connecting: Promise<ServerView> | undefined;
};

function pluginError(
  code: (typeof ERROR)[keyof typeof ERROR],
  message: string,
  detail: string,
  cause?: unknown,
): CapyAgentError {
  return new CapyAgentError(code, message, {
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
}

function errorView(error: unknown, fallbackDetail: string): PluginErrorView {
  if (error instanceof CapyAgentError) {
    return {
      code: error.code,
      detail: error.detail ?? fallbackDetail,
      message: error.message,
    };
  }
  return {
    code: ERROR.MODEL_REQUEST_FAILED,
    detail: fallbackDetail,
    message: 'MCP server connection failed',
  };
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof CapyAgentError) return error.detail === PLUGIN_ERROR.HANDSHAKE_TIMEOUT;
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || /timed? out|timeout/iu.test(error.message);
}

function effectsForSpec(spec: ServerSpec): PluginServerEffect[] {
  const effects: PluginServerEffect[] = [];
  if (spec.transport === 'stdio') {
    const [command, ...args] = spec.exeAndArgs ?? [];
    const target = command ?? '';
    effects.push({
      kind: 'spawnProcess',
      target,
      description:
        args.length === 0 ? `启动本地进程 ${target}` : `启动本地进程 ${target} ${args.join(' ')}`,
    });
    if (spec.credentialRef !== undefined) {
      effects.push({
        kind: 'injectCredential',
        target: 'CAPYAGENT_MCP_CREDENTIAL',
        description: '按服务作用域向子进程环境注入凭据（不在日志或视图中显示）',
      });
    }
    return effects;
  }
  effects.push({
    kind: 'networkConnect',
    target: spec.endpoint ?? '',
    description: `通过 HTTPS Streamable HTTP 连接 ${spec.endpoint ?? ''}`,
  });
  if (spec.credentialRef !== undefined) {
    effects.push({
      kind: 'injectCredential',
      target: 'Authorization',
      description: '按服务作用域发送 Bearer 凭据（不在日志或视图中显示）',
    });
  }
  return effects;
}

async function closeQuietly(
  client: Client | undefined,
  transport: Transport | undefined,
): Promise<void> {
  try {
    if (client !== undefined) {
      await client.close();
    } else if (transport !== undefined) {
      await transport.close();
    }
  } catch {
    try {
      await transport?.close();
    } catch {
      // A transport that is already dead has nothing left to clean up.
    }
  }
}

export class McpTransport {
  private readonly registry: ToolRegistry;
  private readonly credentials: PluginCredentialProvider | undefined;
  private readonly clock: Clock;
  private readonly handshakeTimeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly servers = new Map<string, ServerRecord>();

  constructor(options: McpTransportOptions) {
    this.registry = options.registry;
    this.credentials = options.credentials;
    this.clock = options.clock ?? { now: () => Date.now() };
    this.handshakeTimeoutMs = Math.max(
      1,
      Math.trunc(options.handshakeTimeoutMs ?? MCP_HANDSHAKE_TIMEOUT_MS),
    );
    this.listTimeoutMs = Math.max(1, Math.trunc(options.listTimeoutMs ?? this.handshakeTimeoutMs));
    this.callTimeoutMs = Math.max(1, Math.trunc(options.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS));
    this.fetchImpl = options.fetch;
  }

  /** In-flight tool calls across all connected servers. Cleared synchronously on disconnect. */
  get pendingCalls(): number {
    let total = 0;
    for (const record of this.servers.values()) total += record.pending.size;
    return total;
  }

  pendingCallsFor(serverId: string): number {
    return this.servers.get(serverId)?.pending.size ?? 0;
  }

  /** Only the host can grant individual inputs; never derive grants from a tool call or IPC spec. */
  async registerServer(
    input: ServerSpecInput,
    approvedFiles: readonly string[] = [],
  ): Promise<ServerView> {
    const parsed = serverSpecSchema.safeParse(input);
    if (!parsed.success) {
      throw pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        'invalid MCP server spec',
        PLUGIN_ERROR.INVALID_SPEC,
        parsed.error,
      );
    }
    const spec = parsed.data;
    if (this.servers.has(spec.id)) {
      throw pluginError(
        ERROR.CONTRACT_PARAM_INVALID,
        `MCP server already registered: ${spec.id}`,
        PLUGIN_ERROR.DUPLICATE_SERVER,
      );
    }
    const record: ServerRecord = {
      spec,
      approvedFiles: [...approvedFiles],
      state: 'disabled',
      enabled: false,
      generation: 0,
      client: undefined,
      transport: undefined,
      catalog: [],
      pending: new Map(),
      lastError: undefined,
      connecting: undefined,
    };
    this.servers.set(spec.id, record);
    if (spec.enabled) {
      try {
        return await this.enableServer(spec.id);
      } catch (error) {
        this.servers.delete(spec.id);
        throw error;
      }
    }
    return this.viewOf(record);
  }

  listServers(): ServerView[] {
    return [...this.servers.values()]
      .map((record) => this.viewOf(record))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  getServerView(serverId: string): ServerView | undefined {
    const record = this.servers.get(serverId);
    return record === undefined ? undefined : this.viewOf(record);
  }

  async enableServer(serverId: string): Promise<ServerView> {
    const record = this.requireRecord(serverId);
    if (record.state === 'connected' && record.enabled) return this.viewOf(record);
    if (record.connecting !== undefined) return await record.connecting;
    const connecting = this.connectServer(record).finally(() => {
      record.connecting = undefined;
    });
    record.connecting = connecting;
    return await connecting;
  }

  async disableServer(serverId: string): Promise<ServerView> {
    const record = this.requireRecord(serverId);
    await this.teardown(record, 'disabled');
    return this.viewOf(record);
  }

  /** Disconnect and keep the spec registered (disabled); tools are unregistered. */
  async disconnect(serverId: string): Promise<ServerView> {
    const record = this.requireRecord(serverId);
    await this.teardown(record, 'disabled');
    return this.viewOf(record);
  }

  async removeServer(serverId: string): Promise<void> {
    const record = this.requireRecord(serverId);
    await this.teardown(record, 'disabled');
    this.servers.delete(serverId);
    if (record.spec.credentialRef !== undefined && this.credentials?.remove !== undefined) {
      try {
        await this.credentials.remove({
          serverId: record.spec.id,
          credentialRef: record.spec.credentialRef,
        });
      } catch (error) {
        throw pluginError(
          ERROR.CONTRACT_PARAM_INVALID,
          `failed to revoke credential reference for ${serverId}`,
          PLUGIN_ERROR.CREDENTIAL_FAILED,
          error,
        );
      }
    }
  }

  /**
   * Refresh and return a server's tool catalog. The live catalog is compared
   * with the approved manifest hash on every call; a mismatch invalidates the
   * approval, disconnects the server and unregisters its tools.
   */
  async listTools(
    serverId: string,
    signal?: AbortSignal,
  ): Promise<readonly PluginToolDescriptor[]> {
    const record = this.requireRecord(serverId);
    const client = record.client;
    if (client === undefined || record.state !== 'connected' || !record.enabled) {
      throw pluginError(
        ERROR.CONTRACT_PARAM_INVALID,
        `MCP server is not connected: ${serverId}`,
        record.enabled ? PLUGIN_ERROR.NOT_CONNECTED : PLUGIN_ERROR.DISABLED,
      );
    }
    const generation = record.generation;
    const rawTools = await this.fetchToolPages(client, signal);
    if (record.generation !== generation || record.client !== client) {
      throw pluginError(
        ERROR.MODEL_REQUEST_FAILED,
        `MCP server disconnected while listing tools: ${serverId}`,
        PLUGIN_ERROR.DISCONNECTED,
      );
    }
    let entries: PluginToolCatalogEntry[];
    try {
      entries = normalizePluginToolCatalog(record.spec.id, rawTools);
    } catch (error) {
      await this.invalidateOnCatalogFailure(record, generation, error);
      throw error;
    }
    const computed = computeToolManifestHash(entries);
    if (computed !== record.spec.manifestHash) {
      const mismatch = pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `MCP tool manifest changed for ${serverId}; approval invalidated`,
        PLUGIN_ERROR.MANIFEST_MISMATCH,
      );
      await this.invalidateOnCatalogFailure(record, generation, mismatch);
      throw mismatch;
    }
    if (record.catalog.length !== entries.length) {
      this.registry.unregisterPluginServer(serverId);
      record.catalog = [
        ...this.registry.registerPluginCatalog({
          serverId: record.spec.id,
          version: record.spec.version,
          manifestHash: record.spec.manifestHash,
          rawTools,
        }),
      ];
    }
    return record.catalog;
  }

  /**
   * Authorized plugin tool call. Without an injected permission proxy the call
   * is rejected before any request reaches the MCP server.
   */
  async callTool(request: PluginToolCallRequest): Promise<PluginToolCallResult> {
    const { entry, args } = this.registry.validateCall(request.toolName, request.arguments);
    if (entry.source !== 'plugin') {
      throw pluginError(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        `not an MCP plugin tool: ${request.toolName}`,
        PLUGIN_ERROR.INVALID_TOOL,
      );
    }
    const descriptor = entry.descriptor;
    const record = this.servers.get(descriptor.serverId);
    if (
      record === undefined ||
      record.state !== 'connected' ||
      !record.enabled ||
      record.client === undefined
    ) {
      throw pluginError(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        `MCP server is not connected: ${descriptor.serverId}`,
        PLUGIN_ERROR.DISCONNECTED,
      );
    }
    const catalogTool = record.catalog.find((tool) => tool.name === descriptor.name);
    if (
      catalogTool === undefined ||
      catalogTool.version !== descriptor.version ||
      catalogTool.manifestHash !== record.spec.manifestHash
    ) {
      throw pluginError(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        `MCP tool approval is stale: ${descriptor.name}`,
        PLUGIN_ERROR.MANIFEST_MISMATCH,
      );
    }
    const authorization = request.authorization;
    if (authorization === undefined) {
      throw pluginError(
        ERROR.MODEL_TOOL_NOT_ALLOWED,
        'plugin tool dispatch requires a permission proxy',
        PLUGIN_ERROR.PERMISSION_REQUIRED,
      );
    }

    const generation = record.generation;
    const client = record.client;
    const effect = this.registry.buildPluginEffect({
      toolName: request.toolName,
      args,
      runId: request.principal.runId,
      agentId: request.principal.agentId,
      stepId: request.stepId,
      scopeRev: request.scopeRev,
      now: this.clock.now(),
      ...(request.effectId === undefined ? {} : { effectId: request.effectId }),
      ...(request.ttlMs === undefined ? {} : { ttlMs: request.ttlMs }),
      ...(request.intent === undefined ? {} : { intent: request.intent }),
    });

    const callController = new AbortController();
    const onCallerAbort = (): void => {
      callController.abort(request.signal?.reason);
    };
    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        throw pluginError(
          ERROR.MODEL_REQUEST_FAILED,
          'MCP tool call aborted',
          PLUGIN_ERROR.CALL_ABORTED,
        );
      }
      request.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      let decision: PluginToolAuthorizationDecision;
      try {
        decision = await authorization.authorize(
          { effect, tool: descriptor, args },
          callController.signal,
        );
      } catch {
        decision = { granted: false, reason: 'authorization_failed' };
      }
      if (!decision.granted) {
        throw pluginError(
          ERROR.AUTHORIZATION_REQUIRED,
          `plugin tool call denied: ${descriptor.name}`,
          PLUGIN_ERROR.PERMISSION_DENIED,
        );
      }
      if (decision.grantId !== undefined && authorization.consume !== undefined) {
        try {
          authorization.consume(decision.grantId, effect);
        } catch {
          throw pluginError(
            ERROR.AUTHORIZATION_REQUIRED,
            `plugin tool grant is no longer valid: ${descriptor.name}`,
            PLUGIN_ERROR.PERMISSION_DENIED,
          );
        }
      }
      if (record.generation !== generation || record.client !== client || !record.enabled) {
        throw pluginError(
          ERROR.MODEL_REQUEST_FAILED,
          `MCP server disconnected before dispatch: ${descriptor.serverId}`,
          PLUGIN_ERROR.DISCONNECTED,
        );
      }
      return await this.invokeServerTool(record, client, descriptor, args, callController.signal);
    } finally {
      request.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private requireRecord(serverId: string): ServerRecord {
    const record = this.servers.get(serverId);
    if (record === undefined) {
      throw pluginError(
        ERROR.CONTRACT_PARAM_INVALID,
        `unknown MCP server: ${serverId}`,
        PLUGIN_ERROR.UNKNOWN_SERVER,
      );
    }
    return record;
  }

  private async connectServer(record: ServerRecord): Promise<ServerView> {
    const { spec } = record;
    record.state = 'connecting';
    record.enabled = false;
    record.lastError = undefined;
    record.catalog = [];
    record.generation += 1;
    const generation = record.generation;
    this.registry.unregisterPluginServer(spec.id);

    let client: Client | undefined;
    let transport: Transport | undefined;
    const startupController = new AbortController();
    let startupTimedOut = false;
    const startupTimer = setTimeout(() => {
      startupTimedOut = true;
      startupController.abort();
    }, this.handshakeTimeoutMs);

    try {
      let credential: string | undefined;
      if (spec.credentialRef !== undefined) {
        if (this.credentials === undefined) {
          throw pluginError(
            ERROR.MODEL_AUTH_FAILED,
            `credential provider unavailable for ${spec.id}`,
            PLUGIN_ERROR.CREDENTIAL_FAILED,
          );
        }
        try {
          credential = await this.credentials.resolve({
            serverId: spec.id,
            credentialRef: spec.credentialRef,
          });
        } catch (error) {
          throw pluginError(
            ERROR.MODEL_AUTH_FAILED,
            `failed to resolve credential for ${spec.id}`,
            PLUGIN_ERROR.CREDENTIAL_FAILED,
            error,
          );
        }
        if (credential === undefined || credential.length === 0) {
          throw pluginError(
            ERROR.MODEL_AUTH_FAILED,
            `credential reference for ${spec.id} is empty`,
            PLUGIN_ERROR.CREDENTIAL_FAILED,
          );
        }
      }
      if (record.generation !== generation || this.servers.get(spec.id) !== record) {
        throw pluginError(
          ERROR.MODEL_REQUEST_FAILED,
          `MCP server registration changed during connect: ${spec.id}`,
          PLUGIN_ERROR.DISCONNECTED,
        );
      }

      transport = this.createTransport(record, credential);
      const listChanged = {
        tools: {
          autoRefresh: true,
          debounceMs: 0,
          onChanged: (error: Error | null, tools: unknown[] | null) => {
            this.handleListChanged(record, generation, error, tools);
          },
        },
      };
      client = new Client(
        { name: 'capyagent', version: CAPYAGENT_TOOL_VERSION },
        { capabilities: {}, listChanged },
      );
      client.onclose = () => {
        this.handleClientClosed(record, generation);
      };
      client.onerror = () => {
        // Transport errors are followed by close/crash handling; never log the raw error.
      };
      record.client = client;
      record.transport = transport;

      try {
        await client.connect(transport, {
          timeout: this.handshakeTimeoutMs,
          signal: startupController.signal,
        });
      } catch (error) {
        const mapped =
          startupTimedOut || isTimeoutError(error)
            ? pluginError(
                ERROR.MODEL_TIMEOUT,
                `MCP handshake timed out for ${spec.id}`,
                PLUGIN_ERROR.HANDSHAKE_TIMEOUT,
                error,
              )
            : /protocol version/iu.test(error instanceof Error ? error.message : '')
              ? pluginError(
                  ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
                  `MCP protocol version is incompatible for ${spec.id}`,
                  PLUGIN_ERROR.VERSION_MISMATCH,
                  error,
                )
              : pluginError(
                  ERROR.MODEL_REQUEST_FAILED,
                  `MCP handshake failed for ${spec.id}`,
                  PLUGIN_ERROR.CONNECT_FAILED,
                  error,
                );
        throw mapped;
      }
      if (record.generation !== generation || record.client !== client) {
        throw pluginError(
          ERROR.MODEL_REQUEST_FAILED,
          `MCP server disconnected during handshake: ${spec.id}`,
          PLUGIN_ERROR.DISCONNECTED,
        );
      }
      const serverInfo = client.getServerVersion();
      if (serverInfo?.version !== spec.version) {
        throw pluginError(
          ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED,
          `MCP server version does not match configured version for ${spec.id}`,
          PLUGIN_ERROR.VERSION_MISMATCH,
        );
      }

      const rawTools = await this.fetchToolPages(
        client,
        startupController.signal,
        startupController.signal,
      );
      if (record.generation !== generation || record.client !== client) {
        throw pluginError(
          ERROR.MODEL_REQUEST_FAILED,
          `MCP server disconnected while loading tools: ${spec.id}`,
          PLUGIN_ERROR.DISCONNECTED,
        );
      }
      const entries = normalizePluginToolCatalog(spec.id, rawTools);
      const computed = computeToolManifestHash(entries);
      if (computed !== spec.manifestHash) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `MCP tool manifest does not match approved hash for ${spec.id}`,
          PLUGIN_ERROR.MANIFEST_MISMATCH,
        );
      }
      const descriptors = this.registry.registerPluginCatalog({
        serverId: spec.id,
        version: spec.version,
        manifestHash: spec.manifestHash,
        rawTools,
      });
      record.catalog = [...descriptors];
      record.enabled = true;
      record.state = 'connected';
      record.lastError = undefined;
      return this.viewOf(record);
    } catch (error) {
      const mapped =
        startupTimedOut || isTimeoutError(error)
          ? pluginError(
              ERROR.MODEL_TIMEOUT,
              `MCP handshake timed out for ${spec.id}`,
              PLUGIN_ERROR.HANDSHAKE_TIMEOUT,
              error,
            )
          : error instanceof CapyAgentError
            ? error
            : pluginError(
                ERROR.MODEL_REQUEST_FAILED,
                `MCP connection failed for ${spec.id}`,
                PLUGIN_ERROR.CONNECT_FAILED,
                error,
              );
      if (this.servers.get(spec.id) === record) {
        record.generation += 1;
        record.client = undefined;
        record.transport = undefined;
        record.catalog = [];
        record.enabled = false;
        record.state = 'failed';
        record.lastError = errorView(mapped, PLUGIN_ERROR.CONNECT_FAILED);
        this.registry.unregisterPluginServer(spec.id);
        this.rejectPending(record, mapped);
      }
      await closeQuietly(client, transport);
      throw mapped;
    } finally {
      clearTimeout(startupTimer);
    }
  }

  private createTransport(
    { spec, approvedFiles }: ServerRecord,
    credential: string | undefined,
  ): Transport {
    if (spec.transport === 'stdio') {
      const [command, ...args] = spec.exeAndArgs ?? [];
      if (command === undefined) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `MCP stdio command missing for ${spec.id}`,
          PLUGIN_ERROR.INVALID_SPEC,
        );
      }
      return new StdioClientTransport({
        ...sandboxStdio(command, args, approvedFiles, credential),
        stderr: 'ignore',
      });
    }
    const endpoint = spec.endpoint;
    if (endpoint === undefined) {
      throw pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `MCP endpoint missing for ${spec.id}`,
        PLUGIN_ERROR.INVALID_SPEC,
      );
    }
    const options: StreamableHTTPClientTransportOptions = {};
    if (credential !== undefined) {
      options.requestInit = { headers: { Authorization: `Bearer ${credential}` } };
    }
    if (this.fetchImpl !== undefined) options.fetch = this.fetchImpl;
    return new StreamableHTTPClientTransport(new URL(endpoint), options);
  }

  private async fetchToolPages(
    client: Client,
    signal?: AbortSignal,
    startupSignal?: AbortSignal,
  ): Promise<unknown[]> {
    const rawTools: unknown[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const params = cursor === undefined ? undefined : { cursor };
      const effectiveSignal = startupSignal ?? signal;
      const result = await client.listTools(params, {
        timeout: this.listTimeoutMs,
        ...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
      });
      if (!Array.isArray(result.tools)) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          'MCP tools/list did not return an array',
          PLUGIN_ERROR.INVALID_TOOL,
        );
      }
      rawTools.push(...result.tools);
      if (rawTools.length > MCP_MAX_TOOLS) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          `MCP server exposes more than ${MCP_MAX_TOOLS} tools`,
          PLUGIN_ERROR.TOOL_LIMIT_EXCEEDED,
        );
      }
      cursor =
        typeof result.nextCursor === 'string' && result.nextCursor.length > 0
          ? result.nextCursor
          : undefined;
      pages += 1;
      if (pages > MCP_MAX_TOOLS + 1) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          'MCP tools/list pagination did not terminate',
          PLUGIN_ERROR.TOOL_LIMIT_EXCEEDED,
        );
      }
    } while (cursor !== undefined);
    return rawTools;
  }

  private invokeServerTool(
    record: ServerRecord,
    client: Client,
    descriptor: PluginToolDescriptor,
    args: Record<string, unknown>,
    callerSignal: AbortSignal,
  ): Promise<PluginToolCallResult> {
    const deferred = Promise.withResolvers<PluginToolCallResult>();
    const { promise, resolve, reject } = deferred;
    {
      const pendingId = randomUUID();
      const controller = new AbortController();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onCallerAbort = (): void => {
        onAbort();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callerSignal.removeEventListener('abort', onCallerAbort);
        record.pending.delete(pendingId);
        controller.abort();
        reject(
          pluginError(
            ERROR.MODEL_REQUEST_FAILED,
            'MCP tool call aborted',
            PLUGIN_ERROR.CALL_ABORTED,
          ),
        );
      };
      const finish = (error: unknown, result?: PluginToolCallResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callerSignal.removeEventListener('abort', onCallerAbort);
        record.pending.delete(pendingId);
        if (error !== undefined) {
          reject(error instanceof Error ? error : new Error(String(error)));
        } else if (result !== undefined) {
          resolve(result);
        }
      };

      if (callerSignal.aborted) {
        finish(
          pluginError(
            ERROR.MODEL_REQUEST_FAILED,
            'MCP tool call aborted',
            PLUGIN_ERROR.CALL_ABORTED,
          ),
        );
        return promise;
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      record.pending.set(pendingId, { reject: (error) => finish(error), controller });
      timer = setTimeout(() => {
        if (settled) return;
        finish(
          pluginError(
            ERROR.MODEL_TIMEOUT,
            `MCP tool call timed out: ${descriptor.name}`,
            PLUGIN_ERROR.CALL_TIMEOUT,
          ),
        );
        controller.abort();
      }, this.callTimeoutMs);

      void (async () => {
        try {
          const raw = await client.callTool(
            { name: descriptor.toolId, arguments: args },
            undefined,
            { signal: controller.signal, timeout: this.callTimeoutMs },
          );
          if (settled) return;
          const result = this.normalizeCallResult(descriptor.name, raw);
          finish(undefined, result);
        } catch (error) {
          if (settled) return;
          const mapped = isTimeoutError(error)
            ? pluginError(
                ERROR.MODEL_TIMEOUT,
                `MCP tool call timed out: ${descriptor.name}`,
                PLUGIN_ERROR.CALL_TIMEOUT,
                error,
              )
            : pluginError(
                ERROR.MODEL_REQUEST_FAILED,
                `MCP tool call failed: ${descriptor.name}`,
                PLUGIN_ERROR.DISCONNECTED,
                error,
              );
          finish(mapped);
        }
      })();
    }
    return promise;
  }

  private normalizeCallResult(toolName: string, raw: unknown): PluginToolCallResult {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        'MCP tool result is not an object',
        PLUGIN_ERROR.RESULT_INVALID,
      );
    }
    const rawResult = raw as {
      content?: unknown;
      isError?: unknown;
      structuredContent?: unknown;
    };
    if (!Array.isArray(rawResult.content)) {
      throw pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        'MCP tool result content is not an array',
        PLUGIN_ERROR.RESULT_INVALID,
      );
    }
    const content: PluginToolContent[] = [];
    for (const item of rawResult.content) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          'MCP tool result content entry is invalid',
          PLUGIN_ERROR.RESULT_INVALID,
        );
      }
      const entry = item as Record<string, unknown>;
      if (entry.type === 'text' && typeof entry.text === 'string') {
        content.push({ type: 'text', text: entry.text });
      } else if (
        entry.type === 'image' &&
        typeof entry.mimeType === 'string' &&
        entry.mimeType.length > 0 &&
        typeof entry.data === 'string'
      ) {
        content.push({ type: 'image', mimeType: entry.mimeType, data: entry.data });
      } else if (
        entry.type === 'resource' &&
        typeof entry.resource === 'object' &&
        entry.resource !== null &&
        !Array.isArray(entry.resource)
      ) {
        const resource = entry.resource as Record<string, unknown>;
        if (typeof resource.uri !== 'string' || resource.uri.length === 0) {
          throw pluginError(
            ERROR.CONTRACT_VALIDATION_FAILED,
            'MCP resource content is missing uri',
            PLUGIN_ERROR.RESULT_INVALID,
          );
        }
        const normalized: PluginToolContent = {
          type: 'resource',
          uri: resource.uri,
          ...(typeof resource.mimeType === 'string' && resource.mimeType.length > 0
            ? { mimeType: resource.mimeType }
            : {}),
          ...(typeof resource.text === 'string' ? { text: resource.text } : {}),
          ...(typeof resource.blob === 'string' ? { blob: resource.blob } : {}),
        };
        content.push(normalized);
      } else {
        throw pluginError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          'MCP tool result content type is not supported',
          PLUGIN_ERROR.RESULT_INVALID,
        );
      }
    }
    if (Buffer.byteLength(JSON.stringify(content), 'utf8') > MCP_MAX_RESULT_BYTES) {
      throw pluginError(
        ERROR.CONTRACT_VALIDATION_FAILED,
        `MCP tool result exceeds ${MCP_MAX_RESULT_BYTES} bytes`,
        PLUGIN_ERROR.RESULT_TOO_LARGE,
      );
    }
    return pluginToolCallResultSchema.parse({
      toolName,
      isError: rawResult.isError === true,
      content,
      truncated: false,
    });
  }

  private async teardown(
    record: ServerRecord,
    finalState: PluginServerState,
    error?: CapyAgentError,
  ): Promise<void> {
    const client = record.client;
    const transport = record.transport;
    record.generation += 1;
    const disconnectError =
      error ??
      pluginError(
        ERROR.MODEL_REQUEST_FAILED,
        `MCP server disconnected: ${record.spec.id}`,
        PLUGIN_ERROR.DISCONNECTED,
      );
    record.client = undefined;
    record.transport = undefined;
    record.catalog = [];
    record.enabled = false;
    record.state = finalState;
    record.lastError =
      error === undefined ? undefined : errorView(error, PLUGIN_ERROR.DISCONNECTED);
    this.rejectPending(record, disconnectError);
    this.registry.unregisterPluginServer(record.spec.id);
    await closeQuietly(client, transport);
  }

  private rejectPending(record: ServerRecord, error: Error): void {
    if (record.pending.size === 0) return;
    const pending = [...record.pending.values()];
    record.pending.clear();
    for (const call of pending) {
      call.controller.abort();
      call.reject(error);
    }
  }

  private handleClientClosed(record: ServerRecord, generation: number): void {
    if (this.servers.get(record.spec.id) !== record || record.generation !== generation) {
      return;
    }
    record.generation += 1;
    const client = record.client;
    record.client = undefined;
    record.transport = undefined;
    record.catalog = [];
    record.enabled = false;
    record.state = 'failed';
    const error = pluginError(
      ERROR.MODEL_REQUEST_FAILED,
      `MCP server connection closed: ${record.spec.id}`,
      PLUGIN_ERROR.DISCONNECTED,
    );
    record.lastError = errorView(error, PLUGIN_ERROR.DISCONNECTED);
    this.rejectPending(record, error);
    this.registry.unregisterPluginServer(record.spec.id);
    void closeQuietly(client, undefined);
  }

  private handleListChanged(
    record: ServerRecord,
    generation: number,
    error: Error | null,
    tools: unknown[] | null,
  ): void {
    if (this.servers.get(record.spec.id) !== record || record.generation !== generation) {
      return;
    }
    if (error !== null || tools === null) {
      const failure = pluginError(
        ERROR.MODEL_REQUEST_FAILED,
        `MCP tool list changed but refresh failed: ${record.spec.id}`,
        PLUGIN_ERROR.CONNECT_FAILED,
      );
      void this.teardown(record, 'failed', failure);
      return;
    }
    void (async () => {
      try {
        const entries = normalizePluginToolCatalog(record.spec.id, tools);
        const computed = computeToolManifestHash(entries);
        if (computed !== record.spec.manifestHash) {
          throw pluginError(
            ERROR.CONTRACT_VALIDATION_FAILED,
            `MCP tool manifest changed for ${record.spec.id}; approval invalidated`,
            PLUGIN_ERROR.MANIFEST_MISMATCH,
          );
        }
      } catch (refreshError) {
        if (this.servers.get(record.spec.id) !== record || record.generation !== generation) {
          return;
        }
        const failure =
          refreshError instanceof CapyAgentError
            ? refreshError
            : pluginError(
                ERROR.CONTRACT_VALIDATION_FAILED,
                `MCP tool catalog refresh failed: ${record.spec.id}`,
                PLUGIN_ERROR.INVALID_TOOL,
                refreshError,
              );
        await this.teardown(record, 'failed', failure);
      }
    })();
  }

  private async invalidateOnCatalogFailure(
    record: ServerRecord,
    generation: number,
    error: unknown,
  ): Promise<void> {
    if (this.servers.get(record.spec.id) !== record || record.generation !== generation) {
      return;
    }
    const failure =
      error instanceof CapyAgentError
        ? error
        : pluginError(
            ERROR.CONTRACT_VALIDATION_FAILED,
            `MCP tool catalog refresh failed: ${record.spec.id}`,
            PLUGIN_ERROR.INVALID_TOOL,
            error,
          );
    await this.teardown(record, 'failed', failure);
  }

  private viewOf(record: ServerRecord): ServerView {
    const summaries = pluginToolSummaries(record.catalog);
    const view: ServerView = {
      id: record.spec.id,
      version: record.spec.version,
      transport: record.spec.transport as ServerTransport,
      enabled: record.enabled,
      state: record.state,
      // Launch on every supported platform; attest only a policy verified on that target.
      ...(process.platform === 'linux' &&
      process.arch === 'x64' &&
      record.state === 'connected' &&
      record.transport instanceof StdioClientTransport
        ? { sandbox: 'linux_landlock_seccomp' }
        : {}),
      manifestHash: record.spec.manifestHash,
      credentialConfigured: record.spec.credentialRef !== undefined,
      toolCount: summaries.length,
      tools: summaries,
      effects: effectsForSpec(record.spec),
      ...(record.lastError === undefined ? {} : { lastError: record.lastError }),
    };
    return serverViewSchema.parse(view);
  }
}
