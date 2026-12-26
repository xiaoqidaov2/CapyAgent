import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { setupDom } from './jsdom-env.js';

/**
 * Portaled 组件的 DOM 测试工具（Issue #43 阶段 B）。
 *
 * Radix 的 Dialog / DropdownMenu / Tooltip 内容挂在 document.body，静态渲染（SSR）看不到，
 * 所以这些用例改用 jsdom + react-dom/client。测试文件先把 `import './dom-setup.js'`
 * 放在组件导入之前，Radix 的 useLayoutEffect 才不会退化成空实现。
 */

setupDom();

export type UiRender = {
  readonly container: HTMLElement;
  readonly root: Root;
  readonly unmount: () => Promise<void>;
};

/** 等 React 提交、Radix 的 0ms 焦点/关闭定时器与浮层定位跑完。 */
export async function settle(ms = 0): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await act(async () => {
    await promise;
  });
}

export async function renderUi(element: ReactElement): Promise<UiRender> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  await settle(0);
  return {
    container,
    root,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      await settle(10);
    },
  };
}

/** 渲染一次、取 body HTML（含 Portal）后清理，供只断言标记的用例使用。 */
export async function renderMarkup(element: ReactElement): Promise<string> {
  const mounted = await renderUi(element);
  const html = document.body.innerHTML;
  await mounted.unmount();
  return html;
}

export async function focusElement(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.focus();
  });
  await settle(0);
}

export async function typeInto(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const { set } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value') ?? {};
  if (!set) throw new Error('Missing input value setter');
  await act(async () => {
    set.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

export async function clickElement(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.click();
  });
  await settle(10);
}

export async function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
  await settle(10);
}

export function byText(text: string): HTMLElement {
  const found = [
    ...document.querySelectorAll<HTMLElement>('button, [role="menuitem"], [role="dialog"]'),
  ].find((node) => (node.textContent ?? '').includes(text));
  if (found === undefined) throw new Error(`找不到包含「${text}」的元素`);
  return found;
}
