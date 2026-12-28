import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { type AppAction, reduceAppState } from '../../src/renderer/state/app-reducer.js';
import { initialAppState } from '../../src/renderer/state/gui-reducer.js';
import { useGuiStore } from '../../src/renderer/state/gui-store.js';

/**
 * zustand 接管后的行为契约（Issue #43 阶段 C）。
 *
 * store 只是一个持有 `GuiAppState` 的容器：dispatch 必须与纯 reducer 逐步同结果，
 * 无变化的动作保持原引用（订阅者不重渲染），跨窗口事实仍只来自 IPC。
 */

beforeEach(() => {
  useGuiStore.setState({ app: initialAppState() });
});

test('store 初值与纯 reducer 的初值一致', () => {
  assert.deepEqual(useGuiStore.getState().app, initialAppState());
});

test('RightRail 整栏与分区折叠动作可往返切换，重复设置保持引用', () => {
  const initial = initialAppState();
  const collapsed = reduceAppState(initial, { kind: 'rightRailCollapsed', collapsed: true });
  assert.equal(collapsed.gui.ui.rightCollapsed, true);
  assert.equal(
    reduceAppState(collapsed, { kind: 'rightRailCollapsed', collapsed: true }),
    collapsed,
  );

  const expanded = reduceAppState(collapsed, { kind: 'rightRailCollapsed', collapsed: false });
  assert.equal(expanded.gui.ui.rightCollapsed, false);

  const closedSchedules = reduceAppState(expanded, {
    kind: 'sectionCollapsed',
    section: 'schedules',
    collapsed: true,
  });
  assert.equal(closedSchedules.gui.ui.collapsedSections.schedules, true);
  const openedSchedules = reduceAppState(closedSchedules, {
    kind: 'sectionCollapsed',
    section: 'schedules',
    collapsed: false,
  });
  assert.equal(openedSchedules.gui.ui.collapsedSections.schedules, false);
  assert.equal(
    openedSchedules.gui.ui.collapsedSections.activity,
    expanded.gui.ui.collapsedSections.activity,
  );
  assert.equal(
    reduceAppState(openedSchedules, {
      kind: 'sectionCollapsed',
      section: 'schedules',
      collapsed: false,
    }),
    openedSchedules,
  );
});

test('dispatch 与 reduceAppState 逐步一致', () => {
  const actions: readonly AppAction[] = [
    { kind: 'draft', text: '打开资产 Sheet' },
    { kind: 'dialog', dialog: { kind: 'publish', candidateId: 'candidate-1' } },
    { kind: 'candidateEdit', from: 'candidate-1', to: 'candidate-2' },
    { kind: 'toggle', id: 'card-run-1' },
    { kind: 'dialog', dialog: undefined },
    { kind: 'draft', text: '' },
  ];
  let expected = initialAppState();
  for (const action of actions) {
    expected = reduceAppState(expected, action);
    useGuiStore.getState().dispatch(action);
    assert.deepEqual(useGuiStore.getState().app, expected, `动作 ${action.kind} 与 reducer 不一致`);
  }
});

test('没有状态变化的动作保持 app 引用，不触发订阅者重渲染', () => {
  const before = useGuiStore.getState().app;
  useGuiStore.getState().dispatch({
    kind: 'auth',
    runId: 'missing-run',
    authId: 'missing-auth',
    decision: 'deny',
    at: '2026-12-11T00:00:00.000Z',
  });
  assert.equal(useGuiStore.getState().app, before);
});

test('store 只持有 GUI 归并结果，不复制 IPC 载荷为第二个事实源', () => {
  const keys = Object.keys(useGuiStore.getState()).sort();
  assert.deepEqual(keys, ['app', 'dispatch']);
});
