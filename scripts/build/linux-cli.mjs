#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import {
  DESKTOP_FILES,
  FORMAT,
  isDirectEntry,
  linuxTarget,
  MANIFEST,
  outputMode,
  readPackage,
  SANDBOX_FILE,
  sha256,
  VERSION,
} from './linux-cli-install.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');
const ENTRY_POINTS = ['cli/index.js', 'cli/chat.js', 'cli/worker.js', 'app/worker-entry.js'];
// Variable-based imports in the compiled application; worker forks are seeded above.
const INDIRECT_IMPORTS = new Map([
  ['cli/index.js', ['./run.js']],
  ['app/credential-vault.js', ['@napi-rs/keyring']],
]);
// The CLI does not load these packages' provider/server entry points. Pin their
// client slices explicitly so dependency upgrades require rechecking the closure.
const DEPENDENCY_SLICES = new Map([
  [
    '@earendil-works/pi-ai',
    {
      version: '1.8.0',
      deps: ['@earendil-works/pi-schema', '@earendil-works/pi-telemetry', 'openai', 'partial-json'],
    },
  ],
  [
    '@modelcontextprotocol/sdk',
    {
      version: '1.32.3',
      deps: [
        'ajv',
        'ajv-formats',
        'content-type',
        'cross-spawn',
        'eventsource-parser',
        'pkce-challenge',
        'zod',
        'zod-to-json-schema',
      ],
    },
  ],
]);
const PI_PACKAGES = new Set([
  '@earendil-works/pi-ai',
  '@earendil-works/pi-schema',
  '@earendil-works/pi-telemetry',
]);
const PI_LICENSE = 'LICENSES/pi-1.8.0.txt';
const KEYRING = '@napi-rs/keyring';
const HELP = `用法：node scripts/build/linux-cli.mjs --output <目录> [--compiled <dist 目录>] [--headless]
从已编译的 CLI 和本机已安装的锁定依赖生成可搬运目录包；不编译 TypeScript、不安装依赖。
使用本机 cc 构建隔离辅助程序。默认也构建 X11 与 Wayland 图形辅助程序；--headless 不构建图形辅助程序。`;

const LAUNCHER = `#!/bin/sh
set -eu
launcher=$(readlink -f -- "$0")
exec node "\${launcher%/bin/capyagent}/dist/src/cli/index.js" "$@"
`;

const INSTALL_GUIDE = `CapyAgent Linux CLI — 本地目录发行包

需要 Linux（与包名的架构和 C 库匹配）、Node.js ≥ 22.19、/bin/sh 与 readlink -f。
不需要 Electron、npm、root、模型账号或图形系统来启动 CLI。未配模型时不会替你选择供应商。
模型对话使用已有设置和凭据库；供应商可能按量计费。高风险操作仍需授权。
可用时使用系统钥匙串；无 Secret Service 时使用仅当前用户可读写的文件（0600）。
本包不含凭据，不从其他系统迁移配置或凭据。

本目录可直接携带到另一处。只使用可信来源独立提供的 PACKAGE-MANIFEST.json SHA-256；
摘要验证文件一致性，不是签名，也不能证明未知来源可信。不要执行未知来源的 install.mjs。
从可信渠道取得安装脚本，并用它验证包内容、平台、执行权限和路径；不从网络取更新。

  node /可信路径/install.mjs verify /包目录 --manifest-sha256 <可信摘要>
  node /可信路径/install.mjs install /包目录 --manifest-sha256 <可信摘要> --prefix "$HOME/.local"
  node /可信路径/install.mjs status --prefix "$HOME/.local"
  node /可信路径/install.mjs rollback <完整版本ID> --prefix "$HOME/.local"
  node /可信路径/install.mjs uninstall --prefix "$HOME/.local"

将前缀的 bin 加入 PATH，或直接运行 /包目录/bin/capyagent。不安装服务，不修改 shell 配置。
更新是再次显式安装另一个已验证的本地目录：先安装到独立版本目录，再原子切换 current；
旧版保留，回退前再次核验目标版。异常退出后，确认没有安装操作运行，再清理错误提示中
指明的加锁目录及其暂存文件；勿删除 current 或版本库。
卸载只移除本前缀的 CLI 入口与已验证的安装版本。数据根及系统凭据库不删除。
用户模板保存在 <数据根>/templates；可用 capyagent template 管理，不需要改版本目录。
Windows 原生设备、MaaFramework、OCR 模型、PowerShell 钩子和 GUI 不随此包分发。

运行受隔离的 shell 命令与本地 stdio MCP 插件需要内核启用 Landlock ABI 6 或更高版本与 seccomp；
无法启用隔离时不会执行。隔离辅助程序的编译输入随包提供：
  cc -std=c11 -O2 -Wall -Wextra -Werror -o capyagent-sandbox sources/capyagent-sandbox.c
通过重新构建、核验并安装完整目录包替换程序，不要改已校验的安装目录。

第三方与替换边界详见 THIRD_PARTY_NOTICES.txt。`;

const DESKTOP_GUIDE = `

随包图形辅助程序均是独立进程，使用系统共享库，不含系统库副本。
- 本地 X11：系统 libX11、libpng，用户 X 授权；X-Resource 用于确认归属，XTEST 用于输入。
  目标窗口录制可选 libXi.so.6 / XInput2，OCR 可选 Tesseract CLI 与所需语言数据。
- Wayland：系统 GLib/GIO、用户 D-Bus、xdg-desktop-portal 与能提供所需能力的合成器后端。
  截图需用户授权且需要 Screenshot v2+；受权输入还需要 RemoteDesktop、ScreenCast v6+、
  PipeWire、gst-inspect-1.0 / gst-launch-1.0 和 pipewiresrc、videoconvert、pngenc、fdsink。
  授权被撤销或无可靠映射时不发送输入。无相应后端不影响文本工作。

系统库由用户用系统包管理器安装/替换。图形辅助程序的编译输入在 sources/，
分别使用下列系统工具链命令（输出应保留为独立、可执行的文件）：
  cc -std=c11 -O2 -Wall -Wextra -o capyagent-x11 sources/capyagent-x11.c $(pkg-config --cflags --libs x11 libpng) -ldl
  cc -O2 -Wall -Wextra -Werror -o capyagent-portal sources/portal-helper.c $(pkg-config --cflags --libs gio-unix-2.0)
通过重新构建、核验并安装完整目录包替换程序，不要改已校验的安装目录。不同发行版需兼容
其动态链接器和库 ABI；图形依赖与真实桌面权限由目标机器决定。`;

const HEADLESS_GUIDE =
  '\n\n这是显式构建的纯终端包，未分发 X11、Wayland 辅助程序；需要图形能力请另行构建并安装图形版。';

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function copy(source, stage, relative) {
  const info = await lstat(source);
  if (!info.isFile()) throw new Error(`无法分发非普通文件：${source}`);
  const to = join(stage, relative);
  await mkdir(dirname(to), { recursive: true });
  await copyFile(source, to, constants.COPYFILE_EXCL);
  await chmod(to, outputMode(relative));
}

function packageName(specifier) {
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

// A Worker/fork can refer to a compiled entry with a URL rather than an import.
function addModuleUrls(js, imports) {
  if (!js.includes('import.meta')) return;
  const source = ts.createSourceFile(
    'module.js',
    js,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  function visit(node) {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments?.length === 2
    ) {
      const [path, base] = node.arguments;
      if (
        ts.isStringLiteralLike(path) &&
        path.text.startsWith('.') &&
        /\.(?:js|json)$/.test(path.text) &&
        base.getText(source) === 'import.meta.url'
      )
        imports.push(path.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

async function copyApp(compiled, stage) {
  const todo = [...ENTRY_POINTS];
  const seen = new Set();
  const deps = new Set();
  for (const file of todo) {
    if (seen.has(file)) continue;
    if (!/^(?:app|cli|contracts|core|device|model|shared)\/.+\.(?:js|json)$/.test(file)) {
      throw new Error(`非 CLI 编译依赖：${file}`);
    }
    seen.add(file);
    const source = join(compiled, 'src', file);
    const packaged = `dist/src/${file}`;
    await copy(source, stage, packaged);
    if (!file.endsWith('.js')) continue;
    const js = await readFile(join(stage, packaged), 'utf8');
    const { importedFiles } = ts.preProcessFile(js, true, true);
    const imports = importedFiles
      .map(({ fileName }) => fileName)
      .concat(INDIRECT_IMPORTS.get(file) ?? []);
    addModuleUrls(js, imports);
    for (const specifier of imports) {
      if (isBuiltin(specifier)) continue;
      if (specifier.startsWith('.')) {
        todo.push(posix.normalize(posix.join(posix.dirname(file), specifier)));
      } else if (specifier !== '@maaxyz/maa-node' || !file.startsWith('device/windows/')) {
        deps.add(packageName(specifier));
      }
    }
  }
  return deps;
}

function lockedPath(lock, name, importer = '.') {
  for (let parent = importer; ; parent = posix.dirname(parent)) {
    if (posix.basename(parent) !== 'node_modules') {
      const candidate = posix.join(parent, 'node_modules', name);
      if (Object.hasOwn(lock, candidate)) return candidate;
    }
    if (parent === '.') throw new Error(`${importer} 的依赖 ${name} 没有锁定`);
  }
}

const LICENSE_FILE =
  /^(?:readme|licen[cs]es?|copying|notice|third[_-]party[_-](?:notices?|licen[cs]es?))(?:[._-]|$)/i;
const OMIT_DIRS = new Set(['node_modules', 'test', 'tests', '__tests__', 'coverage', 'benchmarks']);

async function copyDependency(source, stage, packagedPath, name, nativeKeyring) {
  const notices = [];
  async function visit(rel) {
    for (const entry of await readdir(join(source, rel), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || OMIT_DIRS.has(entry.name)) continue;
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      const license = LICENSE_FILE.test(entry.name) || path.startsWith('THIRD_PARTY_NOTICES/');
      const runtime = /\.(?:[cm]?js|json|wasm)$/.test(entry.name);
      const native = entry.name.endsWith('.node');
      if (!license && !runtime && !native) continue;
      if (native && name !== nativeKeyring)
        throw new Error(`未列入 Linux 披露的原生模块：${name}/${path}`);
      const dest = `${packagedPath}/${path}`;
      await copy(join(source, path), stage, dest);
      if (license && !/^readme/i.test(entry.name)) notices.push(dest);
    }
  }
  await visit('');
  return notices.sort();
}

async function copyPackages(appDeps, stage, target) {
  const { packages: lock } = await readJson(join(ROOT, 'package-lock.json'));
  const nativeKeyring = `${KEYRING}-linux-${target.arch}-${target.libc}`;
  const todo = [...appDeps, nativeKeyring].map((name) => ({
    name,
    locked: lockedPath(lock, name),
  }));
  const seen = new Set();
  const inventory = [];
  for (const { name, locked } of todo) {
    if (seen.has(locked)) continue;
    seen.add(locked);
    const entry = lock[locked];
    if (entry.dev || /^(?:electron(?:-|$)|@maaxyz\/)/.test(name) || !entry.license) {
      throw new Error(`不分发无许可证的、开发或其他平台依赖：${name}`);
    }
    const from = join(ROOT, locked);
    if (!(await lstat(from)).isDirectory()) throw new Error(`锁定依赖不是本地普通目录：${locked}`);
    const meta = await readJson(join(from, 'package.json'));
    if (meta.name !== name || meta.version !== entry.version || meta.license !== entry.license) {
      throw new Error(`本机 ${locked} 与 package-lock.json 版本或许可证不一致`);
    }
    const slice = DEPENDENCY_SLICES.get(name);
    if (slice && entry.version !== slice.version) {
      throw new Error(`请重新盘点 ${name}@${entry.version} 的 Linux 运行时依赖`);
    }
    const dest = `dist/${locked}`;
    const notices = await copyDependency(from, stage, dest, name, nativeKeyring);
    if (PI_PACKAGES.has(name)) {
      if (entry.version !== '1.8.0' || entry.license !== 'MIT')
        throw new Error(`请更新 ${name} 许可证副本`);
      notices.unshift(PI_LICENSE);
    }
    if (name === nativeKeyring) {
      // Native crate notices ship with the arch-specific binary. The binding's
      // own MIT terms are the matching source package's LICENSE.
      if (!notices.some((path) => path.endsWith('/LICENSE.third-party.md'))) {
        throw new Error(`原生凭据组件缺少第三方许可证文件：${name}`);
      }
      notices.unshift(`dist/node_modules/${KEYRING}/LICENSE`);
    }
    if (!notices.length) throw new Error(`依赖包未附许可证文本：${name}`);
    inventory.push(`${name}@${entry.version}\t${entry.license}\t${notices.join(', ')}`);
    const deps = slice?.deps ?? [
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.peerDependencies ?? {}).filter(
        (dep) => !entry.peerDependenciesMeta?.[dep]?.optional,
      ),
    ];
    for (const dep of deps) todo.push({ name: dep, locked: lockedPath(lock, dep, locked) });
  }
  return inventory.sort();
}

function runTool(command, args, optional = false) {
  // Update/build inputs are local; don't pass session tokens or agent secrets to toolchain children.
  const out = spawnSync(command, args, {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
  });
  if (out.error || out.status !== 0) {
    throw new Error(
      `${command} 失败：${out.error?.message ?? out.stderr.trim()}; 请安装相应本地开发工具/库${optional ? '，或显式构建 --headless 包' : ''}`,
    );
  }
  return out.stdout.trim();
}

async function copyHelperSources(source, stage) {
  const pending = [posix.basename(source)];
  const seen = new Set();
  for (const name of pending) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!/^[a-zA-Z0-9_-]+\.[ch]$/.test(name))
      throw new Error(`不支持的辅助程序本地头文件：${JSON.stringify(name)}`);
    const input = join(dirname(source), name);
    const packaged = `sources/${name}`;
    await copy(input, stage, packaged);
    const bytes = await readFile(join(stage, packaged), 'utf8');
    for (const [, header] of bytes.matchAll(/^\s*#\s*include\s*"([^"]+)"/gm)) pending.push(header);
  }
}

async function addHelper(stage, dest, input, flags, libraries = [], linkFlags = []) {
  const source = join(ROOT, input);
  await copyHelperSources(source, stage);
  const out = join(stage, dest);
  const optional = libraries.length > 0;
  const pkgFlags = optional
    ? runTool('pkg-config', ['--cflags', '--libs', ...libraries], true)
    : '';
  await mkdir(dirname(out), { recursive: true });
  runTool(
    'cc',
    [
      ...flags,
      '-o',
      out,
      join(stage, 'sources', posix.basename(source)),
      ...pkgFlags.split(/\s+/).filter(Boolean),
      ...linkFlags,
    ],
    optional,
  );
  await chmod(out, outputMode(dest));
}

async function addDesktop(stage) {
  const [x11, portal] = DESKTOP_FILES;
  await addHelper(
    stage,
    x11,
    'src/device/linux/native/capyagent-x11.c',
    ['-std=c11', '-O2', '-Wall', '-Wextra'],
    ['x11', 'libpng'],
    ['-ldl'],
  );
  await addHelper(
    stage,
    portal,
    'src/device/linux/portal-helper.c',
    ['-O2', '-Wall', '-Wextra', '-Werror'],
    ['gio-unix-2.0'],
  );
}

async function writeManifest(stage, meta) {
  const files = [];
  let bytes = 0;
  for (const entry of await readdir(stage, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`发现非普通文件：${entry.name}`);
    const parent = posix.relative(stage, entry.parentPath);
    const path = posix.join(parent, entry.name);
    const contents = await readFile(join(stage, path));
    bytes += contents.length;
    files.push({ path, mode: outputMode(path), bytes: contents.length, sha256: sha256(contents) });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : Number(a.path > b.path)));
  const manifest = `${JSON.stringify({ format: FORMAT, ...meta, files }, null, 2)}\n`;
  await writeFile(join(stage, MANIFEST), manifest, { flag: 'wx' });
  return { digest: sha256(manifest), bytes: bytes + Buffer.byteLength(manifest) };
}

async function build({ compiled, output, desktop }) {
  const target = linuxTarget();
  const { name, version } = await readJson(join(ROOT, 'package.json'));
  if (
    name !== 'capyagent' ||
    typeof version !== 'string' ||
    !VERSION.test(version) ||
    version.length > 32
  ) {
    throw new Error('package.json 不是有效的 CapyAgent 版本');
  }
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(join(output, '.capyagent-linux-'));
  try {
    const deps = await copyApp(compiled, stage);
    const inventory = await copyPackages(deps, stage, target);
    await addHelper(stage, SANDBOX_FILE, 'src/device/linux/native/capyagent-sandbox.c', [
      '-std=c11',
      '-O2',
      '-Wall',
      '-Wextra',
      '-Werror',
    ]);
    if (desktop) await addDesktop(stage);
    await copy(join(ROOT, 'LICENSE'), stage, 'LICENSE');
    await copy(join(ROOT, 'resources/templates/README.md'), stage, 'resources/templates/README.md');
    await copy(join(import.meta.dirname, 'linux-cli-install.mjs'), stage, 'install.mjs');
    await copy(join(import.meta.dirname, 'linux-cli-pi-license.txt'), stage, PI_LICENSE);
    await writeFile(
      join(stage, 'INSTALL.txt'),
      `${INSTALL_GUIDE}${desktop ? DESKTOP_GUIDE : HEADLESS_GUIDE}\n`,
    );
    await writeFile(
      join(stage, 'THIRD_PARTY_NOTICES.txt'),
      [
        'CapyAgent Linux CLI 第三方声明（发行包内包含的生产依赖）',
        '',
        'CapyAgent 与 Linux 辅助程序源码：Apache-2.0，见 LICENSE。',
        'Pi 包的 MIT 文本来源：https://github.com/earendil-works/pi/blob/v1.8.0/LICENSE',
        '包名@锁定版本\t许可证\t原始声明路径',
        ...inventory,
        '',
        '不分发 MaaFramework、Windows 原生资源、OCR 模型、Electron、系统程序或共享库。',
        '外置系统依赖与动态替换方式见 INSTALL.txt；图形后端在独立进程中工作，不静态链接系统库。',
        '',
      ].join('\n'),
    );
    await writeFile(
      join(stage, 'package.json'),
      `${JSON.stringify({ name, version, private: true, type: 'module' }, null, 2)}\n`,
    );
    await mkdir(join(stage, 'bin'));
    const bin = join(stage, 'bin/capyagent');
    await writeFile(bin, LAUNCHER);
    await chmod(bin, outputMode('bin/capyagent'));
    const { digest, bytes } = await writeManifest(stage, { version, ...target, desktop });
    await readPackage(stage, digest, target);
    const dest = join(
      output,
      `${name}-${version}-linux-${target.arch}-${target.libc}${desktop ? '' : '-headless'}-${digest.slice(0, 12)}`,
    );
    await mkdir(dest, { mode: 0o700 });
    try {
      await rename(stage, dest);
    } catch (error) {
      await rmdir(dest);
      throw error;
    }
    console.log(
      `包目录：${dest}\n清单 SHA-256：${digest}\n文件总计：${bytes} 字节，${inventory.length} 个第三方包`,
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (await isDirectEntry(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        output: { type: 'string' },
        compiled: { type: 'string' },
        headless: { type: 'boolean' },
        help: { type: 'boolean' },
      },
    });
    if (values.help) console.log(HELP);
    else if (!values.output) throw new Error(HELP);
    else
      await build({
        compiled: resolve(values.compiled ?? join(ROOT, 'dist')),
        output: resolve(values.output),
        desktop: !values.headless,
      });
  } catch (error) {
    console.error(`Linux CLI 构建：${error.message}`);
    process.exitCode = 1;
  }
}
