import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { Region } from '../../contracts/common.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  COLOR_TOLERANCE,
  parseColor,
  type RecognitionImage,
  type RecognitionRequest,
  type RecognitionResult,
  type Recognizer,
  type Rgb,
} from '../../contracts/recognition.js';
import type { TargetAnchor } from '../../contracts/workflow.js';
import { nativeEnv, startNative, X11_OUTPUT_LIMIT, x11HelperPath } from './native-run.js';

const MAX_TEMPLATE_BYTES = 2 * 1024 * 1024;
const MAX_TEMPLATE_PIXELS = 256 * 256;
const MAX_COMPARE = 15_000_000;

export type LinuxPixels = { width: number; height: number; rgba: Buffer };
type Bounds = { x: number; y: number; width: number; height: number };

function rect(image: Pick<RecognitionImage, 'width' | 'height'>, region: Region): Bounds {
  const x = Math.floor(region.x * image.width),
    y = Math.floor(region.y * image.height);
  const right = Math.ceil((region.x + region.width) * image.width),
    bottom = Math.ceil((region.y + region.height) * image.height);
  if (
    x < 0 ||
    y < 0 ||
    right > image.width ||
    bottom > image.height ||
    right <= x ||
    bottom <= y ||
    ![x, y, right, bottom].every(Number.isSafeInteger)
  )
    throw new CapyAgentError(ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS, '识别区域超出截图范围');
  return { x, y, width: right - x, height: bottom - y };
}

function normalized(box: Bounds, image: Pick<RecognitionImage, 'width' | 'height'>): Region {
  return {
    x: box.x / image.width,
    y: box.y / image.height,
    width: box.width / image.width,
    height: box.height / image.height,
  };
}

function matchPixel(rgba: Buffer, index: number, color: Rgb, tolerance: number): boolean {
  return (
    Math.abs((rgba[index] as number) - color.r) <= tolerance &&
    Math.abs((rgba[index + 1] as number) - color.g) <= tolerance &&
    Math.abs((rgba[index + 2] as number) - color.b) <= tolerance
  );
}

function scanTemplate(
  image: LinuxPixels,
  needle: LinuxPixels,
  area: Bounds,
  threshold: number,
  count?: number,
): { score: number; hits: number; box?: Region } {
  if (needle.width * needle.height > MAX_TEMPLATE_PIXELS)
    throw new CapyAgentError(
      ERROR.DEVICE_RECOGNITION_FAILED,
      '模板超过 65536 像素，请使用局部图标',
    );
  const lastX = area.x + area.width - needle.width,
    lastY = area.y + area.height - needle.height;
  const offsets = new Uint32Array(needle.width * needle.height);
  let visible = 0;
  for (let i = 0; i < offsets.length; i++) {
    if (needle.rgba[i * 4 + 3]) offsets[visible++] = i;
  }
  if (!visible) throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, '模板没有可见像素');
  let score = 0,
    comparisons = 0,
    hits = 0;
  let box: Bounds | undefined;
  const accepted: Bounds[] | undefined = count === undefined ? undefined : [];
  const minimum = Math.ceil(threshold * visible);
  for (let y = area.y; y <= lastY; y++) {
    for (let x = area.x; x <= lastX; x++) {
      const w = needle.width,
        h = needle.height;
      if (accepted?.some((b) => b.x < x + w && b.x + w > x && b.y < y + h && b.y + h > y)) continue;
      let missed = 0,
        matched = 0;
      const base = (y * image.width + x) * 4;
      for (let n = 0; n < visible && missed <= visible - minimum; n++) {
        if (++comparisons > MAX_COMPARE)
          throw new CapyAgentError(
            ERROR.DEVICE_RECOGNITION_FAILED,
            '模板搜索超出计算上限，请缩小搜索区域或提高阈值',
          );
        const offset = offsets[n] as number;
        const p = base + (Math.floor(offset / w) * image.width + (offset % w)) * 4;
        const q = offset * 4;
        const delta = Math.abs((image.rgba[p] as number) - (needle.rgba[q] as number));
        if (
          delta <= COLOR_TOLERANCE &&
          Math.abs((image.rgba[p + 1] as number) - (needle.rgba[q + 1] as number)) <=
            COLOR_TOLERANCE &&
          Math.abs((image.rgba[p + 2] as number) - (needle.rgba[q + 2] as number)) <=
            COLOR_TOLERANCE
        )
          matched++;
        else missed++;
      }
      if (matched < minimum) continue;
      const quality = matched / visible;
      if (accepted !== undefined && count !== undefined) {
        accepted.push({ x, y, width: w, height: h });
        if (accepted.length >= count) return { score: quality, hits: accepted.length };
        continue;
      }
      score = Math.max(score, quality);
      hits++;
      if (hits === 1) box = { x, y, width: w, height: h };
      else if (score === 1) return { score, hits };
    }
  }
  return {
    score,
    hits: accepted?.length ?? hits,
    ...(hits === 1 && box !== undefined ? { box: normalized(box, image) } : {}),
  };
}

export class LinuxRecognizer implements Recognizer {
  private readonly helper: string;
  private readonly templateRoot: string | undefined;
  private readonly env: Record<string, string>;

  constructor(
    options: { helperPath?: string; templateRoot?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.helper = options.helperPath ?? x11HelperPath;
    this.templateRoot = options.templateRoot;
    this.env = nativeEnv(options.env ?? process.env);
  }

  async decode(bytes: Uint8Array, signal?: AbortSignal): Promise<LinuxPixels> {
    if (bytes.byteLength > X11_OUTPUT_LIMIT)
      throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, 'PNG 超出识别大小上限');
    const result = await startNative(this.helper, ['decode'], {
      env: this.env,
      timeoutMs: 2400,
      signal,
      limit: X11_OUTPUT_LIMIT,
      stdin: bytes,
    }).done;
    const header = result.stdout.indexOf(10);
    if (result.code !== 0 || result.aborted || header < 3 || header > 20)
      throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, '无法解码受限 PNG 帧');
    const [width, height] = result.stdout.toString('ascii', 0, header).split(' ').map(Number);
    const rgba = result.stdout.subarray(header + 1);
    if (
      width === undefined ||
      height === undefined ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1 ||
      width * height * 4 !== rgba.length
    )
      throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, 'PNG 尺寸与像素数据不一致');
    return { width, height, rgba };
  }

  private async template(id: string, signal?: AbortSignal): Promise<LinuxPixels> {
    if (this.templateRoot === undefined || !/^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,119}$/u.test(id))
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
        '模板标识无效或未配置 Linux 模板库',
      );
    try {
      const root = await realpath(this.templateRoot);
      const file = join(root, id.endsWith('.png') ? id : `${id}.png`);
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await handle.stat();
        const actual = await realpath(`/proc/self/fd/${handle.fd}`);
        const actualPath = relative(root, actual);
        if (
          actualPath.startsWith('..') ||
          isAbsolute(actualPath) ||
          !info.isFile() ||
          info.size > MAX_TEMPLATE_BYTES
        )
          throw new CapyAgentError(
            ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
            '模板超出受信目录或大小上限',
          );
        const bytes = Buffer.allocUnsafe(info.size + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== info.size)
          throw new CapyAgentError(
            ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
            '模板在读取时发生变化',
          );
        return await this.decode(bytes.subarray(0, bytesRead), signal);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (error instanceof CapyAgentError || signal?.aborted) throw error;
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_TEMPLATE_MISSING,
        '无法读取已登记的 PNG 模板',
      );
    }
  }

  async recognize(
    request: RecognitionRequest,
    image: RecognitionImage,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    const area = rect(image, request.region);
    const pixels = await this.decode(image.data, signal);
    if (pixels.width !== image.width || pixels.height !== image.height)
      throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, '识别帧的声明尺寸不正确');
    if (request.kind === 'ocr') return this.ocr(request, pixels, area, signal);
    if (request.kind === 'color') {
      const color = parseColor(request.color);
      if (color === null)
        throw new CapyAgentError(ERROR.DEVICE_RECOGNITION_FAILED, '颜色需要 #RRGGBB 格式');
      const tolerance = request.tolerance ?? COLOR_TOLERANCE;
      let hits = 0,
        left = image.width,
        top = image.height,
        right = 0,
        bottom = 0;
      for (let y = area.y; y < area.y + area.height; y++) {
        for (let x = area.x; x < area.x + area.width; x++) {
          if (!matchPixel(pixels.rgba, (y * image.width + x) * 4, color, tolerance)) continue;
          hits++;
          left = Math.min(x, left);
          top = Math.min(y, top);
          right = Math.max(x, right);
          bottom = Math.max(y, bottom);
        }
      }
      return {
        kind: 'color',
        hit: hits > 0,
        score: hits / (area.width * area.height),
        ...(hits === 0
          ? {}
          : {
              box: normalized(
                { x: left, y: top, width: right - left + 1, height: bottom - top + 1 },
                image,
              ),
            }),
      };
    }
    const template = await this.template(request.templateId, signal);
    const result = scanTemplate(
      pixels,
      template,
      area,
      request.kind === 'template' ? request.threshold : 0.95,
      request.kind === 'feature' ? Math.min(128, request.count) : undefined,
    );
    const box = result.box === undefined ? {} : { box: result.box };
    return request.kind === 'template'
      ? { kind: 'template', score: result.score, hit: result.hits > 0, ...box }
      : { kind: 'feature', count: result.hits, hit: result.hits >= request.count, ...box };
  }

  /** Return a box only when exactly one candidate in the requested region matches. */
  async locate(
    target: Extract<TargetAnchor, { strategy: 'ocr' | 'template' }>,
    image: RecognitionImage,
    signal: AbortSignal,
  ): Promise<Region | undefined> {
    if (target.strategy === 'template') {
      const { strategy: _strategy, offset: _offset, ...request } = target;
      const result = await this.recognize({ kind: 'template', ...request }, image, signal);
      return result.kind === 'template' && result.hit ? result.box : undefined;
    }
    const result = await this.recognize(
      { kind: 'ocr', text: target.text, mode: target.mode, region: target.region },
      image,
      signal,
    );
    if (result.kind !== 'ocr' || !result.candidates?.length) return undefined;
    let match: number;
    if (target.mode === 'regex') {
      try {
        // Regex source is model data, and OCR lines can be long. Bound the match time.
        match = runInNewContext(
          `
          const pattern = new RegExp(source);
          let found = -1;
          for (let i = 0; i < candidates.length; i++) {
            if (!pattern.test(candidates[i].text)) continue;
            if (found !== -1) { found = -1; break; }
            found = i;
          }
          found;
        `,
          { source: target.text, candidates: result.candidates },
          { timeout: 40 },
        ) as number;
      } catch {
        return undefined;
      }
    } else {
      match = -1;
      for (const [i, candidate] of result.candidates.entries()) {
        if (
          !(target.mode === 'equals'
            ? candidate.text === target.text
            : candidate.text.includes(target.text))
        )
          continue;
        if (match !== -1) return undefined;
        match = i;
      }
    }
    const candidate = result.candidates[match];
    return (candidate?.score ?? 0) >= (target.threshold ?? 0) ? candidate?.box : undefined;
  }

  private async ocr(
    request: Extract<RecognitionRequest, { kind: 'ocr' }>,
    image: LinuxPixels,
    area: Bounds,
    signal?: AbortSignal,
  ): Promise<RecognitionResult> {
    // The helper bounded and validated the PNG; pass only the requested crop as a plain gray raster.
    const header = `P5\n${area.width} ${area.height}\n255\n`;
    const raster = Buffer.allocUnsafe(header.length + area.width * area.height);
    let offset = raster.write(header, 'ascii');
    for (let row = 0; row < area.height; row++) {
      let p = ((area.y + row) * image.width + area.x) * 4;
      for (let col = 0; col < area.width; col++, p += 4) {
        raster[offset++] =
          (77 * (image.rgba[p] as number) +
            150 * (image.rgba[p + 1] as number) +
            29 * (image.rgba[p + 2] as number)) >>
          8;
      }
    }
    const language = /\p{Script=Han}/u.test(request.text) ? 'chi_sim+eng' : 'eng';
    const result = await startNative('tesseract', ['stdin', 'stdout', '-l', language, 'tsv'], {
      env: this.env,
      timeoutMs: 5000,
      signal,
      limit: 1024 * 1024,
      stdin: raster,
    }).done;
    if (result.spawnError)
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_MODEL_MISSING,
        'OCR 需要本机 Tesseract 和对应语言数据',
      );
    if (result.code !== 0 || result.aborted)
      throw new CapyAgentError(
        ERROR.DEVICE_RECOGNITION_FAILED,
        'Tesseract 未能识别截图，请检查语言数据或图像尺寸',
      );
    const lines = new Map<string, { box: Bounds; text: string; score: number }>();
    for (const row of result.stdout.toString('utf8').split('\n')) {
      const f = row.split('\t');
      if (f[0] !== '5' || f[11] === undefined) continue;
      const text = f[11].replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
      const x = Number(f[6]) + area.x,
        y = Number(f[7]) + area.y,
        width = Number(f[8]),
        height = Number(f[9]),
        score = Number(f[10]) / 100;
      if (
        !text ||
        ![x, y, width, height].every(Number.isSafeInteger) ||
        width < 1 ||
        height < 1 ||
        !Number.isFinite(score) ||
        score < 0 ||
        score > 1 ||
        x < area.x ||
        y < area.y ||
        x + width > area.x + area.width ||
        y + height > area.y + area.height
      )
        continue;
      const id = f.slice(1, 5).join(':');
      const line = lines.get(id);
      if (line === undefined) lines.set(id, { box: { x, y, width, height }, text, score });
      else {
        const left = Math.min(x, line.box.x),
          top = Math.min(y, line.box.y);
        line.box = {
          x: left,
          y: top,
          width: Math.max(x + width, line.box.x + line.box.width) - left,
          height: Math.max(y + height, line.box.y + line.box.height) - top,
        };
        line.text += ` ${text}`;
        line.score = Math.min(score, line.score);
      }
    }
    const labels = new Map<string, number>();
    for (const { text } of lines.values()) labels.set(text, (labels.get(text) ?? 0) + 1);
    const candidates = Array.from(lines.values(), ({ box, ...candidate }) => ({
      ...candidate,
      ...(labels.get(candidate.text) === 1 ? { box: normalized(box, image) } : {}),
    }));
    const top = candidates[0];
    return top === undefined
      ? { kind: 'ocr', hit: false, candidates }
      : { kind: 'ocr', hit: true, ...top, candidates };
  }
}
