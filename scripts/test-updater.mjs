/**
 * 主进程更新引擎（src/main/updater.ts）与原生替换器（bin/ak-updater.exe）全链路回归测试。
 *
 * 覆盖：
 *   1. SemVer 比对、路径穿越拦截、纯 Node ZIP 解包（含中文文件名、CRC32 校验与穿越条目拒绝）
 *   2. Electron 底座升级 / 低于最低在线基线 -> full-required（夸克 + GitHub 引导）
 *   3. COS 403/500 故障 -> 自动透明回退 Cloudflare R2；COS SHA-256 投毒 -> 自动回退干净 R2
 *   4. 大量变更自动走 patchZip + 缺失差异块回填混合下载
 *   5. 监听对局中防打断保护（applyAndRestart 返回 deferred）
 *   6. 真实 bin/ak-updater.exe 在中文+空格路径下等待父进程退出、替换/新增/删除、热替换自身、清理暂存并拉起重启
 *   7. 真实 bin/ak-updater.exe 遇独占锁文件失败后逆序完整回滚（恢复旧文件、删除新增文件）
 *   8. 真实 bin/ak-updater.exe 拒绝含 .. 路径穿越的恶意更新计划
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const {
  UpdaterService,
  compareSemver,
  extractZipEntries,
  formatUpdatePlan,
  isSafeRelPath,
  sha256Buffer,
} = require(path.join(PROJECT_ROOT, 'dist', 'main', 'updater.js'));
const { writeZipFile } = require(path.join(PROJECT_ROOT, 'scripts', 'build-patch.js'));

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeManifest(version, electronVersion, filesMap) {
  const files = {};
  for (const [rel, content] of Object.entries(filesMap)) {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    files[rel] = { size: buf.length, sha256: sha256(buf) };
  }
  const obj = {
    schemaVersion: 1,
    appVersion: version,
    electronVersion,
    arch: 'x64',
    builtAt: '2026-12-22T12:00:00.000Z',
    files,
  };
  const buf = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return { obj, buf, sha256: sha256(buf) };
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function run() {
  // 1) SemVer & 路径安全单测
  assert.equal(compareSemver('0.3.1', '0.3.0') > 0, true);
  assert.equal(compareSemver('v0.10.0', '0.2.9') > 0, true);
  assert.equal(compareSemver('0.3.0-beta.1', '0.3.0') < 0, true);
  assert.equal(compareSemver('0.3.0', '0.3.0'), 0);

  assert.equal(isSafeRelPath('app/dist/main/main.js'), true);
  assert.equal(isSafeRelPath('assets/equipment-icons/M3茧甲.png'), true);
  assert.equal(isSafeRelPath('../evil.txt'), false);
  assert.equal(isSafeRelPath('app/../../evil.txt'), false);
  assert.equal(isSafeRelPath('/etc/passwd'), false);
  assert.equal(isSafeRelPath('C:\\Windows\\win.ini'), false);

  // 2) 纯 Node ZIP 解包校验（中文路径、CRC32 篡改拒绝、路径穿越拒绝）
  const zipTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-zip-test-'));
  try {
    const zipPath = path.join(zipTmpDir, 'patch.zip');
    writeZipFile(zipPath, [
      { zipPath: 'resources/app/main.js', data: Buffer.from('console.log("ok");\n') },
      { zipPath: 'resources/assets/equipment-icons/M3茧甲.png', data: Buffer.from('PNG_DATA_12345') },
    ]);
    const zipBuf = fs.readFileSync(zipPath);
    const extracted = extractZipEntries(zipBuf);
    assert.equal(extracted.get('resources/app/main.js').toString('utf8'), 'console.log("ok");\n');
    assert.equal(extracted.get('resources/assets/equipment-icons/M3茧甲.png').toString('utf8'), 'PNG_DATA_12345');

    // 篡改 ZIP 中数据字节（本地头 30 字节 + 文件名 21 字节之后为实际内容），应触发 CRC32 或 inflate 失败
    const badZip = Buffer.from(zipBuf);
    const dataOffset = 30 + Buffer.byteLength('resources/app/main.js', 'utf8');
    badZip[dataOffset + 2] ^= 0xff;
    assert.throws(() => extractZipEntries(badZip));

    // 构造含 .. 的非法 ZIP 条目
    const evilZipPath = path.join(zipTmpDir, 'evil.zip');
    writeZipFile(evilZipPath, [{ zipPath: '../outside.txt', data: Buffer.from('pwn') }]);
    assert.throws(() => extractZipEntries(fs.readFileSync(evilZipPath)), /非法路径/);
  } finally {
    fs.rmSync(zipTmpDir, { recursive: true, force: true });
  }

  // 3) 多源容错、Electron 底座拦截、监听防打断与混合 patchZip 回填测试
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-updater-svc-'));
  const blobs = new Map();
  const putBlob = (content) => {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const h = sha256(buf);
    blobs.set(h, buf);
    return buf;
  };

  let cosMode = '403'; // 'ok' | '403' | 'tamper'
  let currentLatest = null;
  let currentRemoteManifestBuf = null;
  let currentPatchZipBuf = null;
  const hitCounts = { cos: 0, r2: 0 };

  const cosServer = await startMockServer((req, res) => {
    hitCounts.cos++;
    if (cosMode === '403') {
      res.writeHead(403);
      res.end('AccessDenied');
      return;
    }
    if (req.url === '/stable/v0.3.1/app-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(currentRemoteManifestBuf);
      return;
    }
    if (req.url?.startsWith('/stable/files/')) {
      const hash = req.url.slice('/stable/files/'.length);
      const buf = blobs.get(hash);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(cosMode === 'tamper' ? Buffer.from('CORRUPTED_MIRROR_DATA') : buf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const r2Server = await startMockServer((req, res) => {
    hitCounts.r2++;
    if (req.url === '/stable/latest.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(currentLatest));
      return;
    }
    if (req.url?.endsWith('/app-manifest.json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(currentRemoteManifestBuf);
      return;
    }
    if (req.url?.endsWith('-patch-win-x64.zip') && currentPatchZipBuf) {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(currentPatchZipBuf);
      return;
    }
    if (req.url?.startsWith('/stable/files/')) {
      const hash = req.url.slice('/stable/files/'.length);
      const buf = blobs.get(hash);
      if (!buf) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200);
      res.end(buf);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const resDir = path.join(workDir, 'install', 'resources');
    const updatesDir = path.join(workDir, 'userData', 'updates');
    fs.mkdirSync(path.join(resDir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(resDir, 'bin'), { recursive: true });

    const localFiles = {
      'app/main.js': 'main-0.3.0',
      'app/old.js': 'obsolete-file',
      'assets/keep.txt': 'unchanged',
    };
    for (const [rel, txt] of Object.entries(localFiles)) {
      const p = path.join(resDir, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, txt, 'utf8');
    }
    const localM = makeManifest('0.3.0', '45.3.2', localFiles);
    const manifestFile = path.join(resDir, 'app-manifest.json');
    fs.writeFileSync(manifestFile, localM.buf);

    const remoteFiles = {
      'app/main.js': 'main-0.3.1',
      'assets/keep.txt': 'unchanged',
      'assets/图标 汉字.txt': 'new-unicode-asset',
    };
    for (const txt of Object.values(remoteFiles)) putBlob(txt);
    const remoteM = makeManifest('0.3.1', '45.3.2', remoteFiles);
    currentRemoteManifestBuf = remoteM.buf;

    const makeFeed = (overrides = {}) => ({
      schemaVersion: 1,
      channel: 'stable',
      version: '0.3.1',
      electronVersion: '45.3.2',
      arch: 'x64',
      releaseNotes: ['修复若干问题'],
      sources: [
        {
          id: 'cos',
          label: '腾讯云 COS（国内高速）',
          manifestUrl: `${cosServer.baseUrl}/stable/v0.3.1/app-manifest.json`,
          filesBaseUrl: `${cosServer.baseUrl}/stable/files`,
          patchZipUrl: `${cosServer.baseUrl}/stable/v0.3.1/arknights-live-0.3.1-patch-win-x64.zip`,
        },
        {
          id: 'r2',
          label: 'Cloudflare R2（备用源）',
          manifestUrl: `${r2Server.baseUrl}/stable/v0.3.1/app-manifest.json`,
          filesBaseUrl: `${r2Server.baseUrl}/stable/files`,
          patchZipUrl: `${r2Server.baseUrl}/stable/v0.3.1/arknights-live-0.3.1-patch-win-x64.zip`,
        },
      ],
      manifestSha256: remoteM.sha256,
      portableZip: {
        url: 'https://pan.quark.cn/s/demo',
        fallbackUrl: 'https://github.com/c-x-b/arknights-live/releases/tag/v0.3.1',
      },
      minAutoUpdateVersion: '0.3.0',
      ...overrides,
    });

    let liveActive = true;
    let quitCalled = false;
    let spawnedCalls = [];

    const createSvc = (extra = {}) =>
      new UpdaterService({
        currentVersion: '0.3.0',
        electronVersion: '45.3.2',
        isPackaged: true,
        resourcesDir: resDir,
        manifestFile,
        updatesDir,
        updaterExe: path.join(PROJECT_ROOT, 'bin', 'ak-updater.exe'),
        restartExe: path.join(workDir, 'install', 'arknights-live.exe'),
        latestUrls: [`${r2Server.baseUrl}/stable/latest.json`],
        isLiveActive: () => liveActive,
        quitApp: () => {
          quitCalled = true;
        },
        spawnFn: (...args) => {
          spawnedCalls.push(args);
          return { unref() {} };
        },
        ...extra,
      });

    // 3a) up-to-date（同时验证 latestUrls 主入口 404 时自动回退备用入口）
    currentLatest = makeFeed({ version: '0.3.0' });
    const sUpToDate = await createSvc({
      latestUrls: [`${cosServer.baseUrl}/broken/latest.json`, `${r2Server.baseUrl}/stable/latest.json`],
    }).checkForUpdates();
    assert.equal(sUpToDate.status, 'up-to-date');

    // 3b) Electron 底座升级 -> full-required
    currentLatest = makeFeed({ electronVersion: '46.0.0' });
    const sFullElec = await createSvc().checkForUpdates();
    assert.equal(sFullElec.status, 'full-required');
    assert.equal(sFullElec.portableZip.url, 'https://pan.quark.cn/s/demo');

    // 3c) 低于最低在线基线 -> full-required
    currentLatest = makeFeed({ minAutoUpdateVersion: '0.3.0' });
    const sFullMin = await createSvc({ currentVersion: '0.2.8' }).checkForUpdates();
    assert.equal(sFullMin.status, 'full-required');

    // 3d) COS 403 -> 自动无缝回退 R2，仅下载 2 个变更文件并生成 plan.txt
    cosMode = '403';
    currentLatest = makeFeed();
    const svcFailover = createSvc();
    const checked = await svcFailover.checkForUpdates();
    assert.equal(checked.status, 'available');
    assert.equal(checked.activeSourceId, 'r2');
    assert.equal(checked.filesTotal, 2);
    assert.equal(checked.removedCount, 1);

    const downloaded = await svcFailover.downloadUpdate();
    assert.equal(downloaded.status, 'ready');
    assert.equal(downloaded.percent, 100);
    assert.ok(fs.existsSync(downloaded.stagedPlanPath));
    const planText = fs.readFileSync(downloaded.stagedPlanPath, 'utf8');
    assert.match(planText, /APPLY=app\/main\.js/);
    assert.match(planText, /APPLY=assets\/图标 汉字\.txt/);
    assert.match(planText, /APPLY=app-manifest\.json/);
    assert.match(planText, /REMOVE=app\/old\.js/);

    // 3e) 监听对局中拒绝重启
    liveActive = true;
    const deferred = svcFailover.applyAndRestart();
    assert.equal(deferred.ok, false);
    assert.equal(deferred.deferred, true);
    assert.equal(quitCalled, false);
    assert.equal(spawnedCalls.length, 0);

    // 停止监听后放行，并将 ak-updater.exe 复制为 runner 再启动
    liveActive = false;
    const applied = svcFailover.applyAndRestart();
    assert.equal(applied.ok, true);
    assert.equal(quitCalled, true);
    assert.equal(spawnedCalls.length, 1);
    assert.ok(applied.runnerExe.endsWith('ak-updater-runner.exe'));
    assert.ok(fs.existsSync(applied.runnerExe));

    // 3f) COS SHA-256 投毒 -> 自动回退 R2 获取正确文件
    cosMode = 'tamper';
    const svcTamper = createSvc();
    await svcTamper.checkForUpdates();
    const dlTamper = await svcTamper.downloadUpdate();
    assert.equal(dlTamper.status, 'ready');
    assert.equal(dlTamper.activeSourceId, 'r2');
    const stagedMain = fs.readFileSync(path.join(updatesDir, 'staging', 'v0.3.1', 'resources', 'app', 'main.js'), 'utf8');
    assert.equal(stagedMain, 'main-0.3.1');

    // 3g) 混合 patchZip + 缺失块回填测试（40 个变更文件，patchZip 含 39 个，第 40 个自动从 files/<sha256> 补齐）
    const manyFiles = { 'assets/keep.txt': 'unchanged' };
    const zipEntries = [];
    for (let i = 0; i < 40; i++) {
      const rel = `sim/mod-${String(i).padStart(2, '0')}.js`;
      // 高度可压缩内容，确保 patchZip 远小于未压缩总和
      const content = `// module ${i}\n` + 'export const pad = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";\n'.repeat(25);
      manyFiles[rel] = content;
      const buf = putBlob(content);
      if (i < 39) zipEntries.push({ zipPath: `resources/${rel}`, data: buf });
    }
    const bigM = makeManifest('0.3.2', '45.3.2', manyFiles);
    currentRemoteManifestBuf = bigM.buf;
    const tmpPatchZip = path.join(workDir, 'big-patch.zip');
    writeZipFile(tmpPatchZip, zipEntries);
    currentPatchZipBuf = fs.readFileSync(tmpPatchZip);
    cosMode = '403';
    currentLatest = makeFeed({
      version: '0.3.2',
      manifestSha256: bigM.sha256,
      sources: [
        {
          id: 'r2',
          label: 'Cloudflare R2（备用源）',
          manifestUrl: `${r2Server.baseUrl}/stable/v0.3.2/app-manifest.json`,
          filesBaseUrl: `${r2Server.baseUrl}/stable/files`,
          patchZipUrl: `${r2Server.baseUrl}/stable/v0.3.2/arknights-live-0.3.2-patch-win-x64.zip`,
        },
      ],
      patchZip: {
        url: `${r2Server.baseUrl}/stable/v0.3.2/arknights-live-0.3.2-patch-win-x64.zip`,
        size: currentPatchZipBuf.length,
        sha256: sha256(currentPatchZipBuf),
      },
    });
    const svcHybrid = createSvc();
    const chkHybrid = await svcHybrid.checkForUpdates();
    assert.equal(chkHybrid.downloadMode, 'patch-zip');
    const dlHybrid = await svcHybrid.downloadUpdate();
    assert.equal(dlHybrid.status, 'ready');
    // 第 40 个（patchZip 漏掉的 mod-39.js）应通过单文件回填成功落盘
    const backfilled = fs.readFileSync(path.join(updatesDir, 'staging', 'v0.3.2', 'resources', 'sim', 'mod-39.js'), 'utf8');
    assert.ok(backfilled.includes('// module 39'));
  } finally {
    await cosServer.close();
    await r2Server.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  // 4) 真实 bin/ak-updater.exe 测试（仅 Windows）
  if (process.platform === 'win32') {
    const updaterBin = path.join(PROJECT_ROOT, 'bin', 'ak-updater.exe');
    assert.ok(fs.existsSync(updaterBin), `缺少编译后的 ${updaterBin}`);
    const verRun = spawnSync(updaterBin, ['--version'], { encoding: 'utf8', windowsHide: true });
    assert.equal(verRun.status, 0);
    assert.match(verRun.stdout, /^ak-updater \d+\.\d+\.\d+/);

    const realTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-real-upd-'));
    try {
      // 4a) 含中文与空格路径的完整替换 + 等待子进程退出 + 自更新 + 重启验证
      const installRoot = path.join(realTmp, '测试目录 更新 1');
      const resourcesDir = path.join(installRoot, 'resources');
      const stageDir = path.join(realTmp, '暂存区', 'v0.3.1', 'resources');
      const backupDir = path.join(realTmp, '备份区', 'v0.3.1');
      const planFile = path.join(realTmp, '暂存区', 'v0.3.1', 'plan.txt');
      const statusFile = path.join(realTmp, '暂存区', 'v0.3.1', 'result.txt');
      const logFile = path.join(realTmp, 'updater.log');
      const restartMarker = path.join(realTmp, 'restarted.txt');

      fs.mkdirSync(path.join(resourcesDir, 'app'), { recursive: true });
      fs.mkdirSync(path.join(resourcesDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(resourcesDir, 'app', 'main.js'), 'OLD_MAIN', 'utf8');
      fs.writeFileSync(path.join(resourcesDir, 'app', 'obsolete.js'), 'DELETE_ME', 'utf8');
      fs.copyFileSync(updaterBin, path.join(resourcesDir, 'bin', 'ak-updater.exe'));

      fs.mkdirSync(path.join(stageDir, 'app'), { recursive: true });
      fs.mkdirSync(path.join(stageDir, 'assets', '装备'), { recursive: true });
      fs.mkdirSync(path.join(stageDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(stageDir, 'app', 'main.js'), 'NEW_MAIN_031', 'utf8');
      fs.writeFileSync(path.join(stageDir, 'assets', '装备', 'M3茧甲.png'), 'NEW_ICON', 'utf8');
      fs.writeFileSync(path.join(stageDir, 'app-manifest.json'), '{"appVersion":"0.3.1"}\n', 'utf8');
      // 模拟热替换 bin/ak-updater.exe 本身
      fs.writeFileSync(path.join(stageDir, 'bin', 'ak-updater.exe'), Buffer.concat([fs.readFileSync(updaterBin), Buffer.from('V2')]));

      // 启动一个 400ms 后自动退出的虚拟父进程，验证 ak-updater 会等待父进程退出再替换
      const dummyParent = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 400);'], { windowsHide: true });

      // 复制到 runner 后启动（模拟 UpdaterService 真实调用方式）
      const runnerExe = path.join(realTmp, 'ak-updater-runner.exe');
      fs.copyFileSync(updaterBin, runnerExe);

      const restartScriptFile = path.join(realTmp, 'restart-check.js');
      fs.writeFileSync(
        restartScriptFile,
        `require('node:fs').writeFileSync(${JSON.stringify(restartMarker)}, process.argv.slice(2).join('|'), 'utf8');\n`,
        'utf8',
      );
      fs.writeFileSync(
        planFile,
        formatUpdatePlan({
          pid: dummyParent.pid,
          resourcesDir,
          stageDir,
          backupDir,
          restartExe: process.execPath,
          restartArgs: [restartScriptFile, '--updated-from=0.3.0'],
          logFile,
          statusFile,
          applyFiles: ['app/main.js', 'assets/装备/M3茧甲.png', 'bin/ak-updater.exe', 'app-manifest.json'],
          removeFiles: ['app/obsolete.js'],
        }),
        'utf8',
      );

      const applyRun = spawnSync(runnerExe, ['--plan', planFile], { encoding: 'utf8', windowsHide: true });
      assert.equal(applyRun.status, 0, `ak-updater.exe 执行失败: ${applyRun.stderr}\n${fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''}`);
      assert.equal(fs.readFileSync(path.join(resourcesDir, 'app', 'main.js'), 'utf8'), 'NEW_MAIN_031');
      assert.equal(fs.readFileSync(path.join(resourcesDir, 'assets', '装备', 'M3茧甲.png'), 'utf8'), 'NEW_ICON');
      assert.equal(fs.existsSync(path.join(resourcesDir, 'app', 'obsolete.js')), false);
      assert.equal(fs.readFileSync(path.join(resourcesDir, 'app-manifest.json'), 'utf8'), '{"appVersion":"0.3.1"}\n');
      assert.equal(fs.readFileSync(path.join(resourcesDir, 'bin', 'ak-updater.exe')).subarray(-2).toString('utf8'), 'V2');
      assert.equal(fs.existsSync(backupDir), false, '成功后应清理备份目录');
      assert.equal(fs.existsSync(stageDir), false, '成功后应清理暂存目录');
      assert.match(fs.readFileSync(statusFile, 'utf8'), /status=ok/);

      // 等待拉起的重启进程写完标记文件
      for (let i = 0; i < 30 && !fs.existsSync(restartMarker); i++) await sleep(100);
      assert.ok(fs.existsSync(restartMarker), '应成功拉起 RESTART_EXE');
      assert.equal(fs.readFileSync(restartMarker, 'utf8'), '--updated-from=0.3.0');

      // 4b) 遇独占锁文件失败 -> 逆序完整回滚（恢复已改文件、删除新增文件、保留被删文件）
      const rbResources = path.join(realTmp, '回滚目录', 'resources');
      const rbStage = path.join(realTmp, '回滚暂存', 'resources');
      const rbBackup = path.join(realTmp, '回滚备份');
      const rbPlan = path.join(realTmp, '回滚暂存', 'plan.txt');
      const rbStatus = path.join(realTmp, '回滚暂存', 'result.txt');
      const rbLog = path.join(realTmp, 'rollback.log');

      fs.mkdirSync(path.join(rbResources, 'app'), { recursive: true });
      fs.writeFileSync(path.join(rbResources, 'app', 'a.js'), 'ORIG_A', 'utf8');
      fs.writeFileSync(path.join(rbResources, 'app', 'locked.js'), 'ORIG_LOCKED', 'utf8');
      fs.writeFileSync(path.join(rbResources, 'app', 'keep-on-rb.js'), 'ORIG_KEEP', 'utf8');

      fs.mkdirSync(path.join(rbStage, 'app'), { recursive: true });
      fs.writeFileSync(path.join(rbStage, 'app', 'a.js'), 'NEW_A', 'utf8');
      fs.writeFileSync(path.join(rbStage, 'app', 'new-added.js'), 'NEW_ADDED', 'utf8');
      fs.writeFileSync(path.join(rbStage, 'app', 'locked.js'), 'NEW_LOCKED', 'utf8');

      fs.writeFileSync(
        rbPlan,
        formatUpdatePlan({
          pid: 0,
          resourcesDir: rbResources,
          stageDir: rbStage,
          backupDir: rbBackup,
          logFile: rbLog,
          statusFile: rbStatus,
          retryAttempts: 2,
          retryDelayMs: 50,
          restartOnFail: false,
          applyFiles: ['app/a.js', 'app/new-added.js', 'app/locked.js'],
          removeFiles: ['app/keep-on-rb.js'],
        }),
        'utf8',
      );

      // 用 .NET FileShare.None 真实锁死 locked.js，迫使第 3 步失败触发事务回滚
      const lockPath = path.join(rbResources, 'app', 'locked.js');
      const lockReady = path.join(realTmp, 'lock-ready.txt');
      const lockPs = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `$s = [System.IO.File]::Open('${lockPath.replace(/'/g, "''")}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); Set-Content -Path '${lockReady.replace(/'/g, "''")}' -Value 'locked'; Start-Sleep -Seconds 6; $s.Close()`,
        ],
        { windowsHide: true },
      );
      for (let i = 0; i < 40 && !fs.existsSync(lockReady); i++) await sleep(100);
      assert.ok(fs.existsSync(lockReady), '文件独占锁辅助进程未就绪');

      const lockExit = new Promise((resolve) => lockPs.once('close', resolve));
      try {
        const rbRun = spawnSync(runnerExe, ['--plan', rbPlan], { encoding: 'utf8', windowsHide: true });
        assert.notEqual(rbRun.status, 0, '遇锁文件时 ak-updater.exe 应失败并返回非 0');
      } finally {
        try {
          lockPs.kill();
        } catch {
          /* ignore */
        }
        await lockExit;
      }

      // 校验回滚后的磁盘状态与更新前完全一致
      assert.equal(fs.readFileSync(path.join(rbResources, 'app', 'a.js'), 'utf8'), 'ORIG_A', '已覆盖的 a.js 必须完整恢复');
      assert.equal(fs.existsSync(path.join(rbResources, 'app', 'new-added.js')), false, '新增文件必须回滚删除');
      assert.equal(fs.readFileSync(path.join(rbResources, 'app', 'locked.js'), 'utf8'), 'ORIG_LOCKED');
      assert.equal(fs.readFileSync(path.join(rbResources, 'app', 'keep-on-rb.js'), 'utf8'), 'ORIG_KEEP');
      assert.match(fs.readFileSync(rbStatus, 'utf8'), /status=rolled-back/);

      // 4c) 路径穿越计划必须被 ak-updater.exe 直接拦截（exit 2）
      const badPlan = path.join(realTmp, 'bad-plan.txt');
      fs.writeFileSync(
        badPlan,
        `VERSION=1\nPID=0\nRESOURCES_DIR=${rbResources}\nSTAGE_DIR=${rbStage}\nBACKUP_DIR=${rbBackup}\nAPPLY=../escape.txt\n`,
        'utf8',
      );
      const badRun = spawnSync(runnerExe, ['--plan', badPlan], { encoding: 'utf8', windowsHide: true });
      assert.equal(badRun.status, 2);
      assert.equal(fs.existsSync(path.join(realTmp, '回滚目录', 'escape.txt')), false);
    } finally {
      // 等待 PowerShell 锁进程释放句柄再清理临时目录
      await sleep(200);
      try {
        fs.rmSync(realTmp, { recursive: true, force: true });
      } catch {
        /* ignore transient cleanup */
      }
    }
  }

  console.log('PASS updater: semver, zip, full-required, COS->R2 failover, SHA-256 tamper guard, hybrid patchZip backfill, live-guard, real ak-updater.exe apply & rollback');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
