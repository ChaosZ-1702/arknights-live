/**
 * 从 ArknightsGameData 导出卫戍协议（act3autochess）的出怪类型额度与波次归属表到 data/enemy-pool.json。
 * 运行时完全离线，用于：
 *  1. 展示本局开局随机的 3 种出怪类型额度（联机最多 3 次、单人最多 4 次）与特异填充计数；
 *  2. 将每一常规回合（R1–R13）的波次敌人精确归类到所属出怪类型。
 *
 * 用法：node scripts/export-enemy-pool.js [ArknightsGameData 根目录]
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const gameData = path.resolve(
  [
    process.argv[2],
    process.env.AK_GAMEDATA_DIR,
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata'),
    path.resolve(root, '..', 'ArknightsGameData', 'zh_CN', 'gamedata'),
    path.resolve(root, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata'),
    path.resolve(root, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata'),
  ].find((d) => d && fs.existsSync(path.join(d, 'excel', 'activity_table.json'))) ||
    path.resolve(root, '..', 'ArknightsGameData', 'zh_CN', 'gamedata'),
);
const activityFile = path.join(gameData, 'excel', 'activity_table.json');
const outFile = path.join(root, 'data', 'enemy-pool.json');

const TYPE_NAMES = {
  FLY: '飞行',
  TIMES: '频次',
  ELEMENT: '元素',
  DOT: '持续',
  INVISIBLE: '隐匿',
  REFLECTION: '折射',
  CRITIC: '致命',
  REBORN: '复苏',
  SPECIAL: '特异',
};

const TYPE_ORDER = ['FLY', 'TIMES', 'ELEMENT', 'DOT', 'INVISIBLE', 'REFLECTION', 'CRITIC', 'REBORN', 'SPECIAL'];

const activity = JSON.parse(fs.readFileSync(activityFile, 'utf8'));
const v3 = activity.activity.AUTOCHESS.act3autochess.V3_1;
const randDict = v3.specialEnemyRandomTypeDict || {};

const types = {};
for (const code of TYPE_ORDER) {
  const row = randDict[code];
  if (!row) continue;
  types[code] = {
    code,
    name: TYPE_NAMES[code] || code,
    countMulti: typeof row.count === 'number' && row.count > 0 ? row.count : null,
    countSingle: typeof row.countSingle === 'number' && row.countSingle > 0 ? row.countSingle : null,
  };
}

const groups = Object.values(v3.specialEnemyInfoDict || {}).map((info) => ({
  t: info.type,
  h: info.isInFirstHalf ? 1 : 0,
  s: info.specialEnemyKey,
  n: Array.isArray(info.attachedNormalEnemyKeys) ? info.attachedNormalEnemyKeys : [],
  e: Array.isArray(info.attachedEliteEnemyKeys) ? info.attachedEliteEnemyKeys : [],
}));

const modes = {};
for (const [modeId, m] of Object.entries(v3.modeDataDict || {})) {
  const b = v3.battleDataDict?.[modeId] || {};
  const rounds = Object.keys(b).map(Number).filter((r) => Number.isFinite(r));
  const bossRounds = new Set(rounds.filter((r) => (b[String(r)] || []).some((e) => Boolean(e.bossId))));
  const normalRounds = rounds.filter((r) => !bossRounds.has(r));
  modes[modeId] = {
    single: m.modeType === 'SINGLE',
    normalMax: normalRounds.length ? Math.max(...normalRounds) : 13,
  };
}

const output = {
  version: 1,
  typeOrder: TYPE_ORDER,
  types,
  groups,
  modes,
};

fs.writeFileSync(outFile, JSON.stringify(output) + '\n', 'utf8');
console.log(
  `Wrote ${outFile}: ${Object.keys(types).length} types, ${groups.length} groups, ${Object.keys(modes).length} modes, ${(fs.statSync(outFile).size / 1024).toFixed(1)} KB`,
);
