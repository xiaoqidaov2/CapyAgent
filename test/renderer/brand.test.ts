import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BRAND_LOGO_DATA_URL,
  EMPTY_STATE_ART,
  EMPTY_STATE_KINDS as LOGO_KINDS,
} from '../../src/renderer/brand-logo.js';
import {
  EMPTY_STATE_COPY,
  EMPTY_STATE_KINDS,
  EmptyState,
} from '../../src/renderer/components/EmptyState.js';

/**
 * T02 brand artwork, six empty states, multi-frame icon and reproducible brand
 * tooling. All checks are read-only against the committed outputs; the
 * reproducibility check runs `scripts/build/brand.mjs --check` in a temp dir.
 */

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const BRAND_DIR = path.join(REPO_ROOT, 'resources', 'brand');
const BRAND_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build', 'brand.mjs');
const PALETTE = ['#FFFFFF', '#171717', '#B87949', '#F1C99C'] as const;

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type RgbaImage = { width: number; height: number; data: Buffer };

function decodePng(buffer: Buffer): RgbaImage {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
  }
  assert.equal(bitDepth, 8, 'PNG bit depth');
  assert.ok(colorType === 2 || colorType === 6, `PNG color type ${colorType}`);
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos] ?? 0;
    pos += 1;
    const row = Buffer.from(raw.subarray(pos, pos + stride));
    pos += stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? (row[x - bpp] ?? 0) : 0;
      const up = prev[x] ?? 0;
      const upLeft = x >= bpp ? (prev[x - bpp] ?? 0) : 0;
      let value = row[x] ?? 0;
      if (filter === 1) value = (value + left) & 0xff;
      else if (filter === 2) value = (value + up) & 0xff;
      else if (filter === 3) value = (value + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        value = (value + predictor) & 0xff;
      } else {
        assert.equal(filter, 0, `unsupported PNG filter ${filter}`);
      }
      row[x] = value;
    }
    for (let x = 0; x < width; x += 1) {
      const dst = (y * width + x) * 4;
      if (bpp === 4) {
        out[dst] = row[x * 4] ?? 0;
        out[dst + 1] = row[x * 4 + 1] ?? 0;
        out[dst + 2] = row[x * 4 + 2] ?? 0;
        out[dst + 3] = row[x * 4 + 3] ?? 0;
      } else {
        out[dst] = row[x * 3] ?? 0;
        out[dst + 1] = row[x * 3 + 1] ?? 0;
        out[dst + 2] = row[x * 3 + 2] ?? 0;
        out[dst + 3] = 255;
      }
    }
    prev = row;
  }
  return { width, height, data: out };
}

function pngSize(buffer: Buffer): { width: number; height: number } {
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function decodeIco(buffer: Buffer): RgbaImage[] {
  assert.equal(buffer.readUInt16LE(0), 0, 'ICO reserved');
  assert.equal(buffer.readUInt16LE(2), 1, 'ICO type');
  const count = buffer.readUInt16LE(4);
  const frames: RgbaImage[] = [];
  for (let i = 0; i < count; i += 1) {
    const entry = 6 + i * 16;
    const width = buffer[entry] === 0 ? 256 : (buffer[entry] ?? 0);
    const height = buffer[entry + 1] === 0 ? 256 : (buffer[entry + 1] ?? 0);
    const size = buffer.readUInt32LE(entry + 8);
    const offset = buffer.readUInt32LE(entry + 12);
    assert.ok(offset + size <= buffer.length, `ICO frame ${width} inside file`);
    const data = buffer.subarray(offset, offset + size);
    if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
      const png = decodePng(Buffer.from(data));
      frames.push({ width: png.width, height: png.height, data: png.data });
      continue;
    }
    assert.equal(data.readUInt32LE(0), 40, 'DIB header size');
    const dibWidth = data.readInt32LE(4);
    const dibHeight = data.readInt32LE(8) / 2;
    assert.equal(dibWidth, width);
    assert.equal(dibHeight, height);
    assert.equal(data.readUInt16LE(12), 1, 'DIB planes');
    assert.equal(data.readUInt16LE(14), 32, 'DIB bpp');
    assert.equal(data.readUInt32LE(16), 0, 'DIB compression');
    const pixels = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const src = 40 + ((height - 1 - y) * width + x) * 4;
        const dst = (y * width + x) * 4;
        pixels[dst] = data[src + 2] ?? 0;
        pixels[dst + 1] = data[src + 1] ?? 0;
        pixels[dst + 2] = data[src] ?? 0;
        pixels[dst + 3] = data[src + 3] ?? 0;
      }
    }
    frames.push({ width, height, data: pixels });
  }
  return frames;
}

function hexRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function countNear(image: RgbaImage, hex: string, tolerance = 16): number {
  const [r, g, b] = hexRgb(hex);
  let count = 0;
  for (let i = 0; i < image.width * image.height; i += 1) {
    const o = i * 4;
    if (
      Math.abs((image.data[o] ?? 0) - r) <= tolerance &&
      Math.abs((image.data[o + 1] ?? 0) - g) <= tolerance &&
      Math.abs((image.data[o + 2] ?? 0) - b) <= tolerance
    ) {
      count += 1;
    }
  }
  return count;
}

function luminance(image: RgbaImage, index: number): number {
  const o = index * 4;
  return (
    0.2126 * (image.data[o] ?? 0) +
    0.7152 * (image.data[o + 1] ?? 0) +
    0.0722 * (image.data[o + 2] ?? 0)
  );
}

function pngTextChunks(buffer: Buffer): Array<{ keyword: string; text: string }> {
  const chunks: Array<{ keyword: string; text: string }> = [];
  let offset = 8;
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'tEXt') {
      const zero = data.indexOf(0);
      if (zero >= 0) {
        chunks.push({
          keyword: data.subarray(0, zero).toString('latin1'),
          text: data.subarray(zero + 1).toString('latin1'),
        });
      }
    }
    offset += 12 + length;
  }
  return chunks;
}

function svgText(file: string): string {
  return readFileSync(path.join(REPO_ROOT, file), 'utf8');
}

function decodeDataUrl(url: string): Buffer {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  assert.ok(match !== null, 'valid data URL');
  assert.equal(match[2], ';base64', 'brand data URL is base64');
  return Buffer.from(match[3] ?? '', 'base64');
}

test('sixStatesAndIconFrames', async (t) => {
  assert.deepEqual([...EMPTY_STATE_KINDS].sort(), [
    'assets',
    'evidence',
    'logs',
    'schedule',
    'sessions',
    'work',
  ]);
  assert.deepEqual([...LOGO_KINDS].sort(), [...EMPTY_STATE_KINDS].sort());

  for (const kind of EMPTY_STATE_KINDS) {
    const copy = EMPTY_STATE_COPY[kind];
    assert.ok(copy.title.length > 0 && copy.body.length > 0 && copy.actionLabel.length > 0);
    const svgFile = path.join(BRAND_DIR, 'empty', `${kind}.svg`);
    assert.ok(existsSync(svgFile), `missing empty state artwork: ${kind}.svg`);
    const svg = readFileSync(svgFile, 'utf8');
    assert.match(svg, /<svg\b[^>]*viewBox=/, `${kind}.svg has viewBox`);
    assert.match(svg, /<title\b/, `${kind}.svg has accessible title`);
    assert.match(svg, /<desc\b/, `${kind}.svg has accessible description`);
    assert.match(svg, /<text\b/, `${kind}.svg carries visible actionable text`);
    assert.doesNotMatch(svg, /<image\b/i, `${kind}.svg must stay vector`);
    for (const color of PALETTE) {
      assert.ok(svg.includes(color), `${kind}.svg uses ${color}`);
    }
    const data = decodeDataUrl(EMPTY_STATE_ART[kind]);
    assert.equal(data.toString('utf8'), svg, `${kind} data URL matches source SVG`);

    const html = renderToStaticMarkup(
      createElement(EmptyState, {
        kind,
        title: `标题-${kind}`,
        action: createElement('button', { type: 'button' }, `操作-${kind}`),
      }),
    );
    assert.match(html, new RegExp(`data-empty-kind="${kind}"`));
    assert.match(html, new RegExp(`标题-${kind}`));
    assert.match(html, new RegExp(`操作-${kind}`));
    assert.match(html, /<img[^>]*alt=""/, 'decorative empty-state art uses empty alt');
    assert.match(html, /<img[^>]*aria-hidden="true"/);
    assert.match(html, /data:image\/svg\+xml;base64,/);
    assert.match(html, new RegExp(copy.body.slice(0, 6)));
  }

  // The component only accepts the six known kinds.
  assert.throws(
    () =>
      renderToStaticMarkup(
        createElement(EmptyState, {
          kind: 'unknown' as never,
          title: 'x',
        }),
      ),
    /unknown|invalid/i,
  );

  const descriptorHtml = renderToStaticMarkup(
    createElement(EmptyState, {
      kind: 'sessions',
      action: { label: '新建会话' },
    }),
  );
  assert.match(descriptorHtml, /<button[^>]*type="button"[^>]*>新建会话<\/button>/);
  assert.match(descriptorHtml, /还没有会话/);

  // Multi-frame ICO: 16..256 each tier, valid DIB frames, opaque and crisp.
  const ico = readFileSync(path.join(REPO_ROOT, 'build', 'icon.ico'));
  const frames = decodeIco(ico);
  assert.deepEqual(
    frames.map((frame) => frame.width),
    [16, 24, 32, 48, 64, 128, 256],
  );
  for (const frame of frames) {
    assert.equal(frame.width, frame.height);
    let opaque = 0;
    let nonWhite = 0;
    let sharpEdges = 0;
    for (let i = 0; i < frame.width * frame.height; i += 1) {
      if ((frame.data[i * 4 + 3] ?? 0) === 255) opaque += 1;
      if (luminance(frame, i) < 245) nonWhite += 1;
      const x = i % frame.width;
      if (x + 1 < frame.width && Math.abs(luminance(frame, i) - luminance(frame, i + 1)) > 80) {
        sharpEdges += 1;
      }
    }
    assert.equal(opaque, frame.width * frame.height, `${frame.width}px frame is fully opaque`);
    assert.ok(nonWhite > frame.width * frame.height * 0.08, `${frame.width}px has artwork`);
    assert.ok(sharpEdges > frame.width * 0.5, `${frame.width}px has crisp edges`);
  }
  const bigFrame = frames.find((frame) => frame.width === 256);
  assert.ok(bigFrame !== undefined);
  for (const color of PALETTE) {
    assert.ok(countNear(bigFrame, color, 20) > 100, `256px icon contains ${color}`);
  }
  const tinyFrame = frames.find((frame) => frame.width === 16);
  assert.ok(tinyFrame !== undefined);
  assert.ok(countNear(tinyFrame, '#171717', 40) > 4, '16px icon keeps dark outlines');
  assert.ok(countNear(tinyFrame, '#B87949', 40) > 4, '16px icon keeps capybara body');
  assert.ok(countNear(tinyFrame, '#F1C99C', 40) > 2, '16px icon keeps warm highlights');

  // Every generated raster has the expected dimensions and PNG signature.
  const expectedPngs: Array<[string, number]> = [
    ['build/icon-16.png', 16],
    ['build/icon-24.png', 24],
    ['build/icon-32.png', 32],
    ['build/icon-48.png', 48],
    ['build/icon-64.png', 64],
    ['build/icon-128.png', 128],
    ['build/icon-256.png', 256],
    ['build/icon-512.png', 512],
    ['build/icon-1024.png', 1024],
    ['build/icon.png', 512],
    ['resources/brand/logo.png', 256],
    ['src/renderer/assets/capy-logo.png', 256],
  ];
  for (const [file, size] of expectedPngs) {
    const bytes = readFileSync(path.join(REPO_ROOT, file));
    const dims = pngSize(bytes);
    assert.deepEqual(dims, { width: size, height: size }, `${file} dimensions`);
  }
  assert.deepEqual(
    readFileSync(path.join(REPO_ROOT, 'resources/brand/logo.png')),
    readFileSync(path.join(REPO_ROOT, 'src/renderer/assets/capy-logo.png')),
    'renderer logo stays in sync with brand logo',
  );
  const icon256 = decodePng(readFileSync(path.join(REPO_ROOT, 'build/icon-256.png')));
  for (const color of PALETTE) {
    assert.ok(countNear(icon256, color, 20) > 100, `icon-256.png contains ${color}`);
  }

  t.diagnostic(`ICO frames: ${frames.map((frame) => frame.width).join(', ')}`);
});

test('brand manifest and editable vector sources', () => {
  const manifestPath = path.join(BRAND_DIR, 'manifest.json');
  assert.ok(existsSync(manifestPath), 'manifest.json exists');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    schemaVersion?: number;
    assets?: Array<{
      id?: string;
      source?: string;
      variant?: string;
      sizes?: number[];
      sha256?: string;
      license?: string;
      outputs?: string[];
    }>;
  };
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(Array.isArray(manifest.assets) && manifest.assets.length >= 10);
  const assets = manifest.assets;
  const ids = new Set<string>();
  const outputs = new Set<string>();
  for (const asset of assets) {
    assert.equal(typeof asset.id, 'string', 'asset.id');
    assert.ok((asset.id ?? '').length > 0);
    assert.ok(!ids.has(asset.id ?? ''), `duplicate manifest id ${String(asset.id)}`);
    ids.add(asset.id ?? '');
    assert.equal(typeof asset.source, 'string');
    assert.equal(typeof asset.variant, 'string');
    assert.ok((asset.variant ?? '').length > 0);
    assert.equal(typeof asset.license, 'string');
    assert.ok((asset.license ?? '').length > 0);
    assert.ok(Array.isArray(asset.sizes) && asset.sizes.length > 0);
    assert.ok(asset.sizes?.every((size) => Number.isInteger(size) && size > 0));
    assert.match(asset.sha256 ?? '', /^[0-9a-f]{64}$/);
    const sourcePath = path.join(REPO_ROOT, asset.source ?? '');
    assert.ok(existsSync(sourcePath), `missing manifest source ${String(asset.source)}`);
    assert.equal(
      sha256(readFileSync(sourcePath)),
      asset.sha256,
      `sha256 mismatch for ${String(asset.source)}`,
    );
    assert.ok(Array.isArray(asset.outputs));
    for (const output of asset.outputs ?? []) {
      assert.ok(existsSync(path.join(REPO_ROOT, output)), `missing manifest output ${output}`);
      outputs.add(output);
    }
  }

  const requiredOutputs = [
    ...['16', '24', '32', '48', '64', '128', '256', '512', '1024'].map(
      (size) => `build/icon-${size}.png`,
    ),
    'build/icon.png',
    'build/icon.ico',
    'resources/brand/logo.png',
    'src/renderer/assets/capy-logo.png',
    'src/renderer/brand-logo.ts',
    'resources/brand/kit/palette.json',
    'resources/brand/kit/usage.md',
    'resources/brand/kit/brand-kit.zip',
    'resources/brand/promo/readme-1600x600.png',
    'resources/brand/promo/social-1280x640.png',
    'resources/brand/promo/release-1920x1080.png',
  ];
  for (const output of requiredOutputs) {
    assert.ok(existsSync(path.join(REPO_ROOT, output)), `required output ${output}`);
  }
  for (const source of ['master', 'mark', 'wordmark', 'mono']) {
    assert.ok(
      assets.some((asset) => asset.source === `resources/brand/source/${source}.svg`),
      `manifest covers source/${source}.svg`,
    );
  }
  for (const kind of EMPTY_STATE_KINDS) {
    assert.ok(
      assets.some((asset) => asset.source === `resources/brand/empty/${kind}.svg`),
      `manifest covers empty/${kind}.svg`,
    );
  }
  for (const name of ['key', 'discover', 'confirm']) {
    assert.ok(
      assets.some((asset) => asset.source === `resources/brand/wizard/${name}.svg`),
      `manifest covers wizard/${name}.svg`,
    );
  }
  for (const name of ['ready', 'running', 'waiting', 'blocked', 'failed', 'done']) {
    assert.ok(
      assets.some((asset) => asset.source === `resources/brand/status/${name}.svg`),
      `manifest covers status/${name}.svg`,
    );
  }
  assert.ok(outputs.has('build/icon.ico'));
  assert.ok(outputs.has('resources/brand/kit/brand-kit.zip'));

  // Master composition semantics and palette.
  const master = svgText('resources/brand/source/master.svg');
  assert.doesNotMatch(master, /<image\b/i, 'master.svg embeds no bitmap');
  for (const color of PALETTE) assert.ok(master.includes(color), `master.svg uses ${color}`);
  for (const id of [
    'layer-background',
    'layer-game-window',
    'layer-capybara',
    'game-window',
    'window-titlebar',
    'chessboard',
    'capybara',
    'paw-left',
    'paw-right',
    'cursor',
    'move-path',
    'gaze',
  ]) {
    assert.match(master, new RegExp(`id="${id}"`), `master.svg has layer/group ${id}`);
  }
  assert.match(master, /<title\b/);
  assert.match(master, /<desc\b/);

  const boardMatch = /<g id="chessboard"[\s\S]*?<\/g>/.exec(master);
  assert.ok(boardMatch !== null, 'chessboard group');
  const boardSquares = (boardMatch[0].match(/<polygon\b/g) ?? []).length;
  assert.ok(boardSquares >= 32, `master chessboard has ${boardSquares} visible squares`);
  assert.match(boardMatch[0], /fill="#171717"/);
  assert.match(boardMatch[0], /fill="#FFFFFF"/);

  const pawLeft = /<g id="paw-left"[^>]*>[\s\S]*?<\/g>/.exec(master);
  const pawRight = /<g id="paw-right"[^>]*>[\s\S]*?<\/g>/.exec(master);
  assert.ok(pawLeft !== null && pawRight !== null, 'two front paw groups');
  const pawPath = (group: string): string => /<path d="([^"]+)"/.exec(group)?.[1] ?? '';
  assert.equal(pawPath(pawLeft[0]), pawPath(pawRight[0]), 'both front paws use the same pose');
  const baseline = (group: string): string => /data-baseline="([^"]+)"/.exec(group)?.[1] ?? '';
  assert.equal(baseline(pawLeft[0]), baseline(pawRight[0]), 'both paws share one baseline');
  assert.ok(baseline(pawLeft[0]).length > 0);
  assert.doesNotMatch(pawLeft[0], /piece/i);
  assert.doesNotMatch(pawRight[0], /piece/i);
  assert.doesNotMatch(master, /floating[-_ ]piece/i);

  // Small mark reduces board squares / line weight but keeps window, board, paws.
  const mark = svgText('resources/brand/source/mark.svg');
  assert.doesNotMatch(mark, /<image\b/i);
  const markBoard = /<g id="chessboard"[\s\S]*?<\/g>/.exec(mark);
  assert.ok(markBoard !== null, 'mark chessboard');
  const markSquares = (markBoard[0].match(/<rect\b/g) ?? []).length;
  assert.ok(markSquares < boardSquares, `mark has fewer board cells (${markSquares})`);
  assert.match(mark, /id="game-window"/);
  assert.match(mark, /id="paw-left"/);
  assert.match(mark, /id="paw-right"/);
  for (const color of PALETTE) assert.ok(mark.includes(color), `mark.svg uses ${color}`);

  for (const name of ['wordmark', 'mono']) {
    const svg = svgText(`resources/brand/source/${name}.svg`);
    assert.doesNotMatch(svg, /<image\b/i, `${name}.svg embeds no bitmap`);
    assert.match(svg, /<title\b/);
    assert.match(svg, /<desc\b/);
    assert.ok(svg.includes('#171717'));
  }
  const mono = svgText('resources/brand/source/mono.svg');
  assert.ok(mono.includes('#FFFFFF'));
  assert.ok(!mono.includes('#B87949'), 'mono.svg stays monochrome');

  // Wizard/status SVGs: accessible, vector, text labels, distinct status glyphs.
  for (const name of ['key', 'discover', 'confirm']) {
    const svg = svgText(`resources/brand/wizard/${name}.svg`);
    assert.match(svg, /<title\b/);
    assert.match(svg, /<desc\b/);
    assert.match(svg, /<text\b/);
    assert.doesNotMatch(svg, /<image\b/i);
    for (const color of PALETTE) assert.ok(svg.includes(color));
  }
  const statusHashes = new Set<string>();
  for (const name of ['ready', 'running', 'waiting', 'blocked', 'failed', 'done']) {
    const svg = svgText(`resources/brand/status/${name}.svg`);
    assert.match(svg, /<title\b/);
    assert.match(svg, /<desc\b/);
    assert.match(svg, /<text\b/);
    assert.doesNotMatch(svg, /<image\b/i);
    const hash = sha256(svg);
    assert.ok(!statusHashes.has(hash), `status/${name}.svg is visually distinct`);
    statusHashes.add(hash);
  }

  // No SVG anywhere under resources/brand may embed a raster image.
  for (const dir of ['source', 'empty', 'wizard', 'status']) {
    for (const file of readdirSync(path.join(BRAND_DIR, dir))) {
      if (!file.endsWith('.svg')) continue;
      const svg = readFileSync(path.join(BRAND_DIR, dir, file), 'utf8');
      assert.doesNotMatch(svg, /<image\b/i, `${dir}/${file} embeds a bitmap`);
      assert.doesNotMatch(svg, /href="https?:/i, `${dir}/${file} has no remote references`);
    }
  }

  // brand-logo.ts is generated from the committed PNG and SVG sources.
  const brandLogo = readFileSync(path.join(REPO_ROOT, 'src/renderer/brand-logo.ts'), 'utf8');
  const logoMatch = /BRAND_LOGO_DATA_URL\s*=\s*'(data:image\/png;base64,[^']+)'/.exec(brandLogo);
  assert.ok(logoMatch !== null, 'BRAND_LOGO_DATA_URL exported');
  assert.deepEqual(
    decodeDataUrl(logoMatch[1] ?? ''),
    readFileSync(path.join(BRAND_DIR, 'logo.png')),
    'BRAND_LOGO_DATA_URL matches resources/brand/logo.png',
  );
  assert.ok(BRAND_LOGO_DATA_URL.startsWith('data:image/png;base64,'));
  for (const kind of EMPTY_STATE_KINDS) {
    assert.deepEqual(
      decodeDataUrl(EMPTY_STATE_ART[kind]),
      readFileSync(path.join(BRAND_DIR, 'empty', `${kind}.svg`)),
      `EMPTY_STATE_ART.${kind} matches source SVG`,
    );
  }
});

test('kit, promo and reproducible --check', () => {
  const palette = JSON.parse(readFileSync(path.join(BRAND_DIR, 'kit', 'palette.json'), 'utf8')) as {
    colors?: Record<string, { hex?: string }>;
  };
  const paletteValues = Object.values(palette.colors ?? {}).map((entry) =>
    (entry.hex ?? '').toUpperCase(),
  );
  for (const color of PALETTE)
    assert.ok(paletteValues.includes(color), `palette.json has ${color}`);

  const usage = readFileSync(path.join(BRAND_DIR, 'kit', 'usage.md'), 'utf8');
  for (const topic of ['clear space', 'minimum size', 'license', 'inverted', 'Do not']) {
    assert.match(usage, new RegExp(topic, 'i'), `usage.md covers ${topic}`);
  }

  // Deterministic zip: fixed 1980-01-01 timestamps, sorted entry order.
  const zip = readFileSync(path.join(BRAND_DIR, 'kit', 'brand-kit.zip'));
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'zip EOCD present');
  const total = zip.readUInt16LE(eocd + 10);
  const centralOffset = zip.readUInt32LE(eocd + 16);
  let cursor = centralOffset;
  const names: string[] = [];
  for (let i = 0; i < total; i += 1) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50, 'central directory signature');
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const modTime = zip.readUInt16LE(cursor + 12);
    const modDate = zip.readUInt16LE(cursor + 14);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const localOffset = zip.readUInt32LE(cursor + 42);
    const name = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    names.push(name);
    assert.equal(modTime, 0, `${name} has normalized time`);
    assert.equal(modDate, 0x0021, `${name} has normalized date (1980-01-01)`);
    assert.equal(flags & 0x0800, 0x0800, `${name} uses UTF-8 names`);
    assert.equal(zip.readUInt32LE(localOffset), 0x04034b50, `${name} local header`);
    if (name === 'palette.json' || name === 'source/master.svg') {
      const localNameLength = zip.readUInt16LE(localOffset + 26);
      const localExtraLength = zip.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const compressed = zip.subarray(dataStart, dataStart + compressedSize);
      const content = method === 8 ? inflateRawSync(compressed) : compressed;
      assert.equal(
        sha256(content),
        sha256(readFileSync(path.join(BRAND_DIR, name.replace('source/', 'source/')))),
        `${name} content matches source`,
      );
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.deepEqual(names, [...names].sort(), 'zip entries sorted');
  for (const required of [
    'LICENSE',
    'manifest.json',
    'palette.json',
    'usage.md',
    'source/master.svg',
    'source/mark.svg',
    'source/wordmark.svg',
    'source/mono.svg',
  ]) {
    assert.ok(names.includes(required), `brand-kit.zip includes ${required}`);
  }

  // Promo images: exact dimensions and explicit illustration disclosure.
  const promos: Array<[string, number, number]> = [
    ['resources/brand/promo/readme-1600x600.png', 1600, 600],
    ['resources/brand/promo/social-1280x640.png', 1280, 640],
    ['resources/brand/promo/release-1920x1080.png', 1920, 1080],
  ];
  for (const [file, width, height] of promos) {
    const bytes = readFileSync(path.join(REPO_ROOT, file));
    assert.deepEqual(pngSize(bytes), { width, height }, `${file} dimensions`);
    const text = pngTextChunks(bytes)
      .map((chunk) => `${chunk.keyword}: ${chunk.text}`)
      .join('\n');
    assert.match(text, /illustration/i, `${file} is marked as an illustration`);
    assert.match(text, /not a real screenshot/i, `${file} states it is not a screenshot`);
  }

  // --check rebuilds into a temp directory and compares without mutating files.
  const beforeManifest = sha256(readFileSync(path.join(BRAND_DIR, 'manifest.json')));
  const beforeIcon = sha256(readFileSync(path.join(REPO_ROOT, 'build/icon-16.png')));
  const check = spawnSync(process.execPath, [BRAND_SCRIPT, '--check'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(check.status, 0, `${check.stdout}\n${check.stderr}`);
  assert.match(check.stdout, /brand check passed/i);
  assert.equal(sha256(readFileSync(path.join(BRAND_DIR, 'manifest.json'))), beforeManifest);
  assert.equal(sha256(readFileSync(path.join(REPO_ROOT, 'build/icon-16.png'))), beforeIcon);

  // Corrupting a generated artifact in a temp mirror makes --check exit 1.
  const mirror = mkdtempSync(path.join(tmpdir(), 'capyagent-brand-check-'));
  try {
    for (const relative of ['resources/brand', 'src/renderer/assets', 'build']) {
      cpSync(path.join(REPO_ROOT, relative), path.join(mirror, relative), { recursive: true });
    }
    cpSync(
      path.join(REPO_ROOT, 'src/renderer/brand-logo.ts'),
      path.join(mirror, 'src/renderer/brand-logo.ts'),
    );
    cpSync(path.join(REPO_ROOT, 'LICENSE'), path.join(mirror, 'LICENSE'));
    writeFileSync(path.join(mirror, 'build/icon-16.png'), 'corrupted');
    const failed = spawnSync(process.execPath, [BRAND_SCRIPT, '--check', '--root', mirror], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(failed.status, 0, '--check rejects a corrupted generated artifact');
    assert.match(`${failed.stdout}\n${failed.stderr}`, /icon-16\.png/);
  } finally {
    rmSync(mirror, { recursive: true, force: true });
  }
});
