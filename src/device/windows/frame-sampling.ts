import type { Region } from '../../contracts/common.js';
import type { Frame } from '../../contracts/device.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { PixelAssertion } from '../../contracts/workflow.js';
import { type DecodedPng, decodePng } from './windows-device.js';

/**
 * 帧采样（LY-03）：从录制时截到的帧里挑出可回放的像素断言。
 *
 * 用途有三处，全部要求「同一段帧必然挑出同一批点」：
 *   - 每个动作的后置断言（`until`）：动作之后画面变成了什么样；
 *   - `wait` 的结束条件：等待结束时画面应是什么样；
 *   - Trace 的 `goalAssertions`：录制结束时的画面与开始时不同在哪里。
 *
 * 只挑「多帧一致」的点（稳定点），并可选地要求「与参照帧不同」（变化点）。
 * 闪烁的光标、动画帧因此不会被写成断言。
 */

export type SamplePoint = {
  /** 相对截图空间的 0–1 坐标；与全部断言几何量同一坐标系。 */
  readonly x: number;
  readonly y: number;
  /** `#rrggbb`。 */
  readonly color: string;
};

const DEFAULT_COLUMNS = 12;
const DEFAULT_ROWS = 8;
const FULL_REGION: Region = { x: 0, y: 0, width: 1, height: 1 };

/** 解码一帧；解不开或尺寸与 `Frame` 不符都显式失败，不猜像素。 */
export function decodeFrameOrThrow(frame: Frame): DecodedPng {
  const decoded = decodePng(frame.data);
  if (decoded === null) {
    throw new CapyAgentError(
      ERROR.DEVICE_CAPTURE_FAILED,
      `cannot decode the captured PNG (${frame.width}x${frame.height})`,
      { detail: 'decode_failed' },
    );
  }
  if (decoded.width !== frame.width || decoded.height !== frame.height) {
    throw new CapyAgentError(
      ERROR.DEVICE_CAPTURE_FAILED,
      `decoded frame is ${decoded.width}x${decoded.height}, header says ${frame.width}x${frame.height}`,
      { detail: 'decode_failed' },
    );
  }
  return decoded;
}

function pixelAt(frame: DecodedPng, x: number, y: number): { r: number; g: number; b: number } {
  const index = (y * frame.width + x) * frame.channels;
  return {
    r: frame.pixels[index] ?? 0,
    g: frame.pixels[index + 1] ?? 0,
    b: frame.pixels[index + 2] ?? 0,
  };
}

function hex(rgb: { r: number; g: number; b: number }): string {
  const part = (value: number): string => value.toString(16).padStart(2, '0');
  return `#${part(rgb.r)}${part(rgb.g)}${part(rgb.b)}`;
}

function assertSameShape(frames: readonly DecodedPng[], what: string): void {
  const first = frames[0];
  if (first === undefined) return;
  for (const frame of frames) {
    if (frame.width !== first.width || frame.height !== first.height) {
      throw new CapyAgentError(
        ERROR.DEVICE_CAPTURE_FAILED,
        `${what} changed size mid-recording (${first.width}x${first.height} → ${frame.width}x${frame.height}); normalized points would be wrong`,
        { detail: 'frame_size_changed' },
      );
    }
  }
}

/**
 * 挑 `count` 个采样点：先按网格取候选，候选必须在全部 `settled` 帧里颜色相同，
 * 且（给了 `changedFrom` 时）与参照帧不同；再用「离已选点最远」的贪心保证分散。
 */
export function samplePixelPoints(args: {
  readonly settled: readonly DecodedPng[];
  readonly changedFrom?: DecodedPng;
  readonly count: number;
  readonly columns?: number;
  readonly rows?: number;
}): SamplePoint[] {
  const { settled, changedFrom, count } = args;
  const first = settled[0];
  if (first === undefined || count <= 0) return [];
  assertSameShape(settled, 'the settled frames');
  if (changedFrom !== undefined) assertSameShape([first, changedFrom], 'the reference frame');

  const columns = Math.max(1, args.columns ?? DEFAULT_COLUMNS);
  const rows = Math.max(1, args.rows ?? DEFAULT_ROWS);

  type Candidate = { x: number; y: number; nx: number; ny: number; color: string };
  const candidates: Candidate[] = [];

  const qualifies = (x: number, y: number): string | null => {
    const color = pixelAt(first, x, y);
    for (const frame of settled) {
      const other = pixelAt(frame, x, y);
      if (other.r !== color.r || other.g !== color.g || other.b !== color.b) return null;
    }
    if (changedFrom !== undefined) {
      const reference = pixelAt(changedFrom, x, y);
      if (reference.r === color.r && reference.g === color.g && reference.b === color.b) {
        return null;
      }
    }
    return hex(color);
  };

  for (let row = 0; row < rows; row += 1) {
    const top = Math.floor((row / rows) * first.height);
    const bottom = Math.max(top + 1, Math.floor(((row + 1) / rows) * first.height));
    for (let column = 0; column < columns; column += 1) {
      const left = Math.floor((column / columns) * first.width);
      const right = Math.max(left + 1, Math.floor(((column + 1) / columns) * first.width));
      // 没有参照帧时取单元中心（避开边框）；要「变化点」时在单元内逐像素找第一个
      // 合格点——小而关键的 UI 变化（一个 4px 的墨点）落在格子里却不在中心。
      if (changedFrom === undefined) {
        const x = Math.min(first.width - 1, Math.floor((left + right) / 2));
        const y = Math.min(first.height - 1, Math.floor((top + bottom) / 2));
        const color = qualifies(x, y);
        if (color !== null) {
          candidates.push({
            x,
            y,
            nx: (x + 0.5) / first.width,
            ny: (y + 0.5) / first.height,
            color,
          });
        }
        continue;
      }
      let found: Candidate | null = null;
      for (let y = top; y < Math.min(bottom, first.height) && found === null; y += 1) {
        for (let x = left; x < Math.min(right, first.width); x += 1) {
          const color = qualifies(x, y);
          if (color === null) continue;
          found = { x, y, nx: (x + 0.5) / first.width, ny: (y + 0.5) / first.height, color };
          break;
        }
      }
      if (found !== null) candidates.push(found);
    }
  }
  if (candidates.length === 0) return [];

  const chosen: Candidate[] = [candidates[0] as Candidate];
  while (chosen.length < Math.min(count, candidates.length)) {
    let best: Candidate | undefined;
    let bestDistance = -1;
    for (const candidate of candidates) {
      if (chosen.includes(candidate)) continue;
      let nearest = Number.POSITIVE_INFINITY;
      for (const picked of chosen) {
        const distance = Math.hypot(candidate.nx - picked.nx, candidate.ny - picked.ny);
        if (distance < nearest) nearest = distance;
      }
      if (nearest > bestDistance) {
        bestDistance = nearest;
        best = candidate;
      }
    }
    if (best === undefined) break;
    chosen.push(best);
  }

  return chosen.map((point) => ({ x: point.nx, y: point.ny, color: point.color }));
}

/**
 * 采样点 → 像素断言。`ledgerField` 只在 goal 断言上用（编译器据此确定
 * `progressFields` 的合法来源，§5.4）。
 */
export function pixelAssertions(
  points: readonly SamplePoint[],
  options: { readonly ledgerField?: string } = {},
): PixelAssertion[] {
  return points.map((point) => ({
    kind: 'pixel',
    mode: 'point',
    color: point.color,
    region: { ...FULL_REGION },
    point: { x: Number(point.x.toFixed(6)), y: Number(point.y.toFixed(6)) },
    ...(options.ledgerField === undefined ? {} : { ledgerField: options.ledgerField }),
  }));
}
