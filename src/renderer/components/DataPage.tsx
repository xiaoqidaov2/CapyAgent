import type { ReactNode } from 'react';
import type { BudgetSnapshot } from '../../contracts/run.js';
import { formatCost, formatDuration } from '../format.js';
import { T } from '../i18n/zh-CN.js';
import type { RailEntry } from './LeftRail.js';
import { Button } from './ui.js';

export type DataPageProps = {
  readonly onOpenEntry: (entry: RailEntry | 'memory') => void;
  readonly budget: BudgetSnapshot | undefined;
  readonly onRefresh: () => void;
  readonly refreshing: boolean;
  readonly rail: ReactNode;
};

const entries = [
  ['assets', T.dataPage.assets, T.dataPage.hints.assets],
  ['versions', T.dataPage.versions, T.dataPage.hints.versions],
  ['logs', T.dataPage.logs, T.dataPage.hints.logs],
  ['memory', T.dataPage.memory, T.dataPage.hints.memory],
  ['settings', T.dataPage.settings, T.dataPage.hints.settings],
] as const;

export function DataPage(props: DataPageProps): ReactNode {
  const { budget } = props;
  return (
    <section className="page data-page" aria-label={T.pages.data} data-page="data">
      <header className="page-head">
        <div>
          <h2>{T.dataPage.title}</h2>
          <p>{T.dataPage.subtitle}</p>
        </div>
        <Button disabled={props.refreshing} onClick={props.onRefresh}>
          {props.refreshing ? T.dataPage.refreshing : T.dataPage.refresh}
        </Button>
      </header>

      <div className="data-grid">
        <div className="data-overview">
          <section className="card" data-run-usage="true">
            <header className="card-head"><h3>{T.dataPage.usage}</h3></header>
            {budget === undefined ? (
              <div className="sheet-note">{T.dataPage.noUsage}</div>
            ) : (
              <dl className="usage-row">
                <div><dt>{T.usage.steps}</dt><dd>{budget.stepsUsed}</dd></div>
                <div><dt>{T.usage.duration}</dt><dd>{formatDuration(budget.durationMs)}</dd></div>
                <div><dt>{T.usage.tokens}</dt><dd>{budget.tokensUsed}</dd></div>
                <div><dt>{T.usage.cost}</dt><dd>{formatCost(budget.costUsed)}</dd></div>
              </dl>
            )}
          </section>
          <section className="card data-shortcuts" data-data-shortcuts="true">
            <header className="card-head"><h3>{T.dataPage.shortcuts}</h3></header>
            <div className="data-shortcut-grid">
              {entries.map(([id, label, hint]) => (
                <Button key={id} data-entry={id} onClick={() => props.onOpenEntry(id)}>
                  <strong>{label}</strong>
                  <span>{hint}</span>
                </Button>
              ))}
            </div>
          </section>
        </div>
        {props.rail}
      </div>
    </section>
  );
}
