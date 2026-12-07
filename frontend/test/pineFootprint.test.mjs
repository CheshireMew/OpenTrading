import test from 'node:test'
import assert from 'node:assert/strict'
import {PineTS,Indicator} from 'pinets'
import {installPineRuntimeCompat,setPineSymbolCatalog,setPinePrimaryBars,setPineReplayTime} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {setPineFootprintLoader} from '../src/modules/chartWorkspace/pineFootprintCompat.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {setPineLibrarySources} from '../src/modules/chartWorkspace/pineLibraries.mjs'
import {chartSeriesBars} from '../src/modules/chartWorkspace/chartSeriesContext.mjs'
installPineRuntimeCompat()
const day=Date.UTC(2025,0,1),ticker='BINANCE:TESTUSDT',id='binance:spot:TESTUSDT'
const info={id,symbol:'TESTUSDT',name:'Test',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m','5m'],timezone:'Etc/UTC',session:'24x7',metadata:{mintick:1}}
const bar=(time,open,close,volume=10,tf=60000)=>({time,openTime:time,closeTime:time+tf,open,close,low:Math.min(open,close),high:Math.max(open,close),volume,closed:true})
function fixture(){
  setPineFootprintLoader(undefined);setPineReplayTime(undefined);setPineSymbolCatalog([info])
  const minutes=Array.from({length:10},(_,i)=>bar(day+i*60000,10+(i%2)*2,12-(i%2)*2))
  const higher=[bar(day,10,12,50,300000),bar(day+300000,12,10,50,300000)],queries=[]
  const provider={configure(){},getMarketData:async(_ticker,tf)=>tf==='5'?higher:minutes,getSymbolInfo:async()=>({ticker:'TESTUSDT',tickerid:ticker,prefix:'binance',currency:'USDT',mintick:1,session:'24x7',timezone:'Etc/UTC'}),__opentradingSeries:async(_ticker,tf,range)=>{queries.push({tf,...range});return tf==='1m'||tf==='1'?minutes:higher}}
  return {minutes,higher,queries,provider,async run(source,tf='1'){setPinePrimaryBars(ticker,tf,tf==='1'?minutes:higher);return new PineTS(provider,ticker,tf,10).run(new Indicator('//@version=6\nindicator("Footprint")\n'+source))}}
}
const values=(r,key)=>r.plots[key].data.map(p=>p.value)
test('footprint reference types expose namespace and instance methods, immutable history, fresh Pine row arrays and typed na',async()=>{
  const f=fixture(),r=await f.run(`footprint fp=request.footprint(1, imbalance_percent=50)
plot(fp.delta(),"Delta")
plot(footprint.total_volume(id=fp),"Total")
volume_row point=fp.poc()
plot(point.down_price(),"POC")
plot(volume_row.up_price(point),"Upper")
array<volume_row> rows=fp.rows()
array.pop(rows)
plot(fp.rows().size(),"Rows")
plot(fp.get_row_by_price(10.5).total_volume(),"Lookup")
plot(na(fp.get_row_by_price(9))?1:0,"Outside")
plot(bar_index>0?fp[1].delta():na,"Previous")
footprint missing=footprint(na)
volume_row absent=volume_row(na)
plot(na(missing) and na(absent)?1:0,"NA")`)
  assert.deepEqual(values(r,'Delta'),[10,-10,10,-10,10,-10,10,-10,10,-10]);assert.deepEqual(values(r,'Total'),Array(10).fill(10))
  assert.deepEqual(values(r,'POC'),Array(10).fill(10));assert.deepEqual(values(r,'Upper'),Array(10).fill(11));assert.deepEqual(values(r,'Rows'),Array(10).fill(3));assert.deepEqual(values(r,'Lookup'),Array(10).fill(5));assert.deepEqual(values(r,'Outside'),Array(10).fill(1));assert.equal(values(r,'Previous')[2],-10);assert.deepEqual(values(r,'NA'),Array(10).fill(1))
})
test('one unique footprint dataset includes security contexts but ignores unused parent prefixes',async()=>{
  const f=fixture(),r=await f.run(`fp=request.footprint(1)
d=fp.delta()
plot(request.security(syminfo.tickerid,"5",d,lookahead=barmerge.lookahead_on),"Higher")`)
  assert.deepEqual(values(r,'Higher'),[...Array(5).fill(10),...Array(5).fill(-10)])
  await assert.rejects(f.run('fp=request.footprint(1)\nplot(fp.delta())\nplot(request.security(syminfo.tickerid,"5",fp.delta()))'),/只能使用一组/)
  await assert.rejects(f.run('a=request.footprint(1)\nb=request.footprint(2)\nplot(a.delta()+b.delta())'),/只能使用一组/)
  const duplicate=await f.run('a=request.footprint(1)\nb=request.footprint(1)\nplot(a.delta()+b.delta(),"Sum")');assert.equal(values(duplicate,'Sum')[0],20)
})
test('footprint returns na for empty volume, rejects non-simple parameters, and checks namespace ids',async()=>{
  const f=fixture();f.minutes[0].volume=0
  const r=await f.run('fp=request.footprint(ticks_per_row=1)\nplot(na(fp)?1:0,"NA")');assert.equal(values(r,'NA')[0],1)
  const guarded=await f.run('footprint fp=request.footprint(1)\nplot(na(fp)?na:footprint.delta(fp),"D")');assert.ok(Number.isNaN(values(guarded,'D')[0]));assert.equal(values(guarded,'D')[1],-10)
  await assert.rejects(f.run('fp=request.footprint(bar_index+1)\nplot(fp.delta())'),/simple/)
  await assert.rejects(f.run('plot(footprint.delta(footprint(na)))'),/需要有效/)
  await assert.rejects(f.run('fp=request.footprint("1")\nplot(fp.delta())'),/ticks_per_row/)
})
test('library footprint requests keep their linked function scope and reference values',async()=>{
  const f=fixture();setPineLibrarySources({'Demo/Foot/1':'//@version=6\nlibrary("Foot")\nexport read(int ticks)=>\n    request.footprint(ticks)'})
  try{const result=await f.run('import Demo/Foot/1 as lib\nfp=lib.read(1)\nplot(fp.delta(),"D")');assert.equal(values(result,'D')[1],-10)}finally{setPineLibrarySources({})}
})
test('tick footprints use trade IDs to keep same-millisecond parents separate and classify individual price changes',async()=>{
  fixture();const prices=Array.from({length:20},(_,i)=>[10,11,12,11,10,9,10,11,12,11][i%10]),trades=prices.map((price,i)=>({...bar(day+1000,price,price,i+1,0),key:'tick:'+day+':'+i+':1',firstTradeId:String(i),lastTradeId:String(i)})),parents=[{...bar(day+1000,10,11,55,0),low:9,high:12,key:'tick:'+day+':0:10',firstTradeId:'0',lastTradeId:'9'},{...bar(day+1000,10,11,155,0),low:9,high:12,key:'tick:'+day+':10:10',firstTradeId:'10',lastTradeId:'19'}]
  const provider={configure(){},getMarketData:async()=>parents,__opentradingSeries:async()=>trades,getSymbolInfo:async()=>({tickerid:ticker,ticker:'TESTUSDT',prefix:'binance',currency:'USDT',mintick:1,session:'24x7',timezone:'Etc/UTC'})}
  setPinePrimaryBars(ticker,'10T',parents)
  const result=await new PineTS(provider,ticker,'10T',2).run(new Indicator('//@version=6\nindicator("Tick footprints")\nfp=request.footprint(1)\nplot(fp.delta(),"D")\nplot(fp.total_volume(),"V")'))
  assert.deepEqual(values(result,'D'),[5,3]);assert.deepEqual(values(result,'V'),[55,155])
})
test('Pine replay footprints exclude the final values of an unclosed finer candle',async()=>{
  const f=fixture();f.higher.splice(1);Object.assign(f.higher[0],{closed:false,volume:15,close:11});Object.assign(f.minutes[1],{closed:false,close:200,high:200,volume:200});setPineReplayTime(day+90000)
  try{const result=await f.run('fp=request.footprint(1)\nplot(fp.total_volume(),"V")','5');assert.deepEqual(values(result,'V'),[10])}finally{setPineReplayTime(undefined)}
})
test('Heikin Ashi footprints use raw prices while synthetic bricks without actual trade windows report na',async()=>{
  const f=fixture(),source='//@version=6\nindicator("Footprint availability")\nfootprint fp=request.footprint(1)\nplot(na(fp)?na:fp.delta(),"D")'
  const run=async(bars,style)=>{setPinePrimaryBars(ticker,'1',bars,style);return new PineTS({...f.provider,getMarketData:async()=>bars},ticker,'1',bars.length).run(new Indicator(source))}
  const ha=await run(chartSeriesBars(f.minutes,{type:'heikinashi'},info,'1m'),'heikinashi');assert.deepEqual(values(ha,'D'),[10,-10,10,-10,10,-10,10,-10,10,-10])
  const bricks=chartSeriesBars(f.minutes,{type:'renko',method:'traditional',boxSize:1},info,'1m'),synthetic=await run(bricks,'renko');assert.ok(values(synthetic,'D').every(Number.isNaN))
})
test('function callers retain separate simple arguments and only output-dependent call paths consume the footprint allowance',async()=>{
  const f=fixture(),r=await f.run('read(int n)=>\n    request.footprint(n)\nused=read(1)\nunused=read(2)\nplot(used.delta(),"D")')
  assert.equal(values(r,'D')[0],10)
  await assert.rejects(f.run('read(int n)=>\n    request.footprint(n)\na=read(1)\nb=read(2)\nplot(a.delta()+b.delta())'),/只能使用一组/)
  await assert.rejects(f.run('show(int n)=>\n    fp=request.footprint(n)\n    alertcondition(fp.delta()>0,"F","F")\n    1\nshow(1)\ng=request.footprint(2)\nplot(g.delta())'),/只能使用一组/)
  const nested=await f.run('read(int n)=>\n    request.footprint(n)\nwrapper(int n)=>\n    read(n)\na=wrapper(1)\nb=wrapper(2)\nplot(a.delta(),"D")');assert.equal(values(nested,'D')[0],10)
  const method=await f.run('method read(float x,int n)=>\n    request.footprint(n)\nfloat x=close\nf=x.read(1)\nunused=x.read(2)\nplot(f.delta(),"D")\nplot(bar_index>0?f[1].delta():na,"Previous")');assert.equal(values(method,'D')[0],10);assert.equal(values(method,'Previous')[2],-10)
})
test('node footprint source snapshots reproduce offline, including finer data and unavailable transport choices',async()=>{
  const f=fixture(),saved={},fetchOriginal=globalThis.fetch,calls=[]
  const input={source:'//@version=6\nindicator("F")\nf=request.footprint(1)\nplot(f.delta(),"D")',symbol:info,bars:f.higher,api:'http://fixture',alertOnly:true,clock:day+600000,request:{symbol:id,timeframe:'5m',start:day,end:day+600000,inputs:{},props:{}}}
  globalThis.fetch=async url=>{calls.push(String(url));const parsed=new URL(url);return {ok:true,json:async()=>({symbol:info,timeframe:parsed.searchParams.get('timeframe'),bars:f.minutes})}}
  try{
    const first=await runPineComputation(input,{write:(key,value)=>{saved[key]=structuredClone(value)}})
    const data=saved['series.json'];assert.ok(data['@footprint:'+id+'|5m'].sources.some(s=>s.timeframe==='1m'&&s.bars.length===10));assert.equal(calls.length,1)
    globalThis.fetch=async()=>{throw Error('offline')}
    const second=await runPineComputation({...input,series:data,frozen:true},{})
    assert.deepEqual(second.alerts,first.alerts);assert.equal(second.adapter,'opentrading-27')
    await assert.rejects(runPineComputation({...input,series:{},frozen:true},{}),/原快照没有.*足迹/)
  }finally{globalThis.fetch=fetchOriginal;setPineFootprintLoader(undefined)}
})
