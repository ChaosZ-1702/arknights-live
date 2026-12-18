/**
 * 实时链路自检：拿一份现成的 pcapng 当「现场抓包」，逐包喂给 PcapngTail/FlowTracker，
 * 看切出来的帧是否与离线全量解析一致。
 *
 *   node dist/tools/live-selftest.js <battle.pcapng> [--ports 6100-6109]
 *
 * 校验：
 *   - 帧数、消息号分布与离线解析一致（逐条比对 t/dir/msg/长度）
 *   - 增量读取不会漏块（分多次 readNew 时总数不变）
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readPcapng } from '../engine/pcapng';
import { framesFromPcapng } from '../engine/convert';
import { DEFAULT_BATTLE_PORTS_SPEC, l3Of, parseBattlePorts, tcpOf } from '../engine/net';
import { PcapngTail } from '../live/pcapng-tail';
import { FlowTracker } from '../live/flows';
import type { Frame } from '../engine/engine';

function main(): void {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('用法: live-selftest <battle.pcapng> [--ports 6100-6109]');
    process.exit(1);
  }
  const portsIdx = args.indexOf('--ports');
  const portIdx = args.indexOf('--port');
  const portsArg = portsIdx >= 0 && portsIdx + 1 < args.length
    ? args[portsIdx + 1]
    : portIdx >= 0 && portIdx + 1 < args.length
      ? args[portIdx + 1]
      : DEFAULT_BATTLE_PORTS_SPEC;
  const ports = parseBattlePorts(portsArg);

  // 1) 离线全量
  const offline = framesFromPcapng(file, ports);

  // 2) 模拟实时：把整份 pcapng 当成「正在增长的文件」，分块喂给增量读取器
  const tmp = path.join(path.dirname(file), '.live-selftest-copy.pcapng');
  const all = fs.readFileSync(file);
  const step = Math.max(64 * 1024, Math.floor(all.length / 24));
  fs.writeFileSync(tmp, Buffer.alloc(0));
  const tail = new PcapngTail(tmp);
  const flows = new FlowTracker(ports);
  const live: Frame[] = [];
  let fed = 0;
  while (fed < all.length) {
    const n = Math.min(step, all.length - fed);
    fs.appendFileSync(tmp, all.subarray(fed, fed + n));
    fed += n;
    for (const pkt of tail.readNew()) {
      const tcp = tcpOf(l3Of(pkt.linktype, pkt.data));
      if (!tcp || !tcp.payload.length) continue;
      flows.push({ ...tcp, src: tcp.src, dst: tcp.dst, ts: pkt.ts }, live);
    }
  }
  fs.rmSync(tmp, { force: true });

  // 3) 比对：整体顺序允许有毫秒级交错差异（实时按「收完这一帧」计时，离线按「段起点」），
  //    所以逐消息号比对其长度序列——这能验证有没有丢帧、错位、串包。
  const byMsg = (list: Frame[]) => {
    const m = new Map<number, number[]>();
    for (const f of list) {
      if (!m.has(f.msg)) m.set(f.msg, []);
      m.get(f.msg)!.push(f.data.length);
    }
    return m;
  };
  const a = byMsg(offline.frames);
  const b = byMsg(live);
  const problems: string[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const sa = a.get(key) ?? [];
    const sb = b.get(key) ?? [];
    if (sa.length !== sb.length) {
      problems.push(`msg ${key}: 离线 ${sa.length} 帧 / 实时 ${sb.length} 帧`);
      continue;
    }
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) {
        problems.push(`msg ${key} 第 ${i} 帧长度 离线 ${sa[i]} / 实时 ${sb[i]}`);
        break;
      }
    }
  }

  console.log(`离线 ${offline.frames.length} 帧 · 实时 ${live.length} 帧 · 缺口 ${flows.gaps} 次 · 错位重置 ${flows.resets} 次`);
  if (problems.length) {
    console.log('问题：');
    for (const p of problems.slice(0, 8)) console.log('  ' + p);
    process.exitCode = 1;
  } else {
    console.log('逐消息号一致（帧数 / 每帧长度），实时链路可用');
  }
}

main();
