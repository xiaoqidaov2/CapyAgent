/**
 * 键盘意图：Enter 发送、Shift+Enter 换行、Ctrl+Shift+S 停止、Esc 关闭顶层弹层（TRD §7.6）。
 *
 * 纯函数，组件只负责把结果派给动作；静态渲染测试直接断言映射，不需要真实事件系统。
 */
export type KeyboardIntent =
  | { kind: 'send' }
  | { kind: 'newline' }
  | { kind: 'stop' }
  | { kind: 'escape' }
  | { kind: 'none' };

export type KeyInput = {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
};

export function intentForComposerKey(input: KeyInput): KeyboardIntent {
  if (input.key === 'Enter') {
    if (input.shiftKey === true) return { kind: 'newline' };
    return { kind: 'send' };
  }
  if (input.key === 'Escape') return { kind: 'escape' };
  if ((input.ctrlKey === true || input.metaKey === true) && input.shiftKey === true) {
    if (input.key.toLowerCase() === 's') return { kind: 'stop' };
  }
  return { kind: 'none' };
}
