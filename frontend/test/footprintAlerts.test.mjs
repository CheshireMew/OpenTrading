import test from 'node:test'
import assert from 'node:assert/strict'
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {normalizeTechnicalSpec,technicalMinimumBars} from '../src/modules/chartWorkspace/technicalConditions.mjs'
import {footprintConditionMatches} from '../src/modules/chartWorkspace/footprintAlerts.mjs'
const time=Date.UTC(2025,0,1),info={id:'binance:spot:TESTUSDT',exchange:'binance',market:'spot',symbol:'TESTUSDT',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m','5m'],metadata:{mintick:1}}
const bar=(i,step=60000)=>({time:time+i*step,closeTime:time+(i+1)*step,open:10,high:12,low:10,close:12,volume:10,closed:true})
const spec=(calculation='aggregated')=>({version:1,kind:'footprint',timeframe:'1m',combine:'all',footprint:{calculation,ticksPerRow:1,imbalancePct:300,stackedLevels:3,maxTicks:200000},conditions:[{left:'footprint_delta',operator:'crosses_above',right:'number',value:0}],initial_bars:3})
test('saved footprint conditions validate their kind, frozen row size, channels and change periods',()=>{
  const normalized=normalizeTechnicalSpec(spec());assert.equal(normalized.footprint.valueAreaPct,70)
  for(const value of [{...spec(),footprint:undefined},{...spec(),chart:{type:'heikinashi'}},{...spec(),kind:'conditions'},{...spec(),footprint:{ticksPerRow:0}},{...spec(),conditions:[{left:'footprint_delta',operator:'enters',right:'number',value:10,second:2}]}])assert.throws(()=>normalizeTechnicalSpec(value))
  assert.equal(technicalMinimumBars({...spec(),conditions:[{left:'footprint_delta',operator:'moves_up',right:'number',value:3,lookback:12}]}),13)
  for(const [operator,current,previous,expected] of [['enters',10,3,true],['exits',20,10,true],['crosses_above',10,0,true],['crosses_below',-10,0,true],['moves_up',10,3,true],['moves_down',-10,-3,true],['moves_up_percent',-5,-10,true],['moves_down_percent',-15,-10,true]])assert.equal(footprintConditionMatches({operator,value:operator.includes('percent')?40:operator==='enters'||operator==='exits'?5:operator.startsWith('moves')?5:0,second:15},current,previous),expected,operator)
  assert.equal(footprintConditionMatches({operator:'moves_up_percent',value:1},10,0),false)
})
test('estimated alerts use the shared finer price-direction data instead of treating the parent candle as all buys',async()=>{
  const original=globalThis.fetch,parents=[bar(0,300000),{...bar(1,300000),open:12,close:10}];for(const parent of parents)parent.volume=50
  const minutes=Array.from({length:10},(_,i)=>({...bar(i),open:i%2?12:10,close:i%2?10:12}))
  globalThis.fetch=async()=>({ok:true,json:async()=>({symbol:info,timeframe:'1m',bars:minutes})})
  try{
    const value={...spec(),timeframe:'5m',conditions:[{left:'footprint_delta',right:'number',operator:'gt',value:20}]}
    const result=await runTechnicalComputation({spec:value,bars:parents,symbol:info,api:'http://fixture',after:time-1},{})
    assert.equal(result.alerts.length,0);assert.equal(result.through,parents.at(-1).closeTime);assert.ok(result.warnings[0].message.includes('1m'))
    value.conditions[0].value=0
    const matched=await runTechnicalComputation({spec:value,bars:parents,symbol:info,api:'http://fixture',after:time-1},{})
    assert.equal(matched.alerts.length,1);assert.equal(matched.alerts[0].bar_time,time);assert.ok(matched.alerts[0].message.includes('Delta: 10'))
  }finally{globalThis.fetch=original}
})
test('native alert mode uses aggressor quantities, retries partial depth and sends only the required windows',async()=>{
  const original=globalThis.fetch,bars=[bar(0),bar(1),bar(2)],requests=[];let complete=true
  globalThis.fetch=async(_url,options)=>{
    const query=JSON.parse(options.body);requests.push(query)
    return {ok:true,json:async()=>({symbol:info,source:'binance:aggressor',footprints:query.windows.map(window=>{
      const index=(window.time-time)/60000,buy=index%2?2:8,sell=10-buy,first=String(index*2+1)
      return {...window,rowSize:1,firstTradeId:first,lastTradeId:String(index*2+2),tradeCount:2,buyVolume:buy,sellVolume:sell,minDelta:Math.min(0,buy-sell),maxDelta:buy,complete,rows:[{price:10,buyVolume:buy,sellVolume:0,tradeCount:1},{price:11,buyVolume:0,sellVolume:sell,tradeCount:1}]}
    })})}
  }
  try{
    const result=await runTechnicalComputation({spec:spec('ticks'),bars,symbol:info,api:'http://fixture',after:bars[1].closeTime},{})
    assert.equal(result.alerts.length,1);assert.equal(result.alerts[0].bar_time,bars[2].time);assert.ok(result.alerts[0].message.includes('Delta: 6'))
    assert.equal(requests[0].windows.length,2);assert.equal(requests[0].ticks_per_row,1);assert.equal(requests[0].cutoff,bars[2].closeTime)
    complete=false
    await assert.rejects(runTechnicalComputation({spec:spec('ticks'),bars,symbol:info,api:'http://fixture',after:bars[1].closeTime},{}),/未推进警报进度/)
  }finally{globalThis.fetch=original}
})
