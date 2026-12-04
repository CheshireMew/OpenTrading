import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import ts from 'typescript'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import {PineTS,Indicator} from 'pinets'
import {backendTimeframe,velaTimeframe,periodStart,periodEnd,supportsTimeframe,periodDuration,replaySourceTimeframe} from '../src/modules/chartWorkspace/intervals.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {runTechnicalComputation} from '../src/modules/chartWorkspace/technicalComputation.mjs'
import {installPineRuntimeCompat,setPineSymbolCatalog,setPinePrimaryBars} from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
installPineRuntimeCompat()

function periodPreferences(initial){
  const values=new Map(initial?[['opentrading.chart.periods',JSON.stringify(initial)]]:[])
  const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)}
  const code=ts.transpileModule(readFileSync(new URL('../src/modules/chartWorkspace/customPeriods.ts',import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  const exports={},modules={'vue':{shallowRef:value=>({value})},'@/utils/storage':{getLocalStorage:()=>storage},'./intervals.mjs':intervals,'./locale':{cw:key=>key}}
  new Function('require','exports',code)(name=>modules[name],exports)
  return {...exports,storage}
}

test('period catalog exposes supported groups and favorites persist removals, additions and an empty toolbar',async()=>{
  const periods=periodPreferences(),limits={s:299,m:1440,h:24,d:365,w:52,M:12}
  const spot={timeframes:['1s','1m','1h','1d'],metadata:{custom_timeframes:limits,tick_timeframes:intervals.tickTimeframes}}
  const available=periods.availablePeriodValues(spot)
  for(const value of ['1T','45s','2m','3m','10m','45m','2h','3h','6h','8h','12h','2d','3d','2w','3M','6M','12M'])assert.ok(available.includes(value),value)
  assert.ok(periods.availablePeriodValues(spot,'13').includes('13m'))
  const daily=periods.availablePeriodValues({timeframes:['1d'],metadata:{custom_timeframes:{d:365,w:52,M:12}}})
  assert.ok(daily.length>3&&daily.every(value=>/[dwM]$/.test(value)))
  assert.deepEqual(periods.availablePeriodValues({timeframes:['1m','3m','2h','1d']}),['1m','3m','2h','1d'])
  const futures=periods.availablePeriodValues({timeframes:['1m','1h','1d'],metadata:{custom_timeframes:{m:1440,h:24,d:365,w:52,M:12}}})
  assert.ok(futures.includes('45m')&&!futures.some(value=>/[sT]$/.test(value)))
  assert.deepEqual(periods.periodSettings.value.favorites,['1m','5m','15m','30m','1h','4h','1d','1w','1M'])
  await periods.togglePeriodFavorite('1m');await periods.togglePeriodFavorite('3m')
  const stored=JSON.parse(periods.storage.getItem(periods.PERIODS_KEY))
  assert.ok(!stored.favorites.includes('1m')&&stored.favorites.includes('3m'))
  assert.deepEqual(periodPreferences(stored).periodSettings.value.favorites,stored.favorites)
  for(const tf of [...periods.periodSettings.value.favorites])await periods.togglePeriodFavorite(tf)
  assert.deepEqual(periodPreferences(JSON.parse(periods.storage.getItem(periods.PERIODS_KEY))).periodSettings.value.favorites,[])
})

test('custom interval aliases, sessions, midnight and calendar months retain their actual boundaries',()=>{
  assert.equal(backendTimeframe('120'),'2h');assert.equal(backendTimeframe('2H'),'2h');assert.equal(velaTimeframe('3M'),'3M')
  assert.equal(backendTimeframe(' 100t '),'100T');assert.equal(velaTimeframe('100t'),'100T')
  assert.equal(supportsTimeframe({timeframes:['1m'],metadata:{tick_timeframes:['1T','10T','100T','1000T']}},'100T'),true)
  assert.equal(supportsTimeframe({timeframes:['1m']},'100T'),false)
  const day=Date.UTC(2025,0,1),late=day+23*3600000+59*60000
  assert.equal(periodStart(late,'7m'),day+23*3600000+55*60000);assert.equal(periodEnd(late,'7m'),day+86400000)
  const open=day+90*60000,close=day+210*60000
  assert.equal(periodStart(day+190*60000,'45m',0,open,close),day+180*60000)
  assert.equal(periodEnd(day+190*60000,'45m',0,open,close),close)
  assert.equal(periodEnd(Date.UTC(2024,1,29),'3M'),Date.UTC(2024,3,1))
  const daily={timeframes:['1d'],metadata:{custom_timeframes:{d:365,w:52,M:12}}}
  assert.equal(supportsTimeframe(daily,'3M'),true);assert.equal(supportsTimeframe(daily,'2h'),false)
  const seconds={timeframes:['1s'],metadata:{custom_timeframes:{s:299}}}
  assert.equal(backendTimeframe('7S'),'7s');assert.equal(velaTimeframe('60s'),'60S');assert.equal(periodDuration('299S'),299000)
  assert.equal(supportsTimeframe(seconds,'299S'),true);assert.equal(supportsTimeframe(seconds,'300S'),false)
  assert.equal(supportsTimeframe(daily,'1S'),false);assert.equal(replaySourceTimeframe(seconds),'1s')
  const midnight=day+86400000
  assert.equal(periodStart(midnight-1,'299s'),day+288*299000);assert.equal(periodEnd(midnight-1,'299s'),midnight)
  assert.equal(periodStart(midnight,'299s'),midnight)
})

test('real Pine calculations use the declared custom multiplier and source close time',async()=>{
  const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m'],metadata:{mintick:.01},timezone:'Etc/UTC'}
  setPineSymbolCatalog([symbol])
  for(const tf of ['7m','3M','1s','7s','299s']){
    const first=tf==='7m'?Date.UTC(2025,0,1,23,55):tf.endsWith('s')?periodStart(Date.UTC(2025,0,2)-1,tf):Date.UTC(2024,0,1)
    const end=periodEnd(first,tf),last=periodEnd(end,tf)
    const bars=[{time:first,openTime:first,closeTime:end,open:100,high:103,low:99,close:102,volume:1,closed:true},{time:end,openTime:end,closeTime:last,open:102,high:105,low:101,close:104,volume:1,closed:true}]
    setPinePrimaryBars('BINANCE:TESTUSDT',tf,bars)
    const provider={getMarketData:async()=>bars,getSymbolInfo:async()=>({ticker:'TESTUSDT',tickerid:'BINANCE:TESTUSDT',timezone:'Etc/UTC',currency:'USDT',type:'crypto',mintick:.01,pointvalue:1})}
    const context=await new PineTS(provider,'BINANCE:TESTUSDT',tf,2).run(new Indicator('//@version=6\nindicator("Intervals")\nplot(time_close,"ends")\nplot(timeframe.multiplier,"multiplier")\nplot(timeframe.isseconds?1:0,"seconds")\nplot(timeframe.isminutes?1:0,"minutes")\nplot(timeframe.ismonthly?1:0,"monthly")\nplot(timeframe.change(timeframe.period)?1:0,"changed")'))
    assert.deepEqual(context.plots.ends.data.map(point=>point.value),[end,last],tf)
    assert.equal(context.plots.multiplier.data.at(-1).value,Number.parseInt(tf))
    assert.equal(context.plots.seconds.data.at(-1).value,tf.endsWith('s')?1:0)
    assert.equal(context.plots.minutes.data.at(-1).value,tf.endsWith('m')?1:0)
    assert.equal(context.plots.monthly.data.at(-1).value,tf.endsWith('M')?1:0)
    assert.equal(context.plots.changed.data.at(-1).value,1)
  }
})

test('Pine security and lower-timeframe requests compare real seconds and custom minute durations',async()=>{
  const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1s','1m'],metadata:{mintick:.01,pointvalue:1},timezone:'Etc/UTC'}
  const start=Date.UTC(2025,0,1),end=start+14*60000
  const rows=tf=>Array.from({length:(end-start)/periodDuration(tf)},(_,i)=>({time:start+i*periodDuration(tf),closeTime:start+(i+1)*periodDuration(tf),open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:true}))
  for(const [tf,lower,higher] of [['7s','1S','14S'],['7m','1','14']]){
    const series=Object.fromEntries([lower,higher].map(value=>[symbol.id+'|'+backendTimeframe(value),{symbol,bars:rows(value)}]))
    const output=await runPineComputation({source:`//@version=6\nindicator("Seconds requests")\na=request.security(syminfo.tickerid,"${higher}",close)\nb=request.security_lower_tf(syminfo.tickerid,"${lower}",close)\nif not na(a) and array.size(b)==7\n    alert("ready",alert.freq_once_per_bar_close)`,symbol,bars:rows(tf),series,frozen:true,alertOnly:true,alertAfter:start,request:{symbol:symbol.id,timeframe:tf,start,end}},{hash:async()=>''})
    assert.ok(output.alerts.some(event=>event.message==='ready'),tf)
  }
  const bars=rows('7s'),spec={version:1,kind:'conditions',timeframe:'7s',combine:'all',initial_bars:1000,conditions:[{left:'close',right:'number',value:0,operator:'gt'}]}
  const result=await runTechnicalComputation({spec,symbol,bars,after:start,frozen:true},{hash:async()=>''})
  assert.equal(result.alerts.length,bars.length);assert.equal(result.alerts.at(-1).time,bars.at(-1).closeTime)
})

test('second-chart strategies use the actual one-second bars for Bar Magnifier fills',async()=>{
  const start=Date.UTC(2025,0,1),symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1s','1m'],metadata:{mintick:.01,pointvalue:1},timezone:'Etc/UTC'}
  const seconds=Array.from({length:28},(_,i)=>({time:start+i*1000,closeTime:start+(i+1)*1000,open:100+i,high:102+i,low:99+i,close:101+i,volume:1,closed:true}))
  const bars=Array.from({length:4},(_,i)=>({time:start+i*7000,closeTime:start+(i+1)*7000,open:100+i*7,high:108+i*7,low:99+i*7,close:107+i*7,volume:7,closed:true}))
  const result=await runPineComputation({source:'//@version=6\nstrategy("Second fills",initial_capital=10000,use_bar_magnifier=true)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=1)\nif bar_index==1\n    strategy.close("L")',symbol,bars,series:{[symbol.id+'|1s']:{symbol,bars:seconds}},frozen:true,request:{symbol:symbol.id,timeframe:'7s',start,end:start+28000}},{hash:async()=>''})
  assert.equal(result.provenance.magnifier_timeframe,'1s');assert.equal(result.summary.netprofit,7)
})
