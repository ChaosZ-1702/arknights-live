/**
 * pcapng → 对局记录（JSONL）。离线用，但走的是和实时侧栏同一套帧解析。
 *
 * 用法：node dist/tools/pcap-to-record.js <battle.pcapng> <out.jsonl> [--ports 6100-6109] [--seat auto|4] [--anonymize]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadChessData } from '../engine/chess';
import { framesFromPcapng } from '../engine/convert';
import { detectSeat } from '../engine/engine';
import { DEFAULT_BATTLE_PORTS_SPEC, parseBattlePorts } from '../engine/net';
import { writeRecord } from '../engine/record';
import { detectVersionFromRecord } from '../engine/version';

function main(): void {
  const args = process.argv.slice(2);
  const positional = args.filter((a) => !a.startsWith('--'));
  const opt = (name: string, def: string) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
  };
  if (positional.length < 2) {
    console.error('用法: pcap-to-record <battle.pcapng> <out.jsonl> [--ports 6100-6109] [--seat auto|4] [--anonymize]');
    process.exit(1);
  }
  const [pcapFile, outFile] = positional;
  const anonymizePlayers = args.includes('--anonymize');
  const portsArg = args.includes('--ports')
    ? opt('ports', DEFAULT_BATTLE_PORTS_SPEC)
    : args.includes('--port')
      ? opt('port', DEFAULT_BATTLE_PORTS_SPEC)
      : DEFAULT_BATTLE_PORTS_SPEC;
  const ports = parseBattlePorts(portsArg);
  const seatArg = opt('seat', 'auto');

  const { frames, flows, gaps } = framesFromPcapng(pcapFile, ports);
  // 座位默认自动识别（306 第 0 字节的众数）；也可以 --seat 4 强制指定
  const seat = seatArg === 'auto' ? (detectSeat(frames) ?? 4) : Number(seatArg);
  const root = path.resolve(__dirname, '..', '..');
  const gameVersion = detectVersionFromRecord({ frames }, loadChessData(root));

  const stats = writeRecord(outFile, seat, path.basename(pcapFile), frames, gameVersion, { anonymizePlayers });
  const kinds = new Map<number, number>();
  for (const f of frames) kinds.set(f.msg, (kinds.get(f.msg) ?? 0) + 1);
  const span = frames.length ? (frames[frames.length - 1].t - frames[0].t) / 1000 : 0;
  console.log(`写入 ${outFile}（座位 ${seat}，隐私脱敏：${anonymizePlayers ? '匿名化' : '凭证剥离'}）`);
  console.log(`  帧 ${frames.length} · 脱敏(握手=${stats.redactedAuthFrames}, 社交剔除=${stats.droppedSocialFrames}${anonymizePlayers ? `, 匿名玩家=${stats.anonymizedPlayers}` : ''}) · 时长 ${span.toFixed(1)}s`);
  console.log(`  消息号 ${[...kinds.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}×${v}`).join(' ')}`);
  console.log(`  流 ${flows.join(', ') || '（无）'} · 缺口 ${gaps} 字节`);
  console.log(`  文件 ${(fs.statSync(outFile).size / 1e6).toFixed(1)} MB`);
}

main();
