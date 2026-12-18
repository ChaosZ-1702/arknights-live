import type { ViewState } from './types';

export interface RoutePoint {
  row: number;
  col: number;
}

export interface SolvedEnemyRoute {
  motion: 'walk' | 'fly';
  isBounty: boolean;
  label: string;
  segments: RoutePoint[][];
  spot: RoutePoint | null;
}

interface RawRoute {
  m?: 'W' | 'F';
  s: [number, number];
  e: [number, number];
  c?: Array<[string, number, number]>;
  w?: number;
}

interface RawLevel {
  boss?: boolean;
  routes: RawRoute[];
  actions: number[];
  bossRoutes?: number[];
}

interface RouteDataset {
  defaultMode?: string;
  modes?: Record<string, Record<string, Array<{ l: string; b?: string }>>>;
  levels?: Record<string, RawLevel>;
  flyEnemies?: string[];
  versions?: Record<string, RouteDataset>;
}

/** Arknights SPFA 官方邻域顺序（严格与 `grid.js` `FOUR_WAYS` 一致）：上、右、下、左 — 切勿改序 */
const DIRS: Array<[number, number]> = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
];

const GRID_ROWS = 12;
const GRID_COLS = 21;

function activeDataset(routeData: RouteDataset | null | undefined, state: ViewState | null): RouteDataset | null {
  if (!routeData) return null;
  const ver = state?.gameVersion;
  if (ver && routeData.versions?.[ver]?.modes && routeData.versions?.[ver]?.levels) {
    return routeData.versions[ver];
  }
  return routeData;
}

function resolveLevel(active: RouteDataset, state: ViewState): RawLevel | null {
  if (!state.round) return null;
  const mode =
    (state.modeId && active.modes?.[state.modeId]) ||
    (active.defaultMode ? active.modes?.[active.defaultMode] : undefined);
  const entries = mode?.[String(state.round)];
  if (!Array.isArray(entries) || !entries.length) return null;
  if (entries.length === 1) return active.levels?.[entries[0].l] || null;
  const bossId = state.boss?.round === state.round ? state.boss.id : null;
  const matched = bossId ? entries.find((e) => e.b === bossId) : null;
  return matched ? active.levels?.[matched.l] || null : null;
}

function defaultWalkable(isBoss: boolean): Set<string> {
  const set = new Set<string>();
  const maxCol = isBoss ? 18 : 10;
  for (let r = 2; r <= 5; r++) {
    for (let c = 2; c <= maxCol; c++) set.add(`${r},${c}`);
  }
  if (isBoss) {
    set.add('1,3');
    set.add('1,17');
  }
  return set;
}

/**
 * 严格移植自 Stronghold-Protocol `server/sim/grid.js` 的客户端 `_RaycastBresenhamLine`：
 * 每步按 Bresenham 步进；凡发生对角步（nr !== r && nc !== c），要求两侧正交邻格均可通过，
 * 既不切穿墙角，又在真正开阔区（如 m04 活性源石）精确还原实机斜走。
 */
export function bresenhamClear(
  a: RoutePoint,
  b: RoutePoint,
  isClear: (r: number, c: number) => boolean,
): boolean {
  let r = a.row;
  let c = a.col;
  const r1 = b.row;
  const c1 = b.col;
  const dr = Math.abs(r1 - r);
  const dc = Math.abs(c1 - c);
  const sr = r1 > r ? 1 : -1;
  const sc = c1 > c ? 1 : -1;
  let err = dc - dr;
  if (!isClear(r, c)) return false;
  let guard = 128;
  while ((r !== r1 || c !== c1) && guard-- > 0) {
    const e2 = 2 * err;
    let nr = r;
    let nc = c;
    if (e2 > -dr) {
      err -= dr;
      nc += sc;
    }
    if (e2 < dc) {
      err += dc;
      nr += sr;
    }
    if (nr !== r && nc !== c && !(isClear(nr, c) && isClear(r, nc))) {
      return false;
    }
    r = nr;
    c = nc;
    if (!isClear(r, c)) return false;
  }
  return true;
}

/** 判断格点 b 是否严格落在格点 a → c 的直线上（与 grid.js `onSegment` 一致） */
function onSegment(a: number, b: number, c: number): boolean {
  const ar = (a / GRID_COLS) | 0;
  const ac = a - ar * GRID_COLS;
  const br = (b / GRID_COLS) | 0;
  const bc = b - br * GRID_COLS;
  const cr = (c / GRID_COLS) | 0;
  const cc = c - cr * GRID_COLS;
  return (br - ar) * (cc - ac) === (bc - ac) * (cr - ar) && (br - ar) * (cr - br) + (bc - ac) * (cc - bc) > 0;
}

/** 精确枚举直连线段 a → b 穿过格心的格子（与 grid.js `crossTiles` 一致，仅碰角不计） */
function crossTiles(a: number, b: number, fn: (r: number, c: number) => void): void {
  let r = (a / GRID_COLS) | 0;
  let c = a - r * GRID_COLS;
  const r1 = (b / GRID_COLS) | 0;
  const c1 = b - r1 * GRID_COLS;
  const dy = Math.abs(r1 - r);
  const dx = Math.abs(c1 - c);
  const sr = r1 > r ? 1 : -1;
  const sc = c1 > c ? 1 : -1;
  fn(r, c);
  let guard = 256;
  for (let kx = 1, ky = 1; (r !== r1 || c !== c1) && guard-- > 0;) {
    const tx = kx <= dx ? (2 * kx - 1) * dy : Infinity;
    const ty = ky <= dy ? (2 * ky - 1) * dx : Infinity;
    if (tx === ty) {
      c += sc;
      r += sr;
      kx++;
      ky++;
    } else if (tx < ty) {
      c += sc;
      kx++;
    } else {
      r += sr;
      ky++;
    }
    fn(r, c);
  }
}

/**
 * 严格移植自 `vendor/stronghold-sim/server/sim/grid.js` 的 `_buildField`：
 * 1. 从 goal 反向 FIFO SPFA，邻域顺序严格按 UP / RIGHT / DOWN / LEFT；
 * 2. 分别跑纯官方链（official）与最小不可阻挡惩罚链（pref），行主序原地 Bresenham 平滑；
 * 3. 按距离递增逐格对比 `crossTiles` 穿过的不可阻挡地板数与深水区数，保证全图上下红门 100% 与模拟器一致。
 */
export function solveSmoothedWalk(
  walkable: Set<string>,
  start: RoutePoint,
  goal: RoutePoint,
  unblockable?: Set<string> | null,
  deepWater?: Set<string> | null,
): RoutePoint[] {
  if (start.row === goal.row && start.col === goal.col) return [start];

  const N = GRID_ROWS * GRID_COLS;
  const toId = (r: number, c: number) => r * GRID_COLS + c;
  const inBounds = (r: number, c: number) => r >= 0 && r < GRID_ROWS && c >= 0 && c < GRID_COLS;
  if (!inBounds(start.row, start.col) || !inBounds(goal.row, goal.col)) return [start, goal];

  const startId = toId(start.row, start.col);
  const goalId = toId(goal.row, goal.col);
  const startKey = `${start.row},${start.col}`;
  const goalKey = `${goal.row},${goal.col}`;
  const isClear = (r: number, c: number): boolean => {
    if (!inBounds(r, c)) return false;
    const k = `${r},${c}`;
    return k === startKey || k === goalKey || walkable.has(k);
  };

  const unb = new Uint8Array(N);
  const deepW = new Uint8Array(N);
  if (unblockable?.size) {
    for (const k of unblockable) {
      const [rs, cs] = k.split(',');
      const r = Number(rs);
      const c = Number(cs);
      if (inBounds(r, c)) unb[toId(r, c)] = 1;
    }
  }
  if (deepWater?.size) {
    for (const k of deepWater) {
      const [rs, cs] = k.split(',');
      const r = Number(rs);
      const c = Number(cs);
      if (inBounds(r, c)) deepW[toId(r, c)] = 1;
    }
  }

  const runSpfa = (penalty: Uint8Array | null) => {
    const dist = new Int32Array(N).fill(-1);
    const parent = new Int32Array(N).fill(-1);
    const pen = new Int32Array(N);
    const inQ = new Uint8Array(N);
    const q: number[] = [goalId];
    dist[goalId] = 0;
    inQ[goalId] = 1;
    for (let qh = 0; qh < q.length; qh++) {
      const cur = q[qh];
      inQ[cur] = 0;
      const r = (cur / GRID_COLS) | 0;
      const c = cur - r * GRID_COLS;
      for (let i = 0; i < 4; i++) {
        const nr = r + DIRS[i][0];
        const nc = c + DIRS[i][1];
        if (!isClear(nr, nc)) continue;
        const nb = toId(nr, nc);
        const nd = dist[cur] + 1;
        const np = penalty ? pen[cur] + penalty[nb] : 0;
        if (dist[nb] < 0 || nd < dist[nb] || (nd === dist[nb] && np < pen[nb])) {
          dist[nb] = nd;
          pen[nb] = np;
          parent[nb] = cur;
          if (!inQ[nb]) {
            q.push(nb);
            inQ[nb] = 1;
          }
        }
      }
    }
    return { dist, parent, pen };
  };

  const smoothChains = (
    baseParent: Int32Array,
    distArr: Int32Array,
    los: (a: number, b: number) => boolean,
    begin: ((n: number) => void) | null,
  ): Int32Array => {
    const next = new Int32Array(baseParent);
    for (let n = 0; n < N; n++) {
      if (distArr[n] < 0 || next[n] < 0) continue;
      if (begin) begin(n);
      let b = next[n];
      let guard = 64;
      while (next[b] >= 0 && guard-- > 0 && los(n, next[b])) {
        b = next[b];
      }
      next[n] = b;
    }
    return next;
  };

  const official = runSpfa(null);
  if (official.dist[startId] < 0) return [start, goal];

  const ray = (a: number, b: number, clearFn: (r: number, c: number) => boolean): boolean => {
    const ar = (a / GRID_COLS) | 0;
    const ac = a - ar * GRID_COLS;
    const br = (b / GRID_COLS) | 0;
    const bc = b - br * GRID_COLS;
    return bresenhamClear({ row: ar, col: ac }, { row: br, col: bc }, clearFn);
  };

  const nextO = smoothChains(official.parent, official.dist, (a, b) => ray(a, b, isClear), null);
  let nextFinal = nextO;

  if (unblockable?.size) {
    const pref = runSpfa(unb);
    const dist = pref.dist;
    const onChain = new Int32Array(N).fill(-1);
    let from = -1;
    let to = -1;
    const walkP = (r: number, c: number): boolean => {
      if (!isClear(r, c)) return false;
      const k = toId(r, c);
      return !unb[k] || (onChain[k] === from && dist[k] >= dist[to]);
    };
    const nextP = smoothChains(
      pref.parent,
      dist,
      (a, b) => {
        from = a;
        to = b;
        return ray(a, b, walkP);
      },
      (n) => {
        for (let x = n, g = N; x >= 0 && g-- > 0; x = pref.parent[x]) onChain[x] = n;
      },
    );

    const order: number[] = [];
    for (let k = 0; k < N; k++) if (dist[k] >= 0) order.push(k);
    order.sort((a, b) => dist[a] - dist[b] || a - b);

    const through = (a: number, b: number): number => {
      let n = -unb[a];
      crossTiles(a, b, (r, c) => {
        n += unb[toId(r, c)];
      });
      return n;
    };
    const wet = (a: number, b: number): number => {
      let n = -deepW[a];
      crossTiles(a, b, (r, c) => {
        n += deepW[toId(r, c)];
      });
      return n;
    };

    const next = new Int32Array(N).fill(-1);
    const cost = new Int32Array(N);
    const deep = new Int32Array(N);
    for (const k of order) {
      const o = nextO[k];
      const p = nextP[k];
      if (o < 0) continue;
      let use = o;
      let best = through(k, o) + cost[o];
      let bestWet = wet(k, o) + deep[o];
      if (p >= 0 && p !== o) {
        const cp = through(k, p) + cost[p];
        const wp = wet(k, p) + deep[p];
        if (wp <= bestWet && (cp < best || (cp === best && next[o] === p && onSegment(k, o, p)))) {
          use = p;
          best = cp;
          bestWet = wp;
        }
      }
      next[k] = use;
      cost[k] = best;
      deep[k] = bestWet;
    }
    nextFinal = next;
  }

  const pts: RoutePoint[] = [];
  let cur = startId;
  let guard = 128;
  while (cur >= 0 && guard-- > 0) {
    const r = (cur / GRID_COLS) | 0;
    const c = cur - r * GRID_COLS;
    pts.push({ row: r, col: c });
    if (cur === goalId) break;
    cur = nextFinal[cur];
  }
  return pts.length >= 2 ? pts : [start, goal];
}

function simplify(pts: RoutePoint[]): RoutePoint[] {
  if (pts.length <= 2) return pts;
  const out: RoutePoint[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const dx1 = b.col - a.col;
    const dy1 = b.row - a.row;
    const dx2 = c.col - b.col;
    const dy2 = c.row - b.row;
    // 共线同向才合并，保留真实拐点
    if (dx1 * dy2 === dy1 * dx2 && dx1 * dx2 + dy1 * dy2 > 0) continue;
    out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function appendSegment(target: RoutePoint[], seg: RoutePoint[]): void {
  if (!seg.length) return;
  if (!target.length) {
    target.push(...seg);
    return;
  }
  const last = target[target.length - 1];
  const first = seg[0];
  if (last.row === first.row && last.col === first.col) target.push(...seg.slice(1));
  else target.push(...seg);
}

function expandRoute(
  raw: RawRoute,
  isBoss: boolean,
  walkable: Set<string>,
  unblockable?: Set<string> | null,
  deepWater?: Set<string> | null,
): { motion: 'walk' | 'fly'; segments: RoutePoint[][]; spot: RoutePoint | null } {
  const toCell = (r: number, c: number): RoutePoint => ({ row: r + (isBoss ? 1 : 2), col: c + 2 });
  const start = toCell(raw.s[0], raw.s[1]);
  const end = toCell(raw.e[0], raw.e[1]);
  const cps = raw.c || [];
  const patrols = cps.filter((cp) => cp[0] === 'P').map((cp) => toCell(cp[1], cp[2]));
  const moves = cps.filter((cp) => cp[0] === 'M');
  const motion: 'walk' | 'fly' = raw.m === 'F' ? 'fly' : 'walk';

  if (!patrols.length && !moves.length && ((start.row === end.row && start.col === end.col) || (raw.w || 0) >= 50)) {
    return { motion, segments: [], spot: start };
  }
  if (patrols.length) {
    const seg: RoutePoint[] = [];
    let cur = start;
    for (const p of patrols) {
      const leg = motion === 'fly' ? [cur, p] : solveSmoothedWalk(walkable, cur, p, unblockable, deepWater);
      appendSegment(seg, leg);
      cur = p;
    }
    if (patrols.length > 1) {
      const leg = motion === 'fly' ? [cur, patrols[0]] : solveSmoothedWalk(walkable, cur, patrols[0], unblockable, deepWater);
      appendSegment(seg, leg);
    }
    return { motion, segments: [simplify(seg)], spot: null };
  }

  const segments: RoutePoint[][] = [];
  let cur = start;
  let curSeg: RoutePoint[] = [];
  let hidden = false;
  for (const cp of cps) {
    if (cp[0] === 'M') {
      const dst = toCell(cp[1], cp[2]);
      if (!hidden) {
        const leg = motion === 'fly' ? [cur, dst] : solveSmoothedWalk(walkable, cur, dst, unblockable, deepWater);
        appendSegment(curSeg, leg);
      }
      cur = dst;
    } else if (cp[0] === 'D') {
      if (curSeg.length >= 2) segments.push(simplify(curSeg));
      curSeg = [];
      hidden = true;
    } else if (cp[0] === 'A') {
      cur = toCell(cp[1], cp[2]);
      curSeg = [];
      hidden = false;
    }
  }
  if (!hidden) {
    const leg = motion === 'fly' ? [cur, end] : solveSmoothedWalk(walkable, cur, end, unblockable, deepWater);
    appendSegment(curSeg, leg);
    if (curSeg.length >= 2) segments.push(simplify(curSeg));
  }
  return { motion, segments, spot: null };
}

export interface TerrainCellLike {
  row: number;
  col: number;
  key?: string;
  passable?: string;
  buildable?: string;
  height?: string;
}

/**
 * 解析悬停敌人（普通波次怪或悬赏/额外怪）在本回合棋盘上的真实路线：
 * - 悬赏/额外怪严格遵循客户端 `_InsertSpActionToNormal` 规则：仅接入首个同移动类型（地面/飞行）单条路线，绝不双门重复；
 * - 同一几何路径自动去重，避免顶部标签重复叠加。
 */
export function solveRoutesForEnemy(
  routeData: unknown,
  state: ViewState | null,
  target: { enemyId: string; name: string; isBounty?: boolean; round?: number },
  terrainCells?: TerrainCellLike[] | null,
): SolvedEnemyRoute[] {
  if (!state || !target.enemyId) return [];
  const active = activeDataset(routeData as RouteDataset, state);
  if (!active) return [];
  const effRound = target.round && target.round > 0 ? target.round : state.round;
  const level = resolveLevel(active, effRound === state.round ? state : { ...state, round: effRound });
  if (!level) return [];

  const isBoss = Boolean(level.boss);
  const walkable =
    terrainCells && terrainCells.length
      ? new Set(terrainCells.filter((c) => c.passable === 'ALL').map((c) => `${c.row},${c.col}`))
      : defaultWalkable(isBoss);
  const deepWater =
    terrainCells && terrainCells.length
      ? new Set(
          terrainCells
            .filter((c) => c.passable === 'ALL' && (c.key === 'tile_deepsea' || c.key === 'tile_deepwater'))
            .map((c) => `${c.row},${c.col}`),
        )
      : null;
  const unblockable =
    terrainCells && terrainCells.length
      ? new Set(
          terrainCells
            .filter(
              (c) =>
                c.passable === 'ALL' &&
                (c.key === 'tile_deepsea' ||
                  c.key === 'tile_deepwater' ||
                  (c.buildable && c.buildable !== 'ALL' && c.buildable !== 'MELEE')),
            )
            .map((c) => `${c.row},${c.col}`),
        )
      : null;

  const routeIndices = new Set<number>();
  const wave =
    effRound === state.round && state.wave?.round === effRound
      ? state.wave
      : (state.wavePlan?.find((w) => w.round === effRound) ?? null);
  const actions = Array.isArray(wave?.actions) ? wave.actions : [];

  if (target.isBounty) {
    // 客户端 `_InsertSpActionToNormal`：悬赏怪只插入首个对应地面/飞行刷怪动作，固定单条路线
    const isFly = Array.isArray(active.flyEnemies) && active.flyEnemies.includes(target.enemyId);
    const wantCode = isFly ? 'F' : 'W';
    let chosenRi = -1;
    for (const a of actions) {
      const ri = level.actions[a.index];
      if (ri != null && ri >= 0 && level.routes[ri]?.m === wantCode) {
        chosenRi = ri;
        break;
      }
    }
    if (chosenRi < 0) {
      chosenRi = level.routes.findIndex((r) => r && r.m === wantCode);
    }
    if (chosenRi >= 0) routeIndices.add(chosenRi);
  } else {
    for (const a of actions) {
      if (a.id !== target.enemyId) continue;
      const ri = level.actions[a.index];
      if (ri != null && ri >= 0 && level.routes[ri]) routeIndices.add(ri);
    }
    if (!routeIndices.size) {
      const isFly = Array.isArray(active.flyEnemies) && active.flyEnemies.includes(target.enemyId);
      const wantCode = isFly ? 'F' : 'W';
      const firstRi = level.routes.findIndex((r) => r && r.m === wantCode);
      if (firstRi >= 0) routeIndices.add(firstRi);
    }
  }

  const out: SolvedEnemyRoute[] = [];
  const seenSig = new Set<string>();
  for (const ri of routeIndices) {
    const raw = level.routes[ri];
    if (!raw) continue;
    const expanded = expandRoute(raw, isBoss, walkable, unblockable, deepWater);
    const sig = JSON.stringify([expanded.motion, expanded.spot, expanded.segments]);
    if (seenSig.has(sig)) continue;
    seenSig.add(sig);
    const gate = !isBoss ? (raw.s[0] >= 2 ? '上红门' : '下红门') : raw.s[0] >= 3 ? '上路' : '下路';
    out.push({
      motion: expanded.motion,
      isBounty: Boolean(target.isBounty),
      label: `${target.isBounty ? '悬赏 · ' : ''}${target.name}（${gate} · ${expanded.motion === 'fly' ? '飞行' : '地面'}）`,
      segments: expanded.segments,
      spot: expanded.spot,
    });
  }
  return out;
}
