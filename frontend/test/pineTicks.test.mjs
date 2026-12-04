import test from 'node:test'
import assert from 'node:assert/strict'
import {PineTS,Indicator} from 'pinets'
import {PineEngine} from '@luxalgo/vela-pinets'
import {installPineRuntimeCompat,setPinePrimaryBars,setPineSymbolCatalog} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
installPineRuntimeCompat()
const stamp=Date.UTC(2025,0,1),symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m'],timezone:'Etc/UTC',metadata:{mintick:.01}}
async function evaluate(tf,style='standard',open=true){
  const rows=[0,1].map((i)=>({time:stamp,openTime:stamp,closeTime:stamp,open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:!open||i===0,key:style==='standard'?`tick:${stamp}:${i*1000}:1000`:'renko:'+i}))
  setPineSymbolCatalog([symbol]);setPinePrimaryBars('BINANCE:TESTUSDT',tf,rows,style)
  const provider={getMarketData:async()=>rows,getSymbolInfo:async()=>({ticker:'TESTUSDT',tickerid:'BINANCE:TESTUSDT',currency:'USDT',timezone:'Etc/UTC',mintick:.01})}
  return new PineTS(provider,'BINANCE:TESTUSDT',tf,2).run(new Indicator('//@version=6\nindicator("Tick semantics")\nplot(timeframe.isticks?1:0,"Ticks")\nplot(timeframe.isintraday?1:0,"Intraday")\nplot(timeframe.isminutes?1:0,"Minutes")\nplot(timeframe.multiplier,"Multiplier")\nplot(timeframe.in_seconds(),"Seconds")\nplot(timeframe.change(timeframe.period)?1:0,"Changed")\nplot(time_close,"End")\nplot(time_close(timeframe.period),"Called")\nplot(time_close[1],"Previous")\nplot(request.security(syminfo.tickerid,timeframe.period,close),"Self")\nplot(barstate.islastconfirmedhistory?1:0,"History")\nplot(barstate.isconfirmed?1:0,"Confirmed")'))
}
test('Pine tick timeframes retain count units, distinguish same-time bars and leave an unfinished close unknown',async()=>{
  const result=await evaluate('1000T'),values=title=>result.plots[title].data.map(point=>point.value)
  assert.deepEqual(values('Ticks'),[1,1]);assert.deepEqual(values('Multiplier'),[1000,1000]);assert.ok(values('Seconds').every(Number.isNaN));assert.deepEqual(values('Changed'),[0,1])
  assert.deepEqual(values('Intraday'),[1,1]);assert.deepEqual(values('Minutes'),[0,0]);assert.deepEqual(values('Self'),[101,102]);assert.equal(values('Called')[0],stamp);assert.ok(Number.isNaN(values('Called')[1]))
  assert.equal(values('End')[0],stamp);assert.ok(Number.isNaN(values('End')[1]));assert.equal(values('Previous')[1],stamp)
  assert.deepEqual(values('History'),[1,0]);assert.deepEqual(values('Confirmed'),[1,0])
  const closed=await evaluate('1000T','standard',false)
  assert.equal(closed.plots.End.data.at(-1).value,stamp);assert.deepEqual(closed.plots.History.data.map(point=>point.value),[0,1])
})
test('price-based projections follow the same unknown-close and last-confirmed-history rules',async()=>{
  const result=await evaluate('1m','renko')
  assert.deepEqual(result.plots.Ticks.data.map(point=>point.value),[0,0]);assert.equal(result.plots.Seconds.data.at(-1).value,60)
  assert.deepEqual(result.plots.Intraday.data.map(point=>point.value),[1,1]);assert.deepEqual(result.plots.Minutes.data.map(point=>point.value),[1,1])
  assert.equal(result.plots.End.data[0].value,stamp);assert.ok(Number.isNaN(result.plots.End.data[1].value));assert.deepEqual(result.plots.History.data.map(point=>point.value),[1,0])
})

async function tickScript(tf,initial){
  const engine=new PineEngine(),prepared=await engine.prepare(`//@version=6
indicator("Ordered ticks")
f()=>
    varip int count=0
    count+=1
    count
var int committed=0
varip int observed=0
var array<float> regular=array.new<float>()
varip array<float> persistent=array.new<float>()
array.push(regular,close)
array.push(persistent,close)
committed+=1
observed+=1
plot(f(),"Local")
plot(array.size(regular),"Regular")
plot(array.size(persistent),"Persistent")
plot(committed,"Committed")
plot(observed,"Observed")
plot(barstate.isnew?1:0,"New")
plot(barstate.isrealtime?1:0,"Live")
plot(barstate.isconfirmed?1:0,"Confirmed")
plot(barstate.islast?1:0,"Last")
plot(time_close,"End")
plot(ta.sma(close,2),"Average")
label.new(bar_index,high,"x")`,'ticks')
  let bars=initial,finish,fail
  const next=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})
  let model,pending=next()
  setPineSymbolCatalog([symbol]);setPinePrimaryBars('BINANCE:TESTUSDT',tf,bars)
  const session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol:'BINANCE:TESTUSDT',timeframe:tf,symbolInfo:{currency:'USDT',timezone:'Etc/UTC',mintick:.01}},mode:'static'},
    {onModel:value=>{model=value},onDone:()=>finish(model),onError:error=>fail(error)})
  return {session,initial:await pending,async update(rows){bars=rows;setPinePrimaryBars('BINANCE:TESTUSDT',tf,bars);pending=next();session.notifyBars('complete');return pending}}
}
const tick=(first,count=1,step=10)=>({key:`tick:${stamp}:${first}:${step}`,time:stamp,closeTime:stamp,open:100+first,high:101+first,low:99+first,close:100+first+count/10,volume:count,closed:count===step,firstTradeId:String(first),lastTradeId:String(first+count-1),tradeCount:count})
const values=(model,title)=>model.series.find(series=>series.title===title).points.map(point=>point.value)
test('forming tick bars roll ordinary variables back, retain varip and append simultaneous bars once',async()=>{
  const run=await tickScript('10T',[tick(0,10),tick(10)])
  try{
    assert.deepEqual(values(run.initial,'Committed'),[1,2]);assert.deepEqual(values(run.initial,'Observed'),[1,2])
    const update=await run.update([tick(0,10),tick(10,2)])
    assert.deepEqual(values(update,'Committed'),[1,2]);assert.deepEqual(values(update,'Observed'),[1,3]);assert.deepEqual(values(update,'New'),[1,0]);assert.equal(update.labels.length,2)
    assert.deepEqual(values(update,'Local'),[1,3]);assert.deepEqual(values(update,'Regular'),[1,2]);assert.deepEqual(values(update,'Persistent'),[1,3])
    const advance=await run.update([tick(0,10),tick(10,10),tick(20)])
    assert.deepEqual(values(advance,'Committed'),[1,2,3]);assert.deepEqual(values(advance,'Observed'),[1,4,5]);assert.deepEqual(values(advance,'Live'),[0,1,1]);assert.deepEqual(values(advance,'Last'),[0,1,1]);assert.deepEqual(values(advance,'Confirmed'),[1,1,0]);assert.deepEqual(values(advance,'New'),[1,0,1]);assert.equal(advance.labels.length,3)
    assert.equal(values(advance,'End')[1],stamp);assert.equal(values(advance,'End')[2],null)
    assert.ok(Math.abs(values(advance,'Average').at(-1)-115.55)<1e-8)
  }finally{run.session.stop()}
})
test('one forming bar retains varip and closed 1T bars commit without re-executing their predecessor',async()=>{
  const single=await tickScript('10T',[tick(0)])
  try{const updated=await single.update([tick(0,2)]);assert.deepEqual(values(updated,'Committed'),[1]);assert.deepEqual(values(updated,'Observed'),[2]);assert.deepEqual(values(updated,'Local'),[2]);assert.deepEqual(values(updated,'Regular'),[1]);assert.deepEqual(values(updated,'Persistent'),[2]);assert.equal(updated.labels.length,1)}finally{single.session.stop()}
  const closed=await tickScript('1T',[tick(0,1,1),tick(1,1,1)])
  try{const appended=await closed.update([tick(0,1,1),tick(1,1,1),tick(2,1,1)]);assert.deepEqual(values(appended,'Committed'),[1,2,3]);assert.deepEqual(values(appended,'Observed'),[1,2,3]);assert.deepEqual(values(appended,'Live'),[0,0,1]);assert.equal(appended.labels.length,3)}finally{closed.session.stop()}
})
