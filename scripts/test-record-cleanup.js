/**
 * 完全删除（含原始抓包与录像）单元测试：
 * 1. 单局录包：同时清除 .jsonl、markers/、散落同名录像、live/<stamp>/（含 battle.pcapng 与 match.mp4）
 * 2. 连续多局共用同一 battle.pcapng：
 *    - 先删第 1 局时，删除第 1 局 .jsonl + 录像 + session.json，保留被第 2 局共用的 battle.pcapng
 *    - 再删第 2 局（最后一局）时，清除第 2 局及残留的共享抓包目录，零孤儿文件
 * 3. 路径越界保护：伪造指向 recordsDir 外部的 captureDir 绝不会被加入删除计划
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { collectRecordCleanupPlan, executeRecordFullDelete } = require('../dist/main/record-cleanup');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-cleanup-test-'));
const recordsDir = path.join(tmp, 'records');
const outsideFile = path.join(tmp, 'precious-outside.txt');
fs.mkdirSync(path.join(recordsDir, 'live'), { recursive: true });
fs.mkdirSync(path.join(recordsDir, 'markers'), { recursive: true });
fs.mkdirSync(path.join(recordsDir, 'videos'), { recursive: true });
fs.writeFileSync(outsideFile, 'DO NOT DELETE');

// 1) 单局完整清理（含散落录像、打点与 live/<stamp>/）
{
  const name = '2026-12-12_22-47-41_歌利亚_通关.jsonl';
  const rec = path.join(recordsDir, name);
  const marker = path.join(recordsDir, 'markers', name);
  const looseVid = path.join(recordsDir, 'videos', '2026-12-12_22-47-41_歌利亚_通关.mp4');
  const liveDir = path.join(recordsDir, 'live', '2026-12-12_22-47-41');
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(rec, 'jsonl-data');
  fs.writeFileSync(marker, 'marker-data');
  fs.writeFileSync(looseVid, 'loose-video');
  fs.writeFileSync(path.join(liveDir, 'battle.pcapng'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(liveDir, 'match.mp4'), Buffer.alloc(8192));
  fs.writeFileSync(
    path.join(liveDir, 'session.json'),
    JSON.stringify({ recordFile: name, sessionStamp: '2026-12-12_22-47-41', captureDir: liveDir }),
  );

  const plan = collectRecordCleanupPlan(rec, recordsDir);
  assert.equal(plan.preservedSharedPcaps.length, 0);
  assert(plan.targets.some((t) => t.path === path.resolve(rec)));
  assert(plan.targets.some((t) => t.path === path.resolve(marker)));
  assert(plan.targets.some((t) => t.path === path.resolve(looseVid)));
  assert(plan.targets.some((t) => t.path === path.resolve(liveDir) && t.isDir));
  assert(plan.totalBytes > 12000);

  executeRecordFullDelete(plan);
  assert.equal(fs.existsSync(rec), false);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(looseVid), false);
  assert.equal(fs.existsSync(liveDir), false);
  console.log('PASS single-match full delete removes jsonl + markers + loose video + live dir');
}

// 2) 连续多局共享 battle.pcapng（先删第 1 局保留 pcap，再删第 2 局彻底清空）
{
  const n1 = '2026-12-12_21-31-23_歌利亚_R3止步.jsonl';
  const n2 = '2026-12-12_21-43-24_百炼嘉维尔_通关.jsonl';
  const r1 = path.join(recordsDir, n1);
  const r2 = path.join(recordsDir, n2);
  const d1 = path.join(recordsDir, 'live', '2026-12-12_21-31-23');
  const d2 = path.join(recordsDir, 'live', '2026-12-12_21-43-24');
  fs.mkdirSync(d1, { recursive: true });
  fs.mkdirSync(d2, { recursive: true });
  fs.writeFileSync(r1, 'match1');
  fs.writeFileSync(r2, 'match2');
  fs.writeFileSync(path.join(d1, 'battle.pcapng'), Buffer.alloc(10000));
  fs.writeFileSync(path.join(d1, 'match.mp4'), Buffer.alloc(2000));
  fs.writeFileSync(
    path.join(d1, 'session.json'),
    JSON.stringify({ recordFile: n1, sessionStamp: '2026-12-12_21-31-23', captureDir: d1 }),
  );
  fs.writeFileSync(path.join(d2, 'match.mp4'), Buffer.alloc(3000));
  fs.writeFileSync(
    path.join(d2, 'session.json'),
    JSON.stringify({ recordFile: n2, sessionStamp: '2026-12-12_21-31-23', captureDir: d1 }),
  );

  // 删除第 1 局：保留共享 battle.pcapng，但删除第 1 局 .jsonl、match.mp4、session.json
  const p1 = collectRecordCleanupPlan(r1, recordsDir);
  assert.equal(p1.preservedSharedPcaps.length, 1);
  executeRecordFullDelete(p1);
  assert.equal(fs.existsSync(r1), false);
  assert.equal(fs.existsSync(path.join(d1, 'match.mp4')), false);
  assert.equal(fs.existsSync(path.join(d1, 'session.json')), false);
  assert.equal(fs.existsSync(path.join(d1, 'battle.pcapng')), true, '第 2 局仍存在时必须保留共享 battle.pcapng');
  assert.equal(fs.existsSync(r2), true);

  // 再删第 2 局：无其他存活对局共用，自动连同残留 d1（battle.pcapng）一并删除
  const p2 = collectRecordCleanupPlan(r2, recordsDir);
  assert.equal(p2.preservedSharedPcaps.length, 0);
  executeRecordFullDelete(p2);
  assert.equal(fs.existsSync(r2), false);
  assert.equal(fs.existsSync(d2), false);
  assert.equal(fs.existsSync(d1), false, '最后一局删除后应清理共享的原始抓包目录');
  console.log('PASS continuous multi-match shared pcap preserved until last match deleted');
}

// 3) 路径越界防护（恶意 session.json captureDir 指向外部）
{
  const n3 = '2026-12-13_10-00-00_越界测试.jsonl';
  const r3 = path.join(recordsDir, n3);
  const d3 = path.join(recordsDir, 'live', '2026-12-13_10-00-00');
  fs.mkdirSync(d3, { recursive: true });
  fs.writeFileSync(r3, 'match3');
  fs.writeFileSync(
    path.join(d3, 'session.json'),
    JSON.stringify({ recordFile: n3, captureDir: tmp, video: { file: outsideFile } }),
  );

  const p3 = collectRecordCleanupPlan(r3, recordsDir);
  executeRecordFullDelete(p3);
  assert.equal(fs.existsSync(outsideFile), true, '绝不能删除 recordsDir 之外的任何文件');
  assert.equal(fs.existsSync(r3), false);
  assert.equal(fs.existsSync(d3), false);
  console.log('PASS path-escape protection keeps external files untouched');
}

fs.rmSync(tmp, { recursive: true, force: true });
