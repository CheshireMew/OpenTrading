import test from 'node:test'
import assert from 'node:assert/strict'
import {buildTradeVolumeProfile,tradeProfileTarget,createTradeVolumeProfiles} from '../src/modules/chartWorkspace/tradeVolumeProfile.mjs'

const bar=(time=0)=>({time,open:100,high:104,low:100,close:102,volume:999})
function footprint(window,{step=1,first=1,buys=2,sells=1,complete=true}={}){
  return {key:window.key,time:window.time,closeTime:window.closeTime,rowSize:step,rows:[{price:100,buyVolume:buys,sellVolume:0,tradeCount:1},{price:102,buyVolume:0,sellVolume:sells,tradeCount:1}],
    firstTradeId:String(first),lastTradeId:String(first+1),tradeCount:2,buyVolume:buys,sellVolume:sells,minDelta:-sells,maxDelta:buys,complete}
}
const info={id:'binance:spot:TEST',exchange:'binance',market:'spot',metadata:{mintick:1}}
const target=(bars=[bar()],extra={})=>({...tradeProfileTarget(bars,{end:row=>row.time+1000,rows:4,cutoff:extra.cutoff??1000,developing:true}),symbol:info.id,maxTrades:100,valueArea:.7,live:false,...extra})
async function wait(check){const end=Date.now()+2500;while(!check()){if(Date.now()>end)throw Error('Trade profile did not settle');await new Promise(resolve=>setTimeout(resolve,10))}}

test('actual price rows preserve aggressor quantities and empty prices, with exact POC, VA and developing lines',()=>{
  const first=footprint({key:'a',time:0,closeTime:1000})
  const second={...footprint({key:'b',time:1000,closeTime:2000},{first:3,buys:3,sells:5}),rows:[{price:101,buyVolume:3,sellVolume:0,tradeCount:1},{price:102,buyVolume:0,sellVolume:5,tradeCount:1}]}
  const result=buildTradeVolumeProfile([first,second],[{time:0},{time:1000}],.7,true)
  assert.deepEqual(result.profile.rows,[{price:100,up:2,down:0},{price:101,up:3,down:0},{price:102,up:0,down:6}])
  assert.equal(result.profile.total,11);assert.equal(result.profile.poc,2);assert.equal(result.profile.vaFrom,1);assert.equal(result.profile.vaTo,2)
  assert.deepEqual(result.developingPoc.map(row=>row.price),[100.5,102.5])
  const single=buildTradeVolumeProfile([first],[{time:0}])
  assert.equal(single.profile.rows[1].up+single.profile.rows[1].down,0)
  assert.throws(()=>buildTradeVolumeProfile([{...first,complete:false}],[{time:0}]),/profileTradesPartial/)
})

test('requests split long candles into day windows and retain equal-time tick identities without future cutoffs',()=>{
  const twoDays=tradeProfileTarget([{...bar(),closeTime:2*86400000}],{end:row=>row.closeTime,cutoff:86401000})
  assert.deepEqual(twoDays.windows.map(row=>[row.time,row.closeTime]),[[0,86400000],[86400000,172800000]])
  assert.equal(twoDays.cutoff,86401000)
  const ticks=[{...bar(1000),closeTime:1000,firstTradeId:'10',lastTradeId:'10',key:'tick:10'},{...bar(1000),closeTime:1000,firstTradeId:'11',lastTradeId:'11',key:'tick:11'}]
  const result=tradeProfileTarget(ticks,{end:row=>row.closeTime,cutoff:1000})
  assert.deepEqual(result.windows.map(row=>row.firstTradeId),['10','11'])
  assert.deepEqual(result.anchors.map(row=>row.key),['tick:10','tick:11'])
})

test('all API batches share one trade budget and unsupported or partial data never falls back to candle volume',async()=>{
  const queries=[]
  const loader=createTradeVolumeProfiles({resolve:async()=>info,request:async query=>{
    queries.push(query)
    return {symbol:info,footprints:query.windows.map((window,i)=>footprint(window,{step:query.ticks_per_row,first:(queries.length-1)*240+i*2+1}))}
  }})
  try{
    const query=target(Array.from({length:121},(_,i)=>bar(i*1000)),{cutoff:121000,maxTrades:300})
    loader.read('a',query);await wait(()=>loader.state('a')==='ready')
    assert.deepEqual(queries.map(query=>query.max_ticks),[300,60])
    assert.equal(loader.read('a',query).profile.total,363)
  }finally{loader.dispose()}
  let requestCount=0
  const partial=createTradeVolumeProfiles({resolve:async()=>info,request:async query=>{requestCount++;return {symbol:info,footprints:[footprint(query.windows[0],{step:query.ticks_per_row,complete:false})]}}})
  try{partial.read('a',target());await wait(()=>partial.state('a')==='partial');assert.equal(partial.read('a',target()),undefined);assert.equal(requestCount,1)}finally{partial.dispose()}
  const unavailable=createTradeVolumeProfiles({resolve:async()=>({...info,market:'usdm'}),request:async()=>{throw Error('must not request')}})
  try{unavailable.read('a',target());await wait(()=>unavailable.state('a')==='unsupported');assert.equal(unavailable.read('a',target()),undefined)}finally{unavailable.dispose()}
})

test('live clock movement does not starve an in-flight snapshot, while replay rewinds and range changes cancel it',async()=>{
  const pending=[];let changes=0
  const loader=createTradeVolumeProfiles({resolve:async()=>info,changed:()=>changes++,request:(query,signal)=>new Promise(resolve=>pending.push({query,signal,resolve}))})
  try{
    const live=target([bar()],{live:true,cutoff:100})
    loader.read('a',live);await wait(()=>pending.length===1)
    loader.read('a',{...live,cutoff:200});assert.equal(pending[0].signal.aborted,false)
    pending[0].resolve({symbol:info,footprints:[footprint(pending[0].query.windows[0],{step:pending[0].query.ticks_per_row})]})
    await wait(()=>loader.state('a')==='ready')
    assert.equal(loader.read('a',{...live,cutoff:300}).profile.total,3)
    loader.read('b',target());await wait(()=>pending.length===2)
    loader.read('b',target([bar()],{cutoff:500}));assert.equal(pending[1].signal.aborted,true)
    await wait(()=>pending.length===3)
    loader.drop('b');assert.equal(pending[2].signal.aborted,true)
    const previous=changes
    for(const item of pending.slice(1))item.resolve({symbol:info,footprints:[footprint(item.query.windows[0],{step:item.query.ticks_per_row})]})
    await new Promise(resolve=>setTimeout(resolve,10));assert.equal(changes,previous)
    loader.read('closed',target());await wait(()=>pending.length===4)
    loader.read('closed',target([bar()],{cutoff:2000}));assert.equal(pending[3].signal.aborted,false)
    pending[3].resolve({symbol:info,footprints:[footprint(pending[3].query.windows[0],{step:pending[3].query.ticks_per_row})]})
    await wait(()=>loader.state('closed')==='ready')
    assert.equal(loader.read('closed',target([bar()],{cutoff:3000})).profile.total,3)
  }finally{loader.dispose()}
})
