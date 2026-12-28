import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  TEMPLATE_MAX_SIZE,
  TEMPLATE_MIN_SIZE,
  TemplateStore,
} from '../../src/core/store/template-store.js';
import { decodePng } from '../../src/core/verify/png.js';
import { encodePng, solidRgba } from '../verify/png-fixture.js';

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-templates-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function pngOf(width: number, height: number, color = { r: 10, g: 20, b: 30 }): Buffer {
  return encodePng({ width, height, rgba: solidRgba(width, height, color) });
}

function isCapyAgentError(code: string, detail?: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof CapyAgentError);
    assert.equal(error.code, code);
    if (detail !== undefined) assert.equal(error.detail, detail);
    return true;
  };
}

test('add stores a PNG under templates/<id>.png and list/read/remove round-trip', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  const first = pngOf(8, 8, { r: 1, g: 2, b: 3 });
  const second = pngOf(10, 12, { r: 4, g: 5, b: 6 });

  const addedB = await store.add({ id: 'menu.settings', png: first });
  const addedA = await store.add({ id: 'hud', png: second });
  assert.equal(addedB.created, true);
  assert.equal(addedA.created, true);
  assert.equal(path.resolve(addedB.file), path.join(root, 'templates', 'menu.settings.png'));
  assert.deepEqual((await readFile(addedB.file)).subarray(0, 8), first.subarray(0, 8));

  assert.deepEqual(
    (await store.list()).map((entry) => entry.id),
    ['hud', 'menu.settings'],
  );
  assert.deepEqual(await store.read('hud'), new Uint8Array(second));

  const removed = await store.remove('hud');
  assert.equal(removed.id, 'hud');
  assert.deepEqual(
    (await store.list()).map((entry) => entry.id),
    ['menu.settings'],
  );
  await assert.rejects(stat(path.join(root, 'templates', 'hud.png')), /ENOENT/);
});

test('add is idempotent for identical bytes and refuses different bytes without overwriting', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  const png = pngOf(9, 9, { r: 30, g: 40, b: 50 });

  const first = await store.add({ id: 'tile', png });
  const replay = await store.add({ id: 'tile', png: Uint8Array.from(png) });
  assert.equal(first.created, true);
  assert.equal(replay.created, false);
  assert.deepEqual(await store.read('tile'), new Uint8Array(png));

  const other = pngOf(9, 9, { r: 1, g: 1, b: 1 });
  await assert.rejects(
    store.add({ id: 'tile', png: other }),
    isCapyAgentError(ERROR.SKILL_VERSION_CONFLICT),
  );
  assert.deepEqual(await store.read('tile'), new Uint8Array(png), 'existing bytes must survive');
});

test('add rejects bad signatures, undecodable PNGs, ids and sizes', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);

  const badSignature = Uint8Array.from(pngOf(8, 8));
  badSignature[1] = 0;
  await assert.rejects(
    store.add({ id: 'bad-signature', png: badSignature }),
    isCapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'template_invalid'),
  );

  const valid = pngOf(8, 8);
  await assert.rejects(
    store.add({ id: 'truncated', png: valid.subarray(0, 20) }),
    isCapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'template_invalid'),
  );

  for (const id of ['UPPER', '-leading', 'with space', 'x'.repeat(65)]) {
    await assert.rejects(
      store.add({ id, png: valid }),
      isCapyAgentError(ERROR.CONTRACT_PARAM_INVALID),
      `id ${JSON.stringify(id)} must be rejected`,
    );
  }

  await assert.rejects(
    store.add({ id: 'too-small', png: pngOf(TEMPLATE_MIN_SIZE - 1, TEMPLATE_MIN_SIZE) }),
    /must be 8x8\.\.512x512, got 7x8/,
  );
  await assert.rejects(
    store.add({ id: 'too-wide', png: pngOf(TEMPLATE_MAX_SIZE + 1, TEMPLATE_MIN_SIZE) }),
    /must be 8x8\.\.512x512, got 513x8/,
  );

  assert.equal((await store.list()).length, 0, 'rejected inputs must not leave files behind');
});

test('add accepts the exact minimum and maximum dimensions', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  const minimum = await store.add({ id: 'min', png: pngOf(TEMPLATE_MIN_SIZE, TEMPLATE_MIN_SIZE) });
  const maximum = await store.add({ id: 'max', png: pngOf(TEMPLATE_MAX_SIZE, TEMPLATE_MAX_SIZE) });
  assert.equal(minimum.created, true);
  assert.equal(maximum.created, true);
  assert.deepEqual(
    (await store.list()).map((entry) => entry.id),
    ['max', 'min'],
  );
});

test('addCrop copies the exact requested pixels and re-encodes them', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  const width = 20;
  const height = 18;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      rgba[at] = (x * 11) & 0xff;
      rgba[at + 1] = (y * 13) & 0xff;
      rgba[at + 2] = (x * 7 + y * 3) & 0xff;
      rgba[at + 3] = 255;
    }
  }
  const frame = encodePng({ width, height, rgba });

  const added = await store.addCrop({
    id: 'pixels',
    framePng: frame,
    region: { x: 4, y: 5, width: 9, height: 8 },
  });
  const cropped = decodePng(await readFile(added.file));
  assert.equal(cropped.width, 9);
  assert.equal(cropped.height, 8);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 9; x += 1) {
      const source = ((y + 5) * width + (x + 4)) * 4;
      const target = (y * 9 + x) * 4;
      assert.deepEqual(
        [...cropped.pixels.subarray(target, target + 4)],
        [...rgba.subarray(source, source + 4)],
        `pixel ${x},${y}`,
      );
    }
  }
});

test('addCrop rejects regions outside the frame, empty regions and undersized results', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  const frame = encodePng({ width: 16, height: 16, rgba: solidRgba(16, 16, { r: 0, g: 0, b: 0 }) });

  await assert.rejects(
    store.addCrop({ id: 'outside', framePng: frame, region: { x: 10, y: 0, width: 8, height: 8 } }),
    /outside the 16x16 frame/,
  );
  await assert.rejects(
    store.addCrop({ id: 'empty', framePng: frame, region: { x: 0, y: 0, width: 0, height: 8 } }),
    /must not be empty/,
  );
  await assert.rejects(
    store.addCrop({ id: 'tiny', framePng: frame, region: { x: 0, y: 0, width: 7, height: 7 } }),
    /must be 8x8\.\.512x512, got 7x7/,
  );
  await assert.rejects(
    store.addCrop({
      id: 'fractional',
      framePng: frame,
      region: { x: 0.5, y: 0, width: 8, height: 8 },
    }),
    /non-negative integer/,
  );
  assert.equal((await store.list()).length, 0);
});

test('remove and read of an unknown template fail with STORE_VERSION_NOT_FOUND', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  await assert.rejects(store.remove('missing'), isCapyAgentError(ERROR.STORE_VERSION_NOT_FOUND));
  await assert.rejects(store.read('missing'), isCapyAgentError(ERROR.STORE_VERSION_NOT_FOUND));
});

test('list ignores non-PNG files and invalid ids dropped into the directory', async (t) => {
  const root = await tempRoot(t);
  const store = new TemplateStore(root);
  await store.add({ id: 'real', png: pngOf(8, 8) });
  await writeFile(path.join(root, 'templates', 'notes.txt'), 'ignore me');
  await writeFile(path.join(root, 'templates', 'Upper.png'), pngOf(8, 8));
  assert.deepEqual(
    (await store.list()).map((entry) => entry.id),
    ['real'],
  );
});
