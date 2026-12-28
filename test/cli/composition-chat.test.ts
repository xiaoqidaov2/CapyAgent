import assert from 'node:assert/strict';
import test from 'node:test';
import { unverifiedCompletionNote } from '../../src/cli/composition-chat.js';

// A plain chat reply ends as done with no declared assertions, which the
// loop marks unverified_work_completion. That marker is bookkeeping, not
// something to hang on every conversational answer.
test('plain reply gets no unverified-completion tail', () => {
  assert.equal(unverifiedCompletionNote('unverified_work_completion', false), '');
});

test('side-effecting work without assertions gets a plain-language reminder', () => {
  const note = unverifiedCompletionNote('unverified_work_completion', true);
  assert.match(note, /未经验证/);
  assert.doesNotMatch(note, /终态断言/);
});

test('other endings never get the reminder', () => {
  assert.equal(unverifiedCompletionNote(undefined, true), '');
  assert.equal(unverifiedCompletionNote('some other reason', true), '');
  assert.equal(unverifiedCompletionNote(undefined, false), '');
});
