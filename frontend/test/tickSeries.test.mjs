import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import {tickPointLogical} from '../src/modules/chartWorkspace/tickCoordinates.mjs'
import * as tickData from '../src/modules/chartWorkspace/tickData.mjs'
const code=ts.transpileModule(fs.readFileSync(new URL('../src/modules/chartWorkspace/tickSeries.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
const module={};new Function('exports','require',code)(module,name=>name==='./tickData.mjs'?tickData:intervals)
const {TickSeries,validateTickBar}=module
const day=Date.UTC(2025,0,1),symbol='binance:spot:TESTUSDT'
const candle=(first,count=1,size=count)=>({key:`tick:${day}:${first}:${size}`,time:day+1000,closeTime:day+1000,open:100,high:100,low:100,close:100,volume:count,closed:count===size,sessionStart:day,sessionEnd:day+86400000,firstTradeId:String(first),lastTradeId:String(BigInt(first)+BigInt(count)-1n),tradeCount:count,buyVolume:count,sellVolume:0})
const dataset=rows=>async query=>{const selected=rows.filter(row=>query.before===undefined||BigInt(row.lastTradeId)<BigInt(query.before)).filter(row=>query.end===undefined||row.time<query.end).slice(-query.limit);return {bars:selected,next_before:selected[0]?.firstTradeId==='0'?null:selected[0]?.firstTradeId,history_exhausted:selected[0]?.firstTradeId==='0'}}

test('drawings keep their trade position between tick counts, including IDs above Number precision',()=>{
  const first=9007199254741000n,keys=[0,1,2].map(index=>`tick:${day}:${first+BigInt(index*100)}:100`)
  const point={barKey:`tick:${day}:${first+104n}:1`,barOffset:.25}
  assert.ok(Math.abs(tickPointLogical(keys,point)-(1+(104-149.5+.25)/100))<1e-12)
  assert.ok(Math.abs(tickPointLogical(keys,{...point,barKey:`tick:${day}:${first+105n}:1`})-tickPointLogical(keys,point)-.01)<1e-12)
  assert.equal(tickPointLogical(['renko:0'],point),undefined)
})

test('tick history pages by venue IDs and keeps all simultaneous bars while extending older history',async()=>{
  const rows=Array.from({length:2004},(_,i)=>candle(i)),calls=[],batches=[]
  const store=new TickSeries(async(query,signal)=>{calls.push({...query});return dataset(rows)(query)},()=>{},()=>{})
  try{
    const latest=await store.load(symbol,'1T',{limit:1200},undefined,bars=>batches.push(bars.length))
    assert.equal(latest.length,1200);assert.equal(latest[0].firstTradeId,'804');assert.equal(latest.at(-1).firstTradeId,'2003')
    assert.deepEqual(batches,[200,1200]);assert.equal(calls[1].before,'1804')
    const older=await store.load(symbol,'1T',{limit:1000,to:latest[0].time,beforeKey:latest[0].key})
    assert.equal(older.length,804);assert.equal(older[0].firstTradeId,'0');assert.equal(older.at(-1).lastTradeId,'803')
    assert.equal(new Set([...older,...latest].map(bar=>bar.key)).size,2004);assert.equal(new Set([...older,...latest].map(bar=>bar.time)).size,1)
  }finally{store.destroy()}
})

test('tick gaps repair the preceding partial candle before publishing the next candle and retain fresher buffered trades',async()=>{
  let rows=[candle(0,10,10),candle(10,3,10)],release,requested=false
  const emitted=[],failures=[]
  const store=new TickSeries(async query=>{if(requested)await new Promise(resolve=>release=resolve);return dataset(rows)(query)},(_key,bar)=>emitted.push({...bar}),(_key,error)=>failures.push(String(error)))
  try{
    await store.load(symbol,'10T',{limit:2})
    store.receive(symbol,'10T',candle(10,9,10));store.receive(symbol,'10T',candle(10,3,10))
    assert.deepEqual(emitted.map(bar=>bar.tradeCount),[9]);requested=true
    rows=[candle(0,10,10),candle(10,10,10),candle(20,5,10)]
    store.receive(symbol,'10T',candle(20,5,10));await new Promise(resolve=>setTimeout(resolve,0))
    store.receive(symbol,'10T',candle(20,7,10));assert.equal(emitted.length,1)
    release();await new Promise(resolve=>setTimeout(resolve,5))
    assert.deepEqual(emitted.map(bar=>[bar.firstTradeId,bar.tradeCount]),[['10',9],['10',10],['20',7]])
    assert.equal(emitted.at(-1).volume,7);assert.deepEqual(failures,[])
  }finally{store.destroy()}
})

test('tick IDs retain integer precision above the JavaScript number limit and valid day-end tails stay closed',()=>{
  const bar=candle('9007199254740993')
  assert.equal(validateTickBar(bar,'1T').firstTradeId,'9007199254740993')
  const partial={...candle(10,3,10),closed:true}
  assert.equal(validateTickBar(partial,'10T').tradeCount,3)
  for(const invalid of [{...bar,key:'invented'}, {...bar,lastTradeId:'9007199254740994'}, {...bar,volume:2}, {...bar,closeTime:bar.time-1}])assert.throws(()=>validateTickBar(invalid,'1T'))
})

test('cancelled tick history releases its request without publishing a late batch',async()=>{
  let requested,aborted=false,batches=0
  const ready=new Promise(resolve=>requested=resolve)
  const store=new TickSeries((_query,signal)=>new Promise((_resolve,reject)=>{signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason)},{once:true});requested()}),()=>{},()=>{})
  const abort=new AbortController()
  try{
    const loading=store.load(symbol,'1T',{limit:100},abort.signal,()=>batches++)
    await ready;abort.abort(new DOMException('Cancelled','AbortError'))
    await assert.rejects(loading,{name:'AbortError'});assert.equal(aborted,true);assert.equal(batches,0)
  }finally{store.destroy()}
})
