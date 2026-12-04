import test from 'node:test'
import assert from 'node:assert/strict'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {pineSeedKey,setPineSeedLoader} from '../src/modules/chartWorkspace/pineSeedCompat.mjs'
import {setPineSymbolCatalog} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {PineEngine} from '@luxalgo/vela-pinets'

const DAY=86400000,start=Date.UTC(2026,0,5),source='seed_test_metrics',name='SCORE'
const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',timeframes:['1d'],metadata:{mintick:.01,pointvalue:1,mincontract:.001}}
const bars=[100,100,110,120,130].map((price,index)=>({time:start+index*DAY,closeTime:start+(index+1)*DAY,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}))
const seed={source,symbol:name,metadata:{currency:'',mintick:.1,pricescale:10,pointvalue:1,timezone:'Etc/UTC',session:'24x7',type:'economic'},
  bars:[[-2,2],[-1,4],[0,6],[1,8],[3,10]].map(([day,value])=>({time:start+day*DAY,closeTime:start+(day+1)*DAY,open:value,high:value,low:value,close:value,volume:0,closed:true})),
  sources:[{provider:'fixture',snapshot_hash:'seed-frozen'}],warnings:['Seeds EOD source.']}
const input=body=>({source:'//@version=6\nstrategy("Seeds",initial_capital=1000)\n'+body,symbol,bars,frozen:true,
  request:{symbol:symbol.id,timeframe:'1d',start,end:start+5*DAY,props:{},inputs:{}},series:{[pineSeedKey(source,name)]:{kind:'pine-seed',data:structuredClone(seed)}}})
const hash=value=>JSON.stringify(value)

test('Seeds expressions use their own EOD history, preserve gaps and frozen reruns',async()=>{
  const fixture=input(`score=request.seed("${source}","${name}",ta.sma(close,2))
if bar_index==0 and score==5
    strategy.entry("L",strategy.long,qty=1)
if bar_index==2 and not na(score)
    strategy.close("L",comment="Gap was filled")
if bar_index==3 and score==9
    strategy.close("L")`)
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,30)
  assert.equal(result.provenance.seeds[0].sources[0].snapshot_hash,'seed-frozen')
  assert.deepEqual((await runPineComputation(structuredClone(fixture),{hash})).trades,result.trades)
})

test('Seeds supports expression tuples in functions and calc_bars_count',async()=>{
  const fixture=input(`read()=>
    request.seed("${source}","${name}",[ta.sma(close,2),syminfo.mintick],calc_bars_count=2)
[score,tick]=read()
if bar_index==0 and not na(score)
    strategy.entry("EARLY",strategy.long,qty=1)
if bar_index==3 and score==9 and tick==0.1
    strategy.entry("L",strategy.long,qty=1)`)
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.open_trades.length,1);assert.equal(result.open_trades[0].entry_id,'L')
})

test('Seeds supports fully named arguments and nested functions without executing later statements',async()=>{
  const fixture=input(`inner()=>
    request.seed(source="${source}",symbol="${name}",expression=ta.sma(close,2))
outer()=>
    inner()
score=outer()
if bar_index==0 and score==5
    strategy.entry("L",strategy.long,qty=1)
if bar_index==3 and score==9
    strategy.close("L")`)
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,30)
  assert.equal(result.equity.length,bars.length)
})

test('Seeds expression input values follow the current tester overrides',async()=>{
  const fixture=input(`length=input.int(2,"Length")
score=request.seed("${source}","${name}",ta.sma(close,length))
if bar_index==0 and score==4
    strategy.entry("L",strategy.long,qty=1)`)
  fixture.request.inputs={length:3}
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.open_trades.length,1)
})

test('Seeds expressions may depend on another Seeds dataset without using chart prices',async()=>{
  const fixture=input(`other=request.seed("${source}","SECOND",close)
score=request.seed("${source}","${name}",ta.sma(close,2)+other)
if bar_index==0 and score==17
    strategy.entry("L",strategy.long,qty=1)
if bar_index==3 and score==29
    strategy.close("L")`)
  const second=structuredClone(seed);second.symbol='SECOND'
  second.bars=second.bars.map(bar=>({...bar,open:bar.open*2,high:bar.high*2,low:bar.low*2,close:bar.close*2}))
  fixture.series[pineSeedKey(source,'SECOND')]={kind:'pine-seed',data:second}
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,30)
})

test('Seeds missing snapshots fail, while optional invalid symbols remain reproducible as na',async()=>{
  const fixture=input('plot(request.seed("seed_unknown_data","MISSING",close,ignore_invalid_symbol=true))')
  await assert.rejects(()=>runPineComputation(fixture,{hash}),/原快照没有 Seeds/)
  fixture.frozen=false;fixture.api='http://fixture'
  const original=globalThis.fetch
  try{
    globalThis.fetch=async()=>new Response(JSON.stringify({detail:'Unknown Seeds source'}),{status:422})
    assert.equal((await runPineComputation(fixture,{hash})).trades.length,0)
    const frozen=structuredClone(fixture);frozen.frozen=true
    globalThis.fetch=async()=>{throw new Error('Frozen run contacted the network')}
    assert.equal((await runPineComputation(frozen,{hash})).trades.length,0)
  }finally{globalThis.fetch=original}
})

test('live Seeds refresh on the next EOD boundary before confirming the prior candle',async(t)=>{
  setPineSeedLoader(undefined);setPineSymbolCatalog([])
  let now=start+12*3600000,requests=0
  t.mock.method(Date,'now',()=>now)
  const originalFetch=globalThis.fetch,originalLocation=globalThis.location
  globalThis.location={origin:'http://fixture'}
  const data=structuredClone(seed)
  data.bars.push({time:start+2*DAY,closeTime:start+3*DAY,open:9,high:9,low:9,close:9,volume:0,closed:true})
  data.bars.sort((a,b)=>a.time-b.time)
  globalThis.fetch=async()=>{requests++;return new Response(JSON.stringify({...data,bars:data.bars.filter(bar=>bar.closeTime<=now)}))}
  const engine=new PineEngine(),prepared=await engine.prepare(`//@version=6\nindicator("Live Seeds")\nplot(request.seed("${source}","${name}",ta.sma(close,2)),"seed")`,'live-seeds')
  const primary=[-2,-1,0].map(offset=>({time:start+offset*DAY,open:100,high:103,low:98,close:101,volume:1}))
  let session,deliver,fail
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject})
  let pending=next(),timer=setTimeout(()=>fail(new Error('Live Seeds did not settle')),6000)
  try{
    session=engine.execute({prepared,bars:primary,getBars:()=>primary,market:{symbol:'TEST',timeframe:'D',symbolInfo:{...symbol.metadata,currency:'USD',timezone:'Etc/UTC',session:'24x7',tickerid:'TEST',ticker:'TEST'}},mode:'live'},
      {onModel:model=>deliver(model),onError:error=>fail(error)})
    const initial=await pending
    assert.ok(!Number.isFinite(initial.series[0].points.find(point=>point.time===start)?.value))
    const firstRequests=requests
    await new Promise(resolve=>setTimeout(resolve,10))
    now=start+DAY+60000
    data.bars=data.bars.filter(bar=>bar.time!==start);data.bars.push({time:start,closeTime:start+DAY,open:10,high:10,low:10,close:10,volume:0,closed:true});data.bars.sort((a,b)=>a.time-b.time)
    primary.push({...primary.at(-1),time:start+DAY,close:102})
    pending=next();session.notifyBars()
    const updated=await pending
    assert.equal(updated.series[0].points.find(point=>point.time===start)?.value,7)
    assert.ok(requests>firstRequests)
  }finally{
    clearTimeout(timer);session?.stop();globalThis.fetch=originalFetch
    if(originalLocation===undefined)delete globalThis.location;else globalThis.location=originalLocation
  }
})
