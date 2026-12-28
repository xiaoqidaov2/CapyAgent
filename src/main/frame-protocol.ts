import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isErrnoCode } from '../core/trace/fs-utils.js';

/**
 * `capyagent-frame://` 协议（证据帧读取）。
 *
 * 只接受 `capyagent-frame://sha256/<64 位小写十六进制>`：协议、主机与路径都在白名单内，
 * 文件名完全由哈希推导，不拼接任何用户路径。读取前再用 `realpath` 校验一次，防止
 * 符号链接把文件指到 frameRoot 之外。错误一律返回明确的 HTTP 状态与短文本，不返回
 * 绝对路径或堆栈。
 */

export const FRAME_SCHEME = 'capyagent-frame';
export const FRAME_HOST = 'sha256';
export const FRAME_CONTENT_TYPE = 'image/png';
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type FrameUrlFailure = {
  readonly ok: false;
  readonly status: 400 | 403;
  readonly message: string;
};

export type ParsedFrameUrl = { readonly ok: true; readonly sha256: string } | FrameUrlFailure;

export type FrameResponse = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
};

const TEXT_HEADERS = { 'content-type': 'text/plain; charset=utf-8' } as const;

function failure(status: 400 | 403 | 404 | 415 | 500, message: string): FrameResponse {
  return {
    status,
    headers: TEXT_HEADERS,
    body: new TextEncoder().encode(`${message}\n`),
  };
}

/** 解析并校验帧 URL；任何多余的主机、端口、查询串、片段或扩展名都拒绝。 */
export function parseFrameUrl(raw: string): ParsedFrameUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, status: 400, message: 'invalid frame url' };
  }
  if (url.protocol !== `${FRAME_SCHEME}:`) {
    return { ok: false, status: 400, message: 'invalid frame scheme' };
  }
  if (url.hostname !== FRAME_HOST) {
    return { ok: false, status: 400, message: 'invalid frame host' };
  }
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    return { ok: false, status: 400, message: 'frame url must not carry credentials or query' };
  }
  const match = /^\/([0-9a-f]{64})$/.exec(url.pathname);
  if (match === null || match[1] === undefined || !HASH_PATTERN.test(match[1])) {
    return { ok: false, status: 400, message: 'invalid frame hash' };
  }
  return { ok: true, sha256: match[1] };
}

/**
 * 词法路径：`<frameRoot>/<前两位>/<hash>.png`。哈希已校验为纯十六进制，
 * 仍再做一次相对路径检查，拒绝未来放宽校验时意外越界。
 */
export function framePathFor(frameRoot: string, sha256: string): string {
  if (!HASH_PATTERN.test(sha256)) {
    throw new RangeError('frame hash must be 64 lowercase hex characters');
  }
  const root = path.resolve(frameRoot);
  const file = path.resolve(root, sha256.slice(0, 2), `${sha256}.png`);
  const relative = path.relative(root, file);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new RangeError('frame path escapes the frame root');
  }
  return file;
}

function insideRoot(realRoot: string, realFile: string): boolean {
  const relative = path.relative(realRoot, realFile);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** 读取一帧并组装可直接交给 Electron `Response` 的结果。 */
export async function serveFrame(frameRoot: string, rawUrl: string): Promise<FrameResponse> {
  const parsed = parseFrameUrl(rawUrl);
  if (!parsed.ok) return failure(parsed.status, parsed.message);

  let file: string;
  try {
    file = framePathFor(frameRoot, parsed.sha256);
  } catch {
    return failure(403, 'frame path rejected');
  }

  let bytes: Uint8Array;
  try {
    // 先解析真实路径并校验，再读文件：避免检查后被符号链接替换的 TOCTOU。
    const [realRoot, realFile] = await Promise.all([realpath(frameRoot), realpath(file)]);
    if (!insideRoot(realRoot, realFile)) return failure(403, 'frame path rejected');
    bytes = await readFile(realFile);
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return failure(404, 'frame not found');
    return failure(500, 'frame could not be read');
  }

  if (
    bytes.byteLength < PNG_SIGNATURE.byteLength ||
    PNG_SIGNATURE.some((value, index) => bytes[index] !== value)
  ) {
    return failure(415, 'frame is not a png');
  }

  return {
    status: 200,
    headers: {
      'content-type': FRAME_CONTENT_TYPE,
      'content-length': String(bytes.byteLength),
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
    body: bytes,
  };
}
