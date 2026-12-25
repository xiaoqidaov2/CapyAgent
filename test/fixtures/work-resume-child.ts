import process from 'node:process';
import { createWorkPorts, runWorkComposition } from '../../src/cli/composition.js';
import type { RunEvent } from '../../src/contracts/run.js';
import type { EventSink } from '../../src/core/loop/ports.js';

/**
 * CLI-free work resume fixture (Issue #65): the real work composition, real
 * Trace/checkpoint stores and the real host layer, with a local model stub.
 * `crash` is a normal run the parent kills once the step-2 checkpoint is
 * durable, so the next process resumes from a committed point.
 */

const [, , mode, dataRoot, workspace, baseUrl, runId] = process.argv;

async function main(): Promise<void> {
  if (
    mode === undefined ||
    dataRoot === undefined ||
    workspace === undefined ||
    baseUrl === undefined ||
    runId === undefined
  ) {
    console.error(
      'usage: work-resume-child <crash|resume> <data-root> <workspace> <base-url> <run-id>',
    );
    process.exit(2);
  }

  const events: RunEvent[] = [];
  const sink: EventSink = {
    emit: (event) => {
      events.push(event);
    },
  };

  const created = await createWorkPorts({
    dataRoot,
    allowRoots: [workspace],
    allowedExecutables: [],
    model: { baseUrl, apiKey: 'stub-key' },
    events: sink,
    clock: { now: () => Date.now() },
    unattended: false,
    confirm: async () => true,
  });

  const outcome = await runWorkComposition({
    config: {
      dataRoot,
      workspaceRoot: workspace,
      allowedRoots: [workspace],
      goal: 'read the three files',
      sessionId: 'session-65',
      runId,
      modelProfileId: created.ports.model.profile.id,
      ...(mode === 'resume' ? { resume: true } : {}),
    },
    ports: created.ports,
    signal: new AbortController().signal,
  });

  console.log(
    JSON.stringify({
      mode,
      terminal: outcome.result.terminal,
      steps: outcome.result.steps,
      modelCalls: outcome.result.modelCalls,
      resumedFrom: outcome.result.resumedFrom ?? null,
      dispatched: events
        .filter((event) => event.type === 'action.dispatched')
        .map((event) => event.stepId),
      tracePath: outcome.tracePath,
    }),
  );
}

main().catch((error: unknown) => {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
  console.log(
    JSON.stringify({
      event: 'error',
      code: code ?? null,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
