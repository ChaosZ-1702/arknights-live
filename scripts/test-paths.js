/** 路径解析（开发态 vs 打包态 userData / extraResources / 外部 Stronghold-Protocol）回归测试。 */
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveAppPaths } = require('../dist/main/paths');

// 1) 开发态默认路径：records/exports 在仓库根，runtimeRoot 为仓库根
{
  const existing = new Set([path.resolve('X:/work/arknights/Stronghold-Protocol/server/data.js')]);
  const p = resolveAppPaths({
    isPackaged: false,
    appRoot: 'X:/work/arknights-live',
    userDataDir: 'C:/Users/demo/AppData/Roaming/arknights-live',
    env: {},
    existsSync: (f) => existing.has(path.resolve(f)),
  });
  assert.equal(p.runtimeRoot, path.resolve('X:/work/arknights-live'));
  assert.equal(p.assetsDir, path.resolve('X:/work/arknights-live/assets'));
  assert.equal(p.recordsDir, path.resolve('X:/work/arknights-live/records'));
  assert.equal(p.exportsDir, path.resolve('X:/work/arknights-live/exports'));
  assert.equal(p.liveCaptureScript, path.resolve('X:/work/arknights-live/scripts/live-capture.ps1'));
  assert.equal(p.capturerExe, path.resolve('X:/work/arknights-live/bin/ak-cap.exe'));
  assert.equal(p.simWorkerHostScript, path.resolve('X:/work/arknights-live/scripts/sim-worker-host.mjs'));
  assert.equal(p.spRoot, path.resolve('X:/work/arknights/Stronghold-Protocol'));
}

// 2) 打包态默认路径：只读在 resources/app（asar: false），素材/脚本/推演核心在 resourcesPath，可写数据全落 userData
{
  const existing = new Set([path.resolve('C:/Apps/arknights-live/resources/vendor/stronghold-sim/server/data.js')]);
  const p = resolveAppPaths({
    isPackaged: true,
    appRoot: 'C:/Apps/arknights-live/resources/app',
    resourcesPath: 'C:/Apps/arknights-live/resources',
    exeDir: 'C:/Apps/arknights-live',
    userDataDir: 'C:/Users/demo/AppData/Roaming/arknights-live',
    env: {},
    existsSync: (f) => existing.has(path.resolve(f)),
  });
  assert.equal(p.dataDir, path.resolve('C:/Apps/arknights-live/resources/app/data'));
  assert.equal(p.rendererDir, path.resolve('C:/Apps/arknights-live/resources/app/renderer'));
  assert.equal(p.runtimeRoot, path.resolve('C:/Apps/arknights-live/resources'));
  assert.equal(p.assetsDir, path.resolve('C:/Apps/arknights-live/resources/assets'));
  assert.equal(p.liveCaptureScript, path.resolve('C:/Apps/arknights-live/resources/scripts/live-capture.ps1'));
  assert.equal(p.capturerExe, path.resolve('C:/Apps/arknights-live/resources/bin/ak-cap.exe'));
  assert.equal(p.watchWindowScript, path.resolve('C:/Apps/arknights-live/resources/scripts/watch-window.ps1'));
  assert.equal(p.simWorkerHostScript, path.resolve('C:/Apps/arknights-live/resources/scripts/sim-worker-host.mjs'));
  assert.equal(p.recordsDir, path.resolve('C:/Users/demo/AppData/Roaming/arknights-live/records'));
  assert.equal(p.exportsDir, path.resolve('C:/Users/demo/AppData/Roaming/arknights-live/exports'));
  assert.equal(p.selftestDir, path.resolve('C:/Users/demo/AppData/Roaming/arknights-live/selftest'));
  assert.equal(p.spRoot, path.resolve('C:/Apps/arknights-live/resources/vendor/stronghold-sim'));
}

// 2b) 打包态外部目录优先覆盖内置推演核心
{
  const existing = new Set([
    path.resolve('C:/Apps/arknights-live/Stronghold-Protocol/server/data.js'),
    path.resolve('C:/Apps/arknights-live/resources/vendor/stronghold-sim/server/data.js'),
  ]);
  const p = resolveAppPaths({
    isPackaged: true,
    appRoot: 'C:/Apps/arknights-live/resources/app.asar',
    resourcesPath: 'C:/Apps/arknights-live/resources',
    exeDir: 'C:/Apps/arknights-live',
    userDataDir: 'C:/Users/demo/AppData/Roaming/arknights-live',
    env: {},
    existsSync: (f) => existing.has(path.resolve(f)),
  });
  assert.equal(p.spRoot, path.resolve('C:/Apps/arknights-live/Stronghold-Protocol'));
}

// 3) 环境变量覆盖与缺失 Stronghold-Protocol 优雅降级
{
  const p = resolveAppPaths({
    isPackaged: true,
    appRoot: 'C:/Apps/arknights-live/resources/app.asar',
    resourcesPath: 'C:/Apps/arknights-live/resources',
    exeDir: 'C:/Apps/arknights-live',
    userDataDir: 'C:/Users/demo/AppData/Roaming/arknights-live',
    env: {
      AK_DATA_DIR: 'E:/MyData',
    },
    existsSync: () => false,
  });
  assert.equal(p.recordsDir, path.resolve('E:/MyData/records'));
  assert.equal(p.exportsDir, path.resolve('E:/MyData/exports'));
  assert.equal(p.spRoot, '');
}

console.log('PASS app path resolution (dev, packaged asar+resourcesPath+userData, env overrides, SP discovery)');
