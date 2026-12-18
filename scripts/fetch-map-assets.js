const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const sharp = require('sharp');

const run = promisify(execFile);
const root = path.resolve(__dirname, '..');
const destination = path.join(root, 'assets', 'maps', 'tunlab');
const origin = 'https://tunlab.cn/';
const indexPath = 'level-data/ws/maps/_index.json';
const force = process.argv.includes('--force');
const dry = process.argv.includes('--dry');

async function download(remote, file) {
  const temp = file + '.download';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    await run('curl.exe', ['--fail', '-sS', '-L', '--retry', '2', '--connect-timeout', '10', '--max-time', '40',
      new URL(remote, origin).href, '-o', temp], { windowsHide: true });
    return fs.readFileSync(temp);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function localPath(remote) {
  if (!/^level-data\/ws\/(?:maps|spawn-maps)\/[a-z0-9_-]+\.(?:json|webp)$/.test(remote)) {
    throw new Error(`无效的地图资源路径：${remote}`);
  }
  return path.join(destination, remote.slice('level-data/ws/'.length));
}

async function validate(remote, bytes, entry) {
  if (remote.endsWith('.json')) {
    const bundle = JSON.parse(bytes.toString('utf8'));
    if (bundle.kind !== 'map-bundle' || bundle.no !== entry.no || bundle.stage !== entry.stage ||
        bundle.levelId !== entry.levelId || bundle.grid.w !== entry.w || bundle.grid.h !== entry.h ||
        !Array.isArray(bundle.cells) || bundle.cells.length !== entry.cells) throw new Error(`地图数据不匹配：${remote}`);
    const positions = new Set();
    for (const cell of bundle.cells) {
      if (!Number.isInteger(cell.row) || !Number.isInteger(cell.col) ||
          cell.row < 0 || cell.row >= entry.h || cell.col < 0 || cell.col >= entry.w ||
          !Number.isFinite(cell.px) || !Number.isFinite(cell.py) ||
          cell.px < 0 || cell.px >= entry.img.w || cell.py < 0 || cell.py >= entry.img.h) {
        throw new Error(`格子坐标无效：${remote}`);
      }
      positions.add(`${cell.row}:${cell.col}`);
    }
    if (positions.size !== entry.cells) throw new Error(`格子坐标重复：${remote}`);
  } else {
    const metadata = await sharp(bytes).metadata();
    if (metadata.format !== 'webp' || metadata.width !== entry.img.w || metadata.height !== entry.img.h) {
      throw new Error(`地图图片不匹配：${remote}`);
    }
    await sharp(bytes).raw().toBuffer();
  }
}

async function main() {
  const indexFile = path.join(destination, 'maps', '_index.json');
  const indexBytes = dry && fs.existsSync(indexFile) ? fs.readFileSync(indexFile) : await download(indexPath, indexFile);
  const index = JSON.parse(indexBytes.toString('utf8'));
  if (!Array.isArray(index.maps) || !index.maps.length) throw new Error('地图索引为空');
  const tasks = [];
  for (const entry of index.maps) {
    for (const remote of [entry.json, entry.webp]) tasks.push({ entry, remote });
    if (entry.stage === 'initial') {
      const stem = 'level-data/ws/spawn-maps/s' + entry.no.slice(1);
      for (const extension of ['json', 'webp']) tasks.push({ entry, remote: `${stem}.${extension}` });
    }
  }
  if (dry) {
    console.log(`${index.count} 区域 × ${index.stages.length} 阶段，另含计算器初始地图，共 ${tasks.length} 个资源；待下载 ${tasks.filter(task => !fs.existsSync(localPath(task.remote))).length}`);
    return;
  }
  fs.writeFileSync(indexFile, indexBytes);
  const sources = new Array(tasks.length);
  const queue = tasks.map((task, position) => ({ ...task, position }));
  let completed = 0, downloaded = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const task = queue.shift();
      const file = localPath(task.remote);
      let bytes;
      if (!force && fs.existsSync(file)) {
        bytes = fs.readFileSync(file);
        try { await validate(task.remote, bytes, task.entry); } catch { bytes = null; }
      }
      if (!bytes) {
        bytes = await download(task.remote, file);
        await validate(task.remote, bytes, task.entry);
        fs.writeFileSync(file, bytes);
        downloaded++;
      }
      sources[task.position] = {
        file: path.relative(destination, file).replace(/\\/g, '/'), url: new URL(task.remote, origin).href,
        map: task.entry.no, stage: task.entry.stage, levelId: task.entry.levelId,
        bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      };
      completed++;
      if (completed % 10 === 0 || completed === tasks.length) console.log(`地图素材 ${completed}/${tasks.length}`);
    }
  }));
  const manifest = {
    sourcePage: 'https://tunlab.cn/#/doc/level-act3-calculator', index: new URL(indexPath, origin).href,
    downloadedAt: new Date().toISOString(), maps: index.count, stages: index.stages,
    coordinateSystem: 'cellRows=site-bottom-up；图片像素 py 向下增加，渲染优先使用每格 px/py。',
    sources,
  };
  fs.writeFileSync(path.join(destination, 'sources.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`PASS ${sources.length / 2} 套地图（图片 + 坐标），下载 ${downloaded} 个文件，合计 ${(sources.reduce((sum, source) => sum + source.bytes, 0) / 1024 / 1024).toFixed(2)} MB`);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
