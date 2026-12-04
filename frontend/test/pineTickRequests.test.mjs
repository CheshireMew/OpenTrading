import test from 'node:test'
import assert from 'node:assert/strict'
import {PineTS,Indicator} from 'pinets'
import {PineEngine} from '@luxalgo/vela-pinets'
import {installPineRuntimeCompat,setPinePrimaryBars,setPineSymbolCatalog} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {pineTickRequestIndices} from '../src/modules/chartWorkspace/pineTickRequests.mjs'
import {loadPineTickBars} from '../src/modules/chartWorkspace/tickData.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {setPineCurrencyLoader} from '../src/modules/chartWorkspace/pineCurrencyCompat.mjs'
import {chartSeriesBars} from '../src/modules/chartWorkspace/chartSeriesContext.mjs'
installPineRuntimeCompat()
const day=Date.UTC(2025,0,1),symbol='BINANCE:TESTUSDT',other='BINANCE:OTHERUSDT'
const infos=[['TESTUSDT',.01],['OTHERUSDT',.1]].map(([name,tick])=>({id:'binance:spot:'+name,symbol:name,exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m'],timezone:'Etc/UTC',session:'24x7',metadata:{mintick:tick}}))
function ticks(size,total=200,options={}){
  return Array.from({length:Math.ceil(total/size)},(_,index)=>{
    const first=index*size,n=Math.min(size,total-first),price=100+first,multiplier=options.other?2:1
    return {time:day+1000,openTime:day+1000,closeTime:day+1000,sessionStart:day,sessionEnd:day+86400000,key:`tick:${day}:${first}:${size}`,firstTradeId:String(first),lastTradeId:String(first+n-1),tradeCount:n,open:price*multiplier,high:(price+n-1)*multiplier,low:price*multiplier,close:(price+n-1)*multiplier,volume:n,buyVolume:n,sellVolume:0,closed:n===size}
  })
}
function fixture(tf='1T',total=200){
  const primary=ticks(Number(tf.slice(0,-1)),total),queries=[]
  const data=async(ticker,timeframe,range={})=>{
    queries.push({ticker,timeframe,...range})
    let rows=ticks(Number(timeframe.slice(0,-1)),total,{other:ticker===other})
    if(range.through!==undefined&&range.boundary==='asof')rows=ticks(Number(timeframe.slice(0,-1)),Math.min(total,Number(range.through)+1),{other:ticker===other})
    return rows.slice(-(range.limit??rows.length))
  }
  const provider={configure(){},__opentradingSeries:data,getMarketData:async(ticker,timeframe)=>ticker===symbol&&timeframe===tf?primary:data(ticker,timeframe),getSymbolInfo:async ticker=>({tickerid:ticker,ticker:ticker.split(':')[1],timezone:'Etc/UTC',session:'24x7',currency:'USDT',mintick:ticker===other?.1:.01})}
  return {primary,queries,provider,async run(source){setPineSymbolCatalog(infos);setPinePrimaryBars(symbol,tf,primary);return new PineTS(provider,symbol,tf,primary.length).run(new Indicator('//@version=6\nindicator("Requests")\n'+source))}}
}
const values=(context,title)=>context.plots[title].data.map(point=>point.value)

test('higher tick requests use trade IDs at equal timestamps and apply lookahead and history offsets',async()=>{
  const f=fixture('1T',20),result=await f.run(`plot(request.security(syminfo.tickerid,"10T",close),"Closed")
plot(request.security(syminfo.tickerid,"10T",close,lookahead=barmerge.lookahead_on),"Ahead")
plot(request.security(syminfo.tickerid,"10T",close[1],lookahead=barmerge.lookahead_on),"Previous")`)
  assert.ok(values(result,'Closed').slice(0,9).every(Number.isNaN));assert.deepEqual(values(result,'Closed').slice(9),[109,109,109,109,109,109,109,109,109,109,119])
  assert.deepEqual(values(result,'Ahead'),[...Array(10).fill(109),...Array(10).fill(119)])
  assert.ok(values(result,'Previous').slice(0,10).every(Number.isNaN));assert.deepEqual(values(result,'Previous').slice(10),Array(10).fill(109))
  assert.equal(f.queries.length,1,'expressions share the same underlying dataset')
})

test('lower tick requests retain every same-millisecond intrabar and return real Pine arrays and tuples',async()=>{
  const f=fixture('100T',200),result=await f.run(`plot(request.security(syminfo.tickerid,"10T",close,lookahead=barmerge.lookahead_on),"First")
plot(request.security(syminfo.tickerid,"10T",close),"Last")
[opens,closes]=request.security_lower_tf(symbol=syminfo.tickerid,timeframe="10T",expression=[open,close])
plot(array.size(closes),"Count")
plot(array.sum(closes),"Sum")
plot(array.first(opens),"Open")`)
  assert.deepEqual(values(result,'First'),[109,209]);assert.deepEqual(values(result,'Last'),[199,299]);assert.deepEqual(values(result,'Count'),[10,10]);assert.deepEqual(values(result,'Sum'),[1540,2540]);assert.deepEqual(values(result,'Open'),[100,200])
})

test('a requested expression runs with its own price history, metadata, inputs and nested function scope',async()=>{
  const f=fixture('1T',20),result=await f.run(`length=input.int(2)
read()=>
    request.security(symbol="${other}",timeframe="10T",expression=[ta.sma(close,length),syminfo.mintick])
[average,tick]=read()
plot(average,"Average")
plot(tick,"Tick")`)
  assert.equal(values(result,'Average').at(-1),228);assert.equal(values(result,'Tick').at(-1),.1)
})

test('gaps_on emits each confirmed higher tick bar once and lookahead_on uses the first containing bar',async()=>{
  const f=fixture('1T',20),result=await f.run(`plot(request.security(syminfo.tickerid,"10T",close,gaps=barmerge.gaps_on),"Closed")
plot(request.security(syminfo.tickerid,"10T",close,gaps=barmerge.gaps_on,lookahead=barmerge.lookahead_on),"Ahead")`)
  assert.deepEqual(values(result,'Closed').map((value,index)=>Number.isNaN(value)?null:[index,value]).filter(Boolean),[[9,109],[19,119]])
  assert.deepEqual(values(result,'Ahead').map((value,index)=>Number.isNaN(value)?null:[index,value]).filter(Boolean),[[0,109],[10,119]])
})

test('requested Pine collections are copied per source bar instead of sharing the final mutable array',async()=>{
  const f=fixture('1T',20),result=await f.run(`samples()=>
    var array<float> items=array.new<float>()
    array.push(items,close)
    items
items=request.security(syminfo.tickerid,"10T",samples(),lookahead=barmerge.lookahead_on)
plot(array.size(items),"Size")
plot(array.sum(items),"Sum")`)
  assert.deepEqual(values(result,'Size'),[...Array(10).fill(1),...Array(10).fill(2)])
  assert.deepEqual(values(result,'Sum'),[...Array(10).fill(109),...Array(10).fill(228)])
})

test('tick requests snapshot mutable UDT fields, nested arrays, matrices and maps for each requested candle',async()=>{
  const result=await fixture('1T',20).run(`type Bundle
    float last
    array<float> samples
    matrix<float> grid
    map<string,float> prices
pack()=>
    var Bundle bundle=Bundle.new(na,array.new<float>(),matrix.new<float>(1,1,na),map.new<string,float>())
    bundle.last:=close
    array.push(bundle.samples,close)
    matrix.set(bundle.grid,0,0,close)
    map.put(bundle.prices,"last",close)
    bundle
bundle=request.security(syminfo.tickerid,"10T",pack(),lookahead=barmerge.lookahead_on)
plot(bundle.last,"Last")
plot(array.sum(bundle.samples),"Sum")
plot(matrix.get(bundle.grid,0,0),"Matrix")
plot(map.get(bundle.prices,"last"),"Map")`)
  for(const title of ['Last','Matrix','Map'])assert.deepEqual(values(result,title),[...Array(10).fill(109),...Array(10).fill(119)])
  assert.deepEqual(values(result,'Sum'),[...Array(10).fill(109),...Array(10).fill(228)])
})

test('tick charts can request regular time candles with historical close and explicit lookahead alignment',async()=>{
  const f=fixture('1T',20)
  f.primary.forEach((bar,index)=>Object.assign(bar,{time:day+1000+index*100,openTime:day+1000+index*100,closeTime:day+1000+index*100}))
  f.provider.__opentradingSeries=async(ticker,tf,range)=>{assert.equal(tf,'1S');return [99,109,119].map((price,index)=>({time:day+index*1000,openTime:day+index*1000,closeTime:day+(index+1)*1000,open:price-1,high:price,low:price-2,close:price,volume:1,closed:true}))}
  const result=await f.run(`plot(request.security(syminfo.tickerid,"1S",close),"Closed")
plot(request.security(syminfo.tickerid,"1S",close,lookahead=barmerge.lookahead_on),"Ahead")
plot(request.security(syminfo.tickerid,"1S",timeframe.isticks?1:0),"Ticks")`)
  assert.deepEqual(values(result,'Closed'),[...Array(10).fill(99),...Array(10).fill(109)])
  assert.deepEqual(values(result,'Ahead'),[...Array(10).fill(109),...Array(10).fill(119)])
  assert.deepEqual(values(result,'Ticks'),Array(20).fill(0))
})

test('minute strategies can use frozen individual trades and repeat without contacting a data source',async()=>{
  const start=day,minute=60000,info=infos[0],primary=[100,110].map((price,index)=>({time:start+index*minute,closeTime:start+(index+1)*minute,open:price,high:price+2,low:price-1,close:price+1,volume:1,closed:true}))
  const trades=ticks(1,2000).map((bar,index)=>({...bar,time:start+index*60,openTime:start+index*60,closeTime:start+index*60}))
  const input={source:'//@version=6\nstrategy("Tick source",initial_capital=1000)\nrows=request.security_lower_tf(syminfo.tickerid,"1T",close)\nif bar_index==0 and array.size(rows)==1000\n    strategy.entry("L",strategy.long,qty=1)',symbol:info,bars:primary,frozen:true,request:{symbol:info.id,timeframe:'1m',start,end:start+2*minute,inputs:{},props:{}},series:{[info.id+'|1T']:{symbol:info,bars:trades}}}
  const result=await runPineComputation(structuredClone(input),{hash:async()=>''})
  assert.equal(result.open_trades.length,1);assert.equal(result.open_trades[0].entry_id,'L');assert.equal(result.open_trades[0].entry_price,110)
  assert.deepEqual((await runPineComputation(structuredClone(input),{hash:async()=>''})).open_trades,result.open_trades)
})

test('cross-tape intrabars never pair unrelated trade IDs and zero-duration candles retain all observations',()=>{
  const main=ticks(100,200)[0],rows=ticks(10,200,{other:true}).map(row=>({...row,firstTradeId:String(Number(row.firstTradeId)+10000),lastTradeId:String(Number(row.lastTradeId)+10000)}))
  assert.deepEqual(pineTickRequestIndices(main,rows,{sameSymbol:false,lower:true}),Array.from({length:20},(_,index)=>index))
})

test('Pine tick datasets page by IDs, keep a cut forming bar, validate continuity and cancel the next page',async()=>{
  const rows=ticks(1,1004),calls=[]
  const fetch=async query=>{calls.push(query);const selected=rows.filter(row=>query.before==null||BigInt(row.lastTradeId)<BigInt(query.before)).slice(-query.limit);return {bars:selected,next_before:selected[0]?.firstTradeId,history_exhausted:selected[0]?.firstTradeId==='0'}}
  const result=await loadPineTickBars(fetch,'fixture','1T',{limit:1004,through:'1003',boundary:'asof'})
  assert.equal(result.length,1004);assert.equal(calls[0].through,'1003');assert.equal(calls[1].before,'4');assert.equal(calls[1].boundary,undefined)
  const abort=new AbortController()
  await assert.rejects(loadPineTickBars(async query=>{const result=await fetch(query);abort.abort(new DOMException('Cancelled','AbortError'));return result},'fixture','1T',{limit:1004},abort.signal),{name:'AbortError'})
  calls.length=0
  assert.equal((await loadPineTickBars(fetch,'fixture','1T',{limit:200000,since:'999'})).length,5)
  assert.equal(calls.length,1);assert.equal(calls[0].limit,1000)
})

test('tick requests preserve tuple shapes for missing history and distinguish an invalid symbol from a script error',async()=>{
  const f=fixture('1T',20),read=f.provider.__opentradingSeries
  let missingReads=0
  f.provider.__opentradingSeries=async(ticker,...args)=>{if(ticker==='BAD:UNKNOWN'){missingReads++;throw Object.assign(Error('Unknown symbol'),{invalidSymbol:true})}return read(ticker,...args)}
  const result=await f.run(`[highClose,highOpen]=request.security(syminfo.tickerid,"10T",[close,open])
[badClose,badOpen]=request.security("BAD:UNKNOWN","10T",[close,open],ignore_invalid_symbol=true)
plot(highClose,"Close")
plot(highOpen,"Open")
plot(na(badClose) and na(badOpen)?1:0,"Missing")`)
  assert.ok(values(result,'Close').slice(0,9).every(Number.isNaN));assert.equal(values(result,'Close')[9],109)
  assert.ok(values(result,'Open').slice(0,9).every(Number.isNaN));assert.equal(values(result,'Open')[9],100)
  assert.deepEqual(values(result,'Missing'),Array(20).fill(1))
  assert.equal(missingReads,1)
  await assert.rejects(f.run('plot(request.security("BAD:UNKNOWN","10T",close))'),/Unknown symbol/)
  await assert.rejects(f.run('plot(request.security(syminfo.tickerid,"10T",array.get(array.new<float>(),0),ignore_invalid_symbol=true))'),/out of bounds|Index/i)
})

test('lower tick requests apply requested daily currency to scalar and tuple arrays and accept currency.NONE',async()=>{
  setPineCurrencyLoader(async(from,to)=>({from_currency:from,to_currency:to,rates:[{time:day-86400000,rate:2}],sources:[]}))
  try{
    const result=await fixture('100T',100).run(`rows=request.security_lower_tf(syminfo.tickerid,"10T",close,currency=currency.EUR)
[opens,closes]=request.security_lower_tf(syminfo.tickerid,"10T",[open,close],currency=currency.EUR)
native=request.security(syminfo.tickerid,"10T",close,currency=currency.NONE)
plot(array.sum(rows),"Rows")
plot(array.sum(opens),"Opens")
plot(array.sum(closes),"Closes")
plot(native,"Native")`)
    assert.deepEqual(values(result,'Rows'),[3080]);assert.deepEqual(values(result,'Opens'),[2900]);assert.deepEqual(values(result,'Closes'),[3080]);assert.deepEqual(values(result,'Native'),[199])
  }finally{setPineCurrencyLoader(undefined)}
})

test('frozen tick requests use the requested symbol metadata without loading an unrelated primary timeframe',async()=>{
  const primary=[100,110].map((price,index)=>({time:day+index*60000,closeTime:day+(index+1)*60000,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true})),secondary=ticks(10,20,{other:true}),info=infos[0]
  const input={source:`//@version=6\nstrategy("Frozen other")\nprice=request.security("${other}","10T",close)\nif bar_index==0 and price==238\n    strategy.entry("L",strategy.long,qty=1)`,symbol:info,bars:primary,frozen:true,request:{symbol:info.id,timeframe:'1m',start:day,end:day+120000,inputs:{},props:{}},series:{[infos[1].id+'|10T']:{symbol:infos[1],bars:secondary}}}
  const result=await runPineComputation(input,{hash:async()=>''})
  assert.equal(result.open_trades.length,1)
  assert.equal(result.open_trades[0].entry_id,'L')
})

test('Node tick requests honor calc_bars_count and extend a frozen dataset only by its missing history',async()=>{
  const primary=[100,110].map((price,index)=>({time:day+index*60000,closeTime:day+(index+1)*60000,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true})),info=infos[0],queries=[],fetch=globalThis.fetch,series={}
  globalThis.fetch=async url=>{
    const query=Object.fromEntries(new URL(url).searchParams);queries.push(query)
    const selected=ticks(1,6).filter(bar=>query.before==null||BigInt(bar.lastTradeId)<BigInt(query.before)).slice(-Number(query.limit))
    return {ok:true,json:async()=>({symbol:info,bars:selected,next_before:selected[0]?.firstTradeId,history_exhausted:selected[0]?.firstTradeId==='0'})}
  }
  const input={source:'//@version=6\nstrategy("Limited ticks")\na=request.security_lower_tf(syminfo.tickerid,"1T",close,calc_bars_count=3)\nb=request.security_lower_tf(syminfo.tickerid,"1T",close,calc_bars_count=5)\nif bar_index==0 and array.size(a)==3 and array.size(b)==5\n    strategy.entry("L",strategy.long,qty=1)',symbol:info,bars:primary,api:'https://fixture.test',series,request:{symbol:info.id,timeframe:'1m',start:day,end:day+120000,inputs:{},props:{}}}
  try{
    const result=await runPineComputation(input,{hash:async()=>''})
    assert.equal(result.open_trades.length,1);assert.deepEqual(queries.map(query=>Number(query.limit)),[3,2]);assert.equal(queries[1].before,'3');assert.equal(series[info.id+'|1T'].bars.length,5)
    globalThis.fetch=()=>{throw Error('Frozen data must not fetch')}
    const frozen=await runPineComputation({...input,frozen:true},{hash:async()=>''})
    assert.deepEqual(frozen.open_trades,result.open_trades)
  }finally{globalThis.fetch=fetch}
})

test('live lower-tick requests load only the new tail and retain all intrabars through a burst',async()=>{
  const engine=new PineEngine(),source=`//@version=6
indicator("Live lower")
rows=request.security_lower_tf(syminfo.tickerid,"1T",close)
plot(array.size(rows),"Count")
plot(array.sum(rows),"Sum")
plot(request.security(syminfo.tickerid,"1T",close),"Last")`
  const prepared=await engine.prepare(source,'live-lower'),requests=[],pages=[]
  let total=3000,bars=ticks(100,total),finish,fail,model
  const next=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})
  let pending=next();setPineSymbolCatalog(infos);setPinePrimaryBars(symbol,'100T',bars)
  const session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol,timeframe:'100T',symbolInfo:{currency:'USDT',mintick:.01,timezone:'Etc/UTC'}},mode:'static',fetchSeries:async(ticker,tf,range)=>{
    requests.push({...range});return loadPineTickBars(async query=>{
      pages.push({...query});const selected=ticks(1,total).filter(bar=>(query.before==null||BigInt(bar.lastTradeId)<BigInt(query.before))&&(query.through==null||BigInt(bar.lastTradeId)<=BigInt(query.through))).slice(-query.limit)
      return {bars:selected,next_before:selected[0]?.firstTradeId,history_exhausted:selected[0]?.firstTradeId==='0'}
    },ticker,tf,range)
  }},{onModel:value=>{model=value},onDone:()=>finish(model),onError:error=>fail(error)})
  const point=(model,title)=>model.series.find(series=>series.title===title).points.map(point=>point.value)
  const advance=async size=>{total=size;bars=ticks(100,total);setPinePrimaryBars(symbol,'100T',bars);pending=next();session.notifyBars('complete');return pending}
  try{
    await pending;assert.equal(pages.length,3,JSON.stringify({requests,pages}))
    let result=await advance(3001);assert.equal(point(result,'Count').at(-1),1);assert.equal(point(result,'Sum').at(-1),3100);assert.equal(pages.length,4);assert.equal(requests.at(-1).since,'2999')
    result=await advance(3002);assert.equal(point(result,'Count').at(-1),2);assert.equal(point(result,'Last').at(-1),3101);assert.equal(pages.length,5)
    result=await advance(3205);assert.deepEqual(point(result,'Count').slice(-3),[100,100,5]);assert.equal(point(result,'Sum').at(-1),16510);assert.equal(point(result,'Last').at(-1),3304);assert.equal(pages.length,6)
  }finally{session.stop()}
})

test('a live higher-tick request on Heikin Ashi builds the requested candle from actual OHLC',async()=>{
  const engine=new PineEngine(),source=`//@version=6
indicator("HA ticks")
plot(request.security(ticker.standard(syminfo.tickerid),"10T",open),"Open")
plot(request.security(ticker.standard(syminfo.tickerid),"10T",high),"High")
plot(request.security(ticker.standard(syminfo.tickerid),"10T",low),"Low")
plot(request.security(ticker.standard(syminfo.tickerid),"10T",close),"Close")`
  const prepared=await engine.prepare(source,'ha-requests'),ticker=symbol+';heikinashi',queries=[]
  let total=20,bars=chartSeriesBars(ticks(1,total),{type:'heikinashi'},infos[0],'1T'),finish,fail,model
  const next=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})
  let pending=next();setPineSymbolCatalog(infos);setPinePrimaryBars(ticker,'1T',bars,'heikinashi')
  const session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol,timeframe:'1T',chartStyle:'heikinashi',symbolInfo:{currency:'USDT',mintick:.01,timezone:'Etc/UTC'}},mode:'static',fetchSeries:async(ticker,tf,range)=>{queries.push({ticker,tf,...range});return ticks(Number(tf.slice(0,-1)),total).slice(-range.limit)}},{onModel:value=>{model=value},onDone:()=>finish(model),onError:error=>fail(error)})
  try{
    await pending;total=25;bars=chartSeriesBars(ticks(1,total),{type:'heikinashi'},infos[0],'1T');setPinePrimaryBars(ticker,'1T',bars,'heikinashi');pending=next();session.notifyBars('complete')
    const result=await pending,point=title=>result.series.find(series=>series.title===title).points.at(-1).value
    assert.deepEqual(['Open','High','Low','Close'].map(point),[120,124,120,124]);assert.equal(queries.length,1)
  }finally{session.stop()}
})

test('live tick charts request calendar months with finite incremental history across a multi-month jump',async()=>{
  const engine=new PineEngine(),prepared=await engine.prepare('//@version=6\nindicator("Monthly source")\nplot(request.security(syminfo.tickerid,"M",close),"Close")','monthly-ticks'),requests=[]
  const trade=(index,time)=>({...ticks(1,index+1).at(-1),time,openTime:time,closeTime:time,sessionStart:time,sessionEnd:time+86400000,key:`tick:${time}:${index}:1`})
  let bars=[0,1,2].map(index=>trade(index,day+index*86400000)),month=0,finish,fail,model
  const next=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})
  let pending=next();setPineSymbolCatalog(infos);setPinePrimaryBars(symbol,'1T',bars)
  const session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol,timeframe:'1T',symbolInfo:{currency:'USDT',mintick:.01,timezone:'Etc/UTC'}},mode:'static',fetchSeries:async(ticker,tf,range)=>{
    requests.push({...range});assert.equal(tf,'M');assert.ok(Number.isFinite(range.limit))
    return Array.from({length:month+1},(_,index)=>({time:Date.UTC(2025,index,1),openTime:Date.UTC(2025,index,1),closeTime:Date.UTC(2025,index+1,1),open:100+index*10,high:110+index*10,low:99+index*10,close:110+index*10,volume:1,closed:index<month||month===0})).slice(-range.limit)
  }},{onModel:value=>{model=value},onDone:()=>finish(model),onError:error=>fail(error)})
  try{
    await pending;month=2;bars=[...bars,trade(3,Date.UTC(2025,2,1))];setPinePrimaryBars(symbol,'1T',bars);pending=next();session.notifyBars('complete')
    let result=await pending;assert.equal(result.series.find(series=>series.title==='Close').points.at(-1).value,130);assert.equal(requests.at(-1).limit,4)
    month=3;bars=[...bars,trade(4,Date.UTC(2025,3,1))];setPinePrimaryBars(symbol,'1T',bars);pending=next();session.notifyBars('complete')
    result=await pending;assert.equal(result.series.find(series=>series.title==='Close').points.at(-1).value,140);assert.equal(requests.at(-1).limit,3)
  }finally{session.stop()}
})

test('live higher-tick expressions roll back ordinary variables, retain varip and process a burst without future ticks or repeated fetches',async()=>{
  const engine=new PineEngine(),source=`//@version=6
indicator("Live requests")
seen()=>
    varip int n=0
    n+=1
    n
ordinary()=>
    var int n=0
    n+=1
    n
plot(request.security(syminfo.tickerid,"10T",ta.sma(close,2)),"Average")
plot(request.security(syminfo.tickerid,"10T",seen()),"Ticks")
plot(request.security(syminfo.tickerid,"10T",ordinary()),"Bars")
plot(request.security(syminfo.tickerid,"10T",barstate.isconfirmed?1:0),"Confirmed")`
  const prepared=await engine.prepare(source,'live-requests'),queries=[]
  let total=20,bars=ticks(1,total),finish,fail,model
  const next=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject})
  let pending=next();setPineSymbolCatalog(infos);setPinePrimaryBars(symbol,'1T',bars)
  const session=engine.execute({prepared,bars,getBars:()=>bars,market:{symbol,timeframe:'1T',symbolInfo:{currency:'USDT',mintick:.01,timezone:'Etc/UTC'}},mode:'static',fetchSeries:async(ticker,tf,range)=>{
    queries.push({ticker,tf,...range});let through=range.through==null?total-1:Math.min(total-1,Number(range.through))
    if(range.boundary==='containing')through=Math.min(total-1,(Math.floor(through/Number(tf.slice(0,-1)))+1)*Number(tf.slice(0,-1))-1)
    return ticks(Number(tf.slice(0,-1)),through+1).slice(-(range.limit??total))
  }},{onModel:value=>{model=value},onDone:()=>finish(model),onError:error=>fail(error)})
  const point=(model,title)=>model.series.find(series=>series.title===title).points.map(point=>point.value)
  const advance=async size=>{total=size;bars=ticks(1,total);setPinePrimaryBars(symbol,'1T',bars);pending=next();session.notifyBars('complete');return pending}
  try{
    await pending
    let result=await advance(21);assert.equal(point(result,'Average').at(-1),119.5);assert.equal(point(result,'Ticks').at(-1),3);assert.equal(point(result,'Bars').at(-1),3)
    result=await advance(22);assert.equal(point(result,'Average').at(-1),120);assert.equal(point(result,'Ticks').at(-1),4);assert.equal(point(result,'Bars').at(-1),3)
    const before=queries.length;result=await advance(25)
    assert.deepEqual(point(result,'Average').slice(-3),[120.5,121,121.5]);assert.deepEqual(point(result,'Ticks').slice(-3),[5,6,7]);assert.deepEqual(point(result,'Bars').slice(-3),[3,3,3]);assert.equal(queries.length-before,0)
    result=await advance(30);assert.equal(point(result,'Average').at(-1),124);assert.equal(point(result,'Confirmed').at(-1),1);assert.equal(point(result,'Bars').at(-1),3)
    result=await advance(40);assert.equal(point(result,'Average').at(-1),134);assert.equal(point(result,'Bars').at(-1),4);assert.equal(queries.length,1)
  }finally{session.stop()}
})
