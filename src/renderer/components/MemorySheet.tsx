import { useState, type FormEvent, type ReactNode } from 'react';
import type {
  MemoryFact,
  MemoryFactInput,
  MemoryKind,
  MemoryScope,
  MemoryStatus,
} from '../../contracts/memory.js';
import {
  MEMORY_KINDS,
  MEMORY_MAX_RECALL,
  MEMORY_MAX_RECALL_TOKENS,
  MEMORY_MAX_TEXT_CHARS,
} from '../../contracts/memory.js';
import { formatDateTime, shortHash } from '../format.js';
import { fill, T } from '../i18n/zh-CN.js';
import { Badge, Button } from './ui.js';
import { Sheet } from './Sheet.js';

export type MemorySheetLabels = {
  readonly title: string;
  readonly subtitle: string;
  readonly readOnlySubtitle: string;
  readonly close: string;
  readonly loading: string;
  readonly empty: string;
  readonly loadFailed: string;
  readonly retry: string;
  readonly budget: string;
  readonly advisory: string;
  readonly source: string;
  readonly evidence: string;
  readonly confirmedAt: string;
  readonly expiresAt: string;
  readonly neverExpires: string;
  readonly unconfirmed: string;
  readonly scope: string;
  readonly search: string;
  readonly filter: string;
  readonly allKinds: string;
  readonly noMatch: string;
  readonly unboundScope: string;
  readonly editLabel: string;
  readonly kindPreference: string;
  readonly kindProcedure: string;
  readonly kindLesson: string;
  readonly statusSuggested: string;
  readonly statusConfirmed: string;
  readonly statusPaused: string;
  readonly correct: string;
  readonly save: string;
  readonly cancel: string;
  readonly pause: string;
  readonly resume: string;
  readonly confirm: string;
  readonly forget: string;
  readonly clear: string;
  readonly clearConfirm: string;
};

export const DEFAULT_LABELS: MemorySheetLabels = {
  title: T.memorySheet.title,
  subtitle: fill(T.memorySheet.subtitle, {
    count: MEMORY_MAX_RECALL,
    tokens: MEMORY_MAX_RECALL_TOKENS,
  }),
  readOnlySubtitle: T.memorySheet.readOnlySubtitle,
  close: T.memorySheet.close,
  loading: T.memorySheet.loading,
  empty: T.memorySheet.empty,
  loadFailed: T.memorySheet.loadFailed,
  retry: T.memorySheet.retry,
  budget: fill(T.memorySheet.budget, {
    count: MEMORY_MAX_RECALL,
    tokens: MEMORY_MAX_RECALL_TOKENS,
  }),
  advisory: T.memorySheet.advisory,
  source: T.memorySheet.source,
  evidence: T.memorySheet.evidence,
  confirmedAt: T.memorySheet.confirmedAt,
  expiresAt: T.memorySheet.expiresAt,
  neverExpires: T.memorySheet.neverExpires,
  unconfirmed: T.memorySheet.unconfirmed,
  scope: T.memorySheet.scope,
  search: T.memorySheet.search,
  filter: T.memorySheet.filter,
  allKinds: T.memorySheet.allKinds,
  noMatch: T.memorySheet.noMatch,
  unboundScope: T.memorySheet.unboundScope,
  editLabel: T.memorySheet.editLabel,
  kindPreference: T.memorySheet.kindPreference,
  kindProcedure: T.memorySheet.kindProcedure,
  kindLesson: T.memorySheet.kindLesson,
  statusSuggested: T.memorySheet.statusSuggested,
  statusConfirmed: T.memorySheet.statusConfirmed,
  statusPaused: T.memorySheet.statusPaused,
  correct: T.memorySheet.correct,
  save: T.memorySheet.save,
  cancel: T.memorySheet.cancel,
  pause: T.memorySheet.pause,
  resume: T.memorySheet.resume,
  confirm: T.memorySheet.confirm,
  forget: T.memorySheet.forget,
  clear: T.memorySheet.clear,
  clearConfirm: T.memorySheet.clearConfirm,
};

type LabelText = (key: keyof MemorySheetLabels) => string;

function kindLabel(label: LabelText, kind: MemoryKind): string {
  if (kind === 'preference') return label('kindPreference');
  if (kind === 'procedure') return label('kindProcedure');
  return label('kindLesson');
}

function statusLabel(label: LabelText, status: MemoryStatus): string {
  if (status === 'suggested') return label('statusSuggested');
  if (status === 'confirmed') return label('statusConfirmed');
  return label('statusPaused');
}

function statusTone(status: MemoryStatus): 'warning' | 'accent' | 'neutral' {
  if (status === 'suggested') return 'warning';
  if (status === 'confirmed') return 'accent';
  return 'neutral';
}

function describeScope(scope: MemoryScope, unboundScope: string): string {
  const parts: string[] = [];
  if (scope.userAlias !== undefined) {
    parts.push(fill(T.memorySheet.scopeUser, { user: scope.userAlias }));
  }
  if (scope.workspaceRoots.length > 0) {
    parts.push(
      fill(T.memorySheet.scopeWorkspace, { workspaces: scope.workspaceRoots.join('、') }),
    );
  }
  if (scope.appIds.length > 0) {
    parts.push(fill(T.memorySheet.scopeApp, { apps: scope.appIds.join('、') }));
  }
  if (scope.accountAliases.length > 0) {
    parts.push(fill(T.memorySheet.scopeAccount, { accounts: scope.accountAliases.join('、') }));
  }
  return parts.length === 0 ? unboundScope : parts.join(' · ');
}

type FactChanges = {
  readonly text?: string;
  readonly status?: MemoryStatus;
  readonly confirmedAt?: string | null;
};

function nextFactInput(fact: MemoryFact, changes: FactChanges): MemoryFactInput {
  return {
    id: fact.id,
    rev: fact.rev + 1,
    scope: fact.scope,
    kind: fact.kind,
    text: changes.text ?? fact.text,
    sourceRunId: fact.sourceRunId,
    evidenceHash: fact.evidenceHash,
    confirmedAt:
      changes.confirmedAt !== undefined ? changes.confirmedAt : fact.confirmedAt,
    expiresAt: fact.expiresAt,
    status: changes.status ?? fact.status,
  };
}

type MemorySheetBaseProps = {
  readonly facts: readonly MemoryFact[];
  readonly status?: 'idle' | 'loading' | 'ready' | 'error';
  readonly error?: { readonly code: string; readonly message: string };
  readonly labels?: Partial<MemorySheetLabels>;
  readonly onReload?: () => void;
  readonly onClose: () => void;
};

export type MemorySheetProps =
  | (MemorySheetBaseProps & {
      readonly readOnly: true;
      readonly onSave?: never;
      readonly onForget?: never;
    })
  | (MemorySheetBaseProps & {
      readonly readOnly?: false;
      readonly onSave: (fact: MemoryFactInput, expectedRev: number) => void;
      readonly onForget: (id: string, expectedRev: number) => void;
    });

export function MemorySheet(props: MemorySheetProps): ReactNode {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [clearArmed, setClearArmed] = useState(false);
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<MemoryKind | 'all'>('all');
  const label: LabelText = (key) => props.labels?.[key] ?? DEFAULT_LABELS[key];
  const effectiveStatus = props.status ?? 'ready';
  const readOnly = props.readOnly === true;
  const searchTerm = search.trim().toLowerCase();
  const visibleFacts =
    !readOnly || (searchTerm.length === 0 && kindFilter === 'all')
      ? props.facts
      : props.facts.filter((fact) => {
          const matchesKind = kindFilter === 'all' || fact.kind === kindFilter;
          const matchesSearch =
            searchTerm.length === 0 ||
            fact.text.toLowerCase().includes(searchTerm) ||
            fact.sourceRunId.toLowerCase().includes(searchTerm) ||
            fact.evidenceHash.toLowerCase().includes(searchTerm);
          return matchesKind && matchesSearch;
        });

  const saveFact = (fact: MemoryFactInput, expectedRev: number): void => {
    if (props.readOnly !== true) props.onSave(fact, expectedRev);
  };

  const forgetFact = (fact: MemoryFact): void => {
    if (props.readOnly !== true) props.onForget(fact.id, fact.rev);
  };

  const beginEdit = (fact: MemoryFact): void => {
    if (props.readOnly === true) return;
    setEditingId(fact.id);
    setDraft(fact.text);
  };

  const submitEdit = (event: FormEvent<HTMLFormElement>, fact: MemoryFact): void => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || text === fact.text) return;
    saveFact(nextFactInput(fact, { text }), fact.rev);
    setEditingId(null);
  };

  const confirmSuggestion = (fact: MemoryFact): void => {
    saveFact(
      nextFactInput(fact, { status: 'confirmed', confirmedAt: new Date().toISOString() }),
      fact.rev,
    );
  };

  const togglePaused = (fact: MemoryFact): void => {
    saveFact(
      nextFactInput(fact, { status: fact.status === 'paused' ? 'confirmed' : 'paused' }),
      fact.rev,
    );
  };

  const clearAll = (): void => {
    if (props.readOnly === true) return;
    if (!clearArmed) {
      setClearArmed(true);
      return;
    }
    setClearArmed(false);
    for (const fact of props.facts) props.onForget(fact.id, fact.rev);
  };

  return (
    <Sheet
      titleId="memory-sheet-title"
      title={label('title')}
      subtitle={readOnly ? label('readOnlySubtitle') : label('subtitle')}
      closeLabel={label('close')}
      wide
      onClose={props.onClose}
      footer={
        <div className="memory-sheet-foot">
          <span className="memory-budget">{label('budget')}</span>
          {readOnly ? null : (
            <Button
              variant="danger"
              data-action="clear"
              disabled={props.facts.length === 0}
              onClick={clearAll}
            >
              {clearArmed ? label('clearConfirm') : label('clear')}
            </Button>
          )}
        </div>
      }
    >
      <p className="memory-advisory">{label('advisory')}</p>

      {effectiveStatus === 'loading' || effectiveStatus === 'idle' ? (
        <div className="sheet-note" role="status">
          {label('loading')}
        </div>
      ) : null}

      {effectiveStatus === 'error' && props.error !== undefined ? (
        <div className="banner" data-severity="error" role="alert">
          <span>
            {label('loadFailed')}（{props.error.code}）：{props.error.message}
          </span>
          {props.onReload === undefined ? null : (
            <Button data-action="reload" onClick={props.onReload}>
              {label('retry')}
            </Button>
          )}
        </div>
      ) : null}

      {effectiveStatus === 'ready' && props.facts.length === 0 ? (
        <div className="sheet-note" role="status">
          {label('empty')}
        </div>
      ) : null}

      {effectiveStatus === 'ready' && props.facts.length > 0 ? (
        <>
          {readOnly ? (
            <div className="memory-filters">
              <input
                className="memory-search"
                type="search"
                aria-label={label('search')}
                value={search}
                onChange={(event) => setSearch(event.currentTarget.value)}
              />
              <select
                className="memory-kind-filter"
                aria-label={label('filter')}
                value={kindFilter}
                onChange={(event) => setKindFilter(event.currentTarget.value as MemoryKind | 'all')}
              >
                <option value="all">{label('allKinds')}</option>
                {MEMORY_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kindLabel(label, kind)}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {readOnly && visibleFacts.length === 0 ? (
            <div className="sheet-note" role="status">
              {label('noMatch')}
            </div>
          ) : null}
          {visibleFacts.length > 0 ? (
            <ul className="memory-list">
              {visibleFacts.map((fact) => (
                <li
                  key={fact.id}
                  className="memory-fact"
                  data-fact-id={fact.id}
                  data-status={fact.status}
                >
                  <div className="memory-fact-head">
                    <Badge tone={statusTone(fact.status)}>
                      {statusLabel(label, fact.status)}
                    </Badge>
                    <Badge tone="neutral">{kindLabel(label, fact.kind)}</Badge>
                    <code className="memory-fact-id">{fact.id}</code>
                    <span className="memory-fact-rev">v{fact.rev}</span>
                  </div>

                  {!readOnly && editingId === fact.id ? (
                    <form className="memory-edit" onSubmit={(event) => submitEdit(event, fact)}>
                      <textarea
                        className="memory-edit-input"
                        aria-label={label('editLabel')}
                        value={draft}
                        maxLength={MEMORY_MAX_TEXT_CHARS}
                        rows={3}
                        onChange={(event) => setDraft(event.currentTarget.value)}
                      />
                      <div className="memory-edit-actions">
                        <Button
                          type="submit"
                          variant="primary"
                          data-action="save"
                          disabled={draft.trim().length === 0 || draft.trim() === fact.text}
                        >
                          {label('save')}
                        </Button>
                        <Button data-action="cancel" onClick={() => setEditingId(null)}>
                          {label('cancel')}
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <p className="memory-fact-text">{fact.text}</p>
                  )}

                  <dl className="memory-meta">
                    <div>
                      <dt>{label('source')}</dt>
                      <dd>
                        <code>{fact.sourceRunId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>{label('evidence')}</dt>
                      <dd>
                        <code title={fact.evidenceHash}>{shortHash(fact.evidenceHash)}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>{label('confirmedAt')}</dt>
                      <dd>
                        {fact.confirmedAt === null
                          ? label('unconfirmed')
                          : formatDateTime(fact.confirmedAt)}
                      </dd>
                    </div>
                    <div>
                      <dt>{label('expiresAt')}</dt>
                      <dd>
                        {fact.expiresAt === null
                          ? label('neverExpires')
                          : formatDateTime(fact.expiresAt)}
                      </dd>
                    </div>
                    <div>
                      <dt>{label('scope')}</dt>
                      <dd>{describeScope(fact.scope, label('unboundScope'))}</dd>
                    </div>
                  </dl>

                  {!readOnly ? (
                    <div className="memory-actions">
                      {fact.status === 'suggested' ? (
                        <Button
                          variant="primary"
                          data-action="confirm"
                          onClick={() => confirmSuggestion(fact)}
                        >
                          {label('confirm')}
                        </Button>
                      ) : null}
                      <Button data-action="correct" onClick={() => beginEdit(fact)}>
                        {label('correct')}
                      </Button>
                      {fact.status === 'suggested' ? null : (
                        <Button
                          data-action={fact.status === 'paused' ? 'resume' : 'pause'}
                          onClick={() => togglePaused(fact)}
                        >
                          {fact.status === 'paused' ? label('resume') : label('pause')}
                        </Button>
                      )}
                      <Button
                        variant="danger"
                        data-action="forget"
                        onClick={() => forgetFact(fact)}
                      >
                        {label('forget')}
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
@@
    </Sheet>
  );
}
