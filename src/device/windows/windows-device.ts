import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { release as osRelease } from 'node:os';
import { dirname, join } from 'node:path';
import type { FrameRef, RelPoint } from '../../contracts/common.js';
import type {
  BindingIdentity,
  CancelReason,
  CaptureMode,
  DeviceCapabilities,
  DevicePort,
  DragOptions,
  Frame,
  InputAxis,
  InputDispatchResult,
  InputMode,
  InputOptions,
  InputOutcome,
  InputProbeResult,
  MaaFrameworkVersion,
  MouseButton,
  ProbeAttempt,
  ProbePlan,
  ProbeVerifier,
  ScreenshotOptions,
  StableFrame,
  StableScreenshotOptions,
  WindowBinding,
  WindowFilter,
  WindowState,
  WindowSummary,
  WindowTarget,
} from '../../contracts/device.js';
import {
  deviceCapabilitiesSchema,
  frameSchema,
  inputDispatchResultSchema,
  inputProbeResultSchema,
  stableScreenshotOptionsSchema,
  windowBindingSchema,
  windowStateSchema,
  windowSummarySchema,
} from '../../contracts/device.js';
import type { ErrorCode } from '../../contracts/errors.js';
import { CapyAgentError, ERROR } from '../../contracts/errors.js';
import { rememberFrameDigest } from '../../contracts/frame-hash.js';
import type { WindowMode } from '../../contracts/game.js';
import type { WindowLease } from '../../contracts/run-context.js';
import { type DecodedPng, decodePng as decodeStrictPng, encodeRgbPng } from '../../shared/png.js';
import { hashProbeCacheKey } from '../mock/mock-device.js';
import { recoverProbeTarget } from '../probe-recovery.js';
import { captureStableFrame } from '../stable-frame.js';
import type { HeldInput, InputObservation, InputTransport } from './input-session.js';
import type { FocusRecoveryBackend } from './win32-focus.js';
import { Win32Focus } from './win32-focus.js';
import type { WindowFacts, WindowQueryBackend } from './win32-query.js';
import { buildWindowState, Win32Query } from './win32-query.js';

/**
 * Windows 设备适配器（TRD §6.1–§6.7、§6.9A）。
 *
 * 唯一设备能力来源是 MaaFramework 的 Win32 控制器（PRD §8.3、§14）；本文件只做：
 * 窗口发现与绑定、截图封装、0–1 → 截图空间换算、三态结果、取消纪元与错误映射。
 * 不自研 Win32 注入或截图 API。唯一的 Win32 例外是只读窗口状态查询（§6.11 待决 3），
 * 位于 `win32-query.ts`，不注入、不截图、不改状态。
 *
 * 三条不变量：
 * 1. 一次调用只用一个截图方式与一个输入方式；控制器按 (capture, input) 组合缓存，
 *    绝不把多个方式按位或交给 Maa 自动选择（§6.9A）。
 * 2. 每次发送前重做绑定校验、几何校验与取消检查；取消返回后零新发送（NFR-03）。
 * 3. 发送调用一旦开始，后续超时/异常一律 `unknown`；发送前失败才 `not_sent`（§6.9A）。
 */

/* ------------------------------------------------------- binding layer seam */

/** `Win32Controller.find()` 的原始一行；`rawHandle` 原样回传给构造器。 */
export type RawWindow = {
  rawHandle: string;
  hwndHex: string;
  className: string;
  title: string;
};

export type BoundController = {
  connect(): Promise<void>;
  screencap(): Promise<Uint8Array>;
  /** 绑定层报告的客户区尺寸；不可得为 null。 */
  resolution(): { width: number; height: number } | null;
  click(x: number, y: number): Promise<void>;
  swipe(fromX: number, fromY: number, toX: number, toY: number, durationMs: number): Promise<void>;
  /**
   * 显式触摸序列：down → 若干 move（带帧间隔）→ up。
   * `post_swipe` 在杀戮尖塔2 上只完成按下、抬起丢失，牌会卡在拖拽态，
   * 逐帧 move 与显式 up 能稳定触发游戏侧的手势处理。
   */
  touchDrag(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    steps: number,
    stepDelayMs: number,
  ): Promise<void>;
  keyDown(virtualKey: number): Promise<void>;
  keyUp(virtualKey: number): Promise<void>;
  relativeMove(dx: number, dy: number): Promise<void>;
  scroll(dx: number, dy: number): Promise<void>;
  /** Optional pointer-button primitives; absent bindings fail closed. */
  clickButton?(button: MouseButton, x: number, y: number): Promise<void>;
  pointerDown?(button: MouseButton, x: number, y: number): Promise<void>;
  pointerUp?(button: MouseButton): Promise<void>;
  pointerMove?(button: MouseButton, x: number, y: number): Promise<void>;
  movePointer?(x: number, y: number): Promise<void>;
  pointerDrag?(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    button: MouseButton,
    steps: number,
    stepDelayMs: number,
  ): Promise<void>;
  /** Optional bounded text input (`post_input_text` on Maa). */
  typeText?(text: string): Promise<void>;
  destroy(): void;
};

export type BindingEnvironment = {
  maa: MaaFrameworkVersion;
  piVersion: string;
  binding: BindingIdentity;
  windowsBuild: string;
};

/**
 * 可注入的绑定层。测试用假实现替换，生产用 `MaaBindingLayer`。
 * Maa 的类型、句柄与枚举都不越过这个接口（PRD §5、§6）。
 */
export interface Win32BindingLayer {
  environment(): BindingEnvironment;
  find(): Promise<RawWindow[]>;
  create(hwndRaw: string, capture: CaptureMode, input: InputMode): BoundController;
}

/* ------------------------------------------------------------ maa binding */

type MaaJobLike = {
  wait(): Promise<unknown>;
  readonly done: boolean;
  readonly succeeded: boolean;
  readonly failed: boolean;
  get(): unknown;
};

type MaaControllerLike = {
  post_connection(): MaaJobLike;
  post_screencap(): MaaJobLike;
  post_click(x: number, y: number, contact?: number, pressure?: number): MaaJobLike;
  post_swipe(
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    durationMs: number,
  ): MaaJobLike;
  /** Maa 的签名是 `(contact, x, y, pressure)`，contact 在前。 */
  post_touch_down(contact: number, x: number, y: number, pressure: number): MaaJobLike;
  post_touch_move(contact: number, x: number, y: number, pressure: number): MaaJobLike;
  /** Maa 的 `post_touch_up` 只接收 contact。 */
  post_touch_up(contact: number): MaaJobLike;
  post_click_key(keycode: number): MaaJobLike;
  post_key_down(keycode: number): MaaJobLike;
  post_key_up(keycode: number): MaaJobLike;
  post_relative_move(dx: number, dy: number): MaaJobLike;
  post_scroll(dx: number, dy: number): MaaJobLike;
  post_input_text(text: string): MaaJobLike;
  readonly connected: boolean;
  readonly resolution: [number, number] | null;
  destroy(): void;
};

type MaaModuleLike = {
  Global: { version: string; version_from_macro: string };
  Win32Controller: {
    new (hwnd: string, screencap: string, mouse: string, keyboard: string): MaaControllerLike;
    find(): Promise<[string, string, string][] | null>;
  };
  Win32ScreencapMethod: Record<string, string>;
  Win32InputMethod: Record<string, string>;
};

const CAPTURE_ENUM: Record<DeviceCapabilities['captureModes'][number], string> = {
  frame_pool: 'FramePool',
  print_window: 'PrintWindow',
};

/** `foreground` 对应 Maa 的 `Seize`（占用鼠标/键盘焦点，无后台能力）。 */
const INPUT_ENUM: Record<InputMode, string> = {
  post_message: 'PostMessage',
  send_message_with_window_pos: 'SendMessageWithWindowPos',
  anchored_touch: 'AnchoredTouch',
  foreground: 'Seize',
};

const BINDING_PACKAGE = '@maaxyz/maa-node';

/**
 * `@maaxyz/maa-node` 的 `exports` 只暴露 `.` 与 `./server`，`require.resolve` 子路径
 * `./package.json` 会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`。改为定位入口文件后向上找
 * 包根，读同一份 package.json；拿不到就返回 undefined，由调用方按未锚定处理。
 */
function readBindingVersion(require: NodeRequire): string | undefined {
  try {
    const entry = require.resolve(BINDING_PACKAGE);
    let dir = dirname(entry);
    for (let depth = 0; depth < 4; depth += 1) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as {
          name?: string;
          version?: string;
        };
        if (pkg.name === BINDING_PACKAGE && typeof pkg.version === 'string') return pkg.version;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // 版本读不到时保持 undefined；environment() 会退回 0.0.0 并在 G0 锚定表里暴露。
  }
  return undefined;
}

/** 解析 `v5.14.2` / `5.14.2-beta.1`；读不到完整四段返回 null（§6.6 版本锚定）。 */
export function parseMaaVersion(raw: string): MaaFrameworkVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  const prerelease = match[4];
  return prerelease === undefined ? { major, minor, patch } : { major, minor, patch, prerelease };
}

function toHwndHex(raw: string): string {
  try {
    return `0x${BigInt(raw).toString(16).toUpperCase().padStart(8, '0')}`;
  } catch {
    return raw;
  }
}

/** 生产绑定层：懒加载 `@maaxyz/maa-node`，加载失败映射 `DEVICE_MAA_LOAD_FAILED`。 */
export class MaaBindingLayer implements Win32BindingLayer {
  private maa: MaaModuleLike | undefined;
  private bindingVersion: string | undefined;

  private load(): MaaModuleLike {
    if (this.maa !== undefined) return this.maa;
    let loaded: unknown;
    try {
      const require = createRequire(import.meta.url);
      loaded = require(BINDING_PACKAGE);
      this.bindingVersion = readBindingVersion(require);
    } catch (error) {
      throw new CapyAgentError(ERROR.DEVICE_MAA_LOAD_FAILED, 'failed to load @maaxyz/maa-node', {
        cause: error,
      });
    }
    this.maa = loaded as MaaModuleLike;
    return this.maa;
  }

  environment(): BindingEnvironment {
    const maa = this.load();
    const versionRaw = maa.Global?.version ?? maa.Global?.version_from_macro ?? '';
    const parsed = parseMaaVersion(versionRaw);
    if (parsed === null) {
      throw new CapyAgentError(
        ERROR.DEVICE_VERSION_UNANCHORED,
        `MaaFramework version is not a full semver: ${JSON.stringify(versionRaw)}`,
      );
    }
    const version = this.bindingVersion ?? '0.0.0';
    return {
      maa: parsed,
      // TRD §6.6 只定义"PI 版本"参与缓存键，未定义其来源；与 MockDevice 一致取绑定层版本，
      // 待 G0 锚定表确定真实 PI 版本（见 §6.11 待决 2）。
      piVersion: version,
      binding: { package: BINDING_PACKAGE, version },
      windowsBuild: osRelease(),
    };
  }

  async find(): Promise<RawWindow[]> {
    const maa = this.load();
    let rows: [string, string, string][] | null;
    try {
      rows = await maa.Win32Controller.find();
    } catch (error) {
      throw new CapyAgentError(ERROR.DEVICE_MAA_LOAD_FAILED, 'Win32Controller.find() failed', {
        cause: error,
      });
    }
    return (rows ?? []).map(([rawHandle, className, title]) => ({
      rawHandle: String(rawHandle),
      hwndHex: toHwndHex(String(rawHandle)),
      className,
      title,
    }));
  }

  create(hwndRaw: string, capture: CaptureMode, input: InputMode): BoundController {
    if (capture === 'x11_xgetimage')
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        `Unsupported Windows capture mode: ${capture}`,
      );
    const maa = this.load();
    const captureFlag = maa.Win32ScreencapMethod[CAPTURE_ENUM[capture]];
    const inputFlag = maa.Win32InputMethod[INPUT_ENUM[input]];
    if (captureFlag === undefined || inputFlag === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        `binding does not expose capture=${capture} input=${input}`,
      );
    }

    const controller = new maa.Win32Controller(hwndRaw, captureFlag, inputFlag, inputFlag);
    let connecting: Promise<void> | undefined;

    const waitJob = async (job: MaaJobLike, label: string): Promise<void> => {
      await job.wait();
      if (job.succeeded !== true) {
        throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, `${label} failed in the binding`);
      }
    };

    return {
      async connect() {
        if (controller.connected) return;
        connecting ??= waitJob(controller.post_connection(), 'controller connection').catch(
          (error: unknown) => {
            connecting = undefined;
            throw error instanceof CapyAgentError
              ? error
              : new CapyAgentError(ERROR.DEVICE_MAA_LOAD_FAILED, 'controller connection failed', {
                  cause: error,
                });
          },
        );
        await connecting;
      },
      async screencap() {
        const job = controller.post_screencap();
        await job.wait();
        const image = job.succeeded ? job.get() : null;
        if (!(image instanceof ArrayBuffer) || image.byteLength === 0) {
          throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'binding returned an empty frame');
        }
        return new Uint8Array(image);
      },
      resolution() {
        const value = controller.resolution;
        return value === null ? null : { width: value[0], height: value[1] };
      },
      async click(x, y) {
        await waitJob(controller.post_click(x, y, 0, 1), 'click');
      },
      async swipe(fromX, fromY, toX, toY, durationMs) {
        await waitJob(controller.post_swipe(fromX, fromY, toX, toY, durationMs), 'swipe');
      },
      async touchDrag(fromX, fromY, toX, toY, steps, stepDelayMs) {
        // Win32 绑定层对 post_touch_* 支持不完整（实测 touch_move 直接失败），
        // 因此先尝试逐帧触摸；任一步失败即回退到 post_swipe，避免牌卡在拖拽态。
        const contact = 0;
        const n = Math.max(1, steps);
        try {
          await waitJob(controller.post_touch_down(contact, fromX, fromY, 1), 'touch_down');
          for (let i = 1; i <= n; i += 1) {
            const x = Math.round(fromX + ((toX - fromX) * i) / n);
            const y = Math.round(fromY + ((toY - fromY) * i) / n);
            await waitJob(controller.post_touch_move(contact, x, y, 1), 'touch_move');
            if (stepDelayMs > 0) await new Promise((r) => setTimeout(r, stepDelayMs));
          }
          await waitJob(controller.post_touch_up(contact), 'touch_up');
          return;
        } catch {
          // 触摸路径不可用：先补一次 up 清掉按下的残留，再用 swipe 重做整个手势。
          try {
            await controller.post_touch_up(contact).wait();
          } catch {
            // 绑定层若不支持 touch_up，忽略；swipe 自身会建立完整的按下/抬起。
          }
        }
        await waitJob(
          controller.post_swipe(fromX, fromY, toX, toY, Math.max(1, n * stepDelayMs)),
          'swipe',
        );
      },
      async keyDown(virtualKey) {
        await waitJob(controller.post_key_down(virtualKey), 'key_down');
      },
      async keyUp(virtualKey) {
        await waitJob(controller.post_key_up(virtualKey), 'key_up');
      },
      async relativeMove(dx, dy) {
        await waitJob(controller.post_relative_move(dx, dy), 'relative_move');
      },
      async scroll(dx, dy) {
        await waitJob(controller.post_scroll(dx, dy), 'scroll');
      },
      async pointerDown(button, x, y) {
        if (button !== 'left') {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `Maa Win32 binding does not expose the ${button} mouse button`,
          );
        }
        await waitJob(controller.post_touch_down(0, x, y, 1), 'pointer_down');
      },
      async pointerUp(button) {
        if (button !== 'left') {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `Maa Win32 binding does not expose the ${button} mouse button`,
          );
        }
        await waitJob(controller.post_touch_up(0), 'pointer_up');
      },
      async pointerMove(button, x, y) {
        if (button !== 'left') {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `Maa Win32 binding does not expose the ${button} mouse button`,
          );
        }
        await waitJob(controller.post_touch_move(0, x, y, 1), 'pointer_move');
      },
      async typeText(text) {
        await waitJob(controller.post_input_text(text), 'input_text');
      },
      destroy() {
        controller.destroy();
      },
    };
  }
}

/* --------------------------------------------------------------------- png */

export type { DecodedPng } from '../../shared/png.js';

/**
 * 设备层兼容入口：解不开返回 null（黑帧探测/采样按「不判断」处理）。
 * 解析逻辑在 shared/png.ts，与核心断言共用同一份实现。
 */
export function decodePng(bytes: Uint8Array): DecodedPng | null {
  try {
    return decodeStrictPng(bytes);
  } catch {
    return null;
  }
}

function cropRgb(
  image: DecodedPng,
  box: { x: number; y: number; width: number; height: number },
): Buffer {
  const out = new Uint8Array(box.width * box.height * 3);
  for (let y = 0; y < box.height; y += 1) {
    for (let x = 0; x < box.width; x += 1) {
      const source = ((box.y + y) * image.width + (box.x + x)) * image.channels;
      const target = (y * box.width + x) * 3;
      out[target] = image.pixels[source] ?? 0;
      out[target + 1] = image.pixels[source + 1] ?? 0;
      out[target + 2] = image.pixels[source + 2] ?? 0;
    }
  }
  return encodeRgbPng(box.width, box.height, out);
}

/**
 * 黑帧判据（§6.3、§6.9A：仅探测阶段使用）：32×32 网格采样，
 * 单一颜色占比 ≥99% 或整帧近黑即视为黑帧。解码失败返回 null（不做判断）。
 */
export function isUniformFrame(image: DecodedPng): boolean | null {
  const grid = 32;
  let first: [number, number, number] | undefined;
  let same = 0;
  let total = 0;
  let dark = 0;

  for (let gy = 0; gy < grid; gy += 1) {
    for (let gx = 0; gx < grid; gx += 1) {
      const x = Math.min(image.width - 1, Math.floor(((gx + 0.5) / grid) * image.width));
      const y = Math.min(image.height - 1, Math.floor(((gy + 0.5) / grid) * image.height));
      const offset = (y * image.width + x) * image.channels;
      const r = image.pixels[offset] ?? 0;
      const g = image.pixels[offset + 1] ?? 0;
      const b = image.pixels[offset + 2] ?? 0;
      total += 1;
      if (r <= 8 && g <= 8 && b <= 8) dark += 1;
      if (first === undefined) {
        first = [r, g, b];
        same = 1;
      } else if (r === first[0] && g === first[1] && b === first[2]) {
        same += 1;
      }
    }
  }

  if (total === 0) return null;
  if (dark / total >= 0.99) return true;
  return same / total >= 0.99;
}

/* -------------------------------------------------------------- key mapping */

/** Win32 虚拟键码；`key()` 的入参是白名单键名（§5.1），映射失败即参数错误。 */
const VIRTUAL_KEYS: Record<string, number> = {
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  shift: 0x10,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  pause: 0x13,
  capslock: 0x14,
  escape: 0x1b,
  esc: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pagedown: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  arrowleft: 0x25,
  up: 0x26,
  arrowup: 0x26,
  right: 0x27,
  arrowright: 0x27,
  down: 0x28,
  arrowdown: 0x28,
  insert: 0x2d,
  delete: 0x2e,
  win: 0x5b,
  num0: 0x60,
  num1: 0x61,
  num2: 0x62,
  num3: 0x63,
  num4: 0x64,
  num5: 0x65,
  num6: 0x66,
  num7: 0x67,
  num8: 0x68,
  num9: 0x69,
  f1: 0x70,
  f2: 0x71,
  f3: 0x72,
  f4: 0x73,
  f5: 0x74,
  f6: 0x75,
  f7: 0x76,
  f8: 0x77,
  f9: 0x78,
  f10: 0x79,
  f11: 0x7a,
  f12: 0x7b,
};

/** 单个键名 → 虚拟键码；未知返回 null。 */
export function virtualKeyOf(name: string): number | null {
  const key = name.trim().toLowerCase();
  const direct = VIRTUAL_KEYS[key];
  if (direct !== undefined) return direct;
  if (key.length === 1) {
    const code = key.charCodeAt(0);
    if (code >= 0x30 && code <= 0x39) return code;
    if (code >= 0x61 && code <= 0x7a) return code - 0x20;
  }
  return null;
}

/** `"Ctrl+Shift+S"` → 修饰键序列 + 主键。 */
function parseChord(chord: string): { modifiers: number[]; key: number } | null {
  const parts = chord
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  const modifiers: number[] = [];
  for (const part of parts.slice(0, -1)) {
    const code = virtualKeyOf(part);
    if (code === null || (code !== 0x10 && code !== 0x11 && code !== 0x12 && code !== 0x5b)) {
      return null;
    }
    modifiers.push(code);
  }
  const key = virtualKeyOf(parts[parts.length - 1] ?? '');
  if (key === null) return null;
  return { modifiers, key };
}

/* ------------------------------------------------------------------ device */

export type WindowsInputTransportOptions = {
  readonly input: InputOptions;
  /** Optional frame store: when present, receipts carry stored frame refs. */
  readonly frames?: { put(frame: Frame): Promise<FrameRef> };
  /** Current window generation (T11); checked against the lease before each segment. */
  readonly generation?: () => number;
};

export type WindowsDeviceOptions = {
  binding?: Win32BindingLayer;
  query?: WindowQueryBackend;
  /** 前台焦点恢复后端；默认 `Win32Focus`，测试注入替身（Issue #100）。 */
  focus?: FocusRecoveryBackend;
  clock?: () => number;
  /** 无显式 `mode` 时的首选截图方式；默认 `frame_pool`（§6.3 后台首选）。 */
  defaultCaptureMode?: CaptureMode;
  /** 探测阶段黑帧时是否允许回退到另一种截图方式；默认 true（§6.3）。 */
  blackFrameFallback?: boolean;
  /** 排除自身进程；默认 `process.pid`。 */
  selfPid?: number;
  /** 探测断言求值器；由运行时注入（§6.1 `ProbeVerifier`）。 */
  verifier?: ProbeVerifier;
};

/**
 * 默认超时（毫秒）。TRD §6.1 的数值标注为"估算，待实测"；本机实测
 * 控制器连接 ≈2.1s、1920×1013 截图 ≈2.0s，按实测上调，避免每次都撞默认超时。
 *
 * `queryWindowState` 覆盖「就绪 30s + 单次查询 10s」的最坏路径：冷机首次查询要先
 * 等 PowerShell 宿主启动/重启，外层预算不能再先抛 `DEVICE_TIMEOUT`。
 */
const DEFAULT_TIMEOUTS = {
  listWindows: 3000,
  bind: 8000,
  screenshot: 8000,
  input: 3000,
  queryWindowState: 40_000,
  probe: 60_000,
  probePerMode: 10_000,
} as const;

const PROBE_MODE_ORDER: readonly InputMode[] = [
  'post_message',
  'send_message_with_window_pos',
  'anchored_touch',
  'foreground',
];

const KEYBOARD_CAPABLE: readonly InputMode[] = [
  'post_message',
  'send_message_with_window_pos',
  'foreground',
];

const ASPECT_TOLERANCE = 0.01;

export class WindowsDevice implements DevicePort {
  private readonly binding: Win32BindingLayer;
  private readonly query: WindowQueryBackend;
  private readonly focus: FocusRecoveryBackend;
  private readonly clock: () => number;
  private readonly defaultCapture: CaptureMode;
  private readonly blackFrameFallback: boolean;
  private readonly selfPid: number;
  private readonly probeVerifier: ProbeVerifier | undefined;

  private readonly controllers = new Map<string, BoundController>();
  private readonly cancellation = new AbortController();

  private capabilitiesCache: DeviceCapabilities | undefined;
  private bound: WindowBinding | undefined;
  private boundRawHandle: string | undefined;
  private lastFrame: { width: number; height: number } | undefined;
  private lastFrameHash: string | undefined;
  private cancelled = false;
  private cancelReasonValue: CancelReason | undefined;
  private sendCount = 0;
  private lastPointer: RelPoint | undefined;

  constructor(options: WindowsDeviceOptions = {}) {
    this.binding = options.binding ?? new MaaBindingLayer();
    this.query = options.query ?? new Win32Query();
    this.focus = options.focus ?? new Win32Focus();
    this.clock = options.clock ?? Date.now;
    this.defaultCapture = options.defaultCaptureMode ?? 'frame_pool';
    this.blackFrameFallback = options.blackFrameFallback ?? true;
    this.selfPid = options.selfPid ?? process.pid;
    this.probeVerifier = options.verifier;
  }

  /* ----------------------------------------------------------- test hooks */

  /** 已调用底层发送接口的次数（`sent` + `unknown`）。 */
  get dispatchedCount(): number {
    return this.sendCount;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  get lastCancelReason(): CancelReason | undefined {
    return this.cancelReasonValue;
  }

  /** 释放全部控制器与只读查询宿主；不发送任何输入。 */
  async dispose(): Promise<void> {
    this.clearBindingState();
    await this.query.close();
    await this.focus.close();
  }

  /** Ensure a lease still names the current logical binding, not merely its HWND. */
  assertActiveBinding(binding: WindowBinding): void {
    if (this.bound?.bindingId !== binding.bindingId) {
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'requested binding is no longer the active Windows window',
      );
    }
  }

  /* ---------------------------------------------------------------- port */

  capabilities(): DeviceCapabilities {
    if (this.capabilitiesCache !== undefined) return this.capabilitiesCache;
    const env = this.binding.environment();
    const windowsBuild = env.windowsBuild;
    const anchoredTouch = supportsAnchoredTouch(windowsBuild);

    const capabilities = deviceCapabilitiesSchema.parse({
      platform: 'windows',
      captureModes: ['frame_pool', 'print_window'],
      inputModes: [...PROBE_MODE_ORDER],
      anchoredTouchAvailability: anchoredTouch ? 'available' : 'unavailable',
      ...(anchoredTouch ? {} : { anchoredTouchUnavailableReason: 'windows_too_old' }),
      maaFrameworkVersion: env.maa,
      piVersion: env.piVersion,
      binding: env.binding,
      windowsBuild,
    });
    this.capabilitiesCache = capabilities;
    return capabilities;
  }

  async listWindows(filter: WindowFilter): Promise<WindowSummary[]> {
    this.assertNotCancelled();
    const includeMinimized = filter.includeMinimized ?? false;
    const raw = await this.withTimeout(
      this.binding.find(),
      DEFAULT_TIMEOUTS.listWindows,
      'listWindows',
    );

    const summaries: WindowSummary[] = [];
    let queried = 0;
    let queryFailures = 0;

    for (const window of raw) {
      const facts = await this.query.query(window.hwndHex);
      queried += 1;
      if (facts === null || !facts.exists) {
        queryFailures += 1;
        continue;
      }
      // §6.2 筛选：排除自身、不可见、工具窗口、UWP/商店应用、零客户区。
      if (facts.pid === this.selfPid) continue;
      if (!facts.visible) continue;
      if (facts.toolWindow) continue;
      if (facts.className === 'ApplicationFrameWindow') continue;
      if (facts.clientArea.width <= 0 || facts.clientArea.height <= 0) continue;
      if (facts.minimized && !includeMinimized) continue;
      if (filter.className !== undefined && window.className !== filter.className) continue;
      if (
        filter.processName !== undefined &&
        (facts.processName ?? '').toLowerCase() !== filter.processName.toLowerCase()
      ) {
        continue;
      }

      summaries.push(
        windowSummarySchema.parse({
          hwndHex: window.hwndHex,
          pid: facts.pid,
          title: facts.title || window.title,
          className: window.className,
          processName: facts.processName ?? window.className,
          clientArea: { ...facts.clientArea },
          dpi: facts.dpi,
          minimized: facts.minimized,
        }),
      );
    }

    if (summaries.length === 0) {
      throw new CapyAgentError(
        ERROR.DEVICE_WINDOW_NOT_FOUND,
        queryFailures === queried && queried > 0
          ? 'read-only window query unavailable for every candidate window'
          : 'no window matches the filter',
      );
    }

    // §6.2 排序：档案匹配者优先，其次客户区面积降序。
    summaries.sort(
      (a, b) =>
        Number(b.clientArea.width * b.clientArea.height) -
        Number(a.clientArea.width * a.clientArea.height),
    );
    return summaries;
  }

  async bind(target: WindowTarget): Promise<WindowBinding> {
    this.assertNotCancelled();
    const raw = await this.withTimeout(this.binding.find(), DEFAULT_TIMEOUTS.bind, 'bind');
    const candidate = raw.find((window) => window.hwndHex === target.hwndHex);
    if (candidate === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_WINDOW_NOT_FOUND,
        `no window with hwnd ${target.hwndHex}`,
      );
    }

    const facts = await this.query.query(target.hwndHex);
    if (facts === null) {
      throw new CapyAgentError(
        ERROR.DEVICE_CAPTURE_FAILED,
        'read-only window query is unavailable; binding cannot be validated',
      );
    }
    if (!facts.exists) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_NOT_FOUND, 'target window disappeared');
    }
    if (facts.pid === this.selfPid) {
      throw new CapyAgentError(
        ERROR.DEVICE_WINDOW_NOT_FOUND,
        'refusing to bind to the host process',
      );
    }

    const expected = target.expected;
    if (
      expected?.processName !== undefined &&
      (facts.processName ?? '').toLowerCase() !== expected.processName.toLowerCase()
    ) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'process name does not match');
    }
    if (expected?.className !== undefined && candidate.className !== expected.className) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'window class does not match');
    }

    // 句柄复用识别：同一 hwnd 上 pid 或进程启动时间变了，就是另一个窗口。
    if (
      this.bound !== undefined &&
      this.bound.hwndHex === target.hwndHex &&
      (this.bound.pid !== facts.pid ||
        (this.bound.processStartedAt !== undefined &&
          facts.processStartedAt !== null &&
          this.bound.processStartedAt !== facts.processStartedAt))
    ) {
      this.invalidateBinding(this.bound);
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'hwnd was reused by another process instance',
      );
    }

    const windowMode: WindowMode = facts.hasCaption ? 'windowed' : 'borderless';
    const binding = windowBindingSchema.parse({
      bindingId: randomUUID(),
      hwndHex: target.hwndHex,
      pid: facts.pid,
      ...(facts.processStartedAt !== null ? { processStartedAt: facts.processStartedAt } : {}),
      title: facts.title || candidate.title,
      className: candidate.className,
      processName: facts.processName ?? candidate.className,
      ...(facts.processName !== null
        ? {
            exeIdentity: {
              pathStem: facts.processName,
              ...(facts.exeVersion !== null ? { version: facts.exeVersion } : {}),
            },
          }
        : {}),
      clientArea: { ...facts.clientArea },
      dpi: facts.dpi,
      windowMode,
      minimized: facts.minimized,
      ...(facts.monitor !== null
        ? {
            monitor: {
              bounds: { ...facts.monitor.bounds },
              primary: facts.monitor.primary,
            },
          }
        : {}),
      boundAt: this.nowIso(),
    });

    this.clearBindingState();
    this.bound = binding;
    this.boundRawHandle = candidate.rawHandle;
    return binding;
  }

  async screenshot(opts: ScreenshotOptions = {}): Promise<Frame> {
    this.assertNotCancelled();
    const signal = this.combinedSignal(opts.signal);
    if (signal.aborted) throw cancelledError(this.cancelReasonValue);

    const binding = this.requireBinding();
    await this.assertBindingIntact();

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUTS.screenshot;
    const modes: CaptureMode[] =
      opts.mode !== undefined
        ? [opts.mode]
        : this.blackFrameFallback
          ? uniqueCaptureOrder(this.defaultCapture)
          : [this.defaultCapture];

    let lastError: unknown;
    for (const [index, mode] of modes.entries()) {
      const started = this.clock();
      try {
        const frame = await this.captureOnce(binding, mode, opts, timeoutMs, signal, started);
        if (index + 1 < modes.length && opts.mode === undefined) {
          // 黑帧回退：只在探测阶段默认链上发生一次，且 Frame.mode 记录实际方式（§6.3）。
          const decoded = decodePng(frame.data);
          if (decoded !== null && isUniformFrame(decoded) !== true) {
            this.lastFrameHash = frame.contentHash;
            return frame;
          }
          lastError = new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'frame is uniform', {
            detail: 'black_frame',
          });
          continue;
        }
        this.lastFrameHash = frame.contentHash;
        return frame;
      } catch (error) {
        lastError = error;
        if (!(error instanceof CapyAgentError)) throw error;
        if (
          error.code === ERROR.DEVICE_CANCELLED ||
          error.code === ERROR.DEVICE_WINDOW_LOST ||
          error.code === ERROR.DEVICE_BINDING_MISMATCH ||
          error.code === ERROR.DEVICE_GEOMETRY_UNSUPPORTED ||
          error.code === ERROR.DEVICE_TIMEOUT
        ) {
          throw error;
        }
        if (index + 1 >= modes.length) throw error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'screenshot failed');
  }

  async screenshotStable(opts: StableScreenshotOptions = {}): Promise<StableFrame> {
    this.assertNotCancelled();
    const parsed = stableScreenshotOptionsSchema.parse(opts);
    const signal = this.combinedSignal(parsed.signal);
    if (signal.aborted) throw cancelledError(this.cancelReasonValue);
    this.requireBinding();
    await this.assertBindingIntact();

    return captureStableFrame({
      capture: () => this.screenshot({ signal }),
      wait: (ms) => this.wait(ms, signal),
      now: this.clock,
      ...(parsed.since !== undefined
        ? { referenceHash: parsed.since.sha256 }
        : this.lastFrameHash !== undefined
          ? { referenceHash: this.lastFrameHash }
          : {}),
      ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
      ...(parsed.pollIntervalMs !== undefined ? { pollIntervalMs: parsed.pollIntervalMs } : {}),
    });
  }

  async click(point: { x: number; y: number }, opts: InputOptions): Promise<InputDispatchResult> {
    const button = opts.button ?? 'left';
    const count = opts.count ?? 1;
    const gapSignal = this.combinedSignal(opts.signal);
    return this.dispatchInput('click', opts, point, async (controller, target) => {
      for (let index = 0; index < count; index += 1) {
        if (button === 'left') {
          await controller.click(target.x, target.y);
        } else if (controller.clickButton !== undefined) {
          await controller.clickButton(button, target.x, target.y);
        } else {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `binding does not expose the ${button} mouse button`,
          );
        }
        if (index + 1 < count) await delayWithSignal(40, gapSignal);
      }
    });
  }

  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    opts: DragOptions,
  ): Promise<InputDispatchResult> {
    // 总时长与步数：缺省 500ms / 24 步，均为估算值（TRD 未固定）。
    const steps = opts.steps ?? 24;
    const durationMs = opts.durationMs ?? 500;
    const stepDelayMs = Math.max(1, Math.round(durationMs / steps));
    const button = opts.button ?? 'left';
    return this.dispatchInput('drag', opts, from, async (controller, start) => {
      const frame = this.assertFrameGeometry();
      const end = { x: Math.round(to.x * frame.width), y: Math.round(to.y * frame.height) };
      if (button === 'left') {
        await controller.touchDrag(start.x, start.y, end.x, end.y, steps, stepDelayMs);
      } else if (controller.pointerDrag !== undefined) {
        await controller.pointerDrag(start.x, start.y, end.x, end.y, button, steps, stepDelayMs);
      } else {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          `binding does not expose ${button}-button drag`,
        );
      }
    });
  }

  async key(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    if (keys.length === 0) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'key() needs at least one key');
    }
    const chords = keys.map(parseChord);
    if (chords.some((chord) => chord === null)) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        `unknown key name in ${JSON.stringify(keys)}`,
      );
    }

    return this.dispatchInput('key', opts, undefined, async (controller) => {
      for (const chord of chords) {
        if (chord === null) continue;
        for (const modifier of chord.modifiers) await controller.keyDown(modifier);
        try {
          await controller.keyDown(chord.key);
          await controller.keyUp(chord.key);
        } finally {
          for (const modifier of [...chord.modifiers].reverse()) await controller.keyUp(modifier);
        }
      }
    });
  }

  /** Bounded long-press; the key is always released in `finally`. */
  async hold(key: string, durationMs: number, opts: InputOptions): Promise<InputDispatchResult> {
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 10_000) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'hold durationMs must be within (0, 10000]',
      );
    }
    const chord = parseChord(key);
    if (chord === null) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown key name in ${key}`);
    }
    const combined = this.combinedSignal(opts.signal);
    const timeout = Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUTS.input, durationMs + 1_500);
    return this.dispatchInput(
      'hold',
      { ...opts, timeoutMs: timeout },
      undefined,
      async (controller) => {
        const pressed: number[] = [];
        try {
          for (const modifier of chord.modifiers) {
            await controller.keyDown(modifier);
            pressed.push(modifier);
          }
          await controller.keyDown(chord.key);
          pressed.push(chord.key);
          await delayWithSignal(durationMs, combined);
        } finally {
          for (const code of pressed.reverse()) {
            await controller.keyUp(code).catch(() => undefined);
          }
        }
      },
    );
  }

  /** Bounded mouse-button hold; the button is always released in `finally`. */
  async holdButton(
    button: MouseButton,
    durationMs: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult> {
    if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 10_000) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'hold durationMs must be within (0, 10000]',
      );
    }
    const combined = this.combinedSignal(opts.signal);
    const timeout = Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUTS.input, durationMs + 1_500);
    const point = this.lastPointer;
    if (point === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        'pointer position is unknown for a mouse-button hold',
      );
    }
    return this.dispatchInput(
      'hold',
      { ...opts, timeoutMs: timeout },
      point,
      async (controller, target) => {
        if (controller.pointerDown === undefined || controller.pointerUp === undefined) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `binding does not expose ${button}-button hold`,
          );
        }
        let down = false;
        try {
          await controller.pointerDown(button, target.x, target.y);
          down = true;
          await delayWithSignal(durationMs, combined);
        } finally {
          if (down) {
            try {
              await controller.pointerUp(button);
            } catch {
              // Caller (InputSession) treats a release failure as write-disabled;
              // keeping the original error is not possible after a clean timeout.
            }
          }
        }
      },
    );
  }

  /** Multiple keys held together; release order is the reverse of press order. */
  async chord(keys: string[], opts: InputOptions): Promise<InputDispatchResult> {
    if (keys.length < 2) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'chord() needs at least two keys');
    }
    const codes: number[] = [];
    for (const key of keys) {
      const chord = parseChord(key);
      if (chord === null) {
        throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, `unknown key name in ${key}`);
      }
      for (const code of [...chord.modifiers, chord.key]) {
        if (!codes.includes(code)) codes.push(code);
      }
    }
    return this.dispatchInput('chord', opts, undefined, async (controller) => {
      const pressed: number[] = [];
      try {
        for (const code of codes) {
          await controller.keyDown(code);
          pressed.push(code);
        }
      } finally {
        for (const code of pressed.reverse()) {
          await controller.keyUp(code).catch(() => undefined);
        }
      }
    });
  }

  async move(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult> {
    if (
      !Number.isInteger(delta.dx) ||
      !Number.isInteger(delta.dy) ||
      Math.abs(delta.dx) > 4096 ||
      Math.abs(delta.dy) > 4096 ||
      (delta.dx === 0 && delta.dy === 0)
    ) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'move delta is out of bounds');
    }
    return this.dispatchInput('move', opts, undefined, async (controller) => {
      await controller.relativeMove(delta.dx, delta.dy);
    });
  }

  async wheel(delta: { dx: number; dy: number }, opts: InputOptions): Promise<InputDispatchResult> {
    if (
      !Number.isInteger(delta.dx) ||
      !Number.isInteger(delta.dy) ||
      Math.abs(delta.dx) > 1200 ||
      Math.abs(delta.dy) > 1200 ||
      (delta.dx === 0 && delta.dy === 0)
    ) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'wheel delta is out of bounds');
    }
    return this.dispatchInput('wheel', opts, undefined, async (controller) => {
      await controller.scroll(delta.dx, delta.dy);
    });
  }

  async moveTo(to: RelPoint, durationMs: number, opts: InputOptions): Promise<InputDispatchResult> {
    if (!Number.isFinite(durationMs) || durationMs < 20 || durationMs > 5000) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'move durationMs must be within [20, 5000]',
      );
    }
    return this.dispatchInput('move', opts, to, async (controller, target) => {
      if (controller.movePointer === undefined) {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          'binding does not expose absolute pointer movement',
        );
      }
      await controller.movePointer(target.x, target.y);
    });
  }

  async wheelAt(
    point: RelPoint,
    axis: InputAxis,
    steps: number,
    opts: InputOptions,
  ): Promise<InputDispatchResult> {
    if (!Number.isInteger(steps) || steps === 0 || Math.abs(steps) > 12) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'wheel steps must be within -12..12');
    }
    const delta = steps * 120;
    return this.dispatchInput('wheel', opts, point, async (controller) => {
      await controller.scroll(axis === 'horizontal' ? delta : 0, axis === 'vertical' ? delta : 0);
    });
  }

  async typeText(text: string, opts: InputOptions): Promise<InputDispatchResult> {
    if (text.length === 0 || text.length > 1024) {
      throw new CapyAgentError(ERROR.CONTRACT_PARAM_INVALID, 'typeText needs 1..1024 characters');
    }
    return this.dispatchInput('typeText', opts, undefined, async (controller) => {
      if (controller.typeText === undefined) {
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          'binding does not expose text input',
        );
      }
      await controller.typeText(text);
    });
  }

  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    this.assertNotCancelled();
    if (!Number.isFinite(ms) || ms < 0) {
      throw new CapyAgentError(
        ERROR.CONTRACT_PARAM_INVALID,
        'wait() needs a non-negative duration',
      );
    }
    const combined = this.combinedSignal(signal);
    await new Promise<void>((resolve, reject) => {
      if (combined.aborted) {
        reject(cancelledError(this.cancelReasonValue));
        return;
      }
      const timer = setTimeout(() => {
        combined.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(cancelledError(this.cancelReasonValue));
      };
      combined.addEventListener('abort', onAbort, { once: true });
    });
  }

  async queryWindowState(): Promise<WindowState> {
    this.assertNotCancelled();
    const binding = this.requireBinding();
    const facts = await this.withTimeout(
      this.query.query(binding.hwndHex),
      DEFAULT_TIMEOUTS.queryWindowState,
      'queryWindowState',
    );
    this.assertActiveBinding(binding);
    if (facts === null) {
      throw new CapyAgentError(
        ERROR.DEVICE_TIMEOUT,
        'read-only window query did not answer; state is unavailable',
      );
    }
    this.assertWindowFactsMatchBinding(binding, facts);
    const state = buildWindowState(facts, this.nowIso());
    if (state === null) {
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'bound window no longer exists');
    }
    return windowStateSchema.parse(state);
  }

  async probeInput(plan: ProbePlan, signal?: AbortSignal): Promise<InputProbeResult> {
    this.assertNotCancelled();
    if (this.bound === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'probe needs a bound window');
    }
    const cacheKeyHash = hashProbeCacheKey(plan.cacheKey);

    // §6.4/§6.9A：无安全目标时不发送任何探测点击。
    if (plan.target === undefined) {
      return inputProbeResultSchema.parse({
        status: 'unverified',
        inputMode: 'unverified',
        keyMode: 'unverified',
        captureMode: this.defaultCapture,
        cacheHit: false,
        cacheKeyHash,
        anchoredTouch: this.anchoredTouchOutcome(),
        attempts: [],
        decidedAt: this.nowIso(),
      });
    }

    const deadline = this.clock() + DEFAULT_TIMEOUTS.probe;
    try {
      return await this.runProbe(plan, plan.target, cacheKeyHash, signal, deadline);
    } catch (error) {
      if (error instanceof CapyAgentError) {
        if (error.code === ERROR.DEVICE_CANCELLED || error.code === ERROR.DEVICE_PROBE_FAILED) {
          throw error;
        }
        if (error.code === ERROR.DEVICE_WINDOW_LOST) {
          throw new CapyAgentError(ERROR.DEVICE_PROBE_FAILED, 'window lost during probe', {
            cause: error,
          });
        }
      }
      throw new CapyAgentError(ERROR.DEVICE_PROBE_FAILED, 'probe failed', { cause: error });
    }
  }

  cancel(reason: CancelReason): void {
    this.cancelled = true;
    this.cancelReasonValue = reason;
    this.cancellation.abort();
    this.clearBindingState();
  }

  /**
   * Build the trusted-host transport used by `InputSession` (T13). Every
   * segment re-checks lease identity, generation, focus and geometry; missing
   * pointer/text primitives fail closed instead of falling back silently.
   */
  createInputTransport(options: WindowsInputTransportOptions): InputTransport {
    const inputOpts: InputOptions = { ...options.input };
    let controllerPromise: Promise<BoundController> | undefined;
    let pressedButton: MouseButton | undefined;

    const ensureController = async (): Promise<BoundController> => {
      this.assertNotCancelled();
      this.assertInputAllowed(inputOpts);
      this.requireBinding();
      if (controllerPromise === undefined) {
        controllerPromise = (async () => {
          const controller = this.controllerFor(this.defaultCapture, inputOpts.mode);
          await controller.connect();
          return controller;
        })();
        controllerPromise.catch(() => {
          controllerPromise = undefined;
        });
      }
      return controllerPromise;
    };

    const toPixels = (point: RelPoint): { x: number; y: number } => {
      if (
        !Number.isFinite(point.x) ||
        !Number.isFinite(point.y) ||
        point.x < 0 ||
        point.x > 1 ||
        point.y < 0 ||
        point.y > 1
      ) {
        throw new CapyAgentError(
          ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
          `relative point (${point.x}, ${point.y}) is outside 0-1`,
        );
      }
      const frame = this.assertFrameGeometry();
      const converted = {
        x: Math.round(point.x * frame.width),
        y: Math.round(point.y * frame.height),
      };
      this.lastPointer = { x: point.x, y: point.y };
      return converted;
    };

    return {
      mode: inputOpts.mode,
      check: async (lease: WindowLease): Promise<void> => {
        this.assertNotCancelled();
        this.assertInputAllowed(inputOpts);
        const binding = this.requireBinding();
        if (
          !sameWindowHandle(binding.hwndHex, lease.windowKey.hwndHex) ||
          binding.pid !== lease.windowKey.pid
        ) {
          throw new CapyAgentError(
            ERROR.DEVICE_BINDING_MISMATCH,
            'lease window identity does not match the bound window',
          );
        }
        if (
          binding.processStartedAt !== undefined &&
          binding.processStartedAt !== lease.windowKey.processStartedAt
        ) {
          throw new CapyAgentError(
            ERROR.DEVICE_BINDING_MISMATCH,
            'lease belongs to a previous process instance',
          );
        }
        if (
          options.generation !== undefined &&
          options.generation() !== lease.windowKey.generation
        ) {
          throw new CapyAgentError(
            ERROR.DEVICE_BINDING_MISMATCH,
            'lease generation is stale for this window',
          );
        }
        const facts = await this.assertBindingIntact();
        if (facts === null) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            'read-only window query unavailable; cannot confirm focus before input',
            { detail: 'focus_occupied' },
          );
        }
        if (facts.minimized) {
          throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'bound window is minimized');
        }
        if (!sameWindowHandle(facts.foregroundHwndHex, binding.hwndHex)) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            'target window lost foreground focus before input',
            { detail: 'focus_occupied' },
          );
        }
      },
      press: async (input: HeldInput, point: RelPoint | undefined, signal: AbortSignal) => {
        if (signal.aborted) throw cancelledError(this.cancelReasonValue);
        const controller = await ensureController();
        if (input.kind === 'key') {
          const chord = parseChord(input.key);
          if (chord === null) {
            throw new CapyAgentError(
              ERROR.CONTRACT_PARAM_INVALID,
              `unknown key name in ${input.key}`,
            );
          }
          for (const modifier of chord.modifiers) await controller.keyDown(modifier);
          await controller.keyDown(chord.key);
          return;
        }
        const target = point ?? this.lastPointer;
        if (target === undefined) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            'pointer position is unknown for a mouse-button press',
          );
        }
        const px = toPixels(target);
        if (controller.pointerDown === undefined) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `binding does not expose ${input.button}-button press`,
          );
        }
        await controller.pointerDown(input.button, px.x, px.y);
        pressedButton = input.button;
      },
      release: async (input: HeldInput) => {
        const controller = await ensureController();
        if (input.kind === 'key') {
          const chord = parseChord(input.key);
          if (chord === null) {
            throw new CapyAgentError(
              ERROR.CONTRACT_PARAM_INVALID,
              `unknown key name in ${input.key}`,
            );
          }
          await controller.keyUp(chord.key);
          for (const modifier of [...chord.modifiers].reverse()) await controller.keyUp(modifier);
          return;
        }
        if (controller.pointerUp === undefined) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            `binding does not expose ${input.button}-button release`,
          );
        }
        await controller.pointerUp(input.button);
        if (pressedButton === input.button) pressedButton = undefined;
      },
      move: async (to: RelPoint, _durationMs: number, signal: AbortSignal) => {
        if (signal.aborted) throw cancelledError(this.cancelReasonValue);
        const controller = await ensureController();
        const px = toPixels(to);
        if (pressedButton !== undefined && controller.pointerMove !== undefined) {
          await controller.pointerMove(pressedButton, px.x, px.y);
          return;
        }
        if (controller.movePointer !== undefined) {
          await controller.movePointer(px.x, px.y);
          return;
        }
        throw new CapyAgentError(
          ERROR.DEVICE_INPUT_UNAVAILABLE,
          'binding does not expose absolute pointer movement',
        );
      },
      scroll: async (point: RelPoint, axis: InputAxis, steps: number, signal: AbortSignal) => {
        if (signal.aborted) throw cancelledError(this.cancelReasonValue);
        const controller = await ensureController();
        toPixels(point);
        const delta = steps * 120;
        await controller.scroll(axis === 'horizontal' ? delta : 0, axis === 'vertical' ? delta : 0);
      },
      typeText: async (text: string, signal: AbortSignal) => {
        if (signal.aborted) throw cancelledError(this.cancelReasonValue);
        const controller = await ensureController();
        if (controller.typeText === undefined) {
          throw new CapyAgentError(
            ERROR.DEVICE_INPUT_UNAVAILABLE,
            'binding does not expose text input',
          );
        }
        await controller.typeText(text);
      },
      observe: async (): Promise<InputObservation | undefined> => {
        const binding = this.requireBinding();
        const frame = await this.screenshot();
        const state = await this.queryWindowState();
        const ref = options.frames === undefined ? undefined : await options.frames.put(frame);
        return {
          ...(ref === undefined ? {} : { frame: ref }),
          hwndHex: binding.hwndHex,
          ...(options.generation === undefined ? {} : { generation: options.generation() }),
          clientArea: binding.clientArea,
          dpi: binding.dpi,
          foreground: sameWindowHandle(state.foregroundHwndHex, binding.hwndHex),
          observedAt: this.nowIso(),
        };
      },
    };
  }

  /* ---------------------------------------------------------------- internals */

  private async captureOnce(
    binding: WindowBinding,
    mode: CaptureMode,
    opts: ScreenshotOptions,
    timeoutMs: number,
    signal: AbortSignal,
    started: number,
  ): Promise<Frame> {
    this.assertActiveBinding(binding);
    const controller = this.controllerFor(mode, 'post_message');
    await this.withTimeout(controller.connect(), timeoutMs, 'screenshot.connect', signal);
    this.assertActiveBinding(binding);

    let data: Uint8Array;
    try {
      data = await this.withTimeout(controller.screencap(), timeoutMs, 'screenshot', signal);
    } catch (error) {
      if (error instanceof CapyAgentError) throw error;
      throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'binding screencap failed', {
        cause: error,
        detail: binding.minimized ? 'minimized' : 'decode_failed',
      });
    }
    this.assertActiveBinding(binding);
    const captureMs = Math.max(0, this.clock() - started);

    const decoded = decodePng(data);
    if (decoded === null) {
      throw new CapyAgentError(ERROR.DEVICE_CAPTURE_FAILED, 'frame is not a decodable PNG', {
        detail: 'decode_failed',
      });
    }

    // DPI 虚拟化检查：只读查询的物理客户区与绑定层报告的尺寸必须一致（§6.2）。
    const resolution = controller.resolution();
    if (
      resolution !== null &&
      (Math.abs(resolution.width - binding.clientArea.width) > 1 ||
        Math.abs(resolution.height - binding.clientArea.height) > 1)
    ) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        `binding reports ${resolution.width}x${resolution.height} but the window is ` +
          `${binding.clientArea.width}x${binding.clientArea.height}`,
        { detail: 'dpi_virtualized' },
      );
    }

    // 等比假设：截图空间与客户区 aspect 相对差 ≤1%（§6.5）。
    const clientAspect = binding.clientArea.width / binding.clientArea.height;
    const frameAspect = decoded.width / decoded.height;
    if (Math.abs(frameAspect - clientAspect) / clientAspect > ASPECT_TOLERANCE) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        `frame ${decoded.width}x${decoded.height} is not the same aspect as the client area`,
        { detail: 'aspect_mismatch' },
      );
    }

    let bytes: Uint8Array = data;
    let width = decoded.width;
    let height = decoded.height;
    if (opts.region !== undefined) {
      const region = opts.region;
      if (region.x + region.width > 1 || region.y + region.height > 1) {
        throw new CapyAgentError(
          ERROR.CONTRACT_VALIDATION_FAILED,
          'screenshot region exceeds the screenshot space',
        );
      }
      const x0 = Math.floor(region.x * decoded.width);
      const y0 = Math.floor(region.y * decoded.height);
      const x1 = Math.min(decoded.width, Math.ceil((region.x + region.width) * decoded.width));
      const y1 = Math.min(decoded.height, Math.ceil((region.y + region.height) * decoded.height));
      if (x1 - x0 <= 0 || y1 - y0 <= 0) {
        throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'screenshot region is empty');
      }
      bytes = cropRgb(decoded, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      width = x1 - x0;
      height = y1 - y0;
    }

    // 坐标基准永远是完整截图空间，ROI 只裁剪返回帧（§6.9A）。
    this.lastFrame = { width: decoded.width, height: decoded.height };

    const contentHash = createHash('sha256').update(bytes).digest('hex');
    rememberFrameDigest(bytes, contentHash);
    const frame = frameSchema.parse({
      data: bytes,
      mime: 'image/png',
      width,
      height,
      space: 'screenshot',
      mode,
      capturedAt: this.nowIso(),
      captureMs,
      contentHash,
    });
    return frame;
  }

  private async dispatchInput(
    kind: 'click' | 'key' | 'drag' | 'hold' | 'chord' | 'move' | 'wheel' | 'typeText',
    opts: InputOptions,
    point: { x: number; y: number } | undefined,
    send: (controller: BoundController, target: { x: number; y: number }) => Promise<void>,
  ): Promise<InputDispatchResult> {
    const started = this.clock();
    // 1) 取消 / 绑定 / 窗口 / 方式 / 焦点 / 最小化 / 授权——全部在发送之前。
    this.assertNotCancelled();
    const binding = this.requireBinding();
    const signal = this.combinedSignal(opts.signal);
    if (signal.aborted) {
      return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined);
    }
    let facts: WindowFacts | null;
    try {
      facts = await this.assertBindingIntact();
      this.assertActiveBinding(binding);
    } catch (error) {
      // 窗口在发送前消失：确定未发送，按 not_sent 返回，保留错误码供运行时终止。
      if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_LOST) {
        return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined, error.code);
      }
      throw error;
    }
    this.assertInputAllowed(opts);
    let blocked = this.assertInputTarget(binding, facts, opts.mode);
    if (blocked !== undefined) {
      const canRecover =
        blocked === ERROR.DEVICE_INPUT_UNAVAILABLE &&
        opts.mode === 'foreground' &&
        facts?.exists === true &&
        !facts.minimized &&
        !sameWindowHandle(facts.foregroundHwndHex, binding.hwndHex);
      if (!canRecover) {
        return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined, blocked);
      }
      // Issue #100：仅前台模式、授权已通过、焦点确实在别处时恢复一次。
      // 后台投递方式永不进入这里，绝不抢焦点。
      const recovered = await this.recoverForeground(binding.hwndHex);
      if (!recovered) {
        return this.dispatchResult(
          opts.mode,
          false,
          'not_sent',
          started,
          undefined,
          ERROR.DEVICE_INPUT_UNAVAILABLE,
        );
      }
      try {
        // 恢复后必须重新查询事实：焦点可能被别的窗口抢回，几何也可能变化。
        facts = await this.assertBindingIntact();
        this.assertActiveBinding(binding);
      } catch (error) {
        if (error instanceof CapyAgentError && error.code === ERROR.DEVICE_WINDOW_LOST) {
          return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined, error.code);
        }
        throw error;
      }
      blocked = this.assertInputTarget(this.requireBinding(), facts, opts.mode);
      if (blocked !== undefined) {
        return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined, blocked);
      }
    }
    const frame = this.assertFrameGeometry();

    // 2) 坐标换算只做一次：0–1 × 完整截图空间（§6.5）。
    let target = { x: 0, y: 0 };
    if (point !== undefined) {
      if (
        !Number.isFinite(point.x) ||
        !Number.isFinite(point.y) ||
        point.x < 0 ||
        point.x > 1 ||
        point.y < 0 ||
        point.y > 1
      ) {
        throw new CapyAgentError(
          ERROR.DEVICE_COORDINATE_OUT_OF_BOUNDS,
          `relative point (${point.x}, ${point.y}) is outside 0-1`,
        );
      }
      target = { x: Math.round(point.x * frame.width), y: Math.round(point.y * frame.height) };
      this.lastPointer = { x: point.x, y: point.y };
    }

    // 3) 发送边界：这里之后不再检查取消，取消只影响下一次调用（NFR-03）。
    if (this.cancelled) {
      return this.dispatchResult(opts.mode, false, 'not_sent', started, undefined);
    }

    this.assertActiveBinding(binding);
    const controller = this.controllerFor(this.defaultCapture, opts.mode);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUTS.input;

    this.sendCount += 1;
    let outcome: InputOutcome = 'unknown';
    let errorCode: ErrorCode | undefined;

    try {
      await this.withTimeout(controller.connect(), timeoutMs, `${kind}.connect`, signal);
      this.assertActiveBinding(binding);
      await this.withTimeout(send(controller, target), timeoutMs, kind, signal);
      outcome = 'sent';
    } catch (error) {
      if (error instanceof CapyAgentError) {
        errorCode = error.code;
        if (error.code === ERROR.DEVICE_TIMEOUT || error.code === ERROR.DEVICE_CANCELLED) {
          // 已越过发送边界：可能已发出，按待确认副作用处理（§6.9A）。
          outcome = 'unknown';
        } else {
          throw error;
        }
      } else {
        // 绑定层抛出非契约错误：发送结果不可确认。
        outcome = 'unknown';
        errorCode = ERROR.DEVICE_INPUT_UNAVAILABLE;
      }
    }

    return this.dispatchResult(
      opts.mode,
      true,
      outcome,
      started,
      point !== undefined ? target : undefined,
      errorCode,
    );
  }

  private async runProbe(
    plan: ProbePlan,
    target: NonNullable<ProbePlan['target']>,
    cacheKeyHash: string,
    signal: AbortSignal | undefined,
    deadline: number,
  ): Promise<InputProbeResult> {
    const beforeFrame = await this.screenshot(signal !== undefined ? { signal } : {});
    const beforeWindow = await this.queryWindowState();
    const attempts: ProbeAttempt[] = [];
    let lastAfter: { frame: Frame; window: WindowState } | undefined;

    for (const mode of this.probeModes(plan)) {
      this.assertNotCancelled();
      if (signal?.aborted) throw cancelledError(this.cancelReasonValue);
      if (this.clock() > deadline) {
        throw new CapyAgentError(ERROR.DEVICE_PROBE_FAILED, 'probe exceeded its total budget');
      }

      const opts: InputOptions =
        mode === 'foreground'
          ? {
              mode,
              foregroundConsent: { grantedAt: this.nowIso(), scope: 'probe' },
              timeoutMs: DEFAULT_TIMEOUTS.probePerMode,
              ...(signal !== undefined ? { signal } : {}),
            }
          : {
              mode,
              timeoutMs: DEFAULT_TIMEOUTS.probePerMode,
              ...(signal !== undefined ? { signal } : {}),
            };

      let outcome: InputOutcome = 'not_sent';
      let errorCode: ErrorCode | undefined;
      try {
        const result = await this.click(target.point, opts);
        outcome = result.outcome;
        errorCode = result.errorCode;
      } catch (error) {
        if (!(error instanceof CapyAgentError)) throw error;
        errorCode = error.code;
        if (error.code === ERROR.DEVICE_CANCELLED) throw error;
      }

      let stateChanged = false;
      if (outcome === 'sent') {
        const afterFrame = await this.screenshotStable({
          since: toFrameRef(beforeFrame),
          ...(signal !== undefined ? { signal } : {}),
        });
        const afterWindow = await this.queryWindowState();
        lastAfter = { frame: afterFrame, window: afterWindow };
        if (plan.target !== undefined && this.probeVerifier !== undefined) {
          const verdict = await this.probeVerifier.verifyStateChanged({
            assertions: target.expectChange,
            before: beforeFrame,
            after: afterFrame,
          });
          stateChanged = verdict.passed;
        }
      }

      const after = lastAfter;
      attempts.push({
        mode,
        accepted: stateChanged,
        stateChanged,
        foregroundChanged:
          after !== undefined && after.window.foregroundHwndHex !== beforeWindow.foregroundHwndHex,
        cursorMoved:
          after !== undefined &&
          (after.window.cursor.x !== beforeWindow.cursor.x ||
            after.window.cursor.y !== beforeWindow.cursor.y),
        unexpectedWindowChanges:
          after !== undefined ? unexpectedWindowChanges(beforeWindow, after.window) : [],
        ...(errorCode !== undefined ? { errorCode } : {}),
      });

      if (stateChanged && after !== undefined) {
        const recovery = await recoverProbeTarget({
          recover: target.recover,
          inputMode: mode,
          keyMode: KEYBOARD_CAPABLE.includes(mode) ? mode : 'unverified',
          after: toFrameRef(after.frame),
          ports: {
            click: (point, opts) => this.click(point, opts),
            key: (keys, opts) => this.key(keys, opts),
            screenshotStable: (opts) => this.screenshotStable(opts),
            nowIso: () => this.nowIso(),
            clock: this.clock,
          },
          ...(signal !== undefined ? { signal } : {}),
        });
        return inputProbeResultSchema.parse({
          status: 'verified',
          inputMode: mode,
          keyMode: KEYBOARD_CAPABLE.includes(mode) ? mode : 'unverified',
          captureMode: after.frame.mode,
          cacheHit: false,
          cacheKeyHash,
          anchoredTouch: mode === 'anchored_touch' ? 'verified' : this.anchoredTouchOutcome(),
          attempts,
          before: { frame: toFrameRef(beforeFrame), window: beforeWindow },
          after: { frame: toFrameRef(after.frame), window: after.window },
          recovery,
          decidedAt: this.nowIso(),
        });
      }
    }

    return inputProbeResultSchema.parse({
      status: 'no_accepted_mode',
      inputMode: 'unverified',
      keyMode: 'unverified',
      captureMode: lastAfter?.frame.mode ?? this.defaultCapture,
      cacheHit: false,
      cacheKeyHash,
      anchoredTouch: this.anchoredTouchOutcome(),
      attempts,
      before: { frame: toFrameRef(beforeFrame), window: beforeWindow },
      ...(lastAfter !== undefined
        ? { after: { frame: toFrameRef(lastAfter.frame), window: lastAfter.window } }
        : {}),
      decidedAt: this.nowIso(),
    });
  }

  private probeModes(plan: ProbePlan): InputMode[] {
    const capabilities = this.capabilities();
    return (plan.modes ?? PROBE_MODE_ORDER).filter((mode) => {
      if (!capabilities.inputModes.includes(mode)) return false;
      if (mode === 'anchored_touch' && capabilities.anchoredTouchAvailability !== 'available') {
        return false;
      }
      if (mode === 'foreground' && !plan.allowForeground) return false;
      return true;
    });
  }

  private anchoredTouchOutcome(): 'verified' | 'unavailable' | 'disabled' {
    return this.capabilities().anchoredTouchAvailability === 'unavailable'
      ? 'unavailable'
      : 'disabled';
  }

  private controllerFor(capture: CaptureMode, input: InputMode): BoundController {
    const handle = this.boundRawHandle;
    if (handle === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'no bound window');
    }
    const key = `${capture}|${input}`;
    const existing = this.controllers.get(key);
    if (existing !== undefined) return existing;
    const created = this.binding.create(handle, capture, input);
    this.controllers.set(key, created);
    return created;
  }

  private dropControllers(): void {
    for (const controller of this.controllers.values()) {
      try {
        controller.destroy();
      } catch {
        // 窗口可能已退出。
      }
    }
    this.controllers.clear();
  }

  private clearBindingState(): void {
    this.dropControllers();
    this.bound = undefined;
    this.boundRawHandle = undefined;
    this.lastFrame = undefined;
    this.lastFrameHash = undefined;
    this.lastPointer = undefined;
  }

  private invalidateBinding(binding: WindowBinding): void {
    if (this.bound?.bindingId !== binding.bindingId) return;
    this.clearBindingState();
  }

  private requireBinding(): WindowBinding {
    if (this.bound === undefined) {
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'no window is bound');
    }
    return this.bound;
  }

  /** 每次操作前重做绑定校验：存在、pid、类名、进程启动时间（§6.2）。 */
  private async assertBindingIntact(): Promise<WindowFacts | null> {
    const binding = this.requireBinding();
    const facts: WindowFacts | null = await this.query.query(binding.hwndHex);
    this.assertActiveBinding(binding);
    if (facts === null) return null; // 只读查询不可用时不阻断，几何与发送仍由绑定层校验。
    this.assertWindowFactsMatchBinding(binding, facts);
    if (
      facts.clientArea.width !== binding.clientArea.width ||
      facts.clientArea.height !== binding.clientArea.height
    ) {
      this.bound = {
        ...binding,
        clientArea: { ...facts.clientArea },
        dpi: facts.dpi,
        minimized: facts.minimized,
      };
    }
    return facts;
  }

  private assertWindowFactsMatchBinding(binding: WindowBinding, facts: WindowFacts): void {
    if (!facts.exists) {
      this.invalidateBinding(binding);
      throw new CapyAgentError(ERROR.DEVICE_WINDOW_LOST, 'bound window no longer exists');
    }
    if (facts.pid !== binding.pid) {
      this.invalidateBinding(binding);
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        `hwnd is owned by pid ${facts.pid}, expected ${binding.pid}`,
      );
    }
    if (facts.className !== binding.className) {
      this.invalidateBinding(binding);
      throw new CapyAgentError(ERROR.DEVICE_BINDING_MISMATCH, 'window class changed since bind');
    }
    if (
      binding.processStartedAt !== undefined &&
      facts.processStartedAt !== null &&
      facts.processStartedAt !== binding.processStartedAt
    ) {
      this.invalidateBinding(binding);
      throw new CapyAgentError(
        ERROR.DEVICE_BINDING_MISMATCH,
        'process instance changed since bind (hwnd reuse)',
      );
    }
  }

  private assertInputAllowed(opts: InputOptions): void {
    const capabilities = this.capabilities();
    if (!capabilities.inputModes.includes(opts.mode)) {
      throw new CapyAgentError(
        ERROR.DEVICE_INPUT_UNAVAILABLE,
        `input mode ${opts.mode} is not exposed by the binding layer`,
      );
    }
    if (opts.mode === 'anchored_touch' && capabilities.anchoredTouchAvailability !== 'available') {
      throw new CapyAgentError(ERROR.DEVICE_INPUT_UNAVAILABLE, 'anchored_touch is unavailable');
    }
    if (opts.mode === 'foreground' && opts.foregroundConsent === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_FOREGROUND_NOT_ALLOWED,
        'foreground input needs explicit consent for this run',
      );
    }
  }

  /**
   * 前台焦点恢复（Issue #100）：最多调用一次注入后端；后端契约上不抛错，
   * 这里仍兜底把任何异常视为未恢复，保证发送前 fail-closed。
   */
  private async recoverForeground(hwndHex: string): Promise<boolean> {
    try {
      const result = await this.focus.recover(hwndHex);
      return result.recovered;
    } catch {
      return false;
    }
  }

  /**
   * 发送前的模式化目标检查（§6.4、Issue #94/#100）：
   * - 窗口丢失/最小化：确定未发送，返回 `not_sent`；
   * - `foreground` 依赖系统前台焦点：焦点不在绑定窗口时先走一次恢复（#100），
   *   恢复仍失败才拒绝；
   * - `post_message` / `send_message_with_window_pos` 是后台投递，焦点在别处仍可送达，
   *   不能按焦点拒绝，否则会把已送达误报为 `not_sent` 并触发重复输入；
   * - `anchored_touch` 不加焦点门槛，遮挡/置顶仍由绑定层与探测副作用判定负责。
   */
  private assertInputTarget(
    binding: WindowBinding,
    facts: WindowFacts | null,
    mode: InputMode,
  ): ErrorCode | undefined {
    if (facts !== null && !facts.exists) return ERROR.DEVICE_WINDOW_LOST;
    if (facts?.minimized ?? binding.minimized) return ERROR.DEVICE_INPUT_UNAVAILABLE;
    if (mode !== 'foreground') return undefined;
    // 只读查询不可用时无法证明焦点，前台模式 fail-closed（§6.4）。
    if (facts === null) return ERROR.DEVICE_INPUT_UNAVAILABLE;
    return sameWindowHandle(facts.foregroundHwndHex, binding.hwndHex)
      ? undefined
      : ERROR.DEVICE_INPUT_UNAVAILABLE;
  }

  /** 输入必须有当轮帧，且帧尺寸自上次截图后未变化（§6.5 几何时效）。 */
  private assertFrameGeometry(): { width: number; height: number } {
    const frame = this.lastFrame;
    if (frame === undefined) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        'no screenshot yet; observe before acting',
        { detail: 'frame_size_changed' },
      );
    }
    const binding = this.requireBinding();
    const aspect = frame.width / frame.height;
    const clientAspect = binding.clientArea.width / binding.clientArea.height;
    if (Math.abs(aspect - clientAspect) / clientAspect > ASPECT_TOLERANCE) {
      throw new CapyAgentError(
        ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
        'frame size no longer matches the client area; observe again',
        { detail: 'frame_size_changed' },
      );
    }
    return frame;
  }

  /** `point` 是实际发送的截图空间像素坐标（§6.1 `InputDispatchResult.point`）。 */
  private dispatchResult(
    mode: InputMode,
    dispatched: boolean,
    outcome: InputOutcome,
    started: number,
    point: { x: number; y: number } | undefined,
    errorCode?: ErrorCode,
  ): InputDispatchResult {
    return inputDispatchResultSchema.parse({
      mode,
      dispatched,
      outcome,
      ...(point !== undefined ? { point: { x: point.x, y: point.y } } : {}),
      at: this.nowIso(),
      dispatchMs: Math.max(0, this.clock() - started),
      ...(errorCode !== undefined ? { errorCode } : {}),
    });
  }

  private async withTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw cancelledError(this.cancelReasonValue);
    const { promise: gate, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      reject(new CapyAgentError(ERROR.DEVICE_TIMEOUT, `${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    const onAbort = (): void => {
      reject(cancelledError(this.cancelReasonValue));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    });
    return gate;
  }

  private combinedSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined
      ? this.cancellation.signal
      : AbortSignal.any([signal, this.cancellation.signal]);
  }

  private assertNotCancelled(): void {
    if (this.cancelled) throw cancelledError(this.cancelReasonValue);
  }

  private nowIso(): string {
    return new Date(this.clock()).toISOString();
  }
}

/* ------------------------------------------------------------------ helpers */

function cancelledError(reason: CancelReason | undefined): CapyAgentError {
  return new CapyAgentError(ERROR.DEVICE_CANCELLED, `device cancelled (${reason ?? 'unknown'})`);
}

/** Abortable sleep used by bounded hold; rejects with the device cancelled error. */
function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelledError(undefined));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelledError(undefined));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function uniqueCaptureOrder(first: CaptureMode): CaptureMode[] {
  return first === 'frame_pool' ? ['frame_pool', 'print_window'] : ['print_window', 'frame_pool'];
}

/** 比较两个 `0x` 句柄字符串；大小写/前导零不同仍视为同一窗口。 */
function sameWindowHandle(a: string, b: string): boolean {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return a.toLowerCase() === b.toLowerCase();
  }
}

/** `anchored_touch` 需要 Windows 10 1809（build 17763）及以上（PRD §8.3）。 */
function supportsAnchoredTouch(windowsBuild: string): boolean {
  const [major = 0, minor = 0, build = 0] = windowsBuild.split('.').map(Number);
  if (major > 10) return true;
  if (major < 10) return false;
  if (minor > 0) return true;
  return build >= 17763;
}

function unexpectedWindowChanges(before: WindowState, after: WindowState): string[] {
  const changes: string[] = [];
  if (before.topmost !== after.topmost) changes.push('topmost');
  if (before.zOrderKey !== after.zOrderKey) changes.push('z_order');
  if (before.layered !== after.layered) changes.push('layered');
  if (before.opacity !== after.opacity) changes.push('opacity');
  if (
    before.clientArea.width !== after.clientArea.width ||
    before.clientArea.height !== after.clientArea.height
  ) {
    changes.push('client_area');
  }
  if (before.minimized !== after.minimized) changes.push('minimized');
  return changes;
}

function toFrameRef(frame: Frame): {
  sha256: string;
  relPath: string;
  width: number;
  height: number;
  space: 'screenshot';
  kind: 'full';
  capturedAt: string;
} {
  return {
    sha256: frame.contentHash,
    relPath: `device/frames/${frame.contentHash}.png`,
    width: frame.width,
    height: frame.height,
    space: 'screenshot',
    kind: 'full',
    capturedAt: frame.capturedAt,
  };
}
