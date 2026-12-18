/** Boss 真实录包交叉验证、独立预期、跨回合尾包、损坏包和回放重建。先 build。 */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {readRecord}=require('../dist/engine/record');
const {LiveEngine,detectSeat}=require('../dist/engine/engine');
const {loadChessData}=require('../dist/engine/chess');
const {parseCombatPacket,parseBossDetail}=require('../dist/engine/combat');
const {resolveRecord}=require('./record-helper');
const root=path.resolve(__dirname,'..');
const expected={
 '2026-11-21_18-56-16_live.jsonl':{bosses:['boss_7','boss_8'],counts:[1300,1830],damage:[7104441,18944197],totals:[0,1790567,9497335,9313470]},
 '2026-11-21_21-55-46_live.jsonl':{bosses:['boss_3','boss_16'],counts:[1886,1183],damage:[10349090,18082921],totals:[1487483,712315,17259049,5333571]},
 '2026-11-22_17-03-35_live.jsonl':{bosses:['boss_4','boss_14'],counts:[949,2959],damage:[4302811,9589805],totals:[9588900,3726252,2412179,0]},
 '2026-11-23_22-34-14_live.jsonl':{bosses:['boss_6','boss_9'],counts:[1480,14818],damage:[9726336,20483189],totals:[15634979,4830370,1597933,1920508]},
};
let packets=0,boundaries=0,tail=0;
for(const [file,want] of Object.entries(expected)) {
  const frames=readRecord(resolveRecord(file)).frames;
  const engine=new LiveEngine(loadChessData(root),detectSeat(frames),true);
  const incremental=new LiveEngine(loadChessData(root),4,false);
  let activeRound=0;
  for(const f of frames) {
    if(f.msg===302&&[6,104].includes(f.data[1]))activeRound=f.data[2];
    const steps=engine.push(f);incremental.push(f);
    if([341,348].includes(f.msg)) {
      const p=parseCombatPacket(f.data,f.msg===348);assert(p,file+' msg '+f.msg);packets++;
      // 重复输入同一条原始消息，统计与 HP 必须保持不变。
      const before=engine.snapshot();assert.deepEqual(engine.push(f),[]);assert.deepEqual(engine.snapshot(),before);
      if(engine.current.round!==activeRound||engine.current.phase!=='battle')tail++;
    }
    if(f.msg===302&&[14,15].includes(f.data[2])&&f.data[0]>0) {
      const boss=parseBossDetail(f.data);assert(boss);assert.equal(boss.id,want.bosses[f.data[2]-14]);
      assert.equal(engine.current.boss.id,boss.id);assert(engine.current.boss.enemyId.startsWith('enemy_'));
      if(f.data[1]===6) {
        assert(boss.hp>100000);assert.equal(engine.current.boss.maxHp,boss.hp);
        assert.equal(engine.current.wave.scope,'team');
        assert.equal(engine.current.wave.total+1,boss.enemyTotal,'共享 Boss 目标只计一次');
      } else {assert.equal(boss.hp,null);assert(engine.current.wave.total>0);}
      boundaries++;
    }
    assert.deepEqual(engine.current.damage,incremental.current.damage,'实时与回放同源：'+file);
    assert.deepEqual(engine.current.boss,incremental.current.boss);
    assert(steps.filter(s=>s.kind==='damage').length<=1);
  }
  const rows=engine.current.damage;assert.equal(rows.length,2);
  for(let i=0;i<2;i++) {
    assert.equal(rows[i].reports,want.counts[i]);assert.equal(rows[i].partial,false);
    assert(rows[i].endedAt>=rows[i].startedAt);assert(rows[i].recent.length<=60);
    assert.equal(rows[i].operators.reduce((n,o)=>n+o.reported,0),want.damage[i]);
    assert(!rows[i].operators.some(o=>o.name.startsWith('未知干员')),'完整阵容应识别所有干员');
  }
  assert.deepEqual(rows[1].players.map(p=>p.damage),want.totals);
  assert(rows[1].players.every(p=>p.source==='settlement'));
  const log=engine.damageLog().trim().split('\n').map(JSON.parse);
  assert.equal(log.length,1+want.counts.reduce((a,b)=>a+b));
  assert.deepEqual(log[0].rounds,rows);
  for(let i=0;i<2;i++)assert.equal(log.slice(1).filter(e=>e.round===14+i).reduce((n,e)=>n+e.damage,0),want.damage[i]);
  // 跳转通过空引擎顺序重建，导出不能残留未来事件。
  const upto=frames.findIndex(f=>f.msg===302&&f.data[2]===15&&f.data[1]===3);
  const seek=new LiveEngine(loadChessData(root),detectSeat(frames),true);
  for(const f of frames.slice(0,upto))seek.push(f);
  const seekLog=seek.damageLog().trim().split('\n').map(JSON.parse);
  assert(seekLog.slice(1).every(e=>e.round===14&&e.at<=frames[upto].t));
  const seeking=new LiveEngine(loadChessData(root),detectSeat(frames),true);
  for(const f of frames)seeking.push(f);
  assert.deepEqual(seeking.current,engine.current,'全量重建确定性');
  console.log('PASS '+file+': '+want.counts.join('/')+' events, Boss HP/wave/owners/settlement/replay/export');
}

function packet(seq,actions,down=false,sender=1) {
  const head=Buffer.alloc(down?10:7);head.writeInt32BE(seq);if(down)head.writeInt32BE(100,4);else head[4]=sender;
  head.writeUInt16BE(actions.length,down?8:5);
  return Buffer.concat([head,...actions.map(([op,values])=>{const b=Buffer.alloc(3+4*values.length);b[0]=op;b.writeUInt16BE(values.length,1);values.forEach((v,i)=>b.writeInt32BE(v,3+4*i));return b;})]);
}
const fixture=readRecord(resolveRecord('2026-11-23_22-34-14')).frames;
const battle=fixture.find(f=>f.msg===302&&f.data[2]===14&&f.data[1]===6);
const prep15=fixture.find(f=>f.msg===302&&f.data[2]===15&&f.data[1]===3);
const battle15=fixture.find(f=>f.msg===302&&f.data[2]===15&&f.data[1]===6);
let t=battle.t;
const e=new LiveEngine(loadChessData(root),1,true),push=(msg,data,dir='s2c')=>e.push({t:++t,msg,dir,data});
push(302,battle.data);
push(348,packet(3,[[20,[1,139,1234]]],true));assert(e.current.damage[0].partial);
assert.equal(e.current.damage[0].players[0].source,'ranking');assert.equal(e.current.damage[0].players[1].damage,null);
// 同一操作的上报与累计榜单不可相加。攻击实体 878 是座位 1 的空弦。
push(341,packet(4,[[3,[1000,878,1,1]]]),'c2s');
assert.equal(e.current.damage[0].operators.find(o=>o.chess===139).damage,1234);
push(348,packet(4,[[20,[1,139,1200]]],true));assert.equal(e.current.damage[0].operators.find(o=>o.chess===139).damage,1234);
push(341,packet(5,[[3,[50,-1,0,-1]],[3,[3,-1,2,2]]]),'c2s');
assert(e.current.damage[0].operators.some(o=>o.seat===null&&o.name==='其他来源'));
assert.equal(e.current.damage[0].players[1].damage,3);
push(302,prep15.data);push(341,packet(6,[[3,[7,878,1,1]]]),'c2s');
assert.equal(e.current.damage[0].reports,4,'休整后的尾包归上一场');assert.equal(e.current.damage[1].reports,0);
push(302,battle15.data);push(341,packet(4,[[3,[11,-1,0,1]]]),'c2s');
assert.equal(e.current.damage[1].reports,1,'序号随新战斗重置');
const valid=packet(10,[[3,[15,-1,0,1]]],false,3);
for(let n=0;n<valid.length;n++)assert.equal(parseCombatPacket(valid.subarray(0,n),false),null,'truncated '+n);
assert.equal(parseCombatPacket(Buffer.concat([valid,Buffer.alloc(1)]),false),null);
for(const params of [[-1,3,1,1],[1,3,4,1],[1,3,1,5],[1,3,1,0]])assert.equal(parseCombatPacket(packet(10,[[3,params]]),false),null);
assert.equal(parseCombatPacket(packet(10,[[20,[1,139]]],true),true),null);
const badGroup=Buffer.from(battle.data),at=badGroup.indexOf('boss_6');badGroup[at+6+4]=3;assert.equal(parseBossDetail(badGroup),null);
for(let n=0;n<11;n++)assert.equal(parseBossDetail(battle.data.subarray(0,n)),null);
console.log(`PASS ${packets} combat packets, ${boundaries} Boss boundaries, ${tail} late packets; dedup, truncated/invalid packets, partial/ranking/source and seek isolation`);
