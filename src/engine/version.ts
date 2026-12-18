/**
 * 多版本游戏数据自动识别（如 V3_1 与 V3_1_1 之间棋子编号整体偏移、特质/盟约改版）：
 *  1. 显式记录头 `header.gameVersion`；
 *  2. 开局 `s2c:300` 包内 `[chess_char_*][charId]` 预设映射精确打分（100% 确定）；
 *  3. 中途抓包（无 300）时，用 `302 / 306 / 354 / 379` 的棋子/装备编号合法性与 26 盟约人数一致性打分；
 *  4. 仍无判据时按真实时间戳对照 `versions.json` 发布时间兜底。
 */
import type { ChessData } from './chess';
import {
  BondTable,
  parseBattlePlayerSnapshots,
  parsePlayerBondTable,
  parseTeamBondTables,
} from './bonds';
import { parsePlayerContents, type RosterChar, type RosterItem, type UnitPos } from './parsers';

export interface VersionFrameLike {
  t: number;
  dir: 'c2s' | 's2c';
  msg: number;
  data: Buffer;
}

export interface VersionRecordLike {
  header?: { gameVersion?: string; createdAt?: string };
  frames?: VersionFrameLike[];
}

interface FrameScore {
  valid: number;
  invalid: number;
  bondErr: number;
  bondChecks: number;
}

const MIN_REAL_EPOCH_MS = 1_700_000_000_000;

/** 从 `s2c:300` 的 `(chess_char_* -> charId)` 键值对中精确匹配版本。 */
export function detectVersionFrom300(payload: Buffer, data: ChessData): string | null {
  if (data.versions.size <= 1 || payload.length < 64) return null;
  const latin = payload.toString('latin1');
  const pairs: Array<{ key: string; charId: string }> = [];
  for (const m of latin.matchAll(/chess_char_\d+_[0-9a-z_]+/g)) {
    const key = m[0];
    const after = m.index + key.length;
    if (after + 2 > payload.length) continue;
    const len = payload.readUInt16BE(after);
    if (len < 6 || len > 64 || after + 2 + len > payload.length) continue;
    const charId = payload.toString('ascii', after + 2, after + 2 + len);
    if (!/^char_\d+_[0-9a-z_]+$/.test(charId)) continue;
    pairs.push({ key, charId });
  }
  if (pairs.length < 5) return null;

  const ranked: Array<{ version: string; score: number; hit: number }> = [];
  for (const [version, verData] of data.versions) {
    let hit = 0;
    let miss = 0;
    for (const p of pairs) {
      const allowed = verData.presetCharIds.get(p.key);
      if (!allowed) continue;
      if (allowed.includes(p.charId)) hit++;
      else miss++;
    }
    ranked.push({ version, score: hit - miss * 2, hit });
  }
  ranked.sort((a, b) => b.score - a.score || b.hit - a.hit);
  if (ranked.length >= 2 && ranked[0].hit >= 5 && ranked[0].score > ranked[1].score) {
    return ranked[0].version;
  }
  return null;
}

function scorePlayerData(
  chars: RosterChar[],
  items: RosterItem[],
  units: UnitPos[] | null,
  table: BondTable | null,
  ver: ChessData,
  acc: FrameScore,
): void {
  const boardSet = units ? new Set(units.filter((u) => u.f === 0 && u.x >= 1 && u.y >= 1).map((u) => u.e)) : null;
  for (const c of chars) {
    if (ver.charIds.has(c.chess)) acc.valid++;
    else acc.invalid++;
  }
  for (const it of items) {
    if (ver.itemIds.has(it.chess)) acc.valid++;
    else acc.invalid++;
  }
  if (!table || !chars.length) return;

  const counts = new Map<string, Set<string>>();
  for (const c of chars) {
    const key = ver.charIds.get(c.chess);
    if (!key) continue;
    const base = ver.upgradeOf.get(key) ?? key;
    const onBoard = boardSet ? boardSet.has(c.entityId) : true;
    for (const bid of ver.chessBonds.get(c.chess) ?? []) {
      const def = ver.bonds.get(bid);
      if (!def) continue;
      if (!onBoard && !def.bench) continue;
      let set = counts.get(bid);
      if (!set) {
        set = new Set<string>();
        counts.set(bid, set);
      }
      set.add(base);
    }
  }

  for (const row of table.rows) {
    let matchedId: string | null = null;
    for (const [bid, def] of ver.bonds) {
      if (def.identifier === row.identifier) {
        matchedId = bid;
        break;
      }
    }
    if (!matchedId) continue;
    const def = ver.bonds.get(matchedId)!;
    // 绝技只数精锐、调和/协防规则特殊，跳过避免误判
    if (def.mode === 'golden' || matchedId === 'maniShip' || matchedId === 'emptyShip') continue;
    const est = counts.get(matchedId)?.size ?? 0;
    if (row.charCount > 0 || est > 0) {
      acc.bondChecks++;
      if (est > row.charCount) acc.bondErr += (est - row.charCount) * 2;
      else if (est < row.charCount) acc.bondErr += row.charCount - est;
    }
  }
}

function scoreFrame(frame: VersionFrameLike, ver: ChessData, acc: FrameScore): void {
  if (frame.dir !== 's2c') return;
  const bondIds = new Set([...ver.bonds.values()].map((b) => b.identifier));
  if (frame.msg === 306 || frame.msg === 354) {
    const shelf = frame.msg === 306 ? 12 : 19;
    const table = parsePlayerBondTable(frame.data, shelf, bondIds);
    const contents = parsePlayerContents(frame.data, shelf, ver.charIds, ver.itemIds);
    if (!contents) {
      if (table) acc.invalid += 10;
      return;
    }
    scorePlayerData(contents.roster.chars, contents.roster.items, contents.units, table, ver, acc);
  } else if (frame.msg === 302) {
    const players = parseTeamBondTables(frame.data, bondIds);
    for (const p of players) {
      if (p.shelf == null) continue;
      const contents = parsePlayerContents(frame.data, p.shelf, ver.charIds, ver.itemIds);
      if (!contents) {
        acc.invalid += 10;
        continue;
      }
      scorePlayerData(contents.roster.chars, contents.roster.items, contents.units, p.table, ver, acc);
    }
  } else if (frame.msg === 379) {
    const snaps = parseBattlePlayerSnapshots(frame.data, bondIds);
    for (const s of snaps) {
      scorePlayerData(s.chars, s.items, null, s.table, ver, acc);
    }
  }
}

function rankScore(s: FrameScore): number {
  return s.valid - s.invalid * 50 - s.bondErr * 6;
}

/** 对单帧做版本识别（300 精确匹配；302/306/354/379 合法性与盟约一致性判分）。 */
export function detectVersionFromFrame(frame: VersionFrameLike, data: ChessData): string | null {
  if (data.versions.size <= 1 || frame.dir !== 's2c') return null;
  if (frame.msg === 300) return detectVersionFrom300(frame.data, data);
  if (![302, 306, 354, 379].includes(frame.msg)) return null;

  const ranked: Array<{ version: string; score: number; stat: FrameScore }> = [];
  for (const [version, ver] of data.versions) {
    const stat: FrameScore = { valid: 0, invalid: 0, bondErr: 0, bondChecks: 0 };
    scoreFrame(frame, ver, stat);
    ranked.push({ version, score: rankScore(stat), stat });
  }
  ranked.sort((a, b) => b.score - a.score);
  if (
    ranked.length >= 2 &&
    (ranked[0].stat.valid > 0 || ranked[1].stat.invalid > 0) &&
    ranked[0].score > ranked[1].score
  ) {
    return ranked[0].version;
  }
  return null;
}

/** 仅对真实 epoch 毫秒时间戳生效，避免影响合成测试包（t = 1, 2, 3…）。 */
export function detectVersionForTimestamp(tMs: number, data: ChessData): string | null {
  if (data.versionOrder.length <= 1 || !Number.isFinite(tMs) || tMs < MIN_REAL_EPOCH_MS) return null;
  let chosen = data.versionOrder[0].version;
  for (const item of data.versionOrder) {
    if (item.releasedAt <= tMs) chosen = item.version;
  }
  return chosen;
}

/** 结合记录头、300 包、前若干关键同步帧与时间戳，综合判定整条录包所属版本。 */
export function detectVersionFromRecord(record: VersionRecordLike, data: ChessData): string {
  if (data.versions.size <= 1) return data.version;

  const explicit = record.header?.gameVersion;
  if (explicit && data.versions.has(explicit)) return explicit;

  const frames = record.frames ?? [];
  for (const f of frames) {
    if (f.dir === 's2c' && f.msg === 300) {
      const hit = detectVersionFrom300(f.data, data);
      if (hit) return hit;
    }
  }

  const stats = new Map<string, FrameScore>();
  for (const version of data.versions.keys()) {
    stats.set(version, { valid: 0, invalid: 0, bondErr: 0, bondChecks: 0 });
  }
  let sampled = 0;
  for (const f of frames) {
    if (f.dir !== 's2c' || ![302, 306, 354, 379].includes(f.msg)) continue;
    for (const [version, ver] of data.versions) {
      scoreFrame(f, ver, stats.get(version)!);
    }
    if (++sampled >= 12) break;
  }
  const ranked = [...stats.entries()]
    .map(([version, stat]) => ({ version, score: rankScore(stat), stat }))
    .sort((a, b) => b.score - a.score);
  if (
    ranked.length >= 2 &&
    (ranked[0].stat.valid > 0 || ranked[1].stat.invalid > 0) &&
    ranked[0].score > ranked[1].score
  ) {
    return ranked[0].version;
  }

  const t0 = frames.length ? frames[0].t : Number.NaN;
  const byFrameTime = detectVersionForTimestamp(t0, data);
  if (byFrameTime) return byFrameTime;

  const createdMs = record.header?.createdAt ? Date.parse(record.header.createdAt) : Number.NaN;
  const byCreated = detectVersionForTimestamp(createdMs, data);
  if (byCreated) return byCreated;

  return data.version;
}

/** 按录包内容解析出对应版本的 ChessData（找不到时安全回退默认最新版本）。 */
export function resolveChessData(data: ChessData, record: VersionRecordLike): ChessData {
  const version = detectVersionFromRecord(record, data);
  return data.versions.get(version) ?? data;
}
