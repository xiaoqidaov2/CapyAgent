import type { Assertion } from '../../contracts/workflow.js';
import { T } from '../i18n/zh-CN.js';

/**
 * 目标断言的图形化编辑辅助：只做 JSON ⇄ 对象数组的往返，不把断言类型收窄成
 * 界面自己的模型。未知字段原样保留，复杂/组合断言走开发者视图的 JSON。
 */

export type AssertionRow = Record<string, unknown>;

export type AssertionParseResult =
  | { readonly ok: true; readonly rows: readonly AssertionRow[] }
  | { readonly ok: false; readonly error: string };

export const ASSERTION_TEMPLATE_IDS = ['text', 'pixel', 'element'] as const;
export type AssertionTemplateId = (typeof ASSERTION_TEMPLATE_IDS)[number];

export function assertionTemplate(id: AssertionTemplateId): Assertion {
  switch (id) {
    case 'text':
      return {
        kind: 'ocr',
        mode: 'contains',
        text: '开始游戏',
        region: { x: 0, y: 0, width: 1, height: 1 },
        threshold: 0.8,
      };
    case 'pixel':
      return {
        kind: 'pixel',
        mode: 'point',
        color: '#ffffff',
        region: { x: 0, y: 0, width: 1, height: 1 },
        point: { x: 0.5, y: 0.5 },
      };
    case 'element':
      return {
        kind: 'element',
        state: 'appears',
        target: { strategy: 'normalized', x: 0.5, y: 0.5 },
      };
  }
}

function isRow(value: unknown): value is AssertionRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAssertionText(text: string): AssertionParseResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: true, rows: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: T.runtimeConfig.errors.goalAssertionsJson };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: T.runtimeConfig.errors.goalAssertionsEmpty };
  }
  if (!parsed.every(isRow)) {
    return { ok: false, error: T.runtimeConfig.errors.goalAssertionsJson };
  }
  return { ok: true, rows: parsed };
}

export function serializeAssertions(rows: readonly AssertionRow[]): string {
  return rows.length === 0 ? '' : JSON.stringify(rows, null, 2);
}

export function assertionKindLabel(kind: unknown): string {
  if (typeof kind !== 'string') return T.runtimeConfig.assertionKinds.unknown;
  const known = T.runtimeConfig.assertionKinds as Readonly<Record<string, string>>;
  return known[kind] ?? kind;
}
