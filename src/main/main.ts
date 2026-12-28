import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  session,
  shell,
  Tray,
  type WebContents,
} from 'electron';
import { createCredentialVault } from '../app/credential-vault.js';
import {
  hostAppDataRoot,
  legacyDataRootCandidates,
  legacyProfileRootCandidates,
  legacyRendererStorageScript,
  migrateData,
  migrateLegacyRendererStorage,
  resolveDefaultDataRoot,
} from '../app/migrate-data.js';
import type { MaaFrameworkVersion } from '../contracts/device.js';
import { CapyAgentError, ERROR } from '../contracts/errors.js';
import { WindowsDevice } from '../device/windows/windows-device.js';
import { createModelRuntime, loadOpenAICompletions, PI_AI_VERSION } from '../model/runtime.js';
import { externalUrlHost, isAllowedExternalUrl } from './external-links.js';
import { serveFrame } from './frame-protocol.js';
import { connectRendererIpc, type RendererIpcConnection } from './ipc/renderer-ipc.js';
import { isAllowedRendererNavigation } from './navigation.js';
import { createGuiService } from './services/create-service.js';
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
 * 默认 1440×900，最小 850×760；窄窗会话栏改用抽屉。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
/** `dist/src/main/main.js` → 仓库根；打包后 asar 内的相对结构保持一致。 */
const repoRoot = path.resolve(here, '..', '..', '..');
const rendererDir = path.join(repoRoot, 'dist', 'renderer');
const iconDir = app.isPackaged ? process.resourcesPath : path.join(repoRoot, 'build');
const preloadPath = path.join(repoRoot, 'dist', 'preload', 'main', 'preload.cjs');

/**
 * Pin Electron's per-user profile before any readiness call so both hosts
 * agree on `%APPDATA%/CapyAgent/data` (CLI resolves the same path without
 * importing Electron).
 */
function pinElectronUserData(): string {
  const userData = path.join(hostAppDataRoot(process.env), 'CapyAgent');
  app.setPath('userData', userData);
  return userData;
}

const pinnedUserData = pinElectronUserData();
const rendererStorageMarker = path.join(pinnedUserData, '.capyagent-legacy-storage.json');
let pendingRendererStorageMarker: string | undefined = existsSync(rendererStorageMarker)
  ? rendererStorageMarker
  : undefined;

// 必须在 app ready 之前登记；CSP 已在 index.html 的 img-src 中放行该协议。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'capyagent-frame',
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
  protocol.handle('capyagent-frame', async (request) => {
    const result = await serveFrame(frameRoot, request.url);
    return new Response(Buffer.from(result.body), {
      status: result.status,
      headers: result.headers,
    });
  });
}

export type MainWindowOptions = {
  rendererDir?: string;
  preloadPath?: string;
  attachRenderer?: (contents: WebContents) => void;
  shutdownSignal?: AbortSignal;
};

function createWindow(options: MainWindowOptions = {}): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 850,
    minHeight: 760,
    icon: path.join(iconDir, 'icon.png'),
    show: false,
    backgroundColor: '#FFFFFF',
    title: 'CapyAgent',
    autoHideMenuBar: true,
    webPreferences: {
      preload: options.preloadPath ?? preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  const contents = win.webContents;
  const rendererAlive = () => options.shutdownSignal?.aborted !== true && !contents.isDestroyed();
  options.attachRenderer?.(contents);

  win.once('ready-to-show', () => {
    if (!rendererAlive() || win.isDestroyed()) return;
    win.show();
    console.log('[gui] window ready');
  });

  const allowedRoot = path.resolve(options.rendererDir ?? rendererDir);
  contents.on('will-navigate', (event, url) => {
    if (!rendererAlive() || !isAllowedRendererNavigation(url, allowedRoot)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (!rendererAlive()) return { action: 'deny' };
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    else console.warn(`[gui] blocked external link: ${externalUrlHost(url)}`);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());

  contents.on('did-finish-load', () => {
    const marker = pendingRendererStorageMarker;
    if (!rendererAlive() || marker === undefined || !existsSync(marker)) return;
    void contents
      .executeJavaScript(legacyRendererStorageScript(), true)
      .then((converted: unknown) => {
        if (!rendererAlive() || converted !== true || pendingRendererStorageMarker !== marker)
          return;
        pendingRendererStorageMarker = undefined;
        try {
          unlinkSync(marker);
        } catch {
          // Conversion already happened; a leftover marker is idempotent.
        }
      })
      .catch((error: unknown) => {
        if (!rendererAlive()) return;
        console.warn(
          `[gui] legacy renderer storage conversion failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  });

  const indexFile = path.join(allowedRoot, 'index.html');
  void win.loadFile(indexFile).catch((error: unknown) => {
    if (rendererAlive()) console.error('[gui] loading renderer failed', error);
  });
  return win;
}

/**
 * 默认数据根：显式授权的 `CAPYAGENT_DATA_ROOT` 优先；否则 `%APPDATA%/CapyAgent/data`。
 * GUI 已在启动前固定 Electron userData，CLI 用同一纯函数解析，不导入 Electron。
 */
export function defaultDataRoot(): string {
  const explicit = process.env.CAPYAGENT_DATA_ROOT?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    return resolveDefaultDataRoot({ explicitRoot: explicit });
  }
  return path.join(pinnedUserData, 'data');
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** First explicit/verified legacy data root that actually exists; never derived from CapyAgent's name. */
function legacyDataRootFor(dataRoot: string): string | undefined {
  for (const candidate of legacyDataRootCandidates(process.env)) {
    if (path.resolve(candidate) === path.resolve(dataRoot)) continue;
    if (isDirectory(candidate)) return path.resolve(candidate);
  }
  return undefined;
}

/**
 * Move a verified 0.1.x data root into the new root before any service opens it.
 * The core migration never copies `.secrets/model-key`; only this main-process
 * confirmation path may import it into the endpoint-bound credential vault.
 */
async function migrateLegacyInstallation(dataRoot: string, signal: AbortSignal): Promise<void> {
  const oldRoot = legacyDataRootFor(dataRoot);
  if (oldRoot === undefined || signal.aborted) return;
  try {
    const vaultSelection = await createCredentialVault({ dataRoot, backend: 'auto' });
    if (signal.aborted) return;
    const report = await migrateData(oldRoot, dataRoot, {
      legacySecret: {
        mode: 'confirm',
        vault: vaultSelection.vault,
        confirm: async (request) => {
          if (signal.aborted) return 'defer';
          const result = await dialog.showMessageBox({
            type: 'question',
            buttons: ['导入旧密钥', '删除旧密钥', '稍后决定'],
            defaultId: 0,
            cancelId: 2,
            noLink: true,
            title: 'CapyAgent 迁移',
            message: '发现 0.1.x 的旧模型密钥',
            detail:
              request.endpoint === undefined
                ? '旧模型配置未提供可匹配端点，不能导入旧密钥。可选择删除旧密钥，稍后在设置中重新连接；不会复制到迁移备份。'
                : `旧密钥仅可导入已匹配的端点 ${request.endpoint.baseUrl}。导入会写入端点绑定的凭据库并在配置提交后删除旧明文；不会复制到迁移备份。拒绝导入可删除旧密钥，稍后在设置中重新连接。`,
          });
          if (signal.aborted) return 'defer';
          return result.response === 0 ? 'import' : result.response === 1 ? 'delete' : 'defer';
        },
      },
    });
    if (!signal.aborted && report.state === 'conflict') {
      const secretReason =
        report.legacySecret.blocked && report.legacySecret.reason !== undefined
          ? `旧密钥：${report.legacySecret.reason}。`
          : '';
      await dialog.showMessageBox({
        type: 'warning',
        buttons: ['继续'],
        noLink: true,
        title: 'CapyAgent 迁移需要处理',
        message: '迁移已保留可恢复数据，但尚未完全成功',
        detail: `${secretReason}迁移记录：${report.migrationFile}
恢复入口：${report.recoveryDir}
旧数据根保持只读备份，新数据未被覆盖。`,
      });
    }
  } catch (error) {
    if (signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[gui] migration failed: ${message}`);
    await dialog.showMessageBox({
      type: 'warning',
      buttons: ['继续'],
      noLink: true,
      title: 'CapyAgent 迁移未完成',
      message: '旧数据未被修改，新版本将以新数据根启动',
      detail: `恢复入口与迁移记录位于 ${path.join(dataRoot, 'migration-v2.json')}。请修复磁盘权限或磁盘空间后重新启动以恢复迁移。`,
    });
  }
}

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
  if (focused?.isDestroyed()) return undefined;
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
    throw new CapyAgentError(ERROR.ENVIRONMENT_UNSUPPORTED, `无法打开配置文件：${error}`);
  }
}

function installSessionGuards(): void {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
}

function main(): void {
  // 用户实测问题①：启动后不显示 File/Edit/View/Window 菜单栏。
  Menu.setApplicationMenu(null);
  const lock = app.requestSingleInstanceLock();
  if (!lock) {
    app.quit();
    return;
  }

  const shutdown = new AbortController();
  let connection: RendererIpcConnection | undefined;
  let tray: Tray | undefined;
  let shutdownComplete = false;
  app.on('before-quit', (event) => {
    if (shutdownComplete) return;
    if (shutdown.signal.aborted) {
      event.preventDefault();
      return;
    }
    shutdown.abort();
    tray?.destroy();
    tray = undefined;
    const current = connection;
    connection = undefined;
    current?.dispose();
    if (!(current?.service instanceof RealGuiService)) {
      shutdownComplete = true;
      return;
    }
    event.preventDefault();
    void current.service
      .dispose()
      .catch((error: unknown) => {
        console.error('[gui] service cleanup failed', error);
      })
      .finally(() => {
        shutdownComplete = true;
        app.quit();
      });
  });

  function focusWindow(): void {
    if (shutdown.signal.aborted) return;
    const [win] = BrowserWindow.getAllWindows();
    if (win === undefined || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isDestroyed()) win.focus();
  }
  app.on('second-instance', focusWindow);

  app.on('window-all-closed', () => {
    app.quit();
  });

  const openWindow = () => {
    if (
      shutdown.signal.aborted ||
      connection === undefined ||
      BrowserWindow.getAllWindows().length !== 0
    )
      return;
    createWindow({ attachRenderer: connection.attach, shutdownSignal: shutdown.signal });
  };
  app.on('activate', openWindow);

  void app
    .whenReady()
    .then(async () => {
      if (shutdown.signal.aborted) return;
      installSessionGuards();
      const dataRoot = defaultDataRoot();
      if (!process.argv.includes('--demo')) {
        for (const oldProfile of legacyProfileRootCandidates(process.env)) {
          if (path.resolve(oldProfile) === path.resolve(pinnedUserData)) continue;
          if (!isDirectory(oldProfile)) continue;
          const storage = await migrateLegacyRendererStorage({
            oldProfileRoot: oldProfile,
            newProfileRoot: pinnedUserData,
          });
          if (shutdown.signal.aborted) return;
          if (storage.conflict) {
            console.warn(
              `[gui] legacy Local Storage exists at ${storage.newLocalStorage}; left untouched`,
            );
          } else if (storage.copied) {
            pendingRendererStorageMarker = storage.marker;
          }
          break;
        }
        await migrateLegacyInstallation(dataRoot, shutdown.signal);
      }
      if (shutdown.signal.aborted) return;
      registerFrameProtocol(dataRoot);
      connection = connectRendererIpc(ipcMain, (sink) =>
        createGuiService({
          demo: process.argv.includes('--demo'),
          sink,
          dataRoot,
          chooseWorkspace: chooseWorkspaceFromDialog,
          choosePath: choosePathFromDialog,
          openPath: openRuntimeConfigFile,
        }),
      );
      if (connection.service instanceof RealGuiService) {
        connection.service.startScheduleTicker();
      }
      openWindow();
      if (shutdown.signal.aborted) return;
      try {
        tray = new Tray(path.join(iconDir, 'tray.png'));
        tray.setToolTip('CapyAgent');
        tray.on('click', focusWindow);
      } catch (error) {
        tray?.destroy();
        tray = undefined;
        console.warn('[gui] tray unavailable', error);
      }
    })
    .catch((error: unknown) => {
      if (shutdown.signal.aborted) return;
      console.error('[gui] startup failed', error);
      app.quit();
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
 * 结果同时写到 `CAPYAGENT_SMOKE_OUT`（缺省 userData/smoke.json）——Windows 的 GUI
 * 子系统进程没有可靠 stdout，文件和退出码才是可验证的证据。
 */
async function runSmoke(): Promise<void> {
  const out = process.env.CAPYAGENT_SMOKE_OUT ?? path.join(app.getPath('userData'), 'smoke.json');
  let result: SmokeResult;
  try {
    const device = new WindowsDevice();
    const capabilities = device.capabilities();
    await device.dispose();

    const piVersion = PI_AI_VERSION;
    // 无条件加载：G0-6 的证据不能依赖本机是否配了模型密钥。
    await loadOpenAICompletions();
    const apiKey = process.env.CAPYAGENT_API_KEY;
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
        ...(error instanceof CapyAgentError ? { code: error.code } : {}),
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
      `[capyagent-smoke] Maa ${result.maaFrameworkVersion?.major}.${result.maaFrameworkVersion?.minor}.${result.maaFrameworkVersion?.patch} · pi-ai ${result.piVersion ?? '?'} · modelConfigured=${String(result.modelConfigured)}`,
    );
    app.exit(0);
  } else {
    console.error(
      `[capyagent-smoke] FAILED ${result.error?.code ?? ''}: ${result.error?.message ?? ''}`,
    );
    app.exit(1);
  }
}

// 测试通过 `CAPYAGENT_GUI_NO_BOOT=1` 跳过生命周期；`--smoke` 不进 GUI。
if (process.env.CAPYAGENT_GUI_NO_BOOT !== '1') {
  if (process.argv.includes('--smoke')) {
    void app.whenReady().then(runSmoke);
  } else {
    main();
  }
}

export { createWindow, rendererDir, repoRoot };
