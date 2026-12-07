import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { PineTS,Indicator } from 'pinets'
import { PineEngine } from '@luxalgo/vela-pinets'
import { installPineRuntimeCompat,setPineSymbolCatalog } from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
installPineRuntimeCompat()

const symbolInfo={mintick:.01,ticker:'TEST',tickerid:'TEST',timezone:'Etc/UTC',type:'crypto',session:'24x7',currency:'USDT',minmove:1,pricescale:100,pointvalue:1}
const candles=n=>Array.from({length:n},(_,i)=>({time:1600000000000+i*3600000,openTime:1600000000000+i*3600000,closeTime:1600000000000+(i+1)*3600000,open:100,high:103,low:98,close:101,volume:10}))

test('trade namespaces keep numeric counts, history and named per-trade queries in Pine v5/v6',async()=>{
  for(const version of [5,6]){
    const engine=new PineEngine(),prepared=await engine.prepare(`//@version=${version}
strategy("Trade queries",initial_capital=10000,commission_type=strategy.commission.cash_per_contract,commission_value=0.5)
strategy.risk.max_position_size(contracts=2)
if bar_index==0
    strategy.entry("L",strategy.long,qty=5,comment="Opened")
if bar_index==2
    strategy.close("L",comment="Closed")
plot(strategy.position_size,"Size")
plot(strategy.closedtrades,"Closed count")
plot(strategy.opentrades,"Open count")
plot(strategy.opentrades[1],"Previous open")
plot(strategy.closedtrades.profit(trade_num=strategy.closedtrades-1),"Profit")
plot(strategy.closedtrades.commission(0),"Commission")
plot(strategy.closedtrades.entry_price(0),"Entry")
plot(strategy.closedtrades.exit_price(trade_num=0),"Exit")
plot(strategy.closedtrades.entry_time(0),"Entry time")
plot(strategy.closedtrades.exit_time(0),"Exit time")
plot(strategy.closedtrades.entry_comment(0)=="Opened" and strategy.closedtrades.exit_comment(0)=="Closed"?1:0,"Comments")
plot(strategy.opentrades.entry_price(trade_num=0),"Open entry")
plot(strategy.closedtrades.max_drawdown(99),"Invalid trade")
plot(str.length("ABC"),"Length")`,'trade-queries-'+version)
    let session
    try{
      const bars=[10,20,30,40].map((close,i)=>({...candles(4)[i],open:close,high:close+1,low:close-1,close}))
      const model=await new Promise((resolve,reject)=>{session=engine.execute({prepared,bars,market:{symbol:'TEST',timeframe:'60',symbolInfo:{...symbolInfo,mincontract:1}},mode:'static'},{onModel:resolve,onError:reject})})
      const values=title=>model.series.find(series=>series.title===title)?.points.map(point=>Number.isFinite(point.value)?point.value:null)
      assert.deepEqual(values('Size'),[0,2,2,0]);assert.deepEqual(values('Closed count'),[0,0,0,1])
      assert.deepEqual(values('Open count'),[0,1,1,0]);assert.deepEqual(values('Previous open'),[null,0,1,1])
      assert.deepEqual(values('Profit'),[null,null,null,38]);assert.deepEqual(values('Commission'),[null,null,null,2])
      assert.deepEqual(values('Entry'),[null,null,null,20]);assert.deepEqual(values('Exit'),[null,null,null,40])
      assert.deepEqual(values('Entry time'),[null,null,null,bars[1].openTime]);assert.deepEqual(values('Exit time'),[null,null,null,bars[3].openTime])
      assert.deepEqual(values('Comments'),[0,0,0,1]);assert.deepEqual(values('Open entry'),[null,20,20,null])
      assert.deepEqual(values('Invalid trade'),[null,null,null,null]);assert.deepEqual(values('Length'),[3,3,3,3])
    }finally{session?.stop()}
  }
})

test('original v7.2 contract: 240 bars, 38 events, tolerance 1e-7',async()=>{
  const root=new URL('../../',import.meta.url)
  const fixture=JSON.parse(fs.readFileSync(new URL('./fixtures/pine-runtime/runtime-fixture-20260920.json',import.meta.url)))
  const original=fs.readFileSync(new URL('strategies/pine/eth_ema55_manual_chart_v7_2.pine',root),'utf8').replace(/\r\n/g,'\n')
  // The renamed indicator differs from the frozen source only in its title.
  const historical = original.replace('indicator("OpenTrading ETH · EMA55 · 当前周期 v7.2",',
    'indicator("Heimdall ETH · EMA55 · 当前周期 v7.2",')
  assert.equal(crypto.createHash('sha256').update(historical).digest('hex'),fixture.source_sha256)
  const source=fs.readFileSync(new URL('./fixtures/pine-runtime/runtime-harness-20260920.pine',import.meta.url),'utf8')
  const logs=[],originalLog=console.log
  try{
    console.log=(...args)=>logs.push(args.join(' '))
    await new PineTS({getMarketData:async()=>candles(891),getSymbolInfo:async()=>symbolInfo},'TEST','60',891).run(source)
  }finally{console.log=originalLog}
  assert.ok(logs.some(line=>line.includes('PASS | bars=240 | events=38/38 | mismatches=0')),logs.join('\n'))
})

test('chart adapter renders v5/v6 plots, fill, labels, boxes, lines and table',async()=>{
  for(const version of [5,6]){
    const engine=new PineEngine()
    const prepared=await engine.prepare(`//@version=${version}
indicator("Visual", overlay=true)
a=plot(ta.ema(close, 3), color=color.green)
b=plot(ta.sma(close, 5), color=color.red)
fill(a,b,color=color.new(color.green,80))
plotshape(bar_index==6)
if bar_index==6
    label.new(bar_index,high,"L")
    line.new(bar_index-2,low,bar_index,high)
    box.new(bar_index-2,high,bar_index,low)
var t=table.new(position.top_right,1,1)
if barstate.islast
    table.cell(t,0,0,"ok")`,'visual')
    let session
    const model=await new Promise((resolve,reject)=>{
      session=engine.execute({prepared,bars:candles(10),market:{symbol:'TEST',timeframe:'60',symbolInfo},mode:'static'}, {onModel:resolve,onError:reject})
    })
    session.stop()
    assert.ok(model.series.length>=2)
    assert.ok(model.fills.length>=1)
    assert.ok(model.labels.length>=1)
    assert.ok(model.lines.length>=1)
    assert.ok(model.boxes.length>=1)
    assert.ok(model.tables.length>=1)
  }
})

test('live updates roll back var, retain scalar varip, confirm bars and avoid duplicate labels',async(t)=>{
  const engine=new PineEngine()
  const prepared=await engine.prepare(`//@version=6
indicator("Live")
var int v=0
varip int ip=0
v+=1
ip+=1
plot(v,"var")
plot(ip,"varip")
plot(barstate.isconfirmed?1:0,"confirmed")
label.new(bar_index,high,"x")`,'live')
  const now=Math.floor(Date.now()/60000)*60000
  let clock=now+30000
  t.mock.method(Date,'now',()=>clock)
  const bars=Array.from({length:5},(_,i)=>({time:now-(4-i)*60000,open:100,high:103,low:98,close:101,volume:1}))
  let session,deliver,fail
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject})
  let pending=next()
  const timeout=setTimeout(()=>fail(new Error('No live update after 5 seconds')),5000)
  try{
    session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'live'},{onModel:m=>deliver(m),onError:e=>fail(e)})
    const initial=await pending
    const value=(m,title)=>m.series.find(s=>s.title===title).points.at(-1).value
    assert.equal(value(initial,'var'),5)
    assert.equal(value(initial,'confirmed'),0)
    // Let the initial stream finish publishing its fingerprint before the next tick.
    await new Promise(resolve=>setTimeout(resolve,10))
    pending=next();bars[4]={...bars[4],close:102};session.notifyBars()
    const update=await pending
    assert.equal(value(update,'var'),5)
    assert.equal(value(update,'varip'),6)
    assert.equal(update.labels.length,5)
    await new Promise(resolve=>setTimeout(resolve,10))
    clock=now+60001
    pending=next();bars.push({...bars[4],time:now+60000,close:102.5});session.notifyBars()
    const appended=await pending
    assert.equal(value(appended,'var'),6)
    assert.equal(appended.labels.length,6)
    assert.equal(appended.series.find(s=>s.title==='confirmed').points.at(-2).value,1)
  }finally{clearTimeout(timeout);session?.stop()}
})

test('live closing fills wait for confirmation and repeated updates retain one exit at the prior close',async(t)=>{
  const engine=new PineEngine(),prepared=await engine.prepare(`//@version=6
strategy("Live close",initial_capital=10000,process_orders_on_close=true)
if bar_index==3
    strategy.entry("L",strategy.long,qty=1)
if bar_index==4
    strategy.close("L")
plot(strategy.position_size,"Size")
plot(strategy.closedtrades,"Closed")
plot(strategy.netprofit,"Profit")`,'live-close')
  const now=Math.floor(Date.now()/86400000)*86400000+12*3600000
  let clock=now+30000,session,deliver,fail,timer
  t.mock.method(Date,'now',()=>clock)
  const bars=Array.from({length:5},(_,i)=>({time:now-(4-i)*60000,open:100,high:103,low:98,close:101,volume:1}))
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject;timer=setTimeout(()=>reject(Error('Live close did not update')),5000)})
  const receive=async pending=>{try{return await pending}finally{clearTimeout(timer)}}
  const readings=model=>['Size','Closed','Profit'].map(title=>model.series.find(series=>series.title===title).points.at(-1).value)
  let pending=next()
  try{
    session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'live'},{onModel:model=>deliver(model),onError:error=>fail(error)})
    assert.deepEqual(readings(await receive(pending)),[1,0,0])
    await new Promise(resolve=>setTimeout(resolve,10));pending=next();bars[4]={...bars[4],close:102};session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[1,0,0])
    await new Promise(resolve=>setTimeout(resolve,10));clock=now+60001;pending=next();bars.push({time:now+60000,open:110,high:112,low:109,close:111,volume:1});session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[0,1,1])
    await new Promise(resolve=>setTimeout(resolve,10));pending=next();bars[5]={...bars[5],close:110};session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[0,1,1])
  }finally{clearTimeout(timer);session?.stop()}
})

test('live strategy rollback restores risk counters and forced exits instead of consuming the same bar twice',async(t)=>{
  const engine=new PineEngine(),prepared=await engine.prepare(`//@version=6
strategy("Live risk",initial_capital=10000)
strategy.risk.max_intraday_filled_orders(2)
if bar_index>=3
    strategy.order("L",strategy.long,qty=1)
plot(strategy.position_size,"Size")
plot(strategy.opentrades,"Open")
plot(strategy.closedtrades,"Closed")`,'live-risk')
  const now=Math.floor(Date.now()/86400000)*86400000+12*3600000
  let clock=now+30000,session,deliver,fail,timer
  t.mock.method(Date,'now',()=>clock)
  const bars=Array.from({length:5},(_,i)=>({time:now-(4-i)*60000,open:100,high:103,low:98,close:101,volume:1}))
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject;timer=setTimeout(()=>reject(Error('Live risk did not update')),5000)})
  const receive=async pending=>{try{return await pending}finally{clearTimeout(timer)}}
  const readings=model=>['Size','Open','Closed'].map(title=>model.series.find(series=>series.title===title).points.at(-1).value)
  let pending=next()
  try{
    session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'live'},{onModel:model=>deliver(model),onError:error=>fail(error)})
    // Handlers read the current waiter after each streamed model.
    // The first open bar contains exactly one eligible entry.
    assert.deepEqual(readings(await receive(pending)),[1,1,0])
    await new Promise(resolve=>setTimeout(resolve,10));pending=next();bars[4]={...bars[4],close:102};session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[1,1,0])
    await new Promise(resolve=>setTimeout(resolve,10));clock=now+60001;pending=next();bars.push({...bars[4],time:now+60000});session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[0,0,2])
    await new Promise(resolve=>setTimeout(resolve,10));pending=next();bars[5]={...bars[5],close:101};session.notifyBars()
    assert.deepEqual(readings(await receive(pending)),[0,0,2])
  }finally{clearTimeout(timer);session?.stop()}
})


test('live rollback respects local varip, independent function calls, collections, points and UDT fields',async(t)=>{
  const engine=new PineEngine()
  const prepared=await engine.prepare(`//@version=6
indicator("Scoped varip")
type Counter
    int bars=0
    varip int ticks=0
var Counter counter=Counter.new()
counter.bars+=1
counter.ticks+=1
var int count=0
count+=1
local=0
if barstate.islast
    varip int count=100
    count+=1
    local:=count
f()=>
    varip int calls=0
    calls+=1
    calls
var array<float> regular=array.new<float>()
varip array<float> persistent=array.new<float>()
varip matrix<float> mat=matrix.new<float>(1,1,0)
varip map<string,float> dict=map.new<string,float>()
varip chart.point p=chart.point.now(0)
array.push(regular,close)
array.push(persistent,close)
matrix.set(mat,0,0,matrix.get(mat,0,0)+1)
map.put(dict,"ticks",nz(map.get(dict,"ticks"))+1)
p.price+=1
plot(count,"global")
plot(local,"local")
plot(f(),"call1")
plot(f(),"call2")
plot(array.size(regular),"regular")
plot(array.size(persistent),"persistent")
plot(matrix.get(mat,0,0),"matrix")
plot(map.get(dict,"ticks"),"map")
plot(p.price,"point")
plot(counter.bars,"udt-var")
plot(counter.ticks,"udt-varip")`,'scoped-varip')
  const now=Math.floor(Date.now()/60000)*60000
  t.mock.method(Date,'now',()=>now+30000)
  const bars=Array.from({length:5},(_,i)=>({time:now-(4-i)*60000,open:100,high:103,low:98,close:101,volume:1}))
  let session,deliver,fail
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject})
  const values=model=>Object.fromEntries(model.series.map(series=>[series.title,series.points.at(-1).value]))
  let pending=next()
  const timeout=setTimeout(()=>fail(new Error('No scoped varip update after 5 seconds')),5000)
  try{
    session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'live'},{onModel:model=>deliver(model),onError:e=>fail(e)})
    const initial=values(await pending)
    assert.deepEqual(initial,{global:5,local:101,call1:5,call2:5,regular:5,persistent:5,matrix:5,map:5,point:5,'udt-var':5,'udt-varip':5})
    await new Promise(resolve=>setTimeout(resolve,10))
    pending=next();bars[4]={...bars[4],close:102};session.notifyBars()
    const updated=values(await pending)
    assert.deepEqual(updated,{global:5,local:102,call1:6,call2:6,regular:5,persistent:6,matrix:6,map:6,point:6,'udt-var':5,'udt-varip':6})
  }finally{clearTimeout(timeout);session?.stop()}
})

test('secondary Pine contexts use the verified market metadata',async()=>{
  setPineSymbolCatalog([{id:'binance:usdm:ETHUSDT',symbol:'ETHUSDT',exchange:'binance',market:'usdm',currency:'USDT',timezone:'Etc/UTC',session:'24x7',name:'ETH/USDT',metadata:{mintick:.001,pointvalue:1}}])
  try{
    const pine=new PineTS({getMarketData:async()=>candles(5),getSymbolInfo:async()=>({...symbolInfo,currency:'USD',mintick:.01})},'BINANCE:ETHUSDT.P','60',5)
    const context=await pine.run('//@version=6\nindicator("Metadata")\nplot(syminfo.mintick,"tick")')
    assert.equal(context.pine.syminfo.currency,'USDT')
    assert.equal(context.pine.syminfo.type,'futures')
    assert.equal(context.plots.tick.data.at(-1).value,.001)
  }finally{setPineSymbolCatalog([])}
})

test('security requests inherit tester inputs in sliced and full-script computation paths',async()=>{
  setPineSymbolCatalog([])
  const start=Date.UTC(2026,0,1),day=86400000
  const daily=[1,2,3,4].map((price,index)=>({openTime:start+index*day,closeTime:start+(index+1)*day,open:price,high:price,low:price,close:price,volume:1}))
  const hourly=Array.from({length:96},(_,index)=>({openTime:start+index*3600000,closeTime:start+(index+1)*3600000,open:index+1,high:index+1,low:index+1,close:index+1,volume:1}))
  const provider={getMarketData:async(symbol,timeframe)=>timeframe==='60'?hourly:daily,getSymbolInfo:async()=>({...symbolInfo,currency:'USD'})}
  for(const expression of ['request.security("OTHER","D",ta.sma(close,length))','request.security(symbol="OTHER",timeframe="D",expression=ta.sma(close,length))']){
    const pine=new PineTS(provider,'TEST','D',4)
    const context=await pine.run(new Indicator('//@version=6\nindicator("Inputs")\nlength=input.int(2,"Length")\nplot('+expression+',"value")',{length:3}))
    assert.equal(context.plots.value.data.at(-1).value,3)
  }
  const lower=await new PineTS(provider,'TEST','D',4).run(new Indicator('//@version=6\nindicator("Lower inputs")\nlength=input.int(2,"Length")\nvalues=request.security_lower_tf("OTHER","60",ta.sma(close,length))\nplot(array.last(values),"value")',{length:3}))
  assert.equal(lower.plots.value.data.at(-1).value,95)
})

test('minute requests keep complete aligned intrabars across tail refreshes and catch-up bars',async()=>{
  const start=Date.UTC(2026,0,1),minute=60000
  const bar=(index,duration)=>({openTime:start+index*duration,closeTime:start+(index+1)*duration,
    open:100+index,high:102+index,low:99+index,close:101+index,volume:1})
  let primary=Array.from({length:2},(_,index)=>bar(index,5*minute))
  let minutes=Array.from({length:11},(_,index)=>bar(index,minute))
  const provider={getMarketData:async(symbol,timeframe,limit,from,to)=>(timeframe==='1'?minutes:primary)
    .filter(row=>(from==null||row.openTime>=from)&&(to==null||row.openTime<=to)),getSymbolInfo:async()=>symbolInfo}
  const source=`//@version=6
indicator("Minute coverage")
[times,values]=request.security_lower_tf(syminfo.tickerid,"1",[time+0,close+0.0])
[sampleTime,sampleClose]=request.security(syminfo.tickerid,"1",[time+0,close+0.0],lookahead=barmerge.lookahead_off)
var float total=0
total+=close
plot(array.size(times),"Count")
plot(array.size(times)>0?array.first(times):na,"First")
plot(array.size(times)>0?array.last(times):na,"Last")
plot(array.size(values)>0?array.last(values):na,"Last close")
plot(sampleTime,"Sample time")
plot(sampleClose,"Sample close")
plot(total,"Total")`
  const pine=new PineTS(provider,'TEST','5',2,start,start+10*minute),context=await pine.run(source)
  const values=ctx=>Object.fromEntries(Object.entries(ctx.plots).map(([title,plot])=>[title,plot.data.at(-1).value]))
  const initial=values(context)
  assert.equal(initial.Count,5);assert.equal(initial.Last,start+9*minute)
  minutes=Array.from({length:15},(_,index)=>bar(index,minute))
  for(let update=0;update<3;update++){
    await pine.updateTail(context)
    assert.deepEqual(values(context),initial)
    for(const cached of Object.values(context.cache).filter(value=>value?.pineTS)){
      const data=cached.context.data.openTime.data
      assert.deepEqual(data,minutes.map(row=>row.openTime))
      for(const parameter of Object.values(cached.context.params))if(Array.isArray(parameter))assert.equal(parameter.length,data.length+1)
    }
  }
  primary=Array.from({length:5},(_,index)=>bar(index,5*minute))
  minutes=Array.from({length:25},(_,index)=>bar(index,minute))
  await pine.updateTail(context)
  const fresh=await new PineTS(provider,'TEST','5',5,start,start+25*minute).run(source)
  assert.deepEqual(values(context),values(fresh))
  assert.equal(values(context).Count,5)
  assert.deepEqual(context.data.openTime.data,primary.map(row=>row.openTime))
})

test('indexed minute selection preserves gaps, boundary exclusion and lookahead modes',async()=>{
  const start=Date.UTC(2026,0,1),minute=60000
  const bar=(index,duration)=>({openTime:start+index*duration,closeTime:start+(index+1)*duration,
    open:100+index,high:102+index,low:99+index,close:101+index,volume:1})
  const primary=Array.from({length:5},(_,index)=>bar(index,5*minute))
  const minutes=Array.from({length:20},(_,index)=>bar(index,minute)).filter((_,index)=>index!==9)
  const provider={getMarketData:async(symbol,timeframe)=>timeframe==='1'?minutes:primary,getSymbolInfo:async()=>symbolInfo}
  const context=await new PineTS(provider,'TEST','5',5,start,start+25*minute).run(`//@version=6
indicator("Minute boundaries")
values=request.security_lower_tf(syminfo.tickerid,"1",time+0)
plot(array.size(values),"Count")
plot(request.security(syminfo.tickerid,"1",time+0),"Last")
plot(request.security(syminfo.tickerid,"1",time+0,lookahead=barmerge.lookahead_on),"Ahead")
plot(request.security(syminfo.tickerid,"1",time+0,gaps=barmerge.gaps_on,lookahead=barmerge.lookahead_on),"First")`)
  const values=title=>context.plots[title].data.map(point=>Number.isFinite(point.value)?(title==='Count'?point.value:(point.value-start)/minute):null)
  assert.deepEqual(values('Count'),[5,4,5,5,0])
  assert.deepEqual(values('Last'),[4,8,14,19,null]);assert.deepEqual(values('Ahead'),[4,8,14,19,null])
  assert.deepEqual(values('First'),[0,5,10,15,null])
})

test('direct time and price tuples keep a distinct timestamp for every requested minute',async()=>{
  const start=Date.UTC(2026,0,1)
  const bars=(count,step)=>Array.from({length:count},(_,index)=>({time:start+index*step,openTime:start+index*step,closeTime:start+(index+1)*step,open:100+index,high:102+index,low:99+index,close:101+index,volume:1}))
  const context=await new PineTS({getMarketData:async(symbol,timeframe)=>timeframe==='1'?bars(10,60000):bars(2,300000),getSymbolInfo:async()=>symbolInfo},'TEST','5',2).run(`//@version=6
indicator("Minute timestamps")
[times,opens,closes]=request.security_lower_tf(syminfo.tickerid,"1",[time,open,close])
plot(array.first(times),"First")
plot(array.last(times),"Last")
plot(array.first(opens),"Open")
plot(array.last(closes),"Close")`)
  const values=title=>context.plots[title].data.map(point=>point.value)
  assert.deepEqual(values('First'),[start,start+300000]);assert.deepEqual(values('Last'),[start+240000,start+540000])
  assert.deepEqual(values('Open'),[100,105]);assert.deepEqual(values('Close'),[105,110])
})
