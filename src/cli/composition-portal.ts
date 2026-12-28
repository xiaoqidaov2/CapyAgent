import { constants } from 'node:fs';
import { link, lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  captureLinuxPortalScreenshot,
  LinuxPortalError,
  moveLinuxPortalPointer,
  probeLinuxPortal,
} from '../device/linux/portal.js';
import type { ChatContext } from './chat-context.js';

const LOCAL_PORTAL = {
  probe: probeLinuxPortal,
  capture: captureLinuxPortalScreenshot,
  move: moveLinuxPortalPointer,
};

const USAGE =
  '/portal · /portal capture <工作区内的新 PNG 文件> · /portal control <x> <y>（仅移动指针）';

async function capture(
  ctx: ChatContext,
  argument: string,
  portal: typeof LOCAL_PORTAL,
): Promise<void> {
  const quote = argument[0];
  const filename =
    (quote === '"' || quote === "'") && argument.endsWith(quote) ? argument.slice(1, -1) : argument;
  if (!filename.toLowerCase().endsWith('.png') || /[\p{Cc}\p{Cf}]/u.test(filename)) {
    ctx.print('请指定工作区内的新 PNG 文件：/portal capture <路径.png>');
    return;
  }
  const root = await realpath(ctx.workspaceRoot);
  const requested = resolve(root, filename);
  const directory = await realpath(dirname(requested));
  const child = relative(root, directory);
  if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    ctx.print('截图只能保存到工作区内已有的目录；不会跟随指向工作区外的链接。');
    return;
  }
  const name = basename(requested);
  const displayPath = join(child, name);
  // Hold the checked parent directory, even if another process replaces its pathname
  // while the chooser is open. The destination filename is installed without overwrite.
  const fd = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const anchored = `/proc/self/fd/${fd.fd}`;
    const target = join(anchored, name);
    if ((await realpath(anchored)) !== directory) {
      ctx.print('截图目标目录已变更，未保存。');
      return;
    }
    try {
      await lstat(target);
      ctx.print('截图文件已存在；不会覆盖。');
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const approved = await ctx.confirm(
      `屏幕截图可能包含隐私内容。继续后请在桌面 Portal 中确认截图范围。仅在本地保存到 ${displayPath}，不上传、不授予输入权。`,
      ctx.signal,
    );
    if (!approved || ctx.signal.aborted) {
      ctx.print('截图未获本次确认或已取消。');
      return;
    }
    const shot = await portal.capture({ interactive: true, signal: ctx.signal });
    if ((await realpath(anchored)) !== directory || ctx.signal.aborted) {
      ctx.print('截图目标目录已变更或操作已取消，未保存。');
      return;
    }
    const staging = await mkdtemp(join(anchored, '.capyagent-capture-'));
    try {
      const file = join(staging, 'screenshot.png');
      await writeFile(file, shot.bytes, { flag: 'wx', mode: 0o600 });
      if ((await realpath(anchored)) !== directory || ctx.signal.aborted) {
        ctx.print('截图目标目录已变更或操作已取消，未保存。');
        return;
      }
      await link(file, target);
      ctx.print(`已保存截图 ${displayPath}（${shot.width}×${shot.height}），未发送给模型。`);
    } finally {
      try {
        await rm(staging, { recursive: true, force: true });
      } catch {
        ctx.print('无法清理截图暂存目录；请检查目标目录中的 .capyagent-capture-*。');
      }
    }
  } finally {
    await fd.close();
  }
}

export async function portalCommand(
  ctx: ChatContext,
  line: string,
  portal: typeof LOCAL_PORTAL = LOCAL_PORTAL,
): Promise<boolean> {
  const match = /^\/portal(?:\s+([\s\S]*))?$/.exec(line.trim());
  if (!match) return false;
  const args = match[1]?.trim() ?? '';
  if (!args) {
    const caps = await portal.probe({ signal: ctx.signal });
    ctx.print(`桌面：${caps.display === 'none' ? '无图形会话' : caps.display}`);
    ctx.print(`截图：${caps.screenshot.reason}`);
    ctx.print(`共享画面：${caps.screenCast.reason}`);
    ctx.print(`指针：${caps.input.reason}`);
    ctx.print(USAGE);
    return true;
  }
  const action = /^(capture|control)\s+([\s\S]+)$/.exec(args);
  if (!action?.[2]) {
    ctx.print(USAGE);
    return true;
  }
  if (!ctx.interactive) {
    ctx.print('Wayland 截图和输入仅限前台交互；不能从管道或单轮模式批准。');
    return true;
  }
  if (process.platform !== 'linux') {
    ctx.print('此命令只用于 Linux Wayland。');
    return true;
  }
  try {
    if (action[1] === 'capture') {
      await capture(ctx, action[2], portal);
    } else {
      const coords = /^(\d{1,4})\s+(\d{1,4})$/.exec(action[2]);
      const x = Number(coords?.[1]);
      const y = Number(coords?.[2]);
      if (!coords || x >= 8192 || y >= 8192) {
        ctx.print('只支持 /portal control <x> <y>，两个坐标须为 0–8191 的整数。');
        return true;
      }
      const approved = await ctx.confirm(
        `在桌面 Portal 中选一个显示器并授权指针。本次仅向所选显示器内的 (${x}, ${y}) 移动一次，不点击、不输入文字、不上传画面。`,
        ctx.signal,
      );
      if (!approved || ctx.signal.aborted) ctx.print('指针移动未获本次确认或已取消。');
      else {
        await portal.move({ interactive: true, signal: ctx.signal, x, y });
        ctx.print('桌面 Portal 已接受移动请求；请观察指针位置，未验证屏幕效果。');
      }
    }
  } catch (error) {
    if (error instanceof LinuxPortalError) ctx.print(error.message);
    else if (ctx.signal.aborted) ctx.print('操作已取消。');
    else if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      ctx.print('截图文件已存在；不会覆盖。');
    else if (action[1] === 'capture')
      ctx.print('未能完成截图保存；请检查工作区路径、目录和写入权限。');
    else throw error;
  }
  return true;
}
