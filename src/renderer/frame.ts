/**
 * 证据帧 URL（`capyagent-frame://`）。
 *
 * 主进程只接受 `capyagent-frame://sha256/<64 位小写十六进制>`；渲染层不拼接文件路径，
 * 也不把绝对路径带进 DOM。哈希不合法时返回空串，调用方据此不渲染图片。
 */
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export function frameUrl(sha256: string | undefined): string | undefined {
  if (sha256 === undefined || !HASH_PATTERN.test(sha256)) return undefined;
  return `capyagent-frame://sha256/${sha256}`;
}
