(() => {
  const DIRS = [[0, 1], [1, 0], [0, -1], [-1, 0]]; // Arknights SPFA 邻域顺序：右、上、左、下

  function activeRouteData(routeData, state) {
    const ver = state?.gameVersion;
    if (ver && routeData?.versions?.[ver]?.modes && routeData?.versions?.[ver]?.levels) {
      return routeData.versions[ver];
    }
    return routeData;
  }

  function resolveLevel(routeData, state) {
    const active = activeRouteData(routeData, state);
    if (!active || !state || !state.round) return null;
    const mode = active.modes?.[state.modeId] || active.modes?.[active.defaultMode];
    const entries = mode?.[String(state.round)];
    if (!Array.isArray(entries) || !entries.length) return null;
    if (entries.length === 1) return active.levels?.[entries[0].l] || null;
    const bossId = state.boss?.round === state.round ? state.boss.id : null;
    const matched = bossId ? entries.find((e) => e.b === bossId) : null;
    return matched ? (active.levels?.[matched.l] || null) : null;
  }

  function buildWalkable(bundle, isBoss) {
    const set = new Set();
    if (bundle?.cells?.length) {
      for (const c of bundle.cells) {
        if (c.passable === 'ALL') set.add(`${c.row},${c.col}`);
      }
      return set;
    }
    // 无地形底图（方格回退模式）：使用标准可通行地面近似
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

  function solveWalk(walkable, start, goal) {
    if (start.row === goal.row && start.col === goal.col) return [start];
    const key = (r, c) => `${r},${c}`;
    const goalKey = key(goal.row, goal.col);
    const startKey = key(start.row, start.col);
    const dist = new Map([[goalKey, 0]]);
    const queue = [goal];
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i];
      const d = dist.get(key(cur.row, cur.col));
      for (const [dr, dc] of DIRS) {
        const nr = cur.row + dr;
        const nc = cur.col + dc;
        const nk = key(nr, nc);
        if (dist.has(nk)) continue;
        if (nk !== startKey && !walkable.has(nk)) continue;
        dist.set(nk, d + 1);
        queue.push({ row: nr, col: nc });
      }
    }
    if (!dist.has(startKey)) return [start, goal];
    const pts = [start];
    let cur = start;
    let guard = 200;
    while ((cur.row !== goal.row || cur.col !== goal.col) && guard-- > 0) {
      const cd = dist.get(key(cur.row, cur.col));
      let next = null;
      for (const [dr, dc] of DIRS) {
        const nr = cur.row + dr;
        const nc = cur.col + dc;
        const nk = key(nr, nc);
        if (dist.get(nk) === cd - 1) {
          next = { row: nr, col: nc };
          break;
        }
      }
      if (!next) break;
      pts.push(next);
      cur = next;
    }
    return pts;
  }

  function simplify(pts) {
    if (pts.length <= 2) return pts;
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const a = out[out.length - 1];
      const b = pts[i];
      const c = pts[i + 1];
      const d1r = Math.sign(b.row - a.row);
      const d1c = Math.sign(b.col - a.col);
      const d2r = Math.sign(c.row - b.row);
      const d2c = Math.sign(c.col - b.col);
      if (d1r === d2r && d1c === d2c) continue;
      out.push(b);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  function appendSegment(target, segment) {
    if (!segment.length) return;
    if (!target.length) {
      target.push(...segment);
      return;
    }
    const last = target[target.length - 1];
    const first = segment[0];
    if (last.row === first.row && last.col === first.col) target.push(...segment.slice(1));
    else target.push(...segment);
  }

  function expandRoute(route, isBoss, walkable) {
    const toCell = (r, c) => ({ row: r + (isBoss ? 1 : 2), col: c + 2 });
    const start = toCell(route.s[0], route.s[1]);
    const end = toCell(route.e[0], route.e[1]);
    const cps = route.c || [];
    const patrols = cps.filter((cp) => cp[0] === 'P').map((cp) => toCell(cp[1], cp[2]));
    const moves = cps.filter((cp) => cp[0] === 'M');

    // 站桩 Boss（起点等于终点，或在起点长时间待机且无移动/巡逻检查点）
    if (!patrols.length && !moves.length && ((start.row === end.row && start.col === end.col) || (route.w || 0) >= 50)) {
      return { motion: route.m === 'F' ? 'fly' : 'walk', patrol: false, spot: start, segments: [] };
    }

    // 巡逻 Boss（如假想敌：铳）
    if (patrols.length) {
      const seg = [];
      let cur = start;
      for (const p of patrols) {
        appendSegment(seg, route.m === 'F' ? [cur, p] : solveWalk(walkable, cur, p));
        cur = p;
      }
      if (patrols.length > 1) {
        appendSegment(seg, route.m === 'F' ? [cur, patrols[0]] : solveWalk(walkable, cur, patrols[0]));
      }
      return { motion: route.m === 'F' ? 'fly' : 'walk', patrol: true, spot: null, segments: [simplify(seg)] };
    }

    // 普通地面 / 飞行路径（支持 DISAPPEAR + APPEAR_AT_POS 传送分段）
    const segments = [];
    let cur = start;
    let curSeg = [];
    let hidden = false;
    for (const cp of cps) {
      if (cp[0] === 'M') {
        const dst = toCell(cp[1], cp[2]);
        if (!hidden) {
          appendSegment(curSeg, route.m === 'F' ? [cur, dst] : solveWalk(walkable, cur, dst));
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
      appendSegment(curSeg, route.m === 'F' ? [cur, end] : solveWalk(walkable, cur, end));
      if (curSeg.length >= 2) segments.push(simplify(curSeg));
    }
    return { motion: route.m === 'F' ? 'fly' : 'walk', patrol: false, spot: null, segments };
  }

  function activeGroupFor(state, activeSeat) {
    const groups = state.boss?.round === state.round ? (state.boss.groups || []) : [];
    if (!groups.length) return null;
    const seat = activeSeat ?? state.mySeat;
    return groups.find((g) => g.seats.includes(seat)) || groups[0] || null;
  }

  function pointMapper(bundle, view, full, grid) {
    if (bundle && view) {
      const byPos = new Map(bundle.cells.map((c) => [`${c.row},${c.col}`, c]));
      const ref = view.cells[0];
      const cellW = view.cellWidth;
      const cellH = view.cellHeight;
      return {
        viewWidth: view.width,
        viewHeight: view.height,
        cellW,
        cellH,
        toXY(row, col) {
          const hit = byPos.get(`${row},${col}`);
          let x = hit ? hit.px - view.left : (ref.px - view.left) + (col - ref.col) * cellW;
          let y = hit ? hit.py - view.top : (ref.py - view.top) + (ref.row - row) * cellH;
          // Boss 底部传送入口在 row=1（略低于 row=2 下沿），轻微钳入可见边缘以便箭头完整可读。
          if (row < 2 && y > view.height - cellH * 0.18) y = view.height - cellH * 0.18;
          return [x, y];
        },
      };
    }
    const cols = full ? 17 : 9;
    if (grid && grid.width > 0 && grid.height > 0) {
      const gap = Math.max(0, Number(grid.gap) || 0);
      const cellW = (grid.width - (cols - 1) * gap) / cols;
      const cellH = (grid.height - 4 * gap) / 5;
      return {
        viewWidth: grid.width,
        viewHeight: grid.height,
        cellW,
        cellH,
        toXY(row, col) {
          const x = (col - 2) * (cellW + gap) + cellW / 2;
          let y = (6 - row) * (cellH + gap) + cellH / 2;
          if (row < 2 && y > grid.height - cellH * 0.18) y = grid.height - cellH * 0.18;
          return [x, y];
        },
      };
    }
    return {
      viewWidth: cols,
      viewHeight: 5,
      cellW: 1,
      cellH: 1,
      toXY(row, col) {
        const x = col - 2 + 0.5;
        let y = 6 - row + 0.5;
        if (row < 2 && y > 4.82) y = 4.82;
        return [x, y];
      },
    };
  }

  function gateLabel(raw, isBoss, mirrorHalf, full) {
    if (!raw?.s) return '';
    if (!isBoss) return raw.s[0] >= 2 ? '上' : '下';
    const vert = raw.s[0] >= 3 ? '上' : raw.s[0] <= 1 ? '下' : '';
    if (!full) return vert;
    const rawEndCol = (raw.e?.[1] ?? 0) + 2;
    const endCol = mirrorHalf ? 20 - rawEndCol : rawEndCol;
    const side = endCol <= 10 ? '左' : '右';
    return `${side}${vert}`;
  }

  function compute(routeData, state, bundle, view, options = {}) {
    const activeData = activeRouteData(routeData, state);
    const level = resolveLevel(activeData, state);
    if (!level) return null;
    const full = Boolean(options.full && level.boss);
    const activeSeat = options.activeSeat ?? state.mySeat ?? null;
    const group = activeGroupFor(state, activeSeat);
    // Boss 半图模式只显示 9 列（col 2..10）；当正在查看的玩家处于战场右侧（seats[1]）时，
    // 水平镜像路线（col' = 20 - col）以与该玩家的本地棋盘坐标对齐。
    const mirrorHalf = !full && level.boss && group && group.seats.length >= 2 && group.seats[1] === activeSeat;
    const walkable = buildWalkable(bundle, level.boss);
    const mapper = pointMapper(bundle, view, full, options.grid);
    const bossRouteSet = new Set(level.bossRoutes || []);

    const wave = state.wave?.round === state.round ? state.wave : null;
    const enemyNameById = new Map((wave?.enemies || []).map((e) => [e.id, e.name]));
    let actions = Array.isArray(wave?.actions) ? wave.actions : [];
    if (level.boss && actions.some((a) => a.group != null)) {
      const targetGroup = group?.group ?? 1;
      actions = actions.filter((a) => a.group === targetGroup);
    }

    const routeCounts = new Map();
    const routeEnemyIds = new Map();
    const routeActionIndices = new Map();
    const addMeta = (ri, enemyId, actionIndex) => {
      if (enemyId) {
        if (!routeEnemyIds.has(ri)) routeEnemyIds.set(ri, new Set());
        routeEnemyIds.get(ri).add(enemyId);
      }
      if (actionIndex != null) {
        if (!routeActionIndices.has(ri)) routeActionIndices.set(ri, new Set());
        routeActionIndices.get(ri).add(actionIndex);
      }
    };

    let preview = false;
    if (actions.length) {
      for (const a of actions) {
        const ri = level.actions[a.index];
        if (ri == null || ri < 0 || !level.routes[ri]) continue;
        routeCounts.set(ri, (routeCounts.get(ri) || 0) + (a.count || 0));
        addMeta(ri, a.id, a.index);
      }
    } else if (!level.boss) {
      // 决策阶段（如 R3/R9/R11）波次尚未下发时，只暂示本关卡常规地面路线，绝不臆测飞行路线。
      preview = true;
      for (let ri = 0; ri < level.routes.length; ri++) {
        if (level.routes[ri]?.m === 'W') routeCounts.set(ri, 0);
      }
    }

    // 悬赏（自己选的额外敌人）：不在 302 波次表内，按其地面/飞行属性补充对应路线。
    const bounty = !level.boss && state.bounty && state.bounty.until >= state.round ? state.bounty : null;
    let bountyMotion = null;
    const bountyRouteIndices = new Set();
    if (bounty && bounty.enemyId) {
      const isFlyBounty = Array.isArray(activeData.flyEnemies) && activeData.flyEnemies.includes(bounty.enemyId);
      bountyMotion = isFlyBounty ? 'fly' : 'walk';
      const wantCode = isFlyBounty ? 'F' : 'W';
      const matchingExisting = [...routeCounts.keys()].filter((ri) => level.routes[ri]?.m === wantCode);
      if (matchingExisting.length) {
        for (const ri of matchingExisting) bountyRouteIndices.add(ri);
      } else {
        const ri = level.routes.findIndex((r) => r && r.m === wantCode);
        if (ri >= 0) {
          routeCounts.set(ri, (routeCounts.get(ri) || 0) + (bounty.count || 1));
          bountyRouteIndices.add(ri);
        }
      }
    }

    const merged = new Map();
    const riToMerged = new Map();
    const bossSpots = [];
    const seenSpots = new Set();

    const addRoute = (ri, count, isBossRoute) => {
      const raw = level.routes[ri];
      if (!raw) return;
      const expanded = expandRoute(raw, level.boss, walkable);
      if (expanded.spot) {
        const col = mirrorHalf ? 20 - expanded.spot.col : expanded.spot.col;
        if (!full && level.boss && col > 10) return;
        const sk = `${expanded.spot.row},${col}`;
        if (!seenSpots.has(sk)) {
          seenSpots.add(sk);
          bossSpots.push(mapper.toXY(expanded.spot.row, col));
        }
        return;
      }
      const mappedSegs = [];
      for (const seg of expanded.segments) {
        const pts = seg.map((p) => ({ row: p.row, col: mirrorHalf ? 20 - p.col : p.col }));
        if (!full && level.boss) {
          // Boss 半图模式（仅展示左半 col 2..10）只保留主活动区域在左半边的分段/巡逻，过滤掉右侧对称路径。
          const leftPts = pts.filter((p) => p.col < 10).length;
          const rightPts = pts.filter((p) => p.col > 10).length;
          if (rightPts > leftPts) continue;
        }
        mappedSegs.push(pts);
      }
      if (!mappedSegs.length) return;
      const kind = isBossRoute ? 'boss' : expanded.motion;
      const sig = `${kind}|${expanded.patrol ? 1 : 0}|${mappedSegs.map((s) => s.map((p) => `${p.row},${p.col}`).join('>')).join(';')}`;
      const existing = merged.get(sig);
      const eSet = routeEnemyIds.get(ri);
      const aSet = routeActionIndices.get(ri);
      const isBounty = bountyRouteIndices.has(ri);
      if (existing) {
        existing.count += count;
        if (eSet) for (const id of eSet) existing._enemySet.add(id);
        if (aSet) for (const idx of aSet) existing._actionSet.add(idx);
        if (isBounty) existing.bounty = true;
        riToMerged.set(ri, existing);
      } else {
        const obj = {
          id: '',
          kind,
          colorIdx: 0,
          patrol: expanded.patrol,
          gate: gateLabel(raw, level.boss, mirrorHalf, full),
          count,
          bounty: isBounty,
          _enemySet: new Set(eSet || []),
          _actionSet: new Set(aSet || []),
          enemyIds: [],
          actionIndices: [],
          cellSegments: mappedSegs,
          segments: mappedSegs.map((s) => s.map((p) => mapper.toXY(p.row, p.col))),
        };
        merged.set(sig, obj);
        riToMerged.set(ri, obj);
      }
    };

    for (const [ri, count] of routeCounts) {
      addRoute(ri, count, bossRouteSet.has(ri));
    }
    for (const ri of bossRouteSet) {
      if (!routeCounts.has(ri)) addRoute(ri, 1, true);
    }

    const routes = [...merged.values()].sort((a, b) => {
      const order = { walk: 0, fly: 1, boss: 2 };
      return order[a.kind] - order[b.kind] || b.count - a.count;
    });
    const kindCounter = { walk: 0, fly: 0, boss: 0 };
    routes.forEach((r, idx) => {
      r.id = `r${idx}`;
      r.colorIdx = kindCounter[r.kind]++;
      r.enemyIds = [...r._enemySet];
      r.actionIndices = [...r._actionSet].sort((a, b) => a - b);
      delete r._enemySet;
      delete r._actionSet;
    });

    const waves = [];
    for (const a of actions) {
      const ri = level.actions[a.index];
      const raw = ri != null && ri >= 0 ? level.routes[ri] : null;
      const mergedRoute = ri != null ? riToMerged.get(ri) : null;
      if (level.boss && !full && !mergedRoute) continue;
      const timing = level.actionTiming?.[a.index];
      waves.push({
        actionIndex: a.index,
        enemyId: a.id,
        name: enemyNameById.get(a.id) || a.id,
        count: a.count || 0,
        preDelay: timing ? timing[0] : null,
        interval: timing ? timing[1] : null,
        motion: raw?.m === 'F' ? 'fly' : 'walk',
        gate: mergedRoute?.gate || gateLabel(raw, level.boss, mirrorHalf, full),
        routeId: mergedRoute?.id || null,
      });
    }
    waves.sort((a, b) => (a.preDelay ?? 9999) - (b.preDelay ?? 9999) || a.actionIndex - b.actionIndex);

    const spawns = [];
    const goals = [];
    const spawnMap = new Map();
    const goalMap = new Map();
    for (const r of routes) {
      if (r.kind === 'boss') continue;
      for (const seg of r.cellSegments) {
        const a = seg[0];
        const z = seg[seg.length - 1];
        const ak = `${a.row},${a.col}`;
        const zk = `${z.row},${z.col}`;
        if (full || !level.boss || a.col <= 10) {
          let sm = spawnMap.get(ak);
          if (!sm) {
            const pt = mapper.toXY(a.row, a.col);
            spawns.push(pt);
            sm = { x: pt[0], y: pt[1], routeIds: new Set() };
            spawnMap.set(ak, sm);
          }
          sm.routeIds.add(r.id);
        }
        if (full || !level.boss || z.col <= 10) {
          let gm = goalMap.get(zk);
          if (!gm) {
            const pt = mapper.toXY(z.row, z.col);
            goals.push(pt);
            gm = { x: pt[0], y: pt[1], routeIds: new Set() };
            goalMap.set(zk, gm);
          }
          gm.routeIds.add(r.id);
        }
      }
    }

    const walkRoutes = routes.filter((r) => r.kind === 'walk');
    const flyRoutes = routes.filter((r) => r.kind === 'fly');
    const bossList = routes.filter((r) => r.kind === 'boss');
    return {
      viewWidth: mapper.viewWidth,
      viewHeight: mapper.viewHeight,
      cellW: mapper.cellW,
      cellH: mapper.cellH,
      routes,
      waves,
      bossSpots,
      spawns,
      goals,
      spawnMeta: [...spawnMap.values()].map((m) => ({ x: m.x, y: m.y, routeIds: [...m.routeIds] })),
      goalMeta: [...goalMap.values()].map((m) => ({ x: m.x, y: m.y, routeIds: [...m.routeIds] })),
      preview,
      bountyMotion,
      summary: {
        walkCount: walkRoutes.reduce((n, r) => n + r.count, 0),
        flyCount: flyRoutes.reduce((n, r) => n + r.count, 0),
        walkRoutes: walkRoutes.length,
        flyRoutes: flyRoutes.length,
        bossCount: bossList.length + bossSpots.length,
      },
    };
  }

  const api = { resolveLevel, expandRoute, compute };
  if (typeof module !== 'undefined') module.exports = api;
  else window.Routes = api;
})();
