/**
 * 链路层 → IPv4 → TCP。只处理 IPv4（本样本全是 v4）。
 */

/** 战斗服默认 TCP 端口段（官服会在 6100 / 6101 等同段端口间切换；与 6000-6009 房间服区分）。 */
export const DEFAULT_BATTLE_PORTS_SPEC = '6100-6109';
export const DEFAULT_BATTLE_PORTS: readonly number[] = [
  6100, 6101, 6102, 6103, 6104, 6105, 6106, 6107, 6108, 6109,
];

/** 房间服 / 匹配服默认 TCP 端口段（赛前确认 Ban 位、选策略、带 DIY；实测 6001）。 */
export const DEFAULT_ROOM_PORTS_SPEC = '6000-6009';
export const DEFAULT_ROOM_PORTS: readonly number[] = [
  6000, 6001, 6002, 6003, 6004, 6005, 6006, 6007, 6008, 6009,
];

/** 实时抓包默认端口规格：同时嗅探房间服（赛前 Ban 位）与战斗服（局内对局），解析时按端口分轨处理。 */
export const DEFAULT_CAPTURE_PORTS_SPEC = `${DEFAULT_ROOM_PORTS_SPEC},${DEFAULT_BATTLE_PORTS_SPEC}`;

export type PortSpec = number | string | Iterable<number>;

/**
 * 把端口规格解析为去重后的端口集合。
 * 支持单个端口（6101）、集合/数组（[6100, 6101]）、或逗号/区间字符串（"6100-6109" / "6100,6101"）。
 */
export function parseBattlePorts(spec?: PortSpec): Set<number> {
  if (spec == null) return new Set(DEFAULT_BATTLE_PORTS);
  if (typeof spec === 'number') {
    if (!Number.isInteger(spec) || spec < 1 || spec > 65535) {
      throw new Error(`非法端口：${spec}`);
    }
    return new Set([spec]);
  }
  const out = new Set<number>();
  if (typeof spec === 'string') {
    for (const raw of spec.split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const range = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > 65535 || a > b) {
          throw new Error(`非法端口区间：${part}`);
        }
        for (let p = a; p <= b; p++) out.add(p);
      } else if (/^\d+$/.test(part)) {
        const p = Number(part);
        if (p < 1 || p > 65535) throw new Error(`非法端口：${part}`);
        out.add(p);
      } else {
        throw new Error(`无法解析端口参数：${part}`);
      }
    }
  } else {
    for (const p of spec) {
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new Error(`非法端口：${p}`);
      }
      out.add(p);
    }
  }
  if (!out.size) throw new Error('战斗服端口列表不能为空');
  return out;
}

/** 把端口规格压缩成传给 live-capture.ps1 `-Ports` 的字符串（例如 "6100-6109" 或 "6100,6105"）。 */
export function formatBattlePorts(spec?: PortSpec): string {
  const sorted = [...parseBattlePorts(spec)].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === prev + 1) {
      prev = sorted[i];
    } else {
      parts.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = prev = sorted[i];
    }
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(',');
}

export function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip.startsWith('127.');
}

export interface TcpSegment {
  src: string;
  dst: string;
  sport: number;
  dport: number;
  seq: number;
  flags: number;
  payload: Buffer;
}

export function l3Of(linktype: number, pkt: Buffer): Buffer | null {
  if (linktype === 1) {
    if (pkt.length < 14) return null;
    let etype = pkt.readUInt16BE(12);
    let off = 14;
    while ((etype === 0x8100 || etype === 0x88a8) && pkt.length >= off + 4) {
      etype = pkt.readUInt16BE(off + 2);
      off += 4;
    }
    if (etype === 0x8864) {
      // PPPoE Session（RFC 2516，校园网/宽带拨号）：6B 头 [0x11, 0x00, sid:u16, len:u16] + 2B PPP 协议号（0x0021=IPv4）
      if (pkt.length < off + 8 || pkt[off] !== 0x11 || pkt[off + 1] !== 0x00) return null;
      const pppProto = pkt.readUInt16BE(off + 6);
      if (pppProto === 0x0021) return pkt.subarray(off + 8);
      if (pkt[off + 6] === 0x21) return pkt.subarray(off + 7);
      return null;
    }
    return pkt.subarray(off);
  }
  if (linktype === 0) {
    // BSD Null / Npcap Loopback：前 4 字节为地址族（IPv4 = 2，小端）
    return pkt.length >= 4 && pkt.readUInt32LE(0) === 2 ? pkt.subarray(4) : null;
  }
  if (linktype === 9) {
    // DLT_PPP：可选 HDLC 帧头 ff 03 + 2B 协议号 00 21（或压缩 1B 0x21）
    if (pkt.length >= 4 && pkt[0] === 0xff && pkt[1] === 0x03 && pkt.readUInt16BE(2) === 0x0021) {
      return pkt.subarray(4);
    }
    if (pkt.length >= 2 && pkt.readUInt16BE(0) === 0x0021) return pkt.subarray(2);
    if (pkt.length >= 1 && pkt[0] === 0x21) return pkt.subarray(1);
    return null;
  }
  if (linktype === 101 || linktype === 12 || linktype === 228) return pkt;
  return null;
}

export function tcpOf(ip: Buffer | null): TcpSegment | null {
  if (!ip || ip.length < 20) return null;
  if (ip[0] >> 4 !== 4) return null;
  const ihl = (ip[0] & 0x0f) * 4;
  if (ip[9] !== 6) return null;
  const total = ip.readUInt16BE(2);
  const tcp = ip.subarray(ihl, total || ip.length);
  if (tcp.length < 20) return null;
  const sport = tcp.readUInt16BE(0);
  const dport = tcp.readUInt16BE(2);
  const seq = tcp.readUInt32BE(4);
  const doff = (tcp[12] >> 4) * 4;
  const flags = tcp[13];
  return {
    src: `${ip[12]}.${ip[13]}.${ip[14]}.${ip[15]}`,
    dst: `${ip[16]}.${ip[17]}.${ip[18]}.${ip[19]}`,
    sport,
    dport,
    seq,
    flags,
    payload: tcp.subarray(doff),
  };
}

/** 把一组段按 TCP 序号拼成单向流，返回流内容 + 每一段的起始偏移（用于近似帧时间）。 */
export interface Assembled {
  blob: Buffer;
  /** [偏移, 时间戳]，按偏移升序 */
  starts: Array<[number, number]>;
  gaps: number;
}

export function assemble(segments: Array<{ ts: number; seq: number; data: Buffer }>, isn: number | null): Assembled {
  if (!segments.length) return { blob: Buffer.alloc(0), starts: [], gaps: 0 };
  const base = isn != null ? (isn + 1) >>> 0 : Math.min(...segments.map((s) => s.seq));
  let spans = segments
    .map((s) => ({ off: ((s.seq - base) >>> 0), ts: s.ts, data: s.data }))
    .sort((a, b) => a.off - b.off);
  const total = spans.reduce((n, s) => n + s.data.length, 0);
  const last = spans[spans.length - 1];
  if (last.off + last.data.length > total * 4 + 65536) {
    // 序号基线不可信（没抓到 SYN / 跨连接）：退回抓包顺序
    let acc = 0;
    spans = spans.map((s) => {
      const out = { ...s, off: acc };
      acc += s.data.length;
      return out;
    });
  }
  const size = Math.max(...spans.map((s) => s.off + s.data.length));
  const buf = Buffer.alloc(size);
  const covered = new Uint8Array(size);
  for (const s of spans) {
    s.data.copy(buf, s.off);
    covered.fill(1, s.off, s.off + s.data.length);
  }
  const starts = spans.map((s) => [s.off, s.ts] as [number, number]).sort((a, b) => a[0] - b[0]);
  let gaps = 0;
  for (let i = 0; i < covered.length; i++) if (!covered[i]) gaps++;
  return { blob: buf, starts, gaps };
}

/** 流字节偏移 → 该字节所在 TCP 段的开始时间（近似帧时间）。 */
export function timeAt(starts: Array<[number, number]>, off: number, fallback: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid][0] <= off) {
      hit = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return hit >= 0 ? starts[hit][1] : fallback;
}
