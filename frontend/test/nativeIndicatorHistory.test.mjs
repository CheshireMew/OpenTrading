import test from 'node:test'
import assert from 'node:assert/strict'
import {nativeHistoryWarmup,withNativeIndicatorHistory} from '../src/modules/chartWorkspace/nativeIndicatorHistory.mjs'
const bars=count=>Array.from({length:count},(_,index)=>({time:1600000000000+index*86400000,closeTime:1600000000000+(index+1)*86400000,open:100,high:102,low:99,close:101,volume:1,closed:true}))
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve()}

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
