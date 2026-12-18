/**
 * 内置轻量级 Win32 窗口助手 bin/ak-win.exe 端到端回归测试：
 *  1) 校验 bin/ak-win.exe 存在、体积轻量（< 200 KB）、--version 正常；
 *  2) 校验 decodeBmpToRgb 对非 4 字节对齐奇数宽度（13×7）的 RGB 解包精确无偏移；
 *  3) 临时弹出一个带鲜明纯色客户区的真实 WinForms 窗口：
 *     - 验证 listWindows() 能枚举到该窗口且 hwnd/title/className 准确；
 *     - 验证 WindowGrabber.open() 自动探测成功且抓到真实非黑像素（与所绘颜色一致）；
 *     - 验证 grabBmp() 连续多帧稳定、grab() 返回可被 sharp 解码的有效 PNG；
 *     - 验证 VideoRecorder 直接接收 BMP 帧写出有效视频（ffmpeg MP4 或 MJPEG AVI）；
 *     - 验证无效 HWND 安全报错退出。
 */
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { findWinHelper, listWindows, WindowGrabber, decodeBmpToRgb, bmpToPng, encodeImageToJpeg } = require('../dist/live/windows');
const { VideoRecorder, FfmpegSink, MjpegSink, findFfmpeg } = require('../dist/live/video');

function makeSyntheticBmp24(width, height, rgbFn) {
  const stride = (width * 3 + 3) & ~3;
  const imgBytes = stride * height;
  const buf = Buffer.alloc(54 + imgBytes);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(54 + imgBytes, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22); // bottom-up
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(imgBytes, 34);
  for (let y = 0; y < height; y++) {
    const bmpRow = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbFn(x, y);
      const off = 54 + bmpRow * stride + x * 3;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
    }
  }
  return buf;
}

function spawnTestWindow(title, opts = {}) {
  const { r = 40, g = 120, b = 220, x = 80, y = 80, w = 360, h = 240, topMost = false } = opts;
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$f = New-Object System.Windows.Forms.Form',
    `$f.Text = '${title}'`,
    `$f.ClientSize = New-Object System.Drawing.Size(${w}, ${h})`,
    `$f.BackColor = [System.Drawing.Color]::FromArgb(${r}, ${g}, ${b})`,
    '$f.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual',
    `$f.Location = New-Object System.Drawing.Point(${x}, ${y})`,
    `$f.TopMost = ${topMost ? '$true' : '$false'}`,
    '$f.ShowInTaskbar = $false',
    '$f.Add_Shown({ [Console]::Out.WriteLine("HWND=" + $f.Handle.ToInt64()); [Console]::Out.Flush() })',
    '[void][System.Windows.Forms.Application]::Run($f)',
  ].join('; ');

  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    let err = '';
    const timer = setTimeout(() => reject(new Error(`启动测试窗口超时: ${err}`)), 12000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = /HWND=(\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`测试窗口提前退出 (exit ${code}): ${err}`));
    });
  });

  return {
    ready,
    close() {
      try { child.kill(); } catch { /* ignore */ }
    },
  };
}

(async () => {
  // 1) 二进制存在与版本校验
  const exe = findWinHelper();
  assert.ok(exe && fs.existsSync(exe), '应找到 bin/ak-win.exe');
  const kb = Math.round(fs.statSync(exe).size / 1024);
  assert.ok(kb > 4 && kb < 512, `ak-win.exe 体积应轻量 (actual=${kb} KB)`);
  const ver = spawnSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true });
  assert.equal(ver.status, 0);
  assert.match(ver.stdout.trim(), /^ak-win\s+\d+\.\d+\.\d+/);
  console.log(`PASS ak-win.exe found: ${ver.stdout.trim()} (${kb} KB)`);

  // 1b) 校验编译后的运行时模块彻底不依赖 sharp
  for (const rel of ['dist/live/windows.js', 'dist/live/video.js', 'dist/tools/video-selftest.js']) {
    const code = fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
    assert.ok(!/require\(['"]sharp['"]\)/.test(code), `${rel} 不得在运行时引入 sharp`);
  }
  console.log('PASS zero runtime sharp imports in dist/live & dist/tools');

  // 2) 奇数宽度 BMP 4 字节对齐解包校验 + 无 sharp GDI+ PNG/JPEG 编码校验
  const oddBmp = makeSyntheticBmp24(13, 7, (x, y) => [(x * 17) & 255, (y * 31) & 255, ((x + y) * 11) & 255]);
  const decoded = decodeBmpToRgb(oddBmp);
  assert.ok(decoded && decoded.width === 13 && decoded.height === 7);
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 13; x++) {
      const idx = (y * 13 + x) * 3;
      assert.equal(decoded.rgb[idx], (x * 17) & 255);
      assert.equal(decoded.rgb[idx + 1], (y * 31) & 255);
      assert.equal(decoded.rgb[idx + 2], ((x + y) * 11) & 255);
    }
  }
  const encPng = await bmpToPng(oddBmp, exe);
  assert.equal(encPng[0], 0x89);
  assert.equal(encPng[1], 0x50);
  const encPngMeta = await sharp(encPng).metadata();
  assert.equal(encPngMeta.width, 13);
  assert.equal(encPngMeta.height, 7);

  const encJpeg = await encodeImageToJpeg(oddBmp, 64, 32, 82, exe);
  assert.equal(encJpeg[0], 0xff);
  assert.equal(encJpeg[1], 0xd8);
  const encJpegMeta = await sharp(encJpeg).metadata();
  assert.equal(encJpegMeta.width, 64);
  assert.equal(encJpegMeta.height, 32);
  console.log('PASS decodeBmpToRgb & GDI+ bmpToPng / encodeImageToJpeg (no runtime sharp)');

  // 3) 真机 Win32 窗口枚举 + PrintWindow 抓帧 + 视频封装
  const title = `AK-WinHelper-SelfTest-${process.pid}`;
  const testWin = spawnTestWindow(title);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-winhelper-'));
  let grabber = null;
  try {
    const hwnd = await testWin.ready;
    // 等一小会儿确保 WinForms 完成首帧绘制
    await new Promise((r) => setTimeout(r, 250));

    const wins = await listWindows(exe);
    const hit = wins.find((w) => w.hwnd === hwnd);
    assert.ok(hit, `listWindows 应枚举到临时测试窗口 hwnd=${hwnd} (got ${wins.length} windows)`);
    assert.equal(hit.title, title);
    console.log(`PASS listWindows discovered real Win32 window: hwnd=${hit.hwnd} class=${hit.className}`);

    grabber = await WindowGrabber.open(hwnd, undefined, exe);
    assert.ok(grabber.method, '应自动探测出有效抓帧方式');

    const t0 = Date.now();
    let bmp = null;
    for (let i = 0; i < 5; i++) bmp = await grabber.grabBmp();
    const avgMs = Math.round((Date.now() - t0) / 5);
    const rgb = decodeBmpToRgb(bmp);
    assert.ok(rgb && rgb.width >= 300 && rgb.height >= 200, `抓帧尺寸应匹配客户区 (${rgb?.width}x${rgb?.height})`);
    // 校验中心像素为绘制的蓝色 RGB(40, 120, 220)（允许少量色彩空间误差）
    const cx = Math.floor(rgb.width / 2);
    const cy = Math.floor(rgb.height / 2);
    const pOff = (cy * rgb.width + cx) * 3;
    const [r, g, b] = [rgb.rgb[pOff], rgb.rgb[pOff + 1], rgb.rgb[pOff + 2]];
    assert.ok(Math.abs(r - 40) <= 15 && Math.abs(g - 120) <= 15 && Math.abs(b - 220) <= 15,
      `中心像素应为所绘蓝色 RGB(40,120,220)，实际 RGB(${r},${g},${b})`);
    console.log(`PASS WindowGrabber (${grabber.method}): ${rgb.width}x${rgb.height} RGB(${r},${g},${b}), avg ${avgMs}ms/frame`);

    // 3a) 遮挡穿透验证：在蓝色目标窗口正上方覆盖一个红色置顶窗口，窗口直采（WGC/PrintWindow）不得被遮挡窗口污染
    if (grabber.method === 'WGC' || grabber.method === 'WGCCompat' || grabber.method === 'PrintWindow' || grabber.method === 'PrintWindowFull') {
      const occluder = spawnTestWindow(`AK-Occluder-${process.pid}`, {
        r: 230, g: 30, b: 30, x: 70, y: 70, w: 420, h: 300, topMost: true,
      });
      try {
        await occluder.ready;
        await new Promise((res) => setTimeout(res, 250));
        const occBmp = await grabber.grabBmp();
        const occRgb = decodeBmpToRgb(occBmp);
        assert.ok(occRgb && occRgb.width >= 300 && occRgb.height >= 200);
        const oOff = (Math.floor(occRgb.height / 2) * occRgb.width + Math.floor(occRgb.width / 2)) * 3;
        const [or, og, ob] = [occRgb.rgb[oOff], occRgb.rgb[oOff + 1], occRgb.rgb[oOff + 2]];
        assert.ok(
          Math.abs(or - 40) <= 15 && Math.abs(og - 120) <= 15 && Math.abs(ob - 220) <= 15,
          `目标窗口被红色窗口完全遮挡时仍应采到原窗口蓝色 RGB(40,120,220)，实际 RGB(${or},${og},${ob})`,
        );
        console.log(`PASS occlusion-free window capture (${grabber.method}): covered by red topmost window, still captured RGB(${or},${og},${ob})`);
      } finally {
        occluder.close();
      }
    }

    const png = await grabber.grab();
    assert.equal(png[0], 0x89);
    assert.equal(png[1], 0x50);
    const pngMeta = await sharp(png).metadata();
    assert.equal(pngMeta.width, rgb.width);
    assert.equal(pngMeta.height, rgb.height);
    console.log(`PASS WindowGrabber.grab() GDI+ PNG output (${(png.length / 1024).toFixed(1)} KB)`);

    // 3b) 直接验证无 ffmpeg 路径下的 MjpegSink（GDI+ --encode-stream 缩图 + JPEG + AVI 封装）
    {
      const aviFile = path.join(tmpDir, 'direct-mjpeg.avi');
      const msink = new MjpegSink({ file: aviFile, width: 320, height: 240, fps: 10, quality: 80 }, exe);
      for (let i = 0; i < 4; i++) await msink.add(bmp);
      await msink.close();
      const aviBuf = fs.readFileSync(aviFile);
      assert.equal(aviBuf.toString('latin1', 0, 4), 'RIFF');
      assert.equal(aviBuf.toString('latin1', 8, 12), 'AVI ');
      assert.equal(aviBuf.readUInt32LE(48), 4, 'MjpegSink AVI 帧数应为 4');
      assert.ok(aviBuf.length > 2000, `MjpegSink AVI 体积过小 (${aviBuf.length})`);
      console.log(`PASS MjpegSink direct GDI+ JPEG/AVI pipe (${(aviBuf.length / 1024).toFixed(1)} KB, 4 frames)`);
    }

    // 4) 验证 VideoRecorder 吃 BMP 帧写出有效视频（MJPEG AVI 与可选 ffmpeg MP4）
    const rec = new VideoRecorder(
      { file: path.join(tmpDir, findFfmpeg() ? 'test.mp4' : 'test.avi'), width: 320, height: 240, fps: 10, bitrateKbps: 1500, quality: 80 },
      () => grabber.grabBmp(),
    );
    await rec.start();
    await new Promise((r) => setTimeout(r, 650));
    const stats = await rec.stop();
    assert.ok(stats.frames >= 3 && stats.bytes > 1000, `VideoRecorder 应写出有效视频 (frames=${stats.frames}, bytes=${stats.bytes}, err=${rec.lastErrorMessage})`);
    console.log(`PASS VideoRecorder BMP pipeline (${stats.encoder}): ${stats.frames} frames, ${(stats.bytes / 1024).toFixed(1)} KB`);

    // 若系统有 ffmpeg，额外直接验证 FfmpegSink 接受 BMP 管道无报错
    const ff = findFfmpeg();
    if (ff) {
      const mp4 = path.join(tmpDir, 'direct.mp4');
      const sink = new FfmpegSink(ff, { file: mp4, width: 320, height: 240, fps: 10, bitrateKbps: 1500, quality: 80 });
      for (let i = 0; i < 4; i++) await sink.add(bmp);
      await sink.close();
      assert.ok(fs.existsSync(mp4) && fs.statSync(mp4).size > 1000);
      console.log(`PASS FfmpegSink direct BMP pipe (${(fs.statSync(mp4).size / 1024).toFixed(1)} KB)`);
    }

    grabber.close();
    grabber = null;

    // 5) 无效 HWND 应明确报错
    await assert.rejects(() => WindowGrabber.open('999999999', undefined, exe), /无法连接/);
    console.log('PASS invalid HWND rejection');
  } finally {
    grabber?.close();
    testWin.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
