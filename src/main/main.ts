import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, protocol, session, shell } from 'electron';
import type { MaaFrameworkVersion } from '../contracts/device.js';
import { ERROR, LingyiError } from '../contracts/errors.js';
import type { RunEventBatch } from '../contracts/ipc.js';
import { WindowsDevice } from '../device/windows/windows-device.js';
import { createModelRuntime, loadOpenAICompletions, PI_AI_VERSION } from '../model/runtime.js';
import { externalUrlHost, isAllowedExternalUrl } from './external-links.js';
import { serveFrame } from './frame-protocol.js';
import { createRouter } from './ipc/router.js';
import { isAllowedRendererNavigation } from './navigation.js';
import { createGuiService } from './services/create-service.js';
import type { EventSink, GuiService } from './services/gui-service.js';
import { RealGuiService } from './services/real-service.js';

/**
 * Electron 主进程（TRD §7.1）：安全默认值 + 白名单 IPC + 只加载本地页面。
 *
 * - `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`webSecurity: true`
 * - `will-navigate` 只放行 renderer 目录内的 `file://` 页面；`setWindowOpenHandler` 不开新窗口，
 *   仅把白名单（`external-links`）内的 HTTPS 外链交给系统浏览器
 * - 单实例锁：第二次启动聚焦已有窗口
 *
 * 服务选择（Issue #27）：
 * - `--demo`：`DemoGuiService`，示例数据，供设计评审与离线演示。
 * - 默认：`RealGuiService`，真实设备/模型/Loop；未接线的能力显式报错，绝不回退演示数据。
 * - `--smoke`：不进 GUI，只加载 Maa 与 pi-ai 并打印版本，供打包产物冒烟（TRD §8.7）。
 *
 * 首版窗口尺寸按设计规范 §1.4：1440×900，最小 1200×760（三栏 + 中栏最小 560）。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
/** `dist/src/main/main.js` → 仓库根；打包后 asar 内的相对结构保持一致。 */
const repoRoot = path.resolve(here, '..', '..', '..');
const rendererDir = path.join(repoRoot, 'dist', 'renderer');
const preloadPath = path.join(repoRoot, 'dist', 'preload', 'main', 'preload.cjs');

// 必须在 app ready 之前登记；CSP 已在 index.html 的 img-src 中放行该协议。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'lingyi-frame',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

/** 证据帧只从 `<dataRoot>/frames/blobs/sha256` 读取；解析与越界校验在 frame-protocol。 */
export function registerFrameProtocol(dataRoot: string): void {
  const frameRoot = path.join(dataRoot, 'frames', 'blobs', 'sha256');
  protocol.handle('lingyi-frame', async (request) => {
    const result = await serveFrame(frameRoot, request.url);
    return new Response(Buffer.from(result.body), {
      status: result.status,
      headers: result.headers,
    });
  });
}

export type MainWindowOptions = {
  /** 测试注入：跳过 app 生命周期，只构造窗口与服务。 */
  rendererDir?: string;
  preloadPath?: string;
};

function createWindow(options: MainWindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1200,
    minHeight: 760,
    show: false,
    backgroundColor: '#F6F7F9',
    title: '灵弈 LingYi',
    webPreferences: {
      preload: options.preloadPath ?? preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
    console.log('[gui] window ready');
  });

  const allowedRoot = path.resolve(options.rendererDir ?? rendererDir);
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, allowedRoot)) event.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    else console.warn(`[gui] blocked external link: ${externalUrlHost(url)}`);
    return { action: 'deny' };
  });
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  const indexFile = path.join(allowedRoot, 'index.html');
  void win.loadFile(indexFile);
  return win;
}

/** 默认数据根：环境变量优先，否则 Electron 的 userData 目录。 */
export function defaultDataRoot(): string {
  const explicit = process.env.LINGYI_DATA_ROOT;
  if (explicit !== undefined && explicit.trim().length > 0) return path.resolve(explicit.trim());
  return path.join(app.getPath('userData'), 'data');
}

function windowSink(win: BrowserWindow): EventSink {
  return {
    runEvent(batch: RunEventBatch) {
      if (!win.isDestroyed()) win.webContents.send('lingyi:run:event', batch);
    },
    capabilityEvent(event) {
      if (!win.isDestroyed()) win.webContents.send('lingyi:capability:event', event);
    },
  };
}

function broadcastSink(): EventSink {
  return {
    runEvent(batch: RunEventBatch) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('lingyi:run:event', batch);
      }
    },
    capabilityEvent(event) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('lingyi:capability:event', event);
      }
    },
  };
}

export type AttachRouterOptions = {
  /** 复用同一份服务（多窗口/测试）；缺省时按 `demo` 新建。 */
  service?: GuiService;
  demo?: boolean;
  dataRoot?: string;
};

/** Folder picker for work mode; parented to the focused window when one exists. */
async function chooseWorkspaceFromDialog(): Promise<string | undefined> {
  return choosePathFromDialog('directory', '选择工作区', true);
}

/** File/directory picker for runtime config paths; the renderer supplies the title. */
async function choosePathFromDialog(
  kind: 'file' | 'directory',
  title: string,
  createDirectory = false,
): Promise<string | undefined> {
  const focused = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const options: Electron.OpenDialogOptions = {
    title,
    properties:
      kind === 'directory'
        ? createDirectory
          ? ['openDirectory', 'createDirectory']
          : ['openDirectory']
        : ['openFile'],
  };
  const result =
    focused === undefined
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(focused, options);
  const picked = result.filePaths[0];
  return result.canceled || picked === undefined ? undefined : picked;
}

/** Opens gui-runtime.json with the OS association; surfaces the shell error. */
async function openRuntimeConfigFile(file: string): Promise<void> {
  const error = await shell.openPath(file);
  if (error.length > 0) {
    throw new LingyiError(ERROR.ENVIRONMENT_UNSUPPORTED, `无法打开配置文件：${error}`);
  }
}

export function attachRouter(win: BrowserWindow, options: AttachRouterOptions = {}): void {
  const service =
    options.service ??
    createGuiService({
      demo: options.demo ?? false,
      sink: windowSink(win),
      dataRoot: options.dataRoot ?? defaultDataRoot(),
      chooseWorkspace: chooseWorkspaceFromDialog,
      choosePath: choosePathFromDialog,
      openPath: openRuntimeConfigFile,
    });
  createRouter({
    service,
    register: (channel, handler) => {
      ipcMain.handle(channel, (_event, raw: unknown) => handler(raw));
    },
  });
}

function installSessionGuards(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function main(): void {
  const lock = app.requestSingleInstanceLock();
  if (!lock) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win === undefined) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  void app.whenReady().then(() => {
    installSessionGuards();
    const dataRoot = defaultDataRoot();
    registerFrameProtocol(dataRoot);
    const service = createGuiService({
      demo: process.argv.includes('--demo'),
      sink: broadcastSink(),
      dataRoot,
      chooseWorkspace: chooseWorkspaceFromDialog,
      choosePath: choosePathFromDialog,
      openPath: openRuntimeConfigFile,
    });
    if (service instanceof RealGuiService) {
      // 调度轮询只在真实服务里跑；`--demo` 没有写入口，也不需要后台定时器。
      service.startScheduleTicker();
    }
    const win = createWindow();
    attachRouter(win, { service });
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        const next = createWindow();
        attachRouter(next, { service });
      }
    });
  });
}

/* ------------------------------------------------------------------- smoke */

type SmokeResult = {
  ok: boolean;
  maaFrameworkVersion?: MaaFrameworkVersion;
  binding?: { package: string; version: string };
  windowsBuild?: string;
  piVersion?: string;
  /** pi-ai 的 OpenAI 兼容模块无条件加载；与有没有 key 无关。 */
  piRuntimeLoaded?: boolean;
  /** 只表示本机是否配置了模型密钥；不影响 pi-ai 加载验证。 */
  modelConfigured?: boolean;
  error?: { code?: string; message: string };
};

/**
 * 打包冒烟：不打开窗口，只加载原生依赖并打印版本。
 *
 * 结果同时写到 `LINGYI_SMOKE_OUT`（缺省 userData/smoke.json）——Windows 的 GUI
 * 子系统进程没有可靠 stdout，文件和退出码才是可验证的证据。
 */
async function runSmoke(): Promise<void> {
  const out = process.env.LINGYI_SMOKE_OUT ?? path.join(app.getPath('userData'), 'smoke.json');
  let result: SmokeResult;
  try {
    const device = new WindowsDevice();
    const capabilities = device.capabilities();
    await device.dispose();

    const piVersion = PI_AI_VERSION;
    // 无条件加载：G0-6 的证据不能依赖本机是否配了模型密钥。
    await loadOpenAICompletions();
    const apiKey = process.env.LINGYI_API_KEY;
    const modelConfigured = apiKey !== undefined && apiKey.length > 0;
    if (modelConfigured) {
      createModelRuntime({ apiKey });
    }

    result = {
      ok: true,
      maaFrameworkVersion: capabilities.maaFrameworkVersion,
      binding: capabilities.binding,
      windowsBuild: capabilities.windowsBuild,
      ...(piVersion === undefined ? {} : { piVersion }),
      piRuntimeLoaded: true,
      modelConfigured,
    };
  } catch (error) {
    result = {
      ok: false,
      error: {
        ...(error instanceof LingyiError ? { code: error.code } : {}),
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }

  try {
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  } catch {
    // 写不到文件时仍以退出码表达结果。
  }
  if (result.ok) {
    console.log(
      `[lingyi-smoke] Maa ${result.maaFrameworkVersion?.major}.${result.maaFrameworkVersion?.minor}.${result.maaFrameworkVersion?.patch} · pi-ai ${result.piVersion ?? '?'} · modelConfigured=${String(result.modelConfigured)}`,
    );
    app.exit(0);
  } else {
    console.error(
      `[lingyi-smoke] FAILED ${result.error?.code ?? ''}: ${result.error?.message ?? ''}`,
    );
    app.exit(1);
  }
}

// 测试通过 `LINGYI_GUI_NO_BOOT=1` 跳过生命周期；`--smoke` 不进 GUI。
if (process.env.LINGYI_GUI_NO_BOOT !== '1') {
  if (process.argv.includes('--smoke')) {
    void app.whenReady().then(runSmoke);
  } else {
    main();
  }
}

export { createWindow, rendererDir, repoRoot };
