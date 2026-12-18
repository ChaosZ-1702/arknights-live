/** 游戏盟约字形：按当前赛季 bondId 下载 PRTS 的透明图标，保存本地供离线显示。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const root = path.resolve(__dirname, '..');
const definitions = JSON.parse(fs.readFileSync(path.join(root, 'data/covenants.zh_CN.json'), 'utf8'));
const destination = path.join(root, 'assets/covenant-icons');
const entries = Object.entries(definitions).map(([id, value]) => {
  const file = `卫戍协议：盟约_icon_${id}.png`;
  const hash = crypto.createHash('md5').update(file).digest('hex');
  return { id, name: value.name, url: `https://media.prts.wiki/${hash[0]}/${hash.slice(0, 2)}/${encodeURIComponent(file)}` };
});
const valid = file => fs.existsSync(file) && fs.readFileSync(file).subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
(async () => {
  fs.mkdirSync(destination, { recursive: true });
  const queue = [...entries];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const entry = queue.shift();
      const file = path.join(destination, `${entry.id}.png`);
      if (valid(file)) continue;
      const temp = file + '.download';
      try {
        await run('curl.exe', ['--fail', '-sS', '-L', '--retry', '1', '--connect-timeout', '8', '--max-time', '25', entry.url, '-o', temp], { windowsHide: true });
        if (!valid(temp)) throw new Error(`${entry.id}: invalid PNG`);
        fs.renameSync(temp, file);
      } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    }
  }));
  fs.writeFileSync(path.join(destination, 'sources.json'), JSON.stringify(entries, null, 2) + '\n');
  console.log(`PASS ${entries.length} covenant icons saved locally`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
