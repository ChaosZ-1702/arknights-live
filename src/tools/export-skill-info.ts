/**
 * 导出自动象棋（act3autochess）的「指令」表：aceffect_band_N → 名字 / 类型 / 费用 / 次数 / 说明。
 *
 *   node dist/tools/export-skill-info.js [activity_table.json]
 *   → data/skill-info.zh_CN.json
 *
 * 用途：包里的指令只有 `aceffect_band_106` 这样的 id（306 尾部、302 每段尾部各一个），
 * 名字和效果全在 `skillInfoDataDict` 里（专享情报 / 利滚利 …）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

interface RawSkill {
  effectId?: string;
  bandId?: string;
  skillDesc?: string;
  skillType?: string;
  skillCost?: number;
  skillAvailCount?: number;
}

/** `<@autochess.dgreen>被动效果</>` 这类标记要去掉，`{@unlock}` 之类的占位也去掉 */
function plain(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/\{@[^}]*\}/g, '')
    .replace(/\\n/g, '\n')
    .trim();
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
      AUTOCHESS?: Record<string, Record<string, { skillInfoDataDict?: Record<string, RawSkill> }>>;
    };
    autoChessData?: {
      bandDataDict?: Record<string, { bandId?: string; bandName?: string }>;
    };
  };
  const bandDict = table.autoChessData?.bandDataDict ?? {};

  const out: Record<string, { n: string; b?: string; t: string; c: number; k: number; d: string }> = {};
  for (const mode of Object.values(table.activity?.AUTOCHESS ?? {})) {
    for (const ver of Object.values(mode)) {
      for (const [id, v] of Object.entries(ver?.skillInfoDataDict ?? {})) {
        const desc = plain(v.skillDesc ?? '');
        if (!desc) continue;
        // 第一行是【名字】，【名字-未解锁】这种是没解锁的版本，单独保留（名字去掉后缀）
        const first = desc.split('\n')[0];
        const m = /^【(.+?)】$/.exec(first.trim());
        const name = m ? m[1].replace(/-(未解锁|\d+级)$/, '') : first.replace(/[【】]/g, '');
        const bandName = v.bandId ? bandDict[v.bandId]?.bandName?.trim() : '';
        out[id] = {
          n: name,
          ...(bandName ? { b: bandName } : {}),
          t: v.skillType ?? '',
          c: v.skillCost ?? 0,
          k: v.skillAvailCount ?? 0,
          d: desc.split('\n').slice(1).join('\n').trim(),
        };
      }
    }
  }

  const dest = path.resolve(__dirname, '..', '..', 'data', 'skill-info.zh_CN.json');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(out, null, 1), 'utf8');
  const active = Object.values(out).filter((v) => v.t === 'ACTIVE').length;
  console.log(`写入 ${dest} · ${Object.keys(out).length} 条（主动 ${active}）`);
  for (const id of ['aceffect_band_106', 'aceffect_band_15', 'aceffect_band_78']) {
    const v = out[id];
    console.log(' ', id, v ? `${v.n} · ${v.t} · ${v.c} 金 · 限 ${v.k} 次` : '(缺)');
  }
}

main();
