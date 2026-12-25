#!/usr/bin/env node
/**
 * CapyAgent brand asset pipeline (T02).
 *
 * Reads resources/brand/manifest.json, renders the static PNG/ICO outputs with
 * @resvg/resvg-js and png-to-ico, generates the brand kit (deterministic zip)
 * and the renderer brand module, then either writes the results (`--write`) or
 * rebuilds them in memory and verifies every committed output (`--check`).
 *
 *   node scripts/build/brand.mjs --write
 *   node scripts/build/brand.mjs --check
 *   node scripts/build/brand.mjs --check --root <mirror>
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST_PATH = 'resources/brand/manifest.json';
const PALETTE_PATH = 'resources/brand/kit/palette.json';
const ROOT_PALETTE_PATH = 'resources/brand/palette.json';
const USAGE_PATH = 'resources/brand/kit/usage.md';
const KIT_ZIP_PATH = 'resources/brand/kit/brand-kit.zip';
const BRAND_TS_PATH = 'src/renderer/brand-logo.ts';

const PALETTE_DATA = {
  schemaVersion: 1,
  name: 'CapyAgent Brand Palette',
  colors: {
    canvas: { name: 'Canvas', hex: '#FFFFFF', role: 'Background and negative space' },
    ink: { name: 'Ink', hex: '#171717', role: 'Outlines, text, and dark chessboard squares' },
    capybara: { name: 'Capybara', hex: '#B87949', role: 'Capybara body and warm accents' },
    warm: { name: 'Warm', hex: '#F1C99C', role: 'Window titlebar and warm highlights' },
  },
};

const USAGE_MD = `# CapyAgent Brand Kit

This kit contains the CapyAgent master artwork, small-size app mark, horizontal
wordmark, monochrome mark, the canonical palette and the empty-state/status
illustration sources.

## Palette

- Canvas: #FFFFFF
- Ink: #171717
- Capybara: #B87949
- Warm: #F1C99C

## Clear space

Keep at least one front-paw width (16 px at 256 px) of clear space around the
mark. Nothing may overlap, crop or touch the artwork.

## Minimum size

Use the master artwork at 128 px or larger and the simplified mark at 16–64 px.
Below 16 px do not render the brand mark.

## Inverted usage

Inverted (white on dark) usage is allowed only with the monochrome
\`source/mono.svg\` asset. Do not invert the full-color artwork or recolor the
warm palette.

## License

Apache-2.0. See \`LICENSE\` in this kit and at the repository root. The brand
assets are distributed with CapyAgent under the same license.

## Do not

- Do not remove, crowd or recolor the capybara, game window, chessboard or paws.
- Do not add a second hand, a floating piece or an extra paw.
- Do not embed raster images inside the SVG sources.
- Do not place the full-color mark on low-contrast or busy backgrounds.
- Do not stretch, skew, rotate or add effects to the mark.
`;

const SMALL_ICON_MAX = 64;
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const EMPTY_STATE_KINDS = ['sessions', 'work', 'assets', 'schedule', 'evidence', 'logs'];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    value = CRC32_TABLE[(value ^ buffer[i]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseArgs(argv) {
  let mode;
  let root = REPO_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write') mode = 'write';
    else if (arg === '--check') mode = 'check';
    else if (arg === '--root') {
      i += 1;
      if (i >= argv.length) throw new Error('--root requires a directory');
      root = path.resolve(process.cwd(), argv[i]);
    } else if (arg.startsWith('--root=')) {
      root = path.resolve(process.cwd(), arg.slice('--root='.length));
    } else {
      throw new Error(`unknown brand option: ${arg}`);
    }
  }
  if (mode === undefined) {
    throw new Error('usage: node scripts/build/brand.mjs --write|--check [--root <dir>]');
  }
  return { mode, root };
}

function renderSvg(svg, options = {}) {
  const { width, height, crisp = false, fonts = false } = options;
  const renderOptions = {};
  if (width !== undefined) renderOptions.fitTo = { mode: 'width', value: width };
  if (crisp) renderOptions.shapeRendering = 1;
  if (fonts) {
    renderOptions.font = {
      loadSystemFonts: true,
      defaultFontFamily: 'Noto Sans CJK SC',
    };
  }
  const image = new Resvg(svg, renderOptions).render();
  if (width !== undefined && image.width !== width) {
    throw new Error(`rendered width ${image.width} does not match ${width}`);
  }
  if (height !== undefined && image.height !== height) {
    throw new Error(`rendered height ${image.height} does not match ${height}`);
  }
  return image.asPng();
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function addPngText(png, entries) {
  const parts = [png.subarray(0, 8)];
  let offset = 8;
  let inserted = false;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const end = offset + 12 + length;
    parts.push(png.subarray(offset, end));
    offset = end;
    if (type === 'IHDR' && !inserted) {
      for (const [keyword, text] of entries) {
        const data = Buffer.concat([
          Buffer.from(keyword, 'latin1'),
          Buffer.from([0]),
          Buffer.from(text, 'latin1'),
        ]);
        parts.push(pngChunk('tEXt', data));
      }
      inserted = true;
    }
    if (type === 'IEND') break;
  }
  if (offset < png.length) parts.push(png.subarray(offset));
  return Buffer.concat(parts);
}

/** Deterministic ZIP: UTF-8 names, stored entries, sorted order, 1980-01-01 timestamps. */
function buildZip(files) {
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const file of sorted) {
    const nameBuffer = Buffer.from(file.name, 'utf8');
    const data = file.data;
    const checksum = crc32(data);

    const local = Buffer.alloc(30 + nameBuffer.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuffer.copy(local, 30);
    localParts.push(local, data);

    const central = Buffer.alloc(46 + nameBuffer.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    nameBuffer.copy(central, 46);
    centralParts.push(central);

    localOffset += local.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function loadManifest(root) {
  const manifestPath = path.join(root, MANIFEST_PATH);
  if (!existsSync(manifestPath)) {
    throw new Error(`missing ${MANIFEST_PATH} under ${root}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.assets)) {
    throw new Error(`${MANIFEST_PATH} must have schemaVersion 1 and an assets array`);
  }
  return manifest;
}

function canonicalManifest(root, base) {
  return {
    schemaVersion: 1,
    assets: base.assets.map((asset) => {
      if (
        typeof asset.id !== 'string' ||
        typeof asset.source !== 'string' ||
        typeof asset.variant !== 'string' ||
        !Array.isArray(asset.sizes) ||
        typeof asset.license !== 'string'
      ) {
        throw new Error(`invalid manifest asset entry: ${JSON.stringify(asset)}`);
      }
      const sourcePath = path.join(root, asset.source);
      if (!existsSync(sourcePath)) {
        throw new Error(`missing brand source: ${asset.source}`);
      }
      return {
        id: asset.id,
        source: asset.source,
        variant: asset.variant,
        sizes: asset.sizes,
        sha256: sha256(readFileSync(sourcePath)),
        license: asset.license,
        outputs: Array.isArray(asset.outputs) ? asset.outputs : [],
      };
    }),
  };
}

function readBrandSource(root, manifest, sourceSuffix) {
  const asset = manifest.assets.find((entry) => entry.source.endsWith(sourceSuffix));
  if (asset === undefined) throw new Error(`manifest is missing ${sourceSuffix}`);
  return readFileSync(path.join(root, asset.source), 'utf8');
}

async function buildGenerated(root) {
  const baseManifest = loadManifest(root);
  const masterSvg = readBrandSource(root, baseManifest, 'source/master.svg');
  const markSvg = readBrandSource(root, baseManifest, 'source/mark.svg');
  const generated = new Map();

  for (const asset of baseManifest.assets) {
    if (!Array.isArray(asset.outputs)) continue;
    const sourcePath = path.join(root, asset.source);
    const sourceSvg = readFileSync(sourcePath, 'utf8');
    for (const output of asset.outputs) {
      if (
        output === BRAND_TS_PATH ||
        output === KIT_ZIP_PATH ||
        output === PALETTE_PATH ||
        output === ROOT_PALETTE_PATH ||
        output === USAGE_PATH ||
        output === MANIFEST_PATH
      ) {
        continue;
      }
      const iconMatch = /^build\/icon-(\d+)\.png$/.exec(output);
      if (iconMatch !== null) {
        const width = Number(iconMatch[1]);
        const crisp = width <= SMALL_ICON_MAX;
        generated.set(output, renderSvg(crisp ? markSvg : masterSvg, { width, crisp }));
        continue;
      }
      if (output === 'build/icon.png') {
        generated.set(output, renderSvg(masterSvg, { width: 512 }));
        continue;
      }
      if (output === 'resources/brand/logo.png' || output === 'src/renderer/assets/capy-logo.png') {
        generated.set(output, renderSvg(markSvg, { width: 256 }));
        continue;
      }
      if (output === 'build/icon.ico') {
        const frames = [];
        for (const size of ICO_SIZES) {
          const crisp = size <= SMALL_ICON_MAX;
          frames.push(renderSvg(crisp ? markSvg : masterSvg, { width: size, crisp }));
        }
        generated.set(output, await pngToIco(frames));
        continue;
      }
      const promoMatch = /^resources\/brand\/promo\/[^/]+-(\d+)x(\d+)\.png$/.exec(output);
      if (promoMatch !== null) {
        const width = Number(promoMatch[1]);
        const height = Number(promoMatch[2]);
        const rendered = renderSvg(sourceSvg, { width, height, fonts: true });
        generated.set(
          output,
          addPngText(rendered, [
            [
              'Description',
              'Illustration: CapyAgent promotional illustration; this is not a real screenshot.',
            ],
            ['Software', 'CapyAgent scripts/build/brand.mjs'],
          ]),
        );
        continue;
      }
      throw new Error(`unsupported brand output: ${output}`);
    }
  }

  const logoPng = generated.get('resources/brand/logo.png') ?? renderSvg(markSvg, { width: 256 });
  const emptyArt = EMPTY_STATE_KINDS.map((kind) => {
    const svg = readFileSync(path.join(root, 'resources/brand/empty', `${kind}.svg`));
    return [kind, `data:image/svg+xml;base64,${svg.toString('base64')}`];
  });
  const brandSource = `// Generated by scripts/build/brand.mjs. Do not edit by hand.
export const BRAND_LOGO_DATA_URL =
  'data:image/png;base64,${logoPng.toString('base64')}';

export const EMPTY_STATE_KINDS = [
${EMPTY_STATE_KINDS.map((kind) => `  '${kind}',`).join('\n')}
] as const;

export type EmptyStateKind = (typeof EMPTY_STATE_KINDS)[number];

export const EMPTY_STATE_ART: Record<EmptyStateKind, string> = {
${emptyArt.map(([kind, value]) => `  ${kind}: '${value}',`).join('\n')}
};
`;
  generated.set(BRAND_TS_PATH, Buffer.from(brandSource, 'utf8'));

  const paletteBuffer = Buffer.from(`${JSON.stringify(PALETTE_DATA, null, 2)}\n`, 'utf8');
  generated.set(PALETTE_PATH, paletteBuffer);
  generated.set(ROOT_PALETTE_PATH, paletteBuffer);
  const usageBuffer = Buffer.from(USAGE_MD, 'utf8');
  generated.set(USAGE_PATH, usageBuffer);

  const manifest = canonicalManifest(root, baseManifest);
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  generated.set(MANIFEST_PATH, manifestBuffer);

  const kitFiles = [
    { name: 'LICENSE', data: readFileSync(path.join(root, 'LICENSE')) },
    { name: 'manifest.json', data: manifestBuffer },
    { name: 'palette.json', data: paletteBuffer },
    { name: 'usage.md', data: usageBuffer },
  ];
  const addSourceDir = (relative, prefix) => {
    const directory = path.join(root, relative);
    for (const name of readdirSync(directory).sort()) {
      if (!name.endsWith('.svg')) continue;
      kitFiles.push({
        name: `${prefix}/${name}`,
        data: readFileSync(path.join(directory, name)),
      });
    }
  };
  addSourceDir('resources/brand/source', 'source');
  addSourceDir('resources/brand/empty', 'empty');
  addSourceDir('resources/brand/wizard', 'wizard');
  addSourceDir('resources/brand/status', 'status');
  generated.set(KIT_ZIP_PATH, buildZip(kitFiles));

  return generated;
}

async function main() {
  const { mode, root } = parseArgs(process.argv.slice(2));
  const generated = await buildGenerated(root);
  const entries = [...generated.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (mode === 'write') {
    for (const [relative, data] of entries) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    console.log(`brand assets written: ${entries.length} files`);
    return;
  }
  const differences = [];
  for (const [relative, expected] of entries) {
    const target = path.join(root, relative);
    if (!existsSync(target)) {
      differences.push(`${relative} (missing)`);
      continue;
    }
    if (!readFileSync(target).equals(expected)) {
      differences.push(`${relative} (differs)`);
    }
  }
  if (differences.length > 0) {
    console.error(`brand check failed: ${differences.length} generated file(s) differ:`);
    for (const difference of differences) console.error(`  ${difference}`);
    process.exitCode = 1;
    return;
  }
  console.log(`brand check passed: ${entries.length} files verified`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
