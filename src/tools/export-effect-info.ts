/**
 * 导出自动象棋（act3autochess）的效果表：effectId → 名字 / 描述 / 分类。
 *
 *   node dist/tools/export-effect-info.js [activity_table.json]
 *   → data/effect-info.zh_CN.json
 *
 * 用途：悬赏决策里那 6 个候选在包里只有 `enemyeffect_19_3` 这样的 id，
 * 名字和说明全在这张表里（悬赏·折射I / 为自身接下来两场作战…）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

interface RawEffect {
  effectId?: string;
  effectName?: string;
  effectDesc?: string;
  effectType?: string;
  enemyPrice?: number;
}

interface BlackboardItem {
  key: string;
  value?: number;
  valueStr?: string | null;
}

function resolveActivityTable(arg?: string): string {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const cands = [
    arg,
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'excel', 'activity_table.json'),
    process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(repoRoot, '..', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
    path.resolve(repoRoot, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata', 'excel', 'activity_table.json'),
  ].filter((p): p is string => Boolean(p));
  return cands.find((p) => fs.existsSync(p)) ?? cands[0];
}

function main(): void {
  const src = resolveActivityTable(process.argv[2]);
  if (!fs.existsSync(src)) {
    console.error(`找不到 ${src}`);
    process.exit(1);
  }
  const table = JSON.parse(fs.readFileSync(src, 'utf8')) as {
    activity?: {
      AUTOCHESS?: Record<
        string,
        Record<
          string,
          {
            effectInfoDataDict?: Record<string, RawEffect>;
            effectBuffInfoDataDict?: Record<string, Array<{ blackboard?: BlackboardItem[] }>>;
          }
        >
      >;
    };
  };

  // 敌人 id → 名字：悬赏真正的怪物名在这里（“反派阵营角色”“深池侦察犬pro”…）
  const enemyNames = new Map<string, string>();
  const enemyPath = path.join(path.dirname(src), 'enemy_handbook_table.json');
  if (fs.existsSync(enemyPath)) {
    const eb = JSON.parse(fs.readFileSync(enemyPath, 'utf8')) as { enemyData?: Record<string, { name?: string }> };
    const data = eb.enemyData ?? (eb as unknown as Record<string, { name?: string }>);
    for (const [id, v] of Object.entries(data)) if (v?.name) enemyNames.set(id, v.name);
  }

  const modes = table.activity?.AUTOCHESS ?? {};
  const out: Record<string, { n: string; d: string; t?: string; e?: string; en?: string; coin?: number }> = {};
  for (const mode of Object.values(modes)) {
    for (const ver of Object.values(mode)) {
      const dict = ver?.effectInfoDataDict;
      if (!dict) continue;
      const buffs = ver?.effectBuffInfoDataDict ?? {};
      for (const [id, v] of Object.entries(dict)) {
        if (!v?.effectName) continue;
        // 黑板里记着「加哪只怪、击倒给多少钱」：enemy_id / coin
        let enemyId: string | undefined;
        let coin: number | undefined;
        for (const entry of buffs[id] ?? []) {
          for (const bb of entry.blackboard ?? []) {
            if (bb.key === 'enemy_id' && bb.valueStr) enemyId = bb.valueStr;
            if (bb.key === 'coin' && typeof bb.value === 'number') coin = bb.value;
          }
        }
        out[id] = {
          n: v.effectName,
          d: (v.effectDesc ?? '').replace(/<[^>]+>/g, ''),
          t: v.effectType,
          e: enemyId,
          en: enemyId ? enemyNames.get(enemyId) : undefined,
          coin,
        };
      }
    }
  }
  const dest = path.join(process.cwd(), 'data', 'effect-info.zh_CN.json');
  fs.writeFileSync(dest, `${JSON.stringify(out)}\n`, 'utf8');
  console.log(`写入 ${dest}：${Object.keys(out).length} 条效果`);
  const probe = out.enemyeffect_19_6;
  console.log('抽查 enemyeffect_19_6 =', probe?.n, '| 怪物:', probe?.en, '| 资金:', probe?.coin);
}

main();
