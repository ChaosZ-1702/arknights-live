/* 四条玩家柱共用刻度；所有已统计干员（本战场逐次上报 + 榜单）均展示分段，不能重复叠加到总伤害上。 */
(function (root) {
  function damageBars(round) {
    const players = [1, 2, 3, 4].map(seat => {
      const player = round?.players.find(p => p.seat === seat);
      const total = player?.damage == null ? null : Math.max(0, player.damage);
      const topByChess = new Map();
      for (const entry of round?.serverTop || []) {
        if (entry.seat !== seat || !(entry.damage > 0)) continue;
        topByChess.set(entry.chess, (topByChess.get(entry.chess) || 0) + entry.damage);
      }
      const byChess = new Map();
      const extraSources = [];
      for (const op of round?.operators || []) {
        if (op.seat !== seat) continue;
        if (op.chess != null) {
          const damage = Math.max(op.damage || 0, topByChess.get(op.chess) || 0);
          if (damage > 0) byChess.set(op.chess, { key: String(op.chess), kind: 'operator', name: op.name || `干员 #${op.chess}`, damage });
        } else if (op.damage > 0) {
          extraSources.push({ key: op.key || `src:${op.name}`, kind: 'source', name: op.name || '其他来源', damage: op.damage });
        }
      }
      for (const [chess, damage] of topByChess) {
        if (!byChess.has(chess)) byChess.set(chess, { key: String(chess), kind: 'operator', name: `干员 #${chess}`, damage });
      }
      const entries = [
        ...[...byChess.values()].sort((a, b) => b.damage - a.damage || a.key.localeCompare(b.key)),
        ...extraSources.sort((a, b) => b.damage - a.damage || a.key.localeCompare(b.key)),
      ];
      const sum = entries.reduce((n, o) => n + o.damage, 0);
      // 榜单、上报与结算存在同步时间差，分段最多占满服务器玩家总数。
      const ratio = total == null || sum === 0 ? 0 : Math.min(1, total / sum);
      const segments = entries.map(o => ({ ...o, value: o.damage * ratio }));
      const other = total == null ? 0 : Math.max(0, total - segments.reduce((n, o) => n + o.value, 0));
      if (other > 0) segments.push({ key: 'other', kind: 'other', name: '其他角色', damage: other, value: other });
      return {
        seat,
        total,
        source: player?.source || 'pending',
        milestoneRatio: player?.milestoneRatio ?? null,
        normalized: ratio < 1 && sum > 0,
        segments,
      };
    });
    return { players, maximum: Math.max(1, ...players.map(p => p.total || 0)) };
  }
  if (typeof module === 'object' && module.exports) module.exports = { damageBars };
  else root.damageBars = damageBars;
})(globalThis);
