import { randomUUID } from 'node:crypto';
import { CapyAgentError, isContractError } from '../contracts/errors.js';
import {
  MEMORY_MAX_TEXT_CHARS,
  type MemoryRecall,
  type MemoryScope,
  memoryPrivacyViolation,
} from '../contracts/memory.js';
import type { ModelPort } from '../contracts/model.js';
import type { LoopRunOptions } from '../core/loop/loop.js';
import { selectSkillForRun } from '../core/skill/runtime.js';
import { MemoryStore } from '../core/store/memory-store.js';
import { isErrnoCode } from '../core/trace/fs-utils.js';
import type { ChatContext } from './chat-context.js';
import {
  confirmKnowledge,
  knowledgeAlias,
  knowledgeClock,
  knowledgeRoot,
  safeKnowledgeText,
  workspaceOf,
} from './knowledge-scope.js';
import { skillCommand } from './knowledge-skill.js';
import { KnowledgeRefusal, knowledgeDigest } from './knowledge-trace.js';

export { recordChatKnowledgeRun } from './knowledge-scope.js';

type KnowledgePorts = { readonly model: (signal: AbortSignal) => Promise<ModelPort> };

function memoryScope(ctx: ChatContext): MemoryScope {
  const workspace = workspaceOf(ctx);
  return {
    userAlias: knowledgeAlias(ctx, workspace),
    workspaceRoots: [workspace],
    appIds: [],
    accountAliases: [],
  };
}

function inMemory<T>(ctx: ChatContext, read: (store: MemoryStore) => T): T {
  const store = new MemoryStore(knowledgeRoot(ctx));
  try {
    return read(store);
  } finally {
    store.close();
  }
}

export function chatMemory(ctx: ChatContext, goal: string): MemoryRecall {
  return inMemory(ctx, (store) => store.recall(memoryScope(ctx), goal));
}

// The legacy selector expects a profile reference for scoring. This describes
// its generic Work query only; it is not a game profile or part of the run request.
const WORK_RELEVANCE = {
  id: 'work',
  version: '1',
  contentHash: knowledgeDigest('cli-work-relevance/v1'),
};

export async function chatSkill(
  ctx: ChatContext,
  goal: string,
  runId: string,
): Promise<LoopRunOptions['skill']> {
  ctx.signal.throwIfAborted();
  const selected = await selectSkillForRun({
    dataRoot: ctx.dataRoot,
    runId,
    mode: 'work',
    clock: knowledgeClock,
    query: {
      gameProfileRef: WORK_RELEVANCE,
      taskGoalType: 'work',
      userGoalText: safeKnowledgeText(goal).slice(0, 4000),
      accountAlias: knowledgeAlias(ctx),
    },
  });
  ctx.signal.throwIfAborted();
  return selected.layer;
}

export async function knowledgeCommand(
  ctx: ChatContext,
  line: string,
  ports?: KnowledgePorts,
): Promise<boolean> {
  const match = /^\/(memory|skill)(?:\s+([\s\S]*))?$/u.exec(line.trim());
  if (match === null) return false;
  const tail = match[2]?.trim() ?? '';
  const split = tail.search(/\s/u);
  const command = split === -1 ? tail : tail.slice(0, split);
  const args = split === -1 ? '' : tail.slice(split).trim();
  try {
    if (match[1] === 'memory') await memoryCommand(ctx, command, args);
    else await skillCommand(ctx, command, args, ports?.model);
  } catch (error) {
    if (ctx.signal.aborted) ctx.print('操作已取消。');
    else if (error instanceof KnowledgeRefusal) ctx.print(error.message);
    else if (error instanceof CapyAgentError) ctx.print(`操作失败（${error.code}）。`);
    else if (error instanceof DOMException && error.name === 'TimeoutError')
      ctx.print('对照评估超时，未采纳结论。');
    else if (isErrnoCode(error, 'ENOENT')) ctx.print('未找到本会话的记录或指定证据文件。');
    else if (isContractError(error) || error instanceof SyntaxError)
      ctx.print('记录或证据格式无效，未继续操作。');
    else throw error;
  }
  return true;
}

async function memoryCommand(ctx: ChatContext, command: string, args: string): Promise<void> {
  const scope = memoryScope(ctx);
  if ((command === '' || command === 'list') && args === '') {
    const facts = inMemory(ctx, (store) => store.list(scope));
    if (facts.length === 0) ctx.print('当前工作区和会话没有记忆。');
    for (const fact of facts)
      ctx.print(`${safeKnowledgeText(fact.id)}  ${safeKnowledgeText(fact.text)}`);
    return;
  }
  if (command === 'save' && args !== '') {
    if (
      args.length > MEMORY_MAX_TEXT_CHARS ||
      memoryPrivacyViolation(args) !== undefined ||
      safeKnowledgeText(args) !== args
    ) {
      throw new KnowledgeRefusal(
        `请保存不含隐私、凭据或终端控制序列的纯文本（最多 ${MEMORY_MAX_TEXT_CHARS} 字符）。`,
      );
    }
    await confirmKnowledge(ctx, `把以下内容保存为本会话记忆？\n${args}`);
    if (knowledgeAlias(ctx) !== scope.userAlias)
      throw new KnowledgeRefusal('工作区已变化，请重新确认。');
    const id = `memory-${randomUUID()}`;
    inMemory(ctx, (store) =>
      store.remember(
        {
          id,
          rev: 1,
          scope,
          kind: 'preference',
          text: args,
          sourceRunId: 'cli-human-confirmed',
          evidenceHash: knowledgeDigest(args),
          status: 'confirmed',
        },
        0,
      ),
    );
    ctx.print(`已保存记忆 ${id}。`);
    return;
  }
  if (command === 'forget' && /^memory-[0-9a-f-]{36}$/u.test(args)) {
    const fact = inMemory(ctx, (store) => store.list(scope).find((entry) => entry.id === args));
    if (fact === undefined) throw new KnowledgeRefusal('本会话未找到该记忆。');
    await confirmKnowledge(
      ctx,
      `忘记 ${fact.id}（修订 ${fact.rev}）：${safeKnowledgeText(fact.text)}？`,
    );
    if (knowledgeAlias(ctx) !== scope.userAlias)
      throw new KnowledgeRefusal('工作区已变化，请重新确认。');
    inMemory(ctx, (store) => store.forget(fact.id, fact.rev));
    ctx.print(`已忘记 ${fact.id}。`);
    return;
  }
  ctx.print('用法：/memory list · /memory save <文本> · /memory forget <记忆ID>');
}
