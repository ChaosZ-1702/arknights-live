/**
 * 下载「本回合敌人」用的敌人图标：`assets/enemy-icons/<enemyId>.png`
 *
 *   node scripts/fetch-enemy-icons.js [--force] [--dry]
 *
 * 清单来自 `data/mode-enemies.json`（activity_table 的 autoChess 敌人池 + 悬赏黑板里的 enemy_id），
 * 图源是社区解包仓库 `yuanyan3060/ArknightsGameResource` 的 `enemy/<id>.png`（158×158 方图）。
 *
 * 实现用 **一个 curl --parallel 批量跑**：逐个 spawn 时每次都要重新 TLS 握手（还容易卡在某个
 * 连接上把 worker 堵死），批量复用连接，264 张大约 20 秒。
 * raw.githubusercontent.com 在国内经常半途断，所以走 jsDelivr CDN（curl 会自己用系统代理）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const LIST = path.join(ROOT, 'data', 'mode-enemies.json');
const DST = path.join(ROOT, 'assets', 'enemy-icons');
const BASE = 'https://cdn.jsdelivr.net/gh/yuanyan3060/ArknightsGameResource@main/enemy';
const BATCH = 30;
const PARALLEL = 8;

const force = process.argv.includes('--force');
const dry = process.argv.includes('--dry');

function isValidPng(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const st = fs.statSync(filePath);
    if (st.size < 500) return false;
    const fd = fs.openSync(filePath, 'r');
    const hdr = Buffer.alloc(8);
    fs.readSync(fd, hdr, 0, 8, 0);
    fs.closeSync(fd);
    return hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4e && hdr[3] === 0x47;
  } catch {
    return false;
  }
}

function baseEnemyId(id) {
  return id.replace(/_\d+$/, '');
}

function main() {
  if (!fs.existsSync(LIST)) {
    console.error(`找不到 ${LIST}`);
    process.exit(1);
  }
  const known = JSON.parse(fs.readFileSync(LIST, 'utf8'));
  const ids = known.map((e) => e.id);
  const bosses = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/bosses.zh_CN.json'), 'utf8'));
  for (const boss of Object.values(bosses.bosses)) if (!ids.includes(boss.enemyId)) ids.push(boss.enemyId);
  // `--ids a,b,c`：补几只清单外的（记录里出现过、但活动表没列，比如某些 `_2` 变体）
  const extraArg = process.argv.find((a) => a.startsWith('--ids='));
  const extra = extraArg ? extraArg.slice('--ids='.length).split(',').filter(Boolean) : [];
  // 补进来的 id 从名字表里取中文名（波次面板显示用的是引擎那份，这里只是让清单自描述）
  let nameTable = {};
  try {
    nameTable = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'enemy-names.zh_CN.json'), 'utf8'));
  } catch {
    nameTable = {};
  }
  for (const id of extra) {
    if (!ids.includes(id)) {
      ids.push(id);
      known.push({ id, name: nameTable[id] || '' });
    }
  }
  if (extra.length && !dry) fs.writeFileSync(LIST, JSON.stringify(known, null, 1), 'utf8');
  fs.mkdirSync(DST, { recursive: true });

  const missing = ids.filter((id) => {
    const f = path.join(DST, `${id}.png`);
    return force || !isValidPng(f);
  });
  if (dry) {
    console.log(`计划下载 ${missing.length}/${ids.length} 张（干跑）`);
    return;
  }
  if (!missing.length) {
    console.log(`敌人图标已齐（${ids.length} 张）`);
    return;
  }

  let ok = 0;
  let fallbackCopied = 0;
  const failed = [];
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const args = [
      '-sS', '-L',
      '--parallel', '--parallel-max', String(PARALLEL),
      '--retry', '2', '--retry-all-errors',
      '--connect-timeout', '8', '--max-time', '30',
      // 注意：多 URL 时要 `--remote-name-all`，单写 `-O` 在 --parallel 下只对第一个生效（其余会写到 stdout）
      '--output-dir', DST, '--remote-name-all',
      ...batch.map((id) => `${BASE}/${id}.png`),
    ];
    const r = spawnSync('curl', args, { encoding: 'utf8' });
    const err = (r.stderr || '').trim();
    // curl 以 0 退出不代表每张都成功：以 PNG 魔数头校验为准，清理 404 文本残片
    for (const id of batch) {
      const f = path.join(DST, `${id}.png`);
      if (isValidPng(f)) {
        ok++;
      } else {
        try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
        failed.push(id);
      }
    }
    if (err) console.log(`  批量 ${i / BATCH + 1} 有报错：${err.slice(0, 200)}`);
    process.stdout.write(`  ${Math.min(i + BATCH, missing.length)}/${missing.length}\r`);
  }

  // 对未独立建图的 `_2`/`_3` 变体（如鸭爵圆仔 enemy_2085_skzjxd_2），自动复用基础形态图标
  const stillFailed = [];
  for (const id of failed) {
    const base = baseEnemyId(id);
    const baseFile = path.join(DST, `${base}.png`);
    const dstFile = path.join(DST, `${id}.png`);
    if (base !== id && !isValidPng(baseFile)) {
      spawnSync('curl', ['-sS', '-L', '--connect-timeout', '8', '--max-time', '20', '-o', baseFile, `${BASE}/${base}.png`], { encoding: 'utf8' });
      if (!isValidPng(baseFile)) {
        try { if (fs.existsSync(baseFile)) fs.unlinkSync(baseFile); } catch {}
      }
    }
    if (base !== id && isValidPng(baseFile)) {
      fs.copyFileSync(baseFile, dstFile);
      fallbackCopied++;
    } else {
      stillFailed.push(id);
    }
  }

  console.log(`\n敌人图标：新下载 ${ok}，变体复用基础图 ${fallbackCopied}，失败 ${stillFailed.length}`);
  if (stillFailed.length) {
    console.log('失败：', stillFailed.join(' '));
    console.log('（少几张不影响使用：波次列表会在缺图时只显示名字）');
  }
}

main();
