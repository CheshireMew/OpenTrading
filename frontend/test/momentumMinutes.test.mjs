import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {PineEngine} from '@luxalgo/vela-pinets'
import {createPineChartSession} from '../src/modules/chartWorkspace/pineChartHistory.mjs'
import {isMomentumStudy, momentumWindow, MOMENTUM_WARMUP} from '../src/modules/chartWorkspace/momentumMinutes.mjs'
import {installPineRuntimeCompat, setPinePrimaryBars} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {minuteBars} from '../src/modules/chartData/minutePage.mjs'
import {momentumAlertBars} from '../src/modules/chartWorkspace/momentumAlerts.mjs'
import {TIME_SERIES_MOMENTUM_SOURCE as source} from '../src/modules/chartData/timeSeriesMomentum.mjs'

installPineRuntimeCompat()
const start=Date.UTC(2025,0,1),M=60000,warm=92*1440,rally=warm+17
const symbol={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',exchange:'binance',market:'spot',currency:'USDT',
  timezone:'Etc/UTC',session:'24x7',timeframes:['1m','5m','1h'],metadata:{mintick:.01,pricescale:100,basecurrency:'BTC'}}
const at=i=>start+i*M
const bar=(i,width=1,p=i>=rally?105:100)=>({time:at(i),closeTime:at(i+width),open:p,high:p+1,low:p-1,close:p,volume:1,closed:true})
const caption=model=>model.tables[0].cells[0][0].text
const values=model=>model.series.map(s=>s.points.at(-1).value)
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-7,actual+' vs '+expected)

async function chart(t,bars,timeframe,fetchSeries,visible=50){
  const engine=new PineEngine(),prepared=await engine.prepare(source,'momentum')
  const market={symbol:'BINANCE:BTCUSDT',timeframe,symbolInfo:{...symbol.metadata,tickerid:'BINANCE:BTCUSDT',ticker:symbol.symbol,
    timezone:symbol.timezone,type:'crypto',session:symbol.session,currency:'USDT',minmove:1,pointvalue:1}}
  setPinePrimaryBars(market.symbol,timeframe,bars)
  const range=back=>({left:bars.at(-visible-back).time,right:bars.at(-1-back).time})
  let session,receive,fail
  const next=async (action,accept=()=>true)=>{
    let timer
    const result=new Promise((resolve,reject)=>{
      fail=reject;receive=model=>{if(accept(model))resolve(model)}
      timer=setTimeout(()=>reject(Error('No matching momentum chart frame')),20000)
    })
    try{await action();return await result}finally{clearTimeout(timer)}
  }
  t.after(()=>session?.stop())
  const initial=await next(()=>{session=createPineChartSession(engine,{prepared,bars,market,mode:'static',
    inputs:{normal:10000},visibleRange:range(0),fetchSeries},{onModel:model=>receive(model),onError:e=>fail(e)},{source})})
  return {session,initial,next,range}
}

test('only the unchanged Pine asset uses grouped input and wide timeframes stay inside the minute limit',()=>{
  assert.ok(isMomentumStudy(readFileSync(new URL('../../strategies/pine/tsmom_15_30_90.pine',import.meta.url),'utf8')))
  assert.equal(isMomentumStudy(source.replace('59.0','57.0')),false)
  for(const width of [1,5,60,240,1440,10080,44640]){
    const rows=Array.from({length:31000},(_,i)=>bar(i*width,width))
    const plan=momentumWindow(rows,{left:rows[0].time,right:rows.at(-1).time},width*M)
    assert.ok(plan.more&&plan.live)
    assert.ok(plan.rows.length<=8192)
    assert.ok(plan.rows.at(-1).closeTime-plan.rows[0].time+MOMENTUM_WARMUP<=1000000*M)
  }
})

test('direct minute warm-up uses actual primary data, supports input edits and corrects an old reference',async t=>{
  const bars=Array.from({length:290000},(_,i)=>bar(i))
  const {initial,session,next}=await chart(t,bars,'1',()=>{throw Error('Unnecessary minute download')})
  assert.deepEqual(values(initial).slice(0,3),[105,105,105])
  assert.equal(initial.series[0].points.length,178)
  assert.equal(initial.anchorTime,bars.at(-178).time)
  assert.match(caption(initial),/持多/)
  const index=bars.length-1-90*1440
  bars[index]=bar(index,1,98)
  const corrected=await next(()=>session.notifyBars('complete'))
  assert.equal(values(corrected)[2],98)
  const hidden=await next(()=>session.update({showEMA:false,showRefs:false,showPanel:false,showStop:false,showSignals:false}))
  assert.ok(values(hidden).every(v=>v==null||Number.isNaN(v)))
  assert.equal(hidden.lines.length+hidden.labels.length,0)
  const restored=await next(()=>session.update({showRefs:true,showEMA:true,showPanel:true}))
  assert.deepEqual(values(restored),values(corrected))
})

test('a missing hour is blank, restoring the source repopulates it, and a real minute gap restarts the clock',async t=>{
  const end=warm+480
  const bars=Array.from({length:10},(_,i)=>bar(end-600+i*60,60))
  let gap=end-60
  const load=async(s,tf,q)=>{
    assert.equal(tf,'1')
    const from=Math.max(0,(q.from-start)/M),to=Math.min(end,Math.ceil((q.to-start)/M))
    const rows=[]
    for(let i=from;i<to;i++)if(i<gap||i>=gap+(gap===end-60?60:1))rows.push(bar(i))
    return rows
  }
  const {initial,session,next}=await chart(t,bars,'60',load,8)
  assert.deepEqual(values(initial),[null,null,null,null])
  assert.match(caption(initial),/分钟数据缺失/)
  gap=Infinity
  const complete=await next(()=>session.notifySource({reset:true}))
  assert.match(caption(complete),/持多/)
  assert.deepEqual(values(complete).slice(0,3),[100,100,100])
  near(values(complete)[3],105-5*(59/61)**((end-rally)/240))
  gap=end-90
  const partial=await next(()=>session.notifySource({changed:true,closed:true,time:at(gap),closeTime:at(gap+1)}))
  assert.match(caption(partial),/预热 0\/92/)
  assert.ok(values(partial).slice(0,3).every(v=>v==null||Number.isNaN(v)))
  near(values(partial)[3],105)
})

test('hourly alerts with only 1000 primary bars get full minute context, the correct close and no premature signal',async t=>{
  const end=warm+360
  const bars=Array.from({length:1000},(_,i)=>bar(end-(1000-i)*60,60))
  const opened=at(warm+240)
  const spec={version:1,kind:'pine',timeframe:'1h',source}
  const payload={symbol,bars,spec,after:opened,api:'http://fixture'}
  let count=0,missing=false
  t.mock.method(globalThis,'fetch',async url=>{
    const {pathname,searchParams:q}=new URL(url)
    assert.equal(pathname,'/minute-history')
    const first=Math.max(0,(Number(q.get('start'))-start)/M),last=(Number(q.get('end'))-start)/M
    assert.ok(last<=end&&last-first<=20000)
    count++
    const rows=[]
    for(let i=first;i<last;i++){
      if(missing&&i===end-42)continue
      const b=bar(i)
      rows.push([b.time,b.open,b.high,b.low,b.close,b.volume])
    }
    return {ok:true,json:async()=>({symbol,rows})}
  })
  const result=await runTechnicalComputation(payload,{})
  assert.ok(count<=16)
  assert.equal(result.barCount,1000)
  assert.equal(result.alerts.length,1)
  assert.equal(result.alerts[0].title,'开多')
  assert.equal(result.alerts[0].message,'BTCUSDT 动量开多')
  assert.equal(result.alerts[0].bar_time,opened)
  assert.equal(result.alerts[0].time,opened+60*M)
  assert.deepEqual((await runTechnicalComputation({...payload,after:opened+60*M},{})).alerts,[])
  missing=true
  await assert.rejects(runTechnicalComputation(payload,{}),/缺口/)
})

test('successive momentum alerts reuse only a complete seed and recheck late corrections',async t=>{
  const cache={},reads=[]
  let missing=false,revision=false
  t.mock.method(globalThis,'fetch',async url=>{
    const q=new URL(url).searchParams,a=Number(q.get('start')),b=Number(q.get('end'))
    reads.push((b-a)/M)
    const rows=[]
    for(let time=a;time<b;time+=M){
      if(missing&&time===start-M)continue
      const p=revision&&time===start-M?120:100
      rows.push([time,p,p+1,p-1,p,1])
    }
    return {ok:true,json:async()=>({symbol,rows})}
  })
  async function evaluate(i,store=cache){
    reads.length=0
    const input=[bar(i),bar(i+1)]
    await momentumAlertBars({symbol,api:'http://fixture'},input,at(i+1),'1m',store)
    return reads.reduce((a,b)=>a+b,0)
  }
  assert.equal(await evaluate(0),288000)
  assert.equal(await evaluate(1),3)
  missing=true
  await assert.rejects(evaluate(2),/缺口/)
  missing=false;revision=true
  assert.equal(await evaluate(1),288000)
  assert.equal(await evaluate(2),3)
  assert.equal(await evaluate(3,{}),288000)
})

test('ordinary replay pages share only continuous confirmed minutes and expire from first observation',async t=>{
  const cache={},market={...symbol,id:'other:BTC',exchange:'other'}
  let reads=0,now=1000,hole=false
  t.mock.method(Date,'now',()=>now)
  t.mock.method(globalThis,'fetch',async url=>{
    const q=new URL(url).searchParams,first=(Number(q.get('start'))-start)/M,end=(Number(q.get('end'))-start)/M
    assert.equal(q.get('timeframe'),'1m')
    assert.ok(end-first<=1000)
    const bars=Array.from({length:end-first},(_,i)=>bar(first+i))
    if(hole&&first===-288000)bars[0].closed=false
    reads+=bars.length
    return {ok:true,json:async()=>({symbol:market,timeframe:'1m',bars})}
  })
  const count=async i=>{
    reads=0
    await momentumAlertBars({symbol:market,api:'http://fixture'},[bar(i),bar(i+1)],at(i+1),'1m',cache)
    return reads
  }
  hole=true
  assert.equal(await count(0),288000)
  assert.equal(cache.value,undefined)
  hole=false
  assert.equal(await count(0),288000)
  now+=3600000
  assert.equal(await count(1),3)
  now+=23*3600000
  assert.equal(await count(2),288000)
})

test('alert retries respect Retry-After in both seconds and HTTP date format',async t=>{
  let calls=0
  for(const retry of ['60',new Date(Date.now()+60000).toUTCString()]){
    const mock=t.mock.method(globalThis,'fetch',async()=>{
      calls++
      return new Response('busy',{status:429,headers:{'Retry-After':retry}})
    })
    await assert.rejects(momentumAlertBars({symbol,api:'http://fixture'},[bar(0)],start,'1m',{}),/HTTP 429/)
    mock.mock.restore()
  }
  assert.equal(calls,2)
})

test('compact minute pages reject invalid OHLC, timestamps, volume and unexpected symbols',()=>{
  const row=[start,100,101,99,100,2]
  const read=rows=>minuteBars({symbol,rows},symbol.id,start,start+3*M)
  assert.equal(read([row,[start+2*M,...row.slice(1)]]).length,2)
  for(const rows of [[row,row],[[start,100,90,98,100,1]],[[start,1,1,1,1,-1]],[[start+1,1,1,1,1,1]]])
    assert.throws(()=>read(rows),/分钟/)
  assert.throws(()=>minuteBars({symbol,rows:[row]},'wrong',start,start+M),/品种/)
})

test('fast pans coalesce while loading, and a wide zoom fills every block without losing the live edge',async t=>{
  const bars=Array.from({length:17000},(_,i)=>bar(i,1,100+i/10000))
  let release,slow=false,calls=0
  const load=async(s,tf,q)=>{
    assert.ok(q.to<start)
    calls++
    if(slow){
      slow=false
      await new Promise(resolve=>{release=resolve})
    }
    return []
  }
  const {session,initial,next,range}=await chart(t,bars,'1',load)
  const latest=values(initial)[3]
  slow=true
  const requested=range(14100)
  const past=await next(async()=>{
    await session.setVisibleRange(range(3600))
    await session.setVisibleRange(range(10500))
    await session.setVisibleRange(requested)
    assert.equal(typeof release,'function')
    release()
  },frame=>frame.series[3].points.some(p=>p.time===requested.left&&Number.isFinite(p.value)))
  assert.equal(values(past)[3],latest)
  const full=await next(()=>session.setVisibleRange({left:bars[0].time,right:bars.at(-1).time}),
    frame=>frame.series[3].points.length===bars.length&&frame.series[3].points.every(p=>Number.isFinite(p.value)))
  assert.equal(full.anchorTime,bars[0].time)
  assert.ok(full.series[3].points.every((p,index)=>p.time===bars[index].time))
  assert.equal(values(full)[3],latest)
  const before=calls
  await next(()=>session.setVisibleRange(range(0)))
  assert.equal(calls,before)
})
