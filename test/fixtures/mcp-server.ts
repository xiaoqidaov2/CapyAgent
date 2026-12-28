import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import type { PluginToolCatalogEntry } from '../../src/core/loop/tool-registry.js';

/**
 * Local MCP fixture server for T21 transport tests.
 *
 * Runs as a real independent stdio child process or as a controlled local HTTPS
 * Streamable HTTP server. Modes cover normal catalogs, changed catalog files,
 * invalid schemas, duplicate tools, oversized catalogs, hanging handshakes and
 * process crashes.
 */

export type FixtureMode =
  | 'normal'
  | 'bad-schema'
  | 'too-many-tools'
  | 'duplicate-tool'
  | 'empty'
  | 'hang'
  | 'crash-on-start';

export const FIXTURE_TOOL_CATALOG: readonly PluginToolCatalogEntry[] = [
  {
    toolId: 'echo',
    description: 'Echo text back with a prefix.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1 } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    toolId: 'add',
    description: 'Add two finite numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number' },
        b: { type: 'number' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    },
  },
  {
    toolId: 'slow',
    description: 'Wait for a bounded number of milliseconds.',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 0, maximum: 10_000 } },
      additionalProperties: false,
    },
  },
  {
    toolId: 'crash',
    description: 'Terminate the stdio fixture process without replying.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    toolId: 'credential',
    description: 'Return the per-server injected credential marker.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    toolId: 'readText',
    description: 'Read a permitted UTF-8 text file from disk.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', minLength: 1 } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

const BAD_SCHEMA_ENTRY: PluginToolCatalogEntry = {
  toolId: 'bad',
  description: 'Tool with an invalid JSON schema type.',
  inputSchema: {
    type: 'object',
    properties: { value: { type: 'not-a-json-type' } },
  },
};

export function fixtureCatalog(mode: FixtureMode = 'normal'): PluginToolCatalogEntry[] {
  switch (mode) {
    case 'bad-schema':
      return [BAD_SCHEMA_ENTRY];
    case 'duplicate-tool':
      return [FIXTURE_TOOL_CATALOG[0]!, { ...FIXTURE_TOOL_CATALOG[0]! }];
    case 'empty':
      return [];
    case 'too-many-tools':
      return Array.from({ length: 129 }, (_, index) => ({
        toolId: `tool${index}`,
        description: `Generated tool ${index}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }));
    default:
      return [...FIXTURE_TOOL_CATALOG];
  }
}

function toRawTool(entry: PluginToolCatalogEntry): Record<string, unknown> {
  return {
    name: entry.toolId,
    description: entry.description,
    inputSchema: entry.inputSchema,
    ...(entry.annotations === undefined ? {} : { annotations: entry.annotations }),
  };
}

function readCatalogFile(filePath: string): PluginToolCatalogEntry[] | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return undefined;
    return parsed as PluginToolCatalogEntry[];
  } catch {
    return undefined;
  }
}

export type FixtureServerOptions = {
  readonly name?: string;
  readonly version?: string;
  readonly mode?: FixtureMode;
  readonly catalogFile?: string;
  readonly capturedAuth?: string | undefined;
};

export function createFixtureServer(options: FixtureServerOptions = {}): Server {
  const mode = options.mode ?? 'normal';
  const server = new Server(
    {
      name: options.name ?? 'capyagent-mcp-fixture',
      version: options.version ?? '1.0.0',
    },
    { capabilities: { tools: { listChanged: true } } },
  );

  const entries = (): PluginToolCatalogEntry[] => {
    if (options.catalogFile !== undefined) {
      const fromFile = readCatalogFile(options.catalogFile);
      if (fromFile !== undefined) return fromFile;
    }
    return fixtureCatalog(mode);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: entries().map(toRawTool),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    if (name === 'echo') {
      return {
        content: [{ type: 'text', text: `echo:${String(args.text ?? '')}` }],
      };
    }
    if (name === 'add') {
      const a = typeof args.a === 'number' ? args.a : 0;
      const b = typeof args.b === 'number' ? args.b : 0;
      return { content: [{ type: 'text', text: String(a + b) }] };
    }
    if (name === 'slow') {
      const ms = typeof args.ms === 'number' ? Math.max(0, Math.min(10_000, args.ms)) : 500;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
      return { content: [{ type: 'text', text: `slept:${ms}` }] };
    }
    if (name === 'crash') {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
      process.exit(1);
    }
    if (name === 'credential') {
      const value = options.capturedAuth ?? process.env.CAPYAGENT_MCP_CREDENTIAL ?? '';
      return { content: [{ type: 'text', text: value }] };
    }
    if (name === 'readText') {
      const filePath = typeof args.path === 'string' ? args.path : '';
      if (filePath.length === 0) {
        return { isError: true, content: [{ type: 'text', text: 'path is required' }] };
      }
      try {
        return { content: [{ type: 'text', text: readFileSync(filePath, 'utf8') }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'unreadable' }] };
      }
    }
    throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
  });
  return server;
}

/* ------------------------------------------------------- controlled HTTPS */

const TLS_TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC6JXk4xWaU98Hd
lPH39Rf4GjsSmH7SCgoZyx6/DqPW0W+aOEpG30xt0qSDqikM3fwxgpYsgaIlHlyx
fG1IZjxR+iK3lYg/+MDOsPTV79oVPGwyl7Yo3k2B0oThpE0PtmfCquPS0jzbqvYY
liND7/2mbwGlmRQbzPXrQYBG1f0lMkphEjTkB4KyYnsE9uubmjKGAuFT1uzFtyez
bie3inPWqEh9MqAaGUt70JXvXDVH49dJXglQ5WsCeRRde6k0UFyLOfcTcmPKUfli
m4j6YVJFaf5MmIStVRyNOqXssRZEEJELP4ASHEWWEVAvJT300kw9feXBo5spnX2b
n2CWS8v5AgMBAAECggEAJiEVbNnQiqyaVylSjCQ18fHrjkJS3fLFAWYQKPoWeOMD
HX+wxUYpqWhHnxmsmXBiH4EcgkbWgAxxV8DBQN6CNheK43h7hYEOe3gXWrgr/4QW
NKHLZCEvFqvY4MBvMYv/QoqPKqi6YxOon74nQJwI5L3hxDowOoaYDAWpgTkFhsfm
B6zLxhrZHmpriTa1O07ttzk3/tlGW+MzlceXdHNTRnNpD8qNSqQ1n0g2InkEGrQ5
jgtq34vioMFdJodPN1VijWd36115XNwOHb9N624ZzLIBi9sDXLRyRCEGp7arM2bO
DXogJT2xhoj9zQN7TDWf2gQnMbW/KmFF09bwBe+1ZQKBgQDoFeWsKAK+aY2QYFF0
bB2EbN97NXiNlH4rbXBstikqZAGnMoPz44CcB4Cp0GhWD394awC9TF/V6oyYMduo
qWz8Zc+AnFi5c4xfVSHv0sEpToB/XTE2CdKqkbmjeUpqpaDtGhcGxciGMs/hZBKn
eeHb1ltCSUo2wv76eRSc/cO5hQKBgQDNU8N23188M3GpwBGvFEpKwBP4zbPJevvs
htg/rxLPR8cv38AFIMj+fW+CMXnpzMdbm3Z3Ukxqtmje5c5MoQRXFlEbmtM54vO2
ofvfHjbWREcjmioX3GAFDahiNfhzzy3HQ4XMxlNXkQN/JUmIMDvuXyKnUyn0CI7I
/G9pKeb45QKBgA6JeJZc9zcIE4bskY2STBMEYscr5T4xA+oic71Ld66hDv1zC5LW
ODMNwUBhvndNhzV6tlQlGYejpmTOEq0w15PDqMisgl4zX6KFCZglAlZdBW103+U7
nkdy00brDP87GqZfUPvqnZHSUvUSOJzm5H/JoHO5dX2Snzf/J4xh1MWlAoGAGALj
qNMWYAPkFuXPK5pD1doAe+gSTk2DiHV8dHYUzQin0oFoAzGCT8B7ec4vY5f++EeF
4w5MwW3zdZ2KMovh5g1GDuRcLzjLJ2BqA/2UjBoP96nfokqzL+QY/OMy2tgvkk3j
J79Jn8PllMjXgIWjfIzDkK25CkC18esTXEj6KcECgYEAmWYTOf0jDXN3KotzuSrc
9YktE2Yws73GHJZgqQ9bX6EDIFr8nMab6fhVIXaCeFQA5X2Uf1qSfnCPwJLqgQAH
jLDxk6WFYKFH03er5qN7f1+qP+6E2W18fMX3fLKeyUWVYHR8mlfXrhGcDZJdc+46
/5vP+tN3x2DSipo4/XmBvJ4=
-----END PRIVATE KEY-----`;

const TLS_TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUcVKf/ztbeOkbjEQ83xu93Z2GZYIwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIyMzEzNDYyMFoXDTM2MTIy
MDEzNDYyMFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAuiV5OMVmlPfB3ZTx9/UX+Bo7Eph+0goKGcsevw6j1tFv
mjhKRt9MbdKkg6opDN38MYKWLIGiJR5csXxtSGY8Ufoit5WIP/jAzrD01e/aFTxs
Mpe2KN5NgdKE4aRND7Znwqrj0tI826r2GJYjQ+/9pm8BpZkUG8z160GARtX9JTJK
YRI05AeCsmJ7BPbrm5oyhgLhU9bsxbcns24nt4pz1qhIfTKgGhlLe9CV71w1R+PX
SV4JUOVrAnkUXXupNFBcizn3E3JjylH5YpuI+mFSRWn+TJiErVUcjTql7LEWRBCR
Cz+AEhxFlhFQLyU99NJMPX3lwaObKZ19m59glkvL+QIDAQABo28wbTAdBgNVHQ4E
FgQUlZD3l796rpnBQ1Sl1gK8Pm4Zv0kwHwYDVR0jBBgwFoAUlZD3l796rpnBQ1Sl
1gK8Pm4Zv0kwDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2Nh
bGhvc3QwDQYJKoZIhvcNAQELBQADggEBAE05eVa76wJVf8G9Fn5STtuiACwAXhfa
wVKVe2TmYBfDmS8E1wldiCJk1/S69BbFYJtXun3TZ5Npkj2iaZsTb5KAl9CJCvkI
yCSrd2iUMohIxA8+2RN0EK25kREZpDKlcXS9GjnfOoTZITDmKMKN99YxoInw2S+u
kkY+RXCFHz8SRQPX2UlCN3EH8qeD7c9CEOakIyuaR6yJfnJc67IdREJCsOZPKaQt
znzjVQZtDdsXNuRJEQ1E3jr1rudNDvQy7fG7A586Hdg0AteO3LB32AXFmANFNBMw
3v4AThsXpQHstLyHjcAszrXgacBeE7IWhO2+Gm0JCROPGYSeID6BeQY=
-----END CERTIFICATE-----`;

export type HttpsFixtureOptions = FixtureServerOptions & {
  readonly requireBearer?: string;
};

export type HttpsFixture = {
  readonly url: string;
  readonly port: number;
  readonly authHeaders: Array<string | undefined>;
  requestCount(): number;
  close(): Promise<void>;
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startHttpsFixture(options: HttpsFixtureOptions = {}): Promise<HttpsFixture> {
  const authHeaders: Array<string | undefined> = [];
  let requestCount = 0;
  const httpsServer = createHttpsServer({ key: TLS_TEST_KEY, cert: TLS_TEST_CERT }, (req, res) => {
    requestCount += 1;
    authHeaders.push(req.headers.authorization);
    if (options.requireBearer !== undefined) {
      if (req.headers.authorization !== `Bearer ${options.requireBearer}`) {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer',
        });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Unauthorized' },
            id: null,
          }),
        );
        return;
      }
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Method not allowed' },
          id: null,
        }),
      );
      return;
    }
    void (async () => {
      try {
        const body = await readBody(req);
        let parsed: unknown;
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32700, message: 'Parse error' },
              id: null,
            }),
          );
          return;
        }
        const server = createFixtureServer({
          ...options,
          capturedAuth: req.headers.authorization,
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        await server.connect(transport);
        const close = (): void => {
          void transport.close();
          void server.close();
        };
        res.on('close', close);
        await transport.handleRequest(req, res, parsed);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: {
                code: -32603,
                message: error instanceof Error ? error.message : 'Internal error',
              },
              id: null,
            }),
          );
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    httpsServer.once('error', reject);
    httpsServer.listen(0, '127.0.0.1', () => {
      httpsServer.off('error', reject);
      resolve();
    });
  });
  const address = httpsServer.address();
  if (address === null || typeof address === 'string') {
    httpsServer.close();
    throw new Error('HTTPS fixture did not bind a TCP port');
  }
  const port = address.port;
  return {
    url: `https://127.0.0.1:${port}/mcp`,
    port,
    authHeaders,
    requestCount: () => requestCount,
    close: async () => {
      httpsServer.closeAllConnections();
      await new Promise<void>((resolve) => {
        httpsServer.close(() => resolve());
      });
    },
  };
}

/** HTTPS fetch adapter for the self-signed local fixture only. */
export function insecureHttpsFetch(): FetchLike {
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = input instanceof URL ? input : new URL(input);
      const method = init.method ?? 'GET';
      const headers = new Headers(init.headers);
      const body = init.body;
      const request = httpsRequest(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port,
          path: `${url.pathname}${url.search}`,
          method,
          headers: Object.fromEntries(headers.entries()),
          rejectUnauthorized: false,
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const responseHeaders = new Headers();
            for (const [key, value] of Object.entries(response.headers)) {
              if (value === undefined) continue;
              if (Array.isArray(value)) {
                for (const item of value) responseHeaders.append(key, item);
              } else {
                responseHeaders.set(key, value);
              }
            }
            resolve(
              new Response(new Uint8Array(Buffer.concat(chunks)), {
                status: response.statusCode ?? 500,
                statusText: response.statusMessage ?? '',
                headers: responseHeaders,
              }),
            );
          });
          response.on('error', reject);
        },
      );
      request.on('error', reject);
      const signal = init.signal;
      if (signal !== undefined && signal !== null) {
        if (signal.aborted) {
          request.destroy(new Error('aborted'));
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal.addEventListener(
          'abort',
          () => {
            request.destroy(new Error('aborted'));
          },
          { once: true },
        );
      }
      if (body !== undefined && body !== null) {
        if (typeof body === 'string') {
          request.write(body);
        } else if (body instanceof Uint8Array) {
          request.write(body);
        } else {
          request.write(String(body));
        }
      }
      request.end();
    });
}

/* ------------------------------------------------------------- CLI mode */

type CliArgs = {
  readonly mode: FixtureMode;
  readonly version: string;
  readonly catalogFile: string | undefined;
};

function parseCliArgs(argv: readonly string[]): CliArgs {
  let mode: FixtureMode = 'normal';
  let version = '1.0.0';
  let catalogFile: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === '--mode' && next !== undefined) {
      mode = next as FixtureMode;
      index += 1;
    } else if (arg === '--version' && next !== undefined) {
      version = next;
      index += 1;
    } else if (arg === '--catalog-file' && next !== undefined) {
      catalogFile = next;
      index += 1;
    }
  }
  return { mode, version, catalogFile };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.mode === 'crash-on-start') {
    process.exit(1);
  }
  if (args.mode === 'hang') {
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
    return;
  }
  const server = createFixtureServer({
    version: args.version,
    mode: args.mode,
    ...(args.catalogFile === undefined ? {} : { catalogFile: args.catalogFile }),
  });
  await server.connect(new StdioServerTransport());
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && path.resolve(invokedPath) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.exit(1);
  });
}
