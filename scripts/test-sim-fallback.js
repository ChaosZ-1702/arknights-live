// Exercise the actual worker and builtin data without local recordings.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SimWorkerHostClient } = require('../dist/main/sim-service');

const builtinRoot = path.resolve(__dirname, '../vendor/stronghold-sim');
const hostScript = path.resolve(__dirname, 'sim-worker-host.mjs');
const snapshot = {
  gameVersion: 'V3_1_1', modeId: 'mode_single_20', mapId: 'act3autochess_m03',
  seat: 1, isSelf: true, round: 1, currentRound: 1, phase: 'prep', isFutureWave: false,
  board: [{ uid: 1, chessId: 'chess_char_1_18_a', x: 2, y: 9, dir: 1, items: [] }],
  waveActions: [{ id: 'enemy_1007_slime', count: 2, index: 0 }],
};

function run(host, input) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('worker timed out')), 20000);
    host.run({
      id: host.nextId(), priority: 'high', snapshot: input, seeds: 4, seedOffset: 0,
      result: result => { clearTimeout(timeout); resolve(result); },
      error: error => { clearTimeout(timeout); reject(new Error(error)); },
    });
  });
}

async function test() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-sim-fallback-'));
  const logs = [], changes = [];
  fs.mkdirSync(path.join(tmp, 'server'));
  fs.writeFileSync(path.join(tmp, 'server', 'data.js'), ''); // passes discovery but missing modules
  const host = new SimWorkerHostClient({
    hostScript, spRoot: tmp, builtinRoot,
    onFallback: root => changes.push(root),
    onLog: (level, message, meta) => logs.push({ level, message, meta }),
  });
  try {
    const cancelled = host.nextId();
    host.run({
      id: cancelled, priority: 'low', snapshot, seeds: 4, seedOffset: 0,
      result: () => assert.fail('cancelled result'), error: () => assert.fail('cancelled error'),
    });
    host.cancel(cancelled);
    const [first, second] = await Promise.all([run(host, snapshot), run(host, snapshot)]);
    for (const result of [first, second]) {
      assert.equal(result.round, 1);
      assert.equal(result.seeds, 4);
      assert.equal(result.errors, 0);
      assert.equal(result.scheduledCount, 2);
    }
    assert.deepEqual(changes, [builtinRoot]);
    const failure = logs.find(l => l.message === 'worker failed');
    assert.equal(failure.meta.root, tmp);
    assert.match(failure.meta.reason, /ERR_MODULE_NOT_FOUND|Cannot find module/);
    assert(logs.some(l => l.message === 'worker ready' && l.meta.root === builtinRoot));
    await assert.rejects(run(host, { ...snapshot, mapId: 'missing-stage' }), /未知地图/);
    assert(logs.some(l => l.message === 'simulation failed' && l.meta.round === 1));
    assert.deepEqual(changes, [builtinRoot], 'builtin failure must not loop');
    assert.equal((await run(host, snapshot)).errors, 0);
    assert(!JSON.stringify(logs).includes('chess_char_'), 'no snapshot in logs');
    console.log('PASS external load failure, builtin retry, cancellation, queue, error log and recovery');
  } finally {
    host.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
test().catch(e => { console.error(e); process.exitCode = 1; });
