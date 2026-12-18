/**
 * 导出「本模式可能出现的敌人」清单：`data/mode-enemies.json`
 *
 *   node dist/tools/export-mode-enemies.js [activity_table.json]
 *
 * 给 `scripts/fetch-enemy-icons.js` 用：把 autoChess 各表里出现过的 enemy_* 全捞一遍
 * （enemyInfoDict / specialEnemyInfoDict / stageDatasDict / bossInfoDict），
 * 再补上悬赏效果黑板里的 `enemy_id`（悬赏会往下一波塞的怪可能不在常规池里）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..', '..');

function resolveActivityTable(arg?: string): string {
  const cands = [
    arg,
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'excel', 'activity_table.json'),
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(root, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(root, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(root, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
  ].filter((p): p is string => Boolean(p));
  return cands.find((p) => fs.existsSync(p)) ?? cands[0];
}

function main(): void {
  const src = resolveActivityTable(process.argv[2]);
  if (!fs.existsSync(src)) {
    console.error(`找不到 ${src}`);
    process.exit(1);
  }
  const table = JSON.parse(fs.readFileSync(src, 'utf8')) as Record<string, unknown>;

  const ids = new Set<string>();
  const walk = (o: unknown): void => {
    if (typeof o === 'string') {
      if (/^enemy_\d/.test(o)) ids.add(o);
      return;
    }
    if (Array.isArray(o)) {
      for (const v of o) walk(v);
      return;
    }
    if (o && typeof o === 'object') for (const v of Object.values(o)) walk(v);
  };

  const mode =
    (table as any)?.activity?.AUTOCHESS?.act3autochess?.V3_1 ?? null;
  if (!mode) {
    console.error('activity_table 里找不到 AUTOCHESS.act3autochess.V3_1');
    process.exit(1);
  }
  for (const key of ['enemyInfoDict', 'specialEnemyInfoDict', 'stageDatasDict', 'bossInfoDict']) {
    walk(mode[key]);
  }

  // 悬赏效果的黑板（enemy_id）：这些怪是效果塞进来的，可能不在常规池
  const effPath = path.join(root, 'data', 'effect-info.zh_CN.json');
  if (fs.existsSync(effPath)) {
    const eff = JSON.parse(fs.readFileSync(effPath, 'utf8')) as Record<string, { e?: string }>;
    for (const v of Object.values(eff)) if (v.e) ids.add(v.e);
  }

  const namePath = path.join(root, 'data', 'enemy-names.zh_CN.json');
  const names = fs.existsSync(namePath)
    ? (JSON.parse(fs.readFileSync(namePath, 'utf8')) as Record<string, string>)
    : {};

  const dest = path.join(root, 'data', 'mode-enemies.json');
  // 保留上次手工补进来的（`fetch-enemy-icons.js --ids=` 加的），它们不在活动表里
  if (fs.existsSync(dest)) {
    const prev = JSON.parse(fs.readFileSync(dest, 'utf8')) as Array<{ id: string }>;
    for (const e of prev) if (e?.id) ids.add(e.id);
  }

  const list = [...ids].sort().map((id) => ({ id, name: names[id] ?? '' }));
  fs.writeFileSync(dest, JSON.stringify(list, null, 1), 'utf8');
  console.log(`写入 ${dest} · ${list.length} 个敌人（缺名字 ${list.filter((e) => !e.name).length}）`);
}

main();
