import './dom-setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revealCard } from '../../src/renderer/state/card-navigation.js';

function fixture(): { flow: HTMLElement; card: HTMLElement; heading: HTMLElement } {
  document.body.innerHTML = `
    <div class="flow">
      <section data-card="run" data-card-id="run-1">
        <header class="card-head" data-card-focus tabindex="-1"><h3>运行状态</h3></header>
      </section>
      <section data-card="authorization" data-card-id="auth-1">
        <header class="card-head" data-card-focus tabindex="-1"><span>危险动作确认</span></header>
      </section>
    </div>
  `;
  const flow = document.querySelector<HTMLElement>('.flow') as HTMLElement;
  const card = document.querySelector<HTMLElement>('[data-card="run"]') as HTMLElement;
  const heading = card.querySelector<HTMLElement>('[data-card-focus]') as HTMLElement;
  return { flow, card, heading };
}

test('revealCard 滚动目标卡片并聚焦标题区域', () => {
  const { flow, card, heading } = fixture();
  let scrollCalls = 0;
  let options: ScrollIntoViewOptions | undefined;
  card.scrollIntoView = ((next?: boolean | ScrollIntoViewOptions) => {
    scrollCalls += 1;
    if (typeof next === 'object') options = next;
  }) as HTMLElement['scrollIntoView'];

  const found = revealCard(flow, { cardType: 'run', id: 'run-1' });
  assert.equal(found, true);
  assert.equal(scrollCalls, 1);
  assert.equal(options?.block, 'center');
  assert.equal(document.activeElement, heading);
});

test('revealCard 能定位授权卡，目标不存在时返回 false 且不移动焦点', () => {
  const { flow, heading } = fixture();
  heading.focus();

  const found = revealCard(flow, { cardType: 'authorization', id: 'auth-1' });
  assert.equal(found, true);
  assert.equal(
    document.activeElement,
    document.querySelector('[data-card="authorization"] [data-card-focus]'),
  );

  const missing = revealCard(flow, { cardType: 'run', id: 'run-missing' });
  assert.equal(missing, false);
});
