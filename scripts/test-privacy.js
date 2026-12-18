'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadChessData } = require('../dist/engine/chess');
const { LiveEngine } = require('../dist/engine/engine');
const {
  parseChessBanPool,
  parseChessEnemyTypes,
  parseChessHeader,
  parseChessLoadouts,
  parseChessPlayers,
  parseDiyMap,
  parseRoomBanPool,
} = require('../dist/engine/parsers');
const { sanitizeFramesForRecord, sanitizeRecordSource } = require('../dist/engine/privacy');
const { readRecord, writeRecord } = require('../dist/engine/record');
const { BattleLifecycleDetector } = require('../dist/live/lifecycle');

function encStr(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function u16Buf(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

function buildSynthetic300(players) {
  const parts = [
    encStr('mode_multi_abyss'),
    encStr('act3autochess_m02'),
    encStr('boss_3'),
    encStr('boss_4'),
    Buffer.from([0x11, 0x22, 0x33, 0x44, 0x01]),
    u16Buf(1),
    encStr('yanShip'),
    // authoritative ban map
    u16Buf(1),
    encStr('yanShip'),
    u16Buf(2),
    u16Buf(101),
    u16Buf(102),
  ];

  for (const p of players) {
    parts.push(encStr(p.uid));
    parts.push(Buffer.from([p.seat]));
    const poolCount = 12;
    parts.push(u16Buf(poolCount));
    for (let i = 0; i < poolCount; i++) {
      const chessId = i === 0 ? 'chess_char_5_diy1_a' : `chess_char_1_${String(i).padStart(2, '0')}_a`;
      const charId = i === 0 ? 'char_1050_chen3' : `char_00${i + 1}_test`;
      parts.push(
        encStr(chessId),
        encStr(charId),
        encStr(''),
        encStr('aceffect_char_4'),
        encStr('uniequip_002_test'),
        encStr(`${charId}#1`),
        Buffer.from([i === 0 ? 3 : 0, 5, 2]),
        u16Buf(i === 0 ? 1 : 0),
        ...(i === 0 ? [encStr('yanShip')] : []),
        Buffer.from([0]),
      );
    }
    parts.push(
      encStr(p.bandId),
      encStr(p.nick),
      encStr(p.nickNum),
      encStr('ICON'),
      encStr('avatar_dyn_06'),
      encStr('char_350_surtr'),
      encStr('char_350_surtr#1'),
      Buffer.alloc(5),
      encStr('nc_6d5_1'),
    );
  }

  parts.push(u16Buf(3), encStr('TIMES'), encStr('DOT'), encStr('ELEMENT'));
  return Buffer.concat(parts);
}

function buildSynthetic802(players) {
  const parts = [
    Buffer.alloc(8),
    Buffer.from([6, 1, 1]),
    encStr('mode_multi_abyss'),
    Buffer.from([0, 0]),
  ];
  for (const p of players) {
    parts.push(
      encStr(p.uid),
      encStr(p.nick),
      encStr(p.nickNum),
      encStr('ICON'),
      encStr('avatar_dyn_06'),
      encStr('char_350_surtr'),
      Buffer.alloc(6),
    );
  }
  // 1 ban set
  parts.push(
    u16Buf(1),
    Buffer.from([0]),
    u16Buf(1),
    encStr('yanShip'),
    u16Buf(2),
    u16Buf(101),
    u16Buf(102),
  );
  // trailing member UIDs
  for (const p of players) parts.push(encStr(p.uid));
  parts.push(encStr('act3autochess_m02'));
  return Buffer.concat(parts);
}

function assertNoLeaksInFrames(frames, forbidden) {
  for (const f of frames) {
    for (const needle of forbidden) {
      if (!needle) continue;
      assert.equal(
        f.data.includes(Buffer.from(needle, 'utf8')),
        false,
        `帧 ${f.dir}:${f.msg} 仍残留敏感字符串: ${needle}`,
      );
    }
  }
}

function testSynthetic() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-privacy-'));
  try {
    assert.equal(sanitizeRecordSource('C:\\Users\\alice\\AppData\\battle.pcapng'), 'battle.pcapng');
    assert.equal(sanitizeRecordSource('/home/bob/captures/test.pcapng'), 'test.pcapng');
    assert.equal(sanitizeRecordSource(''), 'unknown');

    const players = [
      { seat: 1, uid: '200012345', nick: '测试博士甲', nickNum: '1234', bandId: 'band_amiya' },
      { seat: 2, uid: '200067890', nick: 'DoctorTwo', nickNum: '5678', bandId: 'band_sarkazb' },
    ];
    const secretToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef-1700000000';
    const roomId = 'dummyroom0001';
    const rawAuth = Buffer.concat([encStr(players[0].uid), encStr(roomId), encStr(secretToken)]);
    const raw300 = buildSynthetic300(players);
    const raw802 = buildSynthetic802(players);

    const rawFrames = [
      { t: 900, dir: 's2c', msg: 802, data: raw802 },
      { t: 1000, dir: 'c2s', msg: 5, data: rawAuth },
      { t: 1050, dir: 's2c', msg: 6, data: Buffer.alloc(14) },
      { t: 1060, dir: 's2c', msg: 300, data: raw300 },
      { t: 2000, dir: 'c2s', msg: 363, data: Buffer.concat([encStr('emoticon_autochess_basic_2')]) },
      { t: 2050, dir: 's2c', msg: 364, data: Buffer.concat([encStr(players[1].uid), encStr('emoticon_autochess_basic_2')]) },
      { t: 3000, dir: 'c2s', msg: 361, data: encStr(players[1].uid) },
      { t: 3050, dir: 's2c', msg: 362, data: encStr(players[1].uid) },
    ];

    // 1) 默认落盘：仅脱敏凭证与社交帧，保留本地复盘昵称
    const credFile = path.join(tmpDir, 'cred.jsonl');
    const credStats = writeRecord(credFile, 1, 'C:\\Users\\alice\\battle.pcapng', rawFrames, 'V3_1_1');
    assert.equal(credStats.redactedAuthFrames, 1);
    assert.equal(credStats.droppedSocialFrames, 4);
    assert.equal(credStats.anonymizedPlayers, 0);

    const credRawText = fs.readFileSync(credFile, 'utf8');
    assert.equal(credRawText.includes(secretToken), false, '凭证 token 不得写入文件');
    assert.equal(credRawText.includes(roomId), false, '对局 roomId 不得写入文件');
    assert.equal(credRawText.includes('alice'), false, 'header.source 不得泄露本机用户名路径');

    const credRec = readRecord(credFile);
    assert.equal(credRec.header.source, 'battle.pcapng');
    assert.equal(credRec.header.privacy, 'credentials');
    assert.equal(credRec.frames.length, 4, '应剔除 4 条社交帧，保留 802/5/6/300');
    const authFrame = credRec.frames.find((f) => f.dir === 'c2s' && f.msg === 5);
    assert(authFrame && authFrame.data.length === 0, 'c2s:5 应保留空载荷帧头');

    // BattleLifecycleDetector 仍能用空载荷 c2s:5 识别正常开局
    const detector = new BattleLifecycleDetector();
    const acts = detector.ingest({
      frames: [authFrame],
      flowEvents: [],
      hadBattleTraffic: true,
      activeFlowCount: 1,
      now: 1000,
    });
    assert(acts.some((a) => a.type === 'start' && a.midJoin === false), '空载荷 c2s:5 应仍判定为正常开局');

    // 默认模式保留本地昵称
    const f300Cred = credRec.frames.find((f) => f.msg === 300);
    assert.deepEqual(
      parseChessPlayers(f300Cred.data).map((p) => p.nick),
      ['测试博士甲', 'DoctorTwo'],
    );

    // 2) 分享匿名化模式：额外匿名化 s2c:300 / s2c:802 中的 UID、昵称、#编号
    const anonFile = path.join(tmpDir, 'anon.jsonl');
    const anonStats = writeRecord(anonFile, 1, 'C:\\Users\\alice\\battle.pcapng', rawFrames, 'V3_1_1', {
      anonymizePlayers: true,
    });
    assert.equal(anonStats.redactedAuthFrames, 1);
    assert.equal(anonStats.droppedSocialFrames, 4);
    assert.equal(anonStats.anonymized300Frames, 1);
    assert.equal(anonStats.anonymized802Frames, 1);
    assert.equal(anonStats.anonymizedPlayers, 2);

    const anonRec = readRecord(anonFile);
    assert.equal(anonRec.header.privacy, 'anonymized');
    assertNoLeaksInFrames(anonRec.frames, [
      secretToken,
      roomId,
      ...players.flatMap((p) => [p.uid, p.nick, p.nickNum]),
    ]);

    const f300Anon = anonRec.frames.find((f) => f.msg === 300);
    const f802Anon = anonRec.frames.find((f) => f.msg === 802);
    const parsedPlayers = parseChessPlayers(f300Anon.data);
    assert.deepEqual(
      parsedPlayers.map((p) => ({
        seat: p.seat,
        uid: p.uid,
        nick: p.nick,
        nickNum: p.nickNum,
        initialBandId: p.initialBandId,
        namecardId: p.namecardId,
      })),
      [
        { seat: 1, uid: '100000001', nick: '玩家1', nickNum: '0001', initialBandId: 'band_amiya', namecardId: 'nc_6d5_1' },
        { seat: 2, uid: '100000002', nick: '玩家2', nickNum: '0002', initialBandId: 'band_sarkazb', namecardId: 'nc_6d5_1' },
      ],
    );
    assert.deepEqual(parseChessHeader(f300Anon.data), parseChessHeader(raw300));
    assert.deepEqual(parseDiyMap(f300Anon.data), parseDiyMap(raw300));
    assert.deepEqual(parseChessBanPool(f300Anon.data), parseChessBanPool(raw300));
    assert.deepEqual(
      parseChessEnemyTypes(f300Anon.data, new Set(['TIMES', 'DOT', 'ELEMENT'])),
      ['TIMES', 'DOT', 'ELEMENT'],
    );
    const loadoutsBefore = parseChessLoadouts(raw300);
    const loadoutsAfter = parseChessLoadouts(f300Anon.data);
    assert.equal(loadoutsAfter.length, loadoutsBefore.length);
    for (let i = 0; i < loadoutsBefore.length; i++) {
      assert.equal(loadoutsAfter[i].seat, loadoutsBefore[i].seat);
      assert.deepEqual(loadoutsAfter[i].entries, loadoutsBefore[i].entries);
    }
    assert.deepEqual(parseRoomBanPool(f802Anon.data), parseRoomBanPool(raw802));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function stripIdentity(state) {
  return {
    ...state,
    players: state.players.map((p) => ({
      ...p,
      profile: p.profile ? { ...p.profile, uid: '', nick: '', nickNum: '' } : null,
    })),
  };
}

function testRealRecordsIfPresent() {
  const root = path.resolve(__dirname, '..');
  const recordsDir = path.join(root, 'records');
  if (!fs.existsSync(recordsDir)) return 0;

  const candidates = fs
    .readdirSync(recordsDir)
    .filter((n) => n.endsWith('.jsonl'))
    .sort()
    .reverse();

  let checked = 0;
  const chess = loadChessData(root);

  for (const name of candidates) {
    const rec = readRecord(path.join(recordsDir, name));
    const has300 = rec.frames.some((f) => f.dir === 's2c' && f.msg === 300);
    const has802 = rec.frames.some((f) => f.dir === 's2c' && f.msg === 802);
    if (!has300 || !has802) continue;

    const orig300 = rec.frames.find((f) => f.dir === 's2c' && f.msg === 300);
    const orig802 = rec.frames.find((f) => f.dir === 's2c' && f.msg === 802);
    const origPlayers = parseChessPlayers(orig300.data);
    if (!origPlayers.length) continue;

    const { frames: anonFrames } = sanitizeFramesForRecord(rec.frames, { anonymizePlayers: true });
    const forbidden = origPlayers.flatMap((p) => [p.uid, p.nick, p.nickNum]);
    assertNoLeaksInFrames(anonFrames, forbidden);

    const anon300 = anonFrames.find((f) => f.dir === 's2c' && f.msg === 300);
    const anon802 = anonFrames.find((f) => f.dir === 's2c' && f.msg === 802);
    assert.deepEqual(parseChessHeader(anon300.data), parseChessHeader(orig300.data));
    assert.deepEqual(parseDiyMap(anon300.data), parseDiyMap(orig300.data));
    assert.deepEqual(parseChessBanPool(anon300.data), parseChessBanPool(orig300.data));
    assert.deepEqual(parseRoomBanPool(anon802.data), parseRoomBanPool(orig802.data));

    const l1 = parseChessLoadouts(orig300.data);
    const l2 = parseChessLoadouts(anon300.data);
    assert.equal(l2.length, l1.length);
    for (let i = 0; i < l1.length; i++) assert.deepEqual(l2[i].entries, l1[i].entries);

    const e1 = new LiveEngine(chess, rec.header.seat, true);
    const e2 = new LiveEngine(chess, rec.header.seat, true);
    for (const f of rec.frames) e1.push(f);
    for (const f of anonFrames) e2.push(f);
    assert.deepEqual(stripIdentity(e2.current), stripIdentity(e1.current), `真实录包 ${name} 匿名化后状态机结果应完全一致`);

    checked += 1;
    if (checked >= 2) break;
  }
  return checked;
}

testSynthetic();
const realChecked = testRealRecordsIfPresent();
console.log(`PASS privacy sanitization (synthetic + ${realChecked} real records verified)`);
