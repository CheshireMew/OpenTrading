import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {currencyRateAt,pineCurrencyTime} from '../src/modules/chartWorkspace/pineCurrencyCompat.mjs'

const DAY=86400000,start=Date.UTC(2026,0,5)
const symbol={id:'binance:spot:TESTUSD',symbol:'TESTUSD',name:'Test',exchange:'binance',market:'spot',currency:'USD',timezone:'Etc/UTC',session:'24x7',timeframes:['1d'],metadata:{mintick:.01,pointvalue:1,mincontract:.00001}}
const bars=[100,100,110,120].map((price,index)=>({time:start+index*DAY,closeTime:start+(index+1)*DAY,open:price,high:price+1,low:price-1,close:price,volume:1,closed:true}))
const dataset=(rates)=>({kind:'currency-rates',from_currency:'USD',to_currency:'EUR',rates:rates.map((rate,index)=>({time:start+index*DAY,rate})),sources:[{symbol:'EUR/USD',provider:'fixture',snapshot_hash:'verified',coverage:'complete'}],nominal_currencies:[]})
async function run(source,rates,info=symbol){
  const input={source:'//@version=6\n'+source,symbol:info,bars,series:rates?{'@currency:USD/EUR':rates}:{},frozen:true,
    request:{symbol:info.id,timeframe:'1d',start,end:start+4*DAY,inputs:{},props:{}}}
  const result=await runPineComputation(input,{hash:value=>createHash('sha256').update(JSON.stringify(value)).digest('hex'),reportOnly:false})
  return {result,input}
}

test('historical FX converts entry fees, exit fees and profits while leaving syminfo in its native unit',async()=>{
  const {result,input}=await run(`strategy("FX",initial_capital=1000,currency=currency.EUR,commission_type=strategy.commission.percent,commission_value=1)
fx=request.currency_rate(syminfo.currency,strategy.account_currency)
if bar_index==0 and syminfo.pointvalue==1
    strategy.entry("L",strategy.long,qty=strategy.convert_to_symbol(50)/close)
if bar_index==2 and fx==0.9 and strategy.convert_to_account(100)==90
    strategy.close("L")`,dataset([.5,.8,.9,1]))
  assert.equal(result.trades.length,1);assert.equal(result.trades[0].size,1)
  assert.equal(result.summary.account_currency,'EUR');assert.ok(Math.abs(result.summary.netprofit-18)<1e-9)
  assert.ok(Math.abs(result.summary.commission-2)<1e-9);assert.ok(Math.abs(result.equity.at(-1).equity-1018)<1e-9)
  assert.equal(result.provenance.currency_conversion.sources[0].snapshot_hash,'verified')
  const replay=await runPineComputation(structuredClone(input),{hash:value=>createHash('sha256').update(JSON.stringify(value)).digest('hex'),reportOnly:false})
  assert.deepEqual(replay.trades,result.trades);assert.equal(replay.provenance.data_hash,result.provenance.data_hash)
})

test('constant FX matches native contract-value accounting for percent sizing and margin',async()=>{
  const source=`strategy("Margin FX",initial_capital=1000,currency=currency.EUR,default_qty_type=strategy.percent_of_equity,default_qty_value=50,margin_long=50,commission_type=strategy.commission.percent,commission_value=1)
if bar_index==0
    strategy.entry("L",strategy.long)
if bar_index==2
    strategy.close("L")`
  const fx=(await run(source,dataset([.5,.5,.5,.5]))).result
  const native=(await run(source,null,{...symbol,currency:'EUR',metadata:{...symbol.metadata,pointvalue:.5}})).result
  for(const key of ['netprofit','grossprofit','grossloss','equity','commission','max_drawdown','max_runup'])assert.ok(Math.abs(fx.summary[key]-native.summary[key])<1e-8,key)
  assert.deepEqual(fx.trades,native.trades)
})

test('NONE uses the quote currency and invalid optional currency requests return na',async()=>{
  const info={...symbol,currency:'HKD'}
  const {result}=await run(`strategy("Quote currency",initial_capital=1000)
missing=request.currency_rate("INVALID","EUR",ignore_invalid_currency=true)
if bar_index==0 and na(missing)
    strategy.entry("L",strategy.long,qty=1)
if bar_index==2
    strategy.close("L")`,null,info)
  assert.equal(result.summary.account_currency,'HKD');assert.equal(result.summary.netprofit,20)
  assert.equal(result.provenance.currency_conversion.sources.length,0)
  await assert.rejects(()=>run('strategy("Invalid")\nx=request.currency_rate("INVALID","INVALID")',null),/无效/)
})

test('nominal stablecoin conversion is explicit in the snapshot and warnings, while native units stay native',async()=>{
  const info={...symbol,currency:'USDT'}
  const {result,input}=await run('strategy("Nominal",currency=currency.USD)\nplot(request.currency_rate("USDT","USD"))',null,info)
  assert.equal(input.series['@currency:USDT/USD'].rates[0].rate,1)
  assert.deepEqual(result.provenance.currency_conversion.nominal_currencies,['USDT'])
  assert.ok(result.warnings.some(value=>value.message.includes('名义汇率')))
  const native=(await run('strategy("Native")',null,info)).result
  assert.deepEqual(native.provenance.currency_conversion.nominal_currencies,[])
})

test('FX time respects daily lag, historical weekly closes and live bars; missing snapshots halt execution',async()=>{
  const friday=Date.UTC(2026,0,9,16),monday=Date.UTC(2026,0,5)
  assert.equal(pineCurrencyTime({time:monday,closeTime:friday,closed:true},'1w'),Date.UTC(2026,0,9))
  assert.equal(pineCurrencyTime({time:monday,closeTime:friday,closed:false},'1w',Date.UTC(2026,0,8,12)),Date.UTC(2026,0,8))
  assert.equal(pineCurrencyTime({time:monday+3600000,closeTime:monday+7200000,closed:true},'1h'),monday)
  assert.throws(()=>currencyRateAt({...dataset([.5]),rates:[{time:start,rate:.5,expires_at:start+DAY}]},start+2*DAY),/缺少/)
  await assert.rejects(()=>run('strategy("Missing",currency=currency.EUR)',null),/原快照没有/)
  await assert.rejects(()=>run('strategy("Missing optional data")\nx=request.currency_rate("USD","EUR",ignore_invalid_currency=true)',null),/原快照没有/)
})
