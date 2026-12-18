/**
 * 统一解析开发态与打包态（resources/app + resources/assets + extraResources + userData）的路径。
 *
 * 约定：
 * - 核心代码与数据（dist / renderer / data）：位于 appRoot（打包后为 resources/app）
 * - 静态图片素材（assets）：开发态在仓库根目录；打包态独立置于 resources/assets（便于增量补丁更新）
 * - 外部进程需要直接执行的脚本与工具（scripts / bin）：
 *   开发态在 appRoot；打包态由 electron-builder 放到 process.resourcesPath
 * - 可写数据（records / exports / selftest）：
 *   打包态默认落入 app.getPath('userData')（可用 AK_DATA_DIR / AK_RECORDS_DIR 覆盖）；
 *   开发态 records/exports 保留在仓库根目录便于本地开发。
 * - 战斗推演核心引擎（vendor/stronghold-sim）：已内置精简无头子集（打包后在 process.resourcesPath/vendor/stronghold-sim），
 *   同时保留通过 SP_ROOT 或应用旁 Stronghold-Protocol 目录进行外部覆盖的能力。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ResolveAppPathsInput {
  isPackaged: boolean;
  appRoot: string;
  resourcesPath?: string;
  userDataDir: string;
  exeDir?: string;
  env?: NodeJS.ProcessEnv;
  configuredSpRoot?: string;
  existsSync?: (p: string) => boolean;
}

export interface AppPaths {
  isPackaged: boolean;
  appRoot: string;
  runtimeRoot: string;
  assetsDir: string;
  dataDir: string;
  rendererDir: string;
  uiDir: string;
  scriptsDir: string;
  liveCaptureScript: string;
  watchWindowScript: string;
  simWorkerHostScript: string;
  capturerExe: string;
  winHelperExe: string;
  writableRoot: string;
  recordsDir: string;
  exportsDir: string;
  selftestDir: string;
  spRoot: string;
}

function trimEnv(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : '';
}

export function findStrongholdProtocolRoot(opts: {
  appRoot: string;
  runtimeRoot?: string;
  userDataDir: string;
  exeDir?: string;
  env?: NodeJS.ProcessEnv;
  configuredSpRoot?: string;
  existsSync?: (p: string) => boolean;
}): string {
  const env = opts.env ?? process.env;
  const exists = opts.existsSync ?? fs.existsSync;
  const envSp = trimEnv(env, 'SP_ROOT');
  const candidates: string[] = [];
  const push = (p?: string): void => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  // 1) 显式环境变量 / 用户配置
  push(envSp);
  push(opts.configuredSpRoot?.trim());
  // 2) 外部自定义覆盖（可执行文件旁或用户数据目录）
  if (opts.exeDir) {
    push(path.join(opts.exeDir, 'Stronghold-Protocol'));
    push(path.resolve(opts.exeDir, '..', 'Stronghold-Protocol'));
  }
  push(path.join(opts.userDataDir, 'Stronghold-Protocol'));
  // 3) 内置精简核心引擎（打包态 resources/vendor/stronghold-sim；开发态 <repo>/vendor/stronghold-sim）
  if (opts.runtimeRoot) {
    push(path.join(opts.runtimeRoot, 'vendor', 'stronghold-sim'));
  }
  push(path.join(opts.appRoot, 'vendor', 'stronghold-sim'));
  // 4) 开发态外部同级仓库兜底
  push(path.resolve(opts.appRoot, '..', 'Stronghold-Protocol'));
  push(path.resolve(opts.appRoot, '..', 'arknights', 'Stronghold-Protocol'));

  for (const dir of candidates) {
    if (exists(path.join(dir, 'server', 'data.js'))) return dir;
  }
  return envSp ? path.resolve(envSp) : '';
}

export function resolveAppPaths(input: ResolveAppPathsInput): AppPaths {
  const env = input.env ?? process.env;
  const isPackaged = Boolean(input.isPackaged);
  const appRoot = path.resolve(input.appRoot);
  const userDataDir = path.resolve(input.userDataDir);
  const runtimeRoot = isPackaged && input.resourcesPath ? path.resolve(input.resourcesPath) : appRoot;

  const envDataDir = trimEnv(env, 'AK_DATA_DIR');
  const writableRoot = envDataDir ? path.resolve(envDataDir) : isPackaged ? userDataDir : appRoot;

  const envRecordsDir = trimEnv(env, 'AK_RECORDS_DIR');
  const recordsDir = envRecordsDir ? path.resolve(envRecordsDir) : path.join(writableRoot, 'records');
  const exportsDir = path.join(writableRoot, 'exports');
  const selftestDir = isPackaged ? path.join(userDataDir, 'selftest') : path.join(appRoot, 'shots', 'selftest');

  const scriptsDir = path.join(runtimeRoot, 'scripts');
  const spRoot = findStrongholdProtocolRoot({
    appRoot,
    runtimeRoot,
    userDataDir,
    exeDir: input.exeDir,
    env,
    configuredSpRoot: input.configuredSpRoot,
    existsSync: input.existsSync,
  });

  return {
    isPackaged,
    appRoot,
    runtimeRoot,
    assetsDir: path.join(runtimeRoot, 'assets'),
    dataDir: path.join(appRoot, 'data'),
    rendererDir: path.join(appRoot, 'renderer'),
    uiDir: path.join(appRoot, 'dist', 'ui'),
    scriptsDir,
    liveCaptureScript: path.join(scriptsDir, 'live-capture.ps1'),
    watchWindowScript: path.join(scriptsDir, 'watch-window.ps1'),
    simWorkerHostScript: path.join(scriptsDir, 'sim-worker-host.mjs'),
    capturerExe: path.join(runtimeRoot, 'bin', 'ak-cap.exe'),
    winHelperExe: path.join(runtimeRoot, 'bin', 'ak-win.exe'),
    writableRoot,
    recordsDir,
    exportsDir,
    selftestDir,
    spRoot,
  };
}
