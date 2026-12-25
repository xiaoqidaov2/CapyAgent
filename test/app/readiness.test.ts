import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isBlankSignature,
  structuralChangeRatio,
  structuralSignature,
  waitForWindowReady,
} from '../../src/app/readiness.js';
import { CapyAgentError, ERROR } from '../../src/contracts/errors.js';
import { gradientFrame, manualClock, patchFrame, readinessDevice } from './readiness-frames.js';

/**
 * 冷启动就绪门（Issue #31）。
 *
 * 判据不看 `stable===true`（菜单背景一直在动，那条路永远超时），而是看粗网格
 * 结构：相邻两帧有没有整版变化，以及画面是不是纯色。
 */

const QUIET_MS = 1_500;
const POLL_MS = 400;

test('the structure criterion ignores animation but sees a whole-screen change', () => {
  const menu = structuralSignature(gradientFrame(30, 190));
  const menuNextFrame = structuralSignature(gradientFrame(31, 189));
  const loading = structuralSignature(gradientFrame(255, 0));
  assert.ok(menu !== undefined && menuNextFrame !== undefined && loading !== undefined);

  assert.ok(
    structuralChangeRatio(menu, menuNextFrame) <= 0.1,
    'a one-step animation must not count as a structural change',
  );
  assert.ok(
    structuralChangeRatio(menu, loading) > 0.1,
    'a loading screen replaced by the menu must count as a structural change',
  );
  assert.equal(isBlankSignature(structuralSignature(gradientFrame(0, 0)) ?? []), true);
  assert.equal(isBlankSignature(menu), false);
});

test('the gate settles only after the picture stops changing structurally', async () => {
  const clock = manualClock();
  // 黑屏 → 闪一下 → 菜单；菜单之后的帧只有很小的动画抖动。
  const frames = [
    gradientFrame(0, 0),
    gradientFrame(255, 0),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
    gradientFrame(31, 189),
    gradientFrame(30, 190),
  ];
  const device = readinessDevice(clock, frames, POLL_MS);
  const phases: string[] = [];

  const readiness = await waitForWindowReady({
    device,
    clock,
    timeoutMs: 30_000,
    pollIntervalMs: POLL_MS,
    quietMs: QUIET_MS,
    onEvent: (phase) => phases.push(phase),
  });

  assert.equal(readiness.status, 'settled');
  assert.ok(
    readiness.elapsedMs >= QUIET_MS,
    `settled after ${readiness.elapsedMs}ms, before the ${QUIET_MS}ms quiet span`,
  );
  assert.equal(readiness.polls, device.calls.length);
  assert.deepEqual(phases, ['started', 'settled']);
  // 判定发生在菜单已经画出来之后：不能在前两帧（黑屏/闪屏）就收工。
  assert.ok(device.calls.length >= 5, `only ${device.calls.length} polls before settling`);
});

test('a picture that never settles times out without failing', async () => {
  const clock = manualClock();
  // 每一帧都整版不同：菜单永远画不出来。
  const frames = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((step) =>
    gradientFrame((step * 37) % 256, (step * 91) % 256),
  );
  const device = readinessDevice(clock, frames, POLL_MS);
  const phases: string[] = [];

  const readiness = await waitForWindowReady({
    device,
    clock,
    timeoutMs: 2_000,
    pollIntervalMs: POLL_MS,
    quietMs: QUIET_MS,
    onEvent: (phase) => phases.push(phase),
  });

  assert.equal(readiness.status, 'timeout');
  assert.ok(readiness.elapsedMs >= 2_000);
  assert.ok(readiness.polls > 0, 'the gate must have looked at the screen at least once');
  assert.deepEqual(phases, ['started', 'timeout']);
});

test('a static logo screen is not the menu: the gate needs a whole-screen change first', async () => {
  const clock = manualClock();
  // 实测序列：黑屏 → 公司 logo 静止数秒 → 主菜单。
  // 只在 logo 上「安静」就收工，是这次缺陷的原始形态。
  const logo = patchFrame(220);
  const menu = gradientFrame(30, 190);
  const menuNext = gradientFrame(31, 189);
  const frames = [
    gradientFrame(0, 0),
    logo,
    logo,
    logo,
    logo,
    logo,
    menu,
    menuNext,
    menu,
    menuNext,
    menu,
    menuNext,
    menu,
  ];
  const device = readinessDevice(clock, frames, POLL_MS);

  const readiness = await waitForWindowReady({
    device,
    clock,
    timeoutMs: 30_000,
    pollIntervalMs: POLL_MS,
    quietMs: QUIET_MS,
  });

  assert.equal(readiness.status, 'settled');
  assert.equal(readiness.changes, 2, 'the blank screen → logo → menu is two whole-screen changes');
  assert.ok(
    device.calls.length > 6,
    `settled after ${device.calls.length} polls: that is the logo screen, not the menu`,
  );
  assert.ok(
    readiness.elapsedMs >= (frames.indexOf(menu) + QUIET_MS / POLL_MS) * POLL_MS,
    'the quiet span must start after the menu appears, not on the logo',
  );
});

test('a window that is still resizing is waited out, not treated as a failure', async () => {
  const clock = manualClock();
  // 实测：窗口刚出现时 Maa 报的分辨率与绑定时读到的客户区不一致，截图直接抛
  // DEVICE_GEOMETRY_UNSUPPORTED；两次轮询后自己好了。就绪门不能在这里判死。
  const menu = gradientFrame(30, 190);
  const menuNext = gradientFrame(31, 189);
  const frames = [
    patchFrame(220),
    gradientFrame(255, 0),
    menu,
    menuNext,
    menu,
    menuNext,
    menu,
    menuNext,
    menu,
  ];
  let calls = 0;
  const device = {
    async screenshotStable() {
      calls += 1;
      if (calls <= 2) {
        throw new CapyAgentError(
          ERROR.DEVICE_GEOMETRY_UNSUPPORTED,
          'binding reports 1922x1080 but the window is 1920x1065',
        );
      }
      clock.advance(POLL_MS);
      const frame = frames[Math.min(calls - 3, frames.length - 1)];
      assert.ok(frame !== undefined);
      return frame;
    },
  };

  const readiness = await waitForWindowReady({
    device,
    clock,
    timeoutMs: 10_000,
    pollIntervalMs: POLL_MS,
    quietMs: QUIET_MS,
    wait: async (ms) => clock.advance(ms),
  });

  assert.equal(readiness.status, 'settled');
  assert.equal(readiness.captureErrors, 2);
  assert.match(readiness.lastCaptureError ?? '', /1922x1080/);
});

test('a blank screen is never “ready”, however long it holds still', async () => {
  const clock = manualClock();
  const device = readinessDevice(clock, [gradientFrame(0, 0)], POLL_MS);

  const readiness = await waitForWindowReady({
    device,
    clock,
    timeoutMs: 1_000,
    pollIntervalMs: POLL_MS,
    quietMs: 200,
  });

  assert.equal(readiness.status, 'timeout');
});
