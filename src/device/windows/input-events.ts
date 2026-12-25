import { CapyAgentError, ERROR } from '../../contracts/errors.js';

/**
 * 人工录制的输入事件层（LY-03、PRD §3.1「人工操作并记录」）。
 *
 * 输入来自 `resources/input-hook/hook.ps1` 的 JSONL：只读低级钩子，只有目标窗口在
 * 前台时才写事件。本文件只做两件事：
 *
 *   1. 把一行 JSON 严格解析成 `HookEvent`（外部线格式，字段缺失/越界都显式报错）；
 *   2. 把事件流合并成动作：down/up 合成一次点击或一次按键，和弦按键合并成
 *      `Ctrl+a` 这样的一个动作，动作之间的空档超过阈值就插一个 `wait`。
 *
 * 设备层不引 zod（TRD §2.5 分层），因此这里用手写校验；校验失败的字段名会进错误
 * 消息，不做静默丢弃。
 */

/* --------------------------------------------------------------- wire format */

export type HookClientRect = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type HookStart = {
  readonly t: 'start';
  readonly hwnd: string;
  readonly pid: number;
  readonly client: HookClientRect;
  readonly dpi: number;
  readonly at: string;
};

export type HookFocus = {
  readonly t: 'focus';
  readonly focused: boolean;
  readonly at: string;
};

export type HookMouse = {
  readonly t: 'mouse';
  readonly button: 'left' | 'right' | 'middle';
  readonly down: boolean;
  /** 客户区内 0–1 归一化坐标。 */
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
  readonly sx: number;
  readonly sy: number;
  readonly injected: boolean;
  readonly at: string;
  readonly elapsedMs: number;
};

export type HookKey = {
  readonly t: 'key';
  readonly vk: number;
  readonly scan: number;
  readonly down: boolean;
  readonly extended: boolean;
  readonly injected: boolean;
  readonly at: string;
  readonly elapsedMs: number;
};

export type HookWheel = {
  readonly t: 'wheel';
  readonly axis: 'horizontal' | 'vertical';
  /** Signed wheel delta in the native WHEEL_DELTA units (120 per notch). */
  readonly delta: number;
  readonly x: number;
  readonly y: number;
  readonly cx: number;
  readonly cy: number;
  readonly sx: number;
  readonly sy: number;
  readonly injected: boolean;
  readonly at: string;
  readonly elapsedMs: number;
};

export type HookStopReason = 'hotkey' | 'stop_file' | 'parent_gone' | 'window_lost';

export type HookStop = {
  readonly t: 'stop';
  readonly reason: HookStopReason;
  readonly dropped: number;
  readonly at: string;
  /** 停止时刻（钩子启动起算）；老钩子没有这一列。 */
  readonly elapsedMs?: number;
};

export type HookError = {
  readonly t: 'error';
  readonly message: string;
  readonly at: string;
};

export type HookEvent =
  | HookStart
  | HookFocus
  | HookMouse
  | HookKey
  | HookWheel
  | HookStop
  | HookError;

/* ------------------------------------------------------------------ parsing */

function fail(field: string, problem: string, line: string): never {
  throw new CapyAgentError(
    ERROR.CONTRACT_VALIDATION_FAILED,
    `input hook event is invalid at ${field}: ${problem} (line: ${line.slice(0, 200)})`,
  );
}

function asRecord(value: unknown, line: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('event', 'expected a JSON object', line);
  }
  return value as Record<string, unknown>;
}

function readNumber(
  source: Record<string, unknown>,
  field: string,
  line: string,
  bounds: { readonly min?: number; readonly max?: number; readonly int?: boolean } = {},
): number {
  const value = source[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(field, 'expected a finite number', line);
  }
  if (bounds.int === true && !Number.isInteger(value)) fail(field, 'expected an integer', line);
  if (bounds.min !== undefined && value < bounds.min) {
    fail(field, `expected >= ${bounds.min}`, line);
  }
  if (bounds.max !== undefined && value > bounds.max) {
    fail(field, `expected <= ${bounds.max}`, line);
  }
  return value;
}

function readString(source: Record<string, unknown>, field: string, line: string): string {
  const value = source[field];
  if (typeof value !== 'string' || value.length === 0) {
    fail(field, 'expected a non-empty string', line);
  }
  return value;
}

function readBoolean(source: Record<string, unknown>, field: string, line: string): boolean {
  const value = source[field];
  if (typeof value !== 'boolean') fail(field, 'expected a boolean', line);
  return value;
}

function readTimestamp(source: Record<string, unknown>, field: string, line: string): string {
  const value = readString(source, field, line);
  if (Number.isNaN(Date.parse(value))) fail(field, 'expected an ISO timestamp', line);
  return value;
}

/** 一行 JSONL → 事件；空行返回 undefined。 */
export function parseHookLine(line: string): HookEvent | undefined {
  const text = line.trim();
  if (text.length === 0) return undefined;

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (cause) {
    throw new CapyAgentError(ERROR.CONTRACT_VALIDATION_FAILED, 'input hook line is not JSON', {
      cause,
      detail: 'hook_line_invalid',
    });
  }

  const source = asRecord(raw, text);
  const kind = readString(source, 't', text);
  switch (kind) {
    case 'start': {
      const clientRaw = asRecord(source.client, text);
      return {
        t: 'start',
        hwnd: readString(source, 'hwnd', text),
        pid: readNumber(source, 'pid', text, { int: true, min: 1 }),
        client: {
          x: readNumber(clientRaw, 'x', text, { int: true }),
          y: readNumber(clientRaw, 'y', text, { int: true }),
          w: readNumber(clientRaw, 'w', text, { int: true, min: 0 }),
          h: readNumber(clientRaw, 'h', text, { int: true, min: 0 }),
        },
        dpi: readNumber(source, 'dpi', text, { min: 1 }),
        at: readTimestamp(source, 'at', text),
      };
    }
    case 'focus':
      return {
        t: 'focus',
        focused: readBoolean(source, 'focused', text),
        at: readTimestamp(source, 'at', text),
      };
    case 'mouse': {
      const button = readString(source, 'button', text);
      if (button !== 'left' && button !== 'right' && button !== 'middle') {
        fail('button', `unknown button ${JSON.stringify(button)}`, text);
      }
      return {
        t: 'mouse',
        button,
        down: readBoolean(source, 'down', text),
        x: readNumber(source, 'x', text, { min: 0, max: 1 }),
        y: readNumber(source, 'y', text, { min: 0, max: 1 }),
        cx: readNumber(source, 'cx', text, { int: true }),
        cy: readNumber(source, 'cy', text, { int: true }),
        sx: readNumber(source, 'sx', text, { int: true }),
        sy: readNumber(source, 'sy', text, { int: true }),
        injected: readBoolean(source, 'injected', text),
        at: readTimestamp(source, 'at', text),
        elapsedMs: readNumber(source, 'elapsedMs', text, { int: true, min: 0 }),
      };
    }
    case 'key':
      return {
        t: 'key',
        vk: readNumber(source, 'vk', text, { int: true, min: 0 }),
        scan: readNumber(source, 'scan', text, { int: true, min: 0 }),
        down: readBoolean(source, 'down', text),
        extended: readBoolean(source, 'extended', text),
        injected: readBoolean(source, 'injected', text),
        at: readTimestamp(source, 'at', text),
        elapsedMs: readNumber(source, 'elapsedMs', text, { int: true, min: 0 }),
      };
    case 'wheel': {
      const axis = readString(source, 'axis', text);
      if (axis !== 'horizontal' && axis !== 'vertical') {
        fail('axis', `unknown wheel axis ${JSON.stringify(axis)}`, text);
      }
      return {
        t: 'wheel',
        axis,
        delta: readNumber(source, 'delta', text, { int: true, min: -12000, max: 12000 }),
        x: readNumber(source, 'x', text, { min: 0, max: 1 }),
        y: readNumber(source, 'y', text, { min: 0, max: 1 }),
        cx: readNumber(source, 'cx', text, { int: true }),
        cy: readNumber(source, 'cy', text, { int: true }),
        sx: readNumber(source, 'sx', text, { int: true }),
        sy: readNumber(source, 'sy', text, { int: true }),
        injected: readBoolean(source, 'injected', text),
        at: readTimestamp(source, 'at', text),
        elapsedMs: readNumber(source, 'elapsedMs', text, { int: true, min: 0 }),
      };
    }
    case 'stop': {
      const reason = readString(source, 'reason', text);
      if (
        reason !== 'hotkey' &&
        reason !== 'stop_file' &&
        reason !== 'parent_gone' &&
        reason !== 'window_lost'
      ) {
        fail('reason', `unknown stop reason ${JSON.stringify(reason)}`, text);
      }
      return {
        t: 'stop',
        reason,
        dropped: readNumber(source, 'dropped', text, { int: true, min: 0 }),
        at: readTimestamp(source, 'at', text),
        ...(typeof source.elapsedMs === 'number'
          ? {
              elapsedMs: readNumber(source, 'elapsedMs', text, { int: true, min: 0 }),
            }
          : {}),
      };
    }
    case 'error':
      return {
        t: 'error',
        message: readString(source, 'message', text),
        at: readTimestamp(source, 'at', text),
      };
    default:
      fail('t', `unknown event type ${JSON.stringify(kind)}`, text);
  }
}

/* -------------------------------------------------------------- key naming */

/**
 * 虚拟键码 → `WindowsDevice.key()` 接受的键名。只覆盖 `VIRTUAL_KEYS` 里登记的
 * 名称；没有名字的键（标点、小键盘运算符等）不猜，记进 `unmappedKeys`。
 */
const NAMED_KEYS: Readonly<Record<number, string>> = {
  8: 'backspace',
  9: 'tab',
  13: 'enter',
  16: 'shift',
  17: 'ctrl',
  18: 'alt',
  19: 'pause',
  20: 'capslock',
  27: 'escape',
  32: 'space',
  33: 'pageup',
  34: 'pagedown',
  35: 'end',
  36: 'home',
  37: 'left',
  38: 'up',
  39: 'right',
  40: 'down',
  45: 'insert',
  46: 'delete',
  91: 'win',
  // 左右修饰键分开上报（keybd_event 送 Alt 时实测是 0xA4）；归到同一个修饰键名。
  160: 'shift',
  161: 'shift',
  162: 'ctrl',
  163: 'ctrl',
  164: 'alt',
  165: 'alt',
  92: 'win',
};

const MODIFIER_NAMES: Readonly<Record<string, true>> = {
  shift: true,
  ctrl: true,
  alt: true,
  win: true,
};

export function keyNameOf(vk: number): string | null {
  const named = NAMED_KEYS[vk];
  if (named !== undefined) return named;
  if (vk >= 0x30 && vk <= 0x39) return String.fromCharCode(vk);
  if (vk >= 0x41 && vk <= 0x5a) return String.fromCharCode(vk).toLowerCase();
  if (vk >= 0x60 && vk <= 0x69) return `num${vk - 0x60}`;
  if (vk >= 0x70 && vk <= 0x7b) return `f${vk - 0x6f}`;
  return null;
}

/** `WindowsDevice.key()` 只接受「修饰键 + 一个主键」；多余主键视为不支持。 */
export function normalizeChord(names: readonly string[]): string[] | null {
  const modifiers: string[] = [];
  const primary: string[] = [];
  for (const name of names) {
    if (MODIFIER_NAMES[name] === true) modifiers.push(name);
    else primary.push(name);
  }
  if (primary.length === 0) return null;
  if (primary.length > 1) return null;
  return [...modifiers, ...primary];
}

/* ------------------------------------------------------------------ mapping */

export type MappedInput =
  | {
      readonly kind: 'tap';
      readonly point: { readonly x: number; readonly y: number };
      readonly button?: 'left' | 'right' | 'middle';
      readonly count?: 1 | 2;
      readonly startedAtMs: number;
      readonly endedAtMs: number;
    }
  | {
      readonly kind: 'drag';
      readonly from: { readonly x: number; readonly y: number };
      readonly to: { readonly x: number; readonly y: number };
      readonly button: 'left' | 'right' | 'middle';
      readonly startedAtMs: number;
      readonly endedAtMs: number;
    }
  | {
      readonly kind: 'wheel';
      readonly point: { readonly x: number; readonly y: number };
      readonly axis: 'horizontal' | 'vertical';
      readonly steps: number;
      readonly startedAtMs: number;
      readonly endedAtMs: number;
    }
  | {
      readonly kind: 'key';
      readonly keys: readonly string[];
      readonly startedAtMs: number;
      readonly endedAtMs: number;
    }
  | { readonly kind: 'wait'; readonly startedAtMs: number; readonly endedAtMs: number };

export type MapperStats = {
  events: number;
  taps: number;
  keys: number;
  waits: number;
  /** 注入事件（SendInput / 宏）默认不算人工输入。 */
  ignoredInjected: number;
  ignoredPointer: number;
  /** 按下与抬起不在同一处：legacy counter kept at 0; drags now record. */
  ignoredDrags: number;
  ignoredModifierOnly: number;
  unsupportedChords: number;
  unmappedKeys: string[];
  /** 停止/失焦时仍未抬起的键。 */
  droppedHeldKeys: number;
  /** 按下后没等到抬起的点击。 */
  droppedClicks: number;
  focusLost: number;
  /** Drags and wheel actions recorded (optional for older fixtures). */
  drags?: number;
  wheels?: number;
};

export type MapperOptions = {
  /** 录制注入事件（自动化验收用）；缺省 false，只录真人输入。 */
  readonly includeInjected?: boolean;
  /** 动作之间的空档超过它就生成一个 `wait`，缺省 500ms（任务书要求）。 */
  readonly waitThresholdMs?: number;
  /** 同一按钮在此窗口内的重复按下视为抖动。 */
  readonly debounceMs?: number;
  /** 按下与抬起相距超过它（归一化）就不是点击。 */
  readonly dragThreshold?: number;
  /**
   * Two taps on the same button/point within this window become one `count: 2`
   * tap. 0 (default) emits every tap immediately; recording enables it.
   */
  readonly doubleClickMs?: number;
};

type HeldKey = { readonly vk: number; readonly name: string | null; readonly at: number };
type PendingClick = {
  readonly x: number;
  readonly y: number;
  readonly at: number;
  readonly button: 'left' | 'right' | 'middle';
};
type PendingTap = {
  readonly action: Extract<MappedInput, { kind: 'tap' }>;
  readonly endedAtMs: number;
};

const DEFAULT_WAIT_THRESHOLD_MS = 500;
const DEFAULT_DEBOUNCE_MS = 40;
const DEFAULT_DRAG_THRESHOLD = 0.02;

/**
 * 事件流 → 动作序列。纯状态机：不读时钟、不截图，所有时间都来自事件的
 * `elapsedMs`，因此同一段事件流必然得到同一串动作。
 */
export class InputEventMapper {
  private readonly includeInjected: boolean;
  private readonly waitThresholdMs: number;
  private readonly debounceMs: number;
  private readonly dragThreshold: number;
  private readonly doubleClickMs: number;

  private readonly held: HeldKey[] = [];
  /** 当前和弦里按下的全部键（按下顺序），最后一个抬键时整段收尾。 */
  private chordKeys: HeldKey[] = [];
  private readonly pendingClicks = new Map<'left' | 'right' | 'middle', PendingClick>();
  private pendingTap: PendingTap | undefined;
  private focused = false;
  private lastActionEndMs: number | undefined;

  private readonly counters: MapperStats = {
    events: 0,
    taps: 0,
    keys: 0,
    waits: 0,
    ignoredInjected: 0,
    ignoredPointer: 0,
    ignoredDrags: 0,
    ignoredModifierOnly: 0,
    unsupportedChords: 0,
    unmappedKeys: [],
    droppedHeldKeys: 0,
    droppedClicks: 0,
    focusLost: 0,
    drags: 0,
    wheels: 0,
  };

  constructor(options: MapperOptions = {}) {
    this.includeInjected = options.includeInjected ?? false;
    this.waitThresholdMs = options.waitThresholdMs ?? DEFAULT_WAIT_THRESHOLD_MS;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.dragThreshold = options.dragThreshold ?? DEFAULT_DRAG_THRESHOLD;
    this.doubleClickMs = options.doubleClickMs ?? 0;
  }

  stats(): MapperStats {
    return { ...this.counters, unmappedKeys: [...this.counters.unmappedKeys] };
  }

  /** 喂一个事件，返回它完成（或结束前一个动作）后应落盘的动作。 */
  push(event: HookEvent): MappedInput[] {
    this.counters.events += 1;
    switch (event.t) {
      case 'start':
        return [];
      case 'focus': {
        if (event.focused) {
          this.focused = true;
          return [];
        }
        this.focused = false;
        this.counters.focusLost += 1;
        const flushed = this.takePendingTap();
        this.dropIncomplete();
        return flushed;
      }
      case 'mouse':
        return this.onMouse(event);
      case 'key':
        return [...this.takePendingTap(), ...this.onKey(event)];
      case 'wheel':
        return [...this.takePendingTap(), ...this.onWheel(event)];
      case 'stop':
      case 'error':
        return [...this.takePendingTap()];
    }
  }

  /**
   * 流结束：丢掉没有抬起的输入（它们没完成，不能写成成功动作）。
   *
   * 给了停止时刻（`atMs`）时，若最后一个动作与停止之间超过阈值，补一个尾随
   * `wait`：那段时间真的没人动，且它让「等待」在只有三个动作的录制里也能出现。
   */
  finish(atMs?: number): MappedInput[] {
    const out = this.takePendingTap();
    this.dropIncomplete();
    const last = this.lastActionEndMs;
    if (atMs === undefined || last === undefined) return out;
    if (atMs - last < this.waitThresholdMs) return out;
    this.counters.waits += 1;
    this.lastActionEndMs = atMs;
    out.push({ kind: 'wait', startedAtMs: last, endedAtMs: atMs });
    return out;
  }

  private takePendingTap(): MappedInput[] {
    const pending = this.pendingTap;
    if (pending === undefined) return [];
    this.pendingTap = undefined;
    this.counters.taps += 1;
    return this.emit(pending.action);
  }

  private dropIncomplete(): void {
    this.counters.droppedHeldKeys += this.held.length;
    this.held.length = 0;
    this.chordKeys = [];
    this.counters.droppedClicks += this.pendingClicks.size;
    this.pendingClicks.clear();
  }

  private onMouse(event: HookMouse): MappedInput[] {
    if (event.injected && !this.includeInjected) {
      this.counters.ignoredInjected += 1;
      return [];
    }
    if (!this.focused) {
      // 钩子已经按前台过滤；这里只可能是失焦瞬间的竞态，不猜它属于目标窗口。
      this.counters.ignoredPointer += 1;
      return [];
    }

    if (event.down) {
      const existing = this.pendingClicks.get(event.button);
      if (existing !== undefined) {
        if (event.elapsedMs - existing.at < this.debounceMs) {
          return [];
        }
        // 上一次按下没有等到抬起：窗口在中间失焦或事件丢了。丢掉它，别把两次点击
        // 合成一次。
        this.counters.droppedClicks += 1;
        this.pendingClicks.delete(event.button);
      }
      this.pendingClicks.set(event.button, {
        x: event.x,
        y: event.y,
        at: event.elapsedMs,
        button: event.button,
      });
      return [];
    }

    const pending = this.pendingClicks.get(event.button);
    if (pending === undefined) return [];
    this.pendingClicks.delete(event.button);

    const distance = Math.hypot(event.x - pending.x, event.y - pending.y);
    if (distance > this.dragThreshold) {
      const drag: MappedInput = {
        kind: 'drag',
        from: { x: pending.x, y: pending.y },
        to: { x: event.x, y: event.y },
        button: pending.button,
        startedAtMs: pending.at,
        endedAtMs: event.elapsedMs,
      };
      this.counters.drags = (this.counters.drags ?? 0) + 1;
      return [...this.takePendingTap(), ...this.emit(drag)];
    }

    const tap: Extract<MappedInput, { kind: 'tap' }> = {
      kind: 'tap',
      point: { x: pending.x, y: pending.y },
      ...(pending.button === 'left' ? {} : { button: pending.button }),
      startedAtMs: pending.at,
      endedAtMs: event.elapsedMs,
    };
    return this.completeTap(tap);
  }

  private completeTap(tap: Extract<MappedInput, { kind: 'tap' }>): MappedInput[] {
    if (this.doubleClickMs <= 0) {
      this.counters.taps += 1;
      return this.emit(tap);
    }
    const pending = this.pendingTap;
    if (pending === undefined) {
      this.pendingTap = { action: tap, endedAtMs: tap.endedAtMs };
      return [];
    }
    const sameButton = (pending.action.button ?? 'left') === (tap.button ?? 'left');
    const distance = Math.hypot(
      pending.action.point.x - tap.point.x,
      pending.action.point.y - tap.point.y,
    );
    if (
      sameButton &&
      distance <= this.dragThreshold &&
      tap.endedAtMs - pending.endedAtMs <= this.doubleClickMs
    ) {
      this.pendingTap = undefined;
      const combined: Extract<MappedInput, { kind: 'tap' }> = {
        ...pending.action,
        count: 2,
        startedAtMs: pending.action.startedAtMs,
        endedAtMs: tap.endedAtMs,
      };
      this.counters.taps += 1;
      return this.emit(combined);
    }
    const flushed = this.takePendingTap();
    this.pendingTap = { action: tap, endedAtMs: tap.endedAtMs };
    return flushed;
  }

  private onWheel(event: HookWheel): MappedInput[] {
    if (event.injected && !this.includeInjected) {
      this.counters.ignoredInjected += 1;
      return [];
    }
    if (!this.focused) {
      this.counters.ignoredPointer += 1;
      return [];
    }
    const rawSteps = Math.trunc(event.delta / 120);
    if (rawSteps === 0) {
      this.counters.ignoredPointer += 1;
      return [];
    }
    const out: MappedInput[] = [];
    let remaining = rawSteps;
    const sign = Math.sign(remaining);
    while (remaining !== 0) {
      const magnitude = Math.min(12, Math.abs(remaining));
      const steps = sign * magnitude;
      const action: MappedInput = {
        kind: 'wheel',
        point: { x: event.x, y: event.y },
        axis: event.axis,
        steps,
        startedAtMs: event.elapsedMs,
        endedAtMs: event.elapsedMs,
      };
      this.counters.wheels = (this.counters.wheels ?? 0) + 1;
      out.push(...this.emit(action));
      remaining -= steps;
    }
    return out;
  }

  private onKey(event: HookKey): MappedInput[] {
    if (event.injected && !this.includeInjected) {
      this.counters.ignoredInjected += 1;
      return [];
    }
    if (!this.focused) return [];

    if (event.down) {
      if (this.held.some((entry) => entry.vk === event.vk)) {
        // 系统自动重复：按住不放会连续发 down，仍算一次按键。
        return [];
      }
      const entry: HeldKey = { vk: event.vk, name: keyNameOf(event.vk), at: event.elapsedMs };
      this.held.push(entry);
      this.chordKeys.push(entry);
      return [];
    }

    const index = this.held.findIndex((entry) => entry.vk === event.vk);
    if (index < 0) return [];
    this.held.splice(index, 1);
    // 和弦在「最后一个键抬起」时才算完成：Ctrl 先按下、a 后抬起，仍是一个 Ctrl+a。
    if (this.held.length > 0) return [];

    const chord = this.chordKeys;
    this.chordKeys = [];

    const unmapped = chord.filter((entry) => entry.name === null);
    if (unmapped.length > 0) {
      for (const entry of unmapped) this.counters.unmappedKeys.push(`vk:${entry.vk}`);
      return [];
    }
    const names = chord.map((entry) => entry.name as string);
    const keys = normalizeChord(names);
    if (keys === null) {
      if (names.every((name) => MODIFIER_NAMES[name] === true)) {
        // 单独按一下 Shift/Ctrl 不是可回放的动作。
        this.counters.ignoredModifierOnly += 1;
      } else {
        this.counters.unsupportedChords += 1;
      }
      return [];
    }

    const first = chord[0];
    const action: MappedInput = {
      kind: 'key',
      keys,
      startedAtMs: first === undefined ? event.elapsedMs : first.at,
      endedAtMs: event.elapsedMs,
    };
    this.counters.keys += 1;
    return this.emit(action);
  }

  private emit(action: MappedInput): MappedInput[] {
    const out: MappedInput[] = [];
    const previousEnd = this.lastActionEndMs;
    if (previousEnd !== undefined) {
      const gap = action.startedAtMs - previousEnd;
      if (gap >= this.waitThresholdMs) {
        out.push({ kind: 'wait', startedAtMs: previousEnd, endedAtMs: action.startedAtMs });
        this.counters.waits += 1;
      }
    }
    out.push(action);
    this.lastActionEndMs = action.endedAtMs;
    return out;
  }
}
