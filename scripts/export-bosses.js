/** 当前赛季 Boss ID、关卡和敌人映射。数据只取 act3autochess.V3_1。 */
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const base = [
  process.argv[2],
  process.env.AK_GAMEDATA_DIR,
  process.env.AK_GAMEDATA_DIR && path.join(process.env.AK_GAMEDATA_DIR, 'zh_CN', 'gamedata'),
  path.resolve(root, '..', 'ArknightsGameData', 'zh_CN', 'gamedata'),
  path.resolve(root, '..', 'arknights', 'ArknightsGameData', 'zh_CN', 'gamedata'),
  path.resolve(root, '..', 'arknights', 'ArknightsGameData-master', 'zh_CN', 'gamedata'),
].find((d) => d && fs.existsSync(path.join(d, 'excel/activity_table.json'))) || path.resolve(root, '..', 'ArknightsGameData', 'zh_CN', 'gamedata');
const mode = JSON.parse(fs.readFileSync(path.join(base, 'excel/activity_table.json'), 'utf8')).activity.AUTOCHESS.act3autochess.V3_1;
const names = JSON.parse(fs.readFileSync(path.join(root, 'data/enemy-names.zh_CN.json'), 'utf8'));
// Boss 主体，排除同关卡中的召唤物、普通怪与分支产物。
const enemies = {1:'9013_acstmk',2:'9017_achunt',3:'9021_acduml',4:'1521_dslily',6:'9032_aclionk',7:'9033_acdeer',8:'9013_acstmk_2',9:'9017_achunt_2',10:'9021_acduml_2',11:'9029_acfnc',12:'9035_acspider',13:'9037_aceel',14:'9029_acfnc_2',15:'9035_acspider_2',16:'9037_aceel_2',17:'2124_dyjsfg'};
const bosses = {};
for (const round of [14,15]) for (const stage of mode.battleDataDict.mode_multi_abyss[round]) {
  const id = stage.bossId, enemyId = 'enemy_' + enemies[id.slice(5)];
  const level = JSON.parse(fs.readFileSync(path.join(base, 'levels', stage.levelId.toLowerCase() + '.json'), 'utf8'));
  if (!level.enemyDbRefs.some(e => e.id === enemyId)) throw Error(id + ': enemy missing from level');
  bosses[id] = {round, enemyId, name:names[enemyId] || enemyId, level:stage.levelId};
}
fs.writeFileSync(path.join(root, 'data/bosses.zh_CN.json'), JSON.stringify({activityId:'act3autochess',version:'V3_1',bosses}, null, 2)+'\n');
console.log('Exported ' + Object.keys(bosses).length + ' current-season bosses');
