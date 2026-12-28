import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import * as nodeModule from 'node:module';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import type { Node } from '@babel/types';
import { sandboxPlugin } from '../shared/sandbox.js';

function regularFile(path: string): string {
  if (!isAbsolute(path) || !lstatSync(path).isFile()) throw new Error('Invalid sandbox input');
  return realpathSync.native(path);
}

const nodeSource = /\.[cm]?js$/iu;
const packageName = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?=\/|$)/u;
const maxNodeModules = 2048;
const maxNodeSourceBytes = 16 * 1024 * 1024;

function syntaxNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && 'type' in value;
}

// Inspect syntax, not comments or literal contents. Computed paths are not
// authority to read additional files.
function* moduleReferences(source: string, isEntry: boolean) {
  let program: Node;
  try {
    ({ program } = parse(source, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowNewTargetOutsideFunction: true,
      createImportExpressions: true,
      attachComment: false,
    }));
  } catch (error) {
    // A discovered module might never be loaded by Node (e.g. browser-only JSX).
    // Do not follow any dependencies from a file whose syntax we cannot inspect.
    if (
      !isEntry &&
      error instanceof SyntaxError &&
      'code' in error &&
      error.code === 'BABEL_PARSER_SYNTAX_ERROR'
    ) {
      return;
    }
    throw error;
  }
  const pending: Node[] = [program];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'ExportNamedDeclaration':
        if (node.source) yield { specifier: node.source.value, commonjs: false };
        break;
      case 'ImportExpression':
        if (node.source.type === 'StringLiteral') {
          yield { specifier: node.source.value, commonjs: false };
        }
        break;
      case 'CallExpression': {
        const argument = node.arguments[0];
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          argument?.type === 'StringLiteral'
        ) {
          yield { specifier: argument.value, commonjs: true };
        }
        break;
      }
    }
    for (const key in node) {
      const child: unknown = node[key as keyof Node];
      if (Array.isArray(child)) {
        for (const item of child) if (syntaxNode(item)) pending.push(item);
      } else if (syntaxNode(child)) {
        pending.push(child);
      }
    }
  }
}

function packageMetadata(dir: string): string | undefined {
  const file = join(dir, 'package.json');
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
}

function packageScope(dir: string, root?: string): string | undefined {
  for (; dir !== dirname(dir) && basename(dir) !== 'node_modules'; dir = dirname(dir)) {
    const meta = packageMetadata(dir);
    if (meta !== undefined) return meta;
    if (dir === root) break;
  }
}

function entryPackage(script: string): string {
  const parts = script.split(sep);
  const modules = parts.lastIndexOf('node_modules');
  if (modules !== -1) {
    const end = modules + (parts[modules + 1]?.startsWith('@') ? 3 : 2);
    const dir = parts.slice(0, end).join(sep);
    if (end < parts.length && packageMetadata(dir)) return dir;
  }
  return dirname(packageScope(dirname(script)) ?? script);
}

function insidePackage(root: string, file: string): boolean {
  const local = relative(root, file);
  return (
    !isAbsolute(local) &&
    local.split(sep).every((part) => !part.startsWith('.') && part !== 'node_modules')
  );
}

type PackageLocator = (
  name: string,
  importer: string,
  scope: string | undefined,
) => string | undefined;

function packageLocator(): PackageLocator {
  const findPackageJSON = nodeModule.findPackageJSON;
  if (typeof findPackageJSON === 'function') return findPackageJSON;

  // Older Node 23 releases lack findPackageJSON. Locate only package roots;
  // Node still resolves the specifier and interprets its exports and conditions.
  const selfNames = new Map<string, string | null>();
  return (name: string, importer: string, scope: string | undefined) => {
    if (scope !== undefined) {
      let self = selfNames.get(scope);
      if (self === undefined) {
        const pkg: { name?: unknown; exports?: unknown } | null = JSON.parse(
          readNodeSource(scope, maxNodeSourceBytes)
            .toString('utf8')
            .replace(/^\uFEFF/u, ''),
        );
        self = pkg?.exports != null && typeof pkg.name === 'string' ? pkg.name : null;
        selfNames.set(scope, self);
      }
      if (self === name) return scope;
    }
    for (let dir = dirname(importer); ; dir = dirname(dir)) {
      const candidate = join(dir, 'node_modules', name);
      if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
        return join(candidate, 'package.json');
      }
      if (dir === dirname(dir)) return;
    }
  };
}

function dependencyPackage(
  specifier: string,
  importer: string,
  root: string,
  scope: string | undefined,
  locatePackage: PackageLocator,
): string | undefined {
  const name = packageName.exec(specifier)?.[0];
  if (name === undefined || nodeModule.isBuiltin(specifier)) return;
  const meta = locatePackage(name, importer, scope);
  if (meta === undefined) return;
  const dir = dirname(meta);
  const canonical = realpathSync.native(dir);
  if (canonical === root) return root; // A package's exports may refer to itself.
  // Node follows package-manager links. Only accept a link to the same named
  // installed package, not a link to an arbitrary directory with a manifest.
  const suffix = `${sep}${join('node_modules', name)}`;
  if (dir.endsWith(suffix) && canonical.endsWith(suffix) && packageMetadata(canonical)) {
    return canonical;
  }
}

const unresolved: Record<string, true> = {
  ENOENT: true,
  ENOTDIR: true,
  ERR_MODULE_NOT_FOUND: true,
  ERR_PACKAGE_PATH_NOT_EXPORTED: true,
  ERR_UNSUPPORTED_DIR_IMPORT: true,
  MODULE_NOT_FOUND: true,
};

function readNodeSource(file: string, maxBytes: number): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Invalid or oversized Node MCP runtime source');
    }
    const source = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < source.length) {
      const count = readSync(fd, source, offset, source.length - offset, null);
      if (count === 0) return source.subarray(0, offset);
      offset += count;
    }
    return source;
  } finally {
    closeSync(fd);
  }
}

const legacyResolvePrefix = 'capyagent-mcp-resolve:';
let legacyResolverRegistered = false;

function legacyEsmResolve(specifier: string, parentURL: string): string {
  if (!legacyResolverRegistered) {
    // Older Node 23 releases have the loader-thread API but no synchronous
    // registration. Install one hook scoped to this module's metadata requests.
    nodeModule.register(
      `data:text/javascript,${encodeURIComponent(`
      const from = ${JSON.stringify(import.meta.url)};
      const prefix = ${JSON.stringify(legacyResolvePrefix)};
      export async function resolve(id, context, nextResolve) {
        if (context.parentURL !== from || !id.startsWith(prefix)) {
          return nextResolve(id, context);
        }
        const [specifier, parentURL] = JSON.parse(decodeURIComponent(id.slice(prefix.length)));
        const { url } = await nextResolve(specifier, { ...context, parentURL });
        // Return metadata, not a URL that could load the plugin.
        return { url: prefix + encodeURIComponent(url) };
      }
    `)}`,
    );
    legacyResolverRegistered = true;
  }
  const request = legacyResolvePrefix + encodeURIComponent(JSON.stringify([specifier, parentURL]));
  return decodeURIComponent(import.meta.resolve(request).slice(legacyResolvePrefix.length));
}

function nodeInputs(entry: string, inputs: Set<string>) {
  const script = regularFile(entry);
  const entryRoot = entryPackage(script);
  const modules = new Map([[script, entryRoot]]);
  const locatePackage = packageLocator();
  let remaining = maxNodeSourceBytes;
  let parentURL: string | undefined;
  // Use Node's actual ESM resolver (exports, conditions and hoisting) without
  // importing plugin code. Rebase this synchronous resolve call only.
  const hook = nodeModule.registerHooks?.({
    resolve(specifier, context, nextResolve) {
      return nextResolve(
        specifier,
        parentURL !== undefined && context.parentURL === import.meta.url
          ? { ...context, parentURL }
          : context,
      );
    },
  });
  try {
    for (const [file, root] of modules) {
      inputs.add(file);
      const dir = dirname(file);
      const scope = packageScope(dir, root);
      const meta = packageMetadata(root);
      if (scope !== undefined) inputs.add(scope);
      if (meta !== undefined) inputs.add(meta);
      if (!nodeSource.test(file)) continue;

      const source = readNodeSource(file, remaining);
      remaining -= source.length;
      let requireFromFile: NodeJS.Require | undefined;
      const references = moduleReferences(source.toString('utf8'), file === script);
      for (const { specifier, commonjs } of references) {
        if (specifier.includes('\0') || /[\\%:#?]/u.test(specifier)) continue;
        const local = specifier === '.' || specifier === '..' || /^\.\.?\//u.test(specifier);
        if (local && !insidePackage(root, resolve(dir, specifier))) continue;

        let dependency: string | undefined;
        let resolved: string;
        try {
          dependency = local
            ? root
            : dependencyPackage(specifier, file, root, scope, locatePackage);
          if (dependency === undefined) continue;
          if (commonjs) {
            requireFromFile ??= nodeModule.createRequire(file);
            resolved = requireFromFile.resolve(specifier);
          } else if (hook === undefined) {
            resolved = fileURLToPath(legacyEsmResolve(specifier, pathToFileURL(file).href));
          } else {
            parentURL = pathToFileURL(file).href;
            try {
              resolved = fileURLToPath(import.meta.resolve(specifier));
            } finally {
              parentURL = undefined;
            }
          }
          if (!lstatSync(resolved, { throwIfNoEntry: false })?.isFile()) continue;
          resolved = realpathSync.native(resolved);
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            typeof error.code === 'string' &&
            Object.hasOwn(unresolved, error.code)
          ) {
            continue;
          }
          throw error;
        }
        if (modules.has(resolved) || !insidePackage(dependency, resolved)) continue;
        const ext = extname(resolved);
        // JSON used internally by an installed dependency (e.g. AJV schemas) is
        // a runtime module; plugin input data still needs a separate host grant.
        if (
          !nodeSource.test(resolved) &&
          ext !== '.node' &&
          !(ext === '.json' && local && root !== entryRoot)
        ) {
          continue;
        }
        if (modules.size === maxNodeModules) throw new Error('Too many Node MCP runtime files');
        modules.set(resolved, dependency);
      }
    }
  } finally {
    hook?.deregister();
  }
}

function nodeScript(argv: readonly string[]): string | undefined {
  for (let i = 0; ; i += 1) {
    const argument = argv[i];
    if (argument === undefined || !argument.startsWith('-')) return argument;
    if (argument === '--') return argv[i + 1];

    // Only advance past runtime options with known arity. Unknown options and
    // other launch modes (eval, print, stdin, etc.) confer no script grant.
    const equals = argument.indexOf('=');
    const option = equals === -1 ? argument : argument.slice(0, equals);
    switch (option) {
      case '--enable-source-maps':
      case '--no-enable-source-maps':
      case '--no-deprecation':
      case '--no-warnings':
      case '--pending-deprecation':
      case '--preserve-symlinks':
      case '--preserve-symlinks-main':
      case '--throw-deprecation':
      case '--trace-deprecation':
      case '--trace-uncaught':
      case '--trace-warnings':
        break;
      case '-C':
      case '-r':
      case '--conditions':
      case '--disable-proto':
      case '--disable-warning':
      case '--experimental-loader':
      case '--import':
      case '--loader':
      case '--redirect-warnings':
      case '--require':
      case '--title':
      case '--v8-pool-size':
        if (equals === -1) {
          const value = argv[++i];
          if (value === undefined || value.startsWith('-')) return undefined;
        } else if (!option.startsWith('--') || equals === argument.length - 1) {
          return undefined;
        }
        break;
      case '--max-old-space-size':
      case '--stack-trace-limit':
        // Node passes V8 flags through without consuming a separate value.
        if (equals === -1 || equals === argument.length - 1) return undefined;
        break;
      default:
        return undefined;
    }
  }
}

export function sandboxStdio(
  command: string,
  argv: string[],
  approvedFiles: readonly string[],
  credential: string | undefined,
) {
  const node = process.platform === 'win32' ? 'node.exe' : 'node';
  const runtime =
    command === 'node' && basename(process.execPath).toLowerCase() === node
      ? process.execPath
      : command;
  if (!isAbsolute(runtime)) throw new Error('An absolute MCP executable is required');
  const target = regularFile(realpathSync.native(runtime));
  const files = new Set<string>();
  for (const file of approvedFiles) files.add(regularFile(file));
  const entry = basename(target).toLowerCase() === node ? nodeScript(argv) : undefined;
  if (entry !== undefined && nodeSource.test(entry)) nodeInputs(entry, files);
  return sandboxPlugin(target, argv, [...files], credential);
}
