import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import * as math from '../src/modules/chartWorkspace/footprint.mjs'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import * as tickData from '../src/modules/chartWorkspace/tickData.mjs'
import * as footprintSources from '../src/modules/chartWorkspace/footprintSources.mjs'
const day=Date.UTC(2025,0,1)
const info={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',session:'24x7',timeframes:['1m'],metadata:{mintick:1}}
const bar=(index,options={})=>({time:day+index*3600000,closeTime:day+(index+1)*3600000,open:100,high:110,low:100,close:109,volume:10,closed:true,...options})
const ticks=(size,total)=>Array.from({length:Math.ceil(total/size)},(_,index)=>{const first=index*size,n=Math.min(size,total-first);return {time:day+1000,closeTime:day+1000,key:`tick:${day}:${first}:${size}`,sessionStart:day,sessionEnd:day+86400000,firstTradeId:String(first),lastTradeId:String(first+n-1),tradeCount:n,open:100,high:100,low:100,close:100,volume:n,buyVolume:n,sellVolume:0,closed:n===size}})
async function wait(check){const until=Date.now()+3000;while(!check()){if(Date.now()>until)throw Error('Footprint engine did not settle');await new Promise(resolve=>setTimeout(resolve,5))}}
function fixture(bars,{timeframe='60',symbol='opentrading:'+info.id,api={},clock}={}){
  const runtime={paused:false,actions:new Set(),...(clock?{replayTime:clock}:{})},subscriptions=new Set(),channels=new WeakMap()
  const modules={'./footprint.mjs':math,'./footprintSources.mjs':footprintSources,'./intervals.mjs':intervals,'./tickData.mjs':tickData,'./api':{chartApi:api},'./provider':{fromVela:value=>value.replace(/^opentrading:/,'')},'./volumeProfile':{volumeProfileRuntime:()=>runtime},'./marketStream':{sharedMarketStream:{subscribe(symbol,tf,listener){const item={symbol,tf,listener};subscriptions.add(item);return()=>subscriptions.delete(item)}}}}
  const code=ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/footprintEngine.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,exports={}
  new Function('require','exports',code)(name=>modules[name],exports)
  let current=bars,data
  const engine=new exports.FootprintEngine(),provider={resolve:async()=>info,subscribe(){return()=>{}}},host={symbol,timeframe,live:false,bars:()=>current,data:{providerInstance:()=>provider},pushData:value=>{data=value},pushPending(){}}
  return {engine,host,runtime,subscriptions,setBars:value=>{current=value},get data(){return data},start(settings={}){engine.onSettings({rowSize:'manual',ticksPerRow:1,...settings});engine.start(host)}}
}

test('estimated tick footprints pan backwards by IDs without merging simultaneous candles or retaining a future source tail',async()=>{
  const primary=ticks(10,400),calls=[]
  const f=fixture(primary,{timeframe:'10T',api:{tickBars:async query=>{
    calls.push(query);const selected=ticks(1,400).filter(row=>(query.before==null||BigInt(row.lastTradeId)<BigInt(query.before))&&(query.through==null||BigInt(row.lastTradeId)<=BigInt(query.through))).slice(-query.limit)
    return {bars:selected,next_before:selected[0]?.firstTradeId,history_exhausted:selected[0]?.firstTradeId==='0'}
  }}})
  try{
    f.start();f.data.onFrame(primary,30,39)
    await wait(()=>f.data.footprints.get(primary[39].key)?.complete&&!f.data.status.loading)
    f.data.onFrame(primary,0,9)
    await wait(()=>f.data.footprints.get(primary[0].key)?.complete&&!f.data.status.loading)
    assert.equal(f.data.footprints.get(primary[0].key).total,10);assert.equal(f.data.footprints.get(primary[10].key).total,10)
    assert.equal(calls.at(-1).through,'109');assert.equal(new Set([...f.data.footprints.values()].map(row=>row.key)).size,f.data.footprints.size)
    assert.equal(f.data.status.error,undefined)
  }finally{f.engine.stop()}
})

test('replay footprints exclude a finer candle whose final OHLC is still in the future',async()=>{
  const clock=day+90000,primary=[bar(0,{high:120,close:115,volume:15,closed:false})],calls=[]
  const f=fixture(primary,{symbol:'replay0:'+info.id,clock:()=>clock,api:{replayBars:async query=>{calls.push(query);return {symbol:info,timeframe:query.timeframe,bars:[bar(0,{time:day,closeTime:day+60000,high:110,close:110,volume:10}),bar(0,{time:day+60000,closeTime:day+120000,high:200,close:200,volume:200})]}}}})
  try{
    f.start();await wait(()=>f.data.footprints.size===1&&!f.data.status.loading)
    const footprint=f.data.footprints.get(String(day))
    assert.equal(footprint.total,10);assert.equal(footprint.complete,false);assert.ok(footprint.rows.every(row=>row.total===0||row.price<110));assert.equal(calls[0].end,clock-1)
  }finally{f.engine.stop()}
})

test('superseded native requests cannot overwrite a new row size even when their transport resolves after cancellation',async()=>{
  const pending=[],f=fixture([bar(0,{closed:false})],{api:{footprints:(body,signal)=>new Promise(resolve=>pending.push({body,signal,resolve}))}})
  const response=item=>({symbol:info,source:'binance:aggressor',sessions:[],footprints:item.body.windows.map(window=>({...window,rowSize:item.body.ticks_per_row,rows:[{price:100,buyVolume:2,sellVolume:0,tradeCount:1}],buyVolume:2,sellVolume:0,minDelta:0,maxDelta:2,firstTradeId:'1',lastTradeId:'1',tradeCount:1,complete:true}))})
  try{
    f.start({calculation:'ticks'});await wait(()=>pending.length===1)
    f.engine.onSettings({calculation:'ticks',rowSize:'manual',ticksPerRow:2});await wait(()=>pending.length===2);assert.equal(pending[0].signal.aborted,true)
    pending[1].resolve(response(pending[1]));await wait(()=>f.data.footprints.size===1&&!f.data.status.loading)
    pending[0].resolve(response(pending[0]));await new Promise(resolve=>setTimeout(resolve,20))
    assert.equal(f.data.footprints.get(String(day)).rowSize,2);assert.equal(f.data.status.error,undefined);assert.equal(f.data.status.loading,false)
  }finally{f.engine.stop()}
})

test('a failed footprint read stays retryable and a manual retry performs one fresh read',async()=>{
  let calls=0;const f=fixture([bar(0)],{api:{footprints:async body=>{calls++;if(calls===1)throw Error('Offline');return {symbol:info,source:'binance:aggressor',sessions:[],footprints:body.windows.map(window=>({...window,rowSize:1,rows:[],buyVolume:0,sellVolume:0,minDelta:0,maxDelta:0,tradeCount:0,complete:false}))}}}})
  try{
    f.start({calculation:'ticks'});await wait(()=>f.data?.status.error==='Offline');f.data.onFrame(f.host.bars(),0,0);await new Promise(resolve=>setTimeout(resolve,160));assert.equal(calls,1)
    f.data.retry();await wait(()=>f.data.footprints.size===1&&!f.data.status.loading);assert.equal(calls,2);assert.equal(f.data.status.error,undefined)
  }finally{f.engine.stop()}
})

test('entering an automatic footprint again recalculates ATR sizing from the current market history',async()=>{
  const primary=Array.from({length:14},(_,index)=>bar(index)),steps=[]
  const f=fixture(primary,{api:{footprints:async body=>{steps.push(body.ticks_per_row);return {symbol:info,source:'binance:aggressor',sessions:[],footprints:body.windows.map(window=>({...window,rowSize:body.ticks_per_row,rows:[{price:100,buyVolume:10,sellVolume:0,tradeCount:1}],buyVolume:10,sellVolume:0,minDelta:0,maxDelta:10,tradeCount:1,firstTradeId:'1',lastTradeId:'1',complete:true}))}}}})
  try{
    f.start({calculation:'ticks',rowSize:'auto'});await wait(()=>f.data.footprints.size===14&&!f.data.status.loading);assert.equal(f.data.status.ticksPerRow,2)
    f.engine.suspend();f.setBars(primary.map(row=>({...row,high:120,close:119})));f.engine.resume()
    await wait(()=>f.data.status.ticksPerRow===4&&!f.data.status.loading);assert.deepEqual(steps,[2,4]);assert.ok([...f.data.footprints.values()].every(row=>row.rowSize===4&&row.rows[row.rows.length-1].price===120))
  }finally{f.engine.stop()}
})

test('a history with no volume reports the actual limitation without generating an estimated profile',async()=>{
  const f=fixture([bar(0,{volume:0})],{api:{bars(){throw Error('No source should be read')}}})
  try{f.start();await wait(()=>f.data.status.error==='footprintNoVolume');assert.equal(f.data.footprints.size,0)}finally{f.engine.stop()}
})
