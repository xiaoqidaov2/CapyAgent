/**
 * 帧字节摘要的跨层备忘。
 *
 * 设备层截图时已经对同一段 `Uint8Array` 算过一次 sha256；内容寻址存储在落盘前还要
 * 校验声明哈希与字节一致。把「字节 → 摘要」记在 `WeakMap` 里，存储层就能复用这次
 * 计算，而不是对每帧再跑一遍 sha256。缓存以字节对象本身为键：对象被复制或替换时
 * 自然 miss，仍会重新计算，语义不变。
 */
const digests = new WeakMap<Uint8Array, string>();

export function rememberFrameDigest(data: Uint8Array, digest: string): void {
  digests.set(data, digest);
}

export function cachedFrameDigest(data: Uint8Array): string | undefined {
  return digests.get(data);
}
