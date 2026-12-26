import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { sanitizeSummaryText } from '../core/loop/context.js';
import { isErrnoCode } from '../core/trace/fs-utils.js';

export function usage(text: string): never {
  throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `用法：${text}`);
}

export function safeOperationText(text: string): string {
  return sanitizeSummaryText(text)
    .text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .slice(0, 500);
}

export function noticeLabel(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,159}$/.test(value)
    ? safeOperationText(value)
    : '［已隐去］';
}

function denyPath(): never {
  throw new CapyAgentError(ERROR.LOG_PATH_DENIED, '日志或证据路径不在数据根的只读围栏内');
}

export function artifactId(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,159}$/.test(value) || value.includes('..')) denyPath();
  return value;
}

/** Open only ordinary file/directory paths, without following descendants that are symlinks. */
export async function localArtifact(
  dataRoot: string,
  parts: readonly string[],
  kind: 'directory' | 'file',
): Promise<{ path: string; bytes: number } | undefined> {
  // Validate all segments even when an earlier parent does not exist.
  for (const part of parts) artifactId(part);
  try {
    let cursor = await realpath(dataRoot);
    for (const [index, part] of parts.entries()) {
      cursor = path.join(cursor, part);
      if (index < parts.length - 1 && !(await lstat(cursor)).isDirectory()) denyPath();
    }
    const info = await lstat(cursor);
    if (kind === 'file' ? !info.isFile() : !info.isDirectory()) denyPath();
    return { path: cursor, bytes: info.size };
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export async function localDirectories(
  dataRoot: string,
  parts: readonly string[],
): Promise<string[]> {
  const directory = await localArtifact(dataRoot, parts, 'directory');
  if (directory === undefined) return [];
  return (await readdir(directory.path, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => artifactId(entry.name));
}

/** Command words support quoting only; nothing is interpolated or executed. */
export function commandWords(text: string): string[] {
  const words: string[] = [];
  let word: string | undefined;
  let quote: "'" | '"' | undefined;
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else word = (word ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (/\s/u.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? '') + char;
    }
  }
  if (quote !== undefined) usage('引号须成对');
  if (word !== undefined) words.push(word);
  return words;
}

export function commandOptions(
  words: readonly string[],
  names: readonly string[],
  usageText: string,
): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (let index = 0; index < words.length; index += 2) {
    const option = words[index];
    const value = words[index + 1];
    if (
      option === undefined ||
      !names.includes(option) ||
      result.has(option) ||
      value === undefined ||
      value.length === 0 ||
      value.startsWith('--')
    ) {
      return usage(usageText);
    }
    result.set(option, value);
  }
  return result;
}

export function parseJson(text: string, message: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, message);
  }
}
