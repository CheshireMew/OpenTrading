import test from 'node:test'
import assert from 'node:assert/strict'
import {PineEngine} from '@luxalgo/vela-pinets'
import {createPineChartSession,pineChartWindow,pineChartWarmup} from '../src/modules/chartWorkspace/pineChartHistory.mjs'
import {installPineRuntimeCompat} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
installPineRuntimeCompat()
const start=Date.UTC(2024,0,1)
const candles=(count,step=300000,offset=0)=>Array.from({length:count},(_,i)=>({time:start+(i+offset)*step,closeTime:start+(i+offset+1)*step,open:100+i+offset,high:102+i+offset,low:99+i+offset,close:101+i+offset,volume:1,closed:true}))
const tick=async()=>{for(let i=0;i<8;i++)await Promise.resolve()}

test('chart padding counts candles equally on minute, daily and weekly periods',()=>{
  for(const step of [60000,86400000,7*86400000]){
    const rows=candles(5000,step),range={left:rows[4900].time,right:rows.at(-1).time},plan=pineChartWindow(rows,range)
    assert.equal(plan.rows.length,600);assert.equal(plan.rows[0],rows[4400]);assert.equal(plan.live,true)
    const older=pineChartWindow(rows,{left:rows[1000].time,right:rows[1100].time})
    assert.equal(older.rows[0],rows[500]);assert.equal(older.rows.at(-1),rows[1228]);assert.equal(older.live,false)
  }
})

test('warm-up follows declared history, input lengths, constant expressions and nested averages',()=>{
  const source='//@version=6\nindicator("Length")\nlength=input.int(20)\nplot(ta.ema(close,length))\nplot(close[800])'
  assert.equal(pineChartWarmup(source),800)
  assert.equal(pineChartWarmup(source,{length:200}),2000)
  assert.equal(pineChartWarmup(source,{length:200},{max_bars_back:3000}),3000)
  assert.equal(pineChartWarmup('//@version=6\nindicator("Nested")\nbase=600\nplot(ta.sma(ta.sma(close,base),base*2))'),1800)
  assert.equal(pineChartWarmup('//@version=6\nindicator("Manual")\nlength=input.int(1200)\nfloat total=0\nfor i=0 to length-1\n    total+=close[i]\nplot(total/length)'),1199)
  assert.equal(pineChartWarmup('//@version=6\nindicator("Scoped")\nlength=input.int(1200)\nf()=>\n    length=20\n    ta.sma(close,length)\nplot(ta.sma(close,length))\nplot(f())'),1200)
})

test('chart windows cache history, retain one live state and append every new bar without restarting',async()=>{
  let rows=candles(5000),calls=[],models=[]
  const engine={execute(request,handlers){
    const call={request,handlers,stopped:false,updates:0};calls.push(call)
    queueMicrotask(()=>handlers.onModel({id:calls.length}))
    return {stop(){call.stopped=true},notifyBars(){call.updates++},getContext:async()=>({first:request.getBars()[0].time,last:request.getBars().at(-1).time})}
  }}
  const source='//@version=6\nindicator("Windows")\nplot(close)'
  const session=createPineChartSession(engine,{prepared:{props:[],reactsToViewport:false},bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'5'},
    visibleRange:{left:rows[4900].time,right:rows[4999].time},mode:'live'},{onModel:model=>models.push(model)},{source})
  await tick();assert.equal(calls.length,1);assert.equal(calls[0].request.bars.length,600)
  const original=calls[0]
  rows.push(...candles(3,300000,5000));await session.notifyBars();await tick()
  assert.equal(calls.length,1);assert.equal(original.request.getBars().length,603);assert.equal(original.updates,1)
  await session.setVisibleRange({left:rows[1000].time,right:rows[1100].time});await tick()
  assert.equal(calls.length,2);assert.equal(calls[1].request.mode,'static');assert.equal(calls[1].request.bars.length,729)
  const historical=calls[1]
  rows.push(...candles(2,300000,5003));await session.notifyBars();await tick()
  assert.equal(original.request.getBars().length,605);assert.equal(historical.updates,0)
  await session.setVisibleRange({left:rows[4900].time,right:rows.at(-1).time});await tick()
  assert.equal(calls.length,2);assert.equal((await session.getContext()).first,rows[4400].time)
  await session.setVisibleRange({left:rows[1010].time,right:rows[1110].time});await tick()
  assert.equal(calls.length,2);assert.equal((await session.getContext()).first,rows[500].time)
  session.stop();assert.ok(calls.every(call=>call.stopped));assert.ok(models.length>=4)
})

test('unchanged completed history settles without starting another computation',async()=>{
  const rows=candles(2000),calls=[]
  let settled=0
  const engine={execute(request,handlers){calls.push(request);queueMicrotask(()=>handlers.onModel({}));return {stop(){},notifyBars(){throw Error('Unchanged bars were recalculated')}}}}
  const session=createPineChartSession(engine,{prepared:{props:[],reactsToViewport:false},bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'5'},
    visibleRange:{left:rows[1900].time,right:rows[1999].time},mode:'live'},{onModel(){},onDone(){settled++}},{source:'//@version=6\nindicator("Stable")\nplot(close)'})
  await tick();await session.notifyBars('complete');assert.equal(calls.length,1);assert.equal(settled,1)
  session.stop()
})

test('static chart windows retain completion callbacks and bounded execution while panning',async()=>{
  const engine=new PineEngine(),source='//@version=6\nindicator("Static window")\nplot(close,"Close")'
  const prepared=await engine.prepare(source,'static-window'),rows=candles(5000)
  let session,resolveDone,rejectDone,model,timer
  const next=()=>new Promise((resolve,reject)=>{resolveDone=resolve;rejectDone=reject;timer=setTimeout(()=>reject(Error('Static window did not complete')),5000)})
  try{
    let done=next()
    session=createPineChartSession(engine,{prepared,bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'5'},
      visibleRange:{left:rows[4900].time,right:rows[4999].time},mode:'static'},
      {onModel:value=>model=value,onDone:()=>{clearTimeout(timer);resolveDone()},onError:error=>{clearTimeout(timer);rejectDone(error)}},{source})
    await done
    assert.ok(model.series[0].points.length<1200)
    done=next();await session.setVisibleRange({left:rows[1000].time,right:rows[1100].time});await done
    assert.ok(model.series[0].points.length<1200)
    assert.ok(model.series[0].points.some(point=>point.time===rows[1000].time))
  }finally{clearTimeout(timer);session?.stop()}
})

test('extra primary warm-up is fetched by candle count and secondary requests avoid the blanket thirty-day range',async()=>{
  let rows=candles(1000),queries=[],calls=[]
  const source='//@version=6\nindicator("Warmup")\nplot(ta.ema(close,20))'
  const engine={execute(request,handlers){calls.push(request);queueMicrotask(()=>handlers.onModel({}));return {stop(){},notifyBars(){}}}}
  const session=createPineChartSession(engine,{prepared:{props:[],reactsToViewport:false},bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'5'},
    visibleRange:{left:rows[100].time,right:rows[200].time},mode:'live',fetchSeries:async(symbol,timeframe,range)=>{
      queries.push({symbol,timeframe,...range});return candles(400,300000,-400)
    }},{onModel(){}},{source})
  await tick();assert.equal(queries[0].limit,400);assert.equal(queries[0].to,rows[0].time-1)
  assert.equal(calls[0].bars[0].time,start-400*300000)
  await calls[0].fetchSeries('OTHER','1',{from:start-30*86400000,to:rows[200].time})
  assert.equal(queries.at(-1).from,calls[0].bars[0].time-200*60000)
  session.stop()
})

test('a long daily SMA has its full required context without computing five thousand chart candles',async()=>{
  const engine=new PineEngine(),source='//@version=6\nindicator("Daily SMA")\nlength=input.int(1000)\nplot(ta.sma(close,length),"Average")'
  const prepared=await engine.prepare(source,'daily-history'),rows=candles(5000,86400000)
  let session,timer
  try{
    const model=await new Promise((resolve,reject)=>{
      timer=setTimeout(()=>reject(Error('Daily window did not complete')),5000)
      session=createPineChartSession(engine,{prepared,bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'D',symbolInfo:{ticker:'TEST',tickerid:'TEST',timezone:'Etc/UTC',session:'24x7',currency:'USD',mintick:.01}},
        visibleRange:{left:rows[4900].time,right:rows[4999].time},mode:'live'},{onModel:resolve,onError:reject},{source})
    })
    const points=model.series.find(series=>series.title==='Average').points
    assert.ok(points.length<1500)
    assert.equal(points.at(-1).value,(rows[4000].close+rows[4999].close)/2)
    assert.ok(Number.isFinite(points.find(point=>point.time===rows[4900].time).value))
  }finally{clearTimeout(timer);session?.stop()}
})
