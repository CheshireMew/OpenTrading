import test from 'node:test'
import assert from 'node:assert/strict'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {pineDataKey,pineDataAt} from '../src/modules/chartWorkspace/pineDataCompat.mjs'

const DAY=86400000,start=Date.UTC(2026,0,5)
const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',timeframes:['1d'],metadata:{mintick:.01,pointvalue:1,mincontract:.001}}
const bars=[100,100,110,120].map((price,index)=>({time:start+index*DAY,closeTime:start+(index+1)*DAY,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}))
const financial={kind:'financial',symbol:'NASDAQ:AAPL',field:'TOTAL_REVENUE',period:'FQ'}
const economic={kind:'economic',symbol:'US',field:'UR',period:''}
const hash=value=>JSON.stringify(value)
const dataset=(request,values)=>({kind:'pine-external',data:{...request,points:values.map(([day,value])=>({time:start+day*DAY,value})),currency:request.kind==='financial'?'USD':'',unit:'fixture',sources:[{provider:'fixture',snapshot_hash:'frozen'}],warnings:['Source uses publication dates.']}})
const input=source=>({source:'//@version=6\nstrategy("External data",initial_capital=1000)\n'+source,request:{symbol:symbol.id,timeframe:'1d',start,end:start+4*DAY,props:{},inputs:{}},symbol,bars,frozen:true,
    series:{[pineDataKey(financial)]:dataset(financial,[[0,100],[2,200]]),[pineDataKey(economic)]:dataset(economic,[[0,4],[2,5]])}})

test('financial and economic requests share frozen source data, gaps, named arguments and currency conversion',async()=>{
  const fixture=input(`revenue=request.financial("NASDAQ:AAPL","TOTAL_REVENUE","FQ")
ur=request.economic("US","UR",gaps=barmerge.gaps_on)
if bar_index==0 and revenue==100 and ur==4
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1 and not na(ur)
    strategy.close("L",comment="Wrong gap")
if bar_index==2 and revenue==200 and ur==5
    strategy.close("L")`)
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,20)
  assert.equal(result.provenance.external_data.length,2)
  assert.equal(result.provenance.external_data[0].sources[0].snapshot_hash,'frozen')
  assert.deepEqual((await runPineComputation(structuredClone(fixture),{hash})).trades,result.trades)
  assert.ok(result.warnings.some(w=>w.message.includes('publication dates')))
  assert.ok(Number.isNaN(pineDataAt([{time:start,value:4}],start+DAY,start,true)))
  const converted=input('r=request.financial("NASDAQ:AAPL","TOTAL_REVENUE","FQ",currency="EUR")\nif bar_index==0 and r==50\n    strategy.entry("L",strategy.long,qty=1)')
  converted.series['@currency:USD/EUR']={kind:'currency-rates',from_currency:'USD',to_currency:'EUR',rates:[{time:start,rate:.5}],sources:[],nominal_currencies:[]}
  assert.equal((await runPineComputation(converted,{hash})).open_trades.length,1)
})

test('missing frozen data cannot silently fetch new data, and invalid requests differ from transport errors',async()=>{
  const fixture=input('x=request.financial("NASDAQ:UNKNOWN","TOTAL_REVENUE","FY",ignore_invalid_symbol=true)')
  await assert.rejects(()=>runPineComputation(fixture,{hash}),/原快照没有/)
  fixture.frozen=false;fixture.api='http://fixture'
  const original=globalThis.fetch
  try{
    globalThis.fetch=async()=>new Response(JSON.stringify({detail:'Unknown company'}),{status:422})
    assert.equal((await runPineComputation(fixture,{hash})).trades.length,0)
    const frozen=structuredClone(fixture);frozen.frozen=true
    globalThis.fetch=async()=>{throw new Error('Frozen runs must not call the network')}
    assert.equal((await runPineComputation(frozen,{hash})).trades.length,0)
    fixture.series={}
    globalThis.fetch=async()=>new Response(JSON.stringify({detail:'Source unavailable'}),{status:502})
    await assert.rejects(()=>runPineComputation(fixture,{hash}),/Source unavailable/)
  }finally{globalThis.fetch=original}
})

test('corporate requests align real event timestamps with chart closes, preserve gaps and apply currency conversion',async()=>{
  const fixture=input(`d=request.dividends("NASDAQ:AAPL",dividends.gross,gaps=barmerge.gaps_on,currency="EUR")
n=request.splits("NASDAQ:AAPL",splits.numerator)
b=request.splits("NASDAQ:AAPL",splits.denominator)
if bar_index==0 and d==0.125 and n/b==4
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1 and not na(d)
    strategy.close("L",comment="Wrong gap")
if bar_index==2 and d==0.13
    strategy.close("L")`)
  fixture.series={}
  for(const [kind,field,values] of [['dividends','dividends_gross',[[0,.25],[2,.26]]],['splits','splits_numerator',[[0,4]]],['splits','splits_denominator',[[0,1]]]]){
    const request={kind,symbol:'NASDAQ:AAPL',field,period:''},data=dataset(request,values)
    data.data.currency=kind==='dividends'?'USD':''
    data.data.points=data.data.points.map(point=>({...point,time:point.time+14.5*3600000,session_time:point.time}))
    fixture.series[pineDataKey(request)]=data
  }
  fixture.series['@currency:USD/EUR']={kind:'currency-rates',from_currency:'USD',to_currency:'EUR',rates:[{time:start,rate:.5}],sources:[],nominal_currencies:[]}
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,20)
  assert.equal(result.provenance.external_data.length,3)
})

test('earnings supports actual/estimate, gaps and explicit currency; unsupported early alignment fails',async()=>{
  const fixture=input(`a=request.earnings("NASDAQ:AAPL",earnings.actual,gaps=barmerge.gaps_on,currency="EUR")
e=request.earnings("NASDAQ:AAPL",earnings.estimate,currency="EUR")
if bar_index==0 and a==1 and e==0.9
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1 and not na(a)
    strategy.close("L")
if bar_index==2 and a==1.1
    strategy.close("L")`)
  fixture.series={}
  for(const [field,values] of [['earnings_actual',[[0,2],[2,2.2]]],['earnings_estimate',[[0,1.8],[2,2]]]]){
    const request={kind:'earnings',symbol:'NASDAQ:AAPL',field,period:''},data=dataset(request,values)
    data.data.currency='USD';fixture.series[pineDataKey(request)]=data
  }
  fixture.series['@currency:USD/EUR']={kind:'currency-rates',from_currency:'USD',to_currency:'EUR',rates:[{time:start,rate:.5}],sources:[],nominal_currencies:[]}
  const result=await runPineComputation(fixture,{hash})
  assert.equal(result.trades.length,1);assert.equal(result.summary.netprofit,20)
  await assert.rejects(()=>runPineComputation(input('x=request.earnings("NASDAQ:AAPL",earnings.actual,lookahead=barmerge.lookahead_on)'),{hash}),/lookahead_off/)
})
