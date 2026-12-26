import { type CredentialVault, credentialScopeForEndpoint } from '../app/credential-vault.js';
import {
  McpTransport,
  type McpTransportOptions,
  type PluginToolCallRequest,
} from '../app/mcp-transport.js';
import { type PluginAuthorizationPort, PluginHost } from '../app/plugin-host.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { isCredentialEnvName, redactSensitiveText } from '../contracts/host.js';
import {
  MCP_HANDSHAKE_TIMEOUT_MS,
  PLUGIN_ERROR,
  type PluginToolContent,
} from '../contracts/plugin.js';
import type { PluginManifest } from '../contracts/plugin-manifest.js';
import { type PluginToolOutcome, raceAbort } from '../core/loop/loop.js';
import { ToolRegistry } from '../core/loop/tool-registry.js';
import type { CliPluginSpec } from './plugin-store.js';

type FetchLike = NonNullable<McpTransportOptions['fetch']>;

const UNSAFE_DISPLAY_CHARACTERS = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

export function safePluginText(value: string): string {
  return redactSensitiveText(
    value.replace(UNSAFE_DISPLAY_CHARACTERS, (ch) => (ch === '\n' ? ch : '�')),
  );
}

export function pluginUnavailable(): PluginToolOutcome {
  return {
    ok: false,
    dispatched: false,
    errorCode: PLUGIN_ERROR.DISABLED,
    summary: 'MCP 工具未在当前回合启用，没有发送调用。',
  };
}

function redactContent(item: PluginToolContent, credential: string): PluginToolContent {
  const hide = (value: string) => value.replaceAll(credential, '[redacted]');
  if (item.type === 'text') return { ...item, text: hide(item.text) };
  if (item.type === 'image') return { ...item, mimeType: hide(item.mimeType) };
  return {
    ...item,
    uri: hide(item.uri),
    ...(item.mimeType === undefined ? {} : { mimeType: hide(item.mimeType) }),
    ...(item.text === undefined ? {} : { text: hide(item.text) }),
  };
}

/** Disallow even a same-origin redirect: approval and vault scope pin a specific endpoint. */
function endpointFetch(
  endpoint: string,
  lifetime: AbortSignal,
  fetcher: FetchLike = fetch,
): FetchLike {
  const url = new URL(endpoint).href;
  return async (target, init) => {
    if (new URL(target).href !== url) throw new Error('MCP request outside the reviewed endpoint');
    const signal = init?.signal == null ? lifetime : AbortSignal.any([lifetime, init.signal]);
    signal.throwIfAborted();
    const response = await fetcher(target, { ...init, signal, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('MCP endpoint redirect refused');
    }
    return response;
  };
}

export type PluginConnectionOptions = {
  readonly spec: CliPluginSpec;
  readonly manifest: PluginManifest;
  readonly workspaceRoot: string;
  readonly controller: AbortController;
  readonly vault: () => Promise<CredentialVault>;
  readonly fetch?: FetchLike;
  readonly revalidate: () => Promise<boolean>;
};

export type ReviewedPluginTool = {
  readonly name: string;
  readonly toolId: string;
  readonly schema: string;
  readonly description: string;
  readonly risk: PluginManifest['maxRisk'];
};

export type PluginConnection = {
  readonly connected: boolean;
  start(signal: AbortSignal): Promise<void>;
  tools(): readonly ReviewedPluginTool[];
  begin(
    runId: string,
    scopeRev: number,
    authorization: PluginAuthorizationPort,
    signal: AbortSignal,
  ): Promise<boolean>;
  end(): Promise<void>;
  invoke(toolId: string, args: unknown, signal: AbortSignal): Promise<PluginToolOutcome>;
  close(reason: string): Promise<void>;
};

export function createPluginConnection(options: PluginConnectionOptions): PluginConnection {
  const { spec, manifest, controller, workspaceRoot, vault, revalidate } = options;
  const registry = new ToolRegistry();
  let credential: string | undefined;
  let running:
    | { readonly runId: string; readonly authorization: PluginAuthorizationPort }
    | undefined;
  let calls = 0;
  let startup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const allowedTools: ReviewedPluginTool[] = [];
  const hide = (value: string) =>
    credential === undefined ? value : value.replaceAll(credential, '[redacted]');
  const transport = new McpTransport({
    registry,
    ...(spec.transport === 'stdio'
      ? {}
      : {
          fetch: endpointFetch(spec.endpoint, controller.signal, options.fetch),
          credentials: {
            resolve: async ({ credentialRef }) => {
              const scope = credentialScopeForEndpoint({
                endpointId: `mcp:${spec.id}`,
                baseUrl: spec.endpoint,
              });
              const signal = AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(MCP_HANDSHAKE_TIMEOUT_MS),
              ]);
              const stored = await raceAbort(
                vault().then((store) => {
                  signal.throwIfAborted();
                  return store.read(scope, credentialRef);
                }),
                signal,
              );
              signal.throwIfAborted();
              credential = stored;
              return stored;
            },
          },
        }),
  });
  const host = new PluginHost({
    registry,
    transport: {
      enableServer: (id) => transport.enableServer(id),
      disableServer: (id) => transport.disableServer(id),
      getServerView: (id) => transport.getServerView(id),
      pendingCallsFor: (id) => transport.pendingCallsFor(id),
      callTool: async (request: PluginToolCallRequest) => {
        const { authorization, signal } = request;
        const consume = authorization?.consume;
        if (authorization === undefined || consume === undefined) {
          throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'MCP 调用需要授权。');
        }
        const boundCredential = credential;
        const args = JSON.stringify(request.arguments, (key, value: unknown) => {
          if (
            (key !== '' &&
              isCredentialEnvName(
                key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_'),
              )) ||
            (typeof value === 'string' &&
              (hide(value) !== value || redactSensitiveText(value) !== value))
          ) {
            throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'MCP 参数不得包含凭据。', {
              detail: 'plugin_credential_argument_denied',
            });
          }
          return value;
        });
        const result = await transport.callTool({
          ...request,
          authorization: {
            consume(grantId, effect) {
              signal?.throwIfAborted();
              consume(grantId, effect);
            },
            authorize: (input, signal) =>
              authorization.authorize(
                {
                  ...input,
                  effect: { ...input.effect, workspace: workspaceRoot, diff: `MCP 参数：${args}` },
                },
                signal,
              ),
          },
        });
        // Redact before PluginHost makes a bounded preview; truncation cannot expose a partial token.
        return boundCredential === undefined
          ? result
          : {
              ...result,
              content: result.content.map((item) => redactContent(item, boundCredential)),
            };
      },
    },
    manifests: [manifest],
    authorization: {
      async authorizeEffect(effect, signal) {
        const run = running;
        if (controller.signal.aborted || run?.runId !== effect.runId)
          return { authId: effect.id, granted: false };
        const decision = await run.authorization.authorizeEffect(effect, signal);
        if (!decision.granted || signal.aborted || controller.signal.aborted || running !== run) {
          return { authId: effect.id, granted: false };
        }
        if (!(await revalidate().catch(() => false))) {
          // Deny before returning to the transport. The invocation awaits teardown.
          controller.abort('review_changed');
          return { authId: effect.id, granted: false };
        }
        return signal.aborted || controller.signal.aborted || running !== run
          ? { authId: effect.id, granted: false }
          : decision;
      },
      consumeEffect(grantId, effect) {
        const run = running;
        if (controller.signal.aborted || run?.runId !== effect.runId) {
          throw new CapyAgentError(ERROR.AUTHORIZATION_REQUIRED, 'MCP 授权已失效。');
        }
        try {
          run.authorization.consumeEffect(grantId, effect);
        } catch (error) {
          controller.abort('grant_invalidated');
          throw error;
        }
      },
    },
  });

  function close(reason: string): Promise<void> {
    if (closing !== undefined) return closing;
    running = undefined;
    controller.abort(reason);
    closing = (async () => {
      try {
        if (transport.getServerView(spec.id) !== undefined)
          await host.disableServer(spec.id, reason);
      } finally {
        await startup?.catch(() => undefined);
        credential = undefined;
      }
    })();
    return closing;
  }

  return {
    get connected() {
      return !controller.signal.aborted && transport.getServerView(spec.id)?.state === 'connected';
    },
    start(signal: AbortSignal): Promise<void> {
      startup ??= (async () => {
        signal.throwIfAborted();
        await transport.registerServer(spec);
        signal.throwIfAborted();
        await host.enableServer(spec.id, signal);
        signal.throwIfAborted();
        const encodedCredential =
          credential === undefined ? undefined : JSON.stringify(credential).slice(1, -1);
        for (const tool of registry.listPluginTools(spec.id)) {
          if (!manifest.tools.some((reviewed) => reviewed.toolId === tool.toolId)) continue;
          const disclosure = host.disclosureFor(spec.id, tool.toolId);
          if (disclosure === undefined) continue;
          const schema = JSON.stringify(tool.inputSchema);
          // Never alter a validation schema to redact it; withhold the whole tool instead.
          if (
            redactSensitiveText(schema) !== schema ||
            (encodedCredential !== undefined && schema.includes(encodedCredential))
          )
            continue;
          allowedTools.push({
            name: tool.name,
            toolId: tool.toolId,
            schema: schema.replace(
              UNSAFE_DISPLAY_CHARACTERS,
              (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
            ),
            description: safePluginText(hide(tool.description)),
            risk: disclosure.requiredRisk,
          });
        }
      })();
      return startup;
    },
    tools() {
      return this.connected ? allowedTools : [];
    },
    async begin(
      runId: string,
      scopeRev: number,
      authorization: PluginAuthorizationPort,
      signal: AbortSignal,
    ) {
      if (signal.aborted || controller.signal.aborted) return false;
      const outcome = await host.beginRun({ runId, scopeRev, agentId: 'main' }, signal);
      if (!outcome.allowed) return false;
      running = { runId, authorization };
      return true;
    },
    async end() {
      running = undefined;
      if (calls > 0) await close('run_ended_with_pending_call');
      await host.endRun();
    },
    async invoke(toolId: string, args: unknown, signal: AbortSignal): Promise<PluginToolOutcome> {
      if (signal.aborted || controller.signal.aborted) return pluginUnavailable();
      const callSignal = AbortSignal.any([signal, controller.signal]);
      calls += 1;
      try {
        const result = await host.invokePlugin(toolId, args, callSignal);
        if (
          controller.signal.aborted ||
          (!result.ok &&
            (result.dispatched ||
              result.errorCode === PLUGIN_ERROR.CALL_ABORTED ||
              result.errorCode === PLUGIN_ERROR.CALL_TIMEOUT ||
              result.errorCode === PLUGIN_ERROR.DISCONNECTED))
        ) {
          await close(
            typeof controller.signal.reason === 'string'
              ? controller.signal.reason
              : (result.errorCode ?? 'tool_call_failed'),
          );
        }
        return { ...result, summary: safePluginText(result.summary) };
      } finally {
        calls -= 1;
      }
    },
    close,
  };
}
