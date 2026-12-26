import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import type { ToolName } from '../../contracts/model.js';
import type { LedgerDiff, LedgerValue, StateLedger } from '../../contracts/run.js';
import {
  DEFAULT_NO_PROGRESS_WINDOW_STEPS,
  MAX_NO_PROGRESS_WINDOW_STEPS,
  MIN_NO_PROGRESS_WINDOW_STEPS,
} from '../../contracts/workflow.js';

/**
 * No-progress detection (TRD §4.5, §5.4; PRD §5.1, LY-22).
 *
 * Only `progressFields` prove progress. `waitFor`, loading waits, interrupted
 * steps and guard-rejected rounds are not counted (`counts: false`); changes to
 * any other ledger field never reset the window. Four runtime diagnoses are
 * reported separately: a declared field that never changes, changes outside the
 * declared set, a diff whose value is identical, and oscillation (A → B → A).
 *
 * The detector never decides the run's fate; it returns a verdict and the loop
 * applies the TRD boundary (rerun stops, exploration forces one strategy change).
 */

export type NoProgressReason =
  | 'empty_ledger_diff'
  | 'declared_but_unchanged'
  | 'changed_outside_progress_fields'
  | 'value_unchanged'
  | 'oscillation'
  | 'window_without_progress'
  | 'repeated_action';

export type NoProgressOptions = {
  /** Ledger fields that prove progress. Empty means any changed field proves it. */
  progressFields?: readonly string[];
  /** Consecutive counted steps without progress; default 5, range 3–20. */
  windowSteps?: number;
  /** Same action repeated this many times without progress; default 3. */
  repeatedActionThreshold?: number;
};

export type NoProgressSample = {
  stepId: string;
  actionKind: ToolName;
  /** Stable digest of the action; repeated identical digests form a streak. */
  actionDigest: string;
  ledgerDiff: readonly LedgerDiff[];
  /** False for waits, loading, interrupted and guard-rejected rounds. */
  counts: boolean;
};

export type NoProgressEvidence = {
  reason: NoProgressReason;
  windowStepCount: number;
  repeatedActionCount: number;
  progressFieldsSnapshot: Record<string, LedgerValue>;
};

export type NoProgressVerdict =
  | {
      detected: false;
      windowStepCount: number;
      repeatedActionCount: number;
      /** Cumulative evidence-backed no-progress detections for tier policy. */
      evidenceCount: number;
    }
  | {
      detected: true;
      reason: NoProgressReason;
      windowStepCount: number;
      repeatedActionCount: number;
      progressFieldsSnapshot: Record<string, LedgerValue>;
      /** Cumulative evidence-backed no-progress detections for tier policy. */
      evidenceCount: number;
    };

/** Stable comparison key for JSON ledger values. */
function valueKey(value: LedgerValue): string {
  return JSON.stringify(value);
}

function isChanged(diff: LedgerDiff): boolean {
  return valueKey(diff.before) !== valueKey(diff.after);
}

export class NoProgressDetector {
  readonly progressFields: readonly string[];
  readonly windowSteps: number;
  readonly repeatedActionThreshold: number;

  private windowStepCount = 0;
  private streakDigest: string | undefined;
  private repeatedActionCount = 0;
  private sawOscillation = false;
  /** Last three distinct values per field, used to recognise A → B → A. */
  private readonly valueHistory = new Map<string, string[]>();
  /**
   * Evidence-backed detections survive a strategy reset: tier policy needs
   * "two evidenced no-progress events" across attempts, not two in one window.
   */
  private readonly evidenceLog: NoProgressEvidence[] = [];

  constructor(options: NoProgressOptions = {}) {
    const windowSteps = options.windowSteps ?? DEFAULT_NO_PROGRESS_WINDOW_STEPS;
    if (
      !Number.isInteger(windowSteps) ||
      windowSteps < MIN_NO_PROGRESS_WINDOW_STEPS ||
      windowSteps > MAX_NO_PROGRESS_WINDOW_STEPS
    ) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `noProgressWindowSteps must be an integer in ${MIN_NO_PROGRESS_WINDOW_STEPS}–${MAX_NO_PROGRESS_WINDOW_STEPS}, got ${windowSteps}`,
        { detail: 'progress_config_invalid' },
      );
    }
    const threshold = options.repeatedActionThreshold ?? 3;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `repeatedActionThreshold must be a positive integer, got ${threshold}`,
        { detail: 'progress_config_invalid' },
      );
    }
    this.progressFields = [...new Set(options.progressFields ?? [])];
    this.windowSteps = windowSteps;
    this.repeatedActionThreshold = threshold;
  }

  /** Called after the caller forced a strategy change. */
  reset(): void {
    this.windowStepCount = 0;
    this.streakDigest = undefined;
    this.repeatedActionCount = 0;
    this.sawOscillation = false;
    this.valueHistory.clear();
  }

  get evidenceCount(): number {
    return this.evidenceLog.length;
  }

  get evidence(): readonly NoProgressEvidence[] {
    return [...this.evidenceLog];
  }

  /** Clear the tier-escalation evidence history (not the current window). */
  clearEvidence(): void {
    this.evidenceLog.length = 0;
  }

  observe(sample: NoProgressSample, ledger: StateLedger): NoProgressVerdict {
    if (!sample.counts) {
      // Waits and interrupted rounds neither add to the window nor extend a
      // repeated-action streak: they carry no progress evidence either way.
      this.streakDigest = undefined;
      this.repeatedActionCount = 0;
      return this.idleVerdict();
    }

    const tracked = new Set(this.progressFields);
    let progressed = false;
    this.sawOscillation = false;

    for (const diff of sample.ledgerDiff) {
      const trackedField = this.progressFields.length === 0 || tracked.has(diff.field);
      if (!trackedField) continue;
      if (!isChanged(diff)) continue;
      if (this.isOscillation(diff.field, diff.after)) {
        this.sawOscillation = true;
      } else {
        progressed = true;
      }
    }

    for (const diff of sample.ledgerDiff) {
      this.remember(diff.field, diff.after);
    }

    if (progressed) {
      this.windowStepCount = 0;
      this.streakDigest = undefined;
      this.repeatedActionCount = 0;
      return this.idleVerdict();
    }

    this.windowStepCount += 1;
    if (sample.actionDigest === this.streakDigest) {
      this.repeatedActionCount += 1;
    } else {
      this.streakDigest = sample.actionDigest;
      this.repeatedActionCount = 1;
    }

    if (this.repeatedActionCount >= this.repeatedActionThreshold) {
      return this.detected('repeated_action', ledger);
    }
    if (this.windowStepCount >= this.windowSteps) {
      return this.detected(this.classify(sample), ledger);
    }
    return this.idleVerdict();
  }

  private classify(sample: NoProgressSample): NoProgressReason {
    const tracked = new Set(this.progressFields);
    if (this.progressFields.length === 0) {
      return sample.ledgerDiff.length === 0 ? 'empty_ledger_diff' : 'window_without_progress';
    }
    const trackedDiffs = sample.ledgerDiff.filter((diff) => tracked.has(diff.field));
    if (trackedDiffs.length === 0) {
      return sample.ledgerDiff.length === 0
        ? 'declared_but_unchanged'
        : 'changed_outside_progress_fields';
    }
    const changed = trackedDiffs.filter(isChanged);
    if (changed.length === 0) return 'value_unchanged';
    if (this.sawOscillation) return 'oscillation';
    return 'window_without_progress';
  }

  private isOscillation(field: string, next: LedgerValue): boolean {
    const history = this.valueHistory.get(field) ?? [];
    if (history.length < 2) return false;
    // `history` ends with the value observed one step ago; the value before it
    // is the state this change would return to.
    return history[history.length - 2] === valueKey(next);
  }

  private remember(field: string, value: LedgerValue): void {
    const key = valueKey(value);
    const history = this.valueHistory.get(field) ?? [];
    if (history[history.length - 1] === key) return;
    history.push(key);
    if (history.length > 3) history.shift();
    this.valueHistory.set(field, history);
  }

  private snapshot(ledger: StateLedger): Record<string, LedgerValue> {
    const fields =
      this.progressFields.length > 0
        ? this.progressFields
        : Object.keys(ledger.entries).sort((a, b) => a.localeCompare(b));
    const snapshot: Record<string, LedgerValue> = {};
    for (const field of fields) {
      snapshot[field] = ledger.entries[field]?.value ?? null;
    }
    return snapshot;
  }

  private idleVerdict(): NoProgressVerdict {
    return {
      detected: false,
      windowStepCount: this.windowStepCount,
      repeatedActionCount: this.repeatedActionCount,
      evidenceCount: this.evidenceLog.length,
    };
  }

  private detected(reason: NoProgressReason, ledger: StateLedger): NoProgressVerdict {
    const evidence: NoProgressEvidence = {
      reason,
      windowStepCount: this.windowStepCount,
      repeatedActionCount: this.repeatedActionCount,
      progressFieldsSnapshot: this.snapshot(ledger),
    };
    this.evidenceLog.push(evidence);
    if (this.evidenceLog.length > 50) this.evidenceLog.shift();
    return {
      detected: true,
      ...evidence,
      evidenceCount: this.evidenceLog.length,
    };
  }
}
