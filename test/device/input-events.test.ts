import assert from 'node:assert/strict';
import test from 'node:test';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import {
  type HookEvent,
  type HookKey,
  type HookMouse,
  InputEventMapper,
  keyNameOf,
  type MappedInput,
  normalizeChord,
  parseHookLine,
} from '../../src/device/windows/input-events.js';

/**
 * 人工录制的事件层：钩子 JSONL → 动作。全部用合成事件，不碰真实键鼠。
 */

const START: HookEvent = {
  t: 'start',
  hwnd: '0x0000000000001234',
  pid: 4321,
  client: { x: 10, y: 20, w: 800, h: 600 },
  dpi: 96,
  at: '2026-12-10T00:00:00.000Z',
};

function focus(focused: boolean): HookEvent {
  return { t: 'focus', focused, at: '2026-12-10T00:00:00.000Z' };
}

function mouse(overrides: Partial<HookMouse> & { down: boolean; elapsedMs: number }): HookEvent {
  const x = overrides.x ?? 0.25;
  const y = overrides.y ?? 0.5;
  return {
    t: 'mouse',
    button: 'left',
    x,
    y,
    cx: Math.round(x * 800),
    cy: Math.round(y * 600),
    sx: 100,
    sy: 100,
    injected: false,
    at: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function key(vk: number, down: boolean, elapsedMs: number, injected = false): HookEvent {
  return {
    t: 'key',
    vk,
    scan: 0,
    down,
    extended: false,
    injected,
    at: '2026-12-10T00:00:00.000Z',
    elapsedMs,
  };
}

function stop(reason: 'hotkey' | 'stop_file' = 'hotkey'): HookEvent {
  return { t: 'stop', reason, dropped: 0, at: '2026-12-10T00:00:00.000Z' };
}

function feed(mapper: InputEventMapper, events: readonly HookEvent[]): MappedInput[] {
  return events.flatMap((event) => mapper.push(event));
}

test('点击的 down/up 合并成一次 tap，坐标取按下点', () => {
  const mapper = new InputEventMapper();
  assert.deepEqual(mapper.push(START), []);
  assert.deepEqual(mapper.push(focus(true)), []);
  assert.deepEqual(mapper.push(mouse({ down: true, elapsedMs: 100 })), []);
  const actions = mapper.push(mouse({ down: false, elapsedMs: 160 }));

  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], {
    kind: 'tap',
    point: { x: 0.25, y: 0.5 },
    startedAtMs: 100,
    endedAtMs: 160,
  });
  assert.equal(mapper.stats().taps, 1);
});

test('去抖：同一按钮 40ms 内的重复按下不算第二次点击', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100 }));
  assert.deepEqual(mapper.push(mouse({ down: true, elapsedMs: 120 })), []);
  const actions = mapper.push(mouse({ down: false, elapsedMs: 200 }));
  assert.equal(actions.length, 1);
  assert.equal(mapper.stats().taps, 1);
});

test('按下与抬起不在同一处：记成拖拽，不写成点击', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100, x: 0.2, y: 0.2 }));
  const actions = mapper.push(mouse({ down: false, elapsedMs: 220, x: 0.7, y: 0.8 }));
  assert.deepEqual(actions, [
    {
      kind: 'drag',
      from: { x: 0.2, y: 0.2 },
      to: { x: 0.7, y: 0.8 },
      button: 'left',
      startedAtMs: 100,
      endedAtMs: 220,
    },
  ]);
  assert.equal(mapper.stats().ignoredDrags, 0);
  assert.equal(mapper.stats().drags, 1);
  assert.equal(mapper.stats().taps, 0);
});

test('右键/中键保留按钮并计数', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100, button: 'right' }));
  const right = mapper.push(mouse({ down: false, elapsedMs: 140, button: 'right' }));
  mapper.push(mouse({ down: true, elapsedMs: 200, button: 'middle' }));
  const middle = mapper.push(mouse({ down: false, elapsedMs: 240, button: 'middle' }));
  assert.deepEqual(right, [
    {
      kind: 'tap',
      point: { x: 0.25, y: 0.5 },
      button: 'right',
      startedAtMs: 100,
      endedAtMs: 140,
    },
  ]);
  assert.deepEqual(middle, [
    {
      kind: 'tap',
      point: { x: 0.25, y: 0.5 },
      button: 'middle',
      startedAtMs: 200,
      endedAtMs: 240,
    },
  ]);
  assert.equal(mapper.stats().ignoredPointer, 0);
  assert.equal(mapper.stats().taps, 2);
});

test('按键 down/up 合并成一次 key', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  assert.deepEqual(mapper.push(key(65, true, 300)), []);
  const actions = mapper.push(key(65, false, 380));
  assert.deepEqual(actions, [{ kind: 'key', keys: ['a'], startedAtMs: 300, endedAtMs: 380 }]);
});

test('系统自动重复（按住不放的连续 down）仍只算一次按键', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(65, true, 100));
  mapper.push(key(65, true, 140));
  mapper.push(key(65, true, 180));
  const actions = mapper.push(key(65, false, 260));
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], { kind: 'key', keys: ['a'], startedAtMs: 100, endedAtMs: 260 });
});

test('Ctrl+a 合成一个和弦，修饰键排在前面', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(0x11, true, 100));
  mapper.push(key(65, true, 150));
  assert.deepEqual(mapper.push(key(65, false, 200)), []);
  const actions = mapper.push(key(0x11, false, 260));
  assert.deepEqual(actions, [
    { kind: 'key', keys: ['ctrl', 'a'], startedAtMs: 100, endedAtMs: 260 },
  ]);
});

test('同时按下两个主键不是可回放的和弦，显式计数', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(65, true, 100));
  mapper.push(key(66, true, 120));
  mapper.push(key(65, false, 160));
  const actions = mapper.push(key(66, false, 200));
  assert.deepEqual(actions, []);
  assert.equal(mapper.stats().unsupportedChords, 1);
});

test('单独按一下修饰键不是动作', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(0x10, true, 100));
  assert.deepEqual(mapper.push(key(0x10, false, 150)), []);
  assert.equal(mapper.stats().ignoredModifierOnly, 1);
});

test('动作间隔超过 500ms 插入一个 wait，边界落在两个动作之间', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100 }));
  mapper.push(mouse({ down: false, elapsedMs: 160 }));
  mapper.push(key(65, true, 900));
  const actions = mapper.push(key(65, false, 960));

  assert.equal(actions.length, 2);
  assert.deepEqual(actions[0], { kind: 'wait', startedAtMs: 160, endedAtMs: 900 });
  assert.deepEqual(actions[1], { kind: 'key', keys: ['a'], startedAtMs: 900, endedAtMs: 960 });
  assert.equal(mapper.stats().waits, 1);
});

test('动作间隔不足 500ms 不插 wait', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100 }));
  mapper.push(mouse({ down: false, elapsedMs: 160 }));
  mapper.push(key(65, true, 600));
  const actions = mapper.push(key(65, false, 660));
  assert.deepEqual(actions, [{ kind: 'key', keys: ['a'], startedAtMs: 600, endedAtMs: 660 }]);
  assert.equal(mapper.stats().waits, 0);
});

test('注入事件默认不算人工输入，显式打开才录', () => {
  const injected = [
    focus(true),
    mouse({ down: true, elapsedMs: 100, injected: true }),
    mouse({ down: false, elapsedMs: 140, injected: true }),
    key(65, true, 200, true),
    key(65, false, 240, true),
  ];

  const off = new InputEventMapper();
  const offActions = feed(off, injected);
  assert.deepEqual(offActions, []);
  assert.equal(off.stats().ignoredInjected, 4);

  const on = new InputEventMapper({ includeInjected: true });
  const onActions = feed(on, injected);
  assert.equal(onActions.length, 2);
  assert.equal(onActions[0]?.kind, 'tap');
  assert.equal(onActions[1]?.kind, 'key');
});

test('失焦丢弃未完成的按下，不把它们写成动作', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(mouse({ down: true, elapsedMs: 100 }));
  mapper.push(key(65, true, 120));
  mapper.push(focus(false));
  const actions = mapper.push(mouse({ down: false, elapsedMs: 200 }));
  assert.deepEqual(actions, []);
  assert.equal(mapper.stats().droppedClicks, 1);
  assert.equal(mapper.stats().droppedHeldKeys, 1);
  assert.equal(mapper.stats().focusLost, 1);
});

test('没有可回放键名的键记进 unmappedKeys，不猜名字', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(0xba, true, 100));
  assert.deepEqual(mapper.push(key(0xba, false, 140)), []);
  assert.deepEqual(mapper.stats().unmappedKeys, ['vk:186']);
  assert.equal(keyNameOf(0xba), null);
});

test('finish 丢弃仍按下的键，且不给停止时刻时不补尾随 wait', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(65, true, 100));
  assert.deepEqual(mapper.finish(), []);
  assert.equal(mapper.stats().droppedHeldKeys, 1);
  assert.equal(mapper.stats().waits, 0);
});

test('停止前的空档超过阈值：finish(atMs) 补一个尾随 wait', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(65, true, 100));
  mapper.push(key(65, false, 160));
  assert.deepEqual(mapper.push(stop()), []);
  assert.deepEqual(mapper.finish(1600), [{ kind: 'wait', startedAtMs: 160, endedAtMs: 1600 }]);
  assert.equal(mapper.stats().waits, 1);
});

test('停止前没有空档就不补 wait', () => {
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(key(65, true, 100));
  mapper.push(key(65, false, 160));
  assert.deepEqual(mapper.finish(300), []);
  assert.equal(mapper.stats().waits, 0);
});

test('stop 行不产生动作', () => {
  const mapper = new InputEventMapper();
  assert.deepEqual(mapper.push(stop()), []);
  assert.deepEqual(mapper.push(stop('stop_file')), []);
});

test('钩子 JSONL 解析：完整行、空行与坏行', () => {
  const line = JSON.stringify({
    t: 'mouse',
    button: 'left',
    down: true,
    x: 0.5,
    y: 0.25,
    cx: 400,
    cy: 150,
    sx: 450,
    sy: 200,
    injected: false,
    at: '2026-12-10T00:00:00.000Z',
    elapsedMs: 12,
  });
  const parsed = parseHookLine(line);
  assert.equal(parsed?.t, 'mouse');
  assert.equal(parseHookLine('   '), undefined);

  assert.throws(
    () => parseHookLine('{"t":"mouse"}'),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
  assert.throws(
    () => parseHookLine('not json'),
    (error: unknown) =>
      error instanceof CapyAgentError && error.code === ERROR.CONTRACT_VALIDATION_FAILED,
  );
  assert.throws(
    () =>
      parseHookLine(
        '{"t":"mouse","button":"left","down":true,"x":1.4,"y":0.5,"cx":1,"cy":1,"sx":1,"sy":1,"injected":false,"at":"2026-12-10T00:00:00.000Z","elapsedMs":1}',
      ),
    (error: unknown) => error instanceof CapyAgentError,
  );
});

test('键名表只覆盖可回放的键；和弦顺序归一化', () => {
  assert.equal(keyNameOf(0x41), 'a');
  assert.equal(keyNameOf(0x31), '1');
  assert.equal(keyNameOf(0x70), 'f1');
  assert.equal(keyNameOf(0x0d), 'enter');
  assert.equal(keyNameOf(0x60), 'num0');
  assert.equal(keyNameOf(0x6a), null);
  // 左右修饰键都归到同一个修饰键名，单独的 Alt 不会被记成「没有键名的键」。
  assert.equal(keyNameOf(0xa4), 'alt');
  assert.equal(keyNameOf(0xa2), 'ctrl');
  assert.deepEqual(normalizeChord(['a', 'ctrl']), ['ctrl', 'a']);
  assert.equal(normalizeChord(['a', 'b']), null);
  assert.equal(normalizeChord(['shift']), null);
});

test('键盘事件里没有坐标也不影响按键动作', () => {
  const keyboard: HookKey = {
    t: 'key',
    vk: 0x0d,
    scan: 28,
    down: true,
    extended: false,
    injected: false,
    at: '2026-12-10T00:00:00.000Z',
    elapsedMs: 5,
  };
  const mapper = new InputEventMapper();
  mapper.push(focus(true));
  mapper.push(keyboard);
  const actions = mapper.push({ ...keyboard, down: false, elapsedMs: 40 });
  assert.deepEqual(actions, [{ kind: 'key', keys: ['enter'], startedAtMs: 5, endedAtMs: 40 }]);
});
