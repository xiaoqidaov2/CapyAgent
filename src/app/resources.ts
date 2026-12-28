import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../contracts/errors.js';

/**
 * Resource resolution shared by the GUI and the installed CLI (T28).
 *
 * Rules:
 *   1. A packaged app resolves every path under `process.resourcesPath`
 *      (electron-builder `extraResources`), independent of cwd, shortcuts or
 *      TEMP. It never falls back to a repository checkout.
 *   2. Development mode requires an explicit `devRoot`; the resolver never
 *      guesses the repository from the current working directory.
 *   3. Missing packaged resources are a stable resource error rather than a
 *      silent fallback to another tree.
 *
 * Layout produced by electron-builder:
 *   <resourcesPath>/maa/{README.md,licenses/ocr/}
 *   <resourcesPath>/templates/
 *   <resourcesPath>/input-hook/hook.ps1
 *   <resourcesPath>/app.asar/dist/src/app/worker-entry.js
 */
export type ResourceResolutionInput = {
  readonly packaged: boolean;
  /** `process.resourcesPath` when packaged. */
  readonly resourcesPath?: string;
  /** Repository root, injected explicitly in development. */
  readonly devRoot?: string;
};

export type ResolvedResources = {
  /** Effective resources root (`resourcesPath` when packaged). */
  readonly root: string;
  readonly maa: string;
  readonly ocr: string;
  readonly templates: string;
  readonly hook: string;
  readonly workers: string;
};

function resourceError(message: string): never {
  throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, message, {
    detail: 'resource_missing',
  });
}

function requireDirectory(dir: string, label: string): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    resourceError(`CapyAgent ${label} is missing: ${dir}`);
  }
}

function requireFile(file: string, label: string): void {
  if (!existsSync(file) || !statSync(file).isFile()) {
    resourceError(`CapyAgent ${label} is missing: ${file}`);
  }
}

export function resolveResources(input: ResourceResolutionInput): ResolvedResources {
  let root: string;
  if (input.packaged) {
    if (input.resourcesPath === undefined || input.resourcesPath.length === 0) {
      resourceError('packaged CapyAgent requires process.resourcesPath');
    }
    root = path.resolve(input.resourcesPath);
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      resourceError(`CapyAgent resources root is missing: ${root}`);
    }
  } else {
    if (input.devRoot === undefined || input.devRoot.length === 0) {
      resourceError('development mode requires an explicit devRoot');
    }
    root = path.join(path.resolve(input.devRoot), 'resources');
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      resourceError(`CapyAgent development resources root is missing: ${root}`);
    }
  }

  const maa = path.join(root, 'maa');
  const ocr = path.join(maa, 'ocr');
  const templates = path.join(root, 'templates');
  const hook = path.join(root, 'input-hook', 'hook.ps1');
  const workers = input.packaged
    ? path.join(root, 'app.asar', 'dist', 'src', 'app', 'worker-entry.js')
    : path.join(path.resolve(input.devRoot as string), 'dist', 'src', 'app', 'worker-entry.js');

  requireDirectory(maa, 'maa resource directory');
  requireDirectory(templates, 'templates resource directory');
  requireFile(hook, 'input hook script');

  return Object.freeze({ root, maa, ocr, templates, hook, workers });
}
