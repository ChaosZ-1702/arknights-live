/** 按时间戳前缀定位 records/ 中的对局文件，避免智能重命名导致测试失效。 */
const fs = require('node:fs');
const path = require('node:path');

const RECORDS_DIR = path.resolve(__dirname, '..', 'records');

function resolveRecord(prefixOrName) {
  const exact = path.join(RECORDS_DIR, prefixOrName);
  if (fs.existsSync(exact)) return exact;
  const key = prefixOrName.replace(/(_live|_sample)?\.jsonl$/i, '').replace(/_联合终极$/, '');
  const hit = fs.readdirSync(RECORDS_DIR)
    .filter((f) => f.endsWith('.jsonl'))
    .sort()
    .find((f) => f.startsWith(key));
  if (!hit) throw new Error(`找不到前缀为 "${prefixOrName}" 的对局记录`);
  return path.join(RECORDS_DIR, hit);
}

module.exports = { resolveRecord };
