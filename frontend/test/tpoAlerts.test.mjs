import test from 'node:test'
import assert from 'node:assert/strict'
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {normalizeTechnicalSpec} from '../src/modules/chartWorkspace/technicalConditions.mjs'
import {captureTpoAlertSettings,normalizeTpoAlertSettings,tpoAlertSettings,tpoAlertLevels,validateTpoCheckpoint} from '../src/modules/chartWorkspace/tpoAlerts.mjs'
import {buildTpoProfiles,tpoLevels} from '../src/modules/chartWorkspace/tpo.mjs'
const start=Date.UTC(2025,0,6),day=86400000,step=1800000
const info={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','5m','30m','1h'],metadata:{mintick:1}}
const bar=(time,low=100,high=101,duration=step)=>({time,closeTime:time+duration,open:low,high,low,close:high,volume:1,closed:true})
const days=(count=4)=>Array.from({length:48*count},(_,index)=>bar(start+index*step,index>=48&&index<96?200:100,index>=48&&index<96?201:101))
const spec=extra=>({version:1,kind:'tpo',timeframe:'30m',initial_bars:2,tpo:normalizeTpoAlertSettings({ticksPerRow:1,...extra})})
function reader(rows,{missing,requests=[]}={}){
  return async query=>{
    requests.push(query)
    let bars=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end)
    bars=query.start==null?bars.slice(-query.limit):bars.slice(0,query.limit)
    return {symbol:info,timeframe:query.timeframe,bars,...(missing?{replay_coverage:{complete:false,missing_ranges:missing}}:{})}
  }
}
const compute=(value,bars,readTpoPage,after=Number.MAX_SAFE_INTEGER,checkpoint)=>runTechnicalComputation({spec:value,bars,symbol:info,after,checkpoint,readTpoPage},{})

test('TPO snapshots freeze enabled extensions, automatic row size, timezone and independent custom sessions',()=>{
  assert.equal(captureTpoAlertSettings({extendPoc:'none'},'Etc/UTC',7),undefined)
  const saved=captureTpoAlertSettings({session:'custom',sessionCount:2,session1StartHour:21,session1EndHour:2,session2StartHour:1,session2EndHour:5,showPoc:false,extendVah:'forever',splits:[start+step]},'America/New_York',7,'session')
  assert.equal(saved.level,'Vah');assert.equal(saved.extendPoc,'none');assert.equal(saved.ticksPerRow,7);assert.equal(saved.origin,'session');assert.deepEqual(saved.sessions,[{start:1290,end:120},{start:60,end:300}])
  const flat=tpoAlertSettings(saved);assert.equal(flat.rowSize,'manual');assert.equal(flat.session2StartHour,1);assert.equal(flat.sessionCount,2)
  const valid=spec()
  for(const invalid of [{...valid,tpo:undefined},{...valid,chart:{type:'heikinashi'}},{...valid,kind:'pine'},{...valid,conditions:[{left:'close',right:'number',value:1,operator:'gt'}]},{...valid,tpo:{...valid.tpo,timezone:'not-a-zone'}}])assert.throws(()=>normalizeTechnicalSpec(invalid))
})

test('completed levels survive serialization, source eviction and multiple monitor restarts without resurrecting consumed levels',async()=>{
  const source=days(),value=spec(),parents=source.slice(48,50),requests=[]
  const armed=await compute(value,parents,reader(source))
  assert.equal(armed.alerts.length,0);assert.equal(armed.engine,'TPO');assert.equal(armed.adapter,'opentrading-1');assert.equal(armed.checkpoint.levels.length,1);assert.equal(armed.checkpoint.levels[0].price,100.5)
  const checkpoint=JSON.parse(JSON.stringify(armed.checkpoint)),next=source.slice(49,97)
  const resumed=await compute({...value,seed_start:parents[0].time},next,reader(source.slice(48),{requests}),armed.through,checkpoint)
  assert.equal(resumed.alerts.length,1);assert.equal(resumed.alerts[0].bar_time,start+2*day);assert.equal(resumed.alerts[0].price,100.5)
  assert.equal(resumed.seed_start,parents[0].time);assert.equal(requests[0].start,start+day);assert.equal(resumed.checkpoint.levels.some(level=>level.price===100.5),false)
  const later=await compute(value,source.slice(96,98),reader(source.slice(96)),resumed.through,JSON.parse(JSON.stringify(resumed.checkpoint)))
  assert.equal(later.alerts.length,0);assert.equal(later.checkpoint.levels.length,1)
  await assert.rejects(compute(spec({ticksPerRow:2}),next,reader(source),armed.through,checkpoint),/参数或检查进度/)
  assert.throws(()=>validateTpoCheckpoint({...checkpoint,levels:[...checkpoint.levels,...checkpoint.levels]}),/延伸价位/)
})

test('persistent extensions fire once per closed parent and keep monitoring after a touch, while unfinished profiles create no levels',async()=>{
  const source=days(),value=spec({extendPoc:'forever'}),armed=await compute(value,source.slice(48,50),reader(source))
  const resumed=await compute(value,source.slice(49,98),reader(source),armed.through,armed.checkpoint)
  assert.equal(resumed.alerts.length,2);assert.equal(new Set(resumed.alerts.map(event=>event.id)).size,2);assert.ok(resumed.alerts.every(event=>event.price===100.5))
  assert.ok(resumed.checkpoint.levels.some(level=>level.price===100.5));assert.equal(resumed.checkpoint.profileThrough,start+2*day)
  assert.ok(resumed.checkpoint.levels.every(level=>level.start<=start+2*day))
})

test('all six conditions share the chart profile levels, including single-print bands and poor extremes',async()=>{
  for(const kind of tpoAlertLevels){
    const source=days(2),base=48
    const ranges=kind==='SinglePrints'?[[100,102],[102,104],[104,104],[104,105]]:[[100,104],[100,104],[100,104],[100,104]]
    ranges.forEach(([low,high],i)=>{source[base+i]=bar(start+day+i*step,low,high)})
    source[base+4]=bar(start+day+4*step,99,106)
    const value=spec({level:kind,session:'custom',sessions:[{start:0,end:120}],...Object.fromEntries(tpoAlertLevels.map(level=>['extend'+level,'forever']))})
    const settings=tpoAlertSettings(value.tpo),profile=buildTpoProfiles(source.slice(base,base+4),info,settings,{cutoff:start+day+4*step}).profiles[0]
    const expected=tpoLevels([profile],[],settings).filter(level=>level.kind===kind)
    assert.ok(expected.length,kind)
    const result=await compute(value,source.slice(base+3,base+5),reader(source),start+day+4*step)
    const current=result.alerts.filter(event=>event.id.startsWith(profile.id+':'))
    assert.equal(current.length,expected.length,kind);assert.deepEqual(current.map(event=>event.price).sort(),expected.map(level=>level.price).sort())
  }
})

test('missing closed blocks and forged coverage fail before a checkpoint is returned, but a genuinely forming tail is allowed',async()=>{
  const source=days(),parents=source.slice(48,50)
  await assert.rejects(compute(spec(),parents,reader(source.filter((_,index)=>index!==20))),/未推进警报进度/)
  await assert.rejects(compute(spec(),parents,reader(source,{missing:[{start:start+day-step,end:start+day}]})),/未推进警报进度/)
  const fine=Array.from({length:62},(_,i)=>bar(start+day+i*60000,200,201,60000))
  const result=await compute({...spec(),timeframe:'1m'},fine.slice(60,62),reader(source))
  assert.equal(result.through,fine.at(-1).closeTime);assert.equal(result.checkpoint.levels.length,1)
})

test('pre-arming touches consume old lines, split snapshots are frozen and finer blocks prove a touch inside a larger parent',async()=>{
  const source=days(),value=spec({session:'custom',sessions:[{start:0,end:60}],splits:[start+day+step]})
  source[48]=bar(start+day,100,101);source[49]=bar(start+day+step,100,101);source[50]=bar(start+day+2*step,100,101)
  const parents=[bar(start+day,99,102,2*step),bar(start+day+2*step,99,102,2*step)]
  const result=await compute({...value,timeframe:'1h'},parents,reader(source),start+day)
  const split=result.alerts.filter(event=>event.id.includes('tpo:'+(start+day)+':'+(start+day+step)))
  assert.equal(split.length,1);assert.equal(split[0].bar_time,start+day)
  const later=await compute(spec(),source.slice(98,100),reader(source),start+2*day)
  assert.equal(later.alerts.length,0);assert.ok(!later.checkpoint.levels.some(level=>level.start===start+day&&level.price===100.5))
})

test('merged exchange sessions retain their real predecessor over a weekend and never revive it before the new session closes its first block',async()=>{
  const exchange={...info,id:'yahoo:index:TEST',exchange:'yahoo',market:'index',session:'0930-1030'},opening=start+19*step,friday=opening-3*day
  const sessions=[friday,opening,opening+day].map(time=>({from:time,to:time+2*step}))
  const rows=sessions.flatMap((session,index)=>[0,1].map(i=>({...bar(session.from+i*step,index===1?200:100,index===1?201:index===2?103:102),sessionStart:session.from,sessionEnd:session.to}))),requests=[]
  const read=async query=>{
    requests.push(query)
    let bars=rows.filter(bar=>(query.start==null||bar.time>=query.start)&&bar.closeTime<=query.end)
    bars=query.start==null?bars.slice(-query.limit):bars.slice(0,query.limit)
    const proof=[],missing=[];let cursor=query.start??query.end
    for(const session of sessions){
      if(session.to<=cursor||session.from>=query.end)continue
      if(session.from>cursor)proof.push({start:cursor,end:Math.min(session.from,query.end)})
      const end=Math.min(session.to,query.end),last=bars.filter(bar=>bar.sessionStart===session.from).at(-1),observed=last?.closeTime??Math.max(cursor,session.from)
      if(observed<end)missing.push({start:observed,end})
      cursor=end
    }
    if(cursor<query.end)proof.push({start:cursor,end:query.end})
    const after=bars.at(-1)?.closeTime??query.end,next=sessions.find(session=>session.to>after)
    return {symbol:exchange,timeframe:query.timeframe,bars,replay_coverage:{complete:!missing.length,non_trading_ranges:proof,missing_ranges:missing,next_start:next?Math.max(after,next.from):query.end+day}}
  }
  const value=spec({session:'regular',merges:[opening]}),earlyParents=[bar(opening,200,201,300000),bar(opening+300000,200,201,300000)]
  const early=await runTechnicalComputation({spec:{...value,timeframe:'5m'},symbol:exchange,bars:earlyParents,readTpoPage:read},{})
  assert.equal(early.checkpoint.levels.length,0);assert.equal(early.checkpoint.pendingFrom,friday);assert.equal(early.checkpoint.profileThrough,0)
  const prepared=await runTechnicalComputation({spec:value,symbol:exchange,bars:rows.slice(2,4),readTpoPage:read},{})
  assert.equal(prepared.checkpoint.levels.length,1);assert.ok(prepared.checkpoint.levels[0].id.startsWith('tpo:'+friday+':'+(opening+2*step)+':'))
  assert.ok(requests.some(query=>query.limit===1&&query.end===opening));assert.ok(requests.some(query=>query.start===friday))
  const resumed=await runTechnicalComputation({spec:value,symbol:exchange,bars:rows.slice(3,5),readTpoPage:read,after:prepared.through,checkpoint:prepared.checkpoint},{})
  assert.equal(resumed.alerts.length,1);assert.equal(resumed.alerts[0].bar_time,opening+day)
  const shortSession=async query=>({...await read(query),bars:[],replay_coverage:{complete:false,missing_ranges:[{start:query.end-300000,end:query.end}],non_trading_ranges:[{start:query.start,end:query.end-300000}],next_start:query.end+day}})
  await assert.rejects(runTechnicalComputation({spec:{...spec(),timeframe:'5m'},symbol:exchange,bars:earlyParents,readTpoPage:shortSession},{}),/未推进警报进度/)
  await assert.rejects(compute(spec({session:'pre'}),days().slice(48,50),reader(days())),/盘前或盘后/)
})
