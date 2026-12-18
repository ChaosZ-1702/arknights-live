/**
 * 实时 TCP 重组 + 切帧（战斗服端口段，默认 6100-6109）。
 *
 * 与离线版（engine/convert.ts）的区别：这里是**流式**的——每来一个包就往对应方向
 * 的缓冲里追加，只把已经完整的「u32 长度 + u32 消息号 + 负载」切出来，剩下的半帧留着。
 *
 * 实时比离线难在包序：抓包驱动会把同一个包在不同组件上重复交付，也会轻微乱序。
 * 所以这里维护一个小型乱序队列（pending）：
 *   - 正好接上 → 直接追加
 *   - 比期望的远 → 先存着，等前面的补齐（有上限，超了就认缺口、重置）
 *   - 比期望的旧 → 重传/重复，只取越过当前位置的尾巴
 */

import type { Frame } from '../engine/engine';
import { DEFAULT_BATTLE_PORTS, parseBattlePorts, PortSpec } from '../engine/net';

export interface RawPacket {
  ts: number;        // 秒
  src: string;
  sport: number;
  dst: string;
  dport: number;
  seq: number;
  flags: number;
  payload: Buffer;
}

export interface FlowEvent {
  /** 包时间戳（毫秒） */
  ts: number;
  /** 规范双向四元组：clientIp:clientPort->serverIp:serverPort */
  flow: string;
  dir: 'c2s' | 's2c';
  kind: 'syn' | 'fin' | 'rst';
}

interface Flow {
  expect: number | null;            // 下一个期望的 seq
  buf: Buffer;                      // 还没切帧的残留字节
  pending: Map<number, Buffer>;     // seq → 待补的段
  pendingBytes: number;
  dir: 'c2s' | 's2c';
  last: number;                     // 最近一个包的时间（毫秒）
}

const MAX_PENDING = 96;
const MAX_PENDING_BYTES = 512 * 1024;

export class FlowTracker {
  private flows = new Map<string, Flow>();
  private activeFlows = new Set<string>();
  private seenFlows = new Set<string>();
  readonly ports: ReadonlySet<number>;
  /** 缺口次数（实时抓包时偶发，只用于自检） */
  gaps = 0;
  /** 丢弃的非法长度（流错位时出现） */
  resets = 0;

  constructor(ports: PortSpec = DEFAULT_BATTLE_PORTS) {
    this.ports = parseBattlePorts(ports);
  }

  get activeFlowCount(): number {
    return this.activeFlows.size;
  }

  get activeFlowKeys(): string[] {
    return [...this.activeFlows];
  }

  get seenFlowKeys(): string[] {
    return [...this.seenFlows];
  }

  push(p: RawPacket, out: Frame[], events?: FlowEvent[]): boolean {
    // 只认战斗服端口的连接：抓包过滤器之外再兜一层（自检时会把整份 pcap 全喂进来）
    const toBattle = this.ports.has(p.dport);
    const fromBattle = this.ports.has(p.sport);
    if (!toBattle && !fromBattle) return false;
    const c2s = toBattle && !fromBattle;
    const dir: 'c2s' | 's2c' = c2s ? 'c2s' : 's2c';
    const tsMs = Math.round(p.ts * 1000);
    const canonicalFlow = c2s ? `${p.src}:${p.sport}->${p.dst}:${p.dport}` : `${p.dst}:${p.dport}->${p.src}:${p.sport}`;
    this.seenFlows.add(canonicalFlow);
    const key = `${p.src}:${p.sport}>${p.dst}:${p.dport}`;
    let f = this.flows.get(key);
    if (!f) {
      f = {
        expect: null,
        buf: Buffer.alloc(0),
        pending: new Map(),
        pendingBytes: 0,
        dir,
        last: tsMs,
      };
      this.flows.set(key, f);
    }
    f.last = tsMs;

    const isSyn = (p.flags & 0x02) !== 0;
    const isFin = (p.flags & 0x01) !== 0;
    const isRst = (p.flags & 0x04) !== 0;

    if (isSyn) {
      // SYN：握手，重新对齐
      f.expect = (p.seq + 1) >>> 0;
      f.buf = Buffer.alloc(0);
      f.pending.clear();
      f.pendingBytes = 0;
      this.activeFlows.add(canonicalFlow);
      events?.push({ ts: tsMs, flow: canonicalFlow, dir, kind: 'syn' });
    }

    if (p.payload.length) {
      this.activeFlows.add(canonicalFlow);
      if (f.expect == null) f.expect = p.seq;

      const rel = (p.seq - f.expect) >>> 0;
      if (rel === 0) {
        this.append(f, p.payload, out);
        this.drain(f, out);
      } else if (rel < 0x80000000) {
        // 未来的段：等前面的包补齐
        if (!f.pending.has(p.seq)) {
          f.pending.set(p.seq, Buffer.from(p.payload));
          f.pendingBytes += p.payload.length;
        }
        if (f.pending.size > MAX_PENDING || f.pendingBytes > MAX_PENDING_BYTES) {
          // 缺口太大（丢包），放弃残帧，从最早的那段重新对齐
          this.gaps += 1;
          const first = [...f.pending.keys()].sort((a, b) => ((a - f.expect!) >>> 0) - ((b - f.expect!) >>> 0))[0];
          f.buf = Buffer.alloc(0);
          f.pending.clear();
          f.pendingBytes = 0;
          if (first != null) f.expect = first;
        }
      } else {
        // 旧的/重复的：只取越过当前位置的尾巴
        const past = (f.expect - p.seq) >>> 0;
        if (past < p.payload.length) {
          this.append(f, p.payload.subarray(past), out);
          this.drain(f, out);
        }
      }
    }

    // 控制帧在负载切完之后再触发关闭事件，确保带 FIN 的最后一个数据包不会漏帧
    if (isRst) {
      this.activeFlows.delete(canonicalFlow);
      events?.push({ ts: tsMs, flow: canonicalFlow, dir, kind: 'rst' });
    } else if (isFin) {
      this.activeFlows.delete(canonicalFlow);
      events?.push({ ts: tsMs, flow: canonicalFlow, dir, kind: 'fin' });
    }
    return true;
  }

  private append(f: Flow, data: Buffer, out: Frame[]): void {
    f.buf = f.buf.length ? Buffer.concat([f.buf, data]) : Buffer.from(data);
    f.expect = ((f.expect ?? 0) + data.length) >>> 0;
    this.slice(f, out);
  }

  private drain(f: Flow, out: Frame[]): void {
    for (;;) {
      const next = f.pending.get(f.expect!);
      if (!next) break;
      f.pending.delete(f.expect!);
      f.pendingBytes -= next.length;
      this.append(f, next, out);
    }
  }

  /** 把 buf 里已经完整的帧切出来。 */
  private slice(f: Flow, out: Frame[]): void {
    for (;;) {
      if (f.buf.length < 8) break;
      const len = f.buf.readUInt32BE(0);
      if (len > 65536) {
        // 长度离谱 → 流已经错位，清空重来
        this.resets += 1;
        f.buf = Buffer.alloc(0);
        break;
      }
      if (f.buf.length < 8 + len) break;
      out.push({
        t: f.last,
        dir: f.dir,
        msg: f.buf.readUInt32BE(4),
        data: Buffer.from(f.buf.subarray(8, 8 + len)),
      });
      f.buf = f.buf.subarray(8 + len);
    }
  }

  reset(): void {
    this.flows.clear();
    this.activeFlows.clear();
    this.seenFlows.clear();
    this.gaps = 0;
    this.resets = 0;
  }
}
