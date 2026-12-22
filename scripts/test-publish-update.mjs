/**
 * 双源增量更新发布脚本（scripts/publish-update.mjs）全链路回归测试。
 *
 * 覆盖：
 *   1. COS 原生 q-sign-algorithm=sha1 签名与 R2 AWS SigV4 签名构造校验
 *   2. COS 安全拦截：禁止上传完整便携包 / 安装程序及超过上限的大对象，允许轻量补丁包
 *   3. CHANGELOG.md 版本变更条目解析
 *   4. 双源发布原子顺序（latest.json 必须最后写入）、跨版本内容寻址去重、新增源不误跳过与 --dry 零写入
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CosStorageClient,
  R2StorageClient,
  buildLatestJson,
  extractChangelogNotes,
  publishUpdate,
  signAwsV4Request,
  signCosRequest,
} from './publish-update.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMemoryClient(id, label, publicBaseUrl, { cosGuard = false } = {}) {
  const store = new Map();
  const putOrder = [];
  const headCalls = [];
  const cosHelper = cosGuard
    ? new CosStorageClient({ bucket: 'test-123', region: 'ap-shanghai', secretId: 'id', secretKey: 'key' })
    : null;

  return {
    id,
    label,
    publicBaseUrl,
    store,
    putOrder,
    headCalls,
    async headObject(key) {
      headCalls.push(key);
      const val = store.get(key);
      return val ? { size: val.length, etag: sha256(val) } : null;
    },
    async putObject(key, body) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (cosHelper) cosHelper.assertSafeForCos(key, buf.length);
      store.set(key, buf);
      putOrder.push(key);
      return { size: buf.length };
    },
    async deleteObject(key) {
      store.delete(key);
    },
  };
}

function writeSampleRelease(root, version, filesMap) {
  const resourcesDir = path.join(root, 'resources');
  fs.rmSync(resourcesDir, { recursive: true, force: true });
  const manifestFiles = {};
  for (const [rel, text] of Object.entries(filesMap)) {
    const full = path.join(resourcesDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const buf = Buffer.from(text, 'utf8');
    fs.writeFileSync(full, buf);
    manifestFiles[rel] = { size: buf.length, sha256: sha256(buf) };
  }
  const manifest = {
    schemaVersion: 1,
    appVersion: version,
    electronVersion: '45.3.2',
    arch: 'x64',
    builtAt: '2026-12-22T12:00:00.000Z',
    simUpstream: { commit: 'fde0305e', commitDate: '2026-12-20T08:00:00+08:00' },
    files: manifestFiles,
  };
  fs.writeFileSync(path.join(resourcesDir, 'app-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const patchPath = path.join(root, `arknights-live-${version}-patch-win-x64.zip`);
  fs.writeFileSync(patchPath, Buffer.from(`fake-patch-${version}`));
  const portablePath = path.join(root, `arknights-live-${version}-win-x64.zip`);
  fs.writeFileSync(portablePath, Buffer.from(`fake-portable-${version}`));
  return { resourcesDir, patchPath, portablePath, manifest };
}

async function run() {
  // 1) 签名算法确定性测试
  const cosAuth = signCosRequest({
    method: 'PUT',
    pathname: '/stable/latest.json',
    host: 'arknights-live-1300000000.cos.ap-shanghai.myqcloud.com',
    secretId: 'AKID_TEST',
    secretKey: 'SECRET_TEST',
    headers: { 'content-type': 'application/json' },
    nowSec: 1700000000,
  });
  assert.match(cosAuth, /^q-sign-algorithm=sha1&q-ak=AKID_TEST&q-sign-time=1699999940;1700000600&/);
  assert.match(cosAuth, /q-header-list=content-type;host/);
  assert.match(cosAuth, /q-signature=[a-f0-9]{40}$/);

  const awsSigned = signAwsV4Request({
    method: 'PUT',
    endpoint: 'https://acc123.r2.cloudflarestorage.com',
    bucket: 'arknights-live',
    key: 'stable/files/abc123',
    accessKeyId: 'R2_KEY',
    secretAccessKey: 'R2_SECRET',
    body: Buffer.from('hello'),
    now: new Date('2026-12-22T12:00:00.000Z'),
  });
  assert.equal(awsSigned.url, 'https://acc123.r2.cloudflarestorage.com/arknights-live/stable/files/abc123');
  assert.match(
    awsSigned.headers.Authorization,
    /^AWS4-HMAC-SHA256 Credential=R2_KEY\/20261222\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[a-f0-9]{64}$/,
  );

  // 2) COS 安全拦截：禁止完整包 / 安装程序 / 超限大文件
  const cosGuard = new CosStorageClient({
    bucket: 'arknights-live-1300000000',
    region: 'ap-shanghai',
    secretId: 'id',
    secretKey: 'key',
    maxObjectBytes: 1024,
  });
  assert.throws(() => cosGuard.assertSafeForCos('stable/v0.3.0/arknights-live-0.3.0-win-x64.zip', 100), /禁止上传完整安装包/);
  assert.throws(() => cosGuard.assertSafeForCos('stable/v0.3.0/arknights-live-0.3.0-win-x64-setup.exe', 100), /禁止上传完整安装包/);
  assert.throws(() => cosGuard.assertSafeForCos('stable/files/hugeblob', 2048), /超过上限/);
  // 补丁包 <= 上限放行
  cosGuard.assertSafeForCos('stable/v0.3.0/arknights-live-0.3.0-patch-win-x64.zip', 512);

  // 3) CHANGELOG.md 提取
  const realNotes = extractChangelogNotes(path.join(PROJECT_ROOT, 'CHANGELOG.md'), '0.2.8');
  assert.ok(realNotes.length >= 2, '应能从 CHANGELOG.md 提取 v0.2.8 变更列表');

  // 4) 端到端发布：原子顺序 + 跨版本去重 + 新增源不误跳过 + dry-run
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-pub-upd-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'CHANGELOG.md'),
      '# 更新日志\n\n## v0.3.1\n\n- **优化**：测试热更增量\n- 修复若干边界问题\n\n## v0.3.0\n\n- 首版在线更新\n',
      'utf8',
    );

    const cos = createMemoryClient('cos', '腾讯云 COS（国内高速）', 'https://cos.example.test', { cosGuard: true });
    const r2 = createMemoryClient('r2', 'Cloudflare R2（备用源）', 'https://r2.example.test');
    const mockFetch = async (url) => {
      for (const client of [cos, r2]) {
        if (url.startsWith(`${client.publicBaseUrl}/`)) {
          const key = url.slice(client.publicBaseUrl.length + 1);
          const buf = client.store.get(key);
          if (!buf) return new Response('not found', { status: 404 });
          return new Response(buf, { status: 200 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const env = { QUARK_SHARE_URL: 'https://pan.quark.cn/s/demo123' };

    // 4a) 首次发布 v0.3.0 到 R2（模拟早期只配了 R2）
    const rel0 = writeSampleRelease(tmpDir, '0.3.0', {
      'app/dist/main/main.js': 'main-v030',
      'app/dist/ui/index.html': 'ui-v030',
      'assets/equipment-icons/M3茧甲.png': 'png-same',
    });

    // 先测 dry-run 不写入任何数据
    const dryRes = await publishUpdate({
      projectRoot: tmpDir,
      resourcesDir: rel0.resourcesDir,
      patchZipPath: rel0.patchPath,
      portableZipPath: rel0.portablePath,
      clients: [r2],
      env,
      fetchFn: mockFetch,
      dry: true,
      log: () => {},
    });
    assert.equal(dryRes.mode, 'dry');
    assert.equal(r2.putOrder.length, 0);

    const pub0 = await publishUpdate({
      projectRoot: tmpDir,
      resourcesDir: rel0.resourcesDir,
      patchZipPath: rel0.patchPath,
      portableZipPath: rel0.portablePath,
      clients: [r2],
      env,
      fetchFn: mockFetch,
      log: () => {},
    });
    assert.equal(pub0.mode, 'published');
    assert.equal(pub0.statsByTarget.r2.uploadedBlobs, 3);
    // 原子顺序：latest.json 必须是最后写入的键
    assert.equal(r2.putOrder.at(-1), 'stable/latest.json');
    // 完整便携包绝不能上传到对象存储
    assert.equal(r2.putOrder.some((k) => k.endsWith('0.3.0-win-x64.zip')), false);

    // 4b) 第二次发布 v0.3.1 到 COS + R2（仅改动 1 个文件，同时首次接入 COS）
    const rel1 = writeSampleRelease(tmpDir, '0.3.1', {
      'app/dist/main/main.js': 'main-v031-changed',
      'app/dist/ui/index.html': 'ui-v030',
      'assets/equipment-icons/M3茧甲.png': 'png-same',
    });
    r2.putOrder.length = 0;

    const pub1 = await publishUpdate({
      projectRoot: tmpDir,
      resourcesDir: rel1.resourcesDir,
      patchZipPath: rel1.patchPath,
      portableZipPath: rel1.portablePath,
      clients: [cos, r2],
      env,
      fetchFn: mockFetch,
      log: () => {},
    });

    // R2 利用远端 v0.3.0 基线，应跳过 2 个未变更块，仅新传 1 个块
    assert.equal(pub1.statsByTarget.r2.uploadedBlobs, 1);
    assert.equal(pub1.statsByTarget.r2.skippedBlobs, 2);
    // COS 首次发布没有旧基线，必须把全部 3 个块都补齐，不得被 R2 基线误跳过
    assert.equal(pub1.statsByTarget.cos.uploadedBlobs, 3);
    assert.equal(pub1.statsByTarget.cos.skippedBlobs, 0);

    // 校验 latest.json 契约完整性
    const latest = JSON.parse(r2.store.get('stable/latest.json').toString('utf8'));
    assert.equal(latest.schemaVersion, 1);
    assert.equal(latest.version, '0.3.1');
    assert.equal(latest.minAutoUpdateVersion, '0.3.0');
    assert.deepEqual(
      latest.sources.map((s) => s.id),
      ['cos', 'r2'],
    );
    assert.equal(latest.portableZip.url, 'https://pan.quark.cn/s/demo123');
    assert.equal(latest.portableZip.fallbackUrl, 'https://github.com/c-x-b/arknights-live/releases/tag/v0.3.1');
    assert.ok(latest.portableZip.sha256 && latest.portableZip.size > 0);
    assert.deepEqual(latest.releaseNotes, ['优化：测试热更增量', '修复若干边界问题']);
    assert.equal(cos.putOrder.at(-1), 'stable/latest.json');
    assert.equal(r2.putOrder.at(-1), 'stable/latest.json');

    // 验证 buildLatestJson 顶层兼容字段指向 R2
    assert.equal(latest.manifestUrl, 'https://r2.example.test/stable/v0.3.1/app-manifest.json');
    assert.equal(typeof buildLatestJson, 'function');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('PASS publish-update: COS/R2 signing, COS size/full-zip guard, changelog notes, per-source diff dedup & atomic latest.json');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
