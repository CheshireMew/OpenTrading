import test from 'node:test'
import assert from 'node:assert/strict'
import {PineEngine} from '@luxalgo/vela-pinets'
import {PineTS} from 'pinets'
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

test('static viewport subscription retains intrabar state across ticks, zoom, history and a new bar',async()=>{
  const engine=new PineEngine(),source='//@version=6\nindicator("Live tail")\nvarip int ticks=0\nif barstate.isnew\n    ticks:=0\nticks+=1\nplot(ticks,"Ticks")\nplot(close,"Close")\nplotshape(barstate.isrealtime,"Live")'
  const prepared=await engine.prepare(source,'live-tail'),rows=candles(2500)
  rows.at(-1).closed=false
  const range=(width,offset=0)=>({left:rows.at(-width-offset).time,right:rows.at(-1-offset).time})
  let session,receive,fail
  const next=async action=>{
    let timer
    const result=new Promise((resolve,reject)=>{receive=resolve;fail=reject;timer=setTimeout(()=>reject(Error('no chart output')),3500)})
    try{await action();return await result}finally{clearTimeout(timer)}
  }
  const read=(model,name)=>model.series.find(s=>s.title===name).points.at(-1).value
  try{
    const initial=await next(()=>{
      session=createPineChartSession(engine,{prepared,bars:rows,getBars:()=>rows,market:{symbol:'TEST',timeframe:'5'},
        mode:'static',visibleRange:range(100)},{onModel:model=>receive(model),onError:error=>fail(error)},{source})
    })
    assert.equal(read(initial,'Ticks'),1)
    rows[2499]={...rows[2499],close:9999}
    const updated=await next(()=>session.notifyBars())
    assert.equal(read(updated,'Ticks'),2);assert.equal(read(updated,'Close'),9999)
    const wider=await next(()=>session.setVisibleRange(range(900)))
    assert.equal(read(wider,'Ticks'),2)
    assert.ok(wider.series[0].points.some(p=>p.time===rows.at(-900).time))
    assert.equal(new Set(wider.series[0].points.map(p=>p.time)).size,wider.series[0].points.length)
    const third=await next(()=>session.notifySource({changed:true,closed:false}))
    assert.equal(read(third,'Ticks'),3)
    await next(()=>session.setVisibleRange(range(100,1800)))
    const back=await next(()=>session.setVisibleRange(range(100)))
    assert.equal(read(back,'Ticks'),3)
    rows[2499]={...rows[2499],closed:true}
    rows.push({...candles(1,300000,2500)[0],closed:false})
    const appended=await next(()=>session.notifyBars())
    assert.equal(read(appended,'Ticks'),1)
    assert.equal(read(appended,'Close'),rows.at(-1).close)
    rows[2498]={...rows[2498],close:555}
    const corrected=await next(()=>session.notifyBars('complete'))
    assert.equal(corrected.series.find(s=>s.title==='Close').points.at(-3).value,555)
  }finally{session?.stop()}
})

test('comments and strings do not disable incremental execution, but real chart references track the viewport',async t=>{
  const engine=new PineEngine(),rows=candles(1500)
  rows.at(-1).closed=false
  const run=t.mock.method(PineTS.prototype,'run'),tail=t.mock.method(PineTS.prototype,'updateTail')
  const range=width=>({left:rows.at(-width).time,right:rows.at(-1).time})
  for(const dependent of [false,true]){
    const source=['//@version=6','indicator("chart.right_visible_bar_time")','// chart.left_visible_bar_time',
      dependent?'plot(chart.left_visible_bar_time)':'plot(close)'].join('\n')
    const prepared=await engine.prepare(source,'test-'+dependent)
    let session,receive,fail
    const next=action=>new Promise((resolve,reject)=>{receive=resolve;fail=reject;action()})
    try{
      await next(()=>{session=createPineChartSession(engine,{prepared,bars:rows,market:{symbol:'TEST',timeframe:'5'},
        visibleRange:range(100),mode:'static'},{onModel:model=>receive(model.series[0].points.at(-1).value),onError:error=>fail(error)},{source})})
      const before=run.mock.callCount()
      if(dependent){
        assert.equal(await next(()=>session.setVisibleRange(range(120))),range(120).left)
        assert.equal(run.mock.callCount(),before+1)
      }else{
        for(let i=1;i<=12;i++){
          rows[1499]={...rows[1499],close:1600+i/16}
          assert.equal(await next(()=>session.notifyBars('update')),rows.at(-1).close)
        }
        assert.equal(run.mock.callCount(),before)
        assert.equal(tail.mock.callCount(),12)
      }
    }finally{session?.stop()}
  }
})

test('a live five-minute update and a correction to a closed hour reach an unchanged hourly candle',async()=>{
  const source='//@version=6\nindicator("Intrabars")\n[times,prices]=request.security_lower_tf(syminfo.tickerid,"5",[time,close])\nplot(array.size(prices)>0?array.last(prices):na,"Last")'
  const engine=new PineEngine(),prepared=await engine.prepare(source,'five-minute')
  const rows=candles(620,3600000),lower=candles(619*12+2)
  rows.at(-1).closed=false;lower.at(-1).closed=false
  let session,notify,reject,requests=0
  const read=async action=>{
    let timer
    const model=new Promise((resolve,fail)=>{notify=resolve;reject=fail;timer=setTimeout(()=>fail(Error('no lower chart update')),4000)})
    try{await action();return (await model).series[0].points.slice(-2).map(point=>point.value)}
    finally{clearTimeout(timer)}
  }
  try{
    const first=await read(()=>{
      session=createPineChartSession(engine,{prepared,bars:rows,market:{symbol:'TEST',timeframe:'60'},
        mode:'static',visibleRange:{left:rows[520].time,right:rows.at(-1).time},
        fetchSeries:async()=>{requests++;return structuredClone(lower)}},{onModel:model=>notify(model),onError:error=>reject(error)},{source})
    })
    assert.deepEqual(first,[lower.at(-3).close,lower.at(-1).close])
    lower.at(-1).close=12345
    const changed=await read(()=>session.notifySource({...lower.at(-1),changed:true}))
    assert.deepEqual(changed,[first[0],12345])
    const before=requests
    for(let i=0;i<10;i++)assert.deepEqual(await read(()=>session.notifySource({...lower.at(-1),changed:false})),changed)
    assert.equal(requests,before)
    lower.at(-3).close=8888
    const corrected=await read(()=>session.notifySource({...lower.at(-3),changed:true}))
    assert.deepEqual(corrected,[8888,12345])
  }finally{session?.stop()}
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

test('a Binance chart overlaps primary and lower timeframe reads and reuses the prefix without changing the calculation window',async()=>{
  const step=3600000,rows=candles(1000,step),requests=[],executions=[]
  const source='//@version=6\nindicator("History",max_bars_back=850)\n[t,p]=request.security_lower_tf(syminfo.tickerid,"5",[time,close],calc_bars_count=12000)\nplot(close)'
  let release
  const pending=new Promise(resolve=>{release=resolve})
  const session=createPineChartSession({execute(r,h){executions.push(r);queueMicrotask(()=>h.onModel({series:[]}));return {stop(){}}}},
    {prepared:{props:[{key:'max_bars_back',defval:850}]},bars:rows,market:{symbol:'BINANCE:ETHUSDT',timeframe:'60'},mode:'static',
      visibleRange:{left:rows[800].time,right:rows.at(-1).time},
      fetchSeries:async(s,tf,range)=>{requests.push([tf,range]);return tf==='60'?pending:[]}},
    {onModel(){}},{source})
  try{
    await tick()
    assert.deepEqual(requests.map(([tf,r])=>[tf,r.limit]),[['60',1000],['5',12000]])
    assert.equal(executions.length,0)
    release(candles(1000,step,-1000));await tick()
    assert.equal(executions[0].bars.length,1178)
    assert.equal(executions[0].bars[0].time,requests[1][1].from)
    await executions[0].fetchSeries('BINANCE:ETHUSDT','5',requests[1][1])
    assert.equal(requests.length,2)
    await session.setVisibleRange({left:rows[460].time,right:rows[659].time})
    assert.equal(executions[1].bars.length,1306)
    assert.deepEqual(requests.map(([tf])=>tf),['60','5','5'])
  }finally{session.stop()}
})

test('a fixed intrabar request starts during warmup and a conditional request stays lazy',async()=>{
  const rows=candles(700,3600000),from=rows[100].time,to=rows.at(-1).closeTime
  for(const condition of ['close>0 or barstate.islastconfirmedhistory','close>0']){
    const source='//@version=6\nindicator("Prefetch")\nif '+condition+'\n    [t,p]=request.security_lower_tf(syminfo.tickerid,"5",[time,close],calc_bars_count=12000)\nplot(close)'
    const calls=[]
    let request
    const session=createPineChartSession({execute(r){request=r;return {stop(){}}}},
      {prepared:{props:[]},bars:rows,market:{symbol:'TEST',timeframe:'60'},mode:'static',
       visibleRange:{left:rows[600].time,right:rows.at(-1).time},
       fetchSeries:async(s,tf,range)=>{calls.push([s,tf,range]);return [rows[0]]}},{onModel(){}},{source})
    await tick()
    assert.equal(calls.length,condition.includes('barstate')?1:0)
    const bounds={from,to,limit:12000}
    assert.deepEqual(await request.fetchSeries('TEST','5',bounds),[rows[0]])
    assert.deepEqual(calls,[['TEST','5',bounds]])
    await request.fetchSeries('TEST','5',bounds)
    assert.equal(calls.length,2,'subsequent live reads must see fresh data')
    session.stop()
  }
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
