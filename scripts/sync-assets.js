/**
 * 把美术素材同步到 `assets/`：干员头像 + 卫戍装备图标。
 *
 *   node scripts/sync-assets.js [--dry]
 *
 * 头像来自 MaaAssistantArknights 的 `resource/template/avatar`（全量目录，120×120）；
 * 装备图标来自 StrongholdRecorder 的 `resources/equipment-icons`（按中文名，164×164）。
 *
 * 为什么头像要全量而不是只拷本模式用到的：**自选编队**（diy）从 300 号包里才能知道选了谁，
 * 静态表里查不到，玩家可能挑任何一个干员，所以宁可多留。
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
function firstExisting(cands) {
  return cands.find((p) => p && fs.existsSync(p)) || cands[0];
}
const SRC_AVATAR = firstExisting([
  process.env.MAA_AVATAR_DIR,
  process.env.MAA_ROOT && path.join(process.env.MAA_ROOT, 'resource', 'template', 'avatar'),
  path.resolve(ROOT, '..', 'MaaAssistantArknights', 'resource', 'template', 'avatar'),
  path.resolve(ROOT, '..', 'arknights', 'MaaAssistantArknights', 'resource', 'template', 'avatar'),
]);
const SRC_EQUIP = firstExisting([
  process.env.EQUIP_ICON_DIR,
  process.env.STRONGHOLD_RECORDER_ROOT && path.join(process.env.STRONGHOLD_RECORDER_ROOT, 'resources', 'equipment-icons'),
  path.resolve(ROOT, '..', 'StrongholdRecorder', 'resources', 'equipment-icons'),
  path.resolve(ROOT, '..', 'arknights', 'StrongholdRecorder', 'resources', 'equipment-icons'),
]);
const DST_AVATAR = path.join(ROOT, 'assets', 'operator-avatars');
const DST_EQUIP = path.join(ROOT, 'assets', 'equipment-icons');

const dry = process.argv.includes('--dry');

function loadNames() {
  const map = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'chess-id-map.zh_CN.json'), 'utf8')).chess;
  const chars = new Set();
  const equips = new Set();
  for (const v of Object.values(map)) {
    if (v.kind === 'char') chars.add(v.charId);
    else if (v.name) equips.add(v.name);
  }
  const names = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'char-names.zh_CN.json'), 'utf8'));
  for (const id of Object.keys(names)) chars.add(id);
  for (const file of fs.readdirSync(SRC_AVATAR)) {
    if (/^char_\d+_[0-9a-z_]+\.png$/.test(file)) chars.add(path.basename(file, '.png'));
  }
  return { chars: [...chars].filter(Boolean).sort(), equips: [...equips] };
}

function main() {
  const { chars, equips } = loadNames();
  if (!dry) {
    fs.mkdirSync(DST_AVATAR, { recursive: true });
    fs.mkdirSync(DST_EQUIP, { recursive: true });
  }

  let ok = 0;
  let added = 0;
  let retained = 0;
  const miss = [];
  for (const id of chars) {
    const src = path.join(SRC_AVATAR, `${id}.png`);
    const dst = path.join(DST_AVATAR, `${id}.png`);
    if (!fs.existsSync(src)) {
      if (fs.existsSync(dst)) retained++;
      else miss.push(id);
      continue;
    }
    if (!fs.existsSync(dst)) added++;
    if (!dry) fs.copyFileSync(src, dst);
    ok++;
  }
  console.log(`干员头像：${ok + retained}/${chars.length} 张 · 同步 ${ok} · 新增 ${added} · 保留单独补齐 ${retained}${miss.length ? ` · 缺 ${miss.join(' ')}` : ''}${dry ? '（干跑）' : ''}`);

  let ek = 0;
  const em = [];
  for (const name of equips) {
    const src = path.join(SRC_EQUIP, `${name}.png`);
    if (!fs.existsSync(src)) {
      em.push(name);
      continue;
    }
    if (!dry) fs.copyFileSync(src, path.join(DST_EQUIP, `${name}.png`));
    ek++;
  }
  console.log(`装备图标：${ek}/${equips.length} 张${em.length ? ` · 缺 ${em.join(' ')}` : ''}`);
  console.log('提示：自选编队（diy）还需要本局 300 号包提供槽位与干员的映射；缺映射时仍显示「自选N」，补头像不能恢复身份。');
  if (miss.length || em.length) process.exitCode = 1;
}

main();
