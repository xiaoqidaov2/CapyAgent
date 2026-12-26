import { posix, win32 } from 'node:path';
import { ERROR, type ErrorCode } from '../../contracts/errors.js';
import { DESTRUCTIVE_PATTERNS } from '../../contracts/host.js';

/**
 * 通用执行层的护栏检查（TRD §4.4、§5.13）。
 *
 * 只做**词法**判断：不读文件系统、不启动进程、不跟随符号链接。真正的路径围栏在
 * 执行器里（`realpath` 后必须落在允许根内，见 `device/windows/host-actions.ts`）；
 * 这里挡的是「明显越界」——`..` 逃逸、root 外绝对路径、设备路径——让拒绝发生在
 * 授权卡之前，并留下 `guard.rejected` 证据。
 *
 * 词法解析与执行器一致：都用 `path.resolve` 把相对路径按进程工作目录展开。
 */

const DEVICE_PATH_PREFIX = /^[\\/]{2}[.?][\\/]/;
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:[\\/]|^\\\\/;

/** Device namespace paths (`\\.\`, `\\?\`) are never inside any user root. */
export function isDevicePath(target: string): boolean {
  return DEVICE_PATH_PREFIX.test(target.trim());
}

/**
 * Canonical comparison key for exact path bindings (rules, scope, grants).
 *
 * Windows-style paths (drive-qualified or UNC) fold case and normalize separators
 * even when the check runs cross-platform in tests; POSIX paths stay case-sensitive.
 * Symlinks/junctions are resolved by the executor (`realpath`) before binding. No
 * prefix matching is done here — callers must use `insideRoot`/exact equality.
 */
export function canonicalPathKey(target: string): string {
  const trimmed = target.trim();
  if (trimmed === '') return '';
  if (WINDOWS_ABSOLUTE.test(trimmed)) {
    const folded = win32.normalize(trimmed).toLowerCase();
    if (/^[a-z]:\\$/u.test(folded)) return folded;
    return folded.replace(/\\+$/u, '');
  }
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized;
}

function startsWithRoot(key: string, rootKey: string): boolean {
  if (key === rootKey) return true;
  const sep = WINDOWS_ABSOLUTE.test(rootKey) ? '\\' : '/';
  const prefix = rootKey.endsWith(sep) ? rootKey : `${rootKey}${sep}`;
  return key.startsWith(prefix);
}

export type HostGuardRejection = {
  readonly check: 'path_fence' | 'command_policy';
  readonly code: ErrorCode;
  readonly detail: string;
};

function flavorFor(root: string): typeof posix {
  return WINDOWS_ABSOLUTE.test(root) ? win32 : posix;
}

function insideRoot(candidate: string, root: string): boolean {
  const candidateKey = canonicalPathKey(candidate);
  const rootKey = canonicalPathKey(root);
  if (candidateKey === '' || rootKey === '') return false;
  return startsWithRoot(candidateKey, rootKey);
}

/** 路径是否落在任一允许根内（纯词法）。空根列表一律拒绝。 */
export function isInsideAllowedRoots(
  target: string,
  allowedRoots: readonly string[],
  cwd?: string,
): boolean {
  if (target.trim() === '') return false;
  if (isDevicePath(target)) return false;
  return allowedRoots.some((root) => {
    const candidate = cwd === undefined ? target : flavorFor(root).resolve(cwd, target);
    return insideRoot(candidate, root);
  });
}

/**
 * Canonical containment check used by scope authorization and rules: both sides
 * are canonicalized (Windows case-fold/separator normalization) and must be equal
 * or share an exact directory boundary. Empty root lists deny.
 */
export function isPathInsideRoots(candidate: string, roots: readonly string[]): boolean {
  if (candidate.trim() === '' || isDevicePath(candidate)) return false;
  return roots.some((root) => root.trim() !== '' && insideRoot(candidate, root));
}

/** Path fence precheck. No declared root means fail-closed for every file action. */
export function checkPathFence(
  path: string,
  allowedRoots: readonly string[] | undefined,
  cwd?: string,
): HostGuardRejection | undefined {
  if (isInsideAllowedRoots(path, allowedRoots ?? [], cwd)) return undefined;
  return { check: 'path_fence', code: ERROR.DEVICE_PATH_ESCAPE, detail: 'out_of_root' };
}

/** 命令约束预检：命中拒绝模式清单即拒绝，不执行。 */
export function checkShellCommand(command: string): HostGuardRejection | undefined {
  const haystack = command.toLowerCase();
  const hit = DESTRUCTIVE_PATTERNS.find((entry) => haystack.includes(entry.pattern));
  if (hit === undefined) return undefined;
  return {
    check: 'command_policy',
    code: ERROR.DEVICE_COMMAND_REFUSED,
    detail: 'destructive_pattern',
  };
}
