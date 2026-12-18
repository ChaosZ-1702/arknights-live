/**
 * 录像画质配置（预设 + 自定义分辨率 / 帧率 / 目标码率），持久化到 userData。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export type VideoPresetId = 'dev' | 'standard' | 'high' | 'custom';
export type VideoCaptureMode = 'auto' | 'ScreenDC';

export interface VideoPreferences {
  /** 是否在对局监听时同步录制游戏画面（默认关闭） */
  enabled: boolean;
  preset: VideoPresetId;
  /** 采集方式：auto=窗口直采 WGC（防遮挡，推荐）；ScreenDC=屏幕截取（彻底避开 Win11/N卡高刷 WGC 遮挡卡顿，但会被前置窗遮挡） */
  captureMethod?: VideoCaptureMode;
  /** 目标宽度（0 表示保持游戏窗口原始分辨率） */
  width: number;
  /** 目标高度（0 表示保持游戏窗口原始分辨率） */
  height: number;
  /** 抓取帧率（1–60 fps） */
  fps: number;
  /** 目标视频码率（kbps，如 8000 = 8 Mbps） */
  bitrateKbps: number;
  /** 无 ffmpeg 回退 MJPEG 时的 JPEG 质量（40–98） */
  quality: number;
}

export const VIDEO_PRESETS: Record<Exclude<VideoPresetId, 'custom'>, Omit<VideoPreferences, 'enabled' | 'captureMethod'>> = {
  dev: {
    preset: 'dev',
    width: 960,
    height: 540,
    fps: 5,
    bitrateKbps: 1000,
    quality: 70,
  },
  standard: {
    preset: 'standard',
    width: 1280,
    height: 720,
    fps: 20,
    bitrateKbps: 2500,
    quality: 80,
  },
  high: {
    preset: 'high',
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateKbps: 5000,
    quality: 86,
  },
};

export const DEFAULT_VIDEO_PREFERENCES: VideoPreferences = {
  enabled: false,
  captureMethod: 'auto',
  ...VIDEO_PRESETS.standard,
};

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampEvenDim(v: unknown, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return n === 0 ? 0 : fallback;
  const clamped = Math.max(320, Math.min(3840, n));
  return clamped - (clamped % 2);
}

export function normalizeVideoPreferences(
  input: unknown,
  base: VideoPreferences = DEFAULT_VIDEO_PREFERENCES,
): VideoPreferences {
  if (!input || typeof input !== 'object') return { ...base };
  const raw = input as Partial<VideoPreferences>;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  const captureMethod: VideoCaptureMode =
    raw.captureMethod === 'ScreenDC' || raw.captureMethod === 'auto'
      ? raw.captureMethod
      : base.captureMethod === 'ScreenDC'
        ? 'ScreenDC'
        : 'auto';
  const presetRaw = raw.preset;
  const preset: VideoPresetId =
    presetRaw === 'dev' || presetRaw === 'standard' || presetRaw === 'high' || presetRaw === 'custom'
      ? presetRaw
      : base.preset;

  // 内置预设始终以当前预设参数为准（避免旧配置文件里残留过期码率）；仅 custom 保留自定义字段
  if (preset !== 'custom') {
    const p = VIDEO_PRESETS[preset];
    return {
      enabled,
      preset,
      captureMethod,
      width: p.width,
      height: p.height,
      fps: p.fps,
      bitrateKbps: p.bitrateKbps,
      quality: p.quality,
    };
  }

  const width = raw.width != null ? clampEvenDim(raw.width, base.width) : base.width;
  const height = raw.height != null ? clampEvenDim(raw.height, base.height) : base.height;
  return {
    enabled,
    preset,
    captureMethod,
    width: width === 0 || height === 0 ? 0 : width,
    height: width === 0 || height === 0 ? 0 : height,
    fps: clampInt(raw.fps ?? base.fps, 1, 60, base.fps),
    bitrateKbps: clampInt(raw.bitrateKbps ?? base.bitrateKbps, 500, 25000, base.bitrateKbps),
    quality: clampInt(raw.quality ?? base.quality, 40, 98, base.quality),
  };
}

export function loadVideoPreferences(file: string): VideoPreferences {
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizeVideoPreferences(saved, DEFAULT_VIDEO_PREFERENCES);
  } catch {
    return { ...DEFAULT_VIDEO_PREFERENCES };
  }
}

export function saveVideoPreferences(file: string, prefs: VideoPreferences): VideoPreferences {
  const clean = normalizeVideoPreferences(prefs, DEFAULT_VIDEO_PREFERENCES);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  return clean;
}
