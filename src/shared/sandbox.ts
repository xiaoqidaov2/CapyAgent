import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import process from 'node:process';

const windows = process.platform === 'win32';
// Executables must be outside Electron's virtual filesystem. Never search PATH or cwd.
const directory = import.meta.dirname.endsWith(`${sep}main${sep}chunks`)
  ? join(import.meta.dirname, '../../shared')
  : join(import.meta.dirname, '../shared');
const executable = join(
  process.versions.electron
    ? directory.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
    : directory,
  windows ? 'capyagent-sandbox.exe' : 'capyagent-sandbox',
);

function helperEnv(): Record<string, string> {
  if (process.platform === 'linux') return { CAPYAGENT_SANDBOX_HOST_PID: String(process.pid) };
  const root = process.env.SystemRoot;
  if (!windows || !root || !isAbsolute(root)) throw new Error('Sandbox unavailable');
  return { SystemRoot: root, PATH: join(root, 'System32') };
}

export function sandboxShell(command: string) {
  const env = helperEnv();
  const args = ['shell'];
  if (env.SystemRoot !== undefined) {
    // Only the host runtime, not the user's PATH or ComSpec, is trusted here.
    if (basename(process.execPath).toLowerCase() === 'node.exe') args.push(process.execPath);
    args.push('--', join(env.SystemRoot, 'System32', 'cmd.exe'), '/d', '/s', '/c', command);
  } else {
    const node = process.execPath;
    const bin = dirname(node);
    if (
      !process.versions.electron &&
      isAbsolute(node) &&
      basename(node) === 'node' &&
      bin !== '/usr/local/bin' &&
      bin !== '/usr/bin' &&
      bin !== '/bin'
    ) {
      env.CAPYAGENT_SHELL_NODE = node;
      // A shell function gives `node` its exact executable without adding a PATH entry.
      command = `node() { '${node.replaceAll("'", "'\\''")}' "$@"; }\n${command}`;
    }
    args.push('--', '/bin/sh', '-c', command);
  }
  return { executable, args, env };
}

function addWindowsReadGrant(env: Record<string, string>, index: number, file: string) {
  if (!file || file.length > 32_766 || file.includes('\0')) {
    throw new Error('Invalid Windows sandbox read grant');
  }
  env[`CAPYAGENT_SANDBOX_READ_${String(index).padStart(4, '0')}`] = file;
}

export function sandboxPlugin(
  target: string,
  argv: string[],
  files: string[],
  credential: string | undefined,
) {
  const env = helperEnv();
  if (credential !== undefined) env.CAPYAGENT_MCP_CREDENTIAL = credential;
  if (windows) {
    // Keep the grant list out of both Windows command lines. Match the bounds
    // and indexed variables in the native helper's ReadGrantEnvironment.
    const count = files.length + 1;
    if (count > 8_192) throw new Error('Too many Windows sandbox read grants');
    env.CAPYAGENT_SANDBOX_READ_COUNT = String(count);
    let index = 0;
    addWindowsReadGrant(env, index++, target);
    for (const file of files) addWindowsReadGrant(env, index++, file);
    return { command: executable, args: ['stdio', '--', target, ...argv], env };
  }
  return { command: executable, args: ['stdio', target, ...files, '--', target, ...argv], env };
}
