import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RAW_TEXT_BASELINE } from './i18n-raw-baseline.js';
import {
  type DictionaryProblem,
  dictionaryProblems,
  parseDictionary,
  type RawTextHit,
  type SourceScan,
  scanSource,
  unusedLeaves,
} from './i18n-scan.js';

/** NFR-09：字典键完整性、动态键登记、裸中文 / 裸英文扫描（TRD §7.9）。 */

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const RENDERER_ROOT = path.join(REPO_ROOT, 'src', 'renderer');
const DICTIONARY_PATH = path.join(RENDERER_ROOT, 'i18n', 'zh-CN.ts');

function dictionarySource(): string {
  return readFileSync(DICTIONARY_PATH, 'utf8');
}

function listTsx(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listTsx(full));
    else if (entry.name.endsWith('.tsx')) files.push(full);
  }
  return files.sort();
}

function rendererScans(): Array<{ file: string; scan: SourceScan }> {
  return listTsx(RENDERER_ROOT).map((file) => {
    const rel = path.relative(RENDERER_ROOT, file).split(path.sep).join('/');
    return { file: rel, scan: scanSource(rel, readFileSync(file, 'utf8')) };
  });
}

function describeProblems(problems: DictionaryProblem[]): string {
  return problems.map((problem) => `${problem.file}: ${problem.reason} ${problem.key}`).join('\n');
}

test('渲染层用到的字典键全部存在，且没有新增裸文案', (t) => {
  const dictionary = parseDictionary(dictionarySource());
  const scans = rendererScans();

  const problems = dictionaryProblems(dictionary, scans);
  assert.deepEqual(problems, [], `字典完整性问题：\n${describeProblems(problems)}`);

  const known = new Set([...dictionary.leaves, ...dictionary.nodes]);
  for (const key of dictionary.dynamicKeys) {
    assert.equal(known.has(key), true, `DYNAMIC_KEYS 登记的 ${key} 不在字典里`);
  }

  const hits = new Map<string, RawTextHit>();
  for (const { file, scan } of scans) {
    for (const hit of scan.rawText) {
      hits.set(`${file}|${hit.kind}|${hit.text}`, hit);
    }
  }
  const baseline = new Set(RAW_TEXT_BASELINE);
  const unexpected = [...hits.keys()].filter((key) => !baseline.has(key)).sort();
  assert.deepEqual(unexpected, [], `发现未走字典的裸文案：\n${unexpected.join('\n')}`);

  const unused = unusedLeaves(dictionary, scans);
  if (unused.length > 0) {
    t.diagnostic(`未使用的字典键（警告，不失败，可能是动态拼键）：${unused.join(', ')}`);
  }
  const stale = RAW_TEXT_BASELINE.filter((key) => !hits.has(key));
  if (stale.length > 0) {
    t.diagnostic(`基线里已不存在的裸文案，可删除：${stale.join(', ')}`);
  }
});

test('人为删除字典里的一个键会被完整性检查抓出', () => {
  const original = dictionarySource();
  const mutated = original.replace(/\n\s+name: 'CapyAgent',/, '\n');
  assert.notEqual(mutated, original, 'fixture: expected to find the app.name entry');

  const problems = dictionaryProblems(parseDictionary(mutated), rendererScans());
  assert.equal(
    problems.some((problem) => problem.key === 'app.name' && problem.reason === 'missing'),
    true,
    `删除 app.name 后未报缺失：\n${describeProblems(problems)}`,
  );
});

test('代码引用不存在的键会被列出', () => {
  const dictionary = parseDictionary(dictionarySource());
  const scan = scanSource(
    'missing.tsx',
    "import { T } from '../i18n/zh-CN.js';\nexport const label = T.app.nope;",
  );

  assert.deepEqual(dictionaryProblems(dictionary, [{ file: 'missing.tsx', scan }]), [
    { file: 'missing.tsx', key: 'app.nope', reason: 'missing' },
  ]);
});

test('动态键必须先在字典里登记', () => {
  const dictionary = parseDictionary(dictionarySource());
  const allowed = scanSource(
    'allowed.tsx',
    "import { T } from '../i18n/zh-CN.js';\nexport const label = T.runStatus[status];",
  );
  assert.deepEqual(allowed.dynamicKeys, ['runStatus']);
  assert.deepEqual(dictionaryProblems(dictionary, [{ file: 'allowed.tsx', scan: allowed }]), []);

  const unregistered = scanSource(
    'bad.tsx',
    "import { T } from '../i18n/zh-CN.js';\nexport const label = T.app[key];",
  );
  assert.deepEqual(dictionaryProblems(dictionary, [{ file: 'bad.tsx', scan: unregistered }]), [
    { file: 'bad.tsx', key: 'app', reason: 'dynamic-not-registered' },
  ]);
});

test('裸中文、裸英文与可见属性都会识别，字典访问不会误报', () => {
  const clean = scanSource(
    'clean.tsx',
    "import { T } from '../i18n/zh-CN.js';\nexport function Clean() { return <p>{T.app.name}</p>; }",
  );
  assert.deepEqual(clean.rawText, []);
  assert.deepEqual(clean.staticKeys, ['app.name']);

  const chinese = scanSource('zh.tsx', 'export function Zh() { return <p>你好</p>; }');
  assert.deepEqual(chinese.rawText, [{ file: 'zh.tsx', kind: 'jsx-text', text: '你好' }]);

  const english = scanSource('en.tsx', 'export function En() { return <p>stale</p>; }');
  assert.deepEqual(english.rawText, [{ file: 'en.tsx', kind: 'jsx-text', text: 'stale' }]);

  const literal = scanSource('lit.tsx', "export const reason = '硬编码文案';");
  assert.deepEqual(literal.rawText, [{ file: 'lit.tsx', kind: 'string', text: '硬编码文案' }]);

  const attribute = scanSource(
    'attr.tsx',
    'export function A() { return <div aria-label="Close" />; }',
  );
  assert.deepEqual(attribute.rawText, [{ file: 'attr.tsx', kind: 'attribute', text: 'Close' }]);
});
