import test from 'node:test'
import assert from 'node:assert/strict'
import {analyzeStrategy,createStrategyAnalysis} from '../src/modules/chartWorkspace/strategyAnalysis.mjs'
import {runPineComputation} from '../src/modules/chartWorkspace/pineComputation.mjs'
import {validatePineHistoryPage} from '../src/modules/chartWorkspace/pineHistory.mjs'

test('analysis separates net-of-fee long/short trades, includes flat months and excludes missing results',()=>{
  const time=Date.UTC(2025,0,31,23),second=Date.UTC(2025,1,2),third=Date.UTC(2025,2,5)
  const result=analyzeStrategy({initialCapital:1000,currency:'USD',timeZone:'Asia/Shanghai',equity:[{time,equity:1100},{time:second,equity:900},{time:third,equity:990}],trades:[
    {size:1,profit:100,commission:2,entry_time:time,exit_time:second,entry_bar_index:1,exit_bar_index:4},
    {size:-2,profit:-30,commission:3,entry_time:second,exit_time:second+3600000,entry_bar_index:4,exit_bar_index:5},
    {size:-1,profit:0,commission:1,entry_time:second,exit_time:third},
    {size:1,profit:NaN},
  ]})
  assert.equal(result.all.net_profit,70);assert.equal(result.all.commission,6);assert.equal(result.long.net_profit,100);assert.equal(result.short.net_profit,-30)
  assert.equal(result.all.profit_factor,100/30);assert.equal(result.all.average_bars,2);assert.equal(result.all.trades,3)
  assert.deepEqual(result.monthly.map(m=>m.month),['2025-02','2025-03']);assert.ok(Math.abs(result.monthly[0].return_percent+10)<1e-10)
  assert.ok(Math.abs(result.monthly[1].return_percent-10)<1e-10);assert.equal(result.monthly[1].trades,1)
  assert.equal(result.equity_drawdown.amount,200);assert.equal(result.equity_drawdown.percent,200/1100*100);assert.equal(result.equity_drawdown.open,true)
  assert.equal(result.distribution.reduce((sum,bucket)=>sum+bucket.count,0),3);assert.equal(result.entry_hours[7].trades,1)
  assert.equal(result.risk_months,3)
})

test('incremental legacy analysis handles no trades, negative equity and one-sided ledgers without Infinity',()=>{
  const accumulator=createStrategyAnalysis({initialCapital:0,timeZone:'invalid'})
  accumulator.addEquity({time:Date.UTC(2025,0,1),equity:-100})
  accumulator.addTrade({size:1,profit:1});accumulator.addTrade({size:1,profit:2});accumulator.addTrade({size:1,profit:0});accumulator.addTrade({size:1,profit:3})
  const result=accumulator.finish()
  assert.equal(result.all.max_win_streak,2);assert.equal(result.all.profit_factor,null);assert.equal(result.all.payoff_ratio,null)
  assert.equal(result.short.win_rate,null);assert.equal(result.monthly[0].return_percent,null);assert.equal(result.time_zone,'Etc/UTC')
  assert.equal(JSON.stringify(result).includes('Infinity'),false)
  assert.deepEqual(analyzeStrategy().distribution,[])
})

test('broker reports benchmark and close equity after actual entries and same-bar close fills',async()=>{
  const start=Date.UTC(2025,0,31,23,45),step=300000
  const bars=[100,100,110,115].map((close,i)=>({time:start+i*step,closeTime:start+(i+1)*step,open:close,high:close,low:close,close,volume:1,closed:true}))
  const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',timeframes:['5m'],metadata:{pointvalue:1}}
  for(const onClose of [false,true]){
    const result=await runPineComputation({symbol,bars,frozen:true,source:`//@version=6
strategy("Analytics",initial_capital=10000,process_orders_on_close=${onClose},commission_type=strategy.commission.percent,commission_value=1)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
if bar_index==2
    strategy.close("L")`,request:{symbol:symbol.id,timeframe:'5m',start,end:bars.at(-1).closeTime}}, {hash:async()=>''})
    assert.equal(result.summary.analysis.all.trades,1)
    assert.equal(result.summary.analysis.all.net_profit,result.trades[0].profit)
    assert.equal(result.equity.at(-1).equity,result.summary.equity)
    assert.equal(result.equity.at(-1).equity,10000+result.summary.netprofit)
    assert.equal(result.equity.at(-1).buy_hold_equity,11500)
    assert.equal(result.summary.buy_and_hold_pnl,1500)
    assert.ok(result.equity.some(row=>row.drawdown_percent>0))
    assert.equal(result.provenance.benchmark.entry_time,result.trades[0].entry_time)
  }
})

test('strategy history accepts verified session closures and sparse trades but never missing OHLC',()=>{
  const row=time=>({time,closeTime:time+60000,open:100,high:101,low:99,close:100,volume:1,closed:true})
  const data={symbol:{market:'index'},bars:[row(0),row(120000)],replay_coverage:{complete:true,non_trading_ranges:[{start:60000,end:120000}]}}
  assert.equal(validatePineHistoryPage(data,{start:0,end:180000}).bars.length,2)
  assert.throws(()=>validatePineHistoryPage({...data,replay_coverage:{complete:false}},{start:0,end:180000}),/gap/)
  assert.throws(()=>validatePineHistoryPage({...data,replay_coverage:undefined},{start:0,end:180000}),/calendar/)
  assert.throws(()=>validatePineHistoryPage({...data,bars:[{...row(0),closeOnly:true}]},{start:0,end:180000}),/full OHLC/)
  assert.equal(validatePineHistoryPage({...data,symbol:{market:'web3'},replay_coverage:undefined},{start:0,end:180000}).bars.length,2)
  assert.throws(()=>validatePineHistoryPage({...data,symbol:{market:'spot'},replay_coverage:undefined},{start:0,end:180000}),/gap/)
})
