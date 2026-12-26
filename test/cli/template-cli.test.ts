import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { z } from 'zod';
import { type CliIO, runCli } from '../../src/cli/index.js';
import { ERROR } from '../../src/contracts/errors.js';
import { decodePng } from '../../src/core/verify/png.js';
import { encodePng, solidRgba } from '../verify/png-fixture.js';

type Captured = { io: CliIO; out: string[]; err: string[] };

function capture(): Captured {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-template-cli-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

function lastJson(output: string[]): unknown {
  return JSON.parse(output.join('\n'));
}

const addedOutput = z.object({
  id: z.string(),
  file: z.string(),
  bytes: z.number().int().positive(),
  created: z.boolean(),
});
const removedOutput = z.object({
  id: z.string(),
  file: z.string(),
  bytes: z.number().int().positive(),
});
const listOutput = z.array(z.object({ id: z.string(), bytes: z.number().int().positive() }));

async function addTemplate(root: string, id: string, png: Buffer): Promise<string> {
  const source = path.join(root, `${id}.source.png`);
  await writeFile(source, png);
  const captured = capture();
  const code = await runCli(['--root', root, 'template', 'add', '--id', id, '--file', source], {
    io: captured.io,
  });
  assert.equal(code, 0, captured.err.join('\n'));
  return addedOutput.parse(lastJson(captured.out)).file;
}

test('template add/list/remove operate on <root>/templates and are idempotent', async (t) => {
  const root = await tempRoot(t);
  const png = encodePng({
    width: 12,
    height: 10,
    rgba: solidRgba(12, 10, { r: 7, g: 8, b: 9 }),
  });

  const file = await addTemplate(root, 'hud.tile', png);
  assert.equal(file, path.join(root, 'templates', 'hud.tile.png'));
  assert.deepEqual(new Uint8Array(await readFile(file)), new Uint8Array(png));

  const replay = capture();
  assert.equal(
    await runCli(
      [
        '--root',
        root,
        'template',
        'add',
        '--id',
        'hud.tile',
        '--file',
        path.join(root, 'hud.tile.source.png'),
      ],
      { io: replay.io },
    ),
    0,
  );
  assert.equal(addedOutput.parse(lastJson(replay.out)).created, false);

  const listed = capture();
  assert.equal(await runCli(['--root', root, 'template', 'list'], { io: listed.io }), 0);
  assert.deepEqual(
    listOutput.parse(lastJson(listed.out)).map((entry) => entry.id),
    ['hud.tile'],
  );

  const removed = capture();
  assert.equal(
    await runCli(['--root', root, 'template', 'remove', '--id', 'hud.tile'], { io: removed.io }),
    0,
  );
  assert.equal(removedOutput.parse(lastJson(removed.out)).id, 'hud.tile');
  await assert.rejects(access(file), /ENOENT/);

  const missing = capture();
  assert.equal(
    await runCli(['--root', root, 'template', 'remove', '--id', 'hud.tile'], { io: missing.io }),
    1,
  );
  assert.match(missing.err.join('\n'), new RegExp(ERROR.STORE_VERSION_NOT_FOUND));
});

test('template add refuses different bytes for an existing id with SKILL_VERSION_CONFLICT', async (t) => {
  const root = await tempRoot(t);
  await addTemplate(
    root,
    'same-id',
    encodePng({ width: 8, height: 8, rgba: solidRgba(8, 8, { r: 1, g: 2, b: 3 }) }),
  );
  const different = path.join(root, 'different.png');
  await writeFile(
    different,
    encodePng({ width: 8, height: 8, rgba: solidRgba(8, 8, { r: 9, g: 9, b: 9 }) }),
  );
  const captured = capture();
  assert.equal(
    await runCli(['--root', root, 'template', 'add', '--id', 'same-id', '--file', different], {
      io: captured.io,
    }),
    1,
  );
  assert.match(captured.err.join('\n'), new RegExp(ERROR.SKILL_VERSION_CONFLICT));
});

test('template crop writes the requested pixel region and validates the flag', async (t) => {
  const root = await tempRoot(t);
  const width = 24;
  const height = 20;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      rgba[at] = x * 10;
      rgba[at + 1] = y * 10;
      rgba[at + 2] = 128;
      rgba[at + 3] = 255;
    }
  }
  const frame = path.join(root, 'frame.png');
  await writeFile(frame, encodePng({ width, height, rgba }));

  const captured = capture();
  assert.equal(
    await runCli(
      [
        '--root',
        root,
        'template',
        'crop',
        '--id',
        'crop.pixels',
        '--frame',
        frame,
        '--region',
        '4,5,10,8',
      ],
      { io: captured.io },
    ),
    0,
    captured.err.join('\n'),
  );
  const output = addedOutput.parse(lastJson(captured.out));
  const decoded = decodePng(await readFile(output.file));
  assert.equal(decoded.width, 10);
  assert.equal(decoded.height, 8);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 10; x += 1) {
      const source = ((y + 5) * width + (x + 4)) * 4;
      const target = (y * 10 + x) * 4;
      assert.deepEqual(
        [...decoded.pixels.subarray(target, target + 4)],
        [...rgba.subarray(source, source + 4)],
        `pixel ${x},${y}`,
      );
    }
  }

  const badRegion = capture();
  assert.equal(
    await runCli(
      ['--root', root, 'template', 'crop', '--id', 'bad', '--frame', frame, '--region', '4,5,10'],
      { io: badRegion.io },
    ),
    1,
  );
  assert.match(badRegion.err.join('\n'), /--region must be x,y,width,height/);

  const missingFlag = capture();
  assert.equal(
    await runCli(['--root', root, 'template', 'crop', '--id', 'bad', '--frame', frame], {
      io: missingFlag.io,
    }),
    1,
  );
  assert.match(missingFlag.err.join('\n'), /--region/);
});
