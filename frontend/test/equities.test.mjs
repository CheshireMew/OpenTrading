import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {validatePineHistoryPage} from '../src/modules/chartWorkspace/pineHistory.mjs'
import {buildPineMagnifier} from '../src/modules/chartWorkspace/pineBrokerCompat.mjs'

const DAY=86400000,start=Date.UTC(2025,10,24)
const info={id:'yahoo:stock:AAPL',symbol:'AAPL',name:'Apple',exchange:'NASDAQ',market:'stock',currency:'USD',timezone:'America/New_York',
  session:'0930-1600:23456',timeframes:['1m','1h','1d'],aliases:['NASDAQ:AAPL','AAPL.US'],metadata:{mintick:.01,mincontract:1,pointvalue:1,symbol_verified:true}}
const fund={...info,id:'yahoo:etf:SPY',symbol:'SPY',exchange:'NYSEARCA',market:'etf',aliases:['NYSEARCA:SPY','SPY.US']}
const rows=[0,1,2,4].map((day,index)=>({time:start+day*DAY,closeTime:start+day*DAY+(day===4?18:21)*3600000,
  open:100+index,high:103+index,low:99+index,close:102+index,volume:10+index,closed:true}))
const source=`//@version=6
strategy("Stock metadata",initial_capital=10000)
isFund=request.security("SPY.US","D",syminfo.type=="fund")
if bar_index==0 and syminfo.type=="stock" and syminfo.currency=="USD" and isFund
    strategy.entry("L",strategy.long,qty=1)
if bar_index==2
    strategy.close("L")`
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

test('Pine stock metadata and frozen ETF aliases preserve their real market types',async()=>{
  const input={source,symbol:info,bars:rows,series:{[fund.id+'|1d']:{symbol:fund,bars:rows}},frozen:true,
    request:{symbol:info.id,timeframe:'1d',start,end:start+5*DAY,inputs:{},props:{}}}
  const result=await runPineComputation(input,{hash,reportOnly:false})
  assert.equal(result.trades.length,1);assert.equal(result.summary.account_currency,'USD')
  assert.equal(result.provenance.adapter,'opentrading-27')
  const again=await runPineComputation(structuredClone(input),{hash,reportOnly:false})
  assert.deepEqual(again.trades,result.trades)
})

test('Pine resolves a qualified stock missing from the initial catalog through the backend',async()=>{
  const original=globalThis.fetch,calls=[]
  globalThis.fetch=async url=>{
    calls.push(String(url));const parsed=new URL(url)
    if(parsed.pathname.endsWith('/symbols'))return new Response(JSON.stringify(parsed.searchParams.has('symbol')?[fund]:[]))
    const selected=rows.filter(bar=>bar.time>=Number(parsed.searchParams.get('start')??start))
    if(parsed.pathname.endsWith('/replay/bars'))return new Response(JSON.stringify({symbol:fund,bars:selected,replay_coverage:{complete:true,
      non_trading_ranges:rows.slice(0,-1).map((bar,index)=>({start:bar.closeTime,end:rows[index+1].time})),missing_ranges:[]}}))
    if(parsed.pathname.endsWith('/bars'))return new Response(JSON.stringify({symbol:fund,bars:selected}))
    throw Error('Unexpected '+url)
  }
  try{
    const result=await runPineComputation({source:source.replace('SPY.US','NYSEARCA:SPY'),symbol:info,bars:rows,api:'http://fixture.test/chart',
      request:{symbol:info.id,timeframe:'1d',start,end:start+5*DAY,inputs:{},props:{}}},{hash,reportOnly:false})
    assert.equal(result.trades.length,1)
    assert.ok(calls.some(url=>new URL(url).searchParams.get('symbol')==='NYSEARCA:SPY'))
  }finally{globalThis.fetch=original}
})

test('stock and ETF history require verified closures and reject an unfilled session',()=>{
  const data={symbol:info,bars:rows}
  assert.throws(()=>validatePineHistoryPage(data,{start,end:start+5*DAY}),/calendar/)
  data.replay_coverage={complete:true,non_trading_ranges:rows.slice(0,-1).map((bar,index)=>({start:bar.closeTime,end:rows[index+1].time})),missing_ranges:[]}
  assert.equal(validatePineHistoryPage(data,{start,end:start+5*DAY}).bars.length,4)
  data.replay_coverage.non_trading_ranges.pop()
  assert.throws(()=>validatePineHistoryPage(data,{start,end:start+5*DAY}),/gap/)
})

test('stock magnifier accepts session-based daily labels and still validates observed OHLC',()=>{
  const parent=rows[3],opening=parent.time+14.5*3600000
  const fine=[{...parent,time:opening,closeTime:opening+3600000,close:parent.open,high:parent.open,low:parent.low},
    {...parent,time:opening+3600000,closeTime:parent.closeTime,open:parent.open,low:parent.open}]
  assert.equal(buildPineMagnifier(info.id,'1d',[parent],fine,info).bars.get(parent.time).length,2)
  assert.throws(()=>buildPineMagnifier(info.id,'1d',[parent],fine.map(bar=>({...bar,high:parent.high-1})),info),/OHLC/)
})
