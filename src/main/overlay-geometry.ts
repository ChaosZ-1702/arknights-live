import type { WinInfo } from '../live/windows';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const NON_GAME_CLASS_RE =
  /^(?:Chrome_WidgetWin_|MozillaWindowClass|CabinetWClass|ExploreWClass|CASCADIA_HOSTING_WINDOW_CLASS|ConsoleWindowClass|ApplicationFrameWindow|Notepad|SunAwtFrame|mintty|VirtualConsoleClass|WeChatMainWndForPC|TXGuiFoundation)/i;
const NON_GAME_TITLE_RE =
  /(?:[a-z]:\\|\/|arknights[-_]|arknightsgamedata|对局实时记录|复盘与攻略|启动器|\blauncher\b|安装程序|\binstaller\b|更新程序|\bupdater\b)/i;
const GAME_TITLE_RE = /(?:明日方舟|\bArknights\b)/i;
const UNITY_GAME_CLASS_RE = /^UnityWndClass$/i;
const EXACT_GAME_TITLE_RE = /^(?:明日方舟|Arknights)$/i;

export function normalizeHwndString(hwnd: string | null | undefined): string {
  if (!hwnd) return '';
  const s = hwnd.trim();
  if (/^(?:\d+|0x[0-9a-f]+)$/i.test(s)) {
    try {
      return BigInt(s).toString();
    } catch {
      return s;
    }
  }
  return s;
}

/** 自动查找游戏窗口时，排除浏览器、资源管理器、终端、IDE、启动器及含项目路径的窗口，防止误吸附。 */
export function isAutoGameWindow(w: Pick<WinInfo, 'title' | 'className'>): boolean {
  if (!w?.title) return false;
  if (NON_GAME_CLASS_RE.test(w.className || '')) return false;
  if (NON_GAME_TITLE_RE.test(w.title)) return false;
  return GAME_TITLE_RE.test(w.title);
}

/**
 * 给候选游戏窗口打分（-1 表示非游戏窗口）：
 * - 优先 PC 官服真实渲染窗 `UnityWndClass` (+100)，高于任何非 Unity 过渡窗/辅助窗；
 * - 其次优先精确标题 `明日方舟` / `Arknights` (+20)；
 * - 同级别存在多个窗口时（如多开或模拟器），优先当前前台窗口 (+40)。
 */
export function scoreAutoGameWindow(
  w: Pick<WinInfo, 'hwnd' | 'title' | 'className'>,
  preferredHwnd?: string | null,
): number {
  if (!isAutoGameWindow(w)) return -1;
  let score = 0;
  if (UNITY_GAME_CLASS_RE.test((w.className || '').trim())) score += 100;
  if (EXACT_GAME_TITLE_RE.test((w.title || '').trim())) score += 20;
  const pref = normalizeHwndString(preferredHwnd);
  if (pref && normalizeHwndString(w.hwnd) === pref) score += 40;
  return score;
}

/** 从可见窗口列表中选出最可信的游戏主窗口（优先 UnityWndClass，同级优先前台窗）。 */
export function pickAutoGameWindow<T extends Pick<WinInfo, 'hwnd' | 'title' | 'className'>>(
  windows: readonly T[],
  preferredHwnd?: string | null,
): T | null {
  const pref = normalizeHwndString(preferredHwnd);
  let best: T | null = null;
  let bestScore = -1;
  for (const w of windows) {
    const score = scoreAutoGameWindow(w, pref);
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
  }
  return best;
}

export const RAIL_MIN_WIDTH = 112;
export const RAIL_DEFAULT_WIDTH = 156;
export const RAIL_MAX_WIDTH = 220;
export const RAIL_MIN_HEIGHT = 420;
export const RAIL_GAP_PX = 4;

/** 判断目标游戏客户区是否覆盖了整个屏幕（无边框全屏或独占全屏）。 */
export function isFullscreenClient(client: Rect, displayBounds: Rect, tolerance = 16): boolean {
  if (client.width <= 0 || client.height <= 0 || displayBounds.width <= 0 || displayBounds.height <= 0) {
    return false;
  }
  const coverW = client.width >= displayBounds.width - tolerance;
  const coverH = client.height >= displayBounds.height - tolerance;
  return coverW && coverH;
}

/**
 * 计算窗口化模式下的外侧窄侧栏位置（112–220px）；
 * - 若游戏为全屏或左右两侧空隙均不足 RAIL_MIN_WIDTH，返回 null（自动隐藏窄侧栏，仅保留游戏内悬浮层）。
 */
export function computeRailPlacement(
  gameOuter: Rect,
  workArea: Rect,
  displayBounds: Rect,
  preferredSide: 'auto' | 'left' | 'right' = 'right',
  desiredWidth = RAIL_DEFAULT_WIDTH,
): { bounds: Rect; side: 'left' | 'right' } | null {
  if (isFullscreenClient(gameOuter, displayBounds)) return null;
  if (workArea.height < RAIL_MIN_HEIGHT || gameOuter.width <= 0 || gameOuter.height <= 0) return null;

  const leftSpace = Math.max(0, gameOuter.x - workArea.x - RAIL_GAP_PX);
  const rightSpace = Math.max(0, workArea.x + workArea.width - (gameOuter.x + gameOuter.width) - RAIL_GAP_PX);

  const first: 'left' | 'right' =
    preferredSide === 'auto' ? (rightSpace >= leftSpace ? 'right' : 'left') : preferredSide;
  const second: 'left' | 'right' = first === 'left' ? 'right' : 'left';
  const space = { left: leftSpace, right: rightSpace };
  const side = space[first] >= RAIL_MIN_WIDTH ? first : space[second] >= RAIL_MIN_WIDTH ? second : null;
  if (!side) return null;

  const clampedDesired = Math.max(RAIL_MIN_WIDTH, Math.min(RAIL_MAX_WIDTH, desiredWidth));
  const width = Math.floor(Math.min(clampedDesired, space[side]));
  const height = Math.round(Math.min(workArea.height, Math.max(RAIL_MIN_HEIGHT, gameOuter.height)));
  const y = Math.round(Math.max(workArea.y, Math.min(gameOuter.y, workArea.y + workArea.height - height)));
  const x = Math.round(side === 'right' ? gameOuter.x + gameOuter.width + RAIL_GAP_PX : gameOuter.x - width - RAIL_GAP_PX);

  return { side, bounds: { x, y, width, height } };
}
