/**
 * 当前赛季的盟约编号、门槛和说明。所有字段取自同一个 activity_table，避免混用赛季。
 * node scripts/export-covenants.js [activity_table.json] [activityId] [version]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SRC = [
  process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'excel', 'activity_table.json'),
  process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
  path.resolve(ROOT, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
  path.resolve(ROOT, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
  path.resolve(ROOT, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
].find((p) => p && fs.existsSync(p)) || path.resolve(ROOT, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json');

function plain(text) {
  return (text || '').replace(/<@[^>]*>|<\/>/g, '').replace(/[<>]/g, '')
    .replace(/\{@[^}]*\}/g, '').replace(/\\n/g, '\n').trim();
}

function exportCovenants(source, activityId = 'act3autochess', version = 'V3_1') {
  const bonds = source.activity?.AUTOCHESS?.[activityId]?.[version]?.bondInfoDict;
  if (!bonds) throw new Error(`找不到 ${activityId}.${version}.bondInfoDict`);
  const out = {};
  const identifiers = new Set();
  for (const [id, bond] of Object.entries(bonds).sort((a, b) => a[1].identifier - b[1].identifier)) {
    if (!Number.isInteger(bond.identifier) || bond.identifier < 1 || bond.identifier > 255 || identifiers.has(bond.identifier)) {
      throw new Error(`盟约编号无效或重复：${id} / ${bond.identifier}`);
    }
    identifiers.add(bond.identifier);
    // 说明中的「在场 N 名」给出强化档；不把「达到 N 层」误当成人数门槛。
    const desc = plain(bond.desc);
    const tiers = new Set([bond.activeCount]);
    for (const m of desc.matchAll(/在场\s*(\d+)\s*名/g)) {
      const count = Number(m[1]);
      if (bond.activeConditionTemplate !== 'count_threshold_downward' && count > bond.activeCount) tiers.add(count);
    }
    out[id] = {
      identifier: bond.identifier,
      activityId,
      version,
      name: bond.name,
      tiers: [...tiers].sort((a, b) => a - b),
      stack: !bond.noStack,
      mode: bond.activeConditionTemplate === 'count_threshold_downward' ? 'below'
        : bond.activeConditionTemplate === 'count_threshold_upward_golden' ? 'golden' : 'above',
      bench: bond.activeCondition === 'BOARD_AND_DECK',
      desc,
    };
  }
  return out;
}

if (require.main === module) {
  const source = JSON.parse(fs.readFileSync(process.argv[2] ?? DEFAULT_SRC, 'utf8'));
  const out = exportCovenants(source, process.argv[3], process.argv[4]);
  fs.writeFileSync(path.join(ROOT, 'data', 'covenants.zh_CN.json'), JSON.stringify(out, null, 1) + '\n', 'utf8');
  console.log(`已导出 ${Object.keys(out).length} 个当前赛季盟约`);
}

module.exports = { exportCovenants };
