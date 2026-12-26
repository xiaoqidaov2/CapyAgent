import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { canonicalJson } from '../../src/core/store/asset-store.js';
import { exportPackage, importPackage } from '../../src/core/store/package-io.js';

function sha(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

let crcTable: Uint32Array | undefined;

function crc32(data: Uint8Array): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      crcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function eocdOffset(buffer: Uint8Array): number {
  for (
    let index = buffer.length - 22;
    index >= Math.max(0, buffer.length - 22 - 0xffff);
    index -= 1
  ) {
    if (Buffer.from(buffer).readUInt32LE(index) === 0x06054b50) return index;
  }
  throw new Error('EOCD not found');
}

type CentralEntry = { cursor: number; local: number; name: string; size: number };

function centralEntries(bytes: Uint8Array): CentralEntry[] {
  const buffer = Buffer.from(bytes);
  const eocd = eocdOffset(bytes);
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries: CentralEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const nameLength = buffer.readUInt16LE(cursor + 28);
    entries.push({
      cursor,
      local: buffer.readUInt32LE(cursor + 42),
      name: buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength),
      size: buffer.readUInt32LE(cursor + 20),
    });
    cursor += 46 + nameLength + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
  }
  return entries;
}

/** Test-only fault injection: rewrite one stored entry in place, keeping the CRC valid. */
function patchEntry(
  bytes: Uint8Array,
  name: string,
  transform: (data: Uint8Array) => Uint8Array,
): Uint8Array {
  const output = Buffer.from(bytes);
  const entry = centralEntries(bytes).find((candidate) => candidate.name === name);
  if (entry === undefined) throw new Error(`entry not found: ${name}`);
  const localNameLength = output.readUInt16LE(entry.local + 26);
  const localExtraLength = output.readUInt16LE(entry.local + 28);
  const dataStart = entry.local + 30 + localNameLength + localExtraLength;
  const next = Buffer.from(transform(output.subarray(dataStart, dataStart + entry.size)));
  assert.equal(next.length, entry.size, 'fault injection must preserve the entry length');
  next.copy(output, dataStart);
  const crc = crc32(next);
  output.writeUInt32LE(crc, entry.local + 14);
  output.writeUInt32LE(crc, entry.cursor + 16);
  return new Uint8Array(output);
}

/** Test-only fault injection: rename an entry without changing its length. */
function renameEntry(bytes: Uint8Array, from: string, to: string): Uint8Array {
  assert.equal(from.length, to.length, 'rename must preserve the entry length');
  const output = Buffer.from(bytes);
  const entry = centralEntries(bytes).find((candidate) => candidate.name === from);
  if (entry === undefined) throw new Error(`entry not found: ${from}`);
  output.write(to, entry.cursor + 46, 'utf8');
  output.write(to, entry.local + 30, 'utf8');
  return new Uint8Array(output);
}

const SKILL_FILES = [
  {
    path: 'manifest.json',
    data: `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'skill.quest',
        name: 'Quest',
        description: '接受每日委托',
        applicableGames: ['*'],
        taskGoalTypes: ['daily'],
        tags: ['quest'],
        keywords: ['委托'],
        version: '1.2.0',
        author: 'test',
        permissions: 'readOnlyText',
        assets: [{ path: 'assets/icon.txt', sha256: sha('icon'), kind: 'text' }],
      },
      null,
      2,
    )}\n`,
  },
  { path: 'SKILL.md', data: '# 领取每日委托\n' },
  { path: 'assets/icon.txt', data: 'icon' },
];

test('export → import round-trips every file and is byte-deterministic', () => {
  const first = exportPackage('skill.quest', '1.2.0', SKILL_FILES);
  const second = exportPackage('skill.quest', '1.2.0', SKILL_FILES);
  assert.deepEqual(Buffer.from(first.bytes), Buffer.from(second.bytes));
  assert.equal(first.fileName, 'skill.quest-1.2.0.zip');
  assert.equal(first.checks.files.length, 3);

  const imported = importPackage(first.bytes, { source: first.fileName });
  assert.equal(imported.result.ok, true);
  assert.equal(imported.result.status, 'pending_review');
  assert.equal(imported.result.skillId, 'skill.quest');
  assert.equal(imported.result.version, '1.2.0');
  assert.equal(imported.kind, 'skill');
  assert.deepEqual(
    imported.result.checks.map((check) => check.stage),
    ['structure', 'checksum', 'permission', 'compatibility', 'dependency'],
  );
  assert.equal(
    imported.result.checks.every((check) => check.passed),
    true,
  );
  assert.equal(imported.files.length, 3);
  assert.equal(
    Buffer.from(imported.files.find((file) => file.path === 'SKILL.md')?.data ?? []).toString(
      'utf8',
    ),
    '# 领取每日委托\n',
  );
});

test('a CHECKS.json checksum mismatch is rejected with STORE_CHECKSUM_MISMATCH (F-08)', () => {
  const zip = exportPackage('skill.quest', '1.2.0', SKILL_FILES).bytes;
  const tampered = patchEntry(zip, 'CHECKS.json', (data) => {
    const checks = JSON.parse(Buffer.from(data).toString('utf8')) as {
      files: { path: string; sha256: string }[];
    };
    const first = checks.files[0];
    assert.ok(first !== undefined);
    first.sha256 = '0'.repeat(64);
    return Buffer.from(`${JSON.stringify(checks, null, 2)}\n`, 'utf8');
  });

  const imported = importPackage(tampered);
  assert.equal(imported.result.ok, false);
  const failure = imported.result.checks.find((check) => !check.passed);
  assert.equal(failure?.stage, 'checksum');
  assert.equal(failure?.code, ERROR.STORE_CHECKSUM_MISMATCH);
  assert.deepEqual(imported.files, []);
});

test('a package without CHECKS.json is rejected with SKILL_PACKAGE_INVALID (F-09)', () => {
  const zip = exportPackage('skill.quest', '1.2.0', SKILL_FILES).bytes;
  const renamed = renameEntry(zip, 'CHECKS.json', 'CHECKS.jsoN');

  const imported = importPackage(renamed);
  assert.equal(imported.result.ok, false);
  const failure = imported.result.checks.find((check) => !check.passed);
  assert.equal(failure?.stage, 'structure');
  assert.equal(failure?.code, ERROR.SKILL_PACKAGE_INVALID);
});

test('a higher schemaVersion is rejected with CONTRACT_SCHEMA_VERSION_UNSUPPORTED (F-06)', () => {
  let zip = exportPackage('skill.quest', '1.2.0', SKILL_FILES).bytes;
  let manifestBytes = new Uint8Array();
  zip = patchEntry(zip, 'manifest.json', (data) => {
    const text = Buffer.from(data)
      .toString('utf8')
      .replace('"schemaVersion": 1', '"schemaVersion": 2');
    manifestBytes = new Uint8Array(Buffer.from(text, 'utf8'));
    return manifestBytes;
  });
  const manifestSha = sha(manifestBytes);
  zip = patchEntry(zip, 'CHECKS.json', (data) => {
    const checks = JSON.parse(Buffer.from(data).toString('utf8')) as {
      files: { path: string; sha256: string }[];
      packageSha256: string;
    };
    const entry = checks.files.find((file) => file.path === 'manifest.json');
    assert.ok(entry !== undefined);
    entry.sha256 = manifestSha;
    checks.packageSha256 = sha(canonicalJson(checks.files));
    return Buffer.from(`${JSON.stringify(checks, null, 2)}\n`, 'utf8');
  });

  const imported = importPackage(zip);
  assert.equal(imported.result.ok, false);
  const failure = imported.result.checks.find((check) => !check.passed);
  assert.equal(failure?.stage, 'compatibility');
  assert.equal(failure?.code, ERROR.CONTRACT_SCHEMA_VERSION_UNSUPPORTED);
});

test('export refuses unsafe package paths', () => {
  assert.throws(
    () => exportPackage('skill.quest', '1.2.0', [{ path: '../evil.txt', data: 'x' }]),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
  assert.throws(
    () => exportPackage('skill.quest', '1.2.0', [{ path: 'CHECKS.json', data: '{}' }]),
    (error) => error instanceof CapyAgentError && error.code === ERROR.CONTRACT_PARAM_INVALID,
  );
});
