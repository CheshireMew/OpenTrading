import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import * as tpo from '../src/modules/chartWorkspace/tpo.mjs'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
const day=Date.UTC(2025,0,6),hour=3600000,info={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',timezone:'Etc/UTC',session:'24x7',timeframes:['30m','1h'],metadata:{mintick:1}}
const source=[[100,102],[101,103],[101,104],[102,104]].map(([low,high],i)=>({time:day+i*1800000,closeTime:day+(i+1)*1800000,open:low,high,low,close:high,volume:10,closed:true,sessionStart:day,sessionEnd:day+2*hour}))
async function wait(check){const end=Date.now()+5000;while(!check()){if(Date.now()>end)throw Error('TPO did not settle');await new Promise(resolve=>setTimeout(resolve,5))}}
function fixture({api={},clock,symbol='opentrading:'+info.id,bare=false}={}){
  const runtime={paused:false,actions:new Set(),timezone:()=> 'Etc/UTC',...(clock?{replayTime:clock}:{})},subscriptions=new Set(),calls=[],workers=[]
  class Worker{
    constructor(){workers.push(this)}terminate(){this.stopped=true}
    postMessage(input){queueMicrotask(()=>{if(this.stopped)return;try{this.onmessage?.({data:{id:input.id,result:tpo.buildTpoProfiles(input.bars,input.info,input.settings,input.runtime)}})}catch(error){this.onmessage?.({data:{id:input.id,error:error.message}})}})}
  }
  const response=async query=>{calls.push(query);return {symbol:info,timeframe:query.timeframe,bars:source.filter(bar=>bar.time>=(query.start??0)&&bar.closeTime<=query.end),source:'fixture'}}
  const modules={'./tpo.mjs':tpo,'./intervals.mjs':intervals,'./api':{chartApi:{replayBars:response,bars:response,...api}},'./volumeProfile':{volumeProfileRuntime:()=>runtime},'./tpo.worker?worker':{default:Worker}}
  const code=ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/tpoEngine.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,exports={};new Function('require','exports',code)(name=>modules[name],exports)
  let data;const engine=new exports.TpoEngine(),provider={resolve:async()=>info,subscribe(symbol,timeframe,listener){const entry={symbol,timeframe,listener};subscriptions.add(entry);return()=>subscriptions.delete(entry)}},host={symbol,timeframe:'60',live:true,bars:()=>bare?source.map(({time,open,high,low,close,volume})=>({time,open,high,low,close,volume})):source,data:{providerInstance:()=>provider},pushData:value=>{data=value},pushPending(){}}
  return {engine,host,runtime,subscriptions,calls,workers,get data(){return data},start(settings={}){engine.onSettings({rowSize:'manual',ticksPerRow:1,...settings});engine.start(host)}}
}
test('TPO sources use the chosen time blocks, update cumulative candles once and release subscriptions and workers',async()=>{
  const f=fixture({bare:true})
  try{
    f.start();await wait(()=>f.data.profiles.length===1&&!f.data.status.loading)
    assert.equal(f.data.profiles[0].totalTpo,13);assert.equal(f.data.profiles[0].totalVolume,40);assert.equal(f.data.profiles[0].complete,true);assert.equal(f.data.status.sourceTimeframe,'30m');assert.equal(f.subscriptions.size,1)
    const listener=[...f.subscriptions][0].listener;listener({...source[3],volume:15});await wait(()=>f.data.profiles[0]?.totalVolume===45&&!f.data.status.loading)
    assert.equal(f.data.profiles[0].totalTpo,13);listener({...source[3],volume:15});await wait(()=>!f.data.status.loading);assert.equal(f.data.profiles[0].totalVolume,45)
    f.engine.suspend();assert.equal(f.subscriptions.size,0);assert.ok(f.workers.every(worker=>worker.stopped));assert.equal(f.data.active,false)
  }finally{f.engine.stop()}
})
test('replay TPO excludes future block data and discards completed levels immediately when seeking backward',async()=>{
  let clock=day+45*60000;const f=fixture({symbol:'replay0:'+info.id,clock:()=>clock})
  try{
    f.start();await wait(()=>f.data.profiles.length===1&&!f.data.status.loading);assert.equal(f.data.profiles[0].totalVolume,10);assert.equal(f.data.profiles[0].complete,false);assert.equal(f.subscriptions.size,0)
    clock=day+2*hour;f.data.onFrame(source,0,3);await wait(()=>f.data.profiles[0]?.complete&&!f.data.status.loading);assert.equal(f.data.profiles[0].totalVolume,40);assert.equal(f.data.levels.length,1)
    clock=day+45*60000;f.data.onFrame(source,0,3);assert.equal(f.data.levels.length,0);assert.equal(f.data.profiles.length,0)
    await wait(()=>f.data.profiles.length===1&&!f.data.status.loading);assert.equal(f.data.profiles[0].totalVolume,10);assert.equal(f.data.profiles[0].complete,false)
  }finally{f.engine.stop()}
})
test('old reads cannot overwrite new TPO row settings, and split or merge edits preserve all source volume',async()=>{
  const pending=[],f=fixture({api:{replayBars:(query,signal)=>query.start<day?new Promise(resolve=>pending.push({query,signal,resolve})):Promise.resolve({symbol:info,timeframe:query.timeframe,bars:[]})}})
  try{
    f.start();await wait(()=>pending.length===1);f.engine.onSettings({rowSize:'manual',ticksPerRow:2});await wait(()=>pending.length===2);assert.equal(pending[0].signal.aborted,true)
    pending[1].resolve({symbol:info,timeframe:'30m',bars:source});await wait(()=>f.data.profiles.length===1&&!f.data.status.loading);assert.equal(f.data.profiles[0].rowSize,2)
    pending[0].resolve({symbol:info,timeframe:'30m',bars:source});await new Promise(resolve=>setTimeout(resolve,20));assert.equal(f.data.profiles[0].rowSize,2)
    const saved=[];f.data.commit=value=>saved.push(structuredClone(value));f.data.edit('split',{profile:f.data.profiles[0].id,block:2});await wait(()=>f.data.profiles.length===2&&!f.data.status.loading)
    assert.equal(f.data.profiles.reduce((sum,p)=>sum+p.totalVolume,0),40);assert.deepEqual(saved[0].splits,[day+hour])
    f.data.edit('merge',{profile:f.data.profiles[1].id});await wait(()=>f.data.profiles.length===1&&!f.data.status.loading);assert.equal(f.data.profiles[0].totalVolume,40)
    f.engine.onSettings({...f.data.settings,periodUnit:'w'});assert.deepEqual(f.data.settings.splits,[]);assert.deepEqual(f.data.settings.merges,[]);assert.equal(f.data.resetEdits,true)
    f.engine.onSettings({...f.data.settings,session:'custom',periodUnit:'w'});assert.equal(f.data.settings.session,'all');assert.equal(f.data.status.error,undefined)
  }finally{f.engine.stop()}
})
