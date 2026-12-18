import * as fs from 'node:fs';
import * as path from 'node:path';

export interface BuildFeatures {
  /** 是否开启开发者功能（复盘攻略工作台、预览模式、开发者原始收包视图等）。用户发行包默认 false。 */
  devFeatures: boolean;
  channel: 'dev' | 'user';
}

export function resolveBuildFeatures(opts: {
  appRoot: string;
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
}): BuildFeatures {
  const env = opts.env ?? process.env;
  const envFlag = (env.AK_DEV_FEATURES ?? '').trim().toLowerCase();
  if (envFlag === '1' || envFlag === 'true') {
    return { devFeatures: true, channel: 'dev' };
  }
  if (envFlag === '0' || envFlag === 'false') {
    return { devFeatures: false, channel: 'user' };
  }

  const metaFile = path.join(opts.appRoot, 'dist', 'build-features.json');
  try {
    if (fs.existsSync(metaFile)) {
      const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (typeof raw?.devFeatures === 'boolean') {
        return {
          devFeatures: raw.devFeatures,
          channel: raw.devFeatures ? 'dev' : 'user',
        };
      }
    }
  } catch {
    /* ignore malformed build-features.json */
  }

  // 本地开发运行默认开启全部开发者功能；打包态未带特征文件时默认保守走用户版
  const devFeatures = !opts.isPackaged;
  return { devFeatures, channel: devFeatures ? 'dev' : 'user' };
}
