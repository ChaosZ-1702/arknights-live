/**
 * 编译内置轻量级 Windows 窗口枚举与抓帧工具（native/ak-win/ak-win.c -> bin/ak-win.exe）。
 *
 * 替代 88.7 MB 的 @maaxyz/maa-node 与运行时 sharp：仅依赖 Windows 系统库（user32/gdi32/dwmapi/ole32 + 动态 gdiplus.dll），
 * 零外部 DLL，产物体积 ~30-45 KB。若产物已比源码新则跳过编译（可传 --force 强制重编）。
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'native', 'ak-win', 'ak-win.c');
const outDir = path.join(root, 'bin');
const out = path.join(outDir, 'ak-win.exe');
const force = process.argv.includes('--force');

if (process.platform !== 'win32') {
  console.log('skip ak-win build on non-Windows platform');
  process.exit(0);
}

if (!force && fs.existsSync(out)) {
  const srcMtime = fs.statSync(src).mtimeMs;
  const outMtime = fs.statSync(out).mtimeMs;
  if (outMtime >= srcMtime && fs.statSync(out).size > 4096) {
    console.log(`ak-win.exe is up to date (${Math.round(fs.statSync(out).size / 1024)} KB)`);
    process.exit(0);
  }
}

fs.mkdirSync(outDir, { recursive: true });

function which(cmd) {
  const r = spawnSync('where', [cmd], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
}

const gcc = process.env.AK_CC || which('gcc');
if (gcc) {
  const args = [
    '-O2', '-Wall', '-Wextra', '-std=c11',
    '-static', '-s',
    '-o', out,
    src,
    '-luser32', '-lgdi32', '-ldwmapi', '-lole32',
  ];
  const r = spawnSync(gcc, args, { stdio: 'inherit' });
  if (r.status === 0) {
    console.log(`Built ${out} (${Math.round(fs.statSync(out).size / 1024)} KB) via ${gcc}`);
    process.exit(0);
  }
  process.exit(r.status ?? 1);
}

const cl = which('cl');
if (cl) {
  const args = ['/nologo', '/O2', '/W4', '/MT', src, `/Fe:${out}`, 'user32.lib', 'gdi32.lib', 'dwmapi.lib', 'ole32.lib'];
  const r = spawnSync(cl, args, { cwd: outDir, stdio: 'inherit' });
  if (r.status === 0) {
    try { fs.rmSync(path.join(outDir, 'ak-win.obj'), { force: true }); } catch {}
    console.log(`Built ${out} (${Math.round(fs.statSync(out).size / 1024)} KB) via MSVC cl`);
    process.exit(0);
  }
  process.exit(r.status ?? 1);
}

if (fs.existsSync(out)) {
  console.warn('No C compiler found; reusing existing bin/ak-win.exe');
  process.exit(0);
}

console.error('未找到 C 编译器（gcc / cl），无法编译 native/ak-win/ak-win.c');
process.exit(1);
