// Run after npm run build. Tests never write into records/.
const assert=require('node:assert/strict');
const {normalizeStudioPrefs,studioDefaults}=require('../dist/main/studio-prefs');
const {FinanceLedger}=require('../dist/engine/finance');
const {readRecord}=require('../dist/engine/record');
const {buildMatchReview,briefFromReview,suggestRecordName,ShelfTracker}=require('../dist/engine/review');
const {parseCommandBlock,parseChessPlayers}=require('../dist/engine/parsers');
const {loadChessData}=require('../dist/engine/chess');
const {LiveEngine,detectSeat}=require('../dist/engine/engine');
const path=require('node:path'),fs=require('node:fs');
const root=path.resolve(__dirname,'..'), chess=loadChessData(root);
assert.deepEqual(studioDefaults,{autoStart:false,hideOnStart:false,autoOpen:false});
// 旧版字段（启动页、缩放、关闭方式等）读到后直接丢弃。
assert.deepEqual(normalizeStudioPrefs({scale:0,close:'tray',start:'设置',afterMatch:'open',motion:false,autoStart:'x'}),studioDefaults);
assert.equal(normalizeStudioPrefs({autoOpen:true}).autoOpen,true);
assert.equal(normalizeStudioPrefs({autoStart:true}).autoStart,true);
function income(n,opening,strategy,prev){
 const ledger=new FinanceLedger(chess,1);
 function add(i,opening,closing){
  ledger.rows.set(i,{pending:[],value:{opening,closing,gap:0,expenses:[opening-closing,0,0,0,0],income:[0,0,0,0,0,0]}});
 }
 if(prev!=null)add(n-1,prev,prev);
 add(n,opening,0);
 const r={round:n};ledger.finish([r],strategy);return r.finance;
}
assert.equal(income(3,15,'老鲤').income[0],15);
assert.equal(income(2,7,'得闲饮茶').income[0],0);
assert.equal(income(4,10,'坎诺特',3).income[0],7);
assert.equal(income(4,10,'坎诺特').incomeKnown,false);
assert.equal(income(4,0,'复奏').complete,true);
assert.equal(income(15,13,'复奏').income[5],2);
{
 // “追随者们”仅在单回合抽到坎诺特/老鲤时影响对应回合，不污染其他回合。
 const ledger=new FinanceLedger(chess,1);
 const add=(i,opening,closing)=>ledger.rows.set(i,{pending:[],value:{opening,closing,gap:0,expenses:[opening-closing,0,0,0,0],income:[0,0,0,0,0,0]}});
 add(1,4,2);add(2,7,3);add(3,6,0);add(4,7,0);
 const mk=(n,cmd)=>({round:n,preBattleState:{command:cmd}});
 const r1=mk(1,{id:'aceffect_band_15',band:'坎诺特',name:'利滚利'});
 const r2=mk(2,{id:'aceffect_band_90',band:'苏苏洛',name:'强制休整'});
 const r3=mk(3,{id:'aceffect_band_8',band:'老鲤',name:'得闲饮茶'});
 const r4=mk(4,{id:'aceffect_band_90',band:'苏苏洛',name:'强制休整'});
 ledger.finish([r1,r2,r3,r4],'aceffect_band_15 aceffect_band_8');
 assert.equal(r2.finance.income[0],5,'R1 利滚利应只把余额 2 结转进 R2（7-2=5）');
 assert.equal(r3.finance.income[0],6,'R2 非利滚利，R3 为得闲饮茶基础 15（封顶到开场 6）');
 assert.equal(r4.finance.income[0],7,'R3 非利滚利，R4 不结转');
}
{
 const enc=(str)=>{const b=Buffer.alloc(2+str.length);b.writeUInt16BE(str.length,0);b.write(str,2,'latin1');return b;};
 const tail=(flag=1,cost=0,used=0,limit=0,cd=0)=>Buffer.from([flag,cost,used,limit,cd,0,0,0,1,0,0,0,1]);
 // s2c:302 玩家段尾：[cand0, cand1, skill_change_2, aceffect_band_72] 后接下一玩家 aceffect_band_104
 const p302=Buffer.concat([
  enc('aceffect_band_90'),Buffer.from([0,0]),
  enc('aceffect_band_37'),Buffer.from([1,0]),
  enc('skill_change_2'),Buffer.from([8,0,0,0,0,0,0,0,0,0,0]),
  enc('aceffect_band_72'),tail(1,0,0,0,0),
  Buffer.from([0,0,0,0]),
  enc('aceffect_band_104'),tail(1,0,0,0,0),
 ]);
 const b302=parseCommandBlock(p302,0,p302.length,'first');
 assert.equal(b302.current?.id,'aceffect_band_72');
 assert.equal(b302.choiceEvent,'skill_change_2');
 assert.deepEqual(b302.choices.map(c=>c.id),['aceffect_band_90','aceffect_band_37']);
 // s2c:306 干员标记引用 aceffect_band_90 + u32 entityId 后跟真正的当前指令 aceffect_band_90
 const pMark=Buffer.concat([
  enc('aceffect_band_90'),Buffer.from([0,0,0,0x7a]),
  enc('aceffect_band_90'),tail(1,0,1,1,0),
 ]);
 const bMark=parseCommandBlock(pMark,0,pMark.length,'last');
 assert.equal(bMark.current?.id,'aceffect_band_90');
 assert.equal(bMark.current?.used,1);
 assert.equal(bMark.choices.length,0);
 assert.equal(bMark.choiceEvent,null);
 // s2c:306 投机骰子三选一：[cand0, cand1, cand2, skill_change_1, current]
 const p306=Buffer.concat([
  enc('aceffect_band_9'),Buffer.from([0,0]),
  enc('aceffect_band_98'),Buffer.from([1,0]),
  enc('aceffect_band_75'),Buffer.from([2,0]),
  enc('skill_change_1'),Buffer.from([8,0,0,0,1,0,0x8a]),
  enc('aceffect_band_92'),tail(1,0,2,2,0),
 ]);
 const b306=parseCommandBlock(p306,0,p306.length,'last');
 assert.equal(b306.current?.id,'aceffect_band_92');
 assert.equal(b306.choiceEvent,'skill_change_1');
 assert.deepEqual(b306.choices.map(c=>c.id),['aceffect_band_9','aceffect_band_98','aceffect_band_75']);
 // 非零冷却字节（如 aceffect_band_80 end+4=0x0f）仍应识别为合法当前指令
 const pCd=Buffer.concat([enc('aceffect_band_80'),tail(1,0,1,0,0x0f)]);
 assert.equal(parseCommandBlock(pCd,0,pCd.length,'last').current?.id,'aceffect_band_80');
 // s2c:302 跨段漏析防御：本玩家合法状态尾位于前、下一名玩家带 skill_change_2 位于后，不应跳过本玩家指令
 const pCross=Buffer.concat([
  enc('aceffect_band_104'),tail(1,0,0,0,0),
  Buffer.from([0,0,0,0]),
  enc('aceffect_band_90'),Buffer.from([0,0]),
  enc('aceffect_band_37'),Buffer.from([1,0]),
  enc('skill_change_2'),Buffer.from([8,0,0,0,0,0,0,0,0,0,0]),
  enc('aceffect_band_72'),tail(1,0,0,0,0),
 ]);
 const bCross=parseCommandBlock(pCross,0,pCross.length,'first');
 assert.equal(bCross.current?.id,'aceffect_band_104');
 assert.equal(bCross.choices.length,0);
 assert.equal(bCross.choiceEvent,null);
}
console.log('PASS prefs, deferred and carried funds, known zero, missing carry, R15 remainder and command block parsing');
{
 const unit=[...chess.charIds.keys()][0],item=[...chess.itemIds.keys()][0];
 const id=(n,...rest)=>{const b=Buffer.alloc(4+rest.length);b.writeUInt32BE(n);rest.forEach((v,i)=>b[4+i]=v);return b;};
 const refresh=[315,Buffer.alloc(0)],upgrade=[321,Buffer.alloc(0)],event=[331,Buffer.from([0])];
 const buy=(n,cell)=>[317,id(n,cell,0)],pick=n=>[317,id(n,0,1)],sell=n=>[325,id(n,0)],use=n=>[323,Buffer.concat([Buffer.alloc(4),id(n)])];
 const base=(o={})=>({gold:20,tier:2,price:6,seq:5,type:0,vision:0,active:true,pieces:new Set([1,2]),gear:new Set([9]),
  goods:[{index:0,chess:unit,price:3},{index:1,chess:item,price:2}],...o});
 // steps：[排队的请求, 快照的变化, 回执编号]
 function play(steps,start={}){
  const ledger=new FinanceLedger(chess,1);let last=base(start);
  const row={pending:[],value:{opening:last.gold,closing:null,expenses:[0,0,0,0,0],income:[0,0,0,0,0,0],free:0,paid:0,gap:0}};
  ledger.rows.set(1,row);
  for(const [asked,change,receipt] of steps){
   for(const [msg,data] of asked)ledger.feed({dir:'c2s',msg,data},{round:1,phase:'prep'});
   const next={...last,...change};ledger.settle(row,last,next,receipt);last=next;
  }
  row.value.closing=last.gold;
  const r={round:1};ledger.finish([r],'复奏');const f=r.finance;
  f.income[5]-=16; // 开场 20G 里超出基础发放的部分
  return [f.expenses,f.income.slice(1),f.paid,f.free,f.gap,f.complete];
 }
 const none=[0,0,0,0,0];
 const check=(name,got,want)=>assert.deepEqual(got,want,name);
 check('刷新同时打开三选一，序号 +2',play([[[refresh],{gold:19,seq:7,type:1}]]),[[0,0,1,0,0],none,1,0,0,true]);
 check('序号从 127 回到 1',play([[[refresh],{gold:20,seq:1,type:1}]],{seq:127}),[[0,0,0,0,0],none,0,1,0,true]);
 check('策略抉择给钱',play([[[event],{gold:24}]]),[[0,0,0,0,0],[0,0,0,0,4],0,0,0,true]);
 check('策略抉择不给钱',play([[[event],{}]]),[[0,0,0,0,0],none,0,0,0,true]);
 check('连点两次刷新，各有快照',play([[[refresh,refresh],{gold:19,seq:6}],[[],{gold:18,seq:7}]]),[[0,0,2,0,0],none,2,0,0,true]);
 check('连点两次刷新，只有一份快照',play([[[refresh,refresh],{gold:19,seq:7}]]),[[0,0,1,0,0],none,1,1,0,true]);
 check('出售和刷新合在一份快照',play([[[sell(1),refresh],{gold:20,seq:6,pieces:new Set([2])}]]),[[0,0,1,0,0],[0,0,1,0,0],1,0,0,true]);
 check('连买两件，回执先后到',play([[[buy(70,0),buy(71,1)],{gold:17},70],[[],{gold:15},71]]),[[3,2,0,0,0],none,0,0,0,true]);
 check('购买、升本、刷新连点',play([[[buy(70,0),upgrade,refresh],{gold:17},70],[[],{gold:11,tier:3}],[[],{gold:10,seq:6}]]),[[3,0,1,6,0],none,1,0,0,true]);
 check('购买回执丢失，由下一份快照补出',play([[[buy(70,0)],{}],[[refresh],{gold:16,seq:6}]]),[[3,0,1,0,0],none,1,0,0,true]);
 check('穿戴装备后免费刷新仍计数',play([[[use(9)],{}],[[refresh],{seq:6}]]),[[0,0,0,0,0],none,0,1,0,true]);
 check('没有生效的请求不影响',play([[[refresh,upgrade],{}],[[pick(70)],{}]]),[[0,0,0,0,0],none,0,0,0,true]);
 check('少 1G 计入其他花费',play([[[],{gold:19}]]),[[0,0,0,0,1],none,0,0,1,true]);
 check('多 2G 计入其他收入',play([[[],{gold:22}]]),[[0,0,0,0,0],[0,0,0,0,2],0,0,2,true]);
 check('差额太大仍待核对',play([[[],{gold:14}]]),[[0,0,0,0,6],none,0,0,6,false]);
 check('一增一减不互相抵消',play([[[],{gold:17}],[[],{gold:20}]]),[[0,0,0,0,3],[0,0,0,0,3],0,0,6,false]);
 console.log('PASS finance: refresh with free choice, event reward, queued and merged requests, small and large leftovers');
}
{
 const shelf=new ShelfTracker(),cells=(codes,p=2)=>codes.map((chess,i)=>({i,chess,p})).filter(c=>c.chess!=null);
 const added=(codes,p)=>shelf.sync(cells(codes,p)).map(c=>c.chess);
 assert.deepEqual(added([1,1,2]),[1,1,2],'同名两张各算一次');
 assert.deepEqual([added([1,1,2]),added([null,1,2])],[[],[]],'重复同步和购买后剩余不算');
 shelf.refresh();
 assert.deepEqual(added([1,1,2]),[1,1,2],'刷新后刷出同样的牌也算');
 assert.deepEqual(added([1,3,2]),[3],'锁定留下的不算，补上的算');
 assert.deepEqual([added([4,5],0),shelf.choosing],[[],true],'免费候选不算商店出现');
 assert.deepEqual([added([],0),shelf.choosing],[[],true]);
 assert.deepEqual([added([1,3,2]),shelf.choosing],[[],false],'选完复原不重复算');
 assert.deepEqual(added([6,7,8,9]),[6,7,8,9],'道具触发的特殊刷新要算');
 console.log('PASS shelf appearances: duplicates, purchases, refresh, lock, free choices, special refresh');
}
const dir=path.join(root,'records');
const grabs=s=>Object.fromEntries(s.grabs.map(g=>[g.name,[g.grabbed,g.seen]]));
const sample=fs.existsSync(dir) && fs.readdirSync(dir).find(n=>n.startsWith('2026-12-20_03-02-20_')&&n.endsWith('.jsonl'));
if(sample){
 const record=readRecord(path.join(dir,sample)),review=buildMatchReview(record,chess);
 const summary=briefFromReview(review);
 assert.equal(review.rounds.length,15);
 assert(review.rounds.every(r=>r.finance.complete && r.finance.difference===0 && r.finance.gap===0));
 assert.deepEqual([summary.spent,summary.spentGap,summary.refresh,summary.soloLeaks],[416,0,136,7]);
 assert.deepEqual([summary.boss14,summary.boss15],[1588633,6401153]);
 // 只检查有没有，不把真实昵称写进测试。
 assert(summary.player.nick&&/^\d+$/.test(summary.player.nickNum));
 assert(summary.grabs.every(g=>g.grabbed<=g.seen));
 // 薇薇安娜另有两次来自寻呼类免费候选，不计入购买。
 assert.deepEqual([grabs(summary)['空弦'],grabs(summary)['薇薇安娜']],[[14,16],[1,4]]);
 const pool=review.finalState.banPool;
 for(const b of pool.bonds){
  const names=review.banMembers[b.id].map(u=>u.name);
  assert.equal(names.length,b.total);assert(b.survivors.every(u=>names.includes(u.name)));
 }
 const r8=review.rounds.find(r=>r.round===8);
 assert.deepEqual(r8.finance.expenses,[9,0,1,8,0]);
 assert.deepEqual([r8.finance.paid,r8.finance.free,r8.summary.settledHp],[1,1,11]);
 const first=record.frames.findIndex(f=>f.msg===354);
 const duplicate=record.frames.slice();duplicate.splice(first,0,record.frames[first]);
 assert.equal(briefFromReview(buildMatchReview({...record,frames:duplicate},chess)).spent,416);
 // 丢一份购买回执：后面的快照能补出这笔钱，整局消费不变。
 const missing=record.frames.filter((_,i)=>i!==first);
 assert.deepEqual((b=>[b.spent,b.spentGap])(briefFromReview(buildMatchReview({...record,frames:missing},chess))),[416,0]);
 // 整个回合没有服务器快照时仍然不给总数。
 const lost=new Set(),state=new LiveEngine(chess,review.meta.mySeat,true);
 for(const f of record.frames){state.push(f);if(state.current.round===5&&[302,306,354].includes(f.msg))lost.add(f);}
 assert.equal(briefFromReview(buildMatchReview({...record,frames:record.frames.filter(f=>!lost.has(f))},chess)).spent,null);
 const interrupted=buildMatchReview({...record,header:{...record.header,interrupted:true}},chess);
 assert.equal(interrupted.meta.cleared,false);
 console.log('PASS 15 real rounds, 416G, free refresh, duplicate and missing receipt, manual stop');
}else console.log('SKIP optional solo fixture');
const coopSample=fs.existsSync(dir) && fs.readdirSync(dir).find(n=>n.startsWith('2026-12-21_21-18-11_')&&n.endsWith('.jsonl'));
if(coopSample){
 const record=readRecord(path.join(dir,coopSample)),review=buildMatchReview(record,chess);
 const summary=briefFromReview(review),mine=review.assistSummary.bySeat[review.meta.mySeat-1];
 assert.deepEqual([summary.coopLeaks,summary.cover,summary.spent],[16,44,254]);
 assert.deepEqual([mine.leakedIntoAssist,mine.caughtForTeam],[16,44]);
 assert(summary.grabs.every(g=>g.grabbed<=g.seen));
 assert.deepEqual([grabs(summary)['仇白'],grabs(summary)['诗怀雅']],[[4,5],[6,7]]);
 // R15 用服务器结算：四人之和等于 Boss 总血量；R14 没有结算，本方取逐次上报。
 const boss=n=>review.damage.find(d=>d.round===n),r15=boss(15);
 assert.deepEqual([summary.boss14,summary.boss15],[2832960,4180597]);
 assert(Math.abs(r15.players.reduce((n,p)=>n+p.damage,0)/r15.bossMaxHp-1)<0.001);
 assert.equal(r15.operators.find(o=>o.seat===review.meta.mySeat&&o.name==='其他来源').damage,3300878);
 assert.deepEqual([boss(14).bossMaxHp,boss(14).defeated],[12180375,true]);
 // 没人漏怪就没有协防阶段，按 0 计；发生过协防但明细缺失则不给总数。
 const quiet=review.rounds.filter(r=>!r.isBoss && !r.summary.assist);
 assert.deepEqual(quiet.map(r=>[r.round,r.summary.leaks,!!r.summary.assistMissing]),[[2,0,false],[6,0,false]]);
 const partial=review.rounds.find(r=>r.round===3);partial.summary.assistMissing=true;
 assert.deepEqual([briefFromReview(review).coopLeaks,briefFromReview(review).cover],[null,null]);
 // 只丢协防开始包时，引擎能从结算包补全；整段都没有时，本方漏怪仍能从作战结算得到。
 const engine=new LiveEngine(chess,review.meta.mySeat,true);
 const assistFrames=new Set(record.frames.filter(f=>{const before=engine.current.phase;engine.push(f);
  return engine.current.round===1 && (before==='assist'||engine.current.phase==='assist');}));
 const drop=set=>briefFromReview(buildMatchReview({...record,frames:record.frames.filter(f=>!set.has(f))},chess));
 assert(assistFrames.size>1);
 assert.deepEqual([drop(new Set([...assistFrames].slice(0,1))).coopLeaks,drop(assistFrames).coopLeaks],[16,16]);
 console.log('PASS co-op leaks and cover from the assist summary, rounds without assist, missing assist');
}else console.log('SKIP optional co-op fixture');
// 公开样例随仓库分发，没有本地录像时也能跑。
const publicCoop=path.join(__dirname,'fixtures','records','fixture-v3_1-multi-full.jsonl');
const coopFiles=[coopSample&&path.join(dir,coopSample),fs.existsSync(publicCoop)&&publicCoop].filter(Boolean);
for(const file of coopFiles){
 const record=readRecord(file),review=buildMatchReview(record,chess),seat=review.meta.mySeat,full=briefFromReview(review);
 const normal=review.rounds.filter(r=>!r.isBoss),ownLeaks=normal.reduce((n,r)=>n+r.summary.leaks,0);
 const engine=new LiveEngine(chess,seat,true),assistOf=new Map();
 for(const f of record.frames){engine.push(f);if(engine.current.phase==='assist')assistOf.set(f,engine.current.round);}
 const replay=edit=>{const r=buildMatchReview({...record,frames:record.frames.map(edit).filter(Boolean)},chess);return {r,brief:briefFromReview(r)};};
 const totals=b=>[b.coopLeaks,b.cover],at=(r,round)=>r.rounds.find(x=>x.round===round).summary;
 assert.equal(full.coopLeaks,ownLeaks);
 // 中途才开始抓包：列出没录到的回合，整局总数留空。
 const late=briefFromReview({...review,rounds:review.rounds.slice(11)});
 assert.deepEqual([full.missing,late.missing,totals(late),late.spent],[[],[1,2,3,4,5,6,7,8,9,10,11],[null,null],null]);
 // 兜怪的人当回合自己都没漏；「自己漏了怪又没有协防明细」因此不影响兜怪数。
 for(const r of normal)for(const d of r.summary.assist?.defenders??[])assert.equal(r.summary.assist.players[d.seat-1].leaks,0);
 // 人人漏怪：没有协防阶段，直接扣血。
 const leaked=normal.find(r=>r.summary.leaks>0).round;
 const skipped=replay(f=>assistOf.get(f)===leaked?null:f);
 assert.deepEqual([at(skipped.r,leaked).assist,!!at(skipped.r,leaked).assistMissing],[null,false]);
 assert.deepEqual(totals(skipped.brief),totals(full));
 // 协防超时：没有 313，剩下的怪记为超时，已经结清。
 const covered=normal.find(r=>r.summary.assist?.defenders.some(d=>d.seat===seat&&d.caught>0));
 const timeout=replay(f=>assistOf.get(f)===covered.round&&[313,367,369].includes(f.msg)?null:f);
 assert.deepEqual([at(timeout.r,covered.round).assist.status,at(timeout.r,covered.round).assist.pending,!!at(timeout.r,covered.round).assistMissing],['timeout',0,false]);
 assert.deepEqual(totals(timeout.brief),[full.coopLeaks,full.cover-covered.summary.assist.defenders.find(d=>d.seat===seat).caught]);
 // 整局没有协防：兜怪是 0，不是未知。座位未知时也一样。
 const none=replay(f=>assistOf.has(f)?null:f);
 assert.equal(none.r.assistSummary.rounds,0);
 assert.deepEqual(totals(none.brief),[ownLeaks,0]);
 const noSeat=r=>briefFromReview({...r,meta:{...r.meta,mySeat:null}});
 assert.deepEqual([totals(noSeat(none.r)),totals(noSeat(review))],[[ownLeaks,0],[null,null]]);
 // 进入过协防但明细解析不出来，仍然不给总数。
 const broken=replay(f=>assistOf.get(f)!==covered.round?f:f.msg===302?{...f,data:f.data.subarray(0,60)}:[313,367,369].includes(f.msg)?null:f);
 assert.deepEqual([at(broken.r,covered.round).assist,at(broken.r,covered.round).assistMissing],[null,true]);
 assert.deepEqual(totals(broken.brief),[null,null]);
 console.log(`PASS ${path.basename(file).slice(0,24)}: everyone leaked, assist timeout, no assist at all, unknown seat, broken assist`);
}
if(!coopFiles.length)console.log('SKIP co-op edge cases: no record');
{
 // 动态扫描 records/ 中本机初始策略为 band_random 的录包（兼容不同开发者本地录包与早停局）
 const candidates=[];
 if(fs.existsSync(dir)){
  for(const fname of fs.readdirSync(dir).sort()){
   if(!fname.endsWith('.jsonl'))continue;
   const full=path.join(dir,fname);
   let maybe=false;
   try{
    const lines=fs.readFileSync(full,'utf8').split(/\r?\n/);
    for(const line of lines){
     if(!line||(!line.includes('"msg":300')&&!line.includes('"msg": 300')))continue;
     const obj=JSON.parse(line);
     if(obj?.msg===300&&typeof obj.data==='string'&&Buffer.from(obj.data,'base64').includes('band_random')){
      maybe=true;break;
     }
    }
   }catch{/* 忽略损坏文件 */}
   if(!maybe)continue;
   try{
    const rec=readRecord(full);
    const f300=rec.frames.find(f=>f.dir==='s2c'&&f.msg===300);
    if(!f300)continue;
    const seat=detectSeat(rec.frames)??rec.header.seat??4;
    const me=parseChessPlayers(f300.data).find(p=>p.seat===seat);
    if(me?.initialBandId==='band_random')candidates.push({fname,rec});
   }catch{/* 忽略损坏文件 */}
  }
 }
 let tested=0,no300Sample=null;
 for(const {fname,rec} of candidates){
  const rev=buildMatchReview(rec,chess);
  if(!rev.rounds.length)continue;
  const brief=briefFromReview(rev);
  assert.equal(rev.strategy?.initialBandId,'band_random',fname);
  assert.equal(rev.strategy?.band,'“追随者们”',fname);
  assert.equal(rev.strategy?.name,'好多委托！',fname);
  assert.deepEqual(rev.strategy?.switched,[],fname);
  assert.ok((rev.strategy?.roundCommands?.length??0)>=1,`${fname}: roundCommands should not be empty`);
  assert.equal(brief.openingBand,'“追随者们”',fname);
  assert.equal(brief.strategy,'“追随者们”',fname);
  assert.ok(suggestRecordName(rev).includes('_“追随者们”_'),`${fname}: ${suggestRecordName(rev)}`);
  if(!no300Sample&&rec.frames.some(f=>f.dir==='s2c'&&f.msg===302&&f.data.includes('aceffect_band_72'))){
   no300Sample={fname,rec};
  }
  tested++;
 }
 if(tested){
  if(no300Sample){
   // 去掉开局 s2c:300（模拟中途抓包）仍应通过 aceffect_band_72 / skill_change_2 推断为“追随者们”
   const no300=buildMatchReview({...no300Sample.rec,frames:no300Sample.rec.frames.filter(f=>f.msg!==300)},chess);
   const briefNo300=briefFromReview(no300);
   assert.equal(no300.strategy?.initialBandId,'band_random',no300Sample.fname);
   assert.equal(briefNo300.openingBand,'“追随者们”',no300Sample.fname);
   assert.equal(briefNo300.strategy,'“追随者们”',no300Sample.fname);
  }
  console.log(`PASS ${tested} real band_random record(s)${no300Sample?' (with and without s2c:300)':''}`);
 }else console.log('SKIP optional band_random fixtures');
}
