/**
 * 对已有 `.jsonl` 对局记录执行隐私脱敏（支持单文件或目录，支持导出新文件或 `--in-place` 原地改写）。
 *
 * 默认仅剥离认证握手（`c2s:5`）中的 UID / 对局 ID / Token 与无关社交帧（`361/362/363/364`）；
 * 加上 `--anonymize` 会额外匿名化 `s2c:300` / `s2c:802` 中全部玩家的 UID、昵称与 `#编号`，适合公开分享或提交 Issue。
 *
 * 用法：
 *   node dist/tools/sanitize-record.js <in.jsonl> <out.jsonl> [--anonymize]
 *   node dist/tools/sanitize-record.js <file-or-dir> --in-place [--anonymize]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRecord, writeRecord } from '../engine/record';

function collectTargets(inputPath: string): string[] {
  const st = fs.statSync(inputPath);
  if (st.isFile()) return [inputPath];
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  for (const name of fs.readdirSync(inputPath)) {
    if (!name.endsWith('.jsonl')) continue;
    const full = path.join(inputPath, name);
    if (fs.statSync(full).isFile()) out.push(full);
  }
  return out.sort();
}

function sanitizeOne(srcFile: string, dstFile: string, anonymizePlayers: boolean): void {
  const rec = readRecord(srcFile);
  const inPlace = path.resolve(srcFile) === path.resolve(dstFile);
  const target = inPlace ? `${dstFile}.tmp-${process.pid}` : dstFile;
  const stats = writeRecord(target, rec.header.seat, rec.header.source, rec.frames, rec.header.gameVersion, {
    anonymizePlayers,
    createdAt: rec.header.createdAt || undefined,
  });
  if (inPlace) {
    fs.renameSync(target, dstFile);
  }
  const modeLabel = anonymizePlayers ? '匿名化' : '凭证剥离';
  console.log(
    `[${modeLabel}] ${path.basename(srcFile)} -> ${path.basename(dstFile)} ` +
      `(握手脱敏=${stats.redactedAuthFrames}, 社交剔除=${stats.droppedSocialFrames}` +
      `${anonymizePlayers ? `, 匿名玩家=${stats.anonymizedPlayers}` : ''})`,
  );
}

function main(): void {
  const args = process.argv.slice(2);
  const anonymizePlayers = args.includes('--anonymize');
  const inPlace = args.includes('--in-place');
  const positional = args.filter((a) => !a.startsWith('--'));

  if (inPlace) {
    if (positional.length < 1) {
      console.error('用法: sanitize-record <file-or-dir> --in-place [--anonymize]');
      process.exit(1);
    }
    const targets = collectTargets(positional[0]);
    if (!targets.length) {
      console.error(`未找到可处理的 .jsonl 记录：${positional[0]}`);
      process.exit(1);
    }
    for (const f of targets) sanitizeOne(f, f, anonymizePlayers);
    console.log(`完成：共处理 ${targets.length} 份记录。`);
    return;
  }

  if (positional.length < 2) {
    console.error('用法:');
    console.error('  sanitize-record <in.jsonl> <out.jsonl> [--anonymize]');
    console.error('  sanitize-record <file-or-dir> --in-place [--anonymize]');
    process.exit(1);
  }
  sanitizeOne(positional[0], positional[1], anonymizePlayers);
}

main();
