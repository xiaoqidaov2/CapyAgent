import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { parseCredentialRef } from '../app/credential-vault.js';
import { isCredentialEnvName, redactSensitiveText } from '../contracts/host.js';
import {
  persistedPluginServersSchema,
  type ServerSpec,
  serverSpecSchema,
} from '../contracts/plugin.js';
import { type PluginManifest, pluginManifestSchema } from '../contracts/plugin-manifest.js';
import { isErrnoCode, withDataRootLock, writeFileAtomic } from '../core/trace/fs-utils.js';

export type CliPluginSpec = Pick<ServerSpec, 'id' | 'version' | 'manifestHash'> &
  (
    | { readonly transport: 'stdio'; readonly exeAndArgs: [string, ...string[]] }
    | { readonly transport: 'https'; readonly endpoint: string; readonly credentialRef?: string }
  );

export function parsePluginServer(input: unknown): CliPluginSpec {
  const parsed = serverSpecSchema.safeParse(input);
  if (!parsed.success) throw new Error('MCP 服务规格不合法。');
  const { id, version, manifestHash, transport, exeAndArgs, endpoint, credentialRef } = parsed.data;
  const binding = { id, version, manifestHash };
  if (transport === 'stdio') {
    if (credentialRef !== undefined) throw new Error('stdio 服务不接收凭据库中的密钥。');
    const [command, ...args] = exeAndArgs ?? [];
    if (
      command === undefined ||
      !isAbsolute(command) ||
      exeAndArgs?.some((arg) => /\p{Cc}/u.test(arg))
    ) {
      throw new Error('stdio 必须指定绝对可执行路径，且参数不能包含控制字符。');
    }
    if (
      exeAndArgs?.some((arg) => {
        const option = /^--?([^=: ]+)/u.exec(arg)?.[1];
        return (
          (option !== undefined && isCredentialEnvName(option.replaceAll('-', '_'))) ||
          redactSensitiveText(arg) !== arg
        );
      })
    ) {
      throw new Error('请勿在 stdio 命令行参数中填写凭据。');
    }
    return { ...binding, transport, exeAndArgs: [command, ...args] };
  }
  if (
    endpoint === undefined ||
    /[?#\p{Cc}]/u.test(endpoint) ||
    endpoint.trim() !== endpoint ||
    redactSensitiveText(endpoint) !== endpoint
  ) {
    throw new Error('HTTPS 服务地址不能含查询参数、片段、控制字符、凭据或首尾空格。');
  }
  if (credentialRef !== undefined) {
    try {
      parseCredentialRef(credentialRef);
    } catch {
      throw new Error('credentialRef 必须是凭据库的绑定引用，不能填写密钥。');
    }
  }
  return {
    ...binding,
    transport,
    endpoint,
    ...(credentialRef === undefined ? {} : { credentialRef }),
  };
}

export async function readPluginJson(
  file: string,
  missing?: readonly [] | object,
): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (missing !== undefined && isErrnoCode(error, 'ENOENT')) return missing;
    throw new Error('无法读取 MCP 配置文件。');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('MCP 配置文件不是合法的 JSON。');
  }
}

export async function readPluginServers(dataRoot: string): Promise<ServerSpec[]> {
  const input = await readPluginJson(join(dataRoot, 'plugins.json'), {
    schemaVersion: 1,
    servers: [],
  });
  const parsed = persistedPluginServersSchema.safeParse(input);
  if (!parsed.success) throw new Error('plugins.json 不合法或版本未知。');
  return parsed.data.servers;
}

export async function updatePluginServers(
  dataRoot: string,
  update: (servers: ServerSpec[]) => ServerSpec[],
): Promise<void> {
  await withDataRootLock(dataRoot, async () => {
    const servers = update(await readPluginServers(dataRoot));
    await writeFileAtomic(
      join(dataRoot, 'plugins.json'),
      `${JSON.stringify({ schemaVersion: 1, servers }, null, 2)}\n`,
      0o600,
    );
  });
}

export async function readPluginManifests(dataRoot: string): Promise<Map<string, PluginManifest>> {
  const input = await readPluginJson(join(dataRoot, 'plugin-manifests.json'), []);
  const manifests =
    input !== null && typeof input === 'object' && 'manifests' in input ? input.manifests : input;
  const checked = new Map<string, PluginManifest>();
  if (!Array.isArray(manifests)) throw new Error('plugin-manifests.json 必须包含清单数组。');
  for (const manifest of manifests) {
    const parsed = pluginManifestSchema.safeParse(manifest);
    if (!parsed.success || checked.has(parsed.data.serverId)) {
      throw new Error('plugin-manifests.json 含无效或重复的清单。');
    }
    checked.set(parsed.data.serverId, parsed.data);
  }
  return checked;
}
