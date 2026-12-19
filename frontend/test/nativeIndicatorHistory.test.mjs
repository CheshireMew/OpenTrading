import test from 'node:test'
import assert from 'node:assert/strict'
import {nativeHistoryWarmup,withNativeIndicatorHistory} from '../src/modules/chartWorkspace/nativeIndicatorHistory.mjs'
import {chartSeriesBars} from '../src/modules/chartWorkspace/chartSeriesContext.mjs'
const bars=count=>Array.from({length:count},(_,index)=>({time:1600000000000+index*86400000,closeTime:1600000000000+(index+1)*86400000,open:100,high:102,low:99,close:101,volume:1,closed:true}))
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve()}

// A transparent probe for the actual inputs selected by the history adapter.
function observeWindow(t,initial,getBars){
  t.mock.timers.enable({apis:['setTimeout']})
  let rows=initial,output
  const sizes=[]
  const instance=withNativeIndicatorHistory({type:'ema',create(){
    let ctx
    const run=()=>{
      const input=ctx.bars()
      sizes.push(input.length)
      ctx.emit({series:[{points:input.map(({time,close})=>({time,value:close}))}]})
    }
    return {start(value){ctx=value;run()},onBars:run,suspend(){},resume:run,stop(){}}
  }}).create()
  t.after(()=>instance.stop())
  instance.start({symbol:'opentrading:TEST',timeframe:'D',live:true,bars:()=>rows,
    data:getBars&&{resolve:()=>({provider:'test'}),providerInstance:()=>({getBars})},
    emit:value=>output=value,pushData(){},setStatus(){}},{length:200})
  return {sizes,instance,points:()=>output.series[0].points,
    update(next){rows=next;instance.onBars()},
    pan(first,last){instance.onViewport({from:rows[first].time,to:rows[last].time});t.mock.timers.tick(120)}}
}

test('historical windows revalidate corrected sources and their warmup even on a cache hit',t=>{
  const rows=bars(6500),w=observeWindow(t,rows)
  w.pan(3050,3150)
  const value=i=>w.points().find(p=>p.time===rows[i].time)?.value
  assert.equal(value(3100),101)
  rows[3100].close=102
  w.update(rows)
  assert.equal(value(3100),102)
  w.pan(6300,6499)
  rows[2900]={...rows[2900],close:100}
  w.update(rows)
  w.pan(3050,3150)
  assert.equal(value(2900),100)
  w.update(chartSeriesBars(rows,{type:'heikinashi'},null,'D'))
  assert.equal(value(3100),100.75)
  w.update(rows)
  assert.equal(value(3100),102)
})

test('a delayed native seed follows the current price style and can switch back',async t=>{
  const rows=bars(100),early=bars(2200).map(b=>({...b,time:b.time-2200*86400000,closeTime:b.closeTime-2200*86400000}))
  let finish
  const w=observeWindow(t,rows,()=>new Promise(resolve=>{finish=resolve}))
  w.update(chartSeriesBars(rows,{type:'heikinashi'},null,'D'))
  finish(early);await settle()
  assert.equal(w.points()[0].value,100.5)
  w.update(rows)
  assert.equal(w.points()[0].value,101)
})

test('a rejected native seed recovers in place with bounded retries and stops on disposal',async t=>{
  let calls=0
  const w=observeWindow(t,bars(100),async(s,tf,q)=>{
    if(++calls===1)throw Error('temporary outage')
    return bars(q.limit).map(b=>({...b,time:b.time-q.limit*86400000,closeTime:b.closeTime-q.limit*86400000}))
  })
  await settle()
  for(let i=0;i<10;i++)w.update(bars(101))
  assert.equal(calls,1)
  t.mock.timers.tick(1000);await settle()
  assert.equal(calls,2)
  assert.ok(w.points().length>2000)
  w.instance.stop()
  t.mock.timers.tick(60000);await settle()
  assert.equal(calls,2)
})

test('a native live window stays bounded across history browsing and catch-up bursts',t=>{
  const w=observeWindow(t,bars(5000)),initial=w.points().length
  w.pan(1000,1100)
  for(const count of [5300,6500,13500])w.update(bars(count))
  w.pan(13300,13499)
  assert.ok(Math.max(...w.sizes)<=initial+128,JSON.stringify(w.sizes))
  assert.equal(w.points().at(-1).time,bars(13500).at(-1).time)
})

test('native warm-up follows periods and additional average lines instead of elapsed days',()=>{
  assert.equal(nativeHistoryWarmup('sma',{length:1000}),1000)
  assert.equal(nativeHistoryWarmup('ema',{length:200}),2000)
  assert.equal(nativeHistoryWarmup('ema',{length:20,additionalLines:'[{"length":200}]'}),2000)
  const original={reactsToViewport:true}
  assert.equal(withNativeIndicatorHistory(original),original,'existing viewport-driven profiles keep their specialized lifecycle')
})

test('native indicators calculate bounded windows, reuse cached outputs and keep live data current',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  let rows=bars(5000),output=[],created=[]
  const original={type:'sma',reactsToViewport:false,create(){
    const state={stopped:false,updates:0};created.push(state)
    const emit=()=>state.context.emit({series:[{id:'test',kind:'line',points:[{time:state.context.bars()[0].time,value:state.context.bars().length}]}]})
    return {start(context){state.context=context;emit()},onBars(){if(!state.paused){state.updates++;emit()}},suspend(){state.paused=true},resume(){state.paused=false;emit()},stop(){state.stopped=true},setInputs(){},onViewport(){}}
  }}
  const descriptor=withNativeIndicatorHistory(original),instance=descriptor.create()
  t.after(()=>instance.stop())
  assert.equal(withNativeIndicatorHistory(descriptor),descriptor)
  instance.start({symbol:'TEST',timeframe:'D',live:true,bars:()=>rows,emit:value=>output.push(value),pushData(){},setStatus(){}},{length:20})
  assert.equal(created[0].context.bars().length,700)
  assert.equal(output.at(-1).anchorTime,rows[4300].time)
  instance.onViewport({from:rows[1000].time,to:rows[1100].time});t.mock.timers.tick(120);await settle()
  assert.equal(created.length,2);assert.equal(created[1].context.bars().length,729)
  assert.equal(output.at(-1).anchorTime,rows[500].time)
  rows=bars(5002);instance.onBars()
  assert.equal(created[0].context.bars().length,702);assert.equal(created[0].updates,1);assert.equal(created[1].updates,0)
  instance.onViewport({from:rows[4900].time,to:rows.at(-1).time});t.mock.timers.tick(120);await settle()
  assert.equal(created.length,2);assert.equal(output.at(-1).series[0].points[0].value,702)
  instance.onViewport({from:rows[1010].time,to:rows[1110].time});t.mock.timers.tick(120);await settle()
  assert.equal(created.length,2);assert.equal(output.at(-1).series[0].points[0].value,729)
  instance.suspend();rows=bars(5003);instance.onBars();instance.resume()
  instance.onViewport({from:rows[4900].time,to:rows.at(-1).time});t.mock.timers.tick(120);await settle()
  assert.equal(created.length,2);assert.equal(output.at(-1).series[0].points[0].value,703)
  assert.equal(created[0].paused,false)
})

test('a native warm-up request stops at the beginning of available history',async()=>{
  const rows=bars(10),requests=[]
  const instance=withNativeIndicatorHistory({type:'sma',create(){return {start(){},onBars(){},stop(){},suspend(){},resume(){},setInputs(){},onViewport(){}}}}).create()
  instance.start({symbol:'opentrading:TEST',timeframe:'D',live:true,bars:()=>rows,emit(){},pushData(){},setStatus(){},data:{resolve:()=>({provider:'test'}),providerInstance:()=>({getBars:async(...args)=>{requests.push(args);return []}})}},{length:1000})
  await settle();assert.equal(requests.length,1);instance.stop()
})
