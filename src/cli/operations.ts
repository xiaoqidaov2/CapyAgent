import { randomUUID } from 'node:crypto';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import type { ChatContext } from './chat-context.js';
import {
  artifactId,
  commandOptions,
  commandWords,
  noticeLabel,
  usage,
} from './operations-common.js';
import {
  assertUnattendedWorkflow,
  currentWorkflow,
  type OperationsExecute,
  type OperationsExecution,
  operationParams,
  operationTarget,
  prepareTraceExecution,
} from './operations-replay.js';
import { scheduleCommand } from './operations-schedule.js';
import {
  showActivity,
  showAssets,
  showCandidates,
  showLogs,
  showTrace,
} from './operations-views.js';

export type { OperationsExecute, OperationsExecution } from './operations-replay.js';

const commands = {
  '/logs': true,
  '/replay': true,
  '/evidence': true,
  '/candidates': true,
  '/assets': true,
  '/activity': true,
  '/rerun': true,
  '/schedule': true,
};
const rerunUsage = '/rerun trace|workflow <ID> --target <绝对路径> [--params <JSON>]';

async function rerun(
  ctx: ChatContext,
  words: readonly string[],
  execute: OperationsExecute | undefined,
): Promise<void> {
  const [kind, id, ...args] = words;
  if (id === undefined || (kind !== 'trace' && kind !== 'workflow')) usage(rerunUsage);
  const options = commandOptions(
    args,
    kind === 'trace' ? ['--target'] : ['--target', '--params'],
    rerunUsage,
  );
  const rawTarget = options.get('--target');
  if (rawTarget === undefined) usage(rerunUsage);
  const target = operationTarget(rawTarget);
  if (execute === undefined)
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, '此入口没有连接 Linux 复演运行时');
  ctx.signal.throwIfAborted();
  const runId = `rerun-${randomUUID()}`;
  const request: OperationsExecution =
    kind === 'trace'
      ? await prepareTraceExecution(ctx.dataRoot, id, target, runId)
      : {
          kind,
          ...(await currentWorkflow(
            ctx.dataRoot,
            id,
            target,
            operationParams(options.get('--params')),
          )),
          target,
          runId,
          unattended: !ctx.interactive,
        };
  if (request.kind === 'workflow' && request.unattended) assertUnattendedWorkflow(request.workflow);
  const result = await execute(ctx, request);
  ctx.print(
    `复演 ${runId} · ${result.terminal} · ${result.steps} 步${result.errorCode === undefined ? '' : ` · ${noticeLabel(result.errorCode)}`}`,
  );
  if (result.terminal === 'Done') ctx.print('已通过目标断言。');
  if (result.pendingSideEffects.length !== 0)
    ctx.print(`有 ${result.pendingSideEffects.length} 项未对账副作用；核对前不要重新执行。`);
  if (result.terminal !== 'Done') {
    throw new CapyAgentError(
      result.errorCode ??
        (result.terminal === 'Aborted' ? ERROR.DEVICE_CANCELLED : ERROR.WORKFLOW_ASSERTION_FAILED),
      `复演未完成：${result.terminal}`,
    );
  }
}

export async function operationsCommand(
  ctx: ChatContext,
  line: string,
  execute?: OperationsExecute,
): Promise<boolean> {
  const command = line.trimStart().split(/\s/u, 1)[0] ?? '';
  if (!Object.hasOwn(commands, command)) return false;
  const words = commandWords(line.trimStart().slice(command.length));
  const [id, extra] = words;
  switch (command) {
    case '/logs':
      await showLogs(ctx, words);
      break;
    case '/replay':
    case '/evidence':
      if (id === undefined || extra !== undefined) usage(`${command} <run 或 Trace ID>`);
      await showTrace(ctx, artifactId(id), command === '/evidence');
      break;
    case '/candidates':
    case '/assets':
      if (extra !== undefined) usage(`${command} [ID]`);
      if (id !== undefined) artifactId(id);
      if (command === '/candidates') await showCandidates(ctx, id);
      else await showAssets(ctx, id);
      break;
    case '/activity':
      if (id !== undefined) usage('/activity');
      await showActivity(ctx);
      break;
    case '/rerun':
      await rerun(ctx, words, execute);
      break;
    case '/schedule':
      await scheduleCommand(ctx, words, execute);
      break;
  }
  return true;
}
