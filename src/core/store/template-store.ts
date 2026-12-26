import type { Dirent } from 'node:fs';
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { writeFileAtomic } from '../trace/fs-utils.js';
import { type DecodedPngImage, decodePng, PngDecodeError } from '../verify/png.js';
import { encodePng } from '../verify/png-encode.js';

/**
 * 模板资产库（Issue #32）。
 *
 * 布局：`<dataRoot>/templates/<id>.png`。设备层启动时把该目录下每个 PNG
 * 以文件名为 `templateId` 注册进 MaaFramework（`maa-recognition-runtime.ts`），
 * 因此文件名就是模板标识，不另设索引文件。
 *
 * 规则：
 *  - id 是小写路径段 `[a-z0-9][a-z0-9._-]{0,63}`，不接受大写、首字符符号或更长；
 *  - 只接收 8 位 RGB/RGBA PNG，尺寸 8×8 到 512×512；
 *  - 写文件走临时文件 + rename，崩溃后要么旧内容要么新内容；
 *  - 同 id 同字节幂等（`created: false`），同 id 不同字节 → `SKILL_VERSION_CONFLICT`，
 *    沿用资产库的同一身份语义，不覆盖用户已有模板。
 */

export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const TEMPLATE_MIN_SIZE = 8;
export const TEMPLATE_MAX_SIZE = 512;

export type TemplateRegion = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type TemplateEntry = {
  readonly id: string;
  readonly file: string;
  readonly bytes: number;
};

export type AddedTemplate = TemplateEntry & {
  /** false 表示同 id 同内容已存在，本次没有改写文件。 */
  readonly created: boolean;
};

export type AddTemplateInput = {
  readonly id: string;
  readonly png: Uint8Array;
};

export type AddTemplateCropInput = {
  readonly id: string;
  readonly framePng: Uint8Array;
  /** 像素坐标，原点在帧左上角；裁剪结果必须仍在 8×8–512×512 内。 */
  readonly region: TemplateRegion;
};

function invalid(message: string, cause?: unknown): CapyAgentError {
  return new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, message, {
    detail: 'template_invalid',
    ...(cause === undefined ? {} : { cause }),
  });
}

function assertTemplateId(id: string): void {
  if (!TEMPLATE_ID_PATTERN.test(id)) {
    throw invalid(`template id must match [a-z0-9][a-z0-9._-]{0,63}, got ${JSON.stringify(id)}`);
  }
}

function hasPngSignature(data: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (data.length < signature.length) return false;
  return signature.every((byte, index) => data[index] === byte);
}

function dimensionsError(width: number, height: number): CapyAgentError {
  return invalid(
    `template image must be ${TEMPLATE_MIN_SIZE}x${TEMPLATE_MIN_SIZE}..` +
      `${TEMPLATE_MAX_SIZE}x${TEMPLATE_MAX_SIZE}, got ${width}x${height}`,
  );
}

function assertTemplateSize(width: number, height: number): void {
  if (
    width < TEMPLATE_MIN_SIZE ||
    height < TEMPLATE_MIN_SIZE ||
    width > TEMPLATE_MAX_SIZE ||
    height > TEMPLATE_MAX_SIZE
  ) {
    throw dimensionsError(width, height);
  }
}

function decodeTemplatePng(id: string, png: Uint8Array): { width: number; height: number } {
  if (!hasPngSignature(png)) {
    throw invalid(`template ${id} is not a PNG (bad signature)`);
  }
  try {
    const decoded = decodePng(png);
    assertTemplateSize(decoded.width, decoded.height);
    return { width: decoded.width, height: decoded.height };
  } catch (error) {
    if (error instanceof CapyAgentError) throw error;
    if (error instanceof PngDecodeError || error instanceof RangeError) {
      const reason = error instanceof Error ? error.message : String(error);
      throw invalid(`template ${id} cannot be decoded: ${reason}`, error);
    }
    throw error;
  }
}

function validateRegion(region: TemplateRegion, frame: { width: number; height: number }): void {
  for (const [name, value] of [
    ['x', region.x],
    ['y', region.y],
    ['width', region.width],
    ['height', region.height],
  ] as const) {
    if (!Number.isInteger(value) || value < 0) {
      throw invalid(`crop region ${name} must be a non-negative integer, got ${value}`);
    }
  }
  if (region.width === 0 || region.height === 0) {
    throw invalid(`crop region must not be empty, got ${region.width}x${region.height}`);
  }
  if (region.x + region.width > frame.width || region.y + region.height > frame.height) {
    throw invalid(
      `crop region ${region.x},${region.y},${region.width}x${region.height} is outside the ` +
        `${frame.width}x${frame.height} frame`,
    );
  }
}

function cropRgba(frame: DecodedPngImage, region: TemplateRegion): Uint8Array {
  const cropped = new Uint8Array(region.width * region.height * 4);
  for (let y = 0; y < region.height; y += 1) {
    const sourceRow = (region.y + y) * frame.width;
    for (let x = 0; x < region.width; x += 1) {
      const source = (sourceRow + region.x + x) * 4;
      const target = (y * region.width + x) * 4;
      cropped[target] = frame.pixels[source] ?? 0;
      cropped[target + 1] = frame.pixels[source + 1] ?? 0;
      cropped[target + 2] = frame.pixels[source + 2] ?? 0;
      cropped[target + 3] = frame.pixels[source + 3] ?? 0;
    }
  }
  return cropped;
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

export class TemplateStore {
  readonly dataRoot: string;
  readonly directory: string;

  constructor(dataRoot: string) {
    this.dataRoot = path.resolve(dataRoot);
    this.directory = path.join(this.dataRoot, 'templates');
  }

  fileOf(id: string): string {
    assertTemplateId(id);
    return path.join(this.directory, `${id}.png`);
  }

  /** 新增或幂等重放同一份内容；不同内容绝不覆盖。 */
  async add(input: AddTemplateInput): Promise<AddedTemplate> {
    const file = this.fileOf(input.id);
    const { width, height } = decodeTemplatePng(input.id, input.png);
    let existing: Buffer;
    try {
      existing = await readFile(file);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      existing = Buffer.alloc(0);
    }
    if (existing.length > 0) {
      if (existing.equals(Buffer.from(input.png))) {
        return { id: input.id, file, bytes: existing.length, created: false };
      }
      throw new CapyAgentError(
        ERROR.SKILL_VERSION_CONFLICT,
        `template ${input.id} already exists with different content (${width}x${height})`,
      );
    }
    await mkdir(this.directory, { recursive: true });
    await writeFileAtomic(file, input.png);
    return { id: input.id, file, bytes: input.png.byteLength, created: true };
  }

  /** 从整帧 PNG 按像素区域裁一块新模板；编码只依赖 node:zlib。 */
  async addCrop(input: AddTemplateCropInput): Promise<AddedTemplate> {
    if (!hasPngSignature(input.framePng)) {
      throw invalid(`frame for template ${input.id} is not a PNG (bad signature)`);
    }
    let frame: DecodedPngImage;
    try {
      frame = decodePng(input.framePng);
    } catch (error) {
      if (error instanceof PngDecodeError || error instanceof RangeError) {
        const reason = error instanceof Error ? error.message : String(error);
        throw invalid(`frame for template ${input.id} cannot be decoded: ${reason}`, error);
      }
      throw error;
    }
    validateRegion(input.region, frame);
    assertTemplateSize(input.region.width, input.region.height);
    const png = encodePng({
      width: input.region.width,
      height: input.region.height,
      rgba: cropRgba(frame, input.region),
    });
    return this.add({ id: input.id, png });
  }

  /** 按 id 排序的现有模板；目录不存在等于空目录。 */
  async list(): Promise<TemplateEntry[]> {
    let entries: Dirent[];
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    const templates: TemplateEntry[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.png')) continue;
      const id = entry.name.slice(0, -4);
      if (!TEMPLATE_ID_PATTERN.test(id)) continue;
      const file = path.join(this.directory, entry.name);
      const info = await stat(file);
      templates.push({ id, file, bytes: info.size });
    }
    templates.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    return templates;
  }

  /** 读回模板字节；不存在时给 `STORE_VERSION_NOT_FOUND`，不返回空占位。 */
  async read(id: string): Promise<Uint8Array> {
    const file = this.fileOf(id);
    try {
      const bytes = await readFile(file);
      return new Uint8Array(bytes);
    } catch (error) {
      if (isMissingFile(error)) {
        throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `template not found: ${id}`);
      }
      throw error;
    }
  }

  /** 删除模板；不存在的 id 明确报错。 */
  async remove(id: string): Promise<TemplateEntry> {
    const file = this.fileOf(id);
    let bytes: number;
    try {
      bytes = (await stat(file)).size;
    } catch (error) {
      if (isMissingFile(error)) {
        throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `template not found: ${id}`);
      }
      throw error;
    }
    try {
      await unlink(file);
    } catch (error) {
      if (isMissingFile(error)) {
        throw new CapyAgentError(ERROR.STORE_VERSION_NOT_FOUND, `template not found: ${id}`);
      }
      throw error;
    }
    return { id, file, bytes };
  }
}
