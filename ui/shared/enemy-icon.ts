export function enemyIconUrl(assetsBase: string, enemyId: string): string {
  return `${assetsBase}/enemy-icons/${encodeURIComponent(enemyId)}.png`;
}

/**
 * 敌情图标加载失败时的兜底：
 * 若为 `_2`/`_3` 等变体 ID，优先尝试回退一次基础形态图标（如 `enemy_2085_skzjxd_2` -> `enemy_2085_skzjxd`），
 * 仍失败则隐藏破图避免显示裂图占位。
 */
export function handleEnemyIconError(
  img: HTMLImageElement,
  assetsBase: string,
  enemyId: string,
): void {
  const baseId = enemyId.replace(/_\d+$/, '');
  if (baseId !== enemyId && img.dataset.fallbackTried !== '1') {
    img.dataset.fallbackTried = '1';
    img.src = enemyIconUrl(assetsBase, baseId);
    return;
  }
  img.style.display = 'none';
}
