/**
 * 当前赛季盟约探针（先 npm run build）。按座位定位，打印固定编号、名字、人数、激活和层数。
 * node scripts/probe-bonds.js [记录文件] [回合列表] [座位]
 */
const path = require('node:path');
const { readRecord } = require('../dist/engine/record');
const { detectSeat } = require('../dist/engine/engine');
const { loadChessData } = require('../dist/engine/chess');
const { parseBondTable, parsePlayerBondTable, parseTeamBondTables, parseBattleBondTables } = require('../dist/engine/bonds');
const ROOT = path.resolve(__dirname, '..');
const data = loadChessData(ROOT);
const byIdentifier = new Map([...data.bonds].map(([id, def]) => [def.identifier, { id, ...def }]));
const identifiers = new Set(byIdentifier.keys());

/** 仅供全包诊断扫描；不能据此判断是哪名玩家。主流程按玩家结构定位。 */
function findBondTable(payload, from = 0) {
  for (let at = Math.max(0, from); at < payload.length; at++) {
    const table = parseBondTable(payload, at, identifiers);
    if (table) return table;
  }
  return null;
}

if (require.main === module) {
  const file = process.argv[2] ?? '2026-11-22_17-03-35_live.jsonl';
  const rounds = process.argv[3] ? new Set(process.argv[3].split(',').map(Number)) : null;
  const rec = readRecord(path.isAbsolute(file) ? file : path.join(ROOT, 'records', file.replace(/^records[\\/]/, '')));
  const seat = Number(process.argv[4] ?? detectSeat(rec.frames) ?? 1);
  const t0 = rec.frames[0]?.t ?? 0;
  let round = 0;
  console.log(`记录 ${file} · 座位 ${seat} · 当前赛季 ${identifiers.size} 个盟约`);
  for (const f of rec.frames) {
    if (f.dir !== 's2c') continue;
    if (f.msg === 302 && f.data.length >= 3) round = f.data[2];
    if (f.msg === 306 && f.data[0] === seat) round = f.data[3];
    if (rounds && !rounds.has(round)) continue;
    let table = null;
    if (f.msg === 306 && f.data[0] === seat) table = parsePlayerBondTable(f.data, 12, identifiers);
    if (f.msg === 354 && f.data[7] === seat) table = parsePlayerBondTable(f.data, 19, identifiers);
    if (f.msg === 302) table = parseTeamBondTables(f.data, identifiers).find((p) => p.seat === seat)?.table;
    if (f.msg === 379) table = parseBattleBondTables(f.data, identifiers).find((p) => p.seat === seat)?.table;
    if (!table) continue;
    const rows = table.rows.filter((r) => r.stackCount || r.charCount || r.active)
      .sort((a, b) => b.stackCount - a.stackCount)
      .map((r) => `${r.identifier}:${byIdentifier.get(r.identifier).name}=${r.stackCount}[${r.charCount}人,${r.active ? '激活' : '未激活'}]`);
    console.log(`R${round} t=${((f.t - t0) / 1000).toFixed(3)}s ${f.msg} 表@${table.start} | ${rows.join(' ')}`);
  }
}

module.exports = { findBondTable, data };
