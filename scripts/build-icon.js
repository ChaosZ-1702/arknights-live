/**
 * 生成 Arknights Live 专属应用图标：
 *  - assets/app-icon.png  （256×256，供 BrowserWindow 运行时任务栏/标题栏图标使用）
 *  - build/icon.ico       （16/24/32/48/64/128/256 多尺寸 Windows ICO，供 electron-builder 嵌入 exe 与安装包）
 *
 * 视觉风格与侧栏 .brand .logo 保持一致：深曜石底色 + 暖金战术菱形棋盘徽章 + 右上角实时脉冲点。
 * 纯矢量几何路径绘制（不依赖系统字体），在 16px 小尺寸下同样锐利清晰。
 */
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const ROOT = path.resolve(__dirname, '..');
const OUT_PNG = path.join(ROOT, 'assets', 'app-icon.png');
const OUT_ICO = path.join(ROOT, 'build', 'icon.ico');

const SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#2c2a26"/>
      <stop offset="55%" stop-color="#1f1e1b"/>
      <stop offset="100%" stop-color="#141311"/>
    </linearGradient>
    <linearGradient id="gold" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#fae9be"/>
      <stop offset="50%" stop-color="#dfb86e"/>
      <stop offset="100%" stop-color="#b8893c"/>
    </linearGradient>
    <linearGradient id="goldSoft" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#f6e4b8" stop-opacity="0.32"/>
      <stop offset="100%" stop-color="#b8893c" stop-opacity="0.06"/>
    </linearGradient>
    <radialGradient id="pulse" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#60a5fa"/>
      <stop offset="65%" stop-color="#2563eb"/>
      <stop offset="100%" stop-color="#1d4ed8"/>
    </radialGradient>
  </defs>

  <!-- 外框：圆角曜石战术底板 -->
  <rect x="20" y="20" width="472" height="472" rx="108" fill="url(#bg)"/>
  <rect x="30" y="30" width="452" height="452" rx="98" fill="none" stroke="url(#gold)" stroke-width="10" stroke-opacity="0.72"/>

  <!-- 角落战术刻度线 -->
  <path d="M 76 122 L 76 84 Q 76 76 84 76 L 122 76" fill="none" stroke="#f4e7c3" stroke-width="8" stroke-linecap="round" opacity="0.55"/>
  <path d="M 390 436 L 428 436 Q 436 436 436 428 L 436 390" fill="none" stroke="#f4e7c3" stroke-width="8" stroke-linecap="round" opacity="0.55"/>
  <path d="M 76 390 L 76 428 Q 76 436 84 436 L 122 436" fill="none" stroke="#f4e7c3" stroke-width="8" stroke-linecap="round" opacity="0.35"/>

  <!-- 主徽章：卫戍六边形/菱形堡垒外框 -->
  <polygon points="256,82 414,256 256,430 98,256" fill="url(#goldSoft)" stroke="url(#gold)" stroke-width="18" stroke-linejoin="round"/>

  <!-- 内层战术棋盘格（2×2 精炼棋格，小尺寸高辨识度） -->
  <g fill="url(#gold)">
    <!-- 中心四象限方格 -->
    <rect x="190" y="190" width="56" height="56" rx="10"/>
    <rect x="266" y="190" width="56" height="56" rx="10" opacity="0.58"/>
    <rect x="190" y="266" width="56" height="56" rx="10" opacity="0.58"/>
    <rect x="266" y="266" width="56" height="56" rx="10"/>
  </g>

  <!-- 棋盘中心朝向三角（呼应干员朝向橙色标记） -->
  <polygon points="256,216 286,256 256,296 226,256" fill="#201e1b"/>
  <polygon points="246,236 278,256 246,276" fill="#ff8a2b"/>

  <!-- 右上角实时监听蓝点（Live 标识） -->
  <circle cx="402" cy="110" r="40" fill="#1b1a17"/>
  <circle cx="402" cy="110" r="28" fill="url(#pulse)"/>
  <circle cx="394" cy="102" r="7" fill="#dbeafe" opacity="0.85"/>
</svg>`;

/** 将多尺寸 PNG 缓冲区封装为标准 Windows ICO 文件（支持 Vista+/Win10/Win11 PNG-in-ICO）。 */
function encodeIco(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);     // reserved
  header.writeUInt16LE(1, 2);     // type = 1 (ICO)
  header.writeUInt16LE(count, 4); // image count

  const dir = Buffer.alloc(count * 16);
  let offset = 6 + count * 16;

  for (let i = 0; i < count; i++) {
    const { size, data } = pngEntries[i];
    const base = i * 16;
    dir[base] = size >= 256 ? 0 : size;
    dir[base + 1] = size >= 256 ? 0 : size;
    dir[base + 2] = 0; // color palette
    dir[base + 3] = 0; // reserved
    dir.writeUInt16LE(1, base + 4);  // color planes
    dir.writeUInt16LE(32, base + 6); // bits per pixel
    dir.writeUInt32LE(data.length, base + 8);
    dir.writeUInt32LE(offset, base + 12);
    offset += data.length;
  }

  return Buffer.concat([header, dir, ...pngEntries.map((e) => e.data)]);
}

(async () => {
  const svgBuf = Buffer.from(SVG, 'utf8');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const entries = [];
  for (const size of sizes) {
    const data = await sharp(svgBuf, { density: 300 })
      .resize(size, size, { kernel: sharp.kernel.lanczos3 })
      .png({ compressionLevel: 9 })
      .toBuffer();
    entries.push({ size, data });
  }

  fs.mkdirSync(path.dirname(OUT_PNG), { recursive: true });
  fs.mkdirSync(path.dirname(OUT_ICO), { recursive: true });

  const png256 = entries.find((e) => e.size === 256).data;
  fs.writeFileSync(OUT_PNG, png256);
  const icoBuf = encodeIco(entries);
  fs.writeFileSync(OUT_ICO, icoBuf);

  console.log(`Generated ${path.relative(ROOT, OUT_PNG)} (${(png256.length / 1024).toFixed(1)} KB)`);
  console.log(`Generated ${path.relative(ROOT, OUT_ICO)} (${(icoBuf.length / 1024).toFixed(1)} KB, ${sizes.join('/')}px)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
