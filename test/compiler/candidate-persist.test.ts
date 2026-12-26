import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { traceSchema } from '../../src/contracts/trace.js';
import { compile } from '../../src/core/compiler/compile.js';
import { AssetStore } from '../../src/core/store/asset-store.js';

/**
 * 编译器集成（Issue #31）：compile 产出的 Candidate 通过同一 store 根自动落盘，
 * 同一 Trace 重复编译不产生第二条记录（candidateId 内容定址）。
 */

const TRACE = path.resolve('test/fixtures/golden/v1/trace.json');
const CREATED_AT = '2026-12-09T08:00:00.000Z';
const LATER = '2026-12-09T10:00:00.000Z';

test('a compiled candidate persists unchanged and repeated compiles stay one record', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'capyagent-compile-persist-'));
  try {
    const trace = traceSchema.parse(JSON.parse(await readFile(TRACE, 'utf8')));
    const first = compile(trace, {
      workflowId: 'wf.persist',
      version: '2.0.0',
      createdAt: CREATED_AT,
      confirmedProgressFields: ['quest.stage', 'screen'],
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;

    const store = new AssetStore(root, { clock: { now: () => Date.parse(CREATED_AT) } });
    const saved = await store.saveCandidate(first.candidate);
    const record = await store.candidates.get(first.candidate.candidateId);
    assert.deepEqual(record.proposed, first.candidate.proposed);
    assert.equal(record.compileReport?.executableHash, first.report.executableHash);
    assert.equal((await store.candidates.list())[0]?.proposed.contentHash.length, 64);
    assert.equal(record.assetRef?.contentHash, saved.contentHash);

    const second = compile(trace, {
      workflowId: 'wf.persist',
      version: '2.0.0',
      createdAt: LATER,
      confirmedProgressFields: ['quest.stage', 'screen'],
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.candidate.candidateId, first.candidate.candidateId);
    const resaved = await store.saveCandidate(second.candidate);
    assert.equal(resaved.contentHash, saved.contentHash);
    assert.equal((await store.candidates.list({ assetId: 'wf.persist' })).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
