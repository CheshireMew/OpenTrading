import test from 'node:test'
import assert from 'node:assert/strict'
import {finishFootprint,estimatedFootprint,classifyFootprintBars,footprintSettings,footprintRowTicks,mergeNativeFootprint,footprintZones,validateNativeFootprint} from '../src/modules/chartWorkspace/footprint.mjs'
const day=Date.UTC(2025,0,1)
const bar=(index=0,extra={})=>({time:day+index*60000,closeTime:day+(index+1)*60000,open:100,high:104,low:100,close:103,volume:16,closed:true,...extra})
const levels=[{price:100,buyVolume:0,sellVolume:1},{price:101,buyVolume:4,sellVolume:1},{price:102,buyVolume:4,sellVolume:1},{price:103,buyVolume:4,sellVolume:1}]

test('footprints conserve both sides, retain zero levels and compute POC, contiguous value area and diagonal stacked imbalances',()=>{
  const result=finishFootprint({rowSize:1,rows:levels,complete:true},bar())
  assert.deepEqual(result.rows.map(row=>row.price),[100,101,102,103,104]);assert.equal(result.total,16);assert.equal(result.buyVolume,12);assert.equal(result.sellVolume,4);assert.equal(result.delta,8)
  assert.equal(result.poc,1);assert.equal(result.vaLow,1);assert.equal(result.vaHigh,3)
  assert.deepEqual(result.rows.map(row=>row.buyImbalance),[false,true,true,true,false]);assert.deepEqual(result.stacked,[{side:'buy',low:101,high:104,levels:3}])
  const gap=finishFootprint({rowSize:1,rows:[levels[0],levels[3]],complete:true},bar())
  assert.equal(gap.stacked.length,0,'missing price levels must not count as consecutive imbalance rows')
})

test('price-based direction carries across flat intrabars and uniform estimates conserve the actual supplied volume',()=>{
  const samples=classifyFootprintBars([bar(0,{open:100,high:102,low:100,close:101,volume:6}),bar(1,{open:102,high:102,low:102,close:102,volume:2}),bar(2,{open:102,high:102,low:102,close:102,volume:3}),bar(3,{open:101,high:101,low:101,close:101,volume:4}),bar(4,{open:101,high:101,low:101,close:101,volume:5})])
  assert.deepEqual(samples.map(row=>[row.buyVolume,row.sellVolume]),[[6,0],[2,0],[3,0],[0,4],[0,5]])
  const result=estimatedFootprint(bar(0,{high:102,close:101,volume:20}),samples,1,{},'1m')
  assert.equal(result.total,20);assert.equal(result.buyVolume,11);assert.equal(result.sellVolume,9);assert.equal(result.minDelta,0);assert.equal(result.maxDelta,11);assert.equal(result.complete,true)
  assert.deepEqual(result.rows.map(row=>[row.buyVolume,row.sellVolume]),[[3,0],[3,9],[5,0]])
  assert.equal(estimatedFootprint(bar(),samples.slice(0,1),1).complete,false)
})

test('native continuation merges each quantity once, preserves cumulative extrema and rejects an unproven continuation',()=>{
  const first={rowSize:1,rows:[{price:100,buyVolume:3,sellVolume:0}],buyVolume:3,sellVolume:0,minDelta:0,maxDelta:3,tradeCount:4,firstTradeId:'0',lastTradeId:'3',complete:true}
  const next={rowSize:1,rows:[{price:100,buyVolume:0,sellVolume:5}],buyVolume:0,sellVolume:5,minDelta:-5,maxDelta:0,tradeCount:2,firstTradeId:'4',lastTradeId:'5',after:'3',complete:true}
  const result=mergeNativeFootprint(first,next)
  assert.equal(result.buyVolume,3);assert.equal(result.sellVolume,5);assert.equal(result.tradeCount,6);assert.equal(result.minDelta,-2);assert.equal(result.maxDelta,3);assert.equal(result.complete,true)
  assert.deepEqual([result.firstTradeId,result.lastTradeId],['0','5'])
  assert.equal(mergeNativeFootprint(first,{...next,firstTradeId:'7'}).complete,false)
  assert.deepEqual(mergeNativeFootprint(result,{...next,after:'5',firstTradeId:null,lastTradeId:'5',rows:[],buyVolume:0,sellVolume:0,minDelta:0,maxDelta:0,tradeCount:0}),result)
})

test('auto row size uses normalized RMA true range and manual rows keep their exact tick count',()=>{
  const rows=Array.from({length:14},(_,index)=>bar(index,{open:100,high:105,low:100,close:100}))
  assert.equal(footprintRowTicks(rows,.25),4);assert.equal(footprintRowTicks(rows,.25,{rowSize:'manual',ticksPerRow:7}),7)
  assert.throws(()=>footprintRowTicks(rows.slice(0,3),.25),/NeedsHistory/)
  assert.throws(()=>footprintSettings({ticksPerRow:.5}),/InvalidSettings/)
  assert.throws(()=>footprintRowTicks(rows,0),/NeedsTickSize/)
})

test('stacked zones end at their first subsequent traded intersection and preserve unmatched projections',()=>{
  const first=bar(0),next=bar(1,{low:105,high:106}),hit=bar(2,{low:103,high:105}),last=bar(3,{low:110,high:111})
  const footprints=new Map([[String(first.time),finishFootprint({rowSize:1,rows:levels,complete:true},first)]])
  assert.deepEqual(footprintZones([first,next,hit,last],footprints),[{side:'buy',low:101,high:104,levels:3,from:0,to:2}])
  assert.equal(footprintZones([first,next,last],footprints)[0].to,3)
})

test('row boundaries can include zero or negative prices while excessive grids and corrupt source data fail explicitly',()=>{
  assert.equal(finishFootprint({rowSize:1000,rows:[{price:0,buyVolume:1,sellVolume:0}],complete:true},bar()).rows[0].price,0)
  const source=classifyFootprintBars([bar(0,{open:-2,low:-3,high:0,close:-1,volume:3})])
  assert.equal(estimatedFootprint(source[0],source,1).total,3)
  assert.throws(()=>finishFootprint({rowSize:.0001,rows:[]},bar()),/TooManyRows/)
  assert.throws(()=>classifyFootprintBars([bar(0,{volume:-1})]),/InvalidSource/)
})

test('cached intrabar classification responds to price corrections, flat direction changes and cumulative volume updates',()=>{
  const samples=[bar(0,{open:100,high:100,low:99,close:99,volume:1}),bar(1,{open:99,high:99,low:99,close:99,volume:2})]
  const initial=classifyFootprintBars(samples);assert.equal(initial[1].sellVolume,2)
  samples[0].open=98;samples[0].low=98
  assert.equal(classifyFootprintBars(samples)[1].buyVolume,2)
  samples[1].volume=3
  assert.equal(classifyFootprintBars(samples)[1].buyVolume,3);assert.equal(initial[1].sellVolume,2)
})

test('native footprint validation rejects changed totals and missing trade IDs instead of presenting a complete distribution',()=>{
  const data={rowSize:1,rows:[{price:100,buyVolume:2,sellVolume:1,tradeCount:3}],buyVolume:2,sellVolume:1,minDelta:0,maxDelta:2,tradeCount:3,firstTradeId:'9007199254740993',lastTradeId:'9007199254740995',complete:true}
  assert.equal(validateNativeFootprint(data),data)
  assert.throws(()=>validateNativeFootprint({...data,buyVolume:3}),/InvalidSource/)
  assert.throws(()=>validateNativeFootprint({...data,lastTradeId:'9007199254740996'}),/SourceGap/)
})
