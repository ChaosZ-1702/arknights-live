import type { BoardQuad, Point2D } from './types';

/**
 * 卫戍协议 4×9 实战战场逻辑坐标（与 Stronghold-Protocol `GEO.FIELD = { r0:9..12, c0:2..10 }` 一致）：
 * - 行 x ∈ [2..5]：x=5 为上红门所在顶行，x=2 为蓝门与下红门所在底行，共 4 行（x=6 为上方不可通行装饰墙，自动外推）
 * - 列 y ∈ [2..10]：y=2 蓝门在左，y=10 红门在右，共 9 列
 */
export const BOARD_MIN_ROW = 2;
export const BOARD_MAX_ROW = 5;
export const BOARD_MIN_COL = 2;
export const BOARD_MAX_COL = 10;
export const BOARD_ROWS = 4;
export const BOARD_COLS = 9;

/**
 * 基于 16:9 实机截图（含蓝门、下红门与上红门对齐实测）校准的 4×9 实战棋盘默认透视四角（归一化 0..1 坐标）。
 */
export const DEFAULT_BOARD_QUAD: BoardQuad = {
  topLeft: { x: 0.292, y: 0.188 },
  topRight: { x: 0.772, y: 0.188 },
  bottomRight: { x: 0.790, y: 0.524 },
  bottomLeft: { x: 0.268, y: 0.524 },
};

/**
 * 准备就绪 / 查看队友（底部商店收起）时的 4×9 实战棋盘默认透视四角（归一化 0..1 坐标）。
 * 基于多地图（m02/m03/m04/m09/m10）实机录像 1080p/720p/540p 特征单应校准实测，跨图一致误差 ≤ 0.002。
 */
export const DEFAULT_READY_BOARD_QUAD: BoardQuad = {
  topLeft: { x: 0.285, y: 0.236 },
  topRight: { x: 0.849, y: 0.236 },
  bottomRight: { x: 0.888, y: 0.655 },
  bottomLeft: { x: 0.254, y: 0.655 },
};

/** 3×3 齐次透视变换矩阵（行优先 9 元素，[h0..h8], h8=1）。 */
export type HomographyMatrix = [number, number, number, number, number, number, number, number, number];

function solveLinear8(A: number[][], b: number[]): number[] | null {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * 计算单位正方形 (0,0)-(1,0)-(1,1)-(0,1) → 目标透视四边形的 2D 单应矩阵。
 * 若输入四边形退化，回退到双线性近似的单位矩阵。
 */
export function computeUnitSquareHomography(quad: BoardQuad): HomographyMatrix {
  const src: Point2D[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  const dst: Point2D[] = [quad.topLeft, quad.topRight, quad.bottomRight, quad.bottomLeft];

  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const sx = src[i].x;
    const sy = src[i].y;
    const dx = dst[i].x;
    const dy = dst[i].y;
    A.push([sx, sy, 1, 0, 0, 0, -dx * sx, -dx * sy]);
    b.push(dx);
    A.push([0, 0, 0, sx, sy, 1, -dy * sx, -dy * sy]);
    b.push(dy);
  }

  const h = solveLinear8(A, b);
  if (!h) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function applyHomography(H: HomographyMatrix, u: number, v: number): Point2D {
  const w = H[6] * u + H[7] * v + H[8];
  const inv = Math.abs(w) < 1e-9 ? 1 : 1 / w;
  return {
    x: (H[0] * u + H[1] * v + H[2]) * inv,
    y: (H[3] * u + H[4] * v + H[5]) * inv,
  };
}

/** 逻辑格 (row=x∈[2..6], col=y∈[2..10]) 转棋盘 UV 格坐标（左上原点，范围 [0..1]）。 */
export function boardTileToUv(row: number, col: number): { u0: number; v0: number; u1: number; v1: number } {
  const colIdx = col - BOARD_MIN_COL;
  const rowIdx = BOARD_MAX_ROW - row; // x=6 在顶（0），x=2 在底（4）
  return {
    u0: colIdx / BOARD_COLS,
    v0: rowIdx / BOARD_ROWS,
    u1: (colIdx + 1) / BOARD_COLS,
    v1: (rowIdx + 1) / BOARD_ROWS,
  };
}

export class BoardProjector {
  readonly quad: BoardQuad;
  private readonly H: HomographyMatrix;

  constructor(quad: BoardQuad = DEFAULT_BOARD_QUAD) {
    this.quad = quad;
    this.H = computeUnitSquareHomography(quad);
  }

  /** 将 (row, col) 格中心映射到归一化视口坐标 (0..1)。 */
  tileCenter(row: number, col: number): Point2D {
    const { u0, v0, u1, v1 } = boardTileToUv(row, col);
    return applyHomography(this.H, (u0 + u1) * 0.5, (v0 + v1) * 0.5);
  }

  /** 将 (row, col) 格四角映射为透视多边形（顺时针：左上、右上、右下、左下）。 */
  tilePolygon(row: number, col: number, inset = 0.04): [Point2D, Point2D, Point2D, Point2D] {
    const { u0, v0, u1, v1 } = boardTileToUv(row, col);
    const du = (u1 - u0) * inset;
    const dv = (v1 - v0) * inset;
    return [
      applyHomography(this.H, u0 + du, v0 + dv),
      applyHomography(this.H, u1 - du, v0 + dv),
      applyHomography(this.H, u1 - du, v1 - dv),
      applyHomography(this.H, u0 + du, v1 - dv),
    ];
  }

  /** 将朝向（0=上 1=右 2=下 3=左）映射到目标格对应边中点，用于绘制朝向三角。 */
  tileFacingEdge(row: number, col: number, dir: number): { tip: Point2D; baseA: Point2D; baseB: Point2D } {
    const { u0, v0, u1, v1 } = boardTileToUv(row, col);
    const du = u1 - u0;
    const dv = v1 - v0;
    const cu = (u0 + u1) * 0.5;
    const cv = (v0 + v1) * 0.5;
    if (dir === 0) {
      // UP
      return {
        tip: applyHomography(this.H, cu, v0 - dv * 0.16),
        baseA: applyHomography(this.H, cu - du * 0.14, v0 + dv * 0.04),
        baseB: applyHomography(this.H, cu + du * 0.14, v0 + dv * 0.04),
      };
    }
    if (dir === 2) {
      // DOWN
      return {
        tip: applyHomography(this.H, cu, v1 + dv * 0.16),
        baseA: applyHomography(this.H, cu - du * 0.14, v1 - dv * 0.04),
        baseB: applyHomography(this.H, cu + du * 0.14, v1 - dv * 0.04),
      };
    }
    if (dir === 3) {
      // LEFT
      return {
        tip: applyHomography(this.H, u0 - du * 0.16, cv),
        baseA: applyHomography(this.H, u0 + du * 0.04, cv - dv * 0.16),
        baseB: applyHomography(this.H, u0 + du * 0.04, cv + dv * 0.16),
      };
    }
    // RIGHT (default dir=1)
    return {
      tip: applyHomography(this.H, u1 + du * 0.16, cv),
      baseA: applyHomography(this.H, u1 - du * 0.04, cv - dv * 0.16),
      baseB: applyHomography(this.H, u1 - du * 0.04, cv + dv * 0.16),
    };
  }

  /** 将路径点列 [{row, col}, ...] 映射到视口归一化折线。 */
  projectRoute(points: Array<{ row: number; col: number }>): Point2D[] {
    return points.map((p) => this.tileCenter(p.row, p.col));
  }
}

export function clampBoardQuad(quad: BoardQuad): BoardQuad {
  const c = (p: Point2D): Point2D => ({
    x: Number(Math.max(0.02, Math.min(0.98, p.x)).toFixed(4)),
    y: Number(Math.max(0.02, Math.min(0.98, p.y)).toFixed(4)),
  });
  return {
    topLeft: c(quad.topLeft),
    topRight: c(quad.topRight),
    bottomRight: c(quad.bottomRight),
    bottomLeft: c(quad.bottomLeft),
  };
}

function invertHomography(H: HomographyMatrix): HomographyMatrix | null {
  const [a, b, c, d, e, f, g, h, i] = H;
  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const c10 = -(b * i - c * h);
  const c11 = a * i - c * g;
  const c12 = -(a * h - b * g);
  const c20 = b * f - c * e;
  const c21 = -(a * f - c * d);
  const c22 = a * e - b * d;
  const det = a * c00 + b * c01 + c * c02;
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    c00 * inv, c10 * inv, c20 * inv,
    c01 * inv, c11 * inv, c21 * inv,
    c02 * inv, c12 * inv, c22 * inv,
  ];
}

const DEFAULT_BASE_HOMOGRAPHY_INV = invertHomography(computeUnitSquareHomography(DEFAULT_BOARD_QUAD));
const READY_CORNERS_IN_BASE_UV: {
  topLeft: Point2D;
  topRight: Point2D;
  bottomRight: Point2D;
  bottomLeft: Point2D;
} | null = DEFAULT_BASE_HOMOGRAPHY_INV
  ? {
      topLeft: applyHomography(DEFAULT_BASE_HOMOGRAPHY_INV, DEFAULT_READY_BOARD_QUAD.topLeft.x, DEFAULT_READY_BOARD_QUAD.topLeft.y),
      topRight: applyHomography(DEFAULT_BASE_HOMOGRAPHY_INV, DEFAULT_READY_BOARD_QUAD.topRight.x, DEFAULT_READY_BOARD_QUAD.topRight.y),
      bottomRight: applyHomography(DEFAULT_BASE_HOMOGRAPHY_INV, DEFAULT_READY_BOARD_QUAD.bottomRight.x, DEFAULT_READY_BOARD_QUAD.bottomRight.y),
      bottomLeft: applyHomography(DEFAULT_BASE_HOMOGRAPHY_INV, DEFAULT_READY_BOARD_QUAD.bottomLeft.x, DEFAULT_READY_BOARD_QUAD.bottomLeft.y),
    }
  : null;

/**
 * 由常规（商店展开）棋盘四角，按射影不变量推导商店收起（准备就绪 / 查看队友）后的棋盘四角。
 * 对任意屏幕比例（16:9 / 21:9 / 16:10）及用户手动 4 角校准均保持严格射影对齐。
 */
export function deriveReadyBoardQuad(baseQuad: BoardQuad): BoardQuad {
  if (!READY_CORNERS_IN_BASE_UV) return DEFAULT_READY_BOARD_QUAD;
  const H = computeUnitSquareHomography(baseQuad);
  return clampBoardQuad({
    topLeft: applyHomography(H, READY_CORNERS_IN_BASE_UV.topLeft.x, READY_CORNERS_IN_BASE_UV.topLeft.y),
    topRight: applyHomography(H, READY_CORNERS_IN_BASE_UV.topRight.x, READY_CORNERS_IN_BASE_UV.topRight.y),
    bottomRight: applyHomography(H, READY_CORNERS_IN_BASE_UV.bottomRight.x, READY_CORNERS_IN_BASE_UV.bottomRight.y),
    bottomLeft: applyHomography(H, READY_CORNERS_IN_BASE_UV.bottomLeft.x, READY_CORNERS_IN_BASE_UV.bottomLeft.y),
  });
}

/**
 * 判断当前是否处于「底部商店面板收起、棋盘下移放大」的偏移视角：
 * 1) 休整期本机已点准备就绪（c2s:307=01 / s2c:310 state=3）；
 * 2) 休整期切到队友战场查看（c2s:355 -> viewingSeat !== mySeat）。
 */
export function isShiftedBoardState(
  state: { phase?: string; prepReady?: boolean; viewingSeat?: number | null; mySeat?: number | null } | null | undefined,
): boolean {
  if (!state || state.phase !== 'prep') return false;
  if (state.prepReady) return true;
  return state.viewingSeat != null && state.viewingSeat !== state.mySeat;
}

/** 根据当前是否处于偏移视角，返回应生效的棋盘投影四角（优先采用用户手动校准的 readyBoardQuad，否则自动透视推导）。 */
export function resolveActiveBoardQuad(
  prefs: { boardQuad: BoardQuad; readyBoardQuad?: BoardQuad | null },
  shifted: boolean,
): BoardQuad {
  if (!shifted) return prefs.boardQuad;
  return prefs.readyBoardQuad ?? deriveReadyBoardQuad(prefs.boardQuad);
}
