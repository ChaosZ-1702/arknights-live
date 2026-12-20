import { countedRosterEnd } from './bonds';
import { ChessData, SeatChessResolver, chessName, isGolden } from './chess';
import { parseGamePhase } from './parsers';

/**
 * 兜底战场位置：
 * - solo：仅 1 人兜底（直面蓝门）
 * - front：2 人兜底时的前战场（实包 defenders[1]，右侧红门直接出怪、先接敌）
 * - back：2 人兜底时的后战场（实包 defenders[0]，承接前场漏怪、身后蓝门）
 * - unknown：中途抓包丢失 302 state=5、仅凭 c2s:313 反推兜底玩家时使用
 */
export type AssistArenaRole = 'solo' | 'front' | 'back' | 'unknown';

export type AssistOutcome = 'pending' | 'caught' | 'leaked' | 'timeout';

export type AssistStatus = 'live' | 'settled' | 'timeout' | 'partial';

export interface HelpBattleEnemy {
  seat: number;
  enemyId: string;
  instanceId: number;
  isSummon: boolean;
  specialFlag: number;
}

export interface HelpBattleDefender {
  seat: number;
  role: AssistArenaRole;
  /** 接敌顺序：0 = 先接敌（front/solo），1 = 后战场（back） */
  order: number;
  chars: Array<{ entityId: number; chessId: number }>;
}

export interface HelpBattlePacket {
  round: number;
  escaped: HelpBattleEnemy[];
  defenders: HelpBattleDefender[];
}

export interface AssistKillPacket {
  instanceId: number;
  isSummon: boolean;
  killerSeat: number;
  /** 0xFFFFFFFF 归一化为 null（盟约/持续伤/召唤物等非单干员击杀） */
  killerEntityId: number | null;
  sourceType: number;
}

export interface AssistLeakPacket {
  instanceId: number;
  isSummon: boolean;
}

export interface AssistSettlementLeaked {
  leakerSeat: number;
  enemyId: string;
  instanceId: number;
  isSummon: boolean;
  specialFlag: number;
}

export interface AssistSettlementKilled {
  killerSeat: number;
  leakerSeat: number;
  enemyId: string;
  instanceId: number;
  isSummon: boolean;
  specialFlag: number;
  killerEntityId: number | null;
  sourceType: number;
}

export interface AssistSettlementPacket {
  round: number;
  flag1: number;
  leaked: AssistSettlementLeaked[];
  killed: AssistSettlementKilled[];
}

export interface AssistEnemyItem {
  instanceId: number;
  leakerSeat: number;
  enemyId: string;
  enemyName: string;
  isSummon: boolean;
  specialFlag: number;
  outcome: AssistOutcome;
  killerSeat: number | null;
  killerRole: AssistArenaRole | null;
  killerEntityId: number | null;
  killerOperator: string | null;
  killerAv: string | null;
  killSourceType: number | null;
  resolvedAt: number | null;
}

export interface AssistEnemySummary {
  enemyId: string;
  enemyName: string;
  isSummon: boolean;
  specialFlag: number;
  total: number;
  caught: number;
  leaked: number;
  timeout: number;
  caughtBy: Array<{ seat: number; role: AssistArenaRole; count: number }>;
}

export interface AssistOperatorKill {
  entityId: number | null;
  name: string;
  av: string;
  elite: boolean;
  standInFor?: string;
  count: number;
}

export interface AssistDefender {
  seat: number;
  role: AssistArenaRole;
  order: number;
  caught: number;
  caughtByLeaker: Array<{ seat: number; count: number }>;
  killsByOperator: AssistOperatorKill[];
}

export interface AssistPlayerSummary {
  seat: number;
  /** 协防开始时该玩家原漏怪数（保持与既有字段兼容，不随协防击杀递减） */
  leaks: number;
  /** 协防帮其兜住的怪数 */
  caught: number;
  /** 最终进入后排蓝门的数量 */
  finalLeaks: number;
  /** 倒计时结束仍存活在场上超时未清的数量 */
  timeoutLeaks: number;
  /** 该玩家漏出的怪物按类别汇总 */
  enemies: AssistEnemySummary[];
}

export interface AssistanceView {
  round: number;
  /** 协防开始的全队漏怪总数，包含无 enemyId 的召唤物；不随协防击杀递减。 */
  total: number;
  /** 按 1..4 号位排列的每名玩家漏怪与兜底汇总 */
  players: AssistPlayerSummary[];
  /** 实际兜底玩家，按接敌顺序排列：[front, back] 或 [solo] */
  defenders: AssistDefender[];
  /** 当前累计兜住数 */
  caught: number;
  /** 最终漏进后排蓝门的数量 */
  leaked: number;
  /** 倒计时超时仍存活的数量 */
  timeout: number;
  /** 尚未决出结局的数量（进行中 > 0，结束后为 0） */
  pending: number;
  /** 协防统计状态：live=进行中，settled=已完整结算，timeout=超时截断推算，partial=不完整 */
  status: AssistStatus;
  /** 是否收到过 c2s:313 协防结算包 */
  hasSettlement: boolean;
  startedAt: number | null;
  endedAt: number | null;
  /** 全队漏怪按类别汇总 */
  enemiesByType: AssistEnemySummary[];
  /** 逐只怪物明细 */
  enemies: AssistEnemyItem[];
}

interface DefenderCharInfo {
  entityId: number;
  chessId: number;
  name: string;
  av: string;
  elite: boolean;
  standInFor?: string;
}

interface ActiveSession {
  view: AssistanceView;
  enemyByInst: Map<number, AssistEnemyItem>;
  defRoleBySeat: Map<number, AssistArenaRole>;
  defCharsBySeat: Map<number, Map<number, DefenderCharInfo>>;
}

const UNKNOWN_ENTITY = 0xffffffff;

function resolveEnemyName(enemyId: string, data?: ChessData): string {
  if (!enemyId) return '召唤物';
  return data?.enemyNames.get(enemyId) ?? enemyId;
}

function resolveAvatar(chessId: number, data?: ChessData): string {
  if (!data) return '';
  const direct = data.avatars.get(chessId);
  if (direct) return direct;
  const key = data.charIds.get(chessId) ?? '';
  const m = /chess_char_(\d+)_diy(\d+)/.exec(key);
  return (m && data.diySlotChar.get(`${m[1]}:${m[2]}`)) || '';
}

function resolveDefenderChar(
  seat: number,
  entityId: number,
  chessId: number,
  data?: ChessData,
  resolver?: SeatChessResolver,
): DefenderCharInfo {
  if (resolver) {
    const info = resolver(seat, chessId);
    return {
      entityId,
      chessId,
      name: info.name,
      av: info.av,
      elite: data ? isGolden(data, chessId) : false,
      ...(info.standInFor ? { standInFor: info.standInFor } : {}),
    };
  }
  return {
    entityId,
    chessId,
    name: data ? chessName(data, chessId) : `#${chessId}`,
    av: resolveAvatar(chessId, data),
    elite: data ? isGolden(data, chessId) : false,
  };
}

function unattributedKillLabel(sourceType: number | null): string {
  if (sourceType === 3) return '召唤物/装置';
  return '盟约/其他';
}

/** 协防部署：座位、计数拥有表、陷阱、布局、完整盟约表、每条 7B 的战斗状态。 */
function parseDefenderBlock(
  p: Buffer,
  start: number,
  identifiers: ReadonlySet<number>,
): { end: number; chars: Array<{ entityId: number; chessId: number }> } | null {
  const roster = countedRosterEnd(p, start + 1);
  if (roster === null || roster + 2 > p.length) return null;
  const charCount = p.readUInt16BE(start + 1);
  const chars: Array<{ entityId: number; chessId: number }> = [];
  let coff = start + 3;
  for (let c = 0; c < charCount; c++) {
    const entityId = p.readUInt32BE(coff);
    const eqCount = p.readUInt16BE(coff + 4);
    const chessId = p.readUInt16BE(coff + 6 + 4 * eqCount);
    chars.push({ entityId, chessId });
    coff += 11 + 4 * eqCount;
  }
  const traps = p.readUInt16BE(roster);
  let off = roster + 2 + 6 * traps;
  if (traps > 64 || off + 2 > p.length) return null;
  const positions = p.readUInt16BE(off);
  off += 2 + 10 * positions;
  if (positions > 40) return null;
  const bondEnd = off + 2 + 7 * identifiers.size;
  if (!identifiers.size || bondEnd + 2 > p.length || p.readUInt16BE(off) !== identifiers.size) return null;
  const seen = new Set<number>();
  for (let i = 0; i < identifiers.size; i++) {
    const at = off + 2 + 7 * i, id = p[at + 5];
    // 协防时 +3/+4 可非零（实包 11/13 号盟约为 00 0c），不套用休整表的零约束。
    if (p[at] > 1 || !identifiers.has(id) || seen.has(id)) return null;
    seen.add(id);
  }
  const statuses = p.readUInt16BE(bondEnd);
  const end = bondEnd + 2 + 7 * statuses;
  return statuses <= 80 && end <= p.length ? { end, chars } : null;
}

/** 六个零字节的未启用字段 + 全局敌人效果列表；要求读到包尾。 */
function validTail(p: Buffer, off: number): boolean {
  if (off + 8 > p.length || p.readUInt32BE(off) !== 0 || p.readUInt16BE(off + 4) !== 0) return false;
  const count = p.readUInt16BE(off + 6);
  off += 8;
  for (let i = 0; i < count; i++) {
    if (off + 2 > p.length) return false;
    const len = p.readUInt16BE(off);
    off += 2;
    if (!len || len > 128 || off + len + 4 > p.length ||
        !/^aceffect_[a-z0-9_]+$/.test(p.toString('latin1', off, off + len))) return false;
    off += len + 4;
  }
  return off === p.length;
}

/**
 * 解析 s2c:302 (state=5) 的 helpBattleInfo：
 * - escapedEnemies：每位漏怪玩家的每只怪物（含 enemyId / instanceId / 召唤物与特殊怪标志）
 * - defenders：实际兜底玩家与完整阵容。2 人兜底时实包 defs[1]=前战场（先接敌）、defs[0]=后战场（贴蓝门），
 *   返回时统一按接敌顺序排为 [front, back]（1 人兜底为 [solo]）。
 */
export function parseHelpBattle(p: Buffer, identifiers: ReadonlySet<number>): HelpBattlePacket | null {
  const phase = parseGamePhase(p);
  if (phase?.phase !== 'assist') return null;
  let found: HelpBattlePacket | null = null;
  for (let start = 11; start + 6 <= p.length; start++) {
    // helpBattleInfo 前的五个保留字节均为零；排除末条敌人内部伪装出的空列表。
    if (start < 16 || p[start] !== 1 || p.subarray(start - 5, start).some(v => v !== 0)) continue;
    const count = p.readUInt16BE(start + 1);
    let off = start + 3;
    if (count > Math.floor((p.length - off) / 9)) continue;
    const escaped: HelpBattleEnemy[] = [];
    let valid = true;
    for (let i = 0; i < count; i++) {
      if (off + 3 > p.length) { valid = false; break; }
      const seat = p[off], len = p.readUInt16BE(off + 1);
      off += 3;
      if (seat < 1 || seat > 4 || len > 128 || off + len + 6 > p.length) { valid = false; break; }
      const enemyId = len ? p.toString('latin1', off, off + len) : '';
      if (len && !/^enemy_[0-9a-z_]+$/.test(enemyId)) { valid = false; break; }
      off += len;
      const instanceId = p.readUInt32BE(off);
      const b4 = p[off + 4], b5 = p[off + 5];
      if (b4 > 1 || b5 > 4 || (!len && b4 !== 1)) { valid = false; break; }
      off += 6;
      escaped.push({ seat, enemyId, instanceId, isSummon: b4 === 1 && !enemyId, specialFlag: b5 });
    }
    if (!valid || off + 2 > p.length) continue;
    const defCount = p.readUInt16BE(off);
    off += 2;
    if (defCount < 1 || defCount > 2) continue;
    const rawDefs: Array<{ seat: number; chars: Array<{ entityId: number; chessId: number }> }> = [];
    const seats = new Set<number>();
    for (let i = 0; i < defCount; i++) {
      const seat = p[off];
      if (seat < 1 || seat > 4 || seats.has(seat)) { valid = false; break; }
      seats.add(seat);
      const blk = parseDefenderBlock(p, off, identifiers);
      if (!blk) { valid = false; break; }
      rawDefs.push({ seat, chars: blk.chars });
      off = blk.end;
    }
    if (!valid || !validTail(p, off)) continue;
    if (found) return null;
    const defenders: HelpBattleDefender[] = rawDefs.length === 2
      ? [
          { seat: rawDefs[1].seat, role: 'front', order: 0, chars: rawDefs[1].chars },
          { seat: rawDefs[0].seat, role: 'back', order: 1, chars: rawDefs[0].chars },
        ]
      : [{ seat: rawDefs[0].seat, role: 'solo', order: 0, chars: rawDefs[0].chars }];
    found = { round: phase.round, escaped, defenders };
  }
  return found;
}

/** 解析 c2s:367（11B）：协防逐只击杀上报。 */
export function parseAssistKill(p: Buffer): AssistKillPacket | null {
  if (p.length !== 11) return null;
  const instanceId = p.readUInt32BE(0);
  const b4 = p[4];
  const killerSeat = p[5];
  const rawEntity = p.readUInt32BE(6);
  const sourceType = p[10];
  if (b4 > 1 || killerSeat < 1 || killerSeat > 4 || sourceType > 16) return null;
  return {
    instanceId,
    isSummon: b4 === 1,
    killerSeat,
    killerEntityId: rawEntity === UNKNOWN_ENTITY ? null : rawEntity,
    sourceType,
  };
}

/** 解析 c2s:369（5B）：协防怪物进入后排蓝门（最终漏怪）上报。 */
export function parseAssistLeak(p: Buffer): AssistLeakPacket | null {
  if (p.length !== 5) return null;
  const instanceId = p.readUInt32BE(0);
  const b4 = p[4];
  if (b4 > 1) return null;
  return { instanceId, isSummon: b4 === 1 };
}

/** 解析 c2s:313（变长）：协防阶段结算上报（含未兜住清单与逐只击杀清单，需读至包尾）。 */
export function parseAssistSettlement(p: Buffer): AssistSettlementPacket | null {
  if (p.length < 6) return null;
  const round = p[0];
  const flag1 = p[1];
  if (round < 1 || round > 30 || flag1 > 4) return null;
  let off = 2;
  const leakCount = p.readUInt16BE(off);
  off += 2;
  const leaked: AssistSettlementLeaked[] = [];
  for (let i = 0; i < leakCount; i++) {
    if (off + 3 > p.length) return null;
    const leakerSeat = p[off], len = p.readUInt16BE(off + 1);
    off += 3;
    if (leakerSeat < 1 || leakerSeat > 4 || len > 128 || off + len + 6 > p.length) return null;
    const enemyId = len ? p.toString('latin1', off, off + len) : '';
    if (len && !/^enemy_[0-9a-z_]+$/.test(enemyId)) return null;
    off += len;
    const instanceId = p.readUInt32BE(off);
    const b4 = p[off + 4], b5 = p[off + 5];
    if (b4 > 1 || b5 > 4 || (!len && b4 !== 1)) return null;
    off += 6;
    leaked.push({ leakerSeat, enemyId, instanceId, isSummon: b4 === 1 && !enemyId, specialFlag: b5 });
  }
  if (off + 2 > p.length) return null;
  const killCount = p.readUInt16BE(off);
  off += 2;
  const killed: AssistSettlementKilled[] = [];
  for (let i = 0; i < killCount; i++) {
    if (off + 4 > p.length) return null;
    const killerSeat = p[off], leakerSeat = p[off + 1], len = p.readUInt16BE(off + 2);
    off += 4;
    if (killerSeat < 1 || killerSeat > 4 || leakerSeat < 1 || leakerSeat > 4 || len > 128 || off + len + 11 > p.length) {
      return null;
    }
    const enemyId = len ? p.toString('latin1', off, off + len) : '';
    if (len && !/^enemy_[0-9a-z_]+$/.test(enemyId)) return null;
    off += len;
    const instanceId = p.readUInt32BE(off);
    const b4 = p[off + 4], b5 = p[off + 5];
    const rawEntity = p.readUInt32BE(off + 6);
    const sourceType = p[off + 10];
    if (b4 > 1 || b5 > 4 || sourceType > 16 || (!len && b4 !== 1)) return null;
    off += 11;
    killed.push({
      killerSeat,
      leakerSeat,
      enemyId,
      instanceId,
      isSummon: b4 === 1 && !enemyId,
      specialFlag: b5,
      killerEntityId: rawEntity === UNKNOWN_ENTITY ? null : rawEntity,
      sourceType,
    });
  }
  return off === p.length ? { round, flag1, leaked, killed } : null;
}

function summarizeEnemies(
  items: AssistEnemyItem[],
  defenderOrder: Map<number, { order: number; role: AssistArenaRole }>,
): AssistEnemySummary[] {
  const byKey = new Map<string, AssistEnemySummary & { _bySeat: Map<number, number> }>();
  for (const it of items) {
    const key = `${it.enemyId}|${it.specialFlag}`;
    let row = byKey.get(key);
    if (!row) {
      row = {
        enemyId: it.enemyId,
        enemyName: it.enemyName,
        isSummon: it.isSummon,
        specialFlag: it.specialFlag,
        total: 0,
        caught: 0,
        leaked: 0,
        timeout: 0,
        caughtBy: [],
        _bySeat: new Map<number, number>(),
      };
      byKey.set(key, row);
    }
    row.total++;
    if (it.outcome === 'caught') {
      row.caught++;
      if (it.killerSeat != null) {
        row._bySeat.set(it.killerSeat, (row._bySeat.get(it.killerSeat) ?? 0) + 1);
      }
    } else if (it.outcome === 'leaked') {
      row.leaked++;
    } else if (it.outcome === 'timeout') {
      row.timeout++;
    }
  }
  const out: AssistEnemySummary[] = [];
  for (const row of byKey.values()) {
    const caughtBy = [...row._bySeat.entries()]
      .map(([seat, count]) => ({
        seat,
        role: defenderOrder.get(seat)?.role ?? 'unknown',
        count,
      }))
      .sort((a, b) => (defenderOrder.get(a.seat)?.order ?? 99) - (defenderOrder.get(b.seat)?.order ?? 99) || a.seat - b.seat);
    out.push({
      enemyId: row.enemyId,
      enemyName: row.enemyName,
      isSummon: row.isSummon,
      specialFlag: row.specialFlag,
      total: row.total,
      caught: row.caught,
      leaked: row.leaked,
      timeout: row.timeout,
      caughtBy,
    });
  }
  out.sort(
    (a, b) =>
      b.specialFlag - a.specialFlag ||
      Number(a.isSummon) - Number(b.isSummon) ||
      b.total - a.total ||
      a.enemyName.localeCompare(b.enemyName, 'zh-CN'),
  );
  return out;
}

function recomputeView(session: ActiveSession): void {
  const { view, defRoleBySeat, defCharsBySeat } = session;
  const defOrderMap = new Map<number, { order: number; role: AssistArenaRole }>();
  for (const d of view.defenders) {
    defOrderMap.set(d.seat, { order: d.order, role: d.role });
  }

  // 确保任何出现在击杀记录里的兜底座位都有条目（如缺失 302 仅从 313 反推）
  for (const e of view.enemies) {
    if (e.outcome === 'caught' && e.killerSeat != null && !defOrderMap.has(e.killerSeat)) {
      const role = defRoleBySeat.get(e.killerSeat) ?? 'unknown';
      const order = view.defenders.length;
      view.defenders.push({ seat: e.killerSeat, role, order, caught: 0, caughtByLeaker: [], killsByOperator: [] });
      defOrderMap.set(e.killerSeat, { order, role });
    }
  }

  let caught = 0;
  let leaked = 0;
  let timeout = 0;
  let pending = 0;

  const byLeaker = new Map<number, AssistEnemyItem[]>();
  for (let s = 1; s <= 4; s++) byLeaker.set(s, []);

  const defCaught = new Map<number, number>();
  const defByLeaker = new Map<number, Map<number, number>>();
  const defByOp = new Map<number, Map<string, AssistOperatorKill>>();

  for (const e of view.enemies) {
    byLeaker.get(e.leakerSeat)?.push(e);
    if (e.outcome === 'caught') {
      caught++;
      if (e.killerSeat != null) {
        defCaught.set(e.killerSeat, (defCaught.get(e.killerSeat) ?? 0) + 1);
        let lm = defByLeaker.get(e.killerSeat);
        if (!lm) {
          lm = new Map<number, number>();
          defByLeaker.set(e.killerSeat, lm);
        }
        lm.set(e.leakerSeat, (lm.get(e.leakerSeat) ?? 0) + 1);

        let om = defByOp.get(e.killerSeat);
        if (!om) {
          om = new Map<string, AssistOperatorKill>();
          defByOp.set(e.killerSeat, om);
        }
        const opKey = e.killerEntityId != null ? `e:${e.killerEntityId}` : `u:${e.killSourceType ?? 0}`;
        let opRow = om.get(opKey);
        if (!opRow) {
          const info = e.killerEntityId != null ? defCharsBySeat.get(e.killerSeat)?.get(e.killerEntityId) : undefined;
          opRow = {
            entityId: e.killerEntityId,
            name: e.killerOperator ?? info?.name ?? (e.killerEntityId != null ? `#${e.killerEntityId}` : unattributedKillLabel(e.killSourceType)),
            av: e.killerAv ?? info?.av ?? '',
            elite: info?.elite ?? false,
            ...(info?.standInFor ? { standInFor: info.standInFor } : {}),
            count: 0,
          };
          om.set(opKey, opRow);
        }
        opRow.count++;
      }
    } else if (e.outcome === 'leaked') {
      leaked++;
    } else if (e.outcome === 'timeout') {
      timeout++;
    } else {
      pending++;
    }
  }

  view.caught = caught;
  view.leaked = leaked;
  view.timeout = timeout;
  view.pending = pending;
  view.enemiesByType = summarizeEnemies(view.enemies, defOrderMap);

  view.players = [1, 2, 3, 4].map((seat) => {
    const list = byLeaker.get(seat) ?? [];
    let pCaught = 0;
    let pLeaked = 0;
    let pTimeout = 0;
    for (const it of list) {
      if (it.outcome === 'caught') pCaught++;
      else if (it.outcome === 'leaked') pLeaked++;
      else if (it.outcome === 'timeout') pTimeout++;
    }
    return {
      seat,
      leaks: list.length,
      caught: pCaught,
      finalLeaks: pLeaked,
      timeoutLeaks: pTimeout,
      enemies: summarizeEnemies(list, defOrderMap),
    };
  });

  for (const d of view.defenders) {
    d.caught = defCaught.get(d.seat) ?? 0;
    const lm = defByLeaker.get(d.seat);
    d.caughtByLeaker = lm
      ? [...lm.entries()].map(([seat, count]) => ({ seat, count })).sort((a, b) => a.seat - b.seat)
      : [];
    const om = defByOp.get(d.seat);
    d.killsByOperator = om
      ? [...om.values()].sort(
          (a, b) =>
            b.count - a.count ||
            Number(a.entityId == null) - Number(b.entityId == null) ||
            a.name.localeCompare(b.name, 'zh-CN'),
        )
      : [];
  }
}

function buildSessionFromHelp(
  pkt: HelpBattlePacket,
  data?: ChessData,
  startedAt: number | null = null,
  resolver?: SeatChessResolver,
): ActiveSession {
  const defRoleBySeat = new Map<number, AssistArenaRole>();
  const defCharsBySeat = new Map<number, Map<number, DefenderCharInfo>>();
  const defenders: AssistDefender[] = pkt.defenders.map((d) => {
    defRoleBySeat.set(d.seat, d.role);
    const charMap = new Map<number, DefenderCharInfo>();
    for (const c of d.chars) {
      charMap.set(c.entityId, resolveDefenderChar(d.seat, c.entityId, c.chessId, data, resolver));
    }
    defCharsBySeat.set(d.seat, charMap);
    return {
      seat: d.seat,
      role: d.role,
      order: d.order,
      caught: 0,
      caughtByLeaker: [],
      killsByOperator: [],
    };
  });

  const enemyByInst = new Map<number, AssistEnemyItem>();
  const enemies: AssistEnemyItem[] = pkt.escaped.map((e) => {
    const item: AssistEnemyItem = {
      instanceId: e.instanceId,
      leakerSeat: e.seat,
      enemyId: e.enemyId,
      enemyName: resolveEnemyName(e.enemyId, data),
      isSummon: e.isSummon,
      specialFlag: e.specialFlag,
      outcome: 'pending',
      killerSeat: null,
      killerRole: null,
      killerEntityId: null,
      killerOperator: null,
      killerAv: null,
      killSourceType: null,
      resolvedAt: null,
    };
    enemyByInst.set(e.instanceId, item);
    return item;
  });

  const view: AssistanceView = {
    round: pkt.round,
    total: enemies.length,
    players: [1, 2, 3, 4].map((seat) => ({
      seat,
      leaks: 0,
      caught: 0,
      finalLeaks: 0,
      timeoutLeaks: 0,
      enemies: [],
    })),
    defenders,
    caught: 0,
    leaked: 0,
    timeout: 0,
    pending: enemies.length,
    status: 'live',
    hasSettlement: false,
    startedAt,
    endedAt: null,
    enemiesByType: [],
    enemies,
  };

  const session: ActiveSession = { view, enemyByInst, defRoleBySeat, defCharsBySeat };
  recomputeView(session);
  return session;
}

/**
 * 302 state=5 的 helpBattleInfo 一次性快照解析入口。
 * 返回初始协防视图（含每玩家漏怪数与明细、兜底玩家前后场顺序、怪物清单）。
 */
export function parseAssistance(p: Buffer, identifiers: ReadonlySet<number>, data?: ChessData): AssistanceView | null {
  const pkt = parseHelpBattle(p, identifiers);
  if (!pkt) return null;
  return buildSessionFromHelp(pkt, data, null).view;
}

/**
 * 整局协防状态跟踪器：
 * - 吃 s2c:302 (state=5) 建立初始漏怪清单与前后场兜底干员映射
 * - 吃 c2s:367 / c2s:369 实时更新每只怪的击杀者（座位 + 干员）或漏进蓝门结局
 * - 吃 c2s:313 做最终权威对账（同时支持中途抓包漏掉 302 时反推该波协防）
 * - 离场时对倒计时超时强截（未发 313）的剩余活怪自动标记为 timeout
 */
export class AssistTracker {
  readonly rounds: AssistanceView[] = [];
  private active: ActiveSession | null = null;
  private orphanKills = new Map<number, { pkt: AssistKillPacket; at: number }>();
  private orphanLeaks = new Map<number, { pkt: AssistLeakPacket; at: number }>();

  constructor(private data?: ChessData, private resolver?: SeatChessResolver) {}
  setData(data: ChessData): void { this.data = data; }
  setResolver(resolver?: SeatChessResolver): void { this.resolver = resolver; }

  get current(): AssistanceView | null {
    return this.active?.view ?? null;
  }

  /** 进入协防并解析 302 state=5；同回合重复包不覆盖初始出怪清单。 */
  startFromPacket(p: Buffer, identifiers: ReadonlySet<number>, at: number): AssistanceView | null {
    const pkt = parseHelpBattle(p, identifiers);
    if (!pkt) return null;
    if (this.active && this.active.view.round === pkt.round) return null;
    if (this.rounds.some((r) => r.round === pkt.round)) return null;

    const session = buildSessionFromHelp(pkt, this.data, at, this.resolver);
    this.active = session;
    this.insertRound(session.view);
    this.orphanKills.clear();
    this.orphanLeaks.clear();
    return session.view;
  }

  /** c2s:367 逐只击杀事件。 */
  onKill(p: Buffer, at: number): boolean {
    const pkt = parseAssistKill(p);
    if (!pkt) return false;
    if (!this.active) {
      this.orphanKills.set(pkt.instanceId, { pkt, at });
      return false;
    }
    const item = this.active.enemyByInst.get(pkt.instanceId);
    if (!item) return false;
    this.applyKillToItem(this.active, item, pkt.killerSeat, pkt.killerEntityId, pkt.sourceType, at);
    recomputeView(this.active);
    return true;
  }

  /** c2s:369 逐只进后排蓝门事件。 */
  onLeak(p: Buffer, at: number): boolean {
    const pkt = parseAssistLeak(p);
    if (!pkt) return false;
    if (!this.active) {
      this.orphanLeaks.set(pkt.instanceId, { pkt, at });
      return false;
    }
    const item = this.active.enemyByInst.get(pkt.instanceId);
    if (!item) return false;
    item.outcome = 'leaked';
    item.resolvedAt = item.resolvedAt ?? at;
    recomputeView(this.active);
    return true;
  }

  /** c2s:313 协防结算包；同回合重复重发幂等。 */
  onSettlement(p: Buffer, at: number): { view: AssistanceView; newlySettled: boolean } | null {
    const pkt = parseAssistSettlement(p);
    if (!pkt) return null;

    let session = this.active && this.active.view.round === pkt.round ? this.active : null;
    if (!session) {
      // 已结算过同回合（如客户端重发 313）则直接幂等返回
      const existing = this.rounds.find((r) => r.round === pkt.round);
      if (existing) return { view: existing, newlySettled: false };
      // 中途开始抓包漏掉了 302 state=5：直接凭 313 重建该回合协防明细
      session = this.buildSessionFromSettlement(pkt, at);
      this.insertRound(session.view);
      this.orphanKills.clear();
      this.orphanLeaks.clear();
      return { view: session.view, newlySettled: true };
    }

    const wasSettled = session.view.hasSettlement;
    for (const k of pkt.killed) {
      let item = session.enemyByInst.get(k.instanceId);
      if (!item) {
        item = this.createEnemyItem(k.instanceId, k.leakerSeat, k.enemyId, k.isSummon, k.specialFlag);
        session.enemyByInst.set(k.instanceId, item);
        session.view.enemies.push(item);
        session.view.total = session.view.enemies.length;
      }
      this.applyKillToItem(session, item, k.killerSeat, k.killerEntityId, k.sourceType, item.resolvedAt ?? at);
    }
    for (const l of pkt.leaked) {
      let item = session.enemyByInst.get(l.instanceId);
      if (!item) {
        item = this.createEnemyItem(l.instanceId, l.leakerSeat, l.enemyId, l.isSummon, l.specialFlag);
        session.enemyByInst.set(l.instanceId, item);
        session.view.enemies.push(item);
        session.view.total = session.view.enemies.length;
      }
      item.outcome = 'leaked';
      item.resolvedAt = item.resolvedAt ?? at;
    }

    session.view.hasSettlement = true;
    session.view.endedAt = session.view.endedAt ?? at;
    recomputeView(session);
    session.view.status = session.view.pending === 0 ? 'settled' : 'partial';
    return { view: session.view, newlySettled: !wasSettled };
  }

  /**
   * 协防阶段结束（切入下一波休整或终局结算）：
   * - 若已收到 313，只解除 active 指针（数据继续保留在 rounds 历史里）
   * - 若未收到 313（倒计时 60s 结束强截），将场上剩余 pending 怪标记为 timeout 并完成汇总
   */
  finalize(at: number): { view: AssistanceView; newlySettled: boolean } | null {
    const session = this.active;
    if (!session) return null;
    this.active = null;
    const wasSettled = session.view.hasSettlement;
    if (!wasSettled) {
      for (const e of session.view.enemies) {
        if (e.outcome === 'pending') {
          e.outcome = 'timeout';
          e.resolvedAt = at;
        }
      }
      session.view.endedAt = session.view.endedAt ?? at;
      recomputeView(session);
      session.view.status = session.view.timeout > 0 ? 'timeout' : 'settled';
    }
    return { view: session.view, newlySettled: !wasSettled };
  }

  private createEnemyItem(
    instanceId: number,
    leakerSeat: number,
    enemyId: string,
    isSummon: boolean,
    specialFlag: number,
  ): AssistEnemyItem {
    return {
      instanceId,
      leakerSeat,
      enemyId,
      enemyName: resolveEnemyName(enemyId, this.data),
      isSummon,
      specialFlag,
      outcome: 'pending',
      killerSeat: null,
      killerRole: null,
      killerEntityId: null,
      killerOperator: null,
      killerAv: null,
      killSourceType: null,
      resolvedAt: null,
    };
  }

  private applyKillToItem(
    session: ActiveSession,
    item: AssistEnemyItem,
    killerSeat: number,
    killerEntityId: number | null,
    sourceType: number,
    at: number,
  ): void {
    const role = session.defRoleBySeat.get(killerSeat) ?? 'unknown';
    const charInfo = killerEntityId != null ? session.defCharsBySeat.get(killerSeat)?.get(killerEntityId) : undefined;
    item.outcome = 'caught';
    item.killerSeat = killerSeat;
    item.killerRole = role;
    item.killerEntityId = killerEntityId;
    item.killerOperator = charInfo?.name ?? null;
    item.killerAv = charInfo?.av ?? null;
    item.killSourceType = sourceType;
    item.resolvedAt = item.resolvedAt ?? at;
  }

  private buildSessionFromSettlement(pkt: AssistSettlementPacket, at: number): ActiveSession {
    const defRoleBySeat = new Map<number, AssistArenaRole>();
    const defCharsBySeat = new Map<number, Map<number, DefenderCharInfo>>();
    const seenDef = new Set<number>();
    const defenders: AssistDefender[] = [];
    for (const k of pkt.killed) {
      if (!seenDef.has(k.killerSeat)) {
        seenDef.add(k.killerSeat);
        defRoleBySeat.set(k.killerSeat, 'unknown');
        defenders.push({
          seat: k.killerSeat,
          role: 'unknown',
          order: defenders.length,
          caught: 0,
          caughtByLeaker: [],
          killsByOperator: [],
        });
      }
    }

    const enemyByInst = new Map<number, AssistEnemyItem>();
    const enemies: AssistEnemyItem[] = [];
    const view: AssistanceView = {
      round: pkt.round,
      total: pkt.killed.length + pkt.leaked.length,
      players: [1, 2, 3, 4].map((seat) => ({
        seat,
        leaks: 0,
        caught: 0,
        finalLeaks: 0,
        timeoutLeaks: 0,
        enemies: [],
      })),
      defenders,
      caught: 0,
      leaked: 0,
      timeout: 0,
      pending: 0,
      status: 'settled',
      hasSettlement: true,
      startedAt: null,
      endedAt: at,
      enemiesByType: [],
      enemies,
    };
    const session: ActiveSession = { view, enemyByInst, defRoleBySeat, defCharsBySeat };

    for (const k of pkt.killed) {
      const item = this.createEnemyItem(k.instanceId, k.leakerSeat, k.enemyId, k.isSummon, k.specialFlag);
      const orphan = this.orphanKills.get(k.instanceId);
      this.applyKillToItem(session, item, k.killerSeat, k.killerEntityId, k.sourceType, orphan?.at ?? at);
      enemyByInst.set(k.instanceId, item);
      enemies.push(item);
    }
    for (const l of pkt.leaked) {
      const item = this.createEnemyItem(l.instanceId, l.leakerSeat, l.enemyId, l.isSummon, l.specialFlag);
      const orphan = this.orphanLeaks.get(l.instanceId);
      item.outcome = 'leaked';
      item.resolvedAt = orphan?.at ?? at;
      enemyByInst.set(l.instanceId, item);
      enemies.push(item);
    }
    recomputeView(session);
    return session;
  }

  private insertRound(view: AssistanceView): void {
    const idx = this.rounds.findIndex((r) => r.round > view.round);
    if (idx === -1) this.rounds.push(view);
    else this.rounds.splice(idx, 0, view);
  }
}

export function assistRoleLabel(role: AssistArenaRole): string {
  return { front: '前场', back: '后场', solo: '单兜', unknown: '兜底' }[role];
}
