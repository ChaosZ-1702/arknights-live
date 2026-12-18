/**
 * 批量按「时间戳_策略_盟约简写_通过情况」重命名 records/ 下的历史对局，
 * 并同步重命名 records/markers/ 与 records/drafts/ 中的配套文件。
 * 用法：node scripts/rename-records.js [--dry-run]
 */
const fs = require('node:fs');
const path = require('node:path');
const { loadChessData } = require('../dist/engine/chess');
const { readRecord } = require('../dist/engine/record');
const { buildMatchReview, suggestRecordName } = require('../dist/engine/review');

const root = path.resolve(__dirname, '..');
const recordsDir = path.join(root, 'records');
const markersDir = path.join(recordsDir, 'markers');
const draftsDir = path.join(recordsDir, 'drafts');
const dryRun = process.argv.includes('--dry-run');

const chess = loadChessData(root);
const files = fs.readdirSync(recordsDir)
  .filter((f) => f.endsWith('.jsonl'))
  .sort();

const used = new Set();
const plan = [];

for (const fname of files) {
  const full = path.join(recordsDir, fname);
  const oldBase = fname.replace(/\.jsonl$/i, '');
  const rec = readRecord(full);
  const rev = buildMatchReview(rec, chess);
  let targetBase = suggestRecordName(rev);
  if (!targetBase) targetBase = oldBase;
  let candidate = targetBase;
  let seq = 2;
  while (used.has(candidate)) {
    candidate = `${targetBase}_${seq++}`;
  }
  used.add(candidate);
  plan.push({
    oldBase,
    newBase: candidate,
    oldPath: full,
    newPath: path.join(recordsDir, `${candidate}.jsonl`),
  });
}

let renamed = 0;
for (const item of plan) {
  const same = item.oldBase === item.newBase;
  console.log(`${same ? '[KEEP]' : dryRun ? '[PLAN]' : '[RENAME]'} ${item.oldBase}  ->  ${item.newBase}`);
  if (same || dryRun) continue;

  fs.renameSync(item.oldPath, item.newPath);
  const oldMarker = path.join(markersDir, `${item.oldBase}.jsonl`);
  const newMarker = path.join(markersDir, `${item.newBase}.jsonl`);
  if (fs.existsSync(oldMarker) && oldMarker !== newMarker) {
    fs.renameSync(oldMarker, newMarker);
    console.log(`   + marker: ${path.basename(oldMarker)} -> ${path.basename(newMarker)}`);
  }
  const oldDraft = path.join(draftsDir, `${item.oldBase}.json`);
  const newDraft = path.join(draftsDir, `${item.newBase}.json`);
  if (fs.existsSync(oldDraft) && oldDraft !== newDraft) {
    fs.renameSync(oldDraft, newDraft);
    console.log(`   + draft:  ${path.basename(oldDraft)} -> ${path.basename(newDraft)}`);
  }
  renamed++;
}

console.log(`\n${dryRun ? 'Dry-run complete' : `Done: ${renamed} record(s) renamed`} (${plan.length} total).`);
