/**
 * 增量读 pcapng：dumpcap 边抓边写，我们边读。
 *
 * 只处理完整的块：文件末尾还没写完的半块不消费，下次从同一偏移继续。
 * 所以这个类是有状态的（offset / 字节序 / 各接口的时间精度）。
 */

import * as fs from 'node:fs';
import type { PcapPacket } from '../engine/pcapng';

const SHB = 0x0a0d0d0a;

export class PcapngTail {
  private offset = 0;
  private le = true;
  private linktypes: number[] = [];
  private tsres: number[] = [];

  constructor(private readonly file: string) {}

  /** 读自上次以来新增的完整包；没有新数据返回空数组。 */
  readNew(): PcapPacket[] {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.file);
    } catch {
      return [];
    }
    if (stat.size <= this.offset) return [];
    const want = Math.min(stat.size - this.offset, 64 * 1024 * 1024);
    const buf = Buffer.alloc(want);
    const fd = fs.openSync(this.file, 'r');
    try {
      const read = fs.readSync(fd, buf, 0, want, this.offset);
      if (read < want) return this.consume(buf.subarray(0, read));
    } finally {
      fs.closeSync(fd);
    }
    return this.consume(buf);
  }

  private consume(buf: Buffer): PcapPacket[] {
    const out: PcapPacket[] = [];
    let off = 0;
    while (off + 12 <= buf.length) {
      const btype = this.le ? buf.readUInt32LE(off) : buf.readUInt32BE(off);
      if (btype === SHB && off + 12 <= buf.length) {
        const magic = buf.subarray(off + 8, off + 12);
        this.le = magic[0] === 0x4d && magic[1] === 0x3c && magic[2] === 0x2b && magic[3] === 0x1a;
      }
      const blen = this.le ? buf.readUInt32LE(off + 4) : buf.readUInt32BE(off + 4);
      if (blen < 12 || off + blen > buf.length) break;   // 半块，等下次

      if (btype === 1) {
        // IDB：记录 linktype 与时间精度
        const body = buf.subarray(off + 8, off + blen - 4);
        const lt = body.readUInt16LE(0);
        let res = 1e6;
        let o = 8;
        while (o + 4 <= body.length) {
          const code = body.readUInt16LE(o);
          const olen = body.readUInt16LE(o + 2);
          if (code === 0) break;
          if (code === 9 && olen >= 1) {
            const v = body[o + 4];
            res = v & 0x80 ? 2 ** (v & 0x7f) : 10 ** v;
            break;
          }
          o += 4 + olen + ((4 - (olen % 4)) % 4);
        }
        this.linktypes.push(lt);
        this.tsres.push(res);
      } else if (btype === 6) {
        const body = buf.subarray(off + 8, off + blen - 4);
        const iface = body.readUInt32LE(0);
        const tsH = body.readUInt32LE(4);
        const tsL = body.readUInt32LE(8);
        const cap = body.readUInt32LE(12);
        const res = iface < this.tsres.length ? this.tsres[iface] : 1e6;
        out.push({
          ts: (tsH * 2 ** 32 + tsL) / res,
          linktype: this.linktypes[iface] ?? 1,
          data: Buffer.from(body.subarray(20, 20 + cap)),
        });
      }
      off += blen;
    }
    this.offset += off;
    return out;
  }
}
