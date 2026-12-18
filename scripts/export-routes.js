/**
 * 从 ArknightsGameData 导出卫戍协议（act3autochess）各模式、回合与首领的出怪路线定义到 data/routes.json。
 * 这样运行时完全离线，不依赖外部游戏数据仓库。
 *
 * 用法：node scripts/export-routes.js [ArknightsGameData 根目录或 zh_CN/gamedata] [--version V3_1_1] [--out data/routes.json]
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ACTIVITY_ID = 'act3autochess';

function compareVersions(a, b) {
  const pa = String(a).replace(/^V/i, '').split('_').map(Number);
  const pb = String(b).replace(/^V/i, '').split('_').map(Number);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const da = Number.isFinite(pa[i]) ? pa[i] : 0;
    const db = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (da !== db) return da - db;
  }
  return String(a).localeCompare(String(b));
}

function resolveGameDataDir(arg) {
  const raw = arg || process.env.AK_GAMEDATA_DIR || '';
  const candidates = raw
    ? [raw, path.join(raw, 'zh_CN', 'gamedata')]
    : [
        path.resolve(ROOT, '..', 'ArknightsGameData', 'zh_CN', 'gamedata'),
        path.resolve(ROOT, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata'),
        path.resolve(ROOT, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata'),
      ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'excel', 'activity_table.json'))) {
      return path.resolve(dir);
    }
  }
  throw new Error(`找不到 activity_table.json，请传入路径或设置 AK_GAMEDATA_DIR。尝试路径：${candidates.join(' | ')}`);
}

function packRoute(r) {
  if (!r || !r.startPosition || !r.endPosition) return null;
  if (r.motionMode !== 'WALK' && r.motionMode !== 'FLY') return null;
  const cps = [];
  let waitMax = 0;
  for (const cp of r.checkpoints || []) {
    if (cp.type === 'MOVE' && cp.position) cps.push(['M', cp.position.row, cp.position.col]);
    else if (cp.type === 'PATROL_MOVE' && cp.position) cps.push(['P', cp.position.row, cp.position.col]);
    else if (cp.type === 'DISAPPEAR') cps.push(['D']);
    else if (cp.type === 'APPEAR_AT_POS' && cp.position) cps.push(['A', cp.position.row, cp.position.col]);
    else if (cp.type === 'WAIT_FOR_SECONDS' && Number(cp.time) > waitMax) waitMax = Number(cp.time);
  }
  const obj = {
    m: r.motionMode === 'FLY' ? 'F' : 'W',
    s: [r.startPosition.row, r.startPosition.col],
    e: [r.endPosition.row, r.endPosition.col],
  };
  if (cps.length) obj.c = cps;
  if (waitMax >= 50) obj.w = Math.round(waitMax);
  return obj;
}

function buildRoutesData(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : ROOT;
  const gameData = resolveGameDataDir(opts.gameDataDir);
  const activityFile = path.join(gameData, 'excel', 'activity_table.json');
  const enemyDbFile = path.join(gameData, 'levels', 'enemydata', 'enemy_database.json');
  const levelDir = path.join(gameData, 'levels', 'activities', ACTIVITY_ID);

  const activity = opts.activity || JSON.parse(fs.readFileSync(activityFile, 'utf8'));
  const allVersionsObj = activity.activity?.AUTOCHESS?.[ACTIVITY_ID];
  if (!allVersionsObj || !Object.keys(allVersionsObj).length) {
    throw new Error(`activity_table.json 缺少 AUTOCHESS.${ACTIVITY_ID}`);
  }
  const versionNames = Object.keys(allVersionsObj).sort(compareVersions);
  const gameVersion = opts.version && allVersionsObj[opts.version]
    ? opts.version
    : versionNames[versionNames.length - 1];
  const verData = allVersionsObj[gameVersion];
  const battleDataDict = verData.battleDataDict || {};

  // 从官方 enemy_database 读取每个敌人的 levelType（仅 BOSS 本体归入 bossRoutes，
  // 避免将站桩技能武器如“斩胄之剑/破胄之锤”、待机伴生或普通小怪误画成首领移动路线）。
  const bossLevelEnemyIds = new Set();
  const flyEnemyIds = new Set();
  try {
    const enemyDb = JSON.parse(fs.readFileSync(enemyDbFile, 'utf8'));
    for (const e of enemyDb.enemies || []) {
      const d = e.Value?.[0]?.enemyData;
      if (d?.levelType?.m_value === 'BOSS') bossLevelEnemyIds.add(e.Key);
      if (d?.motion?.m_value === 'FLY') flyEnemyIds.add(e.Key);
    }
  } catch {}
  try {
    const bossesJson = JSON.parse(fs.readFileSync(path.join(root, 'data', 'bosses.zh_CN.json'), 'utf8'));
    for (const b of Object.values(bossesJson.bosses || bossesJson)) {
      if (b?.enemyId) bossLevelEnemyIds.add(b.enemyId);
    }
  } catch {}

  // 仅导出悬赏/模式敌人中属于飞行单位的 enemyId，供渲染层识别悬赏飞行怪路线。
  const bountyFlyEnemies = [];
  const addFly = (id) => {
    if (id && flyEnemyIds.has(id) && !bountyFlyEnemies.includes(id)) bountyFlyEnemies.push(id);
  };
  try {
    const effectInfo = JSON.parse(fs.readFileSync(path.join(root, 'data', 'effect-info.zh_CN.json'), 'utf8'));
    for (const info of Object.values(effectInfo)) addFly(info?.e);
  } catch {}
  try {
    const modeEnemies = JSON.parse(fs.readFileSync(path.join(root, 'data', 'mode-enemies.json'), 'utf8'));
    for (const e of modeEnemies) addFly(e?.id);
  } catch {}
  bountyFlyEnemies.sort();

  // Collect all referenced level IDs + mode mappings
  const modes = {};
  const levelNames = new Set();
  for (const [modeId, rounds] of Object.entries(battleDataDict)) {
    const modeRounds = {};
    for (const [round, entries] of Object.entries(rounds)) {
      modeRounds[round] = entries.map((e) => {
        const name = String(e.levelId || '').split('/').pop().toLowerCase();
        levelNames.add(name);
        return e.bossId ? { b: e.bossId, l: name } : { l: name };
      });
    }
    modes[modeId] = modeRounds;
  }

  // Build case-insensitive filename map for levelDir
  const fileMap = new Map();
  for (const f of fs.readdirSync(levelDir)) {
    if (f.endsWith('.json')) fileMap.set(f.slice(0, -5).toLowerCase(), path.join(levelDir, f));
  }

  const levels = {};
  for (const name of [...levelNames].sort()) {
    const fullPath = fileMap.get(name);
    if (!fullPath) {
      console.warn(`skip missing level file: ${name}`);
      continue;
    }
    const lvl = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const rows = lvl.mapData?.map?.length ?? 0;
    const cols = lvl.mapData?.map?.[0]?.length ?? 0;
    const boss = cols >= 15; // 6x17 Boss map vs 5x9 normal map

    const rawRoutes = lvl.routes || [];
    const routes = rawRoutes.map(packRoute);

    const actions = [];
    const actionTiming = [];
    const bossRoutes = [];
    const rawActions = (lvl.waves || []).flatMap((w) =>
      (w.fragments || []).flatMap((f) =>
        (f.actions || []).map((a) => ({
          ...a,
          _preDelay: Number(w.preDelay || 0) + Number(f.preDelay || 0) + Number(a.preDelay || 0),
        })),
      ),
    );
    for (let i = 0; i < rawActions.length; i++) {
      const a = rawActions[i];
      const ri = typeof a.routeIndex === 'number' ? a.routeIndex : -1;
      actions.push(ri);
      const delay = Math.round(a._preDelay * 10) / 10;
      const interval = Math.round(Number(a.interval || 0) * 10) / 10;
      actionTiming.push([delay, interval]);
      if (boss && ri >= 0 && routes[ri]) {
        const isBossEntity = bossLevelEnemyIds.has(a.key);
        if (isBossEntity && !bossRoutes.includes(ri)) {
          bossRoutes.push(ri);
        }
      }
    }

    // 巡逻首领（如假想敌：铳 / 鳍 / 矩兽）在 extraRoutes 中另有右侧对称巡逻路径
    if (boss && bossRoutes.some((ri) => (routes[ri]?.c || []).some((c) => c[0] === 'P'))) {
      for (const er of lvl.extraRoutes || []) {
        const packed = packRoute(er);
        if (!packed) continue;
        if ((packed.c || []).some((c) => c[0] === 'P')) {
          const idx = routes.length;
          routes.push(packed);
          bossRoutes.push(idx);
        }
      }
    }

    const entry = {
      boss,
      rows,
      cols,
      actions,
      actionTiming,
      routes,
    };
    if (bossRoutes.length) entry.bossRoutes = bossRoutes;
    levels[name] = entry;
  }

  return {
    version: 1,
    gameVersion,
    defaultMode: 'mode_multi_abyss',
    flyEnemies: bountyFlyEnemies,
    modes,
    levels,
  };
}

function exportRoutes(opts = {}) {
  const root = opts.root ? path.resolve(opts.root) : ROOT;
  const outFile = opts.outFile ? path.resolve(opts.outFile) : path.join(root, 'data', 'routes.json');
  const output = buildRoutesData(opts);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(output) + '\n', 'utf8');
  return { outFile, output };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let gameDataDir;
  let version;
  let outFile;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--version' && i + 1 < args.length) version = args[++i];
    else if (args[i] === '--out' && i + 1 < args.length) outFile = args[++i];
    else if (!args[i].startsWith('--') && !gameDataDir) gameDataDir = args[i];
  }
  const { outFile: written, output } = exportRoutes({ gameDataDir, version, outFile });
  console.log(
    `Wrote ${written} (${output.gameVersion}): ${Object.keys(output.modes).length} modes, ${Object.keys(output.levels).length} levels, ${(fs.statSync(written).size / 1024).toFixed(1)} KB`,
  );
}

module.exports = { buildRoutesData, exportRoutes };
