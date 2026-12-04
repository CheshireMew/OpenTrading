import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { runPineComputation } from '../src/modules/chartWorkspace/pineComputation.mjs'
import { buildPineMagnifier } from '../src/modules/chartWorkspace/pineBrokerCompat.mjs'
import { Indicator } from 'pinets'

const start=Date.UTC(2026,10,2),step=300000
const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timeframes:['1m','5m','1h'],timezone:'Etc/UTC',session:'24x7',metadata:{mintick:.01,pointvalue:1,mincontract:1}}
const candle=(index,open,high,low,close)=>({time:start+index*step,closeTime:start+(index+1)*step,open,high,low,close,volume:5,closed:true})
const bars=[candle(0,100,101,99,100),candle(1,100,106,94,100),candle(2,100,107,97,106),candle(3,106,107,105,106)]

test('grain futures keep cent prices while Pine settles one tick and exposes actual contract metadata',async()=>{
  const info={id:'commodity:cbot:ZC1.CBOT',symbol:'ZC1.CBOT',name:'Corn',exchange:'CBOT',market:'commodity',currency:'USD',
    timeframes:['15m','1h','1d'],timezone:'America/Chicago',session:'1900-0745,0830-1320:23456',metadata:{mintick:.25,pointvalue:50,mincontract:1,source_currency:'USX'}}
  const primary=[400,400,400.25,400.25].map((price,index)=>candle(index,price,price+.25,price-.25,price))
  const result=await run(`strategy("Corn",initial_capital=100000)
if bar_index==0 and syminfo.type=="futures" and syminfo.currency=="USD" and syminfo.pointvalue==50 and syminfo.mintick==0.25
    strategy.entry("L",strategy.long,qty=1)
if bar_index==2
    strategy.close("L")`,primary,{}, {info,timeframe:'15m'})
  assert.equal(result.trades.length,1);assert.equal(result.trades[0].entry_price,400)
  assert.equal(result.trades[0].exit_price,400.25);assert.equal(result.trades[0].profit,12.5)
  assert.equal(result.trades[0].entry_bar_index,1);assert.equal(result.trades[0].exit_bar_index,3)
})

test('overnight futures risk limits stay halted across midnight and reset at the next session opening',async()=>{
  const info={id:'commodity:cbot:ZC1.CBOT',symbol:'ZC1.CBOT',name:'Corn',exchange:'CBOT',market:'commodity',currency:'USD',
    timeframes:['1h'],timezone:'America/Chicago',session:'1900-0745,0830-1320:23456',metadata:{mintick:.25,pointvalue:50,mincontract:1}}
  const times=['2026-12-01T01:00Z','2026-12-01T06:00Z','2026-12-01T15:00Z','2026-12-02T01:00Z','2026-12-02T06:00Z'].map(Date.parse)
  const primary=times.map((time,index)=>({...candle(index,400,400.25,399.75,400),time,closeTime:time+3600000}))
  const result=await run(`strategy("Overnight",initial_capital=100000)
strategy.risk.max_intraday_filled_orders(1)
strategy.entry("L",strategy.long,qty=1)`,primary,{}, {info,timeframe:'1h'})
  assert.equal(result.trades.length,2)
  assert.deepEqual(result.trades.map(trade=>trade.entry_time),[times[1],times[4]])
})
async function run(source,primary=bars,series={}, {info=symbol,timeframe='5m',inputs={},libraries}={}) {
  return runPineComputation({source:'//@version=6\n'+source,symbol:info,bars:primary,series,frozen:true,
    request:{symbol:info.id,timeframe,start,end:primary.at(-1).closeTime,inputs,props:{},...libraries?{libraries}:{}}},
    {hash:value=>createHash('sha256').update(JSON.stringify(value)).digest('hex'),reportOnly:false})
}
const dailyBars=(days,prices)=>days.map((day,index)=>({...candle(index,...(prices?.[index]??[100,100,100,100])),time:start+day*86400000+index*step,closeTime:start+day*86400000+(index+1)*step}))

test('process_orders_on_close fills at the actual closing price, bar and timestamp with fees and slippage',async()=>{
  const primary=[candle(0,100,112,90,110),candle(1,120,135,115,130),candle(2,140,145,137,140)]
  for(const onClose of [false,true]){
    const result=await run(`strategy("Closing",initial_capital=10000,process_orders_on_close=${onClose},slippage=1,commission_type=strategy.commission.percent,commission_value=1)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1
    strategy.close("L")`,primary)
    assert.equal(result.trades.length,1)
    const trade=result.trades[0],entry=onClose?110.01:120.01,exit=onClose?129.99:139.99
    assert.ok(Math.abs(trade.entry_price-entry)<1e-9);assert.ok(Math.abs(trade.exit_price-exit)<1e-9)
    assert.equal(trade.entry_bar_index,onClose?0:1);assert.equal(trade.exit_bar_index,onClose?1:2)
    assert.equal(trade.entry_time,onClose?primary[0].closeTime:primary[1].time)
    assert.equal(trade.exit_time,onClose?primary[1].closeTime:primary[2].time)
    assert.ok(Math.abs(trade.profit-(onClose?17.58:17.38))<1e-9)
  }
  const first=await run(`strategy("Close only",initial_capital=10000,process_orders_on_close=true)
strategy.entry("L",strategy.long,qty=1)`,[candle(0,100,1000,1,110)])
  assert.equal(first.open_trades.length,1);assert.equal(first.open_trades[0].entry_price,110)
  assert.equal(first.summary.max_runup,0);assert.equal(first.summary.max_drawdown,0)
})

test('close fills never reuse earlier wicks and preserve protection for entries waiting past the close',async()=>{
  for(const waiting of [false,true]){
    const primary=[candle(0,100,120,80,100),candle(1,100,105,89,100),candle(2,100,112,98,111)]
    const result=await run(`strategy("Closing protection",initial_capital=10000,process_orders_on_close=true)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1${waiting?',limit=90':''})
    strategy.exit("X","L",stop=80,limit=110)`,primary)
    assert.equal(result.trades.length,1);assert.equal(result.trades[0].entry_bar_index,waiting?1:0)
    assert.equal(result.trades[0].exit_bar_index,2);assert.equal(result.trades[0].exit_price,110)
  }
})

test('close-time risk fills retain the parent trading day and include forced exits at that close',async()=>{
  const times=[Date.UTC(2026,10,2,23,55),Date.UTC(2026,10,3),Date.UTC(2026,10,3,0,5)]
  const primary=times.map((time,index)=>({...candle(index,100,101,99,100),time,closeTime:time+step}))
  const result=await run(`strategy("Closing risk",initial_capital=10000,process_orders_on_close=true)
strategy.risk.max_intraday_filled_orders(1)
strategy.entry("L",strategy.long,qty=1)`,primary)
  assert.equal(result.trades.length,2)
  assert.deepEqual(result.trades.map(trade=>trade.entry_bar_index),[0,1])
  assert.deepEqual(result.trades.map(trade=>trade.entry_time),[times[0]+step,times[1]+step])
  assert.deepEqual(result.trades.map(trade=>trade.exit_time),[times[0]+step,times[1]+step])
  assert.equal(result.summary.position_size,0)
})

test('OCA cancel chooses the first price-path trigger rather than declaration order',async()=>{
  const result=await run(`strategy("OCA",initial_capital=10000)
if bar_index==0
    strategy.order("sell",strategy.short,qty=1,stop=95,oca_name="entry",oca_type=strategy.oca.cancel)
    strategy.order("buy",strategy.long,qty=1,stop=105,oca_name="entry",oca_type=strategy.oca.cancel)`)
  assert.equal(result.fills.length,1);assert.equal(result.fills[0].id,'buy')
  assert.equal(result.orders.find(order=>order.id==='sell').status,'cancelled')
  assert.equal(result.summary.position_size,1)
})

test('OCA reduce subtracts the actual filled quantity and none leaves peers independent',async()=>{
  for(const [type,expected] of [['reduce',5],['none',7]]){
    const result=await run(`strategy("Reduce",initial_capital=10000)
if bar_index==0
    strategy.order("A",strategy.long,qty=2,limit=99,oca_name="entry",oca_type=strategy.oca.${type})
    strategy.order("B",strategy.long,qty=5,limit=98,oca_name="entry",oca_type=strategy.oca.${type})`)
    assert.equal(result.summary.position_size,expected)
    assert.equal(result.fills.find(order=>order.id==='B').requested_qty,5)
  }
})

test('named exit OCA groups reduce the next bracket immediately on a partial fill',async()=>{
  const result=await run(`strategy("Exit reduce",initial_capital=10000)
if bar_index==0
    strategy.entry("L",strategy.long,qty=10)
if bar_index==1
    strategy.exit("A","L",qty=3,limit=105,oca_name="exit")
    strategy.exit("B","L",qty=7,limit=106,oca_name="exit")`)
  assert.deepEqual(result.trades.map(trade=>Math.abs(trade.size)),[3,4]);assert.equal(result.summary.position_size,3)
})

test('margin liquidation price is executable and follows the published leverage formula',async()=>{
  const result=await run(`strategy("Margin",initial_capital=1000,margin_long=20)
if bar_index==0
    strategy.entry("L",strategy.long,qty=20)
if bar_index==1
    strategy.exit("X","L",stop=strategy.margin_liquidation_price)`)
  assert.equal(result.orders.find(order=>order.id==='X').stop,62.5)
})

test('lookahead_on supports the offset HTF idiom and records future-data risk in the report',async()=>{
  const primary=Array.from({length:36},(_,index)=>candle(index,100,101,99,100))
  const higher=Array.from({length:3},(_,index)=>({time:start+index*3600000,closeTime:start+(index+1)*3600000,open:100,high:400,low:99,close:(index+1)*100,volume:60,closed:true}))
  for(const [expression,price] of [['close[1]',100],['close',200]]){
    const result=await run(`strategy("Lookahead",initial_capital=10000)
x=request.security(syminfo.tickerid,"60",${expression},lookahead=barmerge.lookahead_on)
if bar_index==12
    strategy.order("L",strategy.long,qty=1,limit=x)`,primary,{[symbol.id+'|1h']:{symbol,bars:higher}})
    assert.equal(result.orders.find(order=>order.id==='L').limit,price)
    assert.ok(result.warnings.some(warning=>warning.message.includes('lookahead_on')))
  }
})

test('Bar Magnifier uses actual minute chronology while evaluating Pine at chart resolution',async()=>{
  const primary=[candle(0,100,101,99,100),candle(1,100,115,85,100),candle(2,100,101,99,100)]
  const values=[[[100,101,99,100],[100,100,100,100],[100,100,100,100],[100,100,100,100],[100,100,100,100]],
    [[100,101,89,90],[90,115,88,110],[110,112,85,100],[100,103,99,101],[101,102,99,100]],
    [[100,101,99,100],[100,100,100,100],[100,100,100,100],[100,100,100,100],[100,100,100,100]]]
  const finer=values.flatMap((row,index)=>row.map(([open,high,low,close],minute)=>({time:start+index*step+minute*60000,closeTime:start+index*step+(minute+1)*60000,open,high,low,close,volume:1,closed:true})))
  const source=`strategy("Magnifier",initial_capital=10000,use_bar_magnifier=true)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",limit=110,stop=90)`
  const result=await run(source,primary,{[symbol.id+'|1m']:{symbol,bars:finer}})
  assert.equal(result.trades.length,1);assert.equal(result.trades[0].exit_price,90)
  assert.equal(result.provenance.magnifier_timeframe,'1m');assert.equal(result.equity.length,primary.length)
  const closing=await run(source.replace('use_bar_magnifier=true','use_bar_magnifier=true,process_orders_on_close=true'),primary,{[symbol.id+'|1m']:{symbol,bars:finer}})
  assert.equal(closing.trades[0].entry_bar_index,0);assert.equal(closing.trades[0].entry_time,primary[0].closeTime)
  assert.equal(closing.trades[0].exit_price,90);assert.equal(closing.provenance.magnifier_timeframe,'1m')
  assert.throws(()=>buildPineMagnifier('TEST','5m',primary,finer.filter((_,index)=>index!==6),symbol),/不完整/)
  await assert.rejects(()=>run(source,primary,{[symbol.id+'|1m']:{symbol,bars:finer.slice(5)}}),/不完整/)
})

test('entry risk caps reduce fills, respect minimum size and allow an opposite entry to close without reversing',async()=>{
  for(const qty of [5,2]){
    const result=await run(`strategy("Capped",initial_capital=10000)
if false
    strategy.risk.max_position_size(contracts=2)
if bar_index==0
    strategy.entry("L",strategy.long,qty=${qty})`)
    assert.equal(result.summary.position_size,2)
    assert.equal(result.fills[0].qty,2)
    assert.equal(result.fills[0].requested_qty,qty)
  }
  const fractional=await run(`strategy("Minimum",initial_capital=10000)
strategy.risk.max_position_size(1.5)
if bar_index==0
    strategy.entry("L",strategy.long,qty=5)
if bar_index==1
    strategy.entry("S",strategy.short,qty=5)`)
  assert.equal(fractional.summary.position_size,-1)
  const closing=await run(`strategy("Direction",initial_capital=10000)
allowLong()=>
    strategy.risk.allow_entry_in(value=strategy.direction.long)
if false
    allowLong()
if bar_index==0
    strategy.entry("L",strategy.long,qty=2)
if bar_index==1
    strategy.entry("S",strategy.short,qty=5)`)
  assert.equal(closing.summary.position_size,0)
  assert.equal(closing.trades.length,1)
  assert.equal(closing.trades[0].size,2)
  const net=await run(`strategy("Net order",initial_capital=10000)
strategy.risk.max_position_size(contracts=2)
strategy.risk.allow_entry_in(strategy.direction.long)
if bar_index==0
    strategy.order("S",strategy.short,qty=5)`)
  assert.equal(net.summary.position_size,-5)
})

test('daily order limits count actual entry/exit fills, cancel remaining orders and resume on the next day',async()=>{
  const result=await run(`strategy("Daily count",initial_capital=1000)
strategy.risk.max_intraday_filled_orders(count=1,alert_message="Daily cap")
strategy.order("L",strategy.long,qty=1)
strategy.order("Waiting",strategy.long,qty=1,limit=50)`,dailyBars([0,0,0,1,1,1]))
  assert.equal(result.summary.position_size,0)
  assert.equal(result.trades.length,2)
  assert.deepEqual(result.fills.filter(fill=>fill.id==='L').map(fill=>Math.floor((fill.fill_time-start)/86400000)),[0,1])
  assert.equal(result.orders.some(order=>order.status==='pending'),false)
  assert.equal(result.fills.filter(fill=>fill.id==='Risk: max_intraday_filled_orders').length,2)
  assert.ok(result.fills.filter(fill=>fill.id.startsWith('Risk:')).every(fill=>fill.alert_message==='Daily cap'))
  const exits=await run(`strategy("Exits count",initial_capital=1000)
strategy.risk.max_intraday_filled_orders(2)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",limit=101)
if bar_index==1
    strategy.order("Later",strategy.long,qty=1)`,dailyBars([0,0,0],[[100,100,100,100],[100,101,100,100],[100,100,100,100]]))
  assert.equal(exits.trades.length,1);assert.equal(exits.trades[0].exit_id,'X')
  assert.equal(exits.fills.some(fill=>fill.id==='Later'),false)
})

test('intraday loss uses each day equity, exits at the first tradable risk price and allows a fresh day',async()=>{
  const result=await run(`strategy("Daily loss",initial_capital=1000)
strategy.risk.max_intraday_loss(value=10,type=strategy.cash)
strategy.order("L",strategy.long,qty=1)`,dailyBars([0,0,0,1,1,1],Array.from({length:6},(_,i)=>[100,100,i%3===1?80:100,100])))
  assert.equal(result.summary.position_size,0);assert.equal(result.summary.netprofit,-20)
  assert.deepEqual(result.trades.map(trade=>trade.exit_price),[90,90])
  assert.deepEqual(result.trades.map(trade=>Math.floor((trade.exit_time-start)/86400000)),[0,1])
  const costs=await run(`strategy("Risk costs",initial_capital=1000,slippage=1,commission_type=strategy.commission.percent,commission_value=0.1)
strategy.risk.max_intraday_loss(10,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)`,dailyBars([0,0,0],[[100,100,100,100],[100,100,80,100],[100,100,100,100]]))
  assert.equal(costs.trades[0].entry_price,100.01)
  assert.ok(Math.abs(costs.trades[0].exit_price-90.10)<1e-8)
  assert.ok(Math.abs(costs.summary.netprofit+10.10011)<1e-8)
})

test('consecutive losses count completed trading days rather than losing trades',async()=>{
  const result=await run(`strategy("Losing days",initial_capital=1000)
strategy.risk.max_cons_loss_days(2)
if bar_index%2==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",stop=99)`,dailyBars([0,0,0,0,1,1,2,2],Array.from({length:8},()=>[100,100,99,100])))
  assert.equal(result.summary.netprofit,-3)
  assert.deepEqual(result.trades.map(trade=>Math.floor((trade.exit_time-start)/86400000)),[0,0,1])
  assert.equal(result.orders.some(order=>order.status==='pending'),false)
})

test('maximum drawdown follows observed equity peaks, closes and cancels, then stays halted across days',async()=>{
  for(const type of ['cash','percent_of_equity']){
    const limit=type==='cash'?5:.5
    const result=await run(`strategy("Drawdown",initial_capital=1000)
strategy.risk.max_drawdown(${limit},strategy.${type})
strategy.order("L",strategy.long,qty=1)
strategy.order("Waiting",strategy.long,qty=1,limit=50)`,dailyBars([0,0,1,1],[[100,100,100,100],[100,110,100,100],[100,100,100,100],[100,100,100,100]]))
    assert.equal(result.trades.length,1)
    assert.ok(Math.abs(result.trades[0].exit_price-(type==='cash'?105:104.95))<1e-8)
    assert.equal(result.trades[0].exit_id,'Risk: max_drawdown')
    assert.equal(result.summary.position_size,0)
    assert.equal(result.orders.some(order=>order.status==='pending'),false)
  }
})

test('protective exits and pending entries keep their actual OHLC chronology relative to risk levels',async()=>{
  const protectedTrade=await run(`strategy("Protected",initial_capital=1000)
strategy.risk.max_intraday_loss(10,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
    strategy.exit("X","L",stop=95)`,dailyBars([0,0,0],[[100,100,100,100],[100,100,80,100],[100,100,100,100]]))
  assert.equal(protectedTrade.trades[0].exit_id,'X');assert.equal(protectedTrade.trades[0].exit_price,95)
  const delayed=await run(`strategy("Delayed",initial_capital=1000)
strategy.risk.max_intraday_loss(10,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1,limit=95)
    strategy.exit("X","L",stop=90)`,dailyBars([0,0],[[100,100,100,100],[100,101,80,100]]))
  assert.equal(delayed.trades[0].entry_price,95);assert.equal(delayed.trades[0].exit_price,90)
  assert.equal(delayed.trades[0].exit_id,'X')
  const gap=await run(`strategy("Gap",initial_capital=1000)
strategy.risk.max_intraday_loss(10,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)`,dailyBars([0,0,1],[[100,100,100,100],[100,100,100,100],[70,70,70,70]]))
  assert.equal(gap.trades[0].exit_price,70)
})

test('daily limits reset in the exchange timezone and percentage insolvency cannot resume next day',async()=>{
  const times=[Date.UTC(2026,10,2,22),Date.UTC(2026,10,2,23),Date.UTC(2026,10,3),Date.UTC(2026,10,3,5),Date.UTC(2026,10,3,6),Date.UTC(2026,10,3,7)]
  const primary=dailyBars([0,0,0,0,0,0]).map((bar,index)=>({...bar,time:times[index],closeTime:times[index]+3600000}))
  const local=await run(`strategy("Local day",initial_capital=1000)
strategy.risk.max_intraday_filled_orders(1)
strategy.order("L",strategy.long,qty=1)`,primary,{}, {info:{...symbol,timezone:'America/New_York'},timeframe:'1h'})
  assert.deepEqual(local.fills.filter(fill=>fill.id==='L').map(fill=>fill.fill_time),[times[1],times[4]])
  const bankrupt=await run(`strategy("Insolvent",initial_capital=1000,margin_long=0)
strategy.risk.max_intraday_loss(50,strategy.percent_of_equity)
strategy.order("L",strategy.long,qty=20)`,dailyBars([0,0,1,1,2,2],[[100,100,100,100],[100,100,100,100],[10,10,10,10],[100,100,100,100],[100,100,100,100],[100,100,100,100]]))
  assert.equal(bankrupt.trades.length,1);assert.equal(bankrupt.trades[0].exit_price,10)
  assert.equal(bankrupt.summary.netprofit,-1800);assert.equal(bankrupt.summary.position_size,0)
  assert.equal(bankrupt.orders.some(order=>order.status==='pending'),false)
})

test('risk follows finer Bar Magnifier chronology and preserves the parent execution count',async()=>{
  const primary=[candle(0,100,100,100,100),candle(1,100,115,85,100),candle(2,100,100,100,100)]
  const row0=Array.from({length:5},()=>[100,100,100,100])
  const rows=[row0,[[100,101,89,90],[90,115,88,110],[110,112,85,100],[100,103,99,101],[101,102,99,100]],row0]
  const finer=rows.flatMap((row,index)=>row.map(([open,high,low,close],minute)=>({time:start+index*step+minute*60000,closeTime:start+index*step+(minute+1)*60000,open,high,low,close,volume:1,closed:true})))
  for(const magnified of [false,true]){
    const result=await run(`strategy("Risk magnifier",initial_capital=1000,use_bar_magnifier=${magnified})
strategy.risk.max_drawdown(5,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)`,primary,magnified?{[symbol.id+'|1m']:{symbol,bars:finer}}:{})
    assert.equal(result.trades.length,1)
    assert.equal(result.trades[0].exit_price,magnified?96:110)
    assert.equal(result.equity.length,primary.length)
    if(magnified)assert.equal(result.provenance.magnifier_timeframe,'1m')
  }
})

test('multiple risk constraints retain the strictest limit and reject invalid rule settings',async()=>{
  const result=await run(`strategy("Strictest",initial_capital=1000)
strategy.risk.max_drawdown(3,strategy.cash)
strategy.risk.max_drawdown(10,strategy.cash)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)`,dailyBars([0,0],[[100,100,100,100],[100,100,80,100]]))
  assert.equal(result.trades[0].exit_price,97)
  for(const command of ['max_intraday_loss(101,strategy.percent_of_equity)','max_cons_loss_days(0)','max_position_size(-1)'])
    await assert.rejects(()=>run('strategy("Invalid")\nstrategy.risk.'+command),/strategy\.risk\..*invalid/)
})

test('risk equity uses the remaining FIFO entry ledger after pyramiding and partial exits',async()=>{
  const source=`strategy("FIFO risk",initial_capital=1000,pyramiding=3,commission_type=strategy.commission.cash_per_contract,commission_value=0.1)
if bar_index==0
    strategy.entry("L",strategy.long,qty=1)
if bar_index==1
    strategy.entry("L",strategy.long,qty=2)
if bar_index==2 or bar_index==3
    strategy.close("L",qty=1)`
  const primary=dailyBars([0,0,0,0,0,0],[100,100,200,150,120,110].map(price=>[price,price,price,price]))
  const original=await run(source,primary)
  const protectedRun=await run(source+'\nstrategy.risk.max_intraday_filled_orders(100)',primary)
  assert.equal(protectedRun.summary.position_size,1)
  assert.ok(Math.abs(protectedRun.equity.at(-1).equity-879.5)<1e-8)
  assert.deepEqual(protectedRun.trades.map(trade=>[trade.entry_price,trade.exit_price,trade.profit]),original.trades.map(trade=>[trade.entry_price,trade.exit_price,trade.profit]))
  for(const [index,row] of protectedRun.equity.entries())for(const field of ['equity','netprofit','openprofit'])
    assert.ok(Math.abs(row[field]-original.equity[index][field])<1e-8,field+' at '+index)
})

test('conditional, switch and function-wrapped risk settings apply before the first eligible fill',async()=>{
  const forms=[
    'if false\n    strategy.risk.max_intraday_filled_orders(1)',
    'switch\n    false=>\n        cap=1\n        strategy.risk.max_intraday_filled_orders(cap)',
    'configure(simple int count=2)=>\n    strategy.risk.max_intraday_filled_orders(count)\nif false\n    configure(count=1)',
    'inner(simple int n)=>\n    strategy.risk.max_intraday_filled_orders(n)\nouter(simple int n=2)=>\n    inner(n=n-1)\nif false\n    outer()',
    'cap=2\nif false\n    cap=cap-1\n    strategy.risk.max_intraday_filled_orders(cap)',
    'capFor(string mode)=>\n    switch mode\n        "tight"=>1\n        =>2\nif false\n    strategy.risk.max_intraday_filled_orders(capFor("tight"))',
    'capFor(simple bool tight)=>\n    if tight\n        cap=1\n        cap\n    else\n        2\nif false\n    strategy.risk.max_intraday_filled_orders(capFor(true))',
    'for i=1 to 0\n    strategy.risk.max_intraday_filled_orders(1)',
    'while false\n    strategy.risk.max_intraday_filled_orders(1)',
  ]
  for(const setting of forms){
    const result=await run('strategy("Scoped",initial_capital=1000)\n'+setting+'\nstrategy.order("L",strategy.long,qty=1)',dailyBars([0,0,0,0]))
    assert.equal(result.summary.position_size,0,setting)
    assert.equal(result.trades.length,1,setting)
    assert.equal(result.trades[0].exit_id,'Risk: max_intraday_filled_orders')
    assert.equal(result.fills.filter(fill=>fill.id==='L').length,1)
  }
  const imported=await run('import Demo/Rules/1 as rules\nstrategy("Imported risk",initial_capital=1000)\nif false\n    rules.cap(1)\nstrategy.order("L",strategy.long,qty=1)',dailyBars([0,0,0,0]),{}, {libraries:{'Demo/Rules/1':'//@version=6\nlibrary("Rules")\nexport cap(simple int count)=>\n    strategy.risk.max_intraday_filled_orders(count)'}})
  assert.equal(imported.summary.position_size,0);assert.equal(imported.trades.length,1)
})

test('risk projection keeps global/local input IDs and does not execute other statements or orders',async()=>{
  for(const setting of [
    'cap=input.int(2,"Count")\nif false\n    strategy.risk.max_intraday_filled_orders(cap)',
    'if false\n    cap=input.int(2,"Count")\n    strategy.risk.max_intraday_filled_orders(cap)',
    'configure()=>\n    cap=input.int(2,"Count")\n    strategy.risk.max_intraday_filled_orders(cap)\nif false\n    configure()',
  ]){
    const source='//@version=6\nstrategy("Input scope",initial_capital=1000)\n'+setting+'\nstrategy.order("L",strategy.long,qty=1)'
    const indicator=new Indicator(source),before=structuredClone(indicator.getInputsMeta())
    await indicator.prepare()
    assert.equal(indicator.source,source)
    assert.deepEqual(indicator.getInputsMeta(),before)
    assert.deepEqual(before.map(input=>[input.varId,input.defval,input.title]),[['cap',2,'Count']])
    const result=await run(source.replace(/^\/\/\@version=6\n/,''),dailyBars([0,0,0,0]),{}, {inputs:{cap:1}})
    assert.equal(result.trades.length,1);assert.equal(result.summary.position_size,0)
  }
  const result=await run(`strategy("No extra orders",initial_capital=1000)
capFor(simple int cap)=>
    strategy.order("Unexpected",strategy.long,qty=10)
    cap
if false
    strategy.risk.max_intraday_filled_orders(capFor(1))
strategy.order("L",strategy.long,qty=1)`,dailyBars([0,0,0,0]))
  assert.equal(result.trades.length,1)
  assert.equal(result.orders.some(order=>order.id==='Unexpected'),false)
  for(const value of ['bar_index+1','close','ta.sma(close,2)'])
    await assert.rejects(()=>run('strategy("Invalid scope")\nif false\n    strategy.risk.max_intraday_filled_orders('+value+')'),/Pine 风控.*简单/)
})
