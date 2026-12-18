const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LiveEngine, computeRoundMarks } = require('../dist/engine/engine');
const { loadChessData } = require('../dist/engine/chess');
const { parseDecisionPool } = require('../dist/engine/parsers');
const { readRecord } = require('../dist/engine/record');
const fixture = require('./fixtures/decision-duplicate-buffs.json');
const root = path.resolve(__dirname, '..');
const frames = fixture.frames.map(frame => ({ ...frame, data: Buffer.from(frame.data, 'base64') }));
const expected = ['财富', '财富', '赫拉格的盟誓', '火力', '财富', '列装'];
const labels = new Map([[1, '你选了 火力'], [2, '座位 2 选 财富'], [3, '座位 3 选 赫拉格的盟誓'], [4, '座位 4 选 列装']]);

for (const partial of [false, true]) {
  const engine = new LiveEngine(loadChessData(root), fixture.seat, true);
  let selections = 0;
  for (const frame of frames.slice(partial ? 1 : 0)) {
    const bountyBefore = engine.snapshot().bounty;
    const steps = engine.push(frame);
    if (frame.msg === 302 && frame.data[2] === 11 && frame.data[1] === 2) {
      const decision = steps.find(step => step.kind === 'decision');
      assert(decision, '重复候选仍需识别为本回合的新决策');
      assert.equal(decision.label, '机变决策 · 6 选 1');
      assert.deepEqual(decision.detail.split(' / '), expected, '保留重复项及其原始序号');
    }
    if ([331, 332].includes(frame.msg)) {
      assert.deepEqual(engine.current.bounty, bountyBefore, '机变选择不能添加悬赏敌人');
      if (frame.msg === 332) {
        selections++;
        assert.equal(steps.find(step => step.kind === 'decision').label, labels.get(frame.data[0]));
      }
    }
  }
  assert.equal(selections, 4);
  const repeatPick = { ...frames.find(frame => frame.msg === 332), t: frames.at(-1).t + 1 };
  assert.equal(engine.push(repeatPick).find(step => step.kind === 'decision').label, '你选了 火力', '同回合后续同步保留候选');
  const nextRound = Buffer.alloc(11); nextRound[0] = 1; nextRound[1] = 2; nextRound[2] = 12;
  engine.push({ t: repeatPick.t + 1, dir: 's2c', msg: 302, data: nextRound });
  const bountyBefore = engine.snapshot().bounty;
  assert.deepEqual(engine.push({ ...repeatPick, t: repeatPick.t + 2 }), [], '没有本回合候选时不沿用旧决策');
  engine.push({ t: repeatPick.t + 3, dir: 'c2s', msg: 331, data: Buffer.from([3]) });
  assert.deepEqual(engine.current.bounty, bountyBefore);
}
console.log('PASS real R11 duplicate buffs, four player selections, mid-game capture, same-round sync and stale pool isolation');

// 单人模式 3 选 1 决策（R3 两回合悬赏 / R9 单回合悬赏 / R11 机变）与非 code=2 防误判回归
const chess = loadChessData(root);
const singleR3Path = path.join(root, 'records', '2026-12-12_21-31-23_歌利亚_R3止步.jsonl');
if (fs.existsSync(singleR3Path)) {
  const rec = readRecord(singleR3Path);
  const eng = new LiveEngine(chess, rec.header.seat, true);
  let r3DecState = null;
  let r3DecStep = null;
  let r3PickStep = null;
  let r3PrepBounty = null;
  for (const fr of rec.frames) {
    if (fr.dir === 's2c' && fr.msg === 302 && fr.data[1] === 2 && fr.data[2] === 3) {
      const parsed = parseDecisionPool(fr.data);
      assert(parsed, '单人 R3 code=2 应按二进制头解出决策池');
      assert.equal(parsed.options.length, 3, '单人模式候选数应为 3');
      assert.equal(parsed.eventId, 'enemy_initial_9_s');
    }
    const steps = eng.push(fr);
    if (eng.current.round === 3 && eng.current.decision && !r3DecState) {
      r3DecState = structuredClone(eng.current.decision);
    }
    for (const s of steps) {
      if (s.kind === 'decision' && s.label.includes('3 选 1')) r3DecStep = s;
      if (s.kind === 'decision' && s.label.startsWith('你选了 ')) r3PickStep = s;
    }
    if (eng.current.round === 3 && !eng.current.decision && eng.current.wave?.round === 3 && !r3PrepBounty) {
      r3PrepBounty = structuredClone(eng.current.bounty);
    }
  }
  assert(r3DecState, '单人 R3 应进入 decision 状态');
  assert.equal(r3DecState.kind, 'bounty', '单人 R3 决策类型应为 bounty（不能退化为 unknown）');
  assert.equal(r3DecState.options.length, 3, '单人 R3 应带齐 3 个悬赏候选');
  assert(r3DecState.options.every((o) => o.span === 2), '单人 R3 悬赏候选 span 应为 2，触发底部 R3+R4 双波展示');
  assert.equal(r3DecStep?.label, '悬赏决策 · 3 选 1');
  assert.equal(r3PickStep?.label, '你选了 寻仇者');
  assert(r3PrepBounty && r3PrepBounty.name === '寻仇者' && r3PrepBounty.until === 4, '单人 R3 选定悬赏后应生效至 R4');
  assert(eng.current.wavePlan.some((w) => w.round === 4 && w.enemies.length > 0), '单人 R3 应同时具备 R4 出怪计划');
  const marks = computeRoundMarks(rec.frames, chess, rec.header.seat);
  assert(marks.some((m) => m.id === '3:decision' && m.label === 'R3-悬赏决策'), '单人回放时间轴应标出 R3-悬赏决策');
}

const singleR9R11Path = path.join(root, 'records', '2026-12-12_22-47-41_歌利亚_维灵_R13止步.jsonl');
if (fs.existsSync(singleR9R11Path)) {
  const rec = readRecord(singleR9R11Path);
  const eng = new LiveEngine(chess, rec.header.seat, true);
  const decByRound = new Map();
  const picks = [];
  for (const fr of rec.frames) {
    const steps = eng.push(fr);
    if (eng.current.decision && !decByRound.has(eng.current.round)) {
      decByRound.set(eng.current.round, structuredClone(eng.current.decision));
    }
    for (const s of steps) {
      if (s.kind === 'decision') picks.push({ round: s.state.round, label: s.label });
    }
  }
  assert.equal(decByRound.get(9)?.kind, 'bounty');
  assert.equal(decByRound.get(9)?.options.length, 3);
  assert.equal(decByRound.get(11)?.kind, 'buff');
  assert.equal(decByRound.get(11)?.options.length, 3);
  assert(picks.some((p) => p.round === 9 && p.label === '悬赏决策 · 3 选 1'));
  assert(picks.some((p) => p.round === 9 && p.label === '你选了 泥岩'));
  assert(picks.some((p) => p.round === 11 && p.label === '机变决策 · 3 选 1'));
  assert(picks.some((p) => p.round === 11 && p.label === '你选了 列装'));
  const marks = computeRoundMarks(rec.frames, chess, rec.header.seat);
  assert(marks.some((m) => m.id === '9:decision' && m.label === 'R9-悬赏决策'));
  assert(marks.some((m) => m.id === '11:decision' && m.label === 'R11-机变决策'));
}

// 回归校验：多人协防 code=5 帧含 3 个活跃悬赏 token 时绝不能误触发决策
const assistMultiPath = path.join(root, 'records', '2026-11-23_22-34-14_阿米娅_精迅灵聚_通关.jsonl');
if (fs.existsSync(assistMultiPath)) {
  const rec = readRecord(assistMultiPath);
  const eng = new LiveEngine(chess, rec.header.seat, true);
  for (const fr of rec.frames) {
    const steps = eng.push(fr);
    if (fr.dir === 's2c' && fr.msg === 302 && fr.data[1] !== 2) {
      assert(!steps.some((s) => s.kind === 'decision'), `非 code=2 帧（code=${fr.data[1]} R${fr.data[2]}）不得触发决策`);
      assert.equal(parseDecisionPool(fr.data), null, 'parseDecisionPool 仅允许解析 code=2');
    }
  }
}
console.log('PASS single-player 3-option decisions (R3 dual-wave bounty / R9 boss bounty / R11 buff) and non-code=2 guard');
