/**
 * 离线批量压缩 assets/ 图片素材（仅开发期运行，依赖 devDependencies 中的 sharp）。
 *
 * 策略：
 * - assets/maps/**\/*.webp：保持 .webp，最大宽 1440px（等比无放大），quality 80 / effort 6
 * - assets/operator-avatars/*.png、enemy-icons/*.png、equipment-icons/*.png：
 *   保持 .png，最大边 128×128（无放大），调色板量化 quality 82 / compressionLevel 9 / effort 9
 * - assets/app-icon.png、assets/covenant-icons/、maps/*.json：保持原样不处理
 * - 仅当重压后体积更小时覆盖；支持 --dry 预览对比
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const major = Number(String(process.versions.node || '0').split('.')[0]) || 0;
if (major < 20 && !process.env.AK_OPTIMIZE_REEXEC) {
  const electronExe = path.join(
    root,
    'node_modules',
    'electron',
    'dist',
    process.platform === 'win32' ? 'electron.exe' : 'electron',
  );
  if (fs.existsSync(electronExe)) {
    const r = spawnSync(electronExe, [__filename, ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', AK_OPTIMIZE_REEXEC: '1' },
    });
    process.exit(r.status ?? 1);
  }
}

const sharp = require('sharp');

const dryRun = process.argv.includes('--dry');
const assetsRoot = path.join(root, 'assets');

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function fmtMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function processCategory(label, files, transform) {
  let beforeBytes = 0;
  let afterBytes = 0;
  let changed = 0;
  let skipped = 0;
  const concurrency = 8;

  for (let i = 0; i < files.length; i += concurrency) {
    const batch = files.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (file) => {
        const orig = fs.readFileSync(file);
        beforeBytes += orig.length;
        const origMeta = await sharp(orig).metadata();
        if (!(origMeta.width > 0 && origMeta.height > 0)) {
          throw new Error(`源图片元数据异常: ${file}`);
        }

        const nextBuf = await transform(orig, origMeta);
        const nextMeta = await sharp(nextBuf).metadata();
        if (!(nextMeta.width > 0 && nextMeta.height > 0)) {
          throw new Error(`压缩后图片损坏: ${file}`);
        }
        const origRatio = origMeta.width / origMeta.height;
        const nextRatio = nextMeta.width / nextMeta.height;
        if (Math.abs(origRatio - nextRatio) / origRatio > 0.03) {
          throw new Error(`压缩后宽高比漂移过大: ${file} (${origMeta.width}x${origMeta.height} -> ${nextMeta.width}x${nextMeta.height})`);
        }

        if (nextBuf.length < orig.length) {
          afterBytes += nextBuf.length;
          changed++;
          if (!dryRun) {
            const tmp = `${file}.opt.tmp`;
            fs.writeFileSync(tmp, nextBuf);
            fs.renameSync(tmp, file);
          }
        } else {
          afterBytes += orig.length;
          skipped++;
        }
      }),
    );
  }

  const saved = beforeBytes - afterBytes;
  const pct = beforeBytes > 0 ? ((saved / beforeBytes) * 100).toFixed(1) : '0.0';
  console.log(
    `  ${label.padEnd(20)} ${String(files.length).padStart(4)} 张 | ${fmtMB(beforeBytes).padStart(9)} -> ${fmtMB(afterBytes).padStart(9)} | 节省 ${fmtMB(saved).padStart(8)} (${pct}%) [更新 ${changed}, 保留 ${skipped}]`,
  );
  return { count: files.length, beforeBytes, afterBytes, changed, skipped };
}

async function main() {
  const allBefore = walkFiles(assetsRoot);
  const totalAssetsBefore = allBefore.reduce((acc, f) => acc + fs.statSync(f).size, 0);

  const mapWebps = walkFiles(path.join(assetsRoot, 'maps')).filter((f) => f.toLowerCase().endsWith('.webp'));
  const avatarPngs = walkFiles(path.join(assetsRoot, 'operator-avatars')).filter((f) => f.toLowerCase().endsWith('.png'));
  const enemyPngs = walkFiles(path.join(assetsRoot, 'enemy-icons')).filter((f) => f.toLowerCase().endsWith('.png'));
  const equipPngs = walkFiles(path.join(assetsRoot, 'equipment-icons')).filter((f) => f.toLowerCase().endsWith('.png'));

  console.log(`素材离线优化${dryRun ? '（--dry 预览，不修改文件）' : ''}：`);

  const rMaps = await processCategory('maps (*.webp)', mapWebps, (buf) =>
    sharp(buf)
      .resize({ width: 1440, withoutEnlargement: true })
      .webp({ quality: 80, effort: 6 })
      .toBuffer(),
  );

  const pngTransform = (buf) =>
    sharp(buf)
      .resize({ width: 128, height: 128, fit: 'inside', withoutEnlargement: true })
      .png({ palette: true, quality: 82, compressionLevel: 9, effort: 9 })
      .toBuffer();

  const rAvatars = await processCategory('operator-avatars', avatarPngs, pngTransform);
  const rEnemies = await processCategory('enemy-icons', enemyPngs, pngTransform);
  const rEquips = await processCategory('equipment-icons', equipPngs, pngTransform);

  const processedBefore = rMaps.beforeBytes + rAvatars.beforeBytes + rEnemies.beforeBytes + rEquips.beforeBytes;
  const processedAfter = rMaps.afterBytes + rAvatars.afterBytes + rEnemies.afterBytes + rEquips.afterBytes;
  const untouchedBytes = totalAssetsBefore - processedBefore;
  const totalAssetsAfter = untouchedBytes + processedAfter;

  console.log('--------------------------------------------------------------------------------');
  console.log(
    `  assets/ 总计 (${allBefore.length} 文件): ${fmtMB(totalAssetsBefore)} -> ${fmtMB(totalAssetsAfter)}（节省 ${fmtMB(totalAssetsBefore - totalAssetsAfter)}，-${(((totalAssetsBefore - totalAssetsAfter) / totalAssetsBefore) * 100).toFixed(1)}%）`,
  );

  if (!dryRun) {
    const allAfter = walkFiles(assetsRoot);
    if (allAfter.length !== allBefore.length) {
      throw new Error(`文件数不一致：压缩前 ${allBefore.length}，压缩后 ${allAfter.length}`);
    }
    const actualBytes = allAfter.reduce((acc, f) => acc + fs.statSync(f).size, 0);
    console.log(`  校验通过：文件数 ${allAfter.length} 不变，实际磁盘体积 ${fmtMB(actualBytes)}`);
  }
}

main().catch((err) => {
  console.error('素材优化失败:', err);
  process.exit(1);
});
