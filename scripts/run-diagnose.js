/**
 * 自动以 Electron 内置 Node 24（ELECTRON_RUN_AS_NODE=1）启动 scripts/diagnose-sim.mjs，
 * 避免系统 PATH 中 Node < 22 无法直接运行 Stronghold-Protocol ESM 模块。
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const script = path.join(__dirname, 'diagnose-sim.mjs');
const args = process.argv.slice(2);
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
