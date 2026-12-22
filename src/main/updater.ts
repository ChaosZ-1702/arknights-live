/**
 * 主进程在线增量更新引擎（腾讯云 COS 主源 → Cloudflare R2 备源自动回退 + 原生 ak-updater.exe 替换）。
 *
 * 职责边界：
 *   - 零外部 npm 依赖，仅使用 Node 内置 fetch / crypto / zlib / child_process；
 *   - 负责检查 latest.json、SemVer 与 Electron 底座校验、清单差异计算、多源容错下载、
 *     逐文件 SHA-256 强校验、本地 staging 与 plan.txt 生成、监听对局防打断保护、以及拉起 ak-updater.exe；
 *   - 与 Electron BrowserWindow / UI 解耦，便于单测全链路覆盖与 v0.3 新界面无冲突接线。
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

export const DEFAULT_UPDATE_LATEST_URL = 'https://update.954642.xyz/stable/latest.json';
export const DEFAULT_UPDATE_LATEST_URLS = [
  DEFAULT_UPDATE_LATEST_URL,
  'https://arknights-live-1312864400.cos.ap-shanghai.myqcloud.com/stable/latest.json',
];

export interface AppManifestFileEntry {
  size: number;
  sha256: string;
}

export interface AppManifest {
  schemaVersion: number;
  appVersion: string;
  electronVersion: string;
  arch?: string;
  builtAt?: string;
  simUpstream?: { commit?: string | null; commitDate?: string | null } | null;
  files: Record<string, AppManifestFileEntry>;
}

export interface UpdateSource {
  id: string;
  label: string;
  manifestUrl: string;
  filesBaseUrl: string;
  patchZipUrl?: string;
}

export interface UpdateFeed {
  schemaVersion: number;
  channel: string;
  version: string;
  electronVersion: string;
  arch?: string;
  publishedAt?: string;
  simUpstream?: { commit?: string | null; commitDate?: string | null } | null;
  releaseNotes?: string[];
  sources?: UpdateSource[];
  manifestUrl?: string;
  manifestSha256: string;
  filesBaseUrl?: string;
  patchZip?: {
    url?: string;
    size: number;
    sha256: string;
  };
  portableZip?: {
    url: string;
    fallbackUrl?: string;
    size?: number;
    sha256?: string;
  };
  minAutoUpdateVersion?: string;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'full-required'
  | 'applying'
  | 'error';

export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  electronVersion: string;
  latestVersion?: string;
  targetElectronVersion?: string;
  publishedAt?: string;
  releaseNotes: string[];
  activeSourceId?: string;
  activeSourceLabel?: string;
  downloadMode?: 'files' | 'patch-zip';
  filesTotal: number;
  filesDone: number;
  bytesTotal: number;
  bytesDone: number;
  percent: number;
  removedCount: number;
  stagedPlanPath?: string;
  portableZip?: UpdateFeed['portableZip'];
  deferredReason?: string;
  fullRequiredReason?: string;
  error?: string;
  checkedAt?: string;
}

export interface ManifestDiffItem {
  rel: string;
  size: number;
  sha256: string;
}

export interface ManifestDiff {
  changed: ManifestDiffItem[];
  removed: string[];
  changedBytes: number;
}

export interface UpdaterServiceOptions {
  currentVersion: string;
  electronVersion: string;
  isPackaged: boolean;
  resourcesDir: string;
  manifestFile: string;
  updatesDir: string;
  updaterExe: string;
  restartExe?: string;
  logsDir?: string;
  latestUrls?: string[];
  isLiveActive?: () => boolean;
  quitApp?: () => void;
  fetchFn?: typeof fetch;
  spawnFn?: typeof spawn;
  allowDevApply?: boolean;
  timeoutMs?: number;
  concurrency?: number;
  pid?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => void;
}

export interface ApplyUpdateResult {
  ok: boolean;
  deferred?: boolean;
  reason?: string;
  planPath?: string;
  runnerExe?: string;
}

// ── 纯工具函数（SemVer / 路径安全 / CRC32 / 内置 ZIP 解压）───────────────────

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<string | number>;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const s = String(raw || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : [];
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return String(a).localeCompare(String(b));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

export function isSafeRelPath(rel: string): boolean {
  if (typeof rel !== 'string' || !rel || rel.length > 512) return false;
  if (rel.startsWith('/') || rel.startsWith('\\') || rel.includes(':') || /[\x00-\x1f]/.test(rel)) {
    return false;
  }
  const parts = rel.split(/[\\/]/);
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32Buffer(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 纯 Node ZIP 解包器（兼容 build-patch.js 产出的 STORE/DEFLATE + UTF-8 文件名 ZIP，附带 CRC32 与路径穿越校验）。
 */
export function extractZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  if (zipBuf.length < 22) throw new Error('ZIP 文件损坏（长度不足）');
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('ZIP 文件缺少中央目录结束记录（EOCD）');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > eocdOffset) {
    throw new Error('ZIP 中央目录越界');
  }

  const out = new Map<string, Buffer>();
  let cursor = centralOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > centralOffset + centralSize) throw new Error('ZIP 中央目录项截断');
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录签名无效');

    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const rawName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue;
    if (!isSafeRelPath(rawName)) {
      throw new Error(`ZIP 包含非法路径条目: ${rawName}`);
    }

    if (localOffset + 30 > zipBuf.length || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${rawName}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuf.length) throw new Error(`ZIP 文件数据越界: ${rawName}`);

    const compSlice = zipBuf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`ZIP 不支持的压缩方式 (${method}): ${rawName}`);
    }
    if (data.length !== uncompSize) {
      throw new Error(`ZIP 解压长度不匹配: ${rawName}`);
    }
    if (crc32Buffer(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败: ${rawName}`);
    }
    out.set(rawName, data);
  }
  return out;
}

export function normalizeFeedSources(feed: UpdateFeed): UpdateSource[] {
  const list: UpdateSource[] = [];
  if (Array.isArray(feed.sources)) {
    for (const s of feed.sources) {
      if (s && s.id && s.manifestUrl && s.filesBaseUrl) {
        list.push({
          id: String(s.id),
          label: String(s.label || s.id),
          manifestUrl: String(s.manifestUrl).trim(),
          filesBaseUrl: String(s.filesBaseUrl).trim().replace(/\/+$/, ''),
          ...(s.patchZipUrl ? { patchZipUrl: String(s.patchZipUrl).trim() } : {}),
        });
      }
    }
  }
  if (list.length === 0 && feed.manifestUrl && feed.filesBaseUrl) {
    list.push({
      id: 'default',
      label: '默认更新源',
      manifestUrl: String(feed.manifestUrl).trim(),
      filesBaseUrl: String(feed.filesBaseUrl).trim().replace(/\/+$/, ''),
      ...(feed.patchZip?.url ? { patchZipUrl: String(feed.patchZip.url).trim() } : {}),
    });
  }
  return list;
}

export function computeManifestDiff(
  localManifest: AppManifest | null,
  remoteManifest: AppManifest,
  resourcesDir?: string,
): ManifestDiff {
  const localFiles = localManifest?.files || {};
  const remoteFiles = remoteManifest.files || {};
  const changed: ManifestDiffItem[] = [];
  let changedBytes = 0;

  for (const [rel, meta] of Object.entries(remoteFiles)) {
    if (!isSafeRelPath(rel)) {
      throw new Error(`远端清单包含非法路径: ${rel}`);
    }
    if (!meta || typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(meta.sha256)) {
      throw new Error(`远端清单缺少有效 sha256: ${rel}`);
    }
    const localEntry = localFiles[rel];
    const missingOnDisk = resourcesDir ? !fs.existsSync(path.join(resourcesDir, rel)) : false;
    if (!localEntry || localEntry.sha256 !== meta.sha256 || missingOnDisk) {
      const size = Number(meta.size) || 0;
      changed.push({ rel, size, sha256: meta.sha256.toLowerCase() });
      changedBytes += size;
    }
  }
  changed.sort((a, b) => a.rel.localeCompare(b.rel));

  const removed: string[] = [];
  for (const rel of Object.keys(localFiles)) {
    if (remoteFiles[rel]) continue;
    if (!isSafeRelPath(rel)) continue;
    removed.push(rel);
  }
  removed.sort();

  return { changed, removed, changedBytes };
}

export function formatUpdatePlan(opts: {
  pid: number;
  resourcesDir: string;
  stageDir: string;
  backupDir: string;
  restartExe?: string;
  restartArgs?: string[];
  logFile?: string;
  statusFile?: string;
  waitTimeoutMs?: number;
  retryAttempts?: number;
  retryDelayMs?: number;
  restartOnFail?: boolean;
  cleanupStage?: boolean;
  applyFiles: string[];
  removeFiles: string[];
}): string {
  const lines: string[] = [
    'VERSION=1',
    `PID=${Math.max(0, Math.floor(opts.pid))}`,
    `WAIT_TIMEOUT_MS=${opts.waitTimeoutMs ?? 20000}`,
    ...(opts.retryAttempts ? [`RETRY_ATTEMPTS=${opts.retryAttempts}`] : []),
    ...(opts.retryDelayMs ? [`RETRY_DELAY_MS=${opts.retryDelayMs}`] : []),
    `RESTART_ON_FAIL=${opts.restartOnFail ? '1' : '0'}`,
    `CLEANUP_STAGE=${opts.cleanupStage === false ? '0' : '1'}`,
    `RESOURCES_DIR=${path.resolve(opts.resourcesDir)}`,
    `STAGE_DIR=${path.resolve(opts.stageDir)}`,
    `BACKUP_DIR=${path.resolve(opts.backupDir)}`,
  ];
  if (opts.restartExe) lines.push(`RESTART_EXE=${path.resolve(opts.restartExe)}`);
  for (const arg of opts.restartArgs || []) {
    if (arg) lines.push(`RESTART_ARG=${arg}`);
  }
  if (opts.logFile) lines.push(`LOG_FILE=${path.resolve(opts.logFile)}`);
  if (opts.statusFile) lines.push(`STATUS_FILE=${path.resolve(opts.statusFile)}`);

  for (const rel of opts.applyFiles) {
    if (!isSafeRelPath(rel)) throw new Error(`更新计划包含非法 APPLY 路径: ${rel}`);
    lines.push(`APPLY=${rel.replace(/\\/g, '/')}`);
  }
  for (const rel of opts.removeFiles) {
    if (!isSafeRelPath(rel)) throw new Error(`更新计划包含非法 REMOVE 路径: ${rel}`);
    lines.push(`REMOVE=${rel.replace(/\\/g, '/')}`);
  }
  return `${lines.join('\n')}\n`;
}

// ── 主更新服务 ────────────────────────────────────────────────────────────────

export class UpdaterService extends EventEmitter {
  private readonly opts: Required<
    Pick<
      UpdaterServiceOptions,
      'currentVersion' | 'electronVersion' | 'isPackaged' | 'resourcesDir' | 'manifestFile' | 'updatesDir' | 'updaterExe'
    >
  > &
    UpdaterServiceOptions;
  private readonly fetchFn: typeof fetch;
  private readonly spawnFn: typeof spawn;
  private readonly latestUrls: string[];
  private readonly timeoutMs: number;
  private readonly concurrency: number;

  private state: UpdateState;
  private latestFeed: UpdateFeed | null = null;
  private remoteManifest: AppManifest | null = null;
  private remoteManifestBuf: Buffer | null = null;
  private pendingDiff: ManifestDiff | null = null;
  private sources: UpdateSource[] = [];
  private preferredSourceIdx = 0;
  private downloadAbort: AbortController | null = null;

  constructor(options: UpdaterServiceOptions) {
    super();
    this.opts = { ...options };
    this.fetchFn = options.fetchFn || fetch;
    this.spawnFn = options.spawnFn || spawn;
    this.timeoutMs = options.timeoutMs ?? 25_000;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    const envUrl = process.env.AK_UPDATE_URL?.trim();
    this.latestUrls =
      options.latestUrls && options.latestUrls.length > 0
        ? options.latestUrls
        : envUrl
          ? [envUrl]
          : [...DEFAULT_UPDATE_LATEST_URLS];

    this.state = {
      status: 'idle',
      currentVersion: options.currentVersion,
      electronVersion: options.electronVersion,
      releaseNotes: [],
      filesTotal: 0,
      filesDone: 0,
      bytesTotal: 0,
      bytesDone: 0,
      percent: 0,
      removedCount: 0,
    };
  }

  getState(): UpdateState {
    return { ...this.state, releaseNotes: [...this.state.releaseNotes] };
  }

  private setState(patch: Partial<UpdateState>): UpdateState {
    this.state = { ...this.state, ...patch };
    const snap = this.getState();
    this.emit('state', snap);
    return snap;
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>): void {
    this.opts.log?.(level, msg, meta);
  }

  private readLocalManifest(): AppManifest | null {
    try {
      if (!fs.existsSync(this.opts.manifestFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.opts.manifestFile, 'utf8')) as AppManifest;
      if (parsed?.schemaVersion === 1 && parsed.files && typeof parsed.files === 'object') {
        return parsed;
      }
    } catch (err) {
      this.log('warn', '读取本地 app-manifest.json 失败', { error: String(err) });
    }
    return null;
  }

  private async fetchBuffer(
    url: string,
    signal?: AbortSignal,
    onChunk?: (chunkBytes: number) => void,
  ): Promise<Buffer> {
    const connectTimeoutMs = Math.min(this.timeoutMs, 15_000);
    const idleTimeoutMs = Math.max(this.timeoutMs, 20_000);
    const ac = new AbortController();
    let timer = setTimeout(() => ac.abort(new Error(`连接超时 (${connectTimeoutMs}ms)`)), connectTimeoutMs);
    const resetIdle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ac.abort(new Error(`读取超时 (${idleTimeoutMs}ms 无数据)`)), idleTimeoutMs);
    };
    const onOuterAbort = () => ac.abort(signal?.reason);
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const res = await this.fetchFn(url, { method: 'GET', signal: ac.signal });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.body || typeof res.body.getReader !== 'function') {
        resetIdle();
        const buf = Buffer.from(await res.arrayBuffer());
        onChunk?.(buf.length);
        return buf;
      }
      resetIdle();
      const reader = res.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdle();
        const piece = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        chunks.push(piece);
        total += piece.length;
        onChunk?.(piece.length);
      }
      return Buffer.concat(chunks, total);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  /**
   * 按当前优选源顺序（COS → R2）尝试拉取并校验 SHA-256，任意源失败自动无缝切到下一个源。
   */
  private async fetchFromSources(
    buildUrl: (src: UpdateSource) => string | null,
    expectedSha256?: string,
    signal?: AbortSignal,
    onProgressBytes?: (receivedBytes: number) => void,
  ): Promise<{ buf: Buffer; source: UpdateSource }> {
    if (this.sources.length === 0) throw new Error('更新源列表为空');
    const errors: string[] = [];
    const total = this.sources.length;
    const startIdx = this.preferredSourceIdx % total;

    for (let offset = 0; offset < total; offset++) {
      if (signal?.aborted) throw new Error('已取消更新下载');
      const idx = (startIdx + offset) % total;
      const src = this.sources[idx];
      const url = buildUrl(src);
      if (!url) continue;
      let received = 0;
      try {
        const buf = await this.fetchBuffer(url, signal, (n) => {
          received += n;
          onProgressBytes?.(received);
        });
        if (expectedSha256) {
          const actual = sha256Buffer(buf);
          if (actual !== expectedSha256.toLowerCase()) {
            throw new Error(`SHA-256 校验失败 (got ${actual.slice(0, 10)}...)`);
          }
        }
        if (idx !== this.preferredSourceIdx) {
          this.preferredSourceIdx = idx;
          this.setState({ activeSourceId: src.id, activeSourceLabel: src.label });
        } else if (!this.state.activeSourceId) {
          this.setState({ activeSourceId: src.id, activeSourceLabel: src.label });
        }
        return { buf, source: src };
      } catch (err) {
        if (signal?.aborted) throw new Error('已取消更新下载');
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${src.id}: ${msg}`);
        this.log('warn', `更新源 ${src.id} 下载失败，准备回退备源`, { url, error: msg });
      }
    }
    throw new Error(`所有更新源均不可用（${errors.join('；')}）`);
  }

  private async fetchLatestFeed(): Promise<UpdateFeed> {
    const errors: string[] = [];
    for (const url of this.latestUrls) {
      try {
        const buf = await this.fetchBuffer(url);
        const feed = JSON.parse(buf.toString('utf8')) as UpdateFeed;
        if (!feed || feed.schemaVersion !== 1 || !feed.version || !feed.electronVersion) {
          throw new Error('latest.json 格式不合法');
        }
        return feed;
      } catch (err) {
        errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    throw new Error(`获取更新清单失败（${errors.join('；')}）`);
  }

  /**
   * 1. 检查更新：比对版本与 Electron 底座，拉取远端清单并计算精确差异。
   */
  async checkForUpdates(): Promise<UpdateState> {
    if (this.state.status === 'downloading' || this.state.status === 'applying') {
      return this.getState();
    }
    this.setState({
      status: 'checking',
      error: undefined,
      deferredReason: undefined,
      fullRequiredReason: undefined,
    });

    try {
      const feed = await this.fetchLatestFeed();
      this.latestFeed = feed;
      this.sources = normalizeFeedSources(feed);
      this.preferredSourceIdx = 0;

      const checkedAt = new Date().toISOString();
      const notes = Array.isArray(feed.releaseNotes) ? feed.releaseNotes.map(String) : [];
      const cmp = compareSemver(feed.version, this.opts.currentVersion);
      if (cmp <= 0) {
        return this.setState({
          status: 'up-to-date',
          latestVersion: feed.version,
          targetElectronVersion: feed.electronVersion,
          publishedAt: feed.publishedAt,
          releaseNotes: notes,
          portableZip: feed.portableZip,
          checkedAt,
        });
      }

      // Electron 底座变化或低于最低在线增量版本 → 引导下载完整便携包（夸克 + GitHub）
      if (feed.electronVersion !== this.opts.electronVersion) {
        return this.setState({
          status: 'full-required',
          latestVersion: feed.version,
          targetElectronVersion: feed.electronVersion,
          publishedAt: feed.publishedAt,
          releaseNotes: notes,
          portableZip: feed.portableZip,
          fullRequiredReason: `新版 Electron 运行时已由 ${this.opts.electronVersion} 升级至 ${feed.electronVersion}，需要下载完整便携包更新`,
          checkedAt,
        });
      }
      if (feed.minAutoUpdateVersion && compareSemver(this.opts.currentVersion, feed.minAutoUpdateVersion) < 0) {
        return this.setState({
          status: 'full-required',
          latestVersion: feed.version,
          targetElectronVersion: feed.electronVersion,
          publishedAt: feed.publishedAt,
          releaseNotes: notes,
          portableZip: feed.portableZip,
          fullRequiredReason: `当前版本 v${this.opts.currentVersion} 低于在线增量更新最低基线 v${feed.minAutoUpdateVersion}，请先下载完整便携包升级一次`,
          checkedAt,
        });
      }

      // 拉取并强校验远端 app-manifest.json（COS 优先，失败自动切 R2）
      const { buf: manifestBuf, source } = await this.fetchFromSources(
        (s) => s.manifestUrl,
        feed.manifestSha256,
      );
      const remoteManifest = JSON.parse(manifestBuf.toString('utf8')) as AppManifest;
      if (remoteManifest.schemaVersion !== 1 || remoteManifest.appVersion !== feed.version) {
        throw new Error(`远端清单版本 (${remoteManifest.appVersion}) 与 latest.json (${feed.version}) 不一致`);
      }

      const localManifest = this.readLocalManifest();
      const diff = computeManifestDiff(localManifest, remoteManifest, this.opts.isPackaged ? this.opts.resourcesDir : undefined);
      this.remoteManifest = remoteManifest;
      this.remoteManifestBuf = manifestBuf;
      this.pendingDiff = diff;

      const usePatchZip = this.shouldUsePatchZip(feed, diff);
      const bytesTotal = usePatchZip && feed.patchZip ? feed.patchZip.size : diff.changedBytes;

      return this.setState({
        status: 'available',
        latestVersion: feed.version,
        targetElectronVersion: feed.electronVersion,
        publishedAt: feed.publishedAt,
        releaseNotes: notes,
        activeSourceId: source.id,
        activeSourceLabel: source.label,
        downloadMode: usePatchZip ? 'patch-zip' : 'files',
        filesTotal: diff.changed.length,
        filesDone: 0,
        bytesTotal,
        bytesDone: 0,
        percent: 0,
        removedCount: diff.removed.length,
        portableZip: feed.portableZip,
        checkedAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log('error', '检查更新失败', { error: msg });
      return this.setState({
        status: 'error',
        error: msg,
        checkedAt: new Date().toISOString(),
      });
    }
  }

  private shouldUsePatchZip(feed: UpdateFeed, diff: ManifestDiff): boolean {
    if (!feed.patchZip || !feed.patchZip.sha256 || !feed.patchZip.size) return false;
    const hasPatchUrl = this.sources.some((s) => Boolean(s.patchZipUrl)) || Boolean(feed.patchZip.url);
    if (!hasPatchUrl) return false;
    return diff.changed.length > 35 && feed.patchZip.size < diff.changedBytes * 0.85;
  }

  cancelDownload(): void {
    if (this.downloadAbort) {
      this.downloadAbort.abort(new Error('用户取消下载'));
      this.downloadAbort = null;
    }
  }

  /**
   * 2. 下载差异文件（支持单文件与 patchZip 混合模式、COS→R2 自动回退与逐文件 SHA-256 校验），
   *    并落盘至 staging 目录和生成 ak-updater.exe 所需 plan.txt。
   */
  async downloadUpdate(): Promise<UpdateState> {
    if (this.state.status === 'ready' && this.state.stagedPlanPath && fs.existsSync(this.state.stagedPlanPath)) {
      return this.getState();
    }
    if (!this.latestFeed || !this.remoteManifest || !this.remoteManifestBuf || !this.pendingDiff) {
      const checked = await this.checkForUpdates();
      if (checked.status !== 'available') return checked;
    }

    const feed = this.latestFeed!;
    const remoteManifestBuf = this.remoteManifestBuf!;
    const diff = this.pendingDiff!;
    const usePatchZip = this.shouldUsePatchZip(feed, diff);

    const ac = new AbortController();
    this.downloadAbort = ac;

    const verDirName = `v${feed.version}`;
    const stagingRoot = path.join(this.opts.updatesDir, 'staging', verDirName);
    const stageResourcesDir = path.join(stagingRoot, 'resources');
    const backupDir = path.join(this.opts.updatesDir, 'backup', verDirName);
    const planPath = path.join(stagingRoot, 'plan.txt');
    const statusPath = path.join(stagingRoot, 'result.txt');

    fs.rmSync(stagingRoot, { recursive: true, force: true });
    fs.mkdirSync(stageResourcesDir, { recursive: true });

    const totalFiles = diff.changed.length;
    const totalBytes = usePatchZip && feed.patchZip ? feed.patchZip.size : Math.max(1, diff.changedBytes);
    let filesDone = 0;
    let bytesDone = 0;

    this.setState({
      status: 'downloading',
      downloadMode: usePatchZip ? 'patch-zip' : 'files',
      filesTotal: totalFiles,
      filesDone: 0,
      bytesTotal: totalBytes,
      bytesDone: 0,
      percent: 0,
      error: undefined,
    });

    const writeStagedFile = (rel: string, data: Buffer) => {
      const dst = path.join(stageResourcesDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, data);
    };

    try {
      let remaining = [...diff.changed];

      if (usePatchZip && feed.patchZip) {
        let lastEmitAt = 0;
        const { buf: zipBuf } = await this.fetchFromSources(
          (s) => s.patchZipUrl || feed.patchZip?.url || null,
          feed.patchZip.sha256,
          ac.signal,
          (received) => {
            const now = Date.now();
            if (now - lastEmitAt >= 120) {
              lastEmitAt = now;
              const pct = Math.min(95, Math.round((received / Math.max(1, totalBytes)) * 95));
              this.setState({ bytesDone: received, percent: pct });
            }
          },
        );
        bytesDone = zipBuf.length;
        const zipEntries = extractZipEntries(zipBuf);
        const stillMissing: ManifestDiffItem[] = [];

        for (const item of remaining) {
          const entryBuf = zipEntries.get(`resources/${item.rel}`) || zipEntries.get(item.rel);
          if (entryBuf && sha256Buffer(entryBuf) === item.sha256) {
            writeStagedFile(item.rel, entryBuf);
            filesDone++;
          } else {
            stillMissing.push(item);
          }
        }
        remaining = stillMissing;
        this.setState({
          filesDone,
          bytesDone,
          percent: remaining.length === 0 ? 99 : Math.min(90, Math.round((filesDone / Math.max(1, totalFiles)) * 90)),
        });
      }

      if (remaining.length > 0) {
        // 按 sha256 去重下载，同一哈希多个路径只下一次
        const byHash = new Map<string, ManifestDiffItem[]>();
        for (const item of remaining) {
          const arr = byHash.get(item.sha256);
          if (arr) arr.push(item);
          else byHash.set(item.sha256, [item]);
        }
        const groups = [...byHash.entries()];
        let cursor = 0;
        const limit = Math.min(this.concurrency, groups.length);

        await Promise.all(
          Array.from({ length: limit }, async () => {
            while (cursor < groups.length) {
              if (ac.signal.aborted) throw new Error('已取消更新下载');
              const [hash, items] = groups[cursor++];
              const { buf } = await this.fetchFromSources(
                (s) => `${s.filesBaseUrl}/${hash}`,
                hash,
                ac.signal,
              );
              for (const it of items) {
                writeStagedFile(it.rel, buf);
                filesDone++;
                if (!usePatchZip) bytesDone += buf.length;
              }
              const pct = Math.min(99, Math.round((bytesDone / Math.max(1, totalBytes)) * 100));
              this.setState({ filesDone, bytesDone, percent: pct });
            }
          }),
        );
      }

      // 写入已校验的 app-manifest.json，作为更新计划的最后一个 APPLY 文件
      writeStagedFile('app-manifest.json', remoteManifestBuf);

      const applyFiles = [...diff.changed.map((c) => c.rel), 'app-manifest.json'];
      const logFile = this.opts.logsDir
        ? path.join(this.opts.logsDir, 'updater.log')
        : path.join(this.opts.updatesDir, 'updater.log');
      const planText = formatUpdatePlan({
        pid: this.opts.pid ?? process.pid,
        resourcesDir: this.opts.resourcesDir,
        stageDir: stageResourcesDir,
        backupDir,
        restartExe: this.opts.restartExe,
        restartArgs: [`--updated-from=${this.opts.currentVersion}`],
        logFile,
        statusFile: statusPath,
        restartOnFail: Boolean(this.opts.restartExe),
        cleanupStage: true,
        applyFiles,
        removeFiles: diff.removed,
      });
      fs.writeFileSync(planPath, planText, 'utf8');

      this.downloadAbort = null;
      return this.setState({
        status: 'ready',
        filesDone: totalFiles,
        bytesDone: totalBytes,
        percent: 100,
        stagedPlanPath: planPath,
      });
    } catch (err) {
      this.downloadAbort = null;
      fs.rmSync(stagingRoot, { recursive: true, force: true });
      const msg = err instanceof Error ? err.message : String(err);
      this.log('error', '下载更新失败', { error: msg });
      return this.setState({
        status: 'error',
        error: msg,
      });
    }
  }

  /**
   * 3. 应用已暂存更新并重启：
   *    - 若当前正在监听对局，拒绝强退并返回 deferred 提示；
   *    - 将 bin/ak-updater.exe 复制到 updatesDir/ak-updater-runner.exe 后再启动，支持更新器自身热替换。
   */
  applyAndRestart(): ApplyUpdateResult {
    if (this.state.status !== 'ready' || !this.state.stagedPlanPath || !fs.existsSync(this.state.stagedPlanPath)) {
      return { ok: false, reason: '尚未下载就绪的更新包' };
    }
    if (!this.opts.isPackaged && !this.opts.allowDevApply) {
      return { ok: false, reason: '开发模式不执行原地覆盖更新，请通过 git 或打包后测试' };
    }
    if (this.opts.isLiveActive?.()) {
      const reason = '当前正在监听对局，请等待本局结束并停止监听后再重启更新';
      this.setState({ deferredReason: reason });
      return { ok: false, deferred: true, reason };
    }
    if (!fs.existsSync(this.opts.updaterExe)) {
      const reason = `缺少内置更新程序: ${this.opts.updaterExe}`;
      this.setState({ status: 'error', error: reason });
      return { ok: false, reason };
    }

    fs.mkdirSync(this.opts.updatesDir, { recursive: true });
    const runnerExe = path.join(this.opts.updatesDir, 'ak-updater-runner.exe');
    fs.copyFileSync(this.opts.updaterExe, runnerExe);

    const child = this.spawnFn(runnerExe, ['--plan', this.state.stagedPlanPath], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (typeof child.unref === 'function') child.unref();

    this.setState({ status: 'applying', deferredReason: undefined });
    this.opts.quitApp?.();
    return {
      ok: true,
      planPath: this.state.stagedPlanPath,
      runnerExe,
    };
  }
}
