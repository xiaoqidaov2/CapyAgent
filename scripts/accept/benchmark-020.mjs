#!/usr/bin/env node
/**
 * T29 benchmark reducer: reads raw JSONL rows and writes a summary JSON.
 *
 * Each JSONL row records at least: task, strategy, success (or assertionPassed),
 * durationMs, steps, attempts, usage (input/output/cacheRead/cacheWrite tokens),
 * cost/amount with billingSource, manualIntervention, recovery, rollback.
 * Unknown/missing numeric fields stay unknown; the reducer never invents costs
 * or claims savings without both baseline and learning samples.
 *
 * Usage: node scripts/accept/benchmark-020.mjs --input <jsonl> --out <json>
 * Exit codes: 0 ok, 1 invalid input, 2 usage/IO error.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function parseArgs(argv) {
  const options = { input: undefined, out: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--input' || arg === '--out') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || value.startsWith('--')) return { error: `${arg} needs a value` };
      options[arg.slice(2)] = value;
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }
  if (options.input === undefined) return { error: '--input <jsonl> is required' };
  if (options.out === undefined) return { error: '--out <json> is required' };
  return options;
}

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

function numberOrUndefined(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = sorted[lower] ?? 0;
  const upperValue = sorted[upper] ?? lowerValue;
  const value = lowerValue + (upperValue - lowerValue) * (position - lower);
  return Math.round(value * 100) / 100;
}

function stats(values) {
  const sorted = values.filter((value) => typeof value === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, p50: null, p95: null, max: null };
  return {
    count: sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}

function usageOf(row) {
  const usage = isRecord(row.usage) ? row.usage : {};
  const pick = (...names) => {
    for (const name of names) {
      if (typeof row[name] === 'number') return row[name];
      if (typeof usage[name] === 'number') return usage[name];
    }
    return undefined;
  };
  return {
    inputTokens: pick('inputTokens', 'input_tokens', 'promptTokens'),
    outputTokens: pick('outputTokens', 'output_tokens', 'completionTokens'),
    cacheReadTokens: pick('cacheReadTokens', 'cacheRead', 'cache_read_input_tokens'),
    cacheWriteTokens: pick('cacheWriteTokens', 'cacheWrite', 'cache_creation_input_tokens'),
  };
}

function successOf(row) {
  if (typeof row.success === 'boolean') return row.success;
  if (typeof row.assertionPassed === 'boolean') return row.assertionPassed;
  if (typeof row.resultAssertion === 'boolean') return row.resultAssertion;
  if (typeof row.resultAssertion === 'string')
    return /^(pass|passed|ok|true)$/i.test(row.resultAssertion);
  if (typeof row.status === 'string') return /^(pass|passed|done|ok|success)$/i.test(row.status);
  return false;
}

function groupKey(row) {
  return `${String(row.task ?? 'unknown')}::${String(row.strategy ?? 'unknown')}`;
}

function summarize(rows) {
  let successCount = 0;
  const durations = [];
  const steps = [];
  let attemptsTotal = 0;
  let retries = 0;
  let manualSamples = 0;
  let upgrades = 0;
  let recovered = 0;
  let rollbacks = 0;
  const failures = {};
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    samples: 0,
  };
  const billing = { known: 0, unknown: 0, total: 0, currencies: {} };
  const groups = new Map();

  for (const row of rows) {
    const ok = successOf(row);
    if (ok) successCount += 1;
    const duration = numberOrUndefined(row.durationMs) ?? numberOrUndefined(row.latencyMs);
    if (duration !== undefined) durations.push(duration);
    const step = numberOrUndefined(row.steps);
    if (step !== undefined) steps.push(step);
    const attempts = numberOrUndefined(row.attempts);
    if (attempts !== undefined) {
      attemptsTotal += attempts;
      retries += Math.max(0, attempts - 1);
    }
    if (row.manualIntervention === true || (numberOrUndefined(row.manualIntervention) ?? 0) > 0) {
      manualSamples += 1;
    }
    const upgrade = numberOrUndefined(row.upgrades);
    if (upgrade !== undefined) upgrades += upgrade;
    else if (row.upgraded === true) upgrades += 1;
    if (
      row.recovery === true ||
      (typeof row.recovery === 'string' && row.recovery.length > 0 && row.recovery !== 'none')
    ) {
      recovered += 1;
    }
    if (
      row.rollback === true ||
      (typeof row.rollback === 'string' && row.rollback.length > 0 && row.rollback !== 'none')
    ) {
      rollbacks += 1;
    }
    const u = usageOf(row);
    if (
      [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens].some(
        (v) => typeof v === 'number',
      )
    ) {
      tokens.samples += 1;
      tokens.inputTokens += u.inputTokens ?? 0;
      tokens.outputTokens += u.outputTokens ?? 0;
      tokens.cacheReadTokens += u.cacheReadTokens ?? 0;
      tokens.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    }
    const cost = numberOrUndefined(row.cost) ?? numberOrUndefined(row.amount);
    const source = typeof row.billingSource === 'string' ? row.billingSource : undefined;
    const currency = typeof row.currency === 'string' ? row.currency : 'USD';
    if (cost !== undefined && source !== undefined && source !== 'unknown') {
      billing.known += 1;
      billing.total = Math.round((billing.total + cost) * 1e6) / 1e6;
      billing.currencies[currency] =
        Math.round(((billing.currencies[currency] ?? 0) + cost) * 1e6) / 1e6;
    } else {
      billing.unknown += 1;
    }
    if (!ok) {
      const failureKey = `${String(row.scenario ?? 'unknown')}/${String(row.strategy ?? 'unknown')}/${String(row.errorCode ?? row.terminal ?? row.failureReason ?? 'unclassified')}`;
      failures[failureKey] = (failures[failureKey] ?? 0) + 1;
    }
    const key = groupKey(row);
    const group = groups.get(key) ?? {
      task: String(row.task ?? 'unknown'),
      strategy: String(row.strategy ?? 'unknown'),
      rows: [],
    };
    group.rows.push(row);
    groups.set(key, group);
  }

  const groupSummaries = [...groups.values()]
    .sort((left, right) =>
      `${left.task}/${left.strategy}`.localeCompare(`${right.task}/${right.strategy}`),
    )
    .map((group) => {
      const ok = group.rows.filter(successOf).length;
      const groupTokens = group.rows.reduce((sum, row) => {
        const u = usageOf(row);
        return (
          sum +
          (u.inputTokens ?? 0) +
          (u.outputTokens ?? 0) +
          (u.cacheReadTokens ?? 0) +
          (u.cacheWriteTokens ?? 0)
        );
      }, 0);
      return {
        task: group.task,
        strategy: group.strategy,
        samples: group.rows.length,
        successRate: Math.round((ok / group.rows.length) * 1e4) / 1e4,
        durationMs: stats(
          group.rows
            .map((row) => numberOrUndefined(row.durationMs) ?? numberOrUndefined(row.latencyMs))
            .filter((v) => typeof v === 'number'),
        ),
        totalTokens: groupTokens,
      };
    });

  return {
    samples: rows.length,
    success: {
      count: successCount,
      rate: rows.length === 0 ? null : Math.round((successCount / rows.length) * 1e4) / 1e4,
    },
    durationMs: stats(durations),
    steps: stats(steps),
    attempts: { total: attemptsTotal, retries },
    manualIntervention: {
      samples: manualSamples,
      rate: rows.length === 0 ? null : Math.round((manualSamples / rows.length) * 1e4) / 1e4,
    },
    upgrades,
    tokens,
    billing,
    recovery: { recovered, rollbacks },
    failures,
    groups: groupSummaries,
  };
}

function netSaving(summary) {
  const baselineRows = summary.groups.filter((group) => /baseline|disable/i.test(group.strategy));
  const learningRows = summary.groups.filter((group) =>
    /learn|skill|evol|workflow/i.test(group.strategy),
  );
  const baselineTokens = baselineRows.reduce((sum, group) => sum + group.totalTokens, 0);
  const learningTokens = learningRows.reduce((sum, group) => sum + group.totalTokens, 0);
  const baselineSuccess = baselineRows.reduce(
    (sum, group) => sum + group.samples * group.successRate,
    0,
  );
  const learningSuccess = learningRows.reduce(
    (sum, group) => sum + group.samples * group.successRate,
    0,
  );
  const baselineSamples = baselineRows.reduce((sum, group) => sum + group.samples, 0);
  const learningSamples = learningRows.reduce((sum, group) => sum + group.samples, 0);
  if (baselineTokens <= 0 || baselineSamples === 0 || learningSamples === 0) {
    return { applicable: false, reason: 'baseline and learning groups are both required' };
  }
  if (learningSuccess < baselineSuccess) {
    return { applicable: false, reason: 'learning success rate is lower than baseline' };
  }
  return {
    applicable: true,
    baselineTokens,
    learningTokens,
    netSavingRate: Math.round((1 - learningTokens / baselineTokens) * 1e4) / 1e4,
  };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help === true) {
    console.log('usage: node scripts/accept/benchmark-020.mjs --input <jsonl> --out <json>');
    return 0;
  }
  if (parsed.error !== undefined) {
    console.error(`[benchmark-020] ${parsed.error}`);
    return 2;
  }
  const inputPath = path.resolve(parsed.input);
  const outputPath = path.resolve(parsed.out);
  if (!existsSync(inputPath)) {
    console.error(`[benchmark-020] input not found: ${inputPath}`);
    return 2;
  }
  let text;
  try {
    text = readFileSync(inputPath, 'utf8');
  } catch (error) {
    console.error(`[benchmark-020] cannot read input: ${error.message}`);
    return 2;
  }
  const rows = [];
  const lineNumbers = text.split(/\r?\n/);
  for (let index = 0; index < lineNumbers.length; index += 1) {
    const line = lineNumbers[index];
    if (line === undefined || line.trim().length === 0) continue;
    try {
      const parsedLine = JSON.parse(line);
      if (!isRecord(parsedLine)) throw new Error('row must be a JSON object');
      rows.push(parsedLine);
    } catch (error) {
      console.error(`[benchmark-020] invalid JSONL at line ${index + 1}: ${error.message}`);
      return 1;
    }
  }
  const summary = summarize(rows);
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    input: path.basename(inputPath),
    ...summary,
    learning: netSaving(summary),
  };
  try {
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.error(`[benchmark-020] cannot write output: ${error.message}`);
    return 2;
  }
  console.log(
    `[benchmark-020] samples=${report.samples} successRate=${report.success.rate} p50=${report.durationMs.p50}ms p95=${report.durationMs.p95}ms manual=${report.manualIntervention.samples} -> ${outputPath}`,
  );
  return 0;
}

process.exitCode = main();
