/**
 * 编译内置轻量级 Npcap 抓包器（native/ak-cap/ak-cap.c -> bin/ak-cap.exe）。
 *
 * 优先使用 MinGW-w64 gcc（静态链接，零外部 DLL 依赖，产物体积 ~100 KB）；
 * 其次尝试 clang 或 MSVC cl。若产物已比源码新则跳过编译（可传 --force 强制重编）。
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = path.join(root, 'native', 'ak-cap', 'ak-cap.c');
const outDir = path.join(root, 'bin');
const out = path.join(outDir, 'ak-cap.exe');
const force = process.argv.includes('--force');

if (process.platform !== 'win32') {
  console.log('skip ak-cap build on non-Windows platform');
  process.exit(0);
}

if (!force && fs.existsSync(out)) {
  const srcMtime = fs.statSync(src).mtimeMs;
  const outMtime = fs.statSync(out).mtimeMs;
  if (outMtime >= srcMtime && fs.statSync(out).size > 4096) {
    console.log(`ak-cap.exe is up to date (${Math.round(fs.statSync(out).size / 1024)} KB)`);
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
    '-liphlpapi', '-lws2_32', '-lshell32',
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
  const args = ['/nologo', '/O2', '/W4', '/MT', src, `/Fe:${out}`, 'iphlpapi.lib', 'ws2_32.lib', 'shell32.lib'];
  const r = spawnSync(cl, args, { cwd: outDir, stdio: 'inherit' });
  if (r.status === 0) {
    try { fs.rmSync(path.join(outDir, 'ak-cap.obj'), { force: true }); } catch {}
    console.log(`Built ${out} (${Math.round(fs.statSync(out).size / 1024)} KB) via MSVC cl`);
    process.exit(0);
  }
  process.exit(r.status ?? 1);
}

if (fs.existsSync(out)) {
  console.warn('No C compiler found; reusing existing bin/ak-cap.exe');
  process.exit(0);
}

console.error('未找到 C 编译器（gcc / cl），无法编译 native/ak-cap/ak-cap.c');
process.exit(1);
