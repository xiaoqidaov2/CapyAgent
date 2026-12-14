#!/usr/bin/env node
/**
 * Enforces the TRD §2.5 dependency rules across src/**\/*.ts(x).
 *
 * Rules (importer -> allowed imports):
 *   contracts -> zod, its own files
 *   shared    -> contracts, Node built-ins, its own files
 *   core      -> contracts, shared, Node built-ins, its own files
 *   device    -> contracts, shared, @maaxyz/maa-node, Node built-ins, its own files
 *   model     -> contracts, @earendil-works/pi-ai, Node built-ins, its own files
 *   app       -> core, contracts, its own files
 *   main      -> app, core, device, model, contracts, electron, Node built-ins;
 *                the CLI composition root is reusable (GUI reuses the same wiring)
 *   renderer  -> React, react-dom, shadcn/ui 组件栈（Radix/CVA/clsx/tailwind-merge）、
 *                type-only contracts（no Node built-ins）
 *   cli       -> app, core, contracts, Node built-ins; device/model only from
 *                the CLI composition root (index.ts or composition*.ts)
 *
 * Node built-ins are allowed in every Node-side layer (core/device/model/app/main/cli)
 * and forbidden in renderer and contracts.
 *
 * Usage: node scripts/check/import-boundaries.mjs [--root <repo-root>]
 * Exit codes: 0 clean, 1 violations, 2 usage or IO error.
 *
 * Note: .ts(x) parsing uses the TypeScript compiler already pinned by the lockfile;
 * it is a CI/dev tool and never ships inside the app bundle.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';

const SRC_MODULES = [
  'contracts',
  'shared',
  'core',
  'device',
  'model',
  'app',
  'main',
  'renderer',
  'cli',
];

const RULES = {
  contracts: {
    src: ['contracts'],
    packages: ['zod'],
    nodeBuiltins: false,
    allow: 'zod and its own files',
  },
  shared: {
    src: ['contracts'],
    packages: [],
    nodeBuiltins: true,
    allow: 'contracts, Node built-ins and its own files',
  },
  core: {
    src: ['contracts', 'shared'],
    packages: [],
    nodeBuiltins: true,
    allow: 'contracts, shared, Node built-ins and its own files',
  },
  device: {
    src: ['contracts', 'shared'],
    packages: ['@maaxyz/maa-node'],
    nodeBuiltins: true,
    allow: 'contracts, shared, @maaxyz/maa-node, Node built-ins and its own files',
  },
  model: {
    src: ['contracts'],
    packages: ['@earendil-works/pi-ai'],
    nodeBuiltins: true,
    allow: 'contracts, @earendil-works/pi-ai, Node built-ins and its own files',
  },
  app: {
    src: ['core', 'contracts'],
    packages: [],
    nodeBuiltins: true,
    allow: 'core, contracts and its own files',
  },
  main: {
    src: ['app', 'core', 'device', 'model', 'contracts'],
    packages: ['electron'],
    nodeBuiltins: true,
    allow: 'app, core, device, model, contracts, electron and its own files',
  },
  renderer: {
    src: ['contracts'],
    packages: [
      'react',
      'react-dom',
      '@radix-ui/react-slot',
      '@radix-ui/react-toggle-group',
      '@radix-ui/react-dialog',
      '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-tooltip',
      'class-variance-authority',
      'clsx',
      'tailwind-merge',
      'zustand',
    ],
    nodeBuiltins: false,
    allow:
      'React, react-dom, the shadcn/ui primitives (Radix/CVA/clsx/tailwind-merge), zustand and type-only contracts; no Node built-ins',
  },
  cli: {
    src: ['app', 'core', 'contracts'],
    packages: [],
    nodeBuiltins: true,
    allow: 'app, core, contracts and its own files; device/model only from its composition root',
  },
};

const BUILTINS = new Set(builtinModules);

function isBuiltinSpecifier(specifier) {
  if (specifier.startsWith('node:')) return true;
  return BUILTINS.has(specifier.split('/')[0]);
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The CLI composition root is the only place that may wire concrete ports. */
function isCliCompositionRoot(relPath) {
  const base = path.basename(relPath).toLowerCase();
  return base === 'index.ts' || base.startsWith('composition');
}

function listSourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** Every module reference in a file: static import, re-export, require() and import(). */
function collectSpecifiers(filePath, text) {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const record = (node, specifier, typeOnly) => {
    found.push({ specifier, typeOnly, line: lineOf(sourceFile, node) });
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, node.moduleSpecifier.text, node.importClause?.isTypeOnly === true);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node, node.moduleSpecifier.text, node.isTypeOnly);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      record(node, node.moduleReference.expression.text, false);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isDynamicImport) record(node, node.arguments[0].text, false);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
}

function parseRoot(argv) {
  let root;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--root') {
      root = argv[index + 1];
      index += 1;
      if (root === undefined) return { error: '--root needs a directory' };
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return { root: path.resolve(root ?? path.join(import.meta.dirname, '..', '..')) };
}

function main() {
  const parsed = parseRoot(process.argv.slice(2));
  if (parsed.help) {
    console.log('usage: node scripts/check/import-boundaries.mjs [--root <repo-root>]');
    return 0;
  }
  if (parsed.error !== undefined) {
    console.error(`[import-boundaries] ${parsed.error}`);
    return 2;
  }

  const repoRoot = parsed.root;
  const srcRoot = path.join(repoRoot, 'src');
  if (!existsSync(srcRoot)) {
    console.error(`[import-boundaries] error: src directory not found: ${srcRoot}`);
    return 2;
  }

  const files = listSourceFiles(srcRoot);
  const violations = [];
  const relativeToRepo = (file) => path.relative(repoRoot, file).split(path.sep).join('/');

  for (const file of files) {
    const relFromSrc = path.relative(srcRoot, file);
    const parts = relFromSrc.split(path.sep);
    const importerModule = parts[0];
    const importerRel = relativeToRepo(file);

    if (!SRC_MODULES.includes(importerModule) || parts.length < 2) {
      violations.push({
        file: importerRel,
        line: 0,
        message: `file is not inside a registered module (${SRC_MODULES.map((m) => `src/${m}/`).join(', ')})`,
      });
      continue;
    }

    const rule = RULES[importerModule];
    const text = readFileSync(file, 'utf8');

    for (const spec of collectSpecifiers(file, text)) {
      const where = { file: importerRel, line: spec.line };

      if (spec.specifier.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec.specifier);
        const relTarget = path.relative(srcRoot, target);
        if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
          violations.push({
            ...where,
            message: `${importerModule} -> ${spec.specifier}: relative imports must stay inside src/`,
          });
          continue;
        }
        const targetModule = relTarget.split(path.sep)[0];
        if (!SRC_MODULES.includes(targetModule)) {
          violations.push({
            ...where,
            message: `${importerModule} -> ${spec.specifier}: target is outside a registered module`,
          });
          continue;
        }
        if (targetModule === importerModule) continue;

        const cliPortWiring =
          importerModule === 'cli' &&
          (targetModule === 'device' || targetModule === 'model') &&
          isCliCompositionRoot(importerRel);
        // GUI 与 CLI 共用同一个组合根：main 只能引 `cli/composition*.ts`，
        // 不能引 CLI 的命令行入口；device/model 的装配仍然只发生在组合根。
        const guiComposition =
          importerModule === 'main' &&
          targetModule === 'cli' &&
          path.basename(target).toLowerCase().startsWith('composition');

        if (!rule.src.includes(targetModule) && !cliPortWiring && !guiComposition) {
          violations.push({
            ...where,
            message: `${importerModule} -> ${targetModule} (${spec.specifier}): ${importerModule} may import only ${rule.allow}`,
          });
          continue;
        }
        if (importerModule === 'renderer' && targetModule === 'contracts' && !spec.typeOnly) {
          violations.push({
            ...where,
            message: `renderer -> contracts (${spec.specifier}): renderer may import contracts only as type-only imports`,
          });
        }
        continue;
      }

      if (isBuiltinSpecifier(spec.specifier)) {
        if (!rule.nodeBuiltins) {
          violations.push({
            ...where,
            message: `${importerModule} -> ${spec.specifier}: ${importerModule} may import only ${rule.allow}`,
          });
        }
        continue;
      }

      const pkg = packageName(spec.specifier);
      if (!rule.packages.includes(pkg)) {
        violations.push({
          ...where,
          message: `${importerModule} -> ${pkg} (${spec.specifier}): ${importerModule} may import only ${rule.allow}`,
        });
      }
    }
  }

  if (violations.length === 0) {
    console.log(`[import-boundaries] OK — ${files.length} files checked, 0 violations.`);
    return 0;
  }

  console.error(`[import-boundaries] ${violations.length} violation(s) in ${files.length} files:`);
  for (const violation of violations) {
    const location = violation.line === 0 ? violation.file : `${violation.file}:${violation.line}`;
    console.error(`  ${location}  ${violation.message}`);
  }
  return 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(
    `[import-boundaries] error: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 2;
}
