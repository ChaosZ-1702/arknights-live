/**
 * 启动 Electron 侧栏。
 *
 * 存在的理由：这台机器的环境里设置了 `ELECTRON_RUN_AS_NODE=1`，Electron 会退化成纯 Node
 * 直接退出（窗口都不开）。剥掉这个变量需要 `env -u`，而 PowerShell 没有 `env`。
 * 所以这里用 Node 起一个干净环境再 spawn，任何终端（pwsh / cmd / git bash）都一样。
 *
 * 用法：node scripts/start.js [electron 参数...]
 *   例：node scripts/start.js --shot shots/x.png --at 905 --steps 4
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

/**
 * 找 electron.exe。
 * 直接 `require('electron')` 在 path.txt 带换行、或 dist 缺文件时会去联网重下（这里网络不通），
 * 所以自己按目录找，找不到再退回 require。
 */
function findElectron() {
  const dist = path.join(root, 'node_modules', 'electron', 'dist');
  const name = process.platform === 'win32' ? 'electron.exe' : 'electron';
  const exe = path.join(dist, name);
  if (fs.existsSync(exe)) return exe;
  return require('electron'); // eslint-disable-line global-require
}

const electronPath = findElectron();

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_NO_ATTACH_CONSOLE;

const child = spawn(electronPath, [root, ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
child.on('error', (err) => {
  console.error('启动 Electron 失败:', err.message);
  process.exit(1);
});
