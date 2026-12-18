/**
 * 对局记录隐私脱敏：
 *
 * 1. 默认落盘脱敏（writeRecord 默认开启，零功能损耗）：
 *    - 清空 `c2s:5` 认证握手包负载（剥离明文 UID / 对局 ID / 会话 Token），仅保留空载荷帧头供生命周期判定正常开局；
 *    - 剔除引擎完全不消费的社交帧（`c2s:361` / `s2c:362` 赛后点赞、`c2s:363` / `s2c:364` 局内表情广播，均含玩家 UID）；
 *    - 归一化 `header.source` 为纯文件名，避免携带含本机用户名的绝对路径。
 *
 * 2. 分享匿名化（`anonymizePlayers: true`，用于公开分享录包或提交 Issue）：
 *    - 在默认脱敏基础上，进一步将 `s2c:300`（开局档案）与 `s2c:802`（赛前房间同步）中全部玩家的
 *      UID / 昵称 / `#编号` 按座位替换为确定性占位值（如 `100000001`、`玩家1`、`0001`），
 *      严格维护 `u16` 长度前缀与二进制布局，确保回放、Ban 池、干员练度与战斗推演 100% 兼容。
 */

import * as path from 'node:path';
import type { Frame } from './engine';
import { u16 } from './parsers';

export interface SanitizeOptions {
  /** 是否同时匿名化 `s2c:300` 与 `s2c:802` 中的玩家 UID、昵称与 `#编号`（默认 false，保留本地复盘显示）。 */
  anonymizePlayers?: boolean;
}

export interface SanitizeStats {
  /** 被清空载荷的认证握手帧数（`c2s:5`） */
  redactedAuthFrames: number;
  /** 被剔除的无关社交帧数（`361 / 362 / 363 / 364`） */
  droppedSocialFrames: number;
  /** 被匿名化玩家信息的 `s2c:300` 帧数 */
  anonymized300Frames: number;
  /** 被匿名化玩家信息的 `s2c:802` 帧数 */
  anonymized802Frames: number;
  /** 参与匿名化映射的玩家人数 */
  anonymizedPlayers: number;
}

interface PlayerAlias {
  seat: number;
  uid: string;
  nick: string;
  nickNum: string;
}

interface BytePatch {
  start: number;
  end: number;
  replacement: Buffer;
}

/** 引擎不消费且携带玩家 UID 的社交帧（点赞 / 表情）。 */
const DROPPED_SOCIAL_MSGS = new Set([361, 362, 363, 364]);

function readUtf8Span(buf: Buffer, off: number, maxLen = 256): { str: string; start: number; end: number } | null {
  if (off < 0 || off + 2 > buf.length) return null;
  const len = u16(buf, off);
  if (len > maxLen || off + 2 + len > buf.length) return null;
  return { str: buf.toString('utf8', off + 2, off + 2 + len), start: off, end: off + 2 + len };
}

function encodeUtf8Str(str: string): Buffer {
  const body = Buffer.from(str, 'utf8');
  const out = Buffer.allocUnsafe(2 + body.length);
  out.writeUInt16BE(body.length, 0);
  body.copy(out, 2);
  return out;
}

function applyPatches(buf: Buffer, patches: BytePatch[]): Buffer {
  if (!patches.length) return buf;
  const sorted = [...patches].sort((a, b) => a.start - b.start);
  const parts: Buffer[] = [];
  let cursor = 0;
  for (const p of sorted) {
    if (p.start < cursor || p.end > buf.length || p.start > p.end) continue;
    if (p.start > cursor) parts.push(buf.subarray(cursor, p.start));
    parts.push(p.replacement);
    cursor = p.end;
  }
  if (cursor < buf.length) parts.push(buf.subarray(cursor));
  return Buffer.concat(parts);
}

function makeAlias(index: number, origUidLen: number): PlayerAlias {
  const slot = Math.max(1, index);
  const targetLen = Math.max(6, Math.min(12, origUidLen || 9));
  const base = `1${String(slot).padStart(targetLen - 1, '0')}`;
  return {
    seat: slot,
    uid: base,
    nick: `玩家${slot}`,
    nickNum: String(slot).padStart(4, '0'),
  };
}

interface Anchored300Player {
  uid: string;
  uidSpanStart: number;
  uidSpanEnd: number;
  seat: number;
  poolStart: number;
}

function find300Anchors(payload: Buffer): Anchored300Player[] {
  if (payload.length < 32) return [];
  const latin = payload.toString('latin1');
  const anchors: Anchored300Player[] = [];
  const seenSeat = new Set<number>();
  for (const m of latin.matchAll(/\d{5,12}/g)) {
    const pos = m.index;
    if (pos < 2 || u16(payload, pos - 2) !== m[0].length) continue;
    const afterUid = pos + m[0].length;
    if (afterUid + 18 > payload.length) continue;
    const seat = payload[afterUid];
    const poolCount = u16(payload, afterUid + 1);
    if (seat < 1 || seat > 4 || seenSeat.has(seat) || poolCount < 10 || poolCount > 250) continue;
    const firstKey = readUtf8Span(payload, afterUid + 3, 64);
    if (!firstKey || !firstKey.str.startsWith('chess_char_')) continue;
    seenSeat.add(seat);
    anchors.push({
      uid: m[0],
      uidSpanStart: pos - 2,
      uidSpanEnd: afterUid,
      seat,
      poolStart: afterUid + 3,
    });
  }
  return anchors;
}

function registerAliasesFrom300(payload: Buffer, aliases: Map<string, PlayerAlias>): void {
  for (const a of find300Anchors(payload)) {
    if (!aliases.has(a.uid)) {
      aliases.set(a.uid, makeAlias(a.seat, a.uid.length));
    }
  }
}

function anonymize300Payload(payload: Buffer, aliases: Map<string, PlayerAlias>): { data: Buffer; changed: boolean } {
  const anchors = find300Anchors(payload);
  if (!anchors.length) return { data: payload, changed: false };
  const patches: BytePatch[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    let alias = aliases.get(a.uid);
    if (!alias) {
      alias = makeAlias(a.seat, a.uid.length);
      aliases.set(a.uid, alias);
    }
    patches.push({
      start: a.uidSpanStart,
      end: a.uidSpanEnd,
      replacement: encodeUtf8Str(alias.uid),
    });

    const limit = i + 1 < anchors.length ? anchors[i + 1].uidSpanStart : payload.length;
    const slice = payload.subarray(a.poolStart, limit).toString('latin1');
    const bm = /band_[a-z0-9_]+/.exec(slice);
    if (!bm) continue;
    const bPos = a.poolStart + bm.index;
    if (bPos < 2 || u16(payload, bPos - 2) !== bm[0].length) continue;
    const nick = readUtf8Span(payload, bPos + bm[0].length, 96);
    const nickNum = nick ? readUtf8Span(payload, nick.end, 16) : null;
    if (!nick || !nickNum || !/^\d{1,6}$/.test(nickNum.str)) continue;
    patches.push({ start: nick.start, end: nick.end, replacement: encodeUtf8Str(alias.nick) });
    patches.push({ start: nickNum.start, end: nickNum.end, replacement: encodeUtf8Str(alias.nickNum) });
  }
  return { data: applyPatches(payload, patches), changed: patches.length > 0 };
}

function anonymize802Payload(
  payload: Buffer,
  aliases: Map<string, PlayerAlias>,
  nextSlot: () => number,
): { data: Buffer; changed: boolean } {
  if (payload.length < 24) return { data: payload, changed: false };
  const latin = payload.toString('latin1');
  const patches: BytePatch[] = [];
  const coveredStarts = new Set<number>();

  // 1) 玩家档案三元组：[u16 len][uid][u16 len][nick][u16 len][nickNum][u16 len][avatarType]
  for (const m of latin.matchAll(/\d{5,12}/g)) {
    const pos = m.index;
    if (pos < 2 || u16(payload, pos - 2) !== m[0].length) continue;
    const afterUid = pos + m[0].length;
    const nick = readUtf8Span(payload, afterUid, 96);
    const nickNum = nick ? readUtf8Span(payload, nick.end, 16) : null;
    const avType = nickNum ? readUtf8Span(payload, nickNum.end, 32) : null;
    if (!nick || !nickNum || !avType) continue;
    if (!/^\d{1,6}$/.test(nickNum.str)) continue;
    if (avType.str.length > 0 && !/^[A-Za-z0-9_]+$/.test(avType.str)) continue;

    let alias = aliases.get(m[0]);
    if (!alias) {
      alias = makeAlias(nextSlot(), m[0].length);
      aliases.set(m[0], alias);
    }
    coveredStarts.add(pos - 2);
    patches.push({ start: pos - 2, end: afterUid, replacement: encodeUtf8Str(alias.uid) });
    patches.push({ start: nick.start, end: nick.end, replacement: encodeUtf8Str(alias.nick) });
    patches.push({ start: nickNum.start, end: nickNum.end, replacement: encodeUtf8Str(alias.nickNum) });
  }

  // 2) 房间尾部的成员/房主 UID 引用（[u16 len][uid]）
  if (aliases.size > 0) {
    for (const m of latin.matchAll(/\d{5,12}/g)) {
      const pos = m.index;
      if (pos < 2 || coveredStarts.has(pos - 2) || u16(payload, pos - 2) !== m[0].length) continue;
      const alias = aliases.get(m[0]);
      if (!alias) continue;
      coveredStarts.add(pos - 2);
      patches.push({ start: pos - 2, end: pos + m[0].length, replacement: encodeUtf8Str(alias.uid) });
    }
  }

  return { data: applyPatches(payload, patches), changed: patches.length > 0 };
}

/** 归一化记录头的 source 字段，避免写入含本机用户名的完整绝对路径。 */
export function sanitizeRecordSource(source: string): string {
  const trimmed = (source ?? '').trim();
  if (!trimmed) return 'unknown';
  const normalized = trimmed.replace(/\\/g, '/');
  return path.posix.basename(normalized) || trimmed;
}

/** 对待落盘或待分享的帧序列执行隐私脱敏，返回全新数组（不修改入参对象）。 */
export function sanitizeFramesForRecord(
  frames: readonly Frame[],
  options: SanitizeOptions = {},
): { frames: Frame[]; stats: SanitizeStats } {
  const anonymizePlayers = Boolean(options.anonymizePlayers);
  const stats: SanitizeStats = {
    redactedAuthFrames: 0,
    droppedSocialFrames: 0,
    anonymized300Frames: 0,
    anonymized802Frames: 0,
    anonymizedPlayers: 0,
  };

  const aliases = new Map<string, PlayerAlias>();
  if (anonymizePlayers) {
    for (const f of frames) {
      if (f.dir === 's2c' && f.msg === 300 && f.data.length) {
        registerAliasesFrom300(f.data, aliases);
      }
    }
  }
  const usedSlots = new Set<number>([...aliases.values()].map((a) => a.seat));
  const nextSlot = (): number => {
    for (let s = 1; s <= 16; s++) {
      if (!usedSlots.has(s)) {
        usedSlots.add(s);
        return s;
      }
    }
    return usedSlots.size + 1;
  };

  const out: Frame[] = [];
  for (const f of frames) {
    // 1) 剔除引擎不消费的社交帧（点赞 / 表情，含玩家 UID）
    if (DROPPED_SOCIAL_MSGS.has(f.msg)) {
      stats.droppedSocialFrames += 1;
      continue;
    }

    // 2) 清空认证握手帧（c2s:5）载荷，彻底剥离 UID / 对局 ID / 会话 Token，同时保留开局帧锚点
    if (f.dir === 'c2s' && f.msg === 5) {
      if (f.data.length > 0) stats.redactedAuthFrames += 1;
      out.push({ t: f.t, dir: f.dir, msg: f.msg, data: Buffer.alloc(0) });
      continue;
    }

    // 3) 可选：分享匿名化模式下替换 s2c:300 / s2c:802 内的玩家 UID、昵称与 #编号
    if (anonymizePlayers && f.dir === 's2c' && f.msg === 300) {
      const res = anonymize300Payload(f.data, aliases);
      if (res.changed) stats.anonymized300Frames += 1;
      out.push({ t: f.t, dir: f.dir, msg: f.msg, data: res.data });
      continue;
    }

    if (anonymizePlayers && f.dir === 's2c' && f.msg === 802) {
      const res = anonymize802Payload(f.data, aliases, nextSlot);
      if (res.changed) stats.anonymized802Frames += 1;
      out.push({ t: f.t, dir: f.dir, msg: f.msg, data: res.data });
      continue;
    }

    out.push(f);
  }

  stats.anonymizedPlayers = aliases.size;
  return { frames: out, stats };
}
