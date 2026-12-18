import type { AssistanceView } from '../../src/engine/assistance';
import type { PlayerBoardView } from '../../src/engine/engine';
import type { ViewState } from './types';

/** 常规回合（含协防结算）单名玩家单回合最高扣血上限（config.lpCapPerRound）。 */
export const ROUND_LP_CAP = 10;

export interface AssistRoundPlayerHp {
  seat: number;
  /** 本回合进入协防的原漏怪只数 */
  rawLeaks: number;
  /** 按单回合 10 血封顶折算的潜在扣血量：min(10, rawLeaks) */
  cappedLeakHp: number;
  /** 协防后仍进蓝门或超时未清的原只数 */
  rawBlueLeaks: number;
  /** 协防后本回合实际扣血量：min(10, finalLeaks + timeoutLeaks) */
  actualLossHp: number;
  /** 协防已确定帮该玩家保住的血量（进行中按最坏剩余漏怪计算，单调不夸大） */
  savedHp: number;
}

export interface AssistRoundSummary {
  round: number;
  rawTotal: number;
  rawCaught: number;
  rawBlueLeaks: number;
  cappedLeakHp: number;
  savedHp: number;
  actualLossHp: number;
  hasCapDiff: boolean;
  byLeaker: Map<number, AssistRoundPlayerHp>;
  savedHpByDefender: Map<number, number>;
}

export interface AssistSeatSummary {
  seat: number;
  isSelf: boolean;
  /** 累计进入协防的原漏怪只数 */
  leaked: number;
  /** 按每回合 ≤10 血封顶累计的折合漏血 */
  cappedLeakHp: number;
  /** 累计协防后仍进蓝门 + 超时的怪只数 */
  finalLeaked: number;
  /** 累计协防后蓝门实际扣血 */
  actualLossHp: number;
  /** 累计兜住的怪只数 */
  caught: number;
  /** 累计实际为队友保住的血量（按单回合 ≤10 封顶折算，双人兜底按最大余数法守恒分摊） */
  savedHp: number;
  hp: number | null;
  maxHp: number | null;
  strategyLabel: string;
  nick: string;
}

export interface AssistMatchSummary {
  assistList: AssistanceView[];
  seats: AssistSeatSummary[];
  maxBarVal: number;
  totalLeaks: number;
  totalCaught: number;
  totalCappedLeakHp: number;
  totalSavedHp: number;
  totalActualLossHp: number;
  hasCapDiff: boolean;
  mvpRescuer: AssistSeatSummary | null;
  byRound: Map<number, AssistRoundSummary>;
}

/**
 * 计算单回合协防的 10 血封顶折算与实际保血/实扣血。
 *
 * 守恒保证（已结算回合）：
 * - 对每位漏怪者：`savedHp + actualLossHp === cappedLeakHp`
 * - 对每位兜底者：`0 <= savedHp <= caught`，且 `sum(savedHpByDefender) === savedHp`
 */
export function computeRoundAssistHp(a: AssistanceView): AssistRoundSummary {
  const byLeaker = new Map<number, AssistRoundPlayerHp>();
  const savedHpByDefender = new Map<number, number>();
  for (const d of a.defenders) {
    savedHpByDefender.set(d.seat, 0);
  }

  let cappedLeakHp = 0;
  let savedHp = 0;
  let actualLossHp = 0;

  for (const p of a.players) {
    if (p.leaks <= 0) continue;
    const rawLeaks = p.leaks;
    const capL = Math.min(ROUND_LP_CAP, rawLeaks);
    const rawBlueLeaks = p.finalLeaks + p.timeoutLeaks;
    const loss = Math.min(ROUND_LP_CAP, rawBlueLeaks);
    // 进行中按最坏剩余量（leaks - caught）下限计算，已结算时 leaks - caught === rawBlueLeaks
    const worstRem = Math.min(ROUND_LP_CAP, Math.max(0, rawLeaks - p.caught));
    const saved = Math.max(0, capL - worstRem);

    byLeaker.set(p.seat, {
      seat: p.seat,
      rawLeaks,
      cappedLeakHp: capL,
      rawBlueLeaks,
      actualLossHp: loss,
      savedHp: saved,
    });

    cappedLeakHp += capL;
    savedHp += saved;
    actualLossHp += loss;

    if (saved > 0) {
      const contribs = a.defenders
        .map((d) => ({
          seat: d.seat,
          order: d.order,
          count: d.caughtByLeaker.find((x) => x.seat === p.seat)?.count ?? 0,
        }))
        .filter((x) => x.count > 0);
      const totalDefCaught = contribs.reduce((sum, x) => sum + x.count, 0);
      if (totalDefCaught > 0) {
        // 最大余数法（Hamilton method）：保证整数分配、严格守恒且单人分配永不超过其击杀数
        const allocs = contribs.map((x) => {
          const exact = (saved * x.count) / totalDefCaught;
          const fl = Math.floor(exact);
          return { ...x, alloc: fl, rem: exact - fl };
        });
        let remain = saved - allocs.reduce((sum, x) => sum + x.alloc, 0);
        allocs.sort((x, y) => y.rem - x.rem || x.order - y.order || x.seat - y.seat);
        for (let i = 0; i < remain && i < allocs.length; i++) {
          allocs[i].alloc += 1;
        }
        for (const it of allocs) {
          savedHpByDefender.set(it.seat, (savedHpByDefender.get(it.seat) ?? 0) + it.alloc);
        }
      }
    }
  }

  const rawBlueLeaks = a.leaked + a.timeout;
  const hasCapDiff =
    cappedLeakHp < a.total ||
    actualLossHp < rawBlueLeaks ||
    savedHp < a.caught;

  return {
    round: a.round,
    rawTotal: a.total,
    rawCaught: a.caught,
    rawBlueLeaks,
    cappedLeakHp,
    savedHp,
    actualLossHp,
    hasCapDiff,
    byLeaker,
    savedHpByDefender,
  };
}

/** 汇总整局协防：合并历史与实时协防回合，计算 4 人原只数与 10 血封顶双口径指标。 */
export function summarizeMatchAssist(
  state: ViewState | null,
  defaultStrategyLabel = '',
): AssistMatchSummary {
  const map = new Map<number, AssistanceView>();
  for (const a of state?.assistances ?? []) map.set(a.round, a);
  if (state?.assistance) map.set(state.assistance.round, state.assistance);
  const assistList = [...map.values()].sort((a, b) => a.round - b.round);

  const playerBySeat = new Map<number, PlayerBoardView>();
  for (const p of state?.players ?? []) playerBySeat.set(p.seat, p);

  const seatSet = new Set<number>();
  for (const p of state?.players ?? []) seatSet.add(p.seat);
  for (const a of assistList) {
    for (const p of a.players) seatSet.add(p.seat);
    for (const d of a.defenders) seatSet.add(d.seat);
  }
  if (!seatSet.size && state?.mySeat != null) seatSet.add(state.mySeat);

  const leakedMap = new Map<number, number>();
  const cappedLeakMap = new Map<number, number>();
  const finalLeakMap = new Map<number, number>();
  const actualLossMap = new Map<number, number>();
  const caughtMap = new Map<number, number>();
  const savedHpMap = new Map<number, number>();
  const byRound = new Map<number, AssistRoundSummary>();

  let totalLeaks = 0;
  let totalCaught = 0;
  let totalCappedLeakHp = 0;
  let totalSavedHp = 0;
  let totalActualLossHp = 0;

  for (const a of assistList) {
    const rs = computeRoundAssistHp(a);
    byRound.set(a.round, rs);

    totalLeaks += rs.rawTotal;
    totalCaught += rs.rawCaught;
    totalCappedLeakHp += rs.cappedLeakHp;
    totalSavedHp += rs.savedHp;
    totalActualLossHp += rs.actualLossHp;

    for (const p of a.players) {
      leakedMap.set(p.seat, (leakedMap.get(p.seat) ?? 0) + p.leaks);
      finalLeakMap.set(p.seat, (finalLeakMap.get(p.seat) ?? 0) + p.finalLeaks + p.timeoutLeaks);
      const lp = rs.byLeaker.get(p.seat);
      if (lp) {
        cappedLeakMap.set(p.seat, (cappedLeakMap.get(p.seat) ?? 0) + lp.cappedLeakHp);
        actualLossMap.set(p.seat, (actualLossMap.get(p.seat) ?? 0) + lp.actualLossHp);
      }
    }
    for (const d of a.defenders) {
      caughtMap.set(d.seat, (caughtMap.get(d.seat) ?? 0) + d.caught);
      savedHpMap.set(d.seat, (savedHpMap.get(d.seat) ?? 0) + (rs.savedHpByDefender.get(d.seat) ?? 0));
    }
  }

  const seats: AssistSeatSummary[] = [...seatSet]
    .sort((a, b) => a - b)
    .map((seat) => {
      const p = playerBySeat.get(seat);
      const isSelf = state?.mySeat === seat;
      const hp = p?.hp ?? (isSelf ? state?.hp ?? null : null);
      const maxHp = p?.maxHp ?? (isSelf ? state?.maxHp ?? null : null);
      const band = p?.bandName || p?.command?.band || (isSelf ? state?.command?.band : null) || '';
      const cmdName = p?.command?.name || (isSelf ? state?.command?.name : null) || '';
      return {
        seat,
        isSelf,
        leaked: leakedMap.get(seat) ?? 0,
        cappedLeakHp: cappedLeakMap.get(seat) ?? 0,
        finalLeaked: finalLeakMap.get(seat) ?? 0,
        actualLossHp: actualLossMap.get(seat) ?? 0,
        caught: caughtMap.get(seat) ?? 0,
        savedHp: savedHpMap.get(seat) ?? 0,
        hp,
        maxHp,
        strategyLabel: band || cmdName || defaultStrategyLabel,
        nick: p?.profile?.nick || '',
      };
    });

  const maxBarVal = Math.max(1, ...seats.flatMap((s) => [s.leaked, s.caught]));

  // 兜底王按实际保血量优先，同保血量按兜住只数决胜
  let mvpRescuer: AssistSeatSummary | null = null;
  for (const s of seats) {
    if (s.caught <= 0) continue;
    if (
      !mvpRescuer ||
      s.savedHp > mvpRescuer.savedHp ||
      (s.savedHp === mvpRescuer.savedHp && s.caught > mvpRescuer.caught)
    ) {
      mvpRescuer = s;
    }
  }

  const hasCapDiff =
    totalCappedLeakHp < totalLeaks ||
    totalSavedHp < totalCaught ||
    seats.some((s) => s.cappedLeakHp < s.leaked || s.savedHp < s.caught);

  return {
    assistList,
    seats,
    maxBarVal,
    totalLeaks,
    totalCaught,
    totalCappedLeakHp,
    totalSavedHp,
    totalActualLossHp,
    hasCapDiff,
    mvpRescuer,
    byRound,
  };
}

/** 计算同轨双层进度条的外层（原只数）与内层（封顶血量）宽度百分比。 */
export function dualBarPct(
  raw: number,
  capped: number,
  maxVal: number,
  minPct: number,
): { outer: number; inner: number; hasOverflow: boolean } {
  if (raw <= 0) return { outer: 0, inner: 0, hasOverflow: false };
  const outer = Math.max(minPct, (raw / Math.max(1, maxVal)) * 100);
  const clampedCap = Math.max(0, Math.min(raw, capped));
  if (clampedCap >= raw) {
    return { outer, inner: outer, hasOverflow: false };
  }
  if (clampedCap <= 0) {
    return { outer, inner: 0, hasOverflow: true };
  }
  const proportional = outer * (clampedCap / raw);
  const inner = Math.max(2, Math.min(outer - 1.5, proportional));
  return { outer, inner, hasOverflow: true };
}
