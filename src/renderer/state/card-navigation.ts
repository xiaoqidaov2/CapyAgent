export type CardNavigationTarget = {
  cardType: 'run' | 'authorization';
  id: string;
};

/**
 * 定位对话流中的卡片：滚动到可见区域并聚焦卡头（标题区域）。
 * 目标不在当前对话流时返回 false，由调用方决定是否回退。
 */
export function revealCard(flow: HTMLElement | null, target: CardNavigationTarget): boolean {
  if (flow === null) return false;
  const cards = [...flow.querySelectorAll<HTMLElement>('[data-card]')];
  const card = cards.find(
    (node) => node.dataset.card === target.cardType && node.dataset.cardId === target.id,
  );
  if (card === undefined) return false;

  if (typeof card.scrollIntoView === 'function') {
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    card.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' });
  }
  const heading = card.querySelector<HTMLElement>('[data-card-focus]') ?? card;
  if (typeof heading.focus === 'function') heading.focus({ preventScroll: true });
  return true;
}
