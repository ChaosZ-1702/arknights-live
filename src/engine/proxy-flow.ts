/**
 * 本地代理 / 回环（127.0.0.1）TCP 流内容识别与自动分轨路由器。
 *
 * 解决 UU 加速器等进程劫持型本地代理环境下：
 *  1. 房间服（原 6000-6009）、战斗服（原 6100-6109）与游戏自身 HTTPS/其他连接全部指向同一本地代理端口（如 127.0.0.1:1111），
 *     无法再靠端口号区分流角色和 c2s/s2c 方向；
 *  2. 不同代理可能采用透明重定向（WFP/LSP，字节 0 即原始游戏协议）、标准 SOCKS5、HTTP CONNECT，
 *     甚至在流首附带简短私有元数据头。
 *
 * 本模块纯内存、零 I/O，供实时会话（LiveSession）与离线转档（convert.ts）共用，确保在线/离线口径完全一致。
 */

import type { Dir, Frame } from './engine';
import type { PcapPacket } from './pcapng';
import { parseGamePhase, parseRoomBanPool } from './parsers';
import type { FlowEvent, RawPacket } from '../live/flows';

export type ProxyFlowRole = 'pending' | 'battle' | 'room' | 'ignored';
export type ProxyWrapKind = 'unknown' | 'transparent' | 'socks5' | 'http-connect' | 'custom-prefix';

const MAX_FRAME_LEN = 65536;
const MAX_PENDING = 96;
const MAX_PENDING_BYTES = 512 * 1024;
const MAX_PENDING_PACKETS = 512;
const MAX_PENDING_FRAMES = 128;
const MAX_HTTP_HEADER_BYTES = 4096;
const MAX_UNKNOWN_PREFIX_SCAN = 256;
const MAX_UNKNOWN_DETECT_BYTES = 2048;
const MAX_TRACKED_CONNS = 256;

/** 已确认的卫戍协议 c2s 专属消息号（与 s2c 完全不重叠）。 */
const KNOWN_C2S_MSGS = new Set<number>([
  1, 5,
  303, 307, 311, 313, 315, 317, 319, 321, 323, 325, 327,
  331, 333, 335, 337, 339, 341, 355, 357, 367, 369, 371, 372, 376, 378,
  603, 807, 809, 829, 831,
]);

/** 已确认的卫戍协议 s2c 专属消息号（与 c2s 完全不重叠）。 */
const KNOWN_S2C_MSGS = new Set<number>([
  2, 6, 110,
  300, 302, 306, 310, 320, 328, 332, 344, 348, 354, 364, 366, 379,
  604, 618, 802, 804, 810, 830, 832,
]);

export function inferArknightsMsgDir(msg: number): Dir | null {
  if (KNOWN_C2S_MSGS.has(msg)) return 'c2s';
  if (KNOWN_S2C_MSGS.has(msg)) return 's2c';
  if (msg >= 300 && msg <= 399) return (msg & 1) === 1 ? 'c2s' : 's2c';
  if ((msg >= 600 && msg <= 699) || (msg >= 800 && msg <= 899)) return (msg & 1) === 1 ? 'c2s' : 's2c';
  return null;
}

export function classifyArknightsMsgRole(msg: number): 'shared' | 'battle' | 'room' | null {
  if (msg === 1 || msg === 2 || msg === 5 || msg === 6) return 'shared';
  if (msg === 110 || (msg >= 300 && msg <= 399)) return 'battle';
  if ((msg >= 600 && msg <= 699) || (msg >= 800 && msg <= 899)) return 'room';
  return null;
}

export function isPlausibleArknightsHeader(msg: number, len: number, expectedDir?: Dir | null): boolean {
  if (len < 0 || len > MAX_FRAME_LEN) return false;
  const role = classifyArknightsMsgRole(msg);
  if (!role) return false;
  if (expectedDir) {
    const inferred = inferArknightsMsgDir(msg);
    if (inferred && inferred !== expectedDir) return false;
  }
  if (msg === 1 || msg === 2) return len >= 4 && len <= 64;
  if (msg === 5 || msg === 6) return len >= 4 && len <= 1024;
  if (msg === 300) return len >= 8 && len <= MAX_FRAME_LEN;
  if (msg === 302 || msg === 306 || msg === 310) return len >= 4 && len <= MAX_FRAME_LEN;
  return true;
}

function isObviousTlsStart(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0x16 && buf[1] === 0x03 && buf[2] <= 0x04;
}

function isObviousPlainHttpStart(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const head = buf.subarray(0, Math.min(buf.length, 8)).toString('latin1');
  return /^(?:GET |POST |PUT |HEAD |DELETE |OPTIONS |PATCH |PRI \*)/.test(head);
}

function isHttpConnectRequestStart(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const head = buf.subarray(0, Math.min(buf.length, 8)).toString('latin1');
  return 'CONNECT '.startsWith(head) || head.startsWith('CONNECT ');
}

function isHttpResponseStart(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const head = buf.subarray(0, Math.min(buf.length, 7)).toString('latin1');
  return 'HTTP/1.'.startsWith(head) || head.startsWith('HTTP/1.');
}

function parseSocks5AddressLen(buf: Buffer, atypOff: number): { total: number; port: number } | 'incomplete' | 'invalid' {
  if (buf.length <= atypOff) return 'incomplete';
  const atyp = buf[atypOff];
  if (atyp === 1) {
    if (buf.length < atypOff + 1 + 4 + 2) return 'incomplete';
    return { total: atypOff + 1 + 4 + 2, port: buf.readUInt16BE(atypOff + 5) };
  }
  if (atyp === 3) {
    if (buf.length < atypOff + 2) return 'incomplete';
    const dlen = buf[atypOff + 1];
    const end = atypOff + 2 + dlen + 2;
    if (buf.length < end) return 'incomplete';
    return { total: end, port: buf.readUInt16BE(end - 2) };
  }
  if (atyp === 4) {
    if (buf.length < atypOff + 1 + 16 + 2) return 'incomplete';
    return { total: atypOff + 1 + 16 + 2, port: buf.readUInt16BE(atypOff + 17) };
  }
  return 'invalid';
}

function parseHttpConnectTargetPort(headerText: string): number | null {
  const firstLine = headerText.split('\r\n', 1)[0] ?? '';
  const m = firstLine.match(/^CONNECT\s+\S+:(\d+)\s+HTTP\/1\.[01]$/i);
  if (!m) return null;
  const p = Number(m[1]);
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
}

/**
 * 尝试在未知短二进制前缀中寻找高置信度卫戍帧起点（防御部分加速器自带私有元数据头）。
 * 返回命中的偏移量；0 表示未命中（等待更多字节或放弃）。
 */
function findCustomPrefixSyncOffset(buf: Buffer, expectedDir: Dir | null): number {
  const maxOff = Math.min(MAX_UNKNOWN_PREFIX_SCAN, buf.length - 8);
  for (let off = 1; off <= maxOff; off++) {
    const len = buf.readUInt32BE(off);
    const msg = buf.readUInt32BE(off + 4);
    if (!isPlausibleArknightsHeader(msg, len, expectedDir)) continue;

    const frameEnd = off + 8 + len;
    const hasSecond = frameEnd + 8 <= buf.length;
    const secondOk = hasSecond
      ? isPlausibleArknightsHeader(buf.readUInt32BE(frameEnd + 4), buf.readUInt32BE(frameEnd), expectedDir)
      : false;

    if (hasSecond && !secondOk) continue;

    // 强锚点：固定 12B 心跳、握手、完整 302 阶段、完整 802 房间 Ban 位、或双连续合法帧
    if ((msg === 1 || msg === 2) && len === 12 && (frameEnd === buf.length || secondOk)) return off;
    if (msg === 5 && len >= 24 && len <= 512 && (frameEnd === buf.length || secondOk)) return off;
    if (msg === 6 && len >= 8 && len <= 64 && (frameEnd === buf.length || secondOk)) return off;
    if (msg === 302 && frameEnd <= buf.length && parseGamePhase(buf.subarray(off + 8, frameEnd)) != null) return off;
    if (msg === 802 && frameEnd <= buf.length && parseRoomBanPool(buf.subarray(off + 8, frameEnd)) != null) return off;
    if (msg === 300 && len >= 256 && len <= MAX_FRAME_LEN && buf.length >= off + 48) {
      const sample = buf.subarray(off + 8, Math.min(buf.length, off + 512)).toString('latin1');
      if (/(?:chess_|char_|act\d|band_|m0\d|m1\d)/.test(sample)) return off;
    }
    if (hasSecond && secondOk && frameEnd <= buf.length) return off;
  }
  return 0;
}

type PrefixPhase =
  | 'detecting'
  | 'socks5_c2s_greeting'
  | 'socks5_c2s_auth'
  | 'socks5_c2s_connect'
  | 'socks5_s2c_method'
  | 'socks5_s2c_auth'
  | 'socks5_s2c_reply'
  | 'http_connect_c2s'
  | 'http_connect_s2c'
  | 'ready'
  | 'rejected';

interface HalfStream {
  side: 'A' | 'B';
  isn: number | null;
  expect: number | null;
  buf: Buffer;
  pending: Map<number, Buffer>;
  pendingBytes: number;
  lastTsMs: number;
  prefixPhase: PrefixPhase;
  strippedPrefixBytes: number;
  customPrefixHex: string | null;
}

interface BufferedFrame {
  side: 'A' | 'B';
  frame: Frame;
}

interface BufferedEvent {
  side: 'A' | 'B';
  ts: number;
  kind: 'syn' | 'fin' | 'rst';
}

interface ProxyConn {
  pairKey: string;
  epA: string;
  epB: string;
  clientSide: 'A' | 'B' | null;
  role: ProxyFlowRole;
  wrapKind: ProxyWrapKind;
  socks5Method: number | null;
  targetPortHint: number | null;
  sawHttpConnect: boolean;
  seenGameHandshake: boolean;
  battleHits: number;
  roomHits: number;
  closed: boolean;
  lastActivityMs: number;
  halfA: HalfStream;
  halfB: HalfStream;
  pendingFrames: BufferedFrame[];
  pendingEvents: BufferedEvent[];
  pendingPackets: PcapPacket[];
}

export interface ProxyPushOutput {
  battleFrames: Frame[];
  battleEvents: FlowEvent[];
  roomFrames: Array<{ flow: string; frame: Frame }>;
  roomEvents: FlowEvent[];
  /** 仅当一条流刚被确认（或已是）战斗服流时，附带其原始包（含之前暂存的握手/首包）用于权威落盘 */
  battlePackets: Array<{ flow: string; pkt: PcapPacket }>;
  /** 刚升级定性时的诊断回调事件 */
  classified?: {
    flow: string;
    role: 'battle' | 'room';
    wrapKind: ProxyWrapKind;
    targetPortHint: number | null;
    customPrefixHex: string | null;
  };
  /** 当前包最终归属（供调用方统计 hadBattleTraffic / tickFlows） */
  role: ProxyFlowRole;
  canonicalFlow: string;
}

export interface UnrecognizedProxySample {
  flow: string;
  headHex: string;
  bytes: number;
}

function makeHalf(side: 'A' | 'B', tsMs: number): HalfStream {
  return {
    side,
    isn: null,
    expect: null,
    buf: Buffer.alloc(0),
    pending: new Map(),
    pendingBytes: 0,
    lastTsMs: tsMs,
    prefixPhase: 'detecting',
    strippedPrefixBytes: 0,
    customPrefixHex: null,
  };
}

export class ProxyFlowRouter {
  private conns = new Map<string, ProxyConn>();
  private activeBattleFlows = new Set<string>();
  private seenBattleFlows = new Set<string>();
  private battlePortsHint: ReadonlySet<number>;
  private roomPortsHint: ReadonlySet<number>;
  gaps = 0;
  resets = 0;
  unrecognizedSamples: UnrecognizedProxySample[] = [];

  constructor(battlePorts?: Iterable<number>, roomPorts?: Iterable<number>) {
    this.battlePortsHint = new Set(battlePorts ?? [6100, 6101, 6102, 6103, 6104, 6105, 6106, 6107, 6108, 6109]);
    this.roomPortsHint = new Set(roomPorts ?? [6000, 6001, 6002, 6003, 6004, 6005, 6006, 6007, 6008, 6009]);
  }

  get activeBattleFlowCount(): number {
    return this.activeBattleFlows.size;
  }

  get activeBattleFlowKeys(): string[] {
    return [...this.activeBattleFlows];
  }

  get seenBattleFlowKeys(): string[] {
    return [...this.seenBattleFlows];
  }

  get unrecognizedFlowCount(): number {
    return this.unrecognizedSamples.length;
  }

  reset(): void {
    this.conns.clear();
    this.activeBattleFlows.clear();
    this.seenBattleFlows.clear();
    this.gaps = 0;
    this.resets = 0;
    this.unrecognizedSamples = [];
  }

  private canonicalFlowOf(conn: ProxyConn): string {
    if (conn.clientSide === 'A') return `${conn.epA}->${conn.epB}`;
    if (conn.clientSide === 'B') return `${conn.epB}->${conn.epA}`;
    return conn.pairKey;
  }

  private dirOf(conn: ProxyConn, side: 'A' | 'B'): Dir | null {
    if (!conn.clientSide) return null;
    return conn.clientSide === side ? 'c2s' : 's2c';
  }

  private resetConn(conn: ProxyConn, tsMs: number): void {
    if (conn.role === 'battle') {
      this.activeBattleFlows.delete(this.canonicalFlowOf(conn));
    }
    conn.clientSide = null;
    conn.role = 'pending';
    conn.wrapKind = 'unknown';
    conn.socks5Method = null;
    conn.targetPortHint = null;
    conn.sawHttpConnect = false;
    conn.seenGameHandshake = false;
    conn.battleHits = 0;
    conn.roomHits = 0;
    conn.closed = false;
    conn.lastActivityMs = tsMs;
    conn.halfA = makeHalf('A', tsMs);
    conn.halfB = makeHalf('B', tsMs);
    conn.pendingFrames = [];
    conn.pendingEvents = [];
    conn.pendingPackets = [];
  }

  private pruneIfNeeded(): void {
    if (this.conns.size <= MAX_TRACKED_CONNS) return;
    // 优先淘汰已忽略或已关闭的最老连接，不动活跃战斗流
    const victims: Array<[string, ProxyConn]> = [];
    for (const entry of this.conns.entries()) {
      const c = entry[1];
      if (c.role === 'ignored' || c.closed) victims.push(entry);
    }
    victims.sort((a, b) => a[1].lastActivityMs - b[1].lastActivityMs);
    const removeCount = Math.max(32, this.conns.size - MAX_TRACKED_CONNS + 16);
    for (let i = 0; i < victims.length && i < removeCount; i++) {
      const [k, c] = victims[i];
      this.activeBattleFlows.delete(this.canonicalFlowOf(c));
      this.conns.delete(k);
    }
  }

  push(p: RawPacket, rawPkt?: PcapPacket): ProxyPushOutput {
    const out: ProxyPushOutput = {
      battleFrames: [],
      battleEvents: [],
      roomFrames: [],
      roomEvents: [],
      battlePackets: [],
      role: 'pending',
      canonicalFlow: '',
    };
    const epSrc = `${p.src}:${p.sport}`;
    const epDst = `${p.dst}:${p.dport}`;
    const isA = epSrc <= epDst;
    const epA = isA ? epSrc : epDst;
    const epB = isA ? epDst : epSrc;
    const pairKey = `${epA}<->${epB}`;
    const side: 'A' | 'B' = isA ? 'A' : 'B';
    const tsMs = Math.round(p.ts * 1000);

    let conn = this.conns.get(pairKey);
    if (!conn) {
      this.pruneIfNeeded();
      conn = {
        pairKey,
        epA,
        epB,
        clientSide: null,
        role: 'pending',
        wrapKind: 'unknown',
        socks5Method: null,
        targetPortHint: null,
        sawHttpConnect: false,
        seenGameHandshake: false,
        battleHits: 0,
        roomHits: 0,
        closed: false,
        lastActivityMs: tsMs,
        halfA: makeHalf('A', tsMs),
        halfB: makeHalf('B', tsMs),
        pendingFrames: [],
        pendingEvents: [],
        pendingPackets: [],
      };
      this.conns.set(pairKey, conn);
    }

    const isSyn = (p.flags & 0x02) !== 0;
    const isAck = (p.flags & 0x10) !== 0;
    const isFin = (p.flags & 0x01) !== 0;
    const isRst = (p.flags & 0x04) !== 0;

    let half = side === 'A' ? conn.halfA : conn.halfB;

    // 检测到端口复用的全新 SYN（非重复重传 SYN），重置旧连接状态
    if (isSyn && !isAck) {
      if (half.isn !== null && half.isn !== p.seq) {
        this.resetConn(conn, tsMs);
        half = side === 'A' ? conn.halfA : conn.halfB;
      }
      conn.clientSide = side;
    } else if (isSyn && isAck) {
      if (!conn.clientSide) {
        conn.clientSide = side === 'A' ? 'B' : 'A';
      }
    }

    conn.lastActivityMs = tsMs;
    half.lastTsMs = tsMs;

    if (conn.role === 'ignored') {
      if (isFin || isRst) conn.closed = true;
      out.role = 'ignored';
      out.canonicalFlow = this.canonicalFlowOf(conn);
      return out;
    }

    // 暂存原始包，供定性为战斗服后回放完整 TCP 流写盘
    if (rawPkt) {
      const copy: PcapPacket = { ts: rawPkt.ts, linktype: rawPkt.linktype, data: Buffer.from(rawPkt.data) };
      if (conn.role === 'pending') {
        if (conn.pendingPackets.length < MAX_PENDING_PACKETS) {
          conn.pendingPackets.push(copy);
        }
      } else if (conn.role === 'battle') {
        out.battlePackets.push({ flow: this.canonicalFlowOf(conn), pkt: copy });
      }
    }

    if (isSyn) {
      half.isn = p.seq;
      half.expect = (p.seq + 1) >>> 0;
      half.buf = Buffer.alloc(0);
      half.pending.clear();
      half.pendingBytes = 0;
      half.prefixPhase = 'detecting';
      half.strippedPrefixBytes = 0;
      half.customPrefixHex = null;
      this.emitOrBufferEvent(conn, side, tsMs, 'syn', out);
    }

    if (p.payload.length) {
      if (conn.role === 'battle') {
        this.activeBattleFlows.add(this.canonicalFlowOf(conn));
      }
      if (half.expect == null) half.expect = p.seq;

      const rel = (p.seq - half.expect) >>> 0;
      if (rel === 0) {
        this.appendBytes(conn, half, p.payload, out);
        this.drainPending(conn, half, out);
      } else if (rel < 0x80000000) {
        if (!half.pending.has(p.seq)) {
          half.pending.set(p.seq, Buffer.from(p.payload));
          half.pendingBytes += p.payload.length;
        }
        if (half.pending.size > MAX_PENDING || half.pendingBytes > MAX_PENDING_BYTES) {
          this.gaps += 1;
          const first = [...half.pending.keys()].sort((a, b) => ((a - half.expect!) >>> 0) - ((b - half.expect!) >>> 0))[0];
          half.buf = Buffer.alloc(0);
          half.pending.clear();
          half.pendingBytes = 0;
          if (first != null) half.expect = first;
        }
      } else {
        const past = (half.expect - p.seq) >>> 0;
        if (past < p.payload.length) {
          this.appendBytes(conn, half, p.payload.subarray(past), out);
          this.drainPending(conn, half, out);
        }
      }
    }

    if (isRst) {
      conn.closed = true;
      this.emitOrBufferEvent(conn, side, tsMs, 'rst', out);
    } else if (isFin) {
      conn.closed = true;
      this.emitOrBufferEvent(conn, side, tsMs, 'fin', out);
    }

    out.role = conn.role;
    out.canonicalFlow = this.canonicalFlowOf(conn);
    return out;
  }

  private emitOrBufferEvent(
    conn: ProxyConn,
    side: 'A' | 'B',
    tsMs: number,
    kind: 'syn' | 'fin' | 'rst',
    out: ProxyPushOutput,
  ): void {
    if (conn.role === 'ignored') return;
    if (conn.role === 'pending') {
      if (conn.pendingEvents.length < 32) {
        conn.pendingEvents.push({ side, ts: tsMs, kind });
      }
      return;
    }
    const flow = this.canonicalFlowOf(conn);
    const dir: Dir = this.dirOf(conn, side) ?? 'c2s';
    const ev: FlowEvent = { ts: tsMs, flow, dir, kind };
    if (conn.role === 'battle') {
      if (kind === 'syn') this.activeBattleFlows.add(flow);
      else this.activeBattleFlows.delete(flow);
      out.battleEvents.push(ev);
    } else if (conn.role === 'room') {
      out.roomEvents.push(ev);
    }
  }

  private appendBytes(conn: ProxyConn, half: HalfStream, data: Buffer, out: ProxyPushOutput): void {
    half.buf = half.buf.length ? Buffer.concat([half.buf, data]) : Buffer.from(data);
    half.expect = ((half.expect ?? 0) + data.length) >>> 0;
    if (conn.role === 'ignored') {
      half.buf = Buffer.alloc(0);
      return;
    }
    this.advancePrefix(conn, half);
    if (half.prefixPhase === 'ready' && (conn.role as ProxyFlowRole) !== 'ignored') {
      this.sliceFrames(conn, half, out);
    }
  }

  private drainPending(conn: ProxyConn, half: HalfStream, out: ProxyPushOutput): void {
    for (;;) {
      const next = half.pending.get(half.expect!);
      if (!next) break;
      half.pending.delete(half.expect!);
      half.pendingBytes -= next.length;
      this.appendBytes(conn, half, next, out);
    }
  }

  private rejectConn(conn: ProxyConn, half: HalfStream, recordUnrecognized: boolean): void {
    if (recordUnrecognized && half.buf.length >= 4 && this.unrecognizedSamples.length < 8) {
      const flow = this.canonicalFlowOf(conn);
      if (!this.unrecognizedSamples.some((s) => s.flow === flow)) {
        this.unrecognizedSamples.push({
          flow,
          headHex: half.buf.subarray(0, Math.min(half.buf.length, 24)).toString('hex'),
          bytes: half.buf.length,
        });
      }
    }
    conn.role = 'ignored';
    conn.halfA.prefixPhase = 'rejected';
    conn.halfB.prefixPhase = 'rejected';
    conn.halfA.buf = Buffer.alloc(0);
    conn.halfB.buf = Buffer.alloc(0);
    conn.pendingFrames = [];
    conn.pendingEvents = [];
    conn.pendingPackets = [];
  }

  private advancePrefix(conn: ProxyConn, half: HalfStream): void {
    for (;;) {
      if (half.prefixPhase === 'ready' || half.prefixPhase === 'rejected' || conn.role === 'ignored') return;
      const buf = half.buf;
      if (!buf.length) return;
      const expectedDir = this.dirOf(conn, half.side);

      if (half.prefixPhase === 'detecting') {
        // 1) 明显非游戏流量（TLS / 非 CONNECT 普通 HTTP）直接秒弃，不记为异常加密代理
        if (isObviousTlsStart(buf) || isObviousPlainHttpStart(buf)) {
          this.rejectConn(conn, half, false);
          return;
        }

        // 2) 标准 SOCKS5（首字节 0x05，与合法卫戍长度 <=65536 零冲突）
        if (buf[0] === 0x05) {
          if (expectedDir === 'c2s') {
            conn.wrapKind = 'socks5';
            half.prefixPhase = 'socks5_c2s_greeting';
            continue;
          }
          if (expectedDir === 's2c') {
            conn.wrapKind = 'socks5';
            half.prefixPhase = 'socks5_s2c_method';
            continue;
          }
          // 无 SYN 中途判别：2 字节及以上时根据首段特征区分客户端/服务端
          if (buf.length < 3) return;
          if (buf[1] === 0x00 || (buf[1] === 0x02 && buf[2] === 0x01)) {
            conn.clientSide = half.side === 'A' ? 'B' : 'A';
            conn.wrapKind = 'socks5';
            half.prefixPhase = 'socks5_s2c_method';
            continue;
          }
          conn.clientSide = half.side;
          conn.wrapKind = 'socks5';
          half.prefixPhase = 'socks5_c2s_greeting';
          continue;
        }

        // 3) HTTP CONNECT 代理握手
        if (isHttpConnectRequestStart(buf) && expectedDir !== 's2c') {
          if (buf.length < 8) return;
          if (buf.subarray(0, 8).toString('latin1') === 'CONNECT ') {
            if (!conn.clientSide) conn.clientSide = half.side;
            conn.wrapKind = 'http-connect';
            conn.sawHttpConnect = true;
            half.prefixPhase = 'http_connect_c2s';
            continue;
          }
        }
        if (isHttpResponseStart(buf) && expectedDir !== 'c2s') {
          if (buf.length < 7) return;
          if (buf.subarray(0, 7).toString('latin1') === 'HTTP/1.') {
            if (!conn.clientSide) conn.clientSide = half.side === 'A' ? 'B' : 'A';
            conn.wrapKind = 'http-connect';
            half.prefixPhase = 'http_connect_s2c';
            continue;
          }
        }

        // 4) 透明转发：字节 0 直接为合法卫戍二进制帧头
        if (buf.length < 8) return;
        const len0 = buf.readUInt32BE(0);
        const msg0 = buf.readUInt32BE(4);
        if (isPlausibleArknightsHeader(msg0, len0, expectedDir)) {
          if (conn.wrapKind === 'unknown') conn.wrapKind = 'transparent';
          half.prefixPhase = 'ready';
          return;
        }

        // 5) 未知私有短二进制头扫描兜底（如部分加速器在透明转发前附带元数据小头）
        const syncOff = findCustomPrefixSyncOffset(buf, expectedDir);
        if (syncOff > 0) {
          half.customPrefixHex = buf.subarray(0, Math.min(syncOff, 24)).toString('hex');
          half.strippedPrefixBytes += syncOff;
          half.buf = buf.subarray(syncOff);
          if (conn.wrapKind === 'unknown' || conn.wrapKind === 'transparent') {
            conn.wrapKind = 'custom-prefix';
          }
          half.prefixPhase = 'ready';
          return;
        }

        if (buf.length >= MAX_UNKNOWN_DETECT_BYTES) {
          this.rejectConn(conn, half, true);
          return;
        }
        return;
      }

      if (half.prefixPhase === 'socks5_c2s_greeting') {
        if (buf.length < 2) return;
        const nmethods = buf[1];
        if (buf[0] !== 0x05 || nmethods < 1 || nmethods > 16) {
          this.rejectConn(conn, half, false);
          return;
        }
        if (buf.length < 2 + nmethods) return;
        const methods = buf.subarray(2, 2 + nmethods);
        const offersUserPass = methods.includes(0x02);
        half.strippedPrefixBytes += 2 + nmethods;
        half.buf = buf.subarray(2 + nmethods);
        half.prefixPhase = offersUserPass ? 'socks5_c2s_auth' : 'socks5_c2s_connect';
        continue;
      }

      if (half.prefixPhase === 'socks5_c2s_auth') {
        if (buf.length < 1) return;
        if (buf[0] === 0x05) {
          // 服务端实际选了 0x00 免认证，直接进入 CONNECT 请求
          half.prefixPhase = 'socks5_c2s_connect';
          continue;
        }
        if (buf[0] !== 0x01) {
          this.rejectConn(conn, half, false);
          return;
        }
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 3 + ulen) return;
        const plen = buf[2 + ulen];
        const total = 3 + ulen + plen;
        if (buf.length < total) return;
        half.strippedPrefixBytes += total;
        half.buf = buf.subarray(total);
        half.prefixPhase = 'socks5_c2s_connect';
        continue;
      }

      if (half.prefixPhase === 'socks5_c2s_connect') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x01 || buf[2] !== 0x00) {
          this.rejectConn(conn, half, false);
          return;
        }
        const parsed = parseSocks5AddressLen(buf, 3);
        if (parsed === 'incomplete') return;
        if (parsed === 'invalid') {
          this.rejectConn(conn, half, false);
          return;
        }
        conn.targetPortHint = parsed.port;
        half.strippedPrefixBytes += parsed.total;
        half.buf = buf.subarray(parsed.total);
        half.prefixPhase = 'ready';
        // 若代理隧道内部紧接着是 TLS / 普通 HTTP，立刻在下一拍判弃
        if (isObviousTlsStart(half.buf) || isObviousPlainHttpStart(half.buf)) {
          this.rejectConn(conn, half, false);
        }
        return;
      }

      if (half.prefixPhase === 'socks5_s2c_method') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05 || buf[1] === 0xff) {
          this.rejectConn(conn, half, false);
          return;
        }
        conn.socks5Method = buf[1];
        half.strippedPrefixBytes += 2;
        half.buf = buf.subarray(2);
        half.prefixPhase = buf[1] === 0x02 ? 'socks5_s2c_auth' : 'socks5_s2c_reply';
        continue;
      }

      if (half.prefixPhase === 'socks5_s2c_auth') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x01 || buf[1] !== 0x00) {
          this.rejectConn(conn, half, false);
          return;
        }
        half.strippedPrefixBytes += 2;
        half.buf = buf.subarray(2);
        half.prefixPhase = 'socks5_s2c_reply';
        continue;
      }

      if (half.prefixPhase === 'socks5_s2c_reply') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x00 || buf[2] !== 0x00) {
          this.rejectConn(conn, half, false);
          return;
        }
        const parsed = parseSocks5AddressLen(buf, 3);
        if (parsed === 'incomplete') return;
        if (parsed === 'invalid') {
          this.rejectConn(conn, half, false);
          return;
        }
        half.strippedPrefixBytes += parsed.total;
        half.buf = buf.subarray(parsed.total);
        half.prefixPhase = 'ready';
        return;
      }

      if (half.prefixPhase === 'http_connect_c2s' || half.prefixPhase === 'http_connect_s2c') {
        const endIdx = buf.indexOf('\r\n\r\n');
        if (endIdx < 0) {
          if (buf.length > MAX_HTTP_HEADER_BYTES) {
            this.rejectConn(conn, half, false);
          }
          return;
        }
        const hdr = buf.subarray(0, endIdx).toString('latin1');
        if (half.prefixPhase === 'http_connect_c2s') {
          const port = parseHttpConnectTargetPort(hdr);
          if (port != null) conn.targetPortHint = port;
        } else {
          // 仅接受 2xx 隧道建立应答（排除普通 HTTP 响应）
          if (!/^HTTP\/1\.[01]\s+2\d\d\b/.test(hdr)) {
            this.rejectConn(conn, half, false);
            return;
          }
        }
        const consume = endIdx + 4;
        half.strippedPrefixBytes += consume;
        half.buf = buf.subarray(consume);
        half.prefixPhase = 'ready';
        if (half.prefixPhase === 'ready' && (isObviousTlsStart(half.buf) || isObviousPlainHttpStart(half.buf))) {
          this.rejectConn(conn, half, false);
        }
        return;
      }
    }
  }

  private sliceFrames(conn: ProxyConn, half: HalfStream, out: ProxyPushOutput): void {
    for (;;) {
      if (half.buf.length < 8) break;
      const len = half.buf.readUInt32BE(0);
      const msg = half.buf.readUInt32BE(4);
      if (len > MAX_FRAME_LEN) {
        if (conn.role === 'pending') {
          // 尚未定性的流一旦出现非法长度，大概率是代理后的非卫戍协议（如 TLS/其他 TCP），直接丢弃不计 battle reset
          this.rejectConn(conn, half, !isObviousTlsStart(half.buf) && !isObviousPlainHttpStart(half.buf));
          break;
        }
        this.resets += 1;
        half.buf = Buffer.alloc(0);
        break;
      }
      if (conn.role === 'pending' && !isPlausibleArknightsHeader(msg, len, this.dirOf(conn, half.side))) {
        this.rejectConn(conn, half, true);
        break;
      }
      if (half.buf.length < 8 + len) break;

      const data = Buffer.from(half.buf.subarray(8, 8 + len));
      half.buf = half.buf.subarray(8 + len);

      // 中途加入无 SYN 场景下，借由卫戍 c2s/s2c 完全不重叠的消息号自动锁定方向
      if (!conn.clientSide) {
        const inferred = inferArknightsMsgDir(msg);
        if (inferred) {
          conn.clientSide = inferred === 'c2s' ? half.side : (half.side === 'A' ? 'B' : 'A');
          for (const bf of conn.pendingFrames) {
            bf.frame.dir = this.dirOf(conn, bf.side) ?? bf.frame.dir;
          }
        }
      }

      const dir: Dir = this.dirOf(conn, half.side) ?? inferArknightsMsgDir(msg) ?? 's2c';
      const frame: Frame = { t: half.lastTsMs, dir, msg, data };
      this.handleDecodedFrame(conn, half.side, frame, out);
    }
  }

  private handleDecodedFrame(conn: ProxyConn, side: 'A' | 'B', frame: Frame, out: ProxyPushOutput): void {
    if (conn.role === 'battle') {
      out.battleFrames.push(frame);
      return;
    }
    if (conn.role === 'room') {
      out.roomFrames.push({ flow: this.canonicalFlowOf(conn), frame });
      return;
    }
    if (conn.role !== 'pending') return;

    if (conn.pendingFrames.length < MAX_PENDING_FRAMES) {
      conn.pendingFrames.push({ side, frame });
    }

    const msgRole = classifyArknightsMsgRole(frame.msg);
    if (msgRole === 'shared') {
      conn.seenGameHandshake = true;
      // 若 SOCKS5 / HTTP CONNECT 已明确给出目标端口，配合握手/心跳可直接提前确认角色
      if (conn.targetPortHint != null) {
        if (this.battlePortsHint.has(conn.targetPortHint) && (frame.msg === 5 || frame.msg === 6 || conn.pendingFrames.length >= 2)) {
          this.promoteConn(conn, 'battle', out);
          return;
        }
        if (this.roomPortsHint.has(conn.targetPortHint) && (frame.msg === 5 || frame.msg === 6 || conn.pendingFrames.length >= 2)) {
          this.promoteConn(conn, 'room', out);
          return;
        }
      }
      return;
    }

    if (msgRole === 'battle') {
      conn.battleHits += 1;
      const strongBattle =
        conn.seenGameHandshake ||
        (frame.dir === 's2c' && frame.msg === 300 && frame.data.length >= 8) ||
        (frame.dir === 's2c' && frame.msg === 302 && parseGamePhase(frame.data) != null) ||
        (frame.dir === 's2c' && frame.msg === 306 && frame.data.length >= 4 && frame.data[3] >= 1 && frame.data[3] <= 30) ||
        conn.battleHits >= 2;
      if (strongBattle) {
        this.promoteConn(conn, 'battle', out);
      }
      return;
    }

    if (msgRole === 'room') {
      conn.roomHits += 1;
      const strongRoom =
        conn.seenGameHandshake ||
        (frame.dir === 's2c' && frame.msg === 802 && parseRoomBanPool(frame.data) != null) ||
        conn.roomHits >= 2;
      if (strongRoom) {
        this.promoteConn(conn, 'room', out);
      }
    }
  }

  private promoteConn(conn: ProxyConn, role: 'battle' | 'room', out: ProxyPushOutput): void {
    conn.role = role;
    const flow = this.canonicalFlowOf(conn);
    const customHex = conn.halfA.customPrefixHex ?? conn.halfB.customPrefixHex ?? null;
    out.classified = {
      flow,
      role,
      wrapKind: conn.wrapKind,
      targetPortHint: conn.targetPortHint,
      customPrefixHex: customHex,
    };

    if (role === 'battle') {
      this.seenBattleFlows.add(flow);
      if (!conn.closed) this.activeBattleFlows.add(flow);
      for (const ev of conn.pendingEvents) {
        const dir: Dir = this.dirOf(conn, ev.side) ?? 'c2s';
        if (ev.kind === 'syn') this.activeBattleFlows.add(flow);
        else this.activeBattleFlows.delete(flow);
        out.battleEvents.push({ ts: ev.ts, flow, dir, kind: ev.kind });
      }
      for (const bf of conn.pendingFrames) {
        bf.frame.dir = this.dirOf(conn, bf.side) ?? bf.frame.dir;
        out.battleFrames.push(bf.frame);
      }
      for (const pkt of conn.pendingPackets) {
        out.battlePackets.push({ flow, pkt });
      }
    } else {
      for (const ev of conn.pendingEvents) {
        const dir: Dir = this.dirOf(conn, ev.side) ?? 'c2s';
        out.roomEvents.push({ ts: ev.ts, flow, dir, kind: ev.kind });
      }
      for (const bf of conn.pendingFrames) {
        bf.frame.dir = this.dirOf(conn, bf.side) ?? bf.frame.dir;
        out.roomFrames.push({ flow, frame: bf.frame });
      }
    }
    conn.pendingEvents = [];
    conn.pendingFrames = [];
    conn.pendingPackets = [];
  }
}
