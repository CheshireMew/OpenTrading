import test from 'node:test'
import assert from 'node:assert/strict'
import {createPineProfiler} from '../src/modules/chartWorkspace/pineProfiler.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {buildPriceChart} from '../src/modules/chartWorkspace/priceCharts.mjs'

test('profiler measures synchronous and awaited calls without changing values, errors or function properties',async()=>{
  let now=0
  const plot=value=>{now+=2;return value};plot.style_line='line'
  const fail=()=>{now+=3;throw new Error('original')}
  const context={idx:0,marketData:[{openTime:100}],pine:{plot,request:{value:async()=>{now+=10;return 7}},fail}}
  const profiler=createPineProfiler(()=>now)
  const result=await profiler.evaluate(context,async()=>{assert.equal(context.pine.plot.style_line,'line');assert.equal(context.pine.plot(5),5);assert.throws(context.pine.fail,/original/);return context.pine.request.value()})
  assert.equal(result,7)
  const report=profiler.finish(1)
  assert.equal(report.execution_ms,15);assert.equal(report.evaluations,1)
  assert.equal(report.functions.find(row=>row.name==='plot').total_ms,2);assert.equal(report.functions.find(row=>row.name==='request.value').total_ms,10)
  assert.equal(context.pine.plot,plot);assert.equal(context.pine.fail,fail)
})

test('profiler evaluates every equal-time price brick with the correct chart flags and bar state',async()=>{
  const start=Date.UTC(2025,0,1),raw=[100,105,99,108].map((close,i)=>({time:start+i*300000,closeTime:start+(i+1)*300000,open:close,high:close,low:close,close,volume:1,closed:true}))
  const bars=buildPriceChart(raw,{type:'renko',boxSize:1}).bars
  const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',timeframes:['5m'],metadata:{mintick:.01,pointvalue:1}}
  const result=await runPineComputation({symbol,bars,chartStyle:'renko',frozen:true,profileOnly:true,request:{symbol:symbol.id,timeframe:'5m',start,end:raw.at(-1).closeTime},
    source:'//@version=6\nindicator("Price bars")\nif not chart.is_renko or chart.is_standard or not barstate.isnew\n    runtime.error("Wrong price chart context")\nplot(close)'},{hash:async()=>''})
  assert.ok(bars.length>raw.length);assert.equal(result.profile.bars,bars.length);assert.equal(result.profile.evaluations,bars.length);assert.equal(result.profile.functions.find(row=>row.name==='plot').calls,bars.length)
})

test('profiling real indicator and strategy code counts calls and preserves the broker ledger',async()=>{
  const start=Date.UTC(2025,0,1),bars=[100,100,110,115].map((close,i)=>({time:start+i*300000,closeTime:start+(i+1)*300000,open:close,high:close+1,low:close-1,close,volume:1,closed:true}))
  const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',timeframes:['5m'],metadata:{mintick:.01,pointvalue:1}}
  const input={symbol,bars,frozen:true,request:{symbol:symbol.id,timeframe:'5m',start,end:bars.at(-1).closeTime}}
  const indicator=await runPineComputation({...input,profileOnly:true,source:'//@version=6\nindicator("Profile")\nvar values=array.new<float>()\narray.push(values,close)\nplot(ta.ema(array.last(values),2),color=color.green)'},{hash:async()=>''})
  assert.equal(indicator.profile.bars,4);assert.equal(indicator.profile.evaluations,4)
  assert.equal(indicator.profile.functions.find(row=>row.name==='ta.ema').calls,4);assert.equal(indicator.profile.functions.find(row=>row.name==='plot').calls,4)
  assert.equal(indicator.profile.functions.find(row=>row.name==='array.push').calls,4)
  const strategy={...input,source:'//@version=6\nstrategy("Fees",initial_capital=10000,commission_type=strategy.commission.percent,commission_value=1)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=1)\nif bar_index==2\n    strategy.close("L")'}
  const before=await runPineComputation(strategy,{hash:async()=>''}),profiled=await runPineComputation({...strategy,profileOnly:true},{hash:async()=>''})
  assert.equal(profiled.strategy.netprofit,before.summary.netprofit);assert.equal(profiled.strategy.equity,before.summary.equity);assert.equal(profiled.strategy.closed_trades,before.trades.length)
  assert.equal(profiled.profile.functions.find(row=>row.name==='strategy.entry').calls,1)
  assert.ok(profiled.profile.execution_ms>=0);assert.ok(profiled.profile.elapsed_ms>=profiled.profile.execution_ms)
})
