import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  open,
  opendir,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { redactSensitiveText } from '../../contracts/host.js';
import { createLinuxHost } from './host.js';

const MAX_ENTRIES = 4096;
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_ENTRY_DEPTH = 8;
const WRAPPERS =
  /^(?:sh|bash|dash|zsh|fish|csh|tcsh|ksh|ash|busybox|env|sudo|pkexec|doas|su|xargs|node(?:js)?|bun|deno|python[\d.]*|perl[\d.]*|ruby[\d.]*|lua[\d.]*|php[\d.]*|ld-linux[^/]*|xdg-open|gtk-launch|gio)$/u;

export type LinuxShortcut = {
  name: string;
  source: string;
  targetPath: string;
  argv: readonly string[];
  launchIdentity: string;
  description?: string;
};

function trusted(uid: number, mode: number): boolean {
  return (uid === 0 || uid === process.getuid?.()) && (mode & 0o022) === 0;
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

async function trustedParents(path: string, boundary = '/'): Promise<boolean> {
  for (let directory = dirname(path); within(boundary, directory); directory = dirname(directory)) {
    const info = await stat(directory);
    if (
      !info.isDirectory() ||
      (!trusted(info.uid, info.mode) && !(info.uid === 0 && (info.mode & 0o1000) !== 0))
    )
      return false;
    if (directory === boundary) return true;
  }
  return false;
}

function unescapeDesktop(value: string): string | undefined {
  const escapes: Readonly<Record<string, string>> = {
    s: ' ',
    n: '\n',
    t: '\t',
    r: '\r',
    '\\': '\\',
  };
  let bad = false;
  const parsed = value.replace(/\\(.|$)/gu, (_all, ch: string) => {
    if (!Object.hasOwn(escapes, ch)) bad = true;
    return escapes[ch] ?? '';
  });
  return bad ? undefined : parsed;
}

function parseExec(value: string, name: string): string[] | undefined {
  const command = unescapeDesktop(value);
  if (command === undefined || /\p{Cc}/u.test(command)) return undefined;
  let quoted = false,
    present = false,
    word = '';
  const words: string[] = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '"') {
      quoted = !quoted;
      present = true;
    } else if (ch === '\\') {
      const escaped = command[++i];
      if (!quoted || escaped === undefined || !'"$`\\'.includes(escaped)) return undefined;
      word += escaped;
      present = true;
    } else if (ch === ' ' && !quoted) {
      if (present) words.push(word);
      present = false;
      word = '';
    } else if (ch !== undefined) {
      if (/[<>|&;$*?#()'`~]/u.test(ch) && !quoted) return undefined;
      word += ch;
      present = true;
    }
  }
  if (present) words.push(word);
  if (quoted || words.length > 128) return undefined;
  const result: string[] = [];
  for (const [i, token] of words.entries()) {
    if (i > 0 && /^%[fFuU]$/u.test(token)) continue; // no caller-supplied file or URI
    if (i > 0 && token === '%c') {
      result.push(name);
      continue;
    }
    if (/%/u.test(token.replaceAll('%%', ''))) return undefined;
    result.push(token.replaceAll('%%', '%'));
  }
  return result;
}

async function executable(
  command: string,
  env: NodeJS.ProcessEnv,
): Promise<{ path: string; identity: string } | undefined> {
  if (command === '' || (!isAbsolute(command) && command.includes('/'))) return undefined;
  const candidates = isAbsolute(command)
    ? [command]
    : (env.PATH ?? '/usr/bin:/bin')
        .split(':')
        .filter(isAbsolute)
        .slice(0, 64)
        .map((root) => join(root, command));
  for (const candidate of candidates) {
    try {
      const path = await realpath(candidate);
      if (WRAPPERS.test(basename(candidate)) || WRAPPERS.test(basename(path))) return undefined;
      if (!(await trustedParents(path))) continue;
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat({ bigint: true });
        if (
          !info.isFile() ||
          !trusted(Number(info.uid), Number(info.mode)) ||
          (info.mode & 0o6000n) !== 0n
        )
          continue;
        const magic = Buffer.allocUnsafe(4);
        if ((await handle.read(magic)).bytesRead !== 4 || magic.readUInt32BE() !== 0x7f454c46)
          continue;
        const opened = `/proc/self/fd/${handle.fd}`;
        if ((await realpath(opened)) !== path) continue;
        await access(opened, constants.X_OK);
        return {
          path,
          identity: `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
        };
      } finally {
        await handle.close();
      }
    } catch {
      // A missing candidate is normal while searching a fixed, absolute PATH.
    }
  }
  return undefined;
}

async function parseEntry(
  file: string,
  root: string,
  env: NodeJS.ProcessEnv,
): Promise<LinuxShortcut | undefined> {
  try {
    if (!within(root, file) || !(await trustedParents(file, root))) return undefined;
    const source = await realpath(file);
    if (source !== file) return undefined;
    const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let entry: string;
    let fileIdentity: string;
    try {
      const info = await fd.stat({ bigint: true });
      if (
        !info.isFile() ||
        info.size > MAX_ENTRY_BYTES ||
        !trusted(Number(info.uid), Number(info.mode))
      )
        return undefined;
      const data = Buffer.allocUnsafe(Number(info.size) + 1);
      const { bytesRead } = await fd.read(data, 0, data.length, 0);
      if (bytesRead !== Number(info.size) || (await realpath(`/proc/self/fd/${fd.fd}`)) !== source)
        return undefined;
      entry = data.toString('utf8', 0, bytesRead);
      fileIdentity = `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${createHash('sha256').update(data.subarray(0, bytesRead)).digest('hex')}`;
    } finally {
      await fd.close();
    }
    const keys = new Map<string, string>();
    let general = false;
    for (const raw of entry.split(/\r?\n/u)) {
      const line = raw.trim();
      if (line.startsWith('[')) {
        if (general) break;
        general = line === '[Desktop Entry]';
      } else if (general && !line.startsWith('#')) {
        const split = line.indexOf('=');
        if (split < 1) continue;
        const key = line.slice(0, split);
        if (keys.has(key)) return undefined;
        keys.set(key, line.slice(split + 1));
      }
    }
    if (
      keys.get('Type') !== 'Application' ||
      keys.get('Path') ||
      ['Hidden', 'NoDisplay', 'Terminal', 'DBusActivatable'].some(
        (key) => keys.has(key) && keys.get(key) !== 'false',
      )
    )
      return undefined;
    const rawName = keys.get('Name'),
      command = keys.get('Exec');
    if (rawName === undefined || command === undefined) return undefined;
    const name = unescapeDesktop(rawName);
    if (name === undefined || !name || /[\p{Cc}\p{Cf}]/u.test(name)) return undefined;
    const tokens = parseExec(command, name);
    const program = tokens?.shift();
    if (program === undefined || tokens === undefined) return undefined;
    const exe = await executable(program, env);
    if (exe === undefined) return undefined;
    const tryExec = keys.get('TryExec');
    if (tryExec !== undefined && (await executable(tryExec, env)) === undefined) return undefined;
    const description = keys
      .get('Comment')
      ?.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .slice(0, 240);
    return {
      name,
      source,
      targetPath: exe.path,
      argv: tokens,
      launchIdentity: `${fileIdentity}:${exe.identity}`,
      ...(description === undefined ? {} : { description }),
    };
  } catch {
    // Entries can disappear concurrently and optional locations need not exist.
    return undefined;
  }
}

function applicationRoots(env: NodeJS.ProcessEnv): string[] {
  const local =
    env.XDG_DATA_HOME ?? (env.HOME === undefined ? '' : join(env.HOME, '.local', 'share'));
  return [
    ...new Set(
      [local, ...(env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':')]
        .filter(isAbsolute)
        .map((root) => join(root, 'applications')),
    ),
  ];
}

export async function readLinuxShortcuts(
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<LinuxShortcut[]> {
  const env = options.env ?? process.env;
  const entries: LinuxShortcut[] = [];
  const claimed = new Set<string>();
  const roots = new Set<string>();
  let visited = 0;
  for (const configured of applicationRoots(env)) {
    options.signal?.throwIfAborted();
    const root = await realpath(configured).catch(() => undefined);
    if (root === undefined || roots.has(root) || !(await trustedParents(join(root, 'entry'))))
      continue;
    roots.add(root);
    const pending = [{ folder: root, depth: 0 }];
    const local = new Map<string, LinuxShortcut | undefined>();
    while (pending.length > 0) {
      options.signal?.throwIfAborted();
      const current = pending.pop();
      if (
        current === undefined ||
        (await realpath(current.folder).catch(() => undefined)) !== current.folder
      )
        continue;
      const dir = await opendir(current.folder).catch(() => undefined);
      if (dir === undefined) continue;
      for await (const file of dir) {
        options.signal?.throwIfAborted();
        if (++visited > MAX_ENTRIES)
          throw new CapyAgentError(
            ERROR.ENVIRONMENT_UNSUPPORTED,
            'XDG 启动项目录超出安全扫描上限，不能确认候选是否唯一',
          );
        const full = join(current.folder, file.name);
        if (
          file.isDirectory() &&
          current.depth < MAX_ENTRY_DEPTH &&
          (await trustedParents(join(full, 'entry'), root))
        ) {
          pending.push({ folder: full, depth: current.depth + 1 });
        }
        if (!file.name.endsWith('.desktop')) continue;
        const id = relative(root, full).replaceAll('/', '-');
        if (claimed.has(id)) continue;
        const parsed =
          !local.has(id) && file.isFile() ? await parseEntry(full, root, env) : undefined;
        local.set(id, parsed);
      }
    }
    for (const [id, entry] of local) {
      claimed.add(id);
      if (entry !== undefined) entries.push(entry);
    }
  }
  return entries.sort(compareShortcuts);
}

function compareShortcuts(a: LinuxShortcut, b: LinuxShortcut): number {
  return a.source.localeCompare(b.source, 'en');
}

/** Prepare a byte-pinned launch before asking. Approval is consumed by Host only just before spawn. */
export async function prepareLinuxDesktopLaunch(
  launch: {
    executable: string;
    args: readonly string[];
    cwd?: string;
    source?: string;
    identity?: string;
  },
  {
    workspaceRoot,
    signal,
    env,
  }: { workspaceRoot: string; signal: AbortSignal; env?: NodeJS.ProcessEnv },
) {
  if (launch.source === undefined || launch.identity === undefined || launch.cwd !== undefined) {
    throw new CapyAgentError(
      ERROR.AUTHORIZATION_REQUIRED,
      '仅可启动来自受信 XDG 启动项、且未指定其他工作目录的应用',
    );
  }
  const check = async () => {
    signal.throwIfAborted();
    const current = (
      await readLinuxShortcuts({ ...(env === undefined ? {} : { env }), signal })
    ).find((entry) => entry.source === launch.source);
    if (
      current === undefined ||
      current.launchIdentity !== launch.identity ||
      current.targetPath !== launch.executable ||
      current.argv.length !== launch.args.length ||
      current.argv.some((arg, i) => arg !== launch.args[i])
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        '启动项、可执行文件或参数已变化，请重新发现并审批',
      );
    }
  };
  await check();
  const pinned = createLinuxHost({
    workspaceRoot,
    allowedRoots: [workspaceRoot],
    allowedExecutables: [launch.executable],
  });
  const identity = await pinned.executableIdentity({ executable: launch.executable });
  if (identity.realPath !== launch.executable)
    throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, '启动程序路径无法核实');
  return {
    exeHash: identity.sha256,
    async dispatch(beforeSpawn: () => void) {
      await check();
      const result = await pinned.launch({
        executable: identity.realPath,
        args: [...launch.args],
        signal,
        beforeSpawn,
      });
      const fact = result.pid === undefined ? undefined : await readLinuxProcess(result.pid);
      if (fact?.parentPid !== process.pid || fact.executablePath !== identity.realPath) {
        throw new CapyAgentError(
          ERROR.DEVICE_BINDING_MISMATCH,
          '已尝试启动，但无法确认新进程身份；请先核对，不要自动重试',
          { detail: 'launch_outcome_uncertain' },
        );
      }
      return { ...result, linuxStartTick: fact.linuxStartTick };
    },
  };
}

export function displayDesktopLabel(value: string): string {
  return redactSensitiveText(value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim());
}

export type LinuxProcess = {
  pid: number;
  parentPid: number;
  processName: string;
  linuxStartTick: string;
  executablePath: string;
};

/** Only identity and ancestry; never reads argv or environment. */
export async function readLinuxProcess(pid: number): Promise<LinuxProcess | undefined> {
  try {
    const root = `/proc/${pid}`;
    const fd = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if ((await fd.stat()).uid !== process.getuid?.()) return undefined;
      const handle = `/proc/self/fd/${fd.fd}`;
      const snapshot = await readFile(`${handle}/stat`, 'utf8');
      const fields = snapshot.slice(snapshot.lastIndexOf(')') + 2).split(' ');
      const linuxStartTick = fields[19],
        parentPid = Number(fields[1]);
      const executablePath = await readlink(`${handle}/exe`);
      if (
        !linuxStartTick ||
        !/^\d+$/u.test(linuxStartTick) ||
        !Number.isSafeInteger(parentPid) ||
        !executablePath.startsWith('/') ||
        executablePath.endsWith(' (deleted)')
      )
        return undefined;
      return {
        pid,
        parentPid,
        linuxStartTick,
        executablePath,
        processName: basename(executablePath),
      };
    } finally {
      await fd.close();
    }
  } catch {
    return undefined; // exited, not our namespace, or inaccessible
  }
}

export async function readLinuxProcesses(signal?: AbortSignal): Promise<LinuxProcess[]> {
  const entries = (await readdir('/proc')).filter((name) => /^\d+$/u.test(name));
  if (entries.length > MAX_ENTRIES)
    throw new CapyAgentError(
      ERROR.ENVIRONMENT_UNSUPPORTED,
      '进程数量超出身份扫描上限，无法可靠归属新窗口',
    );
  const processes: LinuxProcess[] = [];
  for (let from = 0; from < entries.length; from += 32) {
    signal?.throwIfAborted();
    const batch = await Promise.all(
      entries.slice(from, from + 32).map((name) => readLinuxProcess(Number(name))),
    );
    for (const process of batch) if (process !== undefined) processes.push(process);
  }
  return processes;
}
