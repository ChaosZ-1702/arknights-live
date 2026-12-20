/**
 * pcapng → 战斗服帧（纯函数，供离线工具和实时会话共用）。
 *
 * 只做两件事：按四元组把段分组 → 每个方向按 seq 重组 → 按「u32 长度 + u32 消息号」切帧。
 * 帧时间取该字节所在 TCP 段的开始时间（近似，战斗帧没有更细的时间戳）。
 */

import * as fs from 'node:fs';
import { PcapPacket, readPcapng } from './pcapng';
import {
  assemble,
  DEFAULT_BATTLE_PORTS,
  DEFAULT_ROOM_PORTS,
  isLoopbackIp,
  l3Of,
  parseBattlePorts,
  PortSpec,
  tcpOf,
  timeAt,
} from './net';
import { parseRoomBanPool } from './parsers';
import { ProxyFlowRouter } from './proxy-flow';
import type { Dir, Frame } from './engine';

interface Seg {
  ts: number;
  seq: number;
  data: Buffer;
}

export function splitFrames(blob: Buffer): Array<{ msg: number; data: Buffer; off: number }> {
  const out: Array<{ msg: number; data: Buffer; off: number }> = [];
  let off = 0;
  while (off + 8 <= blob.length) {
    const len = blob.readUInt32BE(off);
    const msg = blob.readUInt32BE(off + 4);
    if (len > 65536 || off + 8 + len > blob.length) break;
    out.push({ msg, data: blob.subarray(off + 8, off + 8 + len), off });
    off += 8 + len;
  }
  return out;
}

export interface ConvertResult {
  frames: Frame[];
  /** 参与解析的 TCP 流（四元组） */
  flows: string[];
  /** 缺口的字节数（0 表示抓包完整） */
  gaps: number;
}

export interface ConvertOptions {
  /** 是否同时对 127.0.0.1 回环本地代理流量按协议内容自动分轨；默认在传入默认端口段时开启 */
  includeLoopbackProxy?: boolean;
  /** 本地代理内容识别时提取哪一轨（默认 battle；房间服赛前 Ban 位提取用 room） */
  proxyRole?: 'battle' | 'room';
}

function isSamePortSet(a: ReadonlySet<number>, b: readonly number[]): boolean {
  if (a.size !== b.length) return false;
  for (const p of b) if (!a.has(p)) return false;
  return true;
}

/** 从已读取的 pcap 包列表里取出指定战斗服端口（以及可选的本地代理回环流）上的所有帧，按时间排序。 */
export function framesFromPackets(
  packets: readonly PcapPacket[],
  ports: PortSpec = DEFAULT_BATTLE_PORTS,
  opts?: ConvertOptions,
): ConvertResult {
  const portSet = parseBattlePorts(ports);
  const proxyRole = opts?.proxyRole ?? 'battle';
  const includeLoopbackProxy =
    opts?.includeLoopbackProxy ??
    isSamePortSet(portSet, proxyRole === 'room' ? DEFAULT_ROOM_PORTS : DEFAULT_BATTLE_PORTS);
  const flows = new Map<string, { isn: Map<Dir, number>; segs: Map<Dir, Seg[]> }>();
  const proxyRouter = includeLoopbackProxy ? new ProxyFlowRouter() : null;
  const proxyFrames: Frame[] = [];
  const proxyFlowKeys = new Set<string>();

  for (const pkt of packets) {
    const ip = l3Of(pkt.linktype, pkt.data);
    const tcp = tcpOf(ip);
    if (!tcp) continue;
    const toPort = portSet.has(tcp.dport);
    const fromPort = portSet.has(tcp.sport);
    if (!toPort && !fromPort) {
      if (proxyRouter && isLoopbackIp(tcp.src) && isLoopbackIp(tcp.dst)) {
        if (!tcp.payload.length && (tcp.flags & 0x07) === 0) continue;
        const res = proxyRouter.push({
          ts: pkt.ts,
          src: tcp.src,
          sport: tcp.sport,
          dst: tcp.dst,
          dport: tcp.dport,
          seq: tcp.seq,
          flags: tcp.flags,
          payload: tcp.payload,
        });
        if (proxyRole === 'battle') {
          if (res.battleFrames.length) {
            proxyFrames.push(...res.battleFrames);
            if (res.canonicalFlow) proxyFlowKeys.add(res.canonicalFlow);
          }
        } else if (res.roomFrames.length) {
          for (const rf of res.roomFrames) {
            proxyFrames.push(rf.frame);
            if (rf.flow) proxyFlowKeys.add(rf.flow);
          }
        }
      }
      continue;
    }
    const c2s = toPort && !fromPort;
    // 同一连接的两个方向要归到同一个 key 下（各自一个方向数组）
    const key = c2s
      ? `${tcp.src}:${tcp.sport}->${tcp.dst}:${tcp.dport}`
      : `${tcp.dst}:${tcp.dport}->${tcp.src}:${tcp.sport}`;
    let flow = flows.get(key);
    if (!flow) {
      flow = { isn: new Map(), segs: new Map([['c2s', []], ['s2c', []]]) };
      flows.set(key, flow);
    }
    const dir: Dir = c2s ? 'c2s' : 's2c';
    if (tcp.flags & 0x02) flow.isn.set(dir, tcp.seq);
    if (!tcp.payload.length) continue;
    flow.segs.get(dir)!.push({ ts: pkt.ts, seq: tcp.seq, data: tcp.payload });
  }

  const frames: Frame[] = [];
  let gaps = 0;
  for (const flow of flows.values()) {
    for (const dir of ['c2s', 's2c'] as Dir[]) {
      const segs = flow.segs.get(dir)!;
      if (!segs.length) continue;
      const { blob, starts, gaps: g } = assemble(segs, flow.isn.get(dir) ?? null);
      gaps += g;
      const firstTs = segs[0].ts;
      for (const f of splitFrames(blob)) {
        const ts = timeAt(starts, f.off, firstTs);
        frames.push({ t: Math.round(ts * 1000), dir, msg: f.msg, data: Buffer.from(f.data) });
      }
    }
  }

  if (proxyFrames.length) {
    frames.push(...proxyFrames);
  }
  if (proxyRouter) {
    gaps += proxyRouter.gaps;
  }

  // 同一毫秒里 s2c 先于 c2s（服务器先说话），与回放侧一致
  frames.sort((a, b) => a.t - b.t || (a.dir === b.dir ? a.msg - b.msg : a.dir === 's2c' ? -1 : 1));
  const allFlows = [...flows.keys(), ...proxyFlowKeys];
  return { frames, flows: allFlows, gaps };
}

/** 从 pcapng 里取出指定战斗服端口（及可选本地代理回环流）上的所有帧，按时间排序。 */
export function framesFromPcapng(
  pcapFile: string,
  ports: PortSpec = DEFAULT_BATTLE_PORTS,
  opts?: ConvertOptions,
): ConvertResult {
  return framesFromPackets(readPcapng(fs.readFileSync(pcapFile)), ports, opts);
}

/**
 * 从房间服端口（默认 6000-6009）与本地代理房间流提取赛前带 Ban 位的 `s2c:802` 关键帧（按 Ban 内容去重）。
 * 若提供 `beforeMs`，仅保留该战斗开局时间之前（5 分钟窗口内）的最近一组赛前 Ban 帧。
 */
export function extractPrematchBanFrames(
  packets: readonly PcapPacket[],
  roomPorts: PortSpec = DEFAULT_ROOM_PORTS,
  beforeMs?: number,
): Frame[] {
  const res = framesFromPackets(packets, roomPorts, { proxyRole: 'room' });
  const out: Frame[] = [];
  let lastSig = '';
  for (const f of res.frames) {
    if (f.dir !== 's2c' || f.msg !== 802) continue;
    if (beforeMs != null && (f.t > beforeMs + 2000 || beforeMs - f.t > 5 * 60 * 1000)) continue;
    const parsed = parseRoomBanPool(f.data);
    if (!parsed || !parsed.sets.length) continue;
    const sig = parsed.sets.map((s) => `${s.index}:${s.bannedBonds.join(',')}`).join('|');
    if (sig === lastSig) continue;
    lastSig = sig;
    out.push(f);
  }
  return out;
}
