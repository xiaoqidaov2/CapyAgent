import './dom-setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, createElement } from 'react';
import type { MemoryFact, MemoryFactInput } from '../../src/contracts/memory.js';
import {
  MemorySheet,
  type MemorySheetLabels,
  type MemorySheetProps,
} from '../../src/renderer/components/MemorySheet.js';
import { clickElement, renderUi, settle } from './dom.js';

const LABELS = {
  title: 'Memory',
  subtitle: 'Editable memory',
  readOnlySubtitle: 'Read-only memory',
  close: 'Close memory',
  empty: 'Memory list empty',
  budget: 'Budget: 3 facts, 512 tokens',
  source: 'Source run',
  evidence: 'Evidence hash',
  confirmedAt: 'Confirmed at',
  expiresAt: 'Expires at',
  neverExpires: 'Never expires',
  unconfirmed: 'Not confirmed',
  scope: 'Scope details',
  kindPreference: 'Preference',
  kindProcedure: 'Procedure',
  kindLesson: 'Lesson',
  statusSuggested: 'Suggested',
  statusConfirmed: 'Confirmed',
  statusPaused: 'Paused',
  correct: 'Correct fact',
  save: 'Save edit',
  cancel: 'Cancel edit',
  pause: 'Pause fact',
  resume: 'Resume fact',
  confirm: 'Confirm suggestion',
  forget: 'Forget fact',
  clear: 'Clear memory',
  clearConfirm: 'Confirm clear',
  search: 'Search memory',
  filter: 'Filter memory kind',
  allKinds: 'All kinds',
  noMatch: 'No matching memories',
  unboundScope: 'Unbound scope',
} satisfies Partial<MemorySheetLabels>;

const FACT_A: MemoryFact = {
  id: 'memory-a',
  rev: 3,
  scope: {
    userAlias: 'scope-user',
    workspaceRoots: ['/workspace/alpha'],
    appIds: ['app.desktop'],
    accountAliases: ['account-a'],
  },
  kind: 'preference',
  text: 'Prefer terse planning notes',
  sourceRunId: 'run-20261225-alpha',
  evidenceHash: 'ab'.repeat(32),
  confirmedAt: '2026-12-20T10:00:00.000Z',
  expiresAt: '2027-01-20T10:00:00.000Z',
  status: 'confirmed',
};

const FACT_B: MemoryFact = {
  id: 'memory-b',
  rev: 8,
  scope: { workspaceRoots: [], appIds: [], accountAliases: [] },
  kind: 'procedure',
  text: 'Run the quick maintenance routine',
  sourceRunId: 'run-20261225-beta',
  evidenceHash: 'cd'.repeat(32),
  confirmedAt: null,
  expiresAt: null,
  status: 'suggested',
};

const FACTS = [FACT_A, FACT_B] as const;
type ReadOnlyProps = Extract<MemorySheetProps, { readonly readOnly: true }>;
type ReadOnlyOverrides = Partial<Omit<ReadOnlyProps, 'readOnly' | 'labels'>> & {
  readonly labels?: Partial<MemorySheetLabels>;
};

function readOnlyProps(overrides: ReadOnlyOverrides = {}): ReadOnlyProps {
  const { labels, ...rest } = overrides;
  return {
    readOnly: true,
    facts: FACTS,
    status: 'ready',
    onClose: () => undefined,
    ...rest,
    labels: { ...LABELS, ...labels },
  };
}

function factIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.memory-fact')].map(
    (element) => element.dataset.factId ?? '',
  );
}

async function setInput(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(0);
}

async function setTextArea(input: HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await settle(0);
}

async function selectValue(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), 'value')?.set as
    | ((value: string) => void)
    | undefined;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(0);
}

function buttonByText(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === text,
  );
  if (found === undefined) throw new Error(`Button not found: ${text}`);
  return found;
}

test('read-only memory shows recall budget and full fact metadata without write actions', async () => {
  const mounted = await renderUi(createElement(MemorySheet, readOnlyProps()));
  try {
    const text = document.body.textContent ?? '';
    assert.match(text, /Read-only memory/);
    assert.match(text, /Budget: 3 facts, 512 tokens/);
    assert.match(text, /Confirmed/);
    assert.match(text, /Suggested/);
    assert.match(text, /Preference/);
    assert.match(text, /Procedure/);
    assert.match(text, /run-20261225-alpha/);
    assert.match(text, /run-20261225-beta/);
    assert.match(text, /scope-user/);
    assert.match(text, /\/workspace\/alpha/);
    assert.match(text, /app\.desktop/);
    assert.match(text, /account-a/);
    assert.match(text, /Unbound scope/);
    assert.match(text, /Not confirmed/);
    assert.match(text, /Never expires/);
    assert.match(text, /2026/);
    assert.match(text, /2027/);
    assert.equal(document.querySelectorAll('.memory-meta').length, 2);
    assert.equal(
      document.querySelector(`code[title="${FACT_A.evidenceHash}"]`)?.textContent?.length,
      10,
    );
    assert.equal(
      document.querySelector(`code[title="${FACT_B.evidenceHash}"]`)?.textContent?.length,
      10,
    );
    assert.equal(document.querySelectorAll('.memory-filters').length, 1);
    assert.equal(document.querySelectorAll('button[data-action]').length, 0);
    assert.equal(document.querySelectorAll('.memory-actions, .memory-edit').length, 0);
    assert.doesNotMatch(
      text,
      /Confirm suggestion|Correct fact|Pause fact|Forget fact|Clear memory/,
    );
  } finally {
    await mounted.unmount();
  }
});

test('read-only search matches fact text, source run, and the full evidence hash', async () => {
  const mounted = await renderUi(createElement(MemorySheet, readOnlyProps()));
  try {
    const search = document.querySelector<HTMLInputElement>('input[type="search"]');
    assert.ok(search);
    assert.equal(search.getAttribute('aria-label'), 'Search memory');

    await setInput(search, 'terse planning');
    assert.deepEqual(factIds(), ['memory-a']);

    await setInput(search, 'run-20261225-beta');
    assert.deepEqual(factIds(), ['memory-b']);
    assert.match(document.body.textContent ?? '', /run-20261225-beta/);

    await setInput(search, FACT_A.evidenceHash);
    assert.deepEqual(factIds(), ['memory-a']);
  } finally {
    await mounted.unmount();
  }
});

test('read-only kind filter works and no-match differs from an empty memory list', async () => {
  const mounted = await renderUi(createElement(MemorySheet, readOnlyProps()));
  try {
    const filter = document.querySelector<HTMLSelectElement>(
      'select[aria-label="Filter memory kind"]',
    );
    assert.ok(filter);
    assert.equal(filter.className, 'memory-kind-filter');
    assert.equal(filter.options[0]?.textContent, 'All kinds');

    await selectValue(filter, 'procedure');
    assert.deepEqual(factIds(), ['memory-b']);
    await setInput(
      document.querySelector<HTMLInputElement>('input[type="search"]')!,
      'no such fact',
    );
    assert.deepEqual(factIds(), []);
    assert.match(document.body.textContent ?? '', /No matching memories/);
    assert.doesNotMatch(document.body.textContent ?? '', /Memory list empty/);
  } finally {
    await mounted.unmount();
  }

  const empty = await renderUi(createElement(MemorySheet, readOnlyProps({ facts: [] })));
  try {
    assert.match(document.body.textContent ?? '', /Memory list empty/);
    assert.doesNotMatch(document.body.textContent ?? '', /No matching memories/);
  } finally {
    await empty.unmount();
  }
});

test('legacy editable props retain confirmation, correction, pause, forget, clear, and rev behavior', async () => {
  const saves: { readonly fact: MemoryFactInput; readonly expectedRev: number }[] = [];
  const forgets: { readonly id: string; readonly expectedRev: number }[] = [];
  const mounted = await renderUi(
    createElement(MemorySheet, {
      facts: FACTS,
      status: 'ready',
      labels: LABELS,
      onSave: (fact, expectedRev) => saves.push({ fact, expectedRev }),
      onForget: (id, expectedRev) => forgets.push({ id, expectedRev }),
      onClose: () => undefined,
    }),
  );
  try {
    await clickElement(buttonByText('Confirm suggestion'));
    assert.equal(saves[0]?.expectedRev, FACT_B.rev);
    assert.equal(saves[0]?.fact.rev, FACT_B.rev + 1);
    assert.equal(saves[0]?.fact.status, 'confirmed');
    assert.match(saves[0]?.fact.confirmedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

    await clickElement(buttonByText('Correct fact'));
    const editor = document.querySelector<HTMLTextAreaElement>('.memory-edit-input');
    assert.ok(editor);
    await setTextArea(editor, '  Prefer concise planning notes  ');
    await clickElement(buttonByText('Save edit'));
    assert.equal(saves[1]?.expectedRev, FACT_A.rev);
    assert.equal(saves[1]?.fact.rev, FACT_A.rev + 1);
    assert.equal(saves[1]?.fact.text, 'Prefer concise planning notes');

    await clickElement(buttonByText('Pause fact'));
    assert.equal(saves[2]?.expectedRev, FACT_A.rev);
    assert.equal(saves[2]?.fact.rev, FACT_A.rev + 1);
    assert.equal(saves[2]?.fact.status, 'paused');

    await clickElement(buttonByText('Forget fact'));
    assert.deepEqual(forgets[0], { id: FACT_A.id, expectedRev: FACT_A.rev });

    await clickElement(buttonByText('Clear memory'));
    await clickElement(buttonByText('Confirm clear'));
    assert.deepEqual(forgets.slice(1), [
      { id: FACT_A.id, expectedRev: FACT_A.rev },
      { id: FACT_B.id, expectedRev: FACT_B.rev },
    ]);
  } finally {
    await mounted.unmount();
  }
});
