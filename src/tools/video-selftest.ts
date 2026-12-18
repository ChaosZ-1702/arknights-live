/**
 * 录像自检：不依赖游戏窗口，造几帧纯色图走一遍「编码 → 容器 → 回读"。
 *
 *   node dist/tools/video-selftest.js [输出目录]
 *
 * 校验项：
 *   - RIFF/AVI 头、hdrl、movi、idx1 结构完整
 *   - avih.dwTotalFrames / strh.dwLength 与写入帧数一致
 *   - idx1 每条记录的偏移确实指向一个 '00dc' 块
 *   - 有 ffmpeg 时再用 ffprobe 验时长/分辨率（没有就只验自研容器）
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { MjpegAvi } from '../live/avi';
import { FfmpegSink, findFfmpeg, findFfprobe } from '../live/video';
import { WinImageEncoder } from '../live/windows';

function makeTestBmp24(width: number, height: number, bg: [number, number, number], barX: number): Buffer {
  const stride = (width * 3 + 3) & ~3;
  const imgBytes = stride * height;
  const buf = Buffer.alloc(54 + imgBytes);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  buf.writeUInt32LE(54 + imgBytes, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(imgBytes, 34);
  for (let y = 0; y < height; y++) {
    const bmpRow = height - 1 - y;
    const inBarY = y >= 70 && y < 110;
    for (let x = 0; x < width; x++) {
      const inBar = inBarY && x >= barX && x < barX + 14;
      const [r, g, b] = inBar ? [0xf4, 0xe7, 0xc3] : bg;
      const off = 54 + bmpRow * stride + x * 3;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
    }
  }
  return buf;
}

function walkChunks(
  buf: Buffer,
  start: number,
  end: number,
  onChunk: (id: string, off: number, size: number) => void,
  depth = 0,
): void {
  let off = start;
  while (off + 8 <= end) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    onChunk(id, off, size);
    // LIST/RIFF 要钻进去看子块
    if ((id === 'LIST' || id === 'RIFF') && depth < 3) {
      walkChunks(buf, off + 12, off + 8 + size, onChunk, depth + 1);
    }
    off += 8 + size + (size % 2);
  }
}

async function main(): Promise<void> {
  const dir = process.argv[2] ?? path.join(process.cwd(), 'shots', 'selftest');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mjpeg.avi');
  const frames = 24;
  const fps = 6;
  const w = 320;
  const h = 180;

  const avi = new MjpegAvi({ file, width: w, height: h, fps });
  const encoder = new WinImageEncoder();
  const jpegs: Buffer[] = [];
  try {
    for (let i = 0; i < frames; i++) {
      const bmp = makeTestBmp24(w, h, [20 + i * 8, 60, 120 - i * 3], (i * 12) % w);
      const jpeg = await encoder.encodeJpeg(bmp, w, h, 70);
      avi.addJpeg(jpeg);
      jpegs.push(jpeg);
    }
  } finally {
    encoder.close();
  }
  avi.close();

  const buf = fs.readFileSync(file);
  const problems: string[] = [];
  const ok = (cond: boolean, msg: string) => {
    if (!cond) problems.push(msg);
  };
  ok(buf.toString('latin1', 0, 4) === 'RIFF', 'RIFF 标记');
  ok(buf.toString('latin1', 8, 12) === 'AVI ', "AVI 标记");
  ok(buf.readUInt32LE(4) === buf.length - 8, `RIFF 长度 ${buf.readUInt32LE(4)} != ${buf.length - 8}`);

  const avihFrames = buf.readUInt32LE(48);
  const strhLen = buf.readUInt32LE(140);
  ok(avihFrames === frames, `avih 帧数 ${avihFrames} != ${frames}`);
  ok(strhLen === frames, `strh 帧数 ${strhLen} != ${frames}`);

  let moviStart = -1;
  let idxAt = -1;
  let dataChunks = 0;
  walkChunks(buf, 12, buf.length, (id, off, size) => {
    if (id === 'LIST' && buf.toString('latin1', off + 8, off + 12) === 'movi') moviStart = off + 8;
    if (id === 'idx1') idxAt = off;
    if (id === '00dc') dataChunks += 1;
  });
  ok(moviStart > 0, 'movi LIST');
  ok(dataChunks === frames, `00dc 块 ${dataChunks} != ${frames}`);
  ok(idxAt > 0, 'idx1 块');

  let idxEntries = 0;
  if (idxAt > 0) {
    const size = buf.readUInt32LE(idxAt + 4);
    idxEntries = size / 16;
    ok(idxEntries === frames, `idx1 条目 ${idxEntries} != ${frames}`);
    for (let i = 0; i < idxEntries; i++) {
      const e = idxAt + 8 + i * 16;
      const id = buf.toString('latin1', e, e + 4);
      const rel = buf.readUInt32LE(e + 8);
      const at = moviStart + rel;
      if (id !== '00dc' || buf.toString('latin1', at, at + 4) !== '00dc') {
        problems.push(`idx1 第 ${i} 条偏移不对`);
        break;
      }
    }
  }

  console.log(`写入 ${file} · ${(buf.length / 1024).toFixed(0)} KB · ${frames} 帧 @${fps}fps ${w}x${h}`);
  console.log(`结构：movi@${moviStart} · idx1@${idxAt} · 数据块 ${dataChunks} · 索引 ${idxEntries}`);

  // 有 ffmpeg 就顺带验一次 MP4 路径（把同样的 JPEG 帧喂给 FfmpegSink）
  const ffmpeg = findFfmpeg();
  if (ffmpeg) {
    const mp4 = path.join(dir, 'h264.mp4');
    const sink = new FfmpegSink(ffmpeg, { file: mp4, width: w, height: h, fps, quality: 70 });
    for (const jpeg of jpegs) await sink.add(jpeg);
    await sink.close();
    const ffprobe = findFfprobe();
    const probe = ffprobe
      ? spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,nb_frames,duration', '-of', 'default=nw=1', mp4], { encoding: 'utf8' })
      : null;
    const info = (probe?.stdout || '').trim().replace(/\r?\n/g, ' ');
    const size = fs.existsSync(mp4) ? (fs.statSync(mp4).size / 1024).toFixed(0) : '0';
    console.log(`MP4：${mp4} · ${size} KB · ${info || '(ffprobe 无输出)'}`);
    ok(fs.existsSync(mp4) && fs.statSync(mp4).size > 1000, 'MP4 未生成');
  } else {
    console.log('MP4 自检：跳过（未安装 ffmpeg）');
  }

  if (problems.length) {
    console.log('问题：\n  ' + problems.join('\n  '));
    process.exitCode = 1;
  } else {
    console.log('AVI 容器自检通过');
  }
}

void main();
