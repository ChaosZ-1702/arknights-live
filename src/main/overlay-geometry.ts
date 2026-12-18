import type { WinInfo } from '../live/windows';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const NON_GAME_CLASS_RE =
  /^(?:Chrome_WidgetWin_|MozillaWindowClass|CabinetWClass|ExploreWClass|CASCADIA_HOSTING_WINDOW_CLASS|ConsoleWindowClass|ApplicationFrameWindow|Notepad|SunAwtFrame|mintty|VirtualConsoleClass|WeChatMainWndForPC|TXGuiFoundation)/i;
const NON_GAME_TITLE_RE = /(?:[a-z]:\\|\/|arknights[-_]|arknightsgamedata|对局实时记录|复盘与攻略)/i;
const GAME_TITLE_RE = /(?:明日方舟|\bArknights\b)/i;

/** 自动查找游戏窗口时，排除浏览器、资源管理器、终端、IDE 及含项目路径的窗口，防止误吸附。 */
export function isAutoGameWindow(w: Pick<WinInfo, 'title' | 'className'>): boolean {
  if (!w?.title) return false;
  if (NON_GAME_CLASS_RE.test(w.className || '')) return false;
  if (NON_GAME_TITLE_RE.test(w.title)) return false;
  return GAME_TITLE_RE.test(w.title);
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
