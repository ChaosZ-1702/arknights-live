/**
 * 通用 Electron Node 24 (ELECTRON_RUN_AS_NODE=1) 启动器：
 * 用法：node scripts/run-node22.js <script.mjs> [args...]
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const [targetRel, ...args] = process.argv.slice(2);
if (!targetRel) {
  console.error('用法：node scripts/run-node22.js <script.mjs> [args...]');
  process.exit(1);
}
const script = path.resolve(root, targetRel);
const major = Number(String(process.versions.node || '0').split('.')[0]) || 0;

let bin = process.execPath;
const env = { ...process.env };
if (major < 22) {
  const electronExe = path.join(root, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  if (!fs.existsSync(electronExe)) {
    console.error(`需要 Node >= 22，且未找到内置 Electron：${electronExe}`);
    process.exit(1);
  }
  bin = electronExe;
  env.ELECTRON_RUN_AS_NODE = '1';
}

const r = spawnSync(bin, [script, ...args], { stdio: 'inherit', env, cwd: process.cwd() });
process.exit(r.status ?? 1);
