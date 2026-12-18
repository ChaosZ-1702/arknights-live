/**
 * pcapng 读取：只取 EPB（增强包块），返回 (时间戳, linktype, 原始帧)。
 * 与 Python 版 read_pcapng_ts 一致：支持小端/大端 SHB、IDB 的时间分辨率选项。
 */

export interface PcapPacket {
  /** 秒（含小数） */
  ts: number;
  linktype: number;
  data: Buffer;
}

const SHB = 0x0a0d0d0a;

export function readPcapng(file: Buffer): PcapPacket[] {
  const out: PcapPacket[] = [];
  const linktypes: number[] = [];
  const tsres: number[] = [];
  let off = 0;
  let le = true;
  while (off + 12 <= file.length) {
    const btype = le ? file.readUInt32LE(off) : file.readUInt32BE(off);
    if (btype === SHB) {
      const magic = file.subarray(off + 8, off + 12);
      le = magic[0] === 0x4d && magic[1] === 0x3c && magic[2] === 0x2b && magic[3] === 0x1a;
    }
    const blen = le ? file.readUInt32LE(off + 4) : file.readUInt32BE(off + 4);
    if (blen < 12 || off + blen > file.length) break;
    const body = file.subarray(off + 8, off + blen - 4);
    if (btype === 1) {
      // IDB
      const lt = body.readUInt16LE(0);
      linktypes.push(lt);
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
      tsres.push(res);
    } else if (btype === 6) {
      // EPB
      const iface = body.readUInt32LE(0);
      const tsH = body.readUInt32LE(4);
      const tsL = body.readUInt32LE(8);
      const cap = body.readUInt32LE(12);
      const r = iface < tsres.length ? tsres[iface] : 1e6;
      const ts = (tsH * 2 ** 32 + tsL) / r;
      out.push({
        ts,
        linktype: linktypes[iface] ?? 1,
        data: body.subarray(20, 20 + cap),
      });
    }
    off += blen;
  }
  return out;
}
