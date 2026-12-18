/**
 * 极简 MJPEG-AVI 写入器：单文件、可拖进度条，不依赖 ffmpeg。
 *
 * 结构（RIFF）：
 *   RIFF <size> 'AVI '
 *     LIST 'hdrl'
 *       'avih'  <56> 主头（帧间隔、总帧数、画幅）
 *       LIST 'strl'
 *         'strh' <56> 流头（vids / MJPG / 帧率 / 帧数）
 *         'strf' <40> BITMAPINFOHEADER（biCompression='MJPG'）
 *     LIST 'movi'
 *       '00dc' <n> <jpeg> …（每帧一个块，4 字节对齐）
 *     'idx1' <16×n>  帧索引（offset/size），保证播放器能拖拽
 *
 * 先写占位头，收尾时回填 RIFF/movi/idx1 长度与帧数——所以文件必须用可定位的方式打开
 * （fs.openSync + writeSync(position)），不能用流式 append。
 */

import * as fs from 'node:fs';

function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v & 0xffff, 0);
  return b;
}

function fourcc(s: string): Buffer {
  return Buffer.from(s, 'latin1');
}

function chunk(id: string, body: Buffer): Buffer {
  const pad = body.length % 2;
  const head = Buffer.concat([fourcc(id), u32(body.length)]);
  return pad ? Buffer.concat([head, body, Buffer.alloc(1)]) : Buffer.concat([head, body]);
}

/** LIST 的 size 字段包含 'movi'/'hdrl' 这四个字节 */
function list(type: string, body: Buffer): Buffer {
  const inner = Buffer.concat([fourcc(type), body]);
  return Buffer.concat([fourcc('LIST'), u32(inner.length), inner]);
}

export interface AviOptions {
  file: string;
  width: number;
  height: number;
  fps: number;
}

export class MjpegAvi {
  private fd: number;
  private readonly width: number;
  private readonly height: number;
  private readonly fps: number;
  private frames: Array<{ off: number; size: number }> = [];
  private moviStart = 0;   // 'movi' 四字节所在偏移
  private moviSizeAt = 0;  // 待回填的 LIST 长度字段位置
  private pos = 0;
  private maxFrame = 0;
  private closed = false;

  constructor(opts: AviOptions) {
    this.width = opts.width;
    this.height = opts.height;
    this.fps = Math.max(1, Math.round(opts.fps));
    this.fd = fs.openSync(opts.file, 'w');
    this.writeHeader();
  }

  private write(buf: Buffer): void {
    fs.writeSync(this.fd, buf, 0, buf.length, this.pos);
    this.pos += buf.length;
  }

  private writeHeader(): void {
    const avih = Buffer.alloc(56);
    avih.writeUInt32LE(Math.round(1e6 / this.fps), 0);  // dwMicroSecPerFrame
    avih.writeUInt32LE(0, 4);                            // dwMaxBytesPerSec（未知，先 0）
    avih.writeUInt32LE(0, 8);                            // dwPaddingGranularity
    avih.writeUInt32LE(0x10, 12);                        // dwFlags = AVIF_HASINDEX
    avih.writeUInt32LE(0, 16);                           // dwTotalFrames（回填）
    avih.writeUInt32LE(0, 20);                           // dwInitialFrames
    avih.writeUInt32LE(1, 24);                           // dwStreams
    avih.writeUInt32LE(this.width * this.height * 3, 28); // dwSuggestedBufferSize
    avih.writeUInt32LE(this.width, 32);
    avih.writeUInt32LE(this.height, 36);
    // 40..55 dwReserved[4]

    const strh = Buffer.alloc(56);
    fourcc('vids').copy(strh, 0);
    fourcc('MJPG').copy(strh, 4);
    strh.writeUInt32LE(0, 8);            // dwFlags
    strh.writeUInt16LE(0, 12);           // wPriority
    strh.writeUInt16LE(0, 14);           // wLanguage
    strh.writeUInt32LE(0, 16);           // dwInitialFrames
    strh.writeUInt32LE(1, 20);           // dwScale
    strh.writeUInt32LE(this.fps, 24);    // dwRate
    strh.writeUInt32LE(0, 28);           // dwStart
    strh.writeUInt32LE(0, 32);           // dwLength（回填）
    strh.writeUInt32LE(this.width * this.height * 3, 36);
    strh.writeUInt32LE(0xffffffff, 40);  // dwQuality = -1（默认）
    strh.writeUInt32LE(0, 44);           // dwSampleSize
    strh.writeInt16LE(0, 48);            // rcFrame.left
    strh.writeInt16LE(0, 50);
    strh.writeInt16LE(this.width, 52);
    strh.writeInt16LE(this.height, 54);

    const strf = Buffer.alloc(40);
    strf.writeUInt32LE(40, 0);           // biSize
    strf.writeInt32LE(this.width, 4);
    strf.writeInt32LE(this.height, 8);   // 正数 = 自上而下
    strf.writeUInt16LE(1, 12);           // biPlanes
    strf.writeUInt16LE(24, 14);          // biBitCount
    fourcc('MJPG').copy(strf, 16);       // biCompression
    strf.writeUInt32LE(this.width * this.height * 3, 20);

    const hdrl = list('hdrl', Buffer.concat([chunk('avih', avih), list('strl', Buffer.concat([chunk('strh', strh), chunk('strf', strf)]))]));

    // RIFF 长度回填位置 = 4；'movi' LIST 长度回填位置 = 4(RIFF size) + 4('AVI ') + hdrl.length + 4('LIST') + 4(size)
    this.write(fourcc('RIFF'));
    this.write(u32(0));
    this.write(fourcc('AVI '));
    this.write(hdrl);

    this.moviSizeAt = this.pos + 4;      // LIST 'movi' 之后是 size 字段
    this.write(fourcc('LIST'));
    this.write(u32(0));                  // 回填
    this.moviStart = this.pos;
    this.write(fourcc('movi'));
  }

  /** 追加一帧 JPEG。返回 false 表示这一帧被跳过（尺寸不符/写失败）。 */
  addJpeg(jpeg: Buffer): boolean {
    if (this.closed || !jpeg.length) return false;
    const off = this.pos;
    const body = chunk('00dc', jpeg);
    this.write(body);
    this.frames.push({ off, size: jpeg.length });
    if (jpeg.length > this.maxFrame) this.maxFrame = jpeg.length;
    return true;
  }

  get frameCount(): number {
    return this.frames.length;
  }

  get bytes(): number {
    return this.pos;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;

    // idx1：offset 相对 'movi' 四字节（即 moviStart），指向块的 '00dc' 四字节
    const idxEntries = this.frames.map((f) => {
      const rel = f.off - this.moviStart;
      return Buffer.concat([fourcc('00dc'), u32(0x10), u32(rel), u32(f.size)]);
    });
    const idx = Buffer.concat(idxEntries);
    const idxChunk = chunk('idx1', idx);
    this.write(idxChunk);

    const moviLen = this.pos - idxChunk.length - (this.moviSizeAt + 4);
    fs.writeSync(this.fd, u32(moviLen), 0, 4, this.moviSizeAt);
    fs.writeSync(this.fd, u32(this.pos - 8), 0, 4, 4);

    // 回填总帧数：'RIFF'+size+'AVI ' = 12，'LIST'+size+'hdrl' = 12，'avih'+size = 8 → 数据从 32 开始
    const avihAt = 32;
    fs.writeSync(this.fd, u32(this.frames.length), 0, 4, avihAt + 16);
    // strh 数据起点 = avih 数据起点 + 56 + ('LIST'+size+'strl')12 + ('strh'+size)8
    const strhAt = avihAt + 56 + 12 + 8;
    fs.writeSync(this.fd, u32(this.frames.length), 0, 4, strhAt + 32);

    fs.closeSync(this.fd);
  }
}
