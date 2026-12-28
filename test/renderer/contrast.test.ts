import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  auditPairs,
  type ContrastPair,
  contrastRatio,
  parseColorTokens,
  parseHexColor,
} from './contrast.js';

/**
 * NFR-09 对比度令牌审计（TRD §7.9、DESIGN.md §2.1）。
 *
 * 令牌值从 `tokens.css` 读，配对关系从 `DESIGN.md` 的颜色表读；正文门槛 4.5:1，
 * 大字门槛 3:1。每个配对都打印实际 WCAG 比值。
 */

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const TOKENS_PATH = path.join(REPO_ROOT, 'src', 'renderer', 'styles', 'tokens.css');
const DESIGN_PATH = path.join(REPO_ROOT, 'docs', 'ui', 'DESIGN.md');

/** DESIGN.md 的令牌名 → tokens.css 变量名。 */
const CSS_TOKEN: Record<string, string> = {
  bg: 'bg',
  panel: 'panel',
  surface: 'surface',
  subtle: 'subtle',
  border: 'border',
  borderStrong: 'border-strong',
  text1: 'text-1',
  text2: 'text-2',
  text3: 'text-3',
  amber: 'amber',
  amberSoft: 'amber-soft',
  amberBorder: 'amber-border',
  red: 'red',
  redSoft: 'red-soft',
  redBorder: 'red-border',
  info: 'info',
  infoSoft: 'info-soft',
  infoBorder: 'info-border',
  focus: 'focus',
  selectedBg: 'selected-bg',
  success: 'success',
  successSoft: 'success-soft',
  successBorder: 'success-border',
  brandOrange: 'brand-orange',
  accent: 'accent',
  primary: 'primary',
};

type DesignRow = { token: string; hex: string; ratio: number | null; note: string };

function parseDesignRows(markdown: string): DesignRow[] {
  const rows: DesignRow[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    const token = (cells[1] ?? '').replaceAll('`', '');
    const hex = (cells[2] ?? '').replaceAll('`', '');
    if (!/^[a-z][A-Za-z0-9]*$/.test(token) || !/^#[0-9a-fA-F]{6}$/.test(hex)) continue;
    const note = cells[4] ?? '';
    const ratioText = /([0-9]+(?:\.[0-9]+)?):1/.exec(note)?.[1];
    rows.push({ token, hex, ratio: ratioText === undefined ? null : Number(ratioText), note });
  }
  return rows;
}

/** 从「5.24:1（对 `amberSoft`）」里取文档写明的背景令牌。 */
function documentedBackground(note: string): string {
  const name = /对\s*`([A-Za-z0-9]+)`/.exec(note)?.[1];
  if (name === undefined) return 'surface';
  const cssName = CSS_TOKEN[name];
  assert.notEqual(cssName, undefined, `DESIGN.md 的背景令牌 ${name} 没有 CSS 映射`);
  return cssName as string;
}

/** 非文本边界令牌（输入框、次级按钮）：WCAG 1.4.11 用 3:1。 */
const BOUNDARY_TOKENS: Record<string, true> = { borderStrong: true, focus: true };

function designPairs(rows: readonly DesignRow[]): ContrastPair[] {
  return rows
    .filter((row) => row.ratio !== null)
    .map((row) => ({
      name: `${row.token} / ${documentedBackground(row.note)}`,
      fg: CSS_TOKEN[row.token] as string,
      bg: documentedBackground(row.note),
      size: BOUNDARY_TOKENS[row.token] === true ? 'large' : 'body',
    }));
}

test('tokens.css 的色值与 DESIGN.md 的颜色表一致', () => {
  const tokens = parseColorTokens(readFileSync(TOKENS_PATH, 'utf8'));
  const rows = parseDesignRows(readFileSync(DESIGN_PATH, 'utf8'));
  assert.ok(rows.length >= 10, `DESIGN.md 颜色表只解析出 ${rows.length} 行`);

  for (const row of rows) {
    const cssName = CSS_TOKEN[row.token];
    assert.notEqual(cssName, undefined, `DESIGN.md 的令牌 ${row.token} 没有 CSS 映射`);
    const value = tokens.get(cssName as string);
    assert.equal(
      value?.toLowerCase(),
      row.hex.toLowerCase(),
      `令牌 ${row.token} 在 DESIGN.md 是 ${row.hex}，tokens.css 是 ${String(value)}`,
    );
  }
});

test('配对达到各自门槛（正文 4.5:1 / 边界 3:1），且实际比值与 DESIGN.md 记录一致', (t) => {
  const tokens = parseColorTokens(readFileSync(TOKENS_PATH, 'utf8'));
  const rows = parseDesignRows(readFileSync(DESIGN_PATH, 'utf8'));
  const documented = new Map(
    rows.filter((row) => row.ratio !== null).map((row) => [CSS_TOKEN[row.token] as string, row]),
  );

  const results = auditPairs(tokens, designPairs(rows));
  assert.equal(results.length, documented.size);

  for (const result of results) {
    t.diagnostic(
      `${result.pair.name}: ${result.ratio.toFixed(2)}:1（需 ≥ ${result.threshold}:1）→ ${result.passed === true ? 'pass' : 'FAIL'}`,
    );
    assert.equal(result.passed, true, `${result.pair.name} 只有 ${result.ratio.toFixed(2)}:1`);
  }

  for (const result of results) {
    const row = documented.get(result.pair.fg);
    if (row?.ratio === null || row?.ratio === undefined) continue;
    assert.ok(
      Math.abs(result.ratio - row.ratio) <= 0.3,
      `${result.pair.name} 计算值 ${result.ratio.toFixed(2)} 与 DESIGN.md 的 ${row.ratio} 不符`,
    );
  }
});

test('元信息和占位提示在浅色表面达到正文 4.5:1', (t) => {
  const tokens = parseColorTokens(readFileSync(TOKENS_PATH, 'utf8'));
  const pairs: ContrastPair[] = [
    { name: 'text-3 / panel', fg: 'text-3', bg: 'panel', size: 'body' },
    { name: 'text-3 / bg', fg: 'text-3', bg: 'bg', size: 'body' },
    { name: 'text-3 / selected-bg', fg: 'text-3', bg: 'selected-bg', size: 'body' },
    { name: 'placeholder / surface', fg: 'placeholder', bg: 'surface', size: 'body' },
    { name: 'rail-faint / rail-surface', fg: 'rail-faint', bg: 'rail-surface', size: 'body' },
  ];
  for (const result of auditPairs(tokens, pairs)) {
    t.diagnostic(
      `${result.pair.name}: ${result.ratio.toFixed(2)}:1（需 ≥ ${result.threshold}:1）→ ${result.passed === true ? 'pass' : 'FAIL'}`,
    );
    assert.equal(result.passed, true, `${result.pair.name} 只有 ${result.ratio.toFixed(2)}:1`);
  }
});

test('border-strong 在 surface 上达到 3:1 组件边界门槛', (t) => {
  const tokens = parseColorTokens(readFileSync(TOKENS_PATH, 'utf8'));
  const [result] = auditPairs(tokens, [
    { name: 'border-strong / surface', fg: 'border-strong', bg: 'surface', size: 'large' },
  ]);
  assert.ok(result !== undefined);
  t.diagnostic(`border-strong / surface: ${result.ratio.toFixed(2)}:1（需 ≥ 3:1）`);
  assert.equal(result.passed, true, `border-strong / surface 只有 ${result.ratio.toFixed(2)}:1`);
});

test('实际组件配对（当前徽标、主按钮、主色文字、危险按钮）达到 4.5:1', (t) => {
  const tokens = parseColorTokens(readFileSync(TOKENS_PATH, 'utf8'));
  const pairs: ContrastPair[] = [
    { name: 'text-1 / selected-bg（当前徽标）', fg: 'text-1', bg: 'selected-bg', size: 'body' },
    { name: 'surface / primary（主按钮白字）', fg: 'surface', bg: 'primary', size: 'body' },
    { name: 'accent / surface（主色文字）', fg: 'accent', bg: 'surface', size: 'body' },
    { name: 'accent / accent-soft（选中徽标）', fg: 'accent', bg: 'accent-soft', size: 'body' },
    { name: 'red / surface（危险按钮）', fg: 'red', bg: 'surface', size: 'body' },
  ];
  for (const result of auditPairs(tokens, pairs)) {
    t.diagnostic(
      `${result.pair.name}: ${result.ratio.toFixed(2)}:1（需 ≥ ${result.threshold}:1）→ ${result.passed === true ? 'pass' : 'FAIL'}`,
    );
    assert.equal(result.passed, true, `${result.pair.name} 只有 ${result.ratio.toFixed(2)}:1`);
  }
});

test('大字门槛 3:1 与正文门槛 4.5:1 分别生效', (t) => {
  const tokens = new Map([
    ['fg', '#777777'],
    ['bg', '#ffffff'],
  ]);
  const pairs: ContrastPair[] = [
    { name: '合成正文', fg: 'fg', bg: 'bg', size: 'body' },
    { name: '合成大字', fg: 'fg', bg: 'bg', size: 'large' },
  ];
  const [body, large] = auditPairs(tokens, pairs);
  assert.ok(body !== undefined && large !== undefined);
  t.diagnostic(`合成配对 #777777 / #ffffff: ${body.ratio.toFixed(2)}:1`);

  assert.equal(body.ratio >= 3 && body.ratio < 4.5, true);
  assert.equal(body.passed, false);
  assert.equal(large.passed, true);
});

test('不达标的配对会给出实际比值', () => {
  const tokens = new Map([
    ['fg', '#6B7785'],
    ['bg', '#F6F7F9'],
  ]);
  const [result] = auditPairs(tokens, [{ name: 'text-3 / bg', fg: 'fg', bg: 'bg', size: 'body' }]);
  assert.ok(result !== undefined);
  assert.ok(Math.abs(result.ratio - 4.26) < 0.01);
  assert.equal(result.passed, false);
});

test('缺少令牌或非法色值会直接报错，不会静默跳过', () => {
  const tokens = new Map([['fg', '#000000']]);
  assert.throws(
    () => auditPairs(tokens, [{ name: 'missing', fg: 'fg', bg: 'bg', size: 'body' }]),
    /missing color token --bg/,
  );
  assert.throws(() => parseHexColor('#12345'), /not a #RRGGBB color/);
});

test('对比度公式锚点：黑白 21:1，同色 1:1', () => {
  assert.equal(contrastRatio(parseHexColor('#000000'), parseHexColor('#ffffff')), 21);
  assert.equal(contrastRatio(parseHexColor('#0e7c6b'), parseHexColor('#0E7C6B')), 1);
});
