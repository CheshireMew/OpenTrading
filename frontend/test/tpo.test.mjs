import test from 'node:test'
import assert from 'node:assert/strict'
import {buildTpoProfiles,tpoLevels,tpoLetter,tpoPeriodWindow,tpoRowTicks,tpoSettings,tpoSourceTimeframe,tpoValueArea,tpoZonedTime,tpoTouchBars} from '../src/modules/chartWorkspace/tpo.mjs'
const day=Date.UTC(2025,0,6),hour=3600000,info={timezone:'Etc/UTC',metadata:{mintick:1},timeframes:['1m','5m','30m']}
const bar=(i,low,high,options={})=>({time:day+i*1800000,closeTime:day+(i+1)*1800000,open:low,high,low,close:high,volume:10,closed:true,sessionStart:day,sessionEnd:day+2*hour,...options})
const settings={rowSize:'manual',ticksPerRow:1}
test('TPO counts each time block once per price, independently of volume, and calculates value, balance, rotation and profile statistics',()=>{
  const bars=[bar(0,100,102),bar(1,101,103),bar(2,101,104),bar(3,102,104)],result=buildTpoProfiles(bars,info,settings,{cutoff:day+2*hour}),p=result.profiles[0]
  assert.equal(p.complete,true);assert.equal(p.totalTpo,13);assert.deepEqual(p.rows.map(row=>row.blocks.length),[1,3,4,3,2]);assert.equal(p.rows[p.poc].price,102);assert.equal(p.totalVolume,40)
  assert.equal(p.ibHigh,103);assert.equal(p.ibLow,100);assert.equal(p.ibComplete,true);assert.equal(p.rotation,4);assert.equal(p.poorHigh,true);assert.equal(p.poorLow,false);assert.equal(p.abovePoc,5);assert.equal(p.belowPoc,4)
  assert.ok(Math.abs(p.rows.reduce((sum,row)=>sum+row.volume,0)-40)<1e-8)
  const changed=buildTpoProfiles(bars.map(row=>({...row,volume:0})),info,settings,{cutoff:day+2*hour}).profiles[0]
  assert.deepEqual(changed.rows.map(row=>row.blocks),p.rows.map(row=>row.blocks));assert.equal(changed.totalVolume,0)
  const va=tpoValueArea([1,3,6,3,3],70);assert.deepEqual([va.poc,va.low,va.high],[2,1,3]);assert.equal(tpoValueArea([2,3,1,3,2],70).poc,1)
})
test('letters repeat after both alphabets and automatic rows follow 300 visible bars and the documented scale increments',()=>{
  assert.deepEqual([0,25,26,51,52].map(tpoLetter),['A','Z','a','z','A'])
  assert.equal(tpoRowTicks([{low:0,high:8000}],1),100);assert.equal(tpoRowTicks([{low:0,high:8800}],1),100);assert.equal(tpoRowTicks([{low:0,high:80000}],1),1000)
  assert.equal(tpoRowTicks([{low:0,high:1}],1),1);assert.equal(tpoRowTicks([{low:0,high:8000}],1,{...settings,ticksPerRow:7}),7)
  assert.equal(tpoRowTicks([{low:0,high:1e9},...Array(300).fill({low:0,high:800})],1),10)
})
test('calendar periods and custom full-day sessions respect DST rather than assuming 24 hours',()=>{
  const zone='America/New_York',from=tpoZonedTime(Date.UTC(2025,2,9),zone),to=tpoZonedTime(Date.UTC(2025,2,10),zone)
  assert.equal(to-from,23*hour);assert.deepEqual(tpoPeriodWindow(from+hour,{periodUnit:'d'},zone),{from,to})
  const bars=Array.from({length:23},(_,i)=>({time:from+i*hour,closeTime:from+(i+1)*hour,open:100,low:100,high:101,close:101,volume:1,closed:true}))
  const result=buildTpoProfiles(bars,info,{...settings,session:'custom',blockSize:'1h',session1StartHour:0,session1StartMinute:0,session1EndHour:24},{cutoff:to,timezone:zone}).profiles[0]
  assert.equal(result.from,from);assert.equal(result.to,to);assert.equal(result.blocks.length,23);assert.equal(result.complete,true)
  const autumn=tpoPeriodWindow(Date.UTC(2025,10,2,12),{},zone);assert.equal(autumn.to-autumn.from,25*hour)
  const week=tpoPeriodWindow(Date.UTC(2025,0,8),{periodUnit:'w'});assert.equal(week.from,day);assert.equal(week.to,day+7*24*hour)
  const month=tpoPeriodWindow(Date.UTC(2024,1,20),{periodUnit:'M'});assert.equal(month.to-month.from,29*24*hour)
})
test('overlapping custom sessions split at every intersection and remain inside actual market hours',()=>{
  const samples=Array.from({length:192},(_,i)=>bar(0,100,101,{time:day+4*hour+i*300000,closeTime:day+4*hour+(i+1)*300000,sessionStart:day+4*hour,sessionEnd:day+20*hour})),config={...settings,session:'custom',sessionCount:2,session1StartHour:4,session1StartMinute:0,session1EndHour:20,session2StartHour:9,session2StartMinute:30,session2EndHour:16}
  const profiles=buildTpoProfiles(samples,info,config,{cutoff:day+20*hour}).profiles
  assert.deepEqual(profiles.map(p=>[p.from,p.to]),[[day+4*hour,day+9.5*hour],[day+9.5*hour,day+16*hour],[day+16*hour,day+20*hour]]);assert.ok(profiles.every(p=>p.complete));assert.equal(profiles.reduce((sum,p)=>sum+p.totalVolume,0),1920)
  assert.equal(tpoSourceTimeframe(info,config),'5m');assert.equal(tpoSourceTimeframe(info,{...config,session1StartMinute:1}),'1m')
})
test('splits and merges rebuild the time blocks, letters and value areas and survive serialization',()=>{
  const bars=[bar(0,100,102),bar(1,101,103),bar(2,102,104),bar(3,103,105)],cutoff=day+2*hour
  const split=buildTpoProfiles(bars,info,{...settings,splits:[day+hour]},{cutoff}).profiles;assert.equal(split.length,2);assert.deepEqual(split.map(p=>p.blocks.map(b=>b.letter)),[['A','B'],['A','B']]);assert.ok(split.every(p=>p.complete))
  const second=bars.map(b=>({...b,time:b.time+24*hour,closeTime:b.closeTime+24*hour,sessionStart:b.sessionStart+24*hour,sessionEnd:b.sessionEnd+24*hour})),saved=tpoSettings(JSON.parse(JSON.stringify({...settings,merges:[day+24*hour]})))
  const merged=buildTpoProfiles([...bars,...second],info,saved,{cutoff:cutoff+24*hour}).profiles;assert.equal(merged.length,1);assert.equal(merged[0].blocks.length,8);assert.equal(merged[0].totalVolume,80);assert.equal(merged[0].complete,true)
})
test('missing or future source candles stay incomplete and only completed profiles extend to their next price intersection',()=>{
  const bars=[bar(0,100,102),bar(1,101,103),bar(2,101,104),bar(3,102,104)],cutoff=day+2*hour
  const missing=buildTpoProfiles([bars[0],bars[2],bars[3]],info,settings,{cutoff}).profiles[0];assert.equal(missing.complete,false)
  assert.equal(tpoLevels([missing],[],settings).length,0)
  const future=buildTpoProfiles(bars,info,settings,{cutoff:day+45*60000,replay:true}).profiles[0];assert.equal(future.blocks.length,1);assert.equal(future.totalVolume,10);assert.equal(future.complete,false)
  const complete=buildTpoProfiles(bars,info,settings,{cutoff}).profiles[0],later=[bar(4,102,105,{time:cutoff,closeTime:cutoff+1800000})],levels=tpoLevels([complete],later,settings)
  assert.equal(levels.length,1);assert.equal(levels[0].kind,'Poc');assert.equal(levels[0].to,later[0].closeTime);assert.equal(levels[0].touchedAt,later[0].time)
})
test('invalid sizes, unordered data and an excessive price grid fail before creating a misleading profile',()=>{
  assert.throws(()=>tpoSettings({periodCount:0}),/tpoInvalidSettings/);assert.throws(()=>tpoSettings({session:'custom',periodUnit:'w'}),/tpoSessionsNeedDay/)
  assert.throws(()=>buildTpoProfiles([bar(1,1,2),bar(0,1,2)],info,settings),/tpoSourceGap/)
  assert.throws(()=>buildTpoProfiles([bar(0,0,5000)],info,settings),/tpoTooManyRows/)
})
test('extensions use finer observations after profile completion and prefer the earliest proven touch over an overlapping coarse candle',()=>{
  const bars=[bar(0,100,102),bar(1,101,103),bar(2,101,104),bar(3,102,104)],profile=buildTpoProfiles(bars,info,settings,{cutoff:day+2*hour}).profiles[0],coarse=bar(0,90,200,{closeTime:day+4*hour}),later=bar(4,102,105)
  assert.equal(tpoLevels([profile],[coarse],settings)[0].to,Infinity)
  const observed=tpoLevels([profile],tpoTouchBars([...bars,later],[coarse]),settings)[0];assert.equal(observed.to,day+2.5*hour)
  const wide=bar(4,102,105,{closeTime:day+3*hour}),fine=Array.from({length:60},(_,i)=>bar(4,i<45?100:102.5,i<45?101:104,{time:day+2*hour+i*60000,closeTime:day+2*hour+(i+1)*60000}))
  assert.equal(tpoLevels([profile],tpoTouchBars([wide],fine),settings)[0].to,day+2*hour+46*60000)
})
