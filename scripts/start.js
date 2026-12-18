/**
 * 启动 Electron 侧栏。
 *
 * 存在的理由：部分终端或宿主环境会注入 `ELECTRON_RUN_AS_NODE=1`，导致 Electron 退化成纯 Node
 * 直接退出（不打开窗口）。剥离该变量在 PowerShell 下没有 `env -u`，
 * 因此统一由 Node 构造干净环境后再 spawn，在 pwsh / cmd / git bash 下行为一致。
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
 * 优先直接定位 `node_modules/electron/dist` 下的可执行文件，避免 `require('electron')`
 * 在某些受限网络或异常 `path.txt` 环境下触发意外下载，找不到时再退回 `require('electron')`。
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
