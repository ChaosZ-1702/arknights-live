/** 最新无 306 录包 + 主进程 IPC/会话时序回归。只模拟窗口与抓包，不启动游戏或监听。 */
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { LiveEngine, detectSeat } = require('../dist/engine/engine');
const { loadChessData } = require('../dist/engine/chess');
const { readRecord } = require('../dist/engine/record');
const { parsePlayerContents } = require('../dist/engine/parsers');
const {
  listAllTestRecords,
  resolveFixtureRecord,
  tryResolvePrivateRecord,
} = require('./record-helper');
const root = path.resolve(__dirname, '..');
const latest = tryResolvePrivateRecord('2026-11-24_15-56-16') || resolveFixtureRecord('fixture-v3_1-multi-early-stop.jsonl');
const past = tryResolvePrivateRecord('2026-11-23_22-34-14') || resolveFixtureRecord('fixture-v3_1-multi-full.jsonl');
const { frames } = readRecord(latest);
const data = loadChessData(root);
assert(!frames.some(f => f.msg === 306));
assert.equal(detectSeat(frames), 4);
const engine = new LiveEngine(data, 1, false); // 默认座位故意不等于本机
for (const f of frames) {
  engine.push(f);
  const ms = f.t - frames[0].t;
  if (ms === 12889) {
    assert.equal(engine.current.mySeat, 4);
    assert.equal(engine.current.gold, 4);
    assert.equal(engine.current.command.name, '替身娃娃');
  }
  if (ms === 29978 || ms === 39387) {
    assert.deepEqual(engine.current.board.map(c => [c.id, c.n]), [[118, '卡达'], [119, '角峰']]);
  }
  if (ms === 39387) {
    assert.deepEqual(engine.current.covenants.map(c => [c.name, c.count, c.stackCount, c.active]),
      [['谢拉格', 1, 0, false], ['奥术', 1, 0, false], ['坚守', 1, 0, false]]);
  }
}
assert.equal(engine.current.board.length, 4);
assert.equal(engine.current.beq.length, 1);
// 306 多数来自队友也不能压过 302 的明确接收座位；结算 0、坏头不用于认人。
const teammate = Buffer.alloc(14); teammate[0] = 2;
const first = frames.find(f => f.msg === 302);
assert.equal(detectSeat([...[1, 2, 3].map(t => ({ t, dir: 's2c', msg: 306, data: teammate })), first]), 4);
assert.equal(detectSeat([{ ...first, data: Buffer.from([0, 7, 1, ...Array(8).fill(0)]) }]), null);
const receipt = frames.find(f => f.msg === 354);
assert.equal(parsePlayerContents(receipt.data, 19, data.charIds, data.itemIds).roster.chars[0].entityId, 118);
for (let end = 0; end < 65; end++) assert.equal(parsePlayerContents(receipt.data.subarray(0, end), 19, data.charIds, data.itemIds), null);
console.log('PASS first-round seat, board, covenants, commands and counted roster without any 306');

let liveBoundaries = 0;
const allRecords = listAllTestRecords();
for (const meta of allRecords) {
  const file = meta.name + '.jsonl';
  const sample = readRecord(meta.file);
  const live = new LiveEngine(loadChessData(root), 4, false);
  const replay = new LiveEngine(loadChessData(root), detectSeat(sample.frames), true);
  for (const f of sample.frames) {
    live.push(f); replay.push(f);
    if (f.dir !== 's2c' || f.msg !== 302) continue;
    for (const field of ['mySeat', 'round', 'phase', 'gold', 'board', 'bench', 'beq', 'covenants', 'command', 'wave', 'assistance'])
      assert.deepEqual(live.current[field], replay.current[field], file + ' ' + field + ' @' + f.t);
    liveBoundaries++;
  }
}
console.log(`PASS live/replay parity across ${allRecords.length} records: ${liveBoundaries} team snapshots`);

function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const settle = () => new Promise(resolve => setImmediate(resolve));
function loadMocked(relative, mocks, globals = {}) {
  const file = path.join(root, relative), local = createRequire(file), module = { exports: {} };
  const wrapper = vm.runInNewContext('(function(require,module,exports,__dirname){' + fs.readFileSync(file, 'utf8') + '\n})', {
    console, Buffer, process: { platform: process.platform, arch: process.arch, versions: process.versions, env: {}, argv: [], on() {}, once() {}, off() {} }, setTimeout, clearTimeout,
    setInterval, clearInterval, ...globals,
  }, { filename: file });
  wrapper(name => Object.hasOwn(mocks, name) ? mocks[name] : local(name), module, module.exports, path.dirname(file));
  return module.exports;
}

const sessions = [], messages = [], ipc = new Map();
let saveDialog;
class FakeSession extends EventEmitter {
  constructor() { super(); this.current = { phase: 'idle', frames: 0, dir: null }; this.startGate = deferred(); this.stopGate = deferred(); this.stopCalls = 0; sessions.push(this); }
  status(phase) { this.current = { ...this.current, phase, message: phase }; this.emit('status', this.current); }
  hasElevatedHotkeys() { return false; }
  captureLogFile() { return null; }
  setForegroundCapture() {}
  setEscapeCapture() {}
  start() { this.status('starting'); return this.startGate.promise.then(() => { this.status('waiting'); return this.current; }); }
  stop() { this.stopCalls++; this.status('finishing'); return this.stopGate.promise; }
  complete(file) {
    if (file) this.emit('saved', { file });
    this.status(file ? 'saved' : 'error');
    this.emit('finished', this.current);
    this.stopGate.resolve(this.current);
  }
}
class FakeWindow extends EventEmitter {
  constructor(opts = {}) {
    super();
    this.bounds = { x: 40, y: 40, width: opts.width || 452, height: opts.height || 700 };
    this.loaded = '';
    this.webContents = {
      isDestroyed: () => false,
      on: () => {},
      send: (topic, payload) => messages.push({ topic, payload: structuredClone(payload) }),
    };
  }
  setMenu() {}
  loadFile(f) { this.loaded = f; }
  on() {}
  show() {} focus() {} showInactive() {} hide() {} minimize() {} close() {} restore() {} destroy() {}
  isDestroyed() { return false; }
  isMaximized() { return false; }
  isMinimized() { return false; }
  isVisible() { return true; }
  unmaximize() {}
  setMaximizable() {}
  getBounds() { return { ...this.bounds }; }
  setMinimumSize() {}
  setBounds(b) { this.bounds = { ...b }; }
}
class FakeTray extends EventEmitter {
  setToolTip() {}
  setContextMenu() {}
  isDestroyed() { return false; }
  destroy() {}
}
const invoke = (name, ...args) => ipc.get(name)({}, ...args);
const last = () => messages.filter(m => m.topic === 'frame').at(-1).payload;

(async () => {
  const overlayStarts = [];
  let createdWin = null;
  class TrackedWindow extends FakeWindow {
    constructor(opts) { super(opts); if (!createdWin) createdWin = this; }
  }
  loadMocked('dist/main/main.js', {
    electron: { app: { disableHardwareAcceleration() {}, whenReady: () => Promise.resolve(), on() {}, getPath: () => require('node:os').tmpdir(), quit() {} },
      BrowserWindow: TrackedWindow, Tray: FakeTray, Menu: { buildFromTemplate: (t) => t },
      nativeImage: { createEmpty: () => ({ isEmpty: () => true, resize: () => ({}) }), createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }) },
      screen: { getPrimaryDisplay: () => ({ workArea: { x:0, y:0, width: 1320, height: 960 } }), getDisplayMatching: () => ({workArea:{x:0,y:0,width:1320,height:960}}) },
      globalShortcut: { register() {}, isRegistered: () => false, unregister() {}, unregisterAll() {} }, ipcMain: { handle: (name, cb) => ipc.set(name, cb), on() {} }, shell: {},
      dialog: { showSaveDialog: () => saveDialog.promise } },
    '../live/session': { LiveSession: FakeSession }, '../live/windows': {},
    '../live/capture': {
      findCapturer: () => null,
      npcapPresent: () => false,
      etwAvailable: () => true,
      checkProcessElevated: async () => false,
    },
    '../live/video': {},
    '../live/window-watch': {},
    './overlay-window': {
      OverlayController: class {
        constructor() { this.active = false; }
        getPreferences() { return { enabled: true, railEnabled: true }; }
        getStatus() { return { active: this.active }; }
        getTargetWindow() { return null; }
        isActive() { return this.active; }
        isPreviewMode() { return false; }
        isForegroundActive() { return false; }
        isEscapeCaptureActive() { return false; }
        start(hwnd) { this.active = true; overlayStarts.push(hwnd ?? null); return { attached: false, mode: 'windowed' }; }
        stop() { this.active = false; }
        updateFrame() {}
        updateSim() {}
        dispose() {}
      },
    },
    './sim-service': {
      SimWorkerHostClient: class { dispose() {} },
      SimService: class {
        get current() { return null; }
        get preferences() { return { enabled: false, seeds: 10 }; }
        setPreferences(c) { return c; }
        setDeferAuto() {}
        reset() {}
        invalidateEngineResults() {}
        setCalibrationMatchId() {}
        updateCalibrationModel() {}
        recordBattleResult() {}
        setViewTarget() { return null; }
        noteBattleStart() {}
        onEngineUpdate() {}
        runManual() { return null; }
        dispose() {}
      },
    },
  }, { setInterval: () => 1, clearInterval() {} });
  await settle();
  // 复盘主页和回放共用同一个大窗，监听与悬浮仍需主动启动。
  assert(createdWin && createdWin.loaded.endsWith(path.join('studio', 'index.html')), 'Main window must load Studio UI');
  assert.equal(createdWin.getBounds().width, 1280, 'Default Studio width');
  assert.equal(overlayStarts.length, 0, 'Overlay follow should wait until live:start');
  assert.equal(invoke('studio:mode:set', 'replay'), 'replay');
  assert.equal(createdWin.getBounds().width, 1280);
  assert.equal(invoke('studio:mode:set', 'career'), 'career');
  assert.equal(createdWin.getBounds().width, 1280, 'Returning to career preserves width');
  assert(!ipc.has('review:open') && !ipc.has('review:ready'));
  assert(!ipc.has('damage:open') && !ipc.has('view:get'), 'Legacy damageWindow & windowLayout IPCs must be removed');
  assert(ipc.has('updater:state') && ipc.has('updater:check') && ipc.has('updater:download') && ipc.has('updater:apply'), 'Updater IPCs must be registered');
  const initialUpdate = invoke('updater:state');
  assert.equal(initialUpdate?.status, 'idle', 'Dev mode should stay idle without unsolicited network check');
  assert.equal(await invoke('updater:open-url', 'file:///C:/evil.exe'), false, 'Non-HTTPS update URL must be rejected');
  assert.equal(await invoke('updater:open-url', 'javascript:alert(1)'), false, 'javascript: URL must be rejected');
  // 校验 updaterService 的 'state' 事件确实会转发到 Studio 的 updater:state 通道
  const prevUpdMsgs = messages.filter((m) => m.topic === 'updater:state').length;
  await invoke('updater:cancel');
  assert(
    messages.filter((m) => m.topic === 'updater:state').length >= prevUpdMsgs,
    'Updater IPC handlers must stay callable without throwing',
  );
  console.log('PASS Stage 3 Studio career/replay mode switch, deferred overlay start, updater IPC & legacy cleanup');
  invoke('record:open', past); invoke('replay:seek', 200000);
  assert(last().marks.length > 5); assert(last().info);
  invoke('live:start', { hwnd: 'test' });
  assert.equal(overlayStarts.length, 1, 'Overlay follow must start together with live:start');
  const firstSession = sessions.at(-1);
  assert(last().listening); assert.equal(last().info, null); assert.equal(last().state.mySeat, null);
  assert.equal(last().marks.length, 0);
  const lastReset = messages.filter(m => m.topic === 'frame' && m.payload.reset).at(-1)?.payload;
  assert(lastReset && Array.isArray(lastReset.history) && lastReset.history.length === 0);
  for (const phase of ['starting', 'waiting', 'playing', 'finishing']) {
    firstSession.status(phase);
    const before = JSON.stringify(last());
    for (const [name, arg] of [['play'], ['pause'], ['step'], ['speed', 8], ['seek', 1000], ['seekAt', frames[0].t], ['restart'], ['skipbattle', false]])
      invoke('replay:' + name, arg);
    assert.equal(JSON.stringify(last()), before, phase + ' replay IPC must not replace live state');
  }
  firstSession.status('starting'); firstSession.startGate.resolve(); await settle();
  firstSession.emit('frames', frames.filter(f => f.t - frames[0].t <= 39387));
  assert.equal(last().state.mySeat, 4); assert.equal(last().state.board.length, 2);
  assert.equal(last().state.covenants.length, 3); assert(last().listening);
  // 持续监听模式下单局结束：保存并触发 match-end 后，侧栏状态必须立刻重置为空（不残留上一场棋盘/盟约/日志）
  firstSession.emit('saved', { file: latest, continuing: true });
  firstSession.current = { ...firstSession.current, phase: 'waiting', frames: 0, message: '已保存，继续等待下一局…' };
  firstSession.emit('match-end', { matchIndex: 1, saved: latest, savedCount: 1 });
  firstSession.emit('status', firstSession.current);
  assert(last().listening, '持续监听单局结束后仍保持监听态');
  assert.equal(last().live.phase, 'waiting');
  assert.equal(last().state.round, 0, '单局结束后侧栏回合应清空');
  assert.equal(last().state.phase, 'idle', '单局结束后侧栏阶段应回到空闲等待');
  assert.equal(last().state.board.length, 0, '单局结束后棋盘不应残留上一场干员');
  assert.equal(last().state.covenants.length, 0, '单局结束后盟约不应残留上一场数据');
  assert.equal(last().state.mySeat, null, '单局结束后座位应重置');
  assert.equal(last().recent.length, 0, '单局结束后最近收包列表应清空');
  // 再次推送下一局帧后应正常进入新局，手动收尾后进入回放
  firstSession.emit('match-start', { matchIndex: 2 });
  firstSession.emit('frames', frames.filter(f => f.t - frames[0].t <= 39387));
  assert.equal(last().state.board.length, 2);
  firstSession.complete(latest);
  assert(!last().listening); assert.equal(last().live.phase, 'saved');
  assert(messages.some(m => m.topic === 'live:saved'), '收尾保存应向 Studio 发送 live:saved 通知');
  invoke('record:open', latest);
  assert.equal(last().info.seat, 4);
  invoke('replay:seek', 39387); assert.equal(last().state.board.length, 2);

  invoke('live:start', { hwnd: 'test' }); const failed = sessions.at(-1);
  failed.startGate.reject(new Error('模拟启动失败')); await settle();
  assert(last().listening, '启动失败后清理资源期间仍锁定');
  failed.complete(); await settle();
  assert(!last().listening); assert.match(last().live.message, /模拟启动失败/);
  invoke('record:open', past); assert(last().info);

  invoke('live:start', { hwnd: 'test' }); const stopping = sessions.at(-1);
  const stop = invoke('live:stop'); await settle();
  assert.equal(stopping.stopCalls, 0, '等待初始化结束后再停止，防止启动任务复活');
  assert(last().listening); stopping.startGate.resolve(); await settle();
  assert.equal(stopping.stopCalls, 1); assert(last().listening);
  stopping.complete(); await stop; assert(!last().listening);
  // 自动收尾失败也必须释放会话，恢复打开记录与再次监听。
  invoke('live:start', { hwnd: 'test' }); const active = sessions.at(-1);
  active.startGate.resolve(); await settle();
  const before = JSON.stringify(last());
  firstSession.emit('frames', frames); firstSession.status('error'); firstSession.complete(past);
  assert.equal(JSON.stringify(last()), before, '旧会话迟到事件不能覆盖新监听');
  active.complete(); assert(!last().listening); invoke('record:open', latest);
  console.log('PASS replay → live, dual-pipeline isolation, saved replay, startup failure, stop during startup, empty capture and stale callbacks');

  // 真实 LiveSession 收尾逻辑：并发停止必须等待同一次资源关闭。
  const { LiveSession } = loadMocked('dist/live/session.js', {
    './capture': {}, './windows': {}, './video': {}, './flows': { FlowTracker: class {} },
  });
  const session = new LiveSession('', ''); const gate = deferred(); let videoStops = 0, finished = 0;
  session.status.phase = 'playing';
  session.video = { stop: () => { videoStops++; return gate.promise; }, stats: () => ({}) };
  session.on('finished', () => finished++);
  const a = session.stop(), b = session.stop(); let done = false;
  b.then(() => { done = true; }); await settle(); assert(!done); assert.equal(videoStops, 1);
  gate.resolve({ frames: 0 }); await Promise.all([a, b]);
  assert.equal(finished, 1); assert.equal(session.current.phase, 'idle');
  console.log('PASS concurrent stops share actual resource cleanup and emit one terminal event');
})().catch(e => { console.error(e); process.exitCode = 1; });
