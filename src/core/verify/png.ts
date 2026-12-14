import { decodePngToRgba } from '../../shared/png.js';

/**
 * 核心层的 PNG 解码入口（TRD §5.2 `pixel` 断言、§6.3 截图）。
 *
 * 解析与滤波逻辑已收敛到 `src/shared/png.ts`；这里只把原始通道展开成 RGBA，
 * 保持核心断言与模板存储使用的既有返回形状。失败仍抛 `PngDecodeError`。
 */

export { PngDecodeError } from '../../shared/png.js';

export type DecodedPngImage = {
  width: number;
  height: number;
  /** 8 位 RGBA，行优先，长度 = width * height * 4。 */
  pixels: Uint8Array;
};

export function decodePng(data: Uint8Array): DecodedPngImage {
  return decodePngToRgba(data);
}
