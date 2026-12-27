import test from 'node:test'
import assert from 'node:assert/strict'
import { chartLoader } from './helpers/chartModule.mjs'
import * as technicalSpec from '../src/modules/chartData/technicalSpec.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {normalizeTechnicalSpec,technicalPineSource,technicalAlertEvents} from '../src/modules/chartWorkspace/technicalConditions.mjs'
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {chartSeriesBars} from '../src/modules/chartWorkspace/chartSeriesContext.mjs'
const start=Date.UTC(2025,0,1),step=60000,bars=[100,101,99,102,104].map((close,i)=>({time:start+i*step,closeTime:start+(i+1)*step,open:close,high:close+1,low:close-1,close,volume:i+1,closed:true}))
const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m'],timezone:'Etc/UTC',metadata:{mintick:.01,pointvalue:1}}
async function evaluate(spec,after=bars[2].closeTime){
  const result=await runPineComputation({source:technicalPineSource(spec),libraries:spec.libraries??{},symbol,bars,alertOnly:true,alertAfter:after,frozen:true,
    request:{symbol:symbol.id,timeframe:'1m',start,end:bars.at(-1).closeTime}},{hash:async()=>''})
  return {result,events:technicalAlertEvents(result,bars,spec,after)}
}

test('browser alerts resume SMA with enough history and preserve the entire EMA seed', async () => {
  const history = Array.from({ length: 40 }, (_, i) => ({ ...bars[0], time: start + i*step, closeTime: start + (i+1)*step }))
  const after = history.at(-2).closeTime, end = history.at(-1).closeTime
  const reads = []
  let available = history
  const historyApi = { async replayBars(query) {
    reads.push(query)
    if (query.start != null) throw Error('forward read')
    return { symbol, bars: available.filter(bar => bar.closeTime <= query.end).slice(-query.limit) }
  } }
  const { computeBrowserTechnical } = chartLoader({
    './history': { historyApi }, './technicalSpec.mjs': technicalSpec, './pineHistory.mjs': {},
    './pineWorkerTask': {}, './tpoAlerts.mjs': {},
  })('../chartData/browserTechnical')
  const compute = left => computeBrowserTechnical(symbol.id, {
    version: 1, kind: 'conditions', timeframe: '1m', combine: 'all', seed_start: start,
    conditions: [{ left, period: 10, right: 'number', value: 100, operator: 'gt' }],
  }, { after, end })
  await assert.rejects(compute('sma'), /forward read/)
  assert.equal(reads[0].limit, 12)
  assert.equal(reads[1].start, after - 12*step)
  await assert.rejects(compute('ema'), /forward read/)
  assert.equal(reads[2].start, start)
  available = history.slice(-3)
  await assert.rejects(compute('sma'), /Not enough closed candles/)
})

test('persistent conditions use the real Pine crossing rules and suppress historical signals before arming',async()=>{
  const spec={version:1,kind:'conditions',timeframe:'1m',combine:'all',conditions:[{left:'close',right:'number',value:100,operator:'crosses_above'}]}
  const {events}=await evaluate(spec)
  assert.equal(events.length,1);assert.equal(events[0].time,bars[3].closeTime);assert.equal(events[0].bar_time,bars[3].time)
  const initial=await evaluate(spec,Number.MAX_SAFE_INTEGER);assert.deepEqual(initial.events,[])
})

test('all saved chart types evaluate their ordered display bars and preserve equal-time alert identities',async()=>{
  const after=bars[1].closeTime
  for(const type of ['renko','range','linebreak','kagi','pnf','heikinashi']){
    const chart=type==='heikinashi'?{type}:{type,method:'traditional',boxSize:1,source:'close',rangeTicks:100}
    const spec=normalizeTechnicalSpec({version:1,kind:'conditions',timeframe:'1m',chart,combine:'all',conditions:[{left:'close',right:'number',value:0,operator:'gt'}]})
    const display=chartSeriesBars(bars,spec.chart,symbol,'1m'),expected=display.filter(bar=>bar.closed&&bar.closeTime>after)
    const result=await runTechnicalComputation({spec,symbol,bars,after,frozen:true},{hash:async()=>''})
    assert.equal(result.barCount,display.length,type);assert.equal(result.sourceBarCount,bars.length,type)
    assert.deepEqual(result.alerts.map(event=>event.time),expected.map(bar=>bar.closeTime),type)
    assert.equal(new Set(result.alerts.map(event=>event.id)).size,result.alerts.length,type)
    assert.equal(result.through,bars.at(-1).closeTime)
  }
})

test('synthetic Pine alerts can explicitly read original prices and inherit their actual chart flags',async()=>{
  const raw=bars.map((bar,i)=>({...bar,open:bar.close+.25,high:bar.high+1,close:bar.close+.25}))
  for(const type of ['renko','heikinashi']){
    const chart=type==='heikinashi'?{type}:{type,method:'traditional',boxSize:1,source:'close'}
    const spec=normalizeTechnicalSpec({version:1,kind:'pine',timeframe:'1m',chart,source:`//@version=6\nindicator("Saved chart")\nraw=request.security(ticker.standard(syminfo.tickerid),timeframe.period,close)\nalertcondition(chart.is_${type} and not chart.is_standard and close!=raw,"Different","T")`})
    const display=chartSeriesBars(raw,spec.chart,symbol,'1m'),actual=new Map(raw.map(bar=>[bar.time,bar.close]))
    const result=await runTechnicalComputation({spec,symbol,bars:raw,after:start-1,frozen:true},{hash:async()=>''})
    assert.deepEqual(result.alerts.map(event=>event.bar_time),display.filter(bar=>bar.closed&&bar.close!==actual.get(bar.time)).map(bar=>bar.time),type)
  }
})

test('equal-time drawing anchors use the same logical slope as the chart and survive saved configuration',async()=>{
  const raw=[100,104,99,108].map((close,i)=>({...bars[i],open:close,high:close,low:close,close})),chart={type:'renko',method:'traditional',boxSize:1,source:'close'}
  const display=chartSeriesBars(raw,chart,symbol,'1m'),a=display[0],b=display[2]
  assert.equal(a.time,b.time)
  const condition={left:'close',right:'trendline',operator:'gte',time1:a.time,time2:b.time,price1:a.close,price2:b.close,bar_key1:a.key,bar_key2:b.key,bar_offset1:0,bar_offset2:0}
  const spec=normalizeTechnicalSpec({version:1,kind:'conditions',timeframe:'1m',chart,combine:'all',conditions:[condition]})
  const result=await runTechnicalComputation({spec:JSON.parse(JSON.stringify(spec)),symbol,bars:raw,after:start-1,frozen:true},{hash:async()=>''})
  const expected=display.filter((bar,index)=>bar.closed&&bar.close>=a.close+index*(b.close-a.close)/2)
  assert.equal(result.alerts.length,expected.length);assert.ok(result.alerts.every((event,index)=>event.id.endsWith(':'+expected[index].key)))
  assert.throws(()=>normalizeTechnicalSpec({...spec,chart:undefined}),/chart anchors/)
})

test('saved strategy alerts retain separate fills on equal-time bricks and empty chart histories keep advancing their source clock',async()=>{
  const chart={type:'renko',method:'traditional',boxSize:1,source:'close'},raw=[100,108,99,110].map((close,i)=>({...bars[i],open:close,high:close,low:close,close}))
  const source='//@version=6\nstrategy("Brick fills",initial_capital=10000)\nif bar_index%2==0\n    strategy.entry("L",strategy.long,qty=1)\nelse\n    strategy.close("L")'
  const spec={version:1,kind:'strategy',timeframe:'1m',chart,source,strategy_events:'fills'}
  const result=await runTechnicalComputation({spec,symbol,bars:raw,after:start-1,frozen:true},{hash:async()=>''})
  assert.ok(result.alerts.length>3);assert.equal(new Set(result.alerts.map(event=>event.id)).size,result.alerts.length)
  assert.ok(new Set(result.alerts.map(event=>event.time)).size<result.alerts.length)
  const empty=await runTechnicalComputation({spec:{...spec,chart:{...chart,boxSize:100000}},symbol,bars:raw,after:start-1,frozen:true},{hash:async()=>''})
  assert.equal(empty.barCount,0);assert.equal(empty.sourceBarCount,raw.length);assert.equal(empty.through,raw.at(-1).closeTime);assert.deepEqual(empty.alerts,[])
})

test('newly observed closed bars preserve realtime Pine barstate during catch-up',async()=>{
  const spec={version:1,kind:'pine',timeframe:'1m',source:'//@version=6\nindicator("Realtime")\nalertcondition(barstate.isrealtime and barstate.isconfirmed and barstate.islast,"Live close","T")\nalertcondition(barstate.ishistory,"History","H")',title:'Live close'}
  const {events}=await evaluate(spec)
  assert.deepEqual(events.map(event=>event.time),bars.slice(3).map(bar=>bar.closeTime))
  assert.deepEqual((await evaluate(spec,Number.MAX_SAFE_INTEGER)).events,[])
})

test('composite indicator and trendline conditions are calculated from actual bars',async()=>{
  const spec={version:1,kind:'conditions',timeframe:'1m',combine:'all',conditions:[{left:'ema',period:2,right:'sma',right_period:2,operator:'gt'},{left:'close',right:'trendline',time1:start,time2:start+4*step,price1:100,price2:104,operator:'gte'}]}
  const {events}=await evaluate(spec)
  assert.ok(events.length>0);assert.ok(events.every(event=>event.time>bars[2].closeTime))
  assert.throws(()=>normalizeTechnicalSpec({...spec,conditions:[{...spec.conditions[1],time2:start}]}),/trendline/)
})

test('saved Pine alert titles and strategy order fills retain their actual event time and quantities',async()=>{
  const pine={version:1,kind:'pine',timeframe:'1m',title:'Above',source:'//@version=6\nindicator("Alerts")\nalertcondition(close>101,"Above","Crossed")\nalertcondition(close>0,"Other","Other")'}
  const {events}=await evaluate(pine)
  assert.equal(events.length,2);assert.ok(events.every(event=>event.title==='Above'))
  const strategy={version:1,kind:'strategy',timeframe:'1m',strategy_events:'fills',source:'//@version=6\nstrategy("Strategy alerts",initial_capital=10000)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=2)\nif bar_index==2\n    strategy.close("L")'}
  const report=await evaluate(strategy,bars[0].closeTime)
  assert.equal(report.events.length,2);assert.ok(report.events.every(event=>event.type==='fill'&&event.quantity===2))
  assert.deepEqual(report.events.map(event=>event.time),[bars[1].closeTime,bars[3].closeTime])
  const closing={...strategy,source:'//@version=6\nstrategy("Closing alerts",initial_capital=10000,process_orders_on_close=true)\nstrategy.risk.max_intraday_filled_orders(1)\nif bar_index==4\n    strategy.entry("L",strategy.long,qty=1)'}
  const last=await evaluate(closing,bars[3].closeTime)
  assert.deepEqual(last.events.map(event=>event.title),['L','Risk: max_intraday_filled_orders'])
  assert.ok(last.events.every(event=>event.time===bars[4].closeTime&&event.quantity===1))
})


test('watchlist progress is independent of symbol commit order and excludes future events', async () => {
  const {readFile} = await import('node:fs/promises')
  const {advanceTechnical} = await import('../src/modules/research/technicalProgress.mjs')
  const cases = JSON.parse(await readFile(new URL('../../test/fixtures/technical_progress.json', import.meta.url)))
  const symbols = {}
  let triggeredAt, evaluatedAt
  for (const row of cases) {
    const result = {alerts: row.events.map(time => ({time})), through:row.through, spec:{seed_start:0}}
    const progress = advanceTechnical(symbols, row.symbol, result, {
      through:symbols[row.symbol]?.through ?? 180000, cooldownMinutes:1, once:false, triggeredAt, evaluatedAt,
    })
    assert.deepEqual(progress?.events.map(event => event.time) ?? [], row.accepted)
    if (progress) {
      symbols[row.symbol] = progress.cursor
      triggeredAt = progress.latest
      evaluatedAt = progress.evaluated
    }
    assert.equal(triggeredAt, row.latest)
    assert.equal(evaluatedAt, row.latest)
  }
})
