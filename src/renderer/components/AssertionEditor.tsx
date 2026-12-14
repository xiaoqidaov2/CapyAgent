import type { ReactNode } from 'react';
import {
  ASSERTION_TEMPLATE_IDS,
  assertionKindLabel,
  assertionTemplate,
  parseAssertionText,
  serializeAssertions,
  type AssertionRow,
  type AssertionTemplateId,
} from '../state/assertion-editor.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Button } from './ui.js';

/**
 * 目标断言的图形化编辑：模板只填现有断言类型，默认不预填。简单字段点选编辑；
 * 未知类型与组合断言不改写，开发者视图直接编辑完整 JSON。
 */
export type AssertionEditorProps = {
  readonly value: string;
  readonly error: string | undefined;
  readonly developerMode: boolean;
  readonly onChange: (value: string) => void;
};

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parsedNumber(raw: string): number {
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

function RegionFields(props: {
  readonly value: unknown;
  readonly onChange: (region: Record<string, unknown>) => void;
}): ReactNode {
  const region = recordOf(props.value);
  const patch = (key: string, raw: string): void => {
    props.onChange({ ...region, [key]: parsedNumber(raw) });
  };
  return (
    <div className="field-grid">
      {(
        [
          ['x', T.runtimeConfig.assertions.regionX, region.x],
          ['y', T.runtimeConfig.assertions.regionY, region.y],
          ['width', T.runtimeConfig.assertions.regionWidth, region.width],
          ['height', T.runtimeConfig.assertions.regionHeight, region.height],
        ] as const
      ).map(([key, label, current]) => (
        <label className="field" key={key}>
          <span>{label}</span>
          <input
            type="number"
            min={0}
            max={1}
            step={0.01}
            value={numberValue(current, key === 'width' || key === 'height' ? 1 : 0)}
            onChange={(event) => patch(key, event.currentTarget.value)}
          />
        </label>
      ))}
    </div>
  );
}

export function AssertionEditor(props: AssertionEditorProps): ReactNode {
  const parsed = parseAssertionText(props.value);
  const rows = parsed.ok ? parsed.rows : [];

  const updateRows = (rowsNext: readonly AssertionRow[]): void => {
    props.onChange(serializeAssertions(rowsNext));
  };
  const patchRow = (index: number, patch: AssertionRow): void => {
    updateRows(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  };
  const addTemplate = (id: AssertionTemplateId): void => {
    updateRows([...rows, assertionTemplate(id) as AssertionRow]);
  };
  const removeRow = (index: number): void => {
    updateRows(rows.filter((_row, position) => position !== index));
  };

  return (
    <section className="assertion-editor" aria-label={T.runtimeConfig.assertions.title}>
      <div className="sheet-section-head">
        <h3>
          {T.runtimeConfig.assertions.title}
          <span className="required-mark" aria-hidden="true">
            *
          </span>
        </h3>
        <span>{fill(T.runtimeConfig.assertions.count, { n: rows.length })}</span>
      </div>
      <p className="field-hint">{T.runtimeConfig.assertions.hint}</p>
      {rows.length === 0 ? <p className="sheet-note">{T.runtimeConfig.assertions.empty}</p> : null}
      {rows.map((row, index) => {
        const kind = typeof row.kind === 'string' ? row.kind : '';
        const region = recordOf(row.region);
        return (
          <div className="assertion-row" key={`${kind}-${String(index)}`}>
            <div className="sheet-section-head">
              <strong>{assertionKindLabel(kind)}</strong>
              <Button
                variant="quiet"
                ariaLabel={fill(T.runtimeConfig.assertions.remove, { n: index + 1 })}
                onClick={() => removeRow(index)}
              >
                ×
              </Button>
            </div>
            {kind === 'pixel' ? (
              <>
                <label className="field">
                  <span>{T.runtimeConfig.assertions.color}</span>
                  <input
                    type="color"
                    value={typeof row.color === 'string' ? row.color : '#ffffff'}
                    onChange={(event) => patchRow(index, { color: event.currentTarget.value })}
                  />
                </label>
                <RegionFields
                  value={row.region}
                  onChange={(next) => patchRow(index, { region: next })}
                />
                <p className="field-hint">{T.runtimeConfig.assertions.point}</p>
                <div className="field-grid">
                  {(
                    [
                      ['x', T.runtimeConfig.assertions.pointX, recordOf(row.point).x],
                      ['y', T.runtimeConfig.assertions.pointY, recordOf(row.point).y],
                    ] as const
                  ).map(([key, label, current]) => (
                    <label className="field" key={key}>
                      <span>{label}</span>
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step={0.01}
                        value={numberValue(current, 0.5)}
                        onChange={(event) =>
                          patchRow(index, {
                            point: {
                              ...recordOf(row.point),
                              [key]: parsedNumber(event.currentTarget.value),
                            },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              </>
            ) : null}
            {kind === 'ocr' ? (
              <>
                <label className="field">
                  <span>{T.runtimeConfig.assertions.text}</span>
                  <input
                    value={typeof row.text === 'string' ? row.text : ''}
                    onChange={(event) => patchRow(index, { text: event.currentTarget.value })}
                  />
                </label>
                <label className="field">
                  <span>{T.runtimeConfig.assertions.threshold}</span>
                  <input
                    type="number"
                    min={0}
                    max={1}
                    step={0.01}
                    value={numberValue(row.threshold, 0.8)}
                    onChange={(event) =>
                      patchRow(index, { threshold: parsedNumber(event.currentTarget.value) })
                    }
                  />
                </label>
                <RegionFields
                  value={row.region}
                  onChange={(next) => patchRow(index, { region: next })}
                />
              </>
            ) : null}
            {kind === 'element' ? (
              <>
                <label className="field">
                  <span>{T.runtimeConfig.assertions.state}</span>
                  <select
                    value={typeof row.state === 'string' ? row.state : 'appears'}
                    onChange={(event) => patchRow(index, { state: event.currentTarget.value })}
                  >
                    <option value="appears">{T.runtimeConfig.assertionStates.appears}</option>
                    <option value="disappears">
                      {T.runtimeConfig.assertionStates.disappears}
                    </option>
                  </select>
                </label>
                <div className="field-grid">
                  {(
                    [
                      ['x', T.runtimeConfig.assertions.targetX, recordOf(row.target).x],
                      ['y', T.runtimeConfig.assertions.targetY, recordOf(row.target).y],
                    ] as const
                  ).map(([key, label, current]) => (
                    <label className="field" key={key}>
                      <span>{label}</span>
                      <input
                        type="number"
                        min={0}
                        max={1}
                        step={0.01}
                        value={numberValue(current, 0.5)}
                        onChange={(event) =>
                          patchRow(index, {
                            target: {
                              ...recordOf(row.target),
                              [key]: parsedNumber(event.currentTarget.value),
                            },
                          })
                        }
                      />
                    </label>
                  ))}
                </div>
              </>
            ) : null}
            {kind !== 'pixel' && kind !== 'ocr' && kind !== 'element' ? (
              <p className="field-hint">
                {fill(T.runtimeConfig.assertions.complex, { n: index + 1 })}
              </p>
            ) : null}
          </div>
        );
      })}
      <div className="button-row">
        {ASSERTION_TEMPLATE_IDS.map((id) => (
          <Button
            key={id}
            disabled={!parsed.ok}
            onClick={() => addTemplate(id)}
          >
            {T.runtimeConfig.assertionTemplates[id]}
          </Button>
        ))}
      </div>
      {parsed.ok ? null : <p className="field-error">{parsed.error}</p>}
      {props.developerMode ? (
        <label className="field">
          <span>{T.runtimeConfig.assertions.developerJson}</span>
          <textarea
            rows={8}
            value={props.value}
            placeholder={T.runtimeConfig.placeholders.goalAssertions}
            onChange={(event) => props.onChange(event.currentTarget.value)}
          />
        </label>
      ) : null}
      {props.error === undefined ? null : <p className="field-error">{props.error}</p>}
    </section>
  );
}
