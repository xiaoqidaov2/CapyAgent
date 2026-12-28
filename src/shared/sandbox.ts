import { existsSync, realpathSync } from 'node:fs';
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

function findNpmCli(nodeBin: string): string | undefined {
  const candidates = [join(nodeBin, '../lib/node_modules/npm/bin/npm-cli.js')];
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!isAbsolute(dir)) continue;
    candidates.push(join(dir, '../lib/node_modules/npm/bin/npm-cli.js'));
    try {
      const resolved = realpathSync(join(dir, 'npm'));
      if (basename(resolved) === 'npm-cli.js') candidates.push(resolved);
    } catch {
      // No npm in this PATH entry.
    }
  }
  for (const candidate of candidates) {
    try {
      const resolved = realpathSync(candidate);
      if (
        basename(resolved) === 'npm-cli.js' &&
        basename(dirname(resolved)) === 'bin' &&
        existsSync(resolved)
      ) {
        return resolved;
      }
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}

export function sandboxShell(command: string) {
  const env = helperEnv();
  const args = ['shell'];
  if (env.SystemRoot !== undefined) {
    // Only the host runtime, not the user's PATH or ComSpec, is trusted here.
    // Grant the runtime directory (not just node.exe) so npm.cmd/npx.cmd and
    // node_modules/npm beside node.exe are readable inside the sandbox; the
    // native helper already adds a directory root containing node.exe to PATH.
    if (basename(process.execPath).toLowerCase() === 'node.exe')
      args.push(dirname(process.execPath));
    args.push('--', join(env.SystemRoot, 'System32', 'cmd.exe'), '/d', '/s', '/c', command);
  } else {
    const node = process.execPath;
    const bin = dirname(node);
    const systemBin = bin === '/usr/local/bin' || bin === '/usr/bin' || bin === '/bin';
    if (!process.versions.electron && isAbsolute(node) && basename(node) === 'node') {
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      let prefix = '';
      if (!systemBin) {
        env.CAPYAGENT_SHELL_NODE = node;
        // A shell function gives `node` its exact executable without adding a PATH entry.
        prefix += `node() { ${quote(node)} "$@"; }\n`;
      }
      // `npm` ships beside node (or on PATH) but the sandbox PATH is system-only,
      // so a non-system install (nvm, CI toolcache) has no npm at all. Give npm
      // the same exact-file treatment: run its npm-cli.js with the host node and
      // grant the native helper read access to that one npm package directory.
      const npmCli = findNpmCli(bin);
      if (npmCli !== undefined) {
        env.CAPYAGENT_SHELL_NPM_DIR = dirname(dirname(npmCli));
        prefix += `npm() { ${quote(node)} ${quote(npmCli)} "$@"; }\n`;
      }
      command = prefix + command;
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
