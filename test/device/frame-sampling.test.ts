import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  decodeFrameOrThrow,
  pixelAssertions,
  samplePixelPoints,
} from '../../src/device/windows/frame-sampling.js';
import { decodePng } from '../../src/device/windows/windows-device.js';
import { encodePng } from '../verify/png-fixture.js';

/**
 * 帧采样：从录制帧里挑可回放的像素断言。合成 PNG，不碰真实截图。
 */

const WIDTH = 40;
const HEIGHT = 30;

type Rgb = readonly [number, number, number];

function canvas(color: Rgb): Uint8Array {
  const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) {
    rgba[index * 4] = color[0];
    rgba[index * 4 + 1] = color[1];
    rgba[index * 4 + 2] = color[2];
    rgba[index * 4 + 3] = 255;
  }
  return rgba;
}

function paint(
  rgba: Uint8Array,
  box: { x: number; y: number; width: number; height: number },
  color: Rgb,
): Uint8Array {
  const copy = new Uint8Array(rgba);
  for (let y = box.y; y < box.y + box.height; y += 1) {
    for (let x = box.x; x < box.x + box.width; x += 1) {
      const index = (y * WIDTH + x) * 4;
      copy[index] = color[0];
      copy[index + 1] = color[1];
      copy[index + 2] = color[2];
    }
  }
  return copy;
}

function decode(rgba: Uint8Array) {
  const decoded = decodePng(new Uint8Array(encodePng({ width: WIDTH, height: HEIGHT, rgba })));
  assert.ok(decoded !== null);
  return decoded;
}

test('变化点只取与参照帧不同的像素，颜色写成 #rrggbb', () => {
  const before = decode(canvas([0, 0, 0]));
  const after = decode(
    paint(canvas([0, 0, 0]), { x: 20, y: 15, width: 10, height: 8 }, [255, 0, 0]),
  );

  const points = samplePixelPoints({ settled: [after], changedFrom: before, count: 3 });
  assert.equal(points.length, 3);
  for (const point of points) {
    assert.equal(point.color, '#ff0000');
    // 归一化坐标落在红块里（x 0.5–0.75，y 0.5–0.766）。
    assert.ok(point.x > 0.5 && point.x < 0.75, `x=${point.x}`);
    assert.ok(point.y > 0.5 && point.y < 0.77, `y=${point.y}`);
  }
});

test('多帧一致才选中：只在其中一帧出现的像素被排除', () => {
  const before = decode(canvas([0, 0, 0]));
  const settledA = decode(
    paint(canvas([0, 0, 0]), { x: 20, y: 15, width: 10, height: 8 }, [255, 0, 0]),
  );
  // 第二帧在同一小块里改掉一个像素（模拟闪烁）：该点不能成为断言。
  const settledB = decode(
    paint(
      paint(canvas([0, 0, 0]), { x: 20, y: 15, width: 10, height: 8 }, [255, 0, 0]),
      { x: 22, y: 17, width: 1, height: 1 },
      [0, 0, 255],
    ),
  );

  const points = samplePixelPoints({
    settled: [settledA, settledB],
    changedFrom: before,
    count: 12,
  });
  assert.ok(points.length > 0);
  for (const point of points) {
    const x = Math.floor(point.x * WIDTH);
    const y = Math.floor(point.y * HEIGHT);
    assert.notEqual(`${x},${y}`, '22,17');
    assert.equal(point.color, '#ff0000');
  }
});

test('没有变化点时返回空数组（由调用方决定报错还是退到稳定点）', () => {
  const before = decode(canvas([10, 10, 10]));
  const after = decode(canvas([10, 10, 10]));
  assert.deepEqual(samplePixelPoints({ settled: [after], changedFrom: before, count: 3 }), []);
  assert.equal(samplePixelPoints({ settled: [after], count: 2 }).length, 2);
});

test('采样数量不超过候选数，且点之间不重复', () => {
  const after = decode(canvas([1, 2, 3]));
  const points = samplePixelPoints({ settled: [after], count: 999 });
  assert.ok(points.length > 0);
  assert.equal(new Set(points.map((point) => `${point.x},${point.y}`)).size, points.length);
});

test('帧尺寸中途变化显式报错，不把归一化坐标算错', () => {
  const before = decode(canvas([0, 0, 0]));
  const wider = decodePng(
    new Uint8Array(encodePng({ width: WIDTH + 4, height: HEIGHT, rgba: canvas([9, 9, 9]) })),
  );
  assert.ok(wider !== null);
  assert.throws(
    () => samplePixelPoints({ settled: [wider], changedFrom: before, count: 1 }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_CAPTURE_FAILED &&
      error.detail === 'frame_size_changed',
  );
});

test('像素断言：全帧区域、point 模式、可带 ledgerField', () => {
  const assertions = pixelAssertions([{ x: 0.25, y: 0.5, color: '#a1b2c3' }], {
    ledgerField: 'screen',
  });
  assert.equal(assertions.length, 1);
  const assertion = assertions[0];
  assert.ok(assertion !== undefined);
  assert.equal(assertion.kind, 'pixel');
  assert.equal(assertion.mode, 'point');
  assert.equal(assertion.color, '#a1b2c3');
  assert.deepEqual(assertion.region, { x: 0, y: 0, width: 1, height: 1 });
  assert.deepEqual(assertion.point, { x: 0.25, y: 0.5 });
  assert.equal(assertion.ledgerField, 'screen');
});

test('解不开的帧显式报 decode_failed', () => {
  assert.throws(
    () =>
      decodeFrameOrThrow({
        data: new Uint8Array([1, 2, 3, 4]),
        mime: 'image/png',
        width: 2,
        height: 2,
        space: 'screenshot',
        mode: 'frame_pool',
        capturedAt: '2026-12-10T00:00:00.000Z',
        captureMs: 1,
        contentHash: 'a'.repeat(64),
      }),
    (error: unknown) =>
      error instanceof CapyAgentError &&
      error.code === ERROR.DEVICE_CAPTURE_FAILED &&
      error.detail === 'decode_failed',
  );
});

test('小到不足一格的 UI 变化也能被采到（4px 墨点）', () => {
  const before = decode(canvas([255, 255, 255]));
  const after = decode(
    paint(canvas([255, 255, 255]), { x: 21, y: 11, width: 4, height: 4 }, [0, 0, 0]),
  );
  const points = samplePixelPoints({ settled: [after], changedFrom: before, count: 3 });
  assert.ok(points.length > 0, 'the dot must be sampled even though it is smaller than a cell');
  for (const point of points) {
    assert.equal(point.color, '#000000');
    const x = Math.floor(point.x * WIDTH);
    const y = Math.floor(point.y * HEIGHT);
    assert.ok(x >= 21 && x < 25 && y >= 11 && y < 15, `point ${x},${y} is outside the dot`);
  }
});
