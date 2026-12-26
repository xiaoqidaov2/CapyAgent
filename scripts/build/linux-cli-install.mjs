#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const FORMAT = 'capyagent-linux-dir-v1';
export const MANIFEST = 'PACKAGE-MANIFEST.json';
export const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export const SANDBOX_FILE = 'dist/src/shared/capyagent-sandbox';
const SANDBOX_FILES = [SANDBOX_FILE, 'sources/capyagent-sandbox.c'];
export const DESKTOP_FILES = [
  'dist/src/device/linux/native/capyagent-x11',
  'dist/src/device/linux/capyagent-portal',
];
const REQUIRED = [
  'INSTALL.txt',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'bin/capyagent',
  'dist/src/app/worker-entry.js',
  'dist/src/cli/chat.js',
  'dist/src/cli/index.js',
  'dist/src/cli/worker.js',
  'install.mjs',
  'package.json',
  'resources/templates/README.md',
];
const SHA256 = /^[a-f0-9]{64}$/;
const VERSION_ID = /^(\d+\.\d+\.\d+)-([a-f0-9]{64})$/;
const PATH_PART = /^[a-zA-Z0-9@_+-][a-zA-Z0-9@._+-]*$/;
const EXECUTABLES = new Set(['bin/capyagent', SANDBOX_FILE, ...DESKTOP_FILES]);
const MAX_FILE = 64 * 1024 * 1024;
const MAX_PACKAGE = 512 * 1024 * 1024;
const MARKER = '.managed-by-capyagent-linux';
const LAUNCHER_TARGET = '../lib/capyagent-linux/current/bin/capyagent';

const HELP = `CapyAgent Linux 本地安装管理（不下载、不迁移用户数据）

  node install.mjs verify <包目录> --manifest-sha256 <可信的清单 SHA-256>
  node install.mjs install <包目录> --manifest-sha256 <可信的清单 SHA-256> [--prefix <目录>]
  node install.mjs status [--prefix <目录>]
  node install.mjs rollback <status 中显示的完整版本 ID> [--prefix <目录>]
  node install.mjs uninstall [--prefix <目录>]

默认安装前缀：~/.local。不使用 sudo；将 <前缀>/bin 加入 PATH。`;

export function linuxTarget() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error('需要 Node.js ≥ 22.19');
  }
  if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('本脚本仅支持 Linux x64/arm64');
  }
  const report = process.report;
  const excludeEnv = report.excludeEnv;
  report.excludeEnv = true;
  try {
    return {
      arch: process.arch,
      libc: report.getReport().header.glibcVersionRuntime ? 'gnu' : 'musl',
    };
  } finally {
    report.excludeEnv = excludeEnv;
  }
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const outputMode = (path) => (EXECUTABLES.has(path) ? 0o755 : 0o644);

async function probe(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function directory(path, create = false) {
  const info = await probe(path);
  if (info?.isDirectory()) return;
  if (info || !create) throw new Error(`需要普通目录（不接受符号链接）：${path}`);
  await mkdir(path);
}

async function readRegular(path, limit, mode) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
      throw new Error(`无效的包文件类型或大小：${path}`);
    }
    // 只比较执行位与禁止的特殊位；允许用户用私有的读写权限携带目录包。
    if ((stat.mode & 0o7111) !== (mode & 0o111)) {
      throw new Error(`无效的包文件执行权限：${path}`);
    }
    const bytes = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error(`包文件在读取时被截断：${path}`);
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function isPackagePath(path) {
  return (
    typeof path === 'string' &&
    path.length <= 512 &&
    path.split('/').every((part) => PATH_PART.test(part))
  );
}

async function readManifest(root, expected, target, options) {
  if (!SHA256.test(expected ?? ''))
    throw new Error('必须提供可信的清单 SHA-256（64 位小写十六进制）');
  await directory(root);
  const bytes = await readRegular(join(root, MANIFEST), 16 * 1024 * 1024, 0o644);
  if (sha256(bytes) !== expected) throw new Error('清单 SHA-256 与可信摘要不符');
  const m = JSON.parse(bytes.toString('utf8'));
  if (
    m?.format !== FORMAT ||
    typeof m.version !== 'string' ||
    !VERSION.test(m.version) ||
    m.version.length > 32 ||
    typeof m.desktop !== 'boolean' ||
    !Array.isArray(m.files)
  ) {
    throw new Error('不支持的包清单');
  }
  if (m.arch !== target.arch || m.libc !== target.libc) {
    throw new Error(`包不适用于本机（需要 ${target.arch}-${target.libc}）`);
  }
  if (m.files.length > 30_000) throw new Error('包文件数量超过上限');
  const files = new Map();
  const dirs = new Set();
  let size = 0;
  for (const file of m.files) {
    if (
      !isPackagePath(file?.path) ||
      file.path === MANIFEST ||
      files.has(file.path) ||
      file.mode !== outputMode(file.path) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.bytes > MAX_FILE ||
      typeof file.sha256 !== 'string' ||
      !SHA256.test(file.sha256)
    ) {
      throw new Error('清单中含有无效或重复的文件项');
    }
    size += file.bytes;
    if (size > MAX_PACKAGE) throw new Error('包大小超过上限');
    files.set(file.path, file);
    for (let parent = dirname(file.path); parent !== '.'; parent = dirname(parent))
      dirs.add(parent);
  }
  for (const path of dirs) {
    if (files.has(path) || path === MANIFEST) throw new Error(`清单中的目录和文件冲突：${path}`);
  }
  for (const path of REQUIRED) {
    if (!files.has(path)) throw new Error(`包缺少必要文件：${path}`);
  }
  // Only an installed manifest omitting both entries can predate the sandbox.
  if (!options?.allowLegacy || SANDBOX_FILES.some((path) => files.has(path))) {
    for (const path of SANDBOX_FILES) {
      if (!files.has(path)) throw new Error(`包缺少必要文件：${path}`);
    }
  }
  for (const path of DESKTOP_FILES) {
    if (files.has(path) !== m.desktop) throw new Error(`图形辅助程序与发行类型不符：${path}`);
  }
  return { root, files, dirs, id: `${m.version}-${expected}`, bytes };
}

export function readPackage(root, expected, target) {
  return readManifest(root, expected, target);
}

// Walk trusted-by-digest paths and check the *actual* tree before publishing anything.
// Every copied byte is the same byte that was checked; no second copy from mutable input.
async function verifyTree(pkg, dest) {
  let seen = 0;
  async function visit(rel) {
    for (const entry of await readdir(join(pkg.root, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (path === MANIFEST) continue;
      if (entry.isDirectory() && pkg.dirs.has(path)) {
        if (dest) await mkdir(join(dest, path));
        await visit(path);
        continue;
      }
      const file = pkg.files.get(path);
      if (!entry.isFile() || !file)
        throw new Error(`包中存在未声明文件、目录或链接：${JSON.stringify(path)}`);
      const bytes = await readRegular(join(pkg.root, path), file.bytes, file.mode);
      if (bytes.length !== file.bytes || sha256(bytes) !== file.sha256) {
        throw new Error(`文件与清单不符：${path}`);
      }
      if (dest) {
        const to = join(dest, path);
        await writeFile(to, bytes, { flag: 'wx' });
        await chmod(to, file.mode);
      }
      seen++;
    }
  }
  await visit('');
  if (seen !== pkg.files.size) throw new Error('包缺少清单声明的文件');
  if (dest) await writeFile(join(dest, MANIFEST), pkg.bytes, { flag: 'wx' });
}

async function layout(prefix, create) {
  const input = resolve(prefix);
  if (input === '/') throw new Error('安装前缀不能是系统根目录');
  if (create) await mkdir(input, { recursive: true });
  const canonical = await realpath(input);
  if (canonical === '/') throw new Error('安装前缀不能是系统根目录');
  const lib = join(canonical, 'lib');
  const bin = join(canonical, 'bin');
  await directory(lib, create);
  await directory(bin, create);
  const root = join(lib, 'capyagent-linux');
  return {
    root,
    versions: join(root, 'versions'),
    current: join(root, 'current'),
    marker: join(root, MARKER),
    lock: join(lib, '.capyagent-linux.lock'),
    launcher: join(bin, 'capyagent'),
  };
}

async function checkStore(store, create = false) {
  if (create && !(await probe(store.root))) {
    const stage = await mkdtemp(join(store.lock, 'store-'));
    try {
      await mkdir(join(stage, 'versions'));
      await writeFile(join(stage, MARKER), `${FORMAT}\n`, { flag: 'wx' });
      await rename(stage, store.root);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  await directory(store.root);
  if ((await readRegular(store.marker, 128, 0o644)).toString('utf8') !== `${FORMAT}\n`) {
    throw new Error('目录不由本安装器管理');
  }
  await directory(store.versions);
}

async function launcherExists(store) {
  const stat = await probe(store.launcher);
  if (!stat) return false;
  if (!stat.isSymbolicLink() || (await readlink(store.launcher)) !== LAUNCHER_TARGET) {
    throw new Error(`不会覆盖或删除已有命令：${store.launcher}`);
  }
  return true;
}

async function currentVersion(store) {
  const stat = await probe(store.current);
  if (!stat) return undefined;
  if (!stat.isSymbolicLink()) throw new Error('current 不是受管理的版本链接');
  const target = await readlink(store.current);
  const id = target.slice('versions/'.length);
  if (!target.startsWith('versions/') || !VERSION_ID.test(id)) {
    throw new Error('current 指向无效的版本');
  }
  return id;
}

async function activate(store, id) {
  const previous = await currentVersion(store);
  const present = await launcherExists(store);
  if (!present) await symlink(LAUNCHER_TARGET, store.launcher);
  try {
    if (id !== previous) {
      const swap = join(store.lock, 'next');
      await symlink(`versions/${id}`, swap);
      await rename(swap, store.current);
    }
  } catch (error) {
    if (!present) await unlink(store.launcher);
    throw error;
  }
}

async function withLock(store, run) {
  try {
    await mkdir(store.lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`有另一安装操作，或上次操作意外终止：${store.lock}`);
  }
  try {
    await run();
  } finally {
    await rm(join(store.lock, 'next'), { force: true });
    await rmdir(store.lock);
  }
}

async function install(store, pkg, target) {
  await launcherExists(store);
  await checkStore(store, true);
  await currentVersion(store);
  const final = join(store.versions, pkg.id);
  if (await probe(final)) {
    await verifyTree(pkg);
    await verifyInstalled(store, pkg.id, target);
  } else {
    const stage = await mkdtemp(join(store.lock, 'install-'));
    try {
      await verifyTree(pkg, stage);
      await rename(stage, final);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  await activate(store, pkg.id);
  console.log(`已启用 ${pkg.id}\n入口：${store.launcher}`);
}

async function listVersions(store) {
  const versions = await readdir(store.versions, { withFileTypes: true });
  for (const entry of versions) {
    if (!entry.isDirectory() || !VERSION_ID.test(entry.name))
      throw new Error(`未识别的版本目录项：${JSON.stringify(entry.name)}`);
  }
  return versions.map((entry) => entry.name).sort();
}

async function verifyInstalled(store, id, target, options) {
  const match = VERSION_ID.exec(id);
  if (!match) throw new Error('请使用 status 显示的完整版本 ID');
  const pkg = await readManifest(join(store.versions, id), match[2], target, options);
  if (id !== pkg.id) throw new Error(`版本目录与清单不符：${id}`);
  await verifyTree(pkg);
}

async function uninstall(store, target) {
  const present = await launcherExists(store);
  const active = await currentVersion(store);
  const entries = await readdir(store.root);
  if (entries.some((name) => name !== MARKER && name !== 'current' && name !== 'versions')) {
    throw new Error('安装目录中还有非安装器管理的文件；不会删除');
  }
  const versions = await listVersions(store);
  const options = { allowLegacy: true };
  for (const id of versions) await verifyInstalled(store, id, target, options);
  if (present) await unlink(store.launcher);
  if (active) await unlink(store.current);
  for (const id of versions) await rm(join(store.versions, id), { recursive: true });
  await rmdir(store.versions);
  await unlink(store.marker);
  await rmdir(store.root);
  console.log('已卸载 Linux CLI；配置、会话、资产与凭据未更改。');
}

async function main() {
  const {
    values,
    positionals: [command, arg, ...rest],
  } = parseArgs({
    allowPositionals: true,
    options: {
      'manifest-sha256': { type: 'string' },
      prefix: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  const needsPackage = command === 'verify' || command === 'install';
  const needsArg = needsPackage || command === 'rollback';
  const checksum = values['manifest-sha256'];
  if (
    rest.length ||
    !['verify', 'install', 'rollback', 'status', 'uninstall'].includes(command) ||
    needsArg !== Boolean(arg) ||
    (!needsPackage && checksum !== undefined) ||
    (command === 'verify' && values.prefix !== undefined)
  ) {
    throw new Error(HELP);
  }
  const target = linuxTarget();
  const pkg = needsPackage ? await readPackage(resolve(arg), checksum, target) : undefined;
  if (command === 'verify') {
    await verifyTree(pkg);
    console.log(`包已校验：${pkg.id}`);
    return;
  }
  const store = await layout(values.prefix ?? join(homedir(), '.local'), command === 'install');
  if (command === 'status') {
    await checkStore(store);
    const active = await currentVersion(store);
    for (const id of await listVersions(store))
      console.log(`${id === active ? '当前' : '已保留'} ${id}`);
    return;
  }
  await withLock(store, async () => {
    if (pkg) return install(store, pkg, target);
    await checkStore(store);
    if (command === 'uninstall') return uninstall(store, target);
    await verifyInstalled(store, arg, target, { allowLegacy: true });
    await activate(store, arg);
    console.log(`已回退到 ${arg}`);
  });
}

// import.meta.main is missing from some Node releases within the supported range.
export async function isDirectEntry(url) {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  const module = fileURLToPath(url);
  if (entry === module) return true;
  try {
    return (await realpath(entry)) === module;
  } catch (error) {
    // An importing program can supply a positional argument instead of a script path.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

if (await isDirectEntry(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`Linux CLI 安装：${error.message}`);
    process.exitCode = 1;
  }
}
