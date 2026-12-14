import { deflateSync, inflateSync } from 'node:zlib';

/**
 * 单一 PNG 编解码模块（TRD §5.2 `pixel` 断言、§6.3 截图/ROI）。
 *
 * 核心与设备两层原先各有一份解码器（一份抛错、一份返回 null），编码器只在设备层。
 * 这里合并为一份严格实现：解码失败一律抛 `PngDecodeError`；需要「解不开就是 null」
 * 的设备适配层在调用处包一层，不再复制解析逻辑。
 *
 * 支持子集：位深 8、颜色类型 2（RGB）或 6（RGBA）、非隔行、压缩方法 0、过滤方法 0。
 * 截图链路固定输出 8 位 PNG，因此调色板、16 位、隔行与 APNG 一律拒绝而不是猜测。
 * 只依赖 `node:zlib`，不引入图像库；CRC 不校验（内容完整性由帧内容哈希负责）。
 */

export class PngDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PngDecodeError';
  }
}

export type DecodedPng = {
  width: number;
  height: number;
  /** 每像素字节数：3（RGB）或 4（RGBA）。 */
  channels: 3 | 4;
  /** 未滤波的原始行数据，行优先，长度 = width * height * channels。 */
  pixels: Uint8Array;
};

export type DecodedRgbaImage = {
  width: number;
  height: number;
  /** 8 位 RGBA，行优先，长度 = width * height * 4。 */
  pixels: Uint8Array;
};

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readChunkType(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset] ?? 0,
    data[offset + 1] ?? 0,
    data[offset + 2] ?? 0,
    data[offset + 3] ?? 0,
  );
}

function readHeader(body: Uint8Array): { width: number; height: number; channels: 3 | 4 } {
  if (body.length !== 13) {
    throw new PngDecodeError(`png: IHDR must be 13 bytes, got ${body.length}`);
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const width = view.getUint32(0);
  const height = view.getUint32(4);
  const depth = body[8] ?? 0;
  const colorType = body[9] ?? 0;
  const compression = body[10] ?? 0;
  const filterMethod = body[11] ?? 0;
  const interlace = body[12] ?? 0;

  if (width === 0 || height === 0) throw new PngDecodeError('png: zero-sized image');
  if (depth !== 8) throw new PngDecodeError(`png: unsupported bit depth ${depth} (only 8)`);
  if (colorType !== 2 && colorType !== 6) {
    throw new PngDecodeError(`png: unsupported color type ${colorType} (only 2 and 6)`);
  }
  if (compression !== 0) {
    throw new PngDecodeError(`png: unsupported compression method ${compression}`);
  }
  if (filterMethod !== 0) {
    throw new PngDecodeError(`png: unsupported filter method ${filterMethod}`);
  }
  if (interlace !== 0) throw new PngDecodeError('png: interlaced images are not supported');

  return { width, height, channels: colorType === 6 ? 4 : 3 };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const distanceLeft = Math.abs(estimate - left);
  const distanceUp = Math.abs(estimate - up);
  const distanceUpLeft = Math.abs(estimate - upLeft);
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) return left;
  return distanceUp <= distanceUpLeft ? up : upLeft;
}

function unfilter(raw: Buffer, width: number, height: number, channels: 3 | 4): Uint8Array {
  const stride = width * channels;
  const expected = (stride + 1) * height;
  if (raw.length < expected) {
    throw new PngDecodeError(
      `png: decompressed size ${raw.length} is smaller than expected ${expected}`,
    );
  }

  const scan = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const source = y * (stride + 1) + 1;
    const target = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x] ?? 0;
      const left = x >= channels ? (scan[target + x - channels] ?? 0) : 0;
      const up = y > 0 ? (scan[target - stride + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= channels ? (scan[target - stride + x - channels] ?? 0) : 0;
      let predicted: number;
      switch (filter) {
        case 0:
          predicted = 0;
          break;
        case 1:
          predicted = left;
          break;
        case 2:
          predicted = up;
          break;
        case 3:
          predicted = (left + up) >> 1;
          break;
        case 4:
          predicted = paeth(left, up, upLeft);
          break;
        default:
          throw new PngDecodeError(`png: unsupported filter type ${filter} in row ${y}`);
      }
      scan[target + x] = (value + predicted) & 0xff;
    }
  }
  return scan;
}

/**
 * 解码 PNG 为原始通道像素。失败抛 `PngDecodeError`，消息带具体原因；
 * 不做部分解码或占位像素。
 */
export function decodePng(data: Uint8Array): DecodedPng {
  if (data.length < 8) throw new PngDecodeError('png: file too short');
  if (!SIGNATURE.equals(Buffer.from(data.subarray(0, 8)))) {
    throw new PngDecodeError('png: bad signature');
  }

  let header: { width: number; height: number; channels: 3 | 4 } | undefined;
  const idat: Buffer[] = [];
  let sawEnd = false;
  let offset = 8;

  while (offset + 12 <= data.length) {
    const view = new DataView(data.buffer, data.byteOffset + offset, 8);
    const length = view.getUint32(0);
    const type = readChunkType(data, offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = bodyStart + length;
    if (bodyEnd + 4 > data.length) {
      throw new PngDecodeError(`png: chunk ${type} overruns the file`);
    }

    const body = data.subarray(bodyStart, bodyEnd);
    if (type === 'IHDR') {
      header = readHeader(body);
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(body));
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    }
    offset = bodyEnd + 4;
  }

  if (header === undefined) throw new PngDecodeError('png: missing IHDR chunk');
  if (idat.length === 0) throw new PngDecodeError('png: missing IDAT chunk');
  if (!sawEnd) throw new PngDecodeError('png: missing IEND chunk');

  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PngDecodeError(`png: inflate failed: ${reason}`);
  }

  return {
    width: header.width,
    height: header.height,
    channels: header.channels,
    pixels: unfilter(raw, header.width, header.height, header.channels),
  };
}

/** 解码并展开为 8 位 RGBA（RGB 的 alpha 补 255）。 */
export function decodePngToRgba(data: Uint8Array): DecodedRgbaImage {
  const decoded = decodePng(data);
  const pixels = new Uint8Array(decoded.width * decoded.height * 4);
  const count = decoded.width * decoded.height;
  for (let index = 0; index < count; index += 1) {
    const source = index * decoded.channels;
    const target = index * 4;
    pixels[target] = decoded.pixels[source] ?? 0;
    pixels[target + 1] = decoded.pixels[source + 1] ?? 0;
    pixels[target + 2] = decoded.pixels[source + 2] ?? 0;
    pixels[target + 3] = decoded.channels === 4 ? (decoded.pixels[source + 3] ?? 0) : 255;
  }
  return { width: decoded.width, height: decoded.height, pixels };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** 编码 8 位 RGB PNG；裁剪后回传需要重新编码（§6.3 ROI）。 */
export function encodeRgbPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(pixels.subarray(y * stride, (y + 1) * stride)).copy(raw, y * (stride + 1) + 1);
  }

  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBytes = Buffer.from(type, 'latin1');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
    return Buffer.concat([length, typeBytes, data, checksum]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
