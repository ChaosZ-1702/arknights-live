export function enemyIconUrl(assetsBase: string, enemyId: string): string {
  return `${assetsBase}/enemy-icons/${encodeURIComponent(enemyId)}.png`;
}

/**
 * 图标缺失时的紧凑文字占位（用于纯图标格兜底，避免格子塌陷与角标堆叠）：
 * 优先剥离「假想敌：」等常见前缀并取最多 3 个字符。
 */
export function shortEnemyFallbackLabel(name: string, enemyId = ''): string {
  const cleaned = String(name || '')
    .trim()
    .replace(/^假想敌[：:]\s*/, '')
    .replace(/^[“"「『《]+/, '');
  const src = cleaned || String(enemyId || '').replace(/^enemy_\d+_/, '').replace(/_\d+$/, '') || '?';
  return Array.from(src).slice(0, 3).join('');
}

/**
 * 敌情图标加载失败时的兜底：
 * 若为 `_2`/`_3` 等变体 ID，优先尝试回退一次基础形态图标（如 `enemy_2085_skzjxd_2` -> `enemy_2085_skzjxd`），
 * 仍失败则隐藏破图避免显示裂图占位，并通知调用方切换为不塌陷占位态。
 */
export function handleEnemyIconError(
  img: HTMLImageElement,
  assetsBase: string,
  enemyId: string,
  onFinalFail?: () => void,
): void {
  const baseId = enemyId.replace(/_\d+$/, '');
  if (baseId !== enemyId && img.dataset.fallbackTried !== '1') {
    img.dataset.fallbackTried = '1';
    img.src = enemyIconUrl(assetsBase, baseId);
    return;
  }
  img.style.display = 'none';
  onFinalFail?.();
}
