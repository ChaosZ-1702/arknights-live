/**
 * 导出敌人 id → 中文名（波次预览用）。
 *
 *   node dist/tools/export-enemy-names.js [enemy_handbook_table.json]
 *   → data/enemy-names.zh_CN.json
 *
 * 302 回合开始那条的头部会列本回合要来的敌人：`enemy_1043_zomsbr` 这种 id + 组内数量，
 * 名字全在 enemy_handbook_table 的 enemyData 里。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

interface RawEnemy {
  name?: string;
  enemyLevel?: string;
  attackType?: string;
}

function resolveEnemyTable(arg?: string): string {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const cands = [
    arg,
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'excel', 'enemy_handbook_table.json'),
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata', 'excel', 'enemy_handbook_table.json'),
    path.resolve(repoRoot, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'enemy_handbook_table.json'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'enemy_handbook_table.json'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata', 'excel', 'enemy_handbook_table.json'),
  ].filter((p): p is string => Boolean(p));
  return cands.find((p) => fs.existsSync(p)) ?? cands[0];
}

function main(): void {
  const src = resolveEnemyTable(process.argv[2]);
  if (!fs.existsSync(src)) {
    console.error(`找不到 ${src}`);
    process.exit(1);
  }
  const table = JSON.parse(fs.readFileSync(src, 'utf8')) as {
    enemyData?: Record<string, RawEnemy>;
  };
  const data = table.enemyData ?? (table as unknown as Record<string, RawEnemy>);

  const out: Record<string, string> = {};
  for (const [id, v] of Object.entries(data)) {
    if (!/^enemy_/.test(id)) continue;
    const name = (v?.name ?? '').trim();
    if (name) out[id] = name;
  }

  const dest = path.resolve(__dirname, '..', '..', 'data', 'enemy-names.zh_CN.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(out, null, 1), 'utf8');
  console.log(`写入 ${dest} · ${Object.keys(out).length} 条`);
  for (const id of ['enemy_1043_zomsbr', 'enemy_1064_snsbr', 'enemy_1267_nhpbr_2', 'enemy_9007_acelem']) {
    console.log(' ', id, '→', out[id] ?? '(缺)');
  }
}

main();
