/**
 * 从游戏数据里导出「干员 charId → 中文名」表。
 *
 *   node dist/tools/export-char-names.js [ArknightsGameData 的 zh_CN 目录]
 *   → data/char-names.zh_CN.json
 *
 * 用途：自选编队（diy1..diy6）在棋子表里没有名字，得靠这一局的 300 号包拿到
 * 「diy 槽位 → charId」，再把 charId 翻成中文名（比如 char_1050_chen3 = 赤刃明霄陈）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

function resolveExcelDir(arg?: string): string {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const cands = [
    arg,
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'excel'),
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata', 'excel'),
    path.resolve(repoRoot, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata', 'excel'),
  ].filter((p): p is string => Boolean(p));
  return cands.find((d) => fs.existsSync(path.join(d, 'character_table.json'))) ?? cands[0];
}

function main(): void {
  const root = resolveExcelDir(process.argv[2]);
  const src = path.join(root, 'character_table.json');
  if (!fs.existsSync(src)) {
    console.error(`找不到 ${src}`);
    process.exit(1);
  }
  const table = JSON.parse(fs.readFileSync(src, 'utf8')) as Record<string, { name?: string }>;
  const out: Record<string, string> = {};
  for (const [id, v] of Object.entries(table)) {
    // charId 形如 char_1050_chen3 / char_4207_branch；token 之类的条目跳过
    if (!/^char_/.test(id)) continue;
    if (v?.name) out[id] = v.name;
  }
  const dest = path.join(process.cwd(), 'data', 'char-names.zh_CN.json');
  fs.writeFileSync(dest, `${JSON.stringify(out)}\n`, 'utf8');
  console.log(`写入 ${dest}：${Object.keys(out).length} 个干员`);
  console.log('抽查 char_1050_chen3 =', out.char_1050_chen3 ?? '(缺)');
}

main();
