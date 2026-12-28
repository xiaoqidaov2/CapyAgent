import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveDefaultDataRoot } from '../app/migrate-data.js';
import { listStoredSessions } from '../app/restore-session.js';
import { CapyAgentError } from '../contracts/errors.js';
import { LoopControl } from '../core/loop/control.js';
import type { ChatContext } from './chat-context.js';
import { chatSession, runChatTurn, safeText, savedWorkers, showUsage } from './composition-chat.js';
import { desktopCommand, linuxDesktopDiagnostics } from './composition-desktop.js';
import { chatConfig, createChatModel, modelCommand } from './composition-model.js';
import { executeOperation } from './composition-operations.js';
import { portalCommand } from './composition-portal.js';
import { knowledgeCommand } from './knowledge.js';
import { operationsCommand } from './operations.js';
import {
  createChatAuthorization,
  createChatPlanSession,
  permissionsCommand,
} from './permissions.js';
import { createChatPlugins } from './plugins.js';
import { createTerminal } from './terminal.js';

const commands = {
  '/help': '显示命令；Tab 补全，上下键历史，Ctrl+C/Esc 中断',
  '/new': '开始新会话（不清除已保存记录）',
  '/sessions': '工作与桌面会话列表',
  '/resume': '<工作会话> 载入历史后继续',
  '/recover': '<运行> 安全续跑中断轮，不重复已提交的工具',
  '/agents': '本轮子代理或持久化父子状态',
  '/cancel': '<子代理> 取消子任务',
  '/pause': '下个边界暂停',
  '/continue': '继续运行',
  '/correct': '<内容> 纠正下一步',
  '/stop': '中止本轮',
  '/model': '固定模型或自动选择',
  '/models': '发现与列出模型',
  '/image': '<路径> 下轮附加图片；clear 取消全部',
  '/usage': '本会话请求、token、费用与待对账',
  '/permissions': '权限模式与精确规则',
  '/plan': 'start <目标> 只读调查，修订、确认后执行',
  '/memory': '查看、确认与遗忘',
  '/skill': '已发布技能与候选评估、审查、发布、回退',
  '/mcp': '管理 MCP（本次会话显式启用）',
  '/plugin': '管理插件和披露',
  '/logs': '<运行> 日志',
  '/replay': '<运行> 只读回放',
  '/rerun': '有授权的实际复演',
  '/activity': '活动',
  '/candidates': '候选',
  '/schedule': '定时任务',
  '/evidence': '<运行> 查看证据',
  '/assets': '[ID] 查看资产版本',
  '/desktop': '显示和窗口能力',
  '/portal': 'Wayland 授权截图或单次指针移动',
  '/record': '<窗口> 授权录制',
  '/doctor': '工作区、配置及图形能力诊断',
  '/exit': '退出',
};
const help = [
  'CapyAgent · Linux 终端工作台',
  'capyagent chat [--workspace 目录] [--data-root 目录] [--resume 会话] [--recover 运行] [--image 图片] [--allow-executable 绝对路径] [--allow-shell] [任务]',
  'capyagent -p "任务" 或 printf "任务" | capyagent chat（无交互时 shell/写操作默认拒绝；--allow-shell 显式放行本轮 shell，仍受 observe/硬拒绝约束）',
  '模型沿用 capyagent settings；list / import / export / compile / review 等资产子命令保留。',
  ...Object.entries(commands).map(([name, text]) => `${name}  ${text}`),
].join('\n');

async function readGoal() {
  process.stdin.setEncoding('utf8');
  let result = '';
  for await (const chunk of process.stdin) {
    result += chunk;
    if (result.length > 1024 * 1024) throw new Error('管道任务过长，最多 1 MiB 文本');
  }
  return result.trim();
}

export async function runChat(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      print: { type: 'boolean', short: 'p' },
      workspace: { type: 'string' },
      'data-root': { type: 'string' },
      resume: { type: 'string' },
      recover: { type: 'string' },
      image: { type: 'string', multiple: true },
      'allow-executable': { type: 'string', multiple: true },
      'allow-shell': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(help);
    return 0;
  }
  const interactive = !values.print && !!process.stdin.isTTY && !!process.stdout.isTTY;
  if (values.recover && (!values.resume || positionals.length || values.image?.length))
    throw new Error('--recover 须指定 --resume 会话，不能附加新任务或图片');
  const workspaceRoot = await realpath(values.workspace ?? process.cwd());
  const dataRoot = resolveDefaultDataRoot(
    values['data-root'] ? { explicitRoot: values['data-root'] } : {},
  );
  const executables = await Promise.all(
    (values['allow-executable'] ?? []).map((path) => realpath(path)),
  );
  const input = values.recover
    ? `/recover ${values.recover}`
    : positionals.join(' ').trim() || (!process.stdin.isTTY ? await readGoal() : '');
  const shell = interactive && !input;
  if (!shell && !input) throw new Error('请给出任务或使用 capyagent chat --help');
  let sessionId = values.resume ?? `chat-${randomUUID()}`;
  const images: string[] = [];
  const workers = new Map<string, string>();
  const plugins = createChatPlugins();
  const done = Promise.withResolvers<void>();
  let control = new LoopControl();
  let cancel = new AbortController();
  let running: Promise<number> | undefined;
  let closing = false;
  let lastModel = '未选择';
  const stop = () => {
    cancel.abort();
    control.resume();
  };
  const close = () => {
    closing = true;
    stop();
    done.resolve();
  };
  const interrupt = () => {
    if (running) stop();
    else close();
  };
  const terminal = createTerminal({
    interactive,
    commands: Object.keys(commands),
    onClose: close,
    onInterrupt: interrupt,
    onLine: submit,
  });
  const { print, status, choose, stream } = terminal;
  const context = (): ChatContext => ({
    dataRoot,
    sessionId,
    workspaceRoot,
    interactive,
    signal: cancel.signal,
    print,
    confirm: (message, signal) => terminal.confirm(message, signal ?? cancel.signal),
  });
  const clock = { now: Date.now };
  const plan = createChatPlanSession({
    clock,
    choose,
    allowShell: values['allow-shell'] === true,
    snapshot: chatConfig,
    run: async (args) => {
      workers.clear();
      return runChatTurn({
        ...args,
        control,
        executables,
        workers,
        plugins,
        status,
        stream,
        images: [],
      });
    },
  });
  const refresh = async () => {
    const config = await chatConfig(context());
    lastModel = config.modelId || config.selection;
    status(
      `${lastModel} · ${config.permissionMode} · ${sessionId}${images.length ? ` · ${images.length} 张图` : ''}`,
    );
  };
  async function restore(id: string) {
    const session = await chatSession({ ...context(), sessionId: id });
    await plan.reset();
    await plugins.reset();
    sessionId = id;
    workers.clear();
    images.length = 0;
    print(`继续 ${id} · ${safeText(session.title)}`);
    for (const item of session.items.slice(-6))
      print(
        safeText(
          item.kind === 'agent_conclusion' ? `答复 [${item.terminal}] ${item.summary}` : item.text,
        ),
      );
    const last = session.runs.at(-1);
    if (last && !last.terminal) print(`上轮中断：/recover ${last.runId}`);
  }
  function runningCommand(command: string, arg: string) {
    switch (command) {
      case '/pause':
        control.pause();
        print('将在安全边界暂停');
        break;
      case '/continue':
        control.resume();
        print('已请求继续');
        break;
      case '/correct':
        if (!arg) throw new Error('/correct <纠正内容>');
        control.correct({ text: safeText(arg), applyAt: 'nextDecision' });
        print('纠正将在下一次决策时生效');
        break;
      case '/stop':
        stop();
        break;
      case '/cancel':
        if (!workers.has(arg)) throw new Error('本轮没有该子代理');
        control.cancelWorker(arg);
        print(`已提交取消 ${arg}`);
        break;
      case '/agents':
        print([...workers.values()].join('\n') || '本轮暂无子代理');
        break;
      case '/mcp':
      case '/plugin':
        if (!/^disable\s+\S+$/u.test(arg)) throw new Error('运行中仅允许停用插件或 MCP');
        void plugins.command(context(), `${command} ${arg}`).catch(report);
        break;
      case '/help':
        print(help);
        break;
      default:
        print('正在运行：/pause /continue /correct /agents /cancel /stop；不排队执行新输入。');
    }
  }
  async function handle(line: string) {
    const ctx = context();
    const name = line.split(/\s/, 1)[0] ?? '';
    const arg = line.slice(name.length).trim();
    if (name === '/help') print(help);
    else if (name === '/exit' || name === '/quit') close();
    else if (name === '/sessions') {
      const rows = await listStoredSessions({ dataRoot });
      print(
        rows
          .map(
            (row) =>
              `${row.source === 'work' ? '工作' : '桌面·只读'} ${row.sessionId} · ${safeText(row.title ?? '')} · ${row.updatedAt ?? ''}`,
          )
          .join('\n') || '没有已保存的会话',
      );
    } else if (name === '/resume') await restore(arg);
    else if (name === '/new') {
      await plan.reset();
      await plugins.reset();
      sessionId = `chat-${randomUUID()}`;
      images.length = 0;
      workers.clear();
      print(`新会话 ${sessionId}`);
    } else if (name === '/image') {
      if (!arg) throw new Error('/image <路径> 或 /image clear');
      if (arg === 'clear') images.length = 0;
      else images.push(await realpath(resolve(workspaceRoot, arg)));
      print(`下轮将发送 ${images.length} 张图片给当前模型；/image clear 可取消`);
    } else if (name === '/doctor') {
      const cfg = await chatConfig(ctx);
      print(
        `Linux ${process.arch} · Node ${process.version}\n工作区 ${workspaceRoot}\n数据 ${dataRoot}\n模型 ${cfg.modelId || cfg.selection} · ${cfg.permissionMode} · 版本 ${cfg.rev}（未发起模型请求）`,
      );
      for (const item of await linuxDesktopDiagnostics(ctx.signal)) print(item);
    } else if (name === '/agents') print((await savedWorkers(ctx)).join('\n') || '没有子代理记录');
    else if (name === '/usage') await showUsage(ctx);
    else if (line.startsWith('/') && name !== '/recover') {
      if (
        !(await modelCommand(ctx, line)) &&
        !(await permissionsCommand(ctx, line)) &&
        !(await plan.command(ctx, line)) &&
        !(await plugins.command(ctx, line)) &&
        !(await knowledgeCommand(ctx, line, {
          model: async (signal) =>
            createChatModel({
              ctx: { ...ctx, signal },
              config: await chatConfig(ctx),
              images: [],
              stream,
              frameBytes: async () => undefined,
            }),
        })) &&
        !(await operationsCommand(ctx, line, executeOperation)) &&
        !(await desktopCommand(ctx, line)) &&
        !(await portalCommand(ctx, line))
      )
        throw new Error(`未知命令 ${name}，输入 /help 查看`);
    } else {
      if (name === '/recover' && (!arg || images.length))
        throw new Error('请使用 /recover <运行>；不能附带新图片');
      const config = await chatConfig(ctx);
      const authorization = await createChatAuthorization(ctx, config, clock, {
        choose,
        stop,
        allowShell: values['allow-shell'] === true,
      });
      workers.clear();
      try {
        const outcome = await runChatTurn({
          ctx,
          goal: line,
          config,
          authorization,
          control,
          workers,
          executables,
          plugins,
          status,
          stream,
          images: images.splice(0),
          ...(name === '/recover' ? { recover: arg } : {}),
        });
        if (!outcome.ok) return 1;
      } finally {
        authorization.service.close();
      }
    }
    return 0;
  }
  function report(error: unknown) {
    const label = error instanceof CapyAgentError ? `${error.code} · ` : '';
    print(
      cancel.signal.aborted
        ? '本轮已停止'
        : `错误：${label}${safeText(error instanceof Error ? error.message : '操作失败')}`,
    );
    return 1;
  }
  function submit(value: string) {
    const line = value.trim();
    if (!line || closing) return;
    if (running) {
      const name = line.split(/\s/, 1)[0] ?? '';
      try {
        runningCommand(name, line.slice(name.length).trim());
      } catch (error) {
        report(error);
      }
      return;
    }
    cancel = new AbortController();
    control = new LoopControl();
    if (shell) status('处理中');
    running = handle(line)
      .catch(report)
      .finally(async () => {
        if (shell && !closing) await refresh().catch(report);
        running = undefined;
      });
  }
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', close);
  process.on('SIGHUP', close);
  try {
    if (values.resume) await restore(values.resume);
    for (const path of values.image ?? []) images.push(resolve(workspaceRoot, path));
    if (!shell) {
      submit(input);
      return (await running) ?? 1;
    }
    print(
      'CapyAgent · Linux 终端工作台\n直接输入任务，或 /help 查看命令。Ctrl+C 停止，Ctrl+D 退出。',
    );
    await refresh().catch(report);
    await done.promise;
    await running;
    return 0;
  } catch (error) {
    return report(error);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', close);
    process.off('SIGHUP', close);
    terminal.close();
    await plugins.close();
  }
}
