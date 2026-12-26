import process from 'node:process';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import {
  CLIPBOARD_WRITE_LIMIT,
  DESTRUCTIVE_PATTERNS,
  type HostPort,
  type LaunchResult,
  PROCESS_OUTPUT_LIMIT_BYTES,
  PROCESS_TIMEOUT_CEILING_MS,
  SHELL_OUTPUT_LIMIT_BYTES,
  SHELL_TIMEOUT_CEILING_MS,
  TOOL_FULL_OUTPUT_MAX_BYTES,
} from '../../contracts/host.js';
import { createLinuxFilePort } from './host-files.js';
import { childCwd, LinuxPathFence } from './host-paths.js';
import {
  captureProcess,
  childEnvironment,
  clampPositive,
  desktopHelper,
  LinuxExecutables,
  launchDetached,
  setClipboard,
  unavailable,
} from './host-process.js';

const CLIPBOARD_TIMEOUT_MS = 3000;
const CLIPBOARD_BYTES = CLIPBOARD_WRITE_LIMIT * 4;

export type LinuxHostPort = Omit<HostPort, 'launch' | 'runProcess' | 'executableIdentity'> &
  Required<Pick<HostPort, 'runProcess' | 'executableIdentity'>> & {
    launch(
      args: Parameters<HostPort['launch']>[0] & {
        signal?: AbortSignal | undefined;
        /** Synchronous final authorization; throwing prevents launch. */
        beforeSpawn?: () => void;
      },
    ): Promise<LaunchResult>;
  };

function clipboardChannel(write: boolean) {
  const { WAYLAND_DISPLAY, XDG_SESSION_TYPE, DISPLAY } = process.env;
  if (WAYLAND_DISPLAY || XDG_SESSION_TYPE?.toLowerCase() === 'wayland') {
    if (!WAYLAND_DISPLAY) throw unavailable('Wayland 会话没有可用的剪贴板连接');
    return write
      ? { executable: desktopHelper('wl-copy'), args: ['--type', 'text/plain;charset=utf-8'] }
      : { executable: desktopHelper('wl-paste'), args: ['--no-newline', '--type', 'text'] };
  }
  if (!DISPLAY) throw unavailable('当前没有可用的图形会话，无法使用系统剪贴板');
  return {
    executable: desktopHelper('xclip'),
    args: ['-selection', 'clipboard', write ? '-in' : '-out'],
  };
}

/** Linux host adapter. File actions and process cwd are fenced; an approved
 * shell command or executable still runs with the user's OS permissions. */
export function createLinuxHost(options: {
  workspaceRoot: string;
  allowedRoots: readonly string[];
  allowedExecutables: readonly string[];
}): LinuxHostPort {
  const fence = new LinuxPathFence(options.workspaceRoot, options.allowedRoots);
  const executables = new LinuxExecutables(options.workspaceRoot, options.allowedExecutables);
  return {
    ...createLinuxFilePort(fence),
    executableIdentity: ({ executable }) => executables.identity(executable),
    async launch({ executable, args = [], cwd = '.', signal, beforeSpawn }) {
      if (signal?.aborted)
        throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '已取消启动 Linux 应用');
      const result = await fence.withDirectory(cwd, (directory) =>
        executables.withExecutable(executable, async (pin, file) => {
          const command = {
            executable: pin.path,
            args,
            cwd: childCwd(directory),
            fd: file.fd,
            env: childEnvironment(undefined, true),
            signal,
          };
          if (signal?.aborted)
            throw new CapyAgentError(ERROR.DEVICE_CANCELLED, '已取消启动 Linux 应用');
          try {
            beforeSpawn?.();
          } catch (error) {
            // Keep approval refusals out of the path fence's filesystem error translation.
            return { refusal: error };
          }
          return { pid: await launchDetached(command), executable };
        }),
      );
      if ('refusal' in result) throw result.refusal;
      return result;
    },
    async runShell({ command, cwd = '.', signal, timeoutMs }) {
      const lower = command.toLowerCase();
      if (
        command.trim() === '' ||
        command.includes('\0') ||
        DESTRUCTIVE_PATTERNS.some(({ pattern }) => lower.includes(pattern))
      ) {
        throw new CapyAgentError(
          ERROR.DEVICE_COMMAND_REFUSED,
          '命令为空、无效或命中破坏性命令限制',
          { detail: 'destructive_pattern' },
        );
      }
      return fence.withDirectory(cwd, (directory) =>
        captureProcess({
          executable: '/bin/sh',
          args: ['-c', command],
          cwd: childCwd(directory),
          env: childEnvironment(),
          timeoutMs: clampPositive(timeoutMs, SHELL_TIMEOUT_CEILING_MS),
          limit: SHELL_OUTPUT_LIMIT_BYTES,
          signal,
        }),
      );
    },
    runProcess: (request) =>
      fence.withDirectory(request.cwd ?? '.', (directory) =>
        executables.withExecutable(request.exe, (pin, file) =>
          captureProcess({
            executable: pin.path,
            args: request.argv,
            cwd: childCwd(directory),
            fd: file.fd,
            env: childEnvironment(request.env),
            timeoutMs: clampPositive(request.timeoutMs, PROCESS_TIMEOUT_CEILING_MS),
            signal: request.signal,
            limit: clampPositive(request.outputLimitBytes, PROCESS_OUTPUT_LIMIT_BYTES),
            fullLimit: clampPositive(request.fullOutputLimitBytes, TOOL_FULL_OUTPUT_MAX_BYTES),
          }),
        ),
      ),
    async clipboardRead() {
      const command = clipboardChannel(false);
      const result = await captureProcess({
        ...command,
        env: childEnvironment(undefined, true),
        timeoutMs: CLIPBOARD_TIMEOUT_MS,
        limit: CLIPBOARD_BYTES,
        redact: false,
      });
      if (result.timedOut) throw new CapyAgentError(ERROR.DEVICE_TIMEOUT, '剪贴板读取超时');
      if (result.exitCode !== 0)
        throw unavailable('剪贴板读取失败；请检查图形会话权限和剪贴板内容类型');
      if (result.truncated || result.stdout.length > CLIPBOARD_WRITE_LIMIT) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '剪贴板文本超过可读取的大小上限');
      }
      return result.stdout;
    },
    async clipboardWrite({ text }) {
      if (text.length > CLIPBOARD_WRITE_LIMIT) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, '剪贴板文本超过可写入的大小上限');
      }
      await setClipboard(
        { ...clipboardChannel(true), env: childEnvironment(undefined, true) },
        text,
        CLIPBOARD_TIMEOUT_MS,
      );
    },
    async osClick() {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        '不提供全局点击；请使用已绑定并获授权的窗口',
      );
    },
    async osKey() {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        '不提供全局键盘输入；请使用已绑定并获授权的窗口',
      );
    },
  };
}
