import test from 'node:test'
import assert from 'node:assert/strict'
import { chartLoader } from './helpers/chartModule.mjs'
import * as vue from 'vue'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'

function load(name, modules = {}) {
  return chartLoader({ '@/modules/personal/browserPaperStore': { paperStore: { accounts: async () => [], fundingChecked: async () => {} } }, vue, ...modules })(name)
}
const model = load('replayModel')
const sizing = load('replayQuantity')
test('alert freshness allows the declared index delay but never reuses an earlier session',()=>{
  const {freshAlertQuote,freshObservation}=load('quoteFreshness'),now=Date.now()
  assert.equal(freshAlertQuote({id:'index:index:SPX',updated_at:now-15*60000},now),true)
  assert.equal(freshObservation(now-15*60000,now),false,'delayed quotes cannot execute current paper orders')
  assert.equal(freshAlertQuote({id:'index:index:SPX',updated_at:now-86400000},now),false)
  assert.equal(freshAlertQuote({id:'binance:spot:BTCUSDT',updated_at:now-3600000},now),false)
})
const { formatQuantity, quantityAtPercent, quantityPercent, quantityForAmount } = sizing
const { ReplayPacer, ReplayAccount, aggregateMinute, periodStart, periodEnd, replayDateTime, replayDateInput } = model

test('paper restore failure blocks orders and capital changes until a successful retry reconnects', async () => {
  const symbol = { id: 'binance:spot:BTCUSDT', currency: 'USDT', timeframes: ['1m'], metadata: { mintick: 0.01 } }
  let reads = 0, subscriptions = 0, queries = 0
  const journal = {
    ready: Promise.resolve(), available: vue.ref(true), error: vue.ref(''), records: vue.ref([]),
    withCapital: (_, run) => run(), track: () => ({ dispose() {} }), async flush() {},
  }
  const { createWorkspacePaper } = load('workspacePaper', {
    '@/modules/personal/browserPaperStore': { paperStore: { async accounts() {
      if (++reads === 1) throw Error('account read error')
      return { cells: [], records: [] }
    } } },
    './locale': { cw: key => key },
    './api': { chartApi: { async quotes() { queries++; return [{ id: symbol.id, price: 100, updated_at: Date.now() }] } } },
  })
  const paper = createWorkspacePaper({
    journal, workspace: vue.shallowRef({ active: {} }), symbols: vue.ref([symbol]),
    symbolId: vue.ref(symbol.id), timeframe: vue.ref('1m'),
    subscribe() { subscriptions++; return () => { subscriptions-- } },
  })
  try {
    await paper.initialize()
    assert.equal(paper.restoreError.value, 'account read error')
    assert.equal(paper.setInitialBalance(100), false)
    assert.equal(await paper.place(1, 'market', 100), false)
    assert.equal(queries, 0)
    await Promise.all([paper.initialize(), paper.initialize()])
    assert.equal(reads, 2)
    assert.equal(paper.restoreError.value, '')
    let unlock, requests = 0
    const gate = new Promise(resolve => { unlock = resolve })
    journal.withCapital = async (_, run) => { requests++; await gate; return run() }
    const first = paper.place(1, 'market', 100)
    assert.equal(paper.loading.value, true, 'the capital lock is part of the transaction')
    assert.equal(await paper.place(1, 'market', 100), false)
    assert.equal(requests, 1)
    unlock()
    assert.equal(await first, true)
    assert.equal(paper.loading.value, false)
    assert.equal(queries, 1)
    assert.equal(subscriptions, 1)
  } finally { paper.dispose() }
})

test('paper journal restores funding and isolated liquidation price in the same revision', async () => {
  const symbol = { id: 'binance:usdm:BTCUSDT', currency: 'USDT', market: 'usdm', exchange: 'binance', timeframes: ['1m'] }
  let stored
  const store = { snapshot: async () => ({ rows: [], versions: {} }), save: async row => { stored = structuredClone(row); return row } }
  const loader = chartLoader({
    vue, '@/modules/personal/browserPaperStore': { paperStore: store },
    '@/modules/personal/browserDatabase': {}, '@/modules/personal/browserPersistence': { browserStorageError: error => error },
    './locale': { cw: key => key },
  })
  const journal = loader('paperJournal').createPaperJournal()
  await journal.ready
  const account = new ReplayAccount()
  const tracker = journal.track(account, () => ({ symbol, mode: 'paper', sessionId: 'paper:' + symbol.id, timeframe: '1m' }))
  try {
    account.costs = { maker: 0, taker: 0, funding: true }
    account.margin = { mode: 'isolated', leverage: 10, maintenance: 0.005 }
    account.initialBalance = 1000
    account.quote(100, 1000)
    assert.equal(account.place(1, 'market', 100, 2, 1000), true)
    await journal.flush()
    const fee = { time: 2000, rate: 0.001, markPrice: 100 }
    account.applyFunding(fee)
    await journal.flush()
    assert.equal(stored.position.margin.funding, 0.2)
    for (const savedFunding of [0, 0.2]) {
      const restored = new ReplayAccount(), position = structuredClone(stored.position)
      position.margin.funding = savedFunding
      restored.restore({ position, entries: stored.entries, funding: stored.funding, trades: stored.fills,
        price: stored.lastPrice, initialBalance: stored.initialBalance })
      restored.applyFunding(fee)
      assert.equal(restored.position.margin.funding, 0.2)
      assert.equal(restored.liquidationPrice, account.liquidationPrice)
    }
  } finally { tracker.dispose(); journal.dispose() }
})

test('corn contract budgets, partial exits and restored P&L settle in dollars while prices stay in cents',()=>{
  const account=new ReplayAccount();account.pointValue=50;account.initialBalance=50000;account.reset(400)
  const quantity=sizing.quantityForOrder(40000,1,'market',400,400,account.costs,account.margin,1,undefined,50)
  assert.equal(quantity,2);assert.equal(sizing.quantityForAmount(20000,400,1,50),1)
  assert.equal(account.place(1,'market',400,quantity,1),true)
  assert.equal(account.used,40000);assert.equal(account.available,10000)
  account.quote(400.25,2);assert.equal(account.unrealized,25)
  assert.equal(account.close(3,'manual',400.25,1),true)
  assert.equal(account.trades[0].grossProfit,12.5)
  const restored=new ReplayAccount();restored.restore(account.snapshot())
  assert.equal(restored.pointValue,50);assert.equal(restored.unrealized,12.5)
  assert.equal(restored.close(4,'manual',401),true);assert.equal(restored.realized,62.5)
  const legacy={...account.snapshot()};delete legacy.pointValue
  const old=new ReplayAccount();old.pointValue=50;old.restore(legacy);assert.equal(old.pointValue,1)
})

test('futures fees, execution evidence and isolated and cross maintenance use contract notional',()=>{
  const account=new ReplayAccount();account.pointValue=100;account.initialBalance=50000;account.reset(2000)
  account.margin={mode:'isolated',leverage:10,maintenance:.01};account.costs={maker:0,taker:.001,funding:false,spread:.0002}
  assert.equal(account.place(1,'market',2000,1,1),true)
  near(account.position.entryFee,200.02);near(account.used,20002)
  near(account.position.entryExecution.spreadCost,20)
  const {validExecutionFill}=load('executionCosts')
  assert.equal(validExecutionFill(account.position.entryExecution,1,1,2000.2,100),true)
  assert.equal(validExecutionFill(account.position.entryExecution,1,1,2000.2),false)
  const snapshot=account.snapshot(),restored=new ReplayAccount();restored.restore(snapshot)
  near(restored.liquidationPrice,account.liquidationPrice)
  account.quote(2001,2);near(account.unrealized,80)
  assert.equal(account.close(3),true);near(account.trades[0].grossProfit,59.99);near(account.trades[0].exitFee,200.07999)
  const cross=new ReplayAccount();cross.pointValue=50;cross.reset(400);cross.margin={mode:'cross',leverage:10,maintenance:.01}
  assert.equal(cross.place(1,'market',400,2,1),true)
  const {crossMarginPortfolio}=load('paperCapital')
  near(crossMarginPortfolio([cross],100000).maintenance,400)
})
const minute = (time, open = 100, high = 104, low = 98, close = 102) => ({ time, closeTime: time + 60000, open, high, low, close, volume: 2, closed: true })

test('equity replay closes a session-date candle at its actual early close',()=>{
  const time=Date.UTC(2025,10,28),closeTime=time+18*3600000,bounds={time,closeTime}
  const first=aggregateMinute(undefined,minute(time+14.5*3600000),'1d',0,bounds)
  assert.equal(first.time,time);assert.equal(first.closeTime,closeTime);assert.equal(first.closed,false)
  const last=aggregateMinute(first,minute(closeTime-60000,102,108,101,107),'1d',0,bounds)
  assert.equal(last.closed,true);assert.equal(last.closeTime,closeTime);assert.equal(last.volume,4);assert.equal(last.high,108)
  const {freshAlertQuote}=load('quoteFreshness')
  assert.equal(freshAlertQuote({id:'yahoo:stock:AAPL',updated_at:time},time+15*60000),true)
  assert.equal(freshAlertQuote({id:'yahoo:etf:SPY',updated_at:time},time+86400000),false)
})

const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<=Math.max(1,Math.abs(expected))*1e-9,`${actual} != ${expected}`)

test('market price costs apply in both directions, remain separate from fees, and match the executable P&L',()=>{
  const costs={maker:.001,taker:.002,funding:false,spread:.02,slippage:.01,impactDepth:10000},quantity=20
  const impact=quantity*100/(99*10000+quantity*100),buy=101*1.01*(1+impact),sell=99*.99*(1-impact)
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100);account.costs=costs
    assert.equal(account.place(side,'market',100,quantity,1),true)
    near(account.position.price,side===1?buy:sell);assert.equal(account.price,100)
    const expected=(sell-buy)*quantity-(buy+sell)*quantity*.002
    near(account.realized+account.executableUnrealized,expected)
    const preview=account.estimateClose();assert.equal(account.close(2),true)
    near(account.trades[0].profit,expected);near(preview.profit,expected)
    near(account.fees,(buy+sell)*quantity*.002)
    const priceCosts=account.priceCosts
    near(priceCosts.spread+priceCosts.slippage+priceCosts.impact,(buy-sell)*quantity)
    near(account.balance,100000+expected)
    assert.ok(account.trades[0].exitExecution&&account.trades[0].entryExecution)
  }
})

test('limits use executable bid/ask prices, keep their price protection and exclude market impact',()=>{
  const account=new ReplayAccount();account.reset(100);account.costs={maker:.001,taker:.002,funding:false,spread:.02,slippage:.1,impactDepth:1}
  account.place(1,'limit',90,2,0);near(account.reserved,180.18)
  account.quote(90,1);assert.equal(account.position,undefined,'The chart touching a limit does not prove the ask reached it')
  account.quote(89,2);near(account.position.price,89.89)
  assert.equal(account.entries[0].execution.slippageCost,0);assert.equal(account.entries[0].execution.impactCost,0)
  account.setProtection({takeProfit:100},3);account.quote(100.5,4);assert.ok(account.position)
  account.quote(102,5);near(account.trades[0].exit,100.98);near(account.trades[0].exitFee,100.98*2*.001)
  const marketable=new ReplayAccount();marketable.reset(100);marketable.costs=account.costs
  marketable.place(1,'limit',100.5,1,0);assert.equal(marketable.position,undefined)
  assert.equal(marketable.move('entry',103,1),true);near(marketable.position.price,101);near(marketable.entries[0].fee,101*.002)
  assert.equal(marketable.place(-1,'limit',98,1,2),true);near(marketable.trades[0].exit,99)
  assert.equal(marketable.trades[0].exitExecution.slippageCost,0)
})

test('stop triggers and historical touches use bid/ask once before adding slippage and size impact',()=>{
  const {executionFill,executionReference}=load('executionCosts')
  for(const side of [1,-1]){
    const target=side===1?105:95,account=new ReplayAccount();account.reset(100);account.costs={maker:0,taker:0,funding:false,spread:.02,slippage:.01,impactDepth:10000}
    assert.equal(account.place(side,'stop',target,2,0),true)
    account.consume(minute(60000,100,side===1?104:101,side===1?99:95.5,100))
    const expected=executionFill(executionReference(target,side,account.costs),side,2,account.costs)
    near(account.position.price,expected.price);near(account.entries[0].execution.referencePrice,expected.referencePrice)
    assert.ok(account.entries[0].execution.slippageCost>0)
    const gap=new ReplayAccount();gap.reset(100);gap.costs=account.costs;gap.place(side,'stop',target,2,0)
    const opening=side===1?110:90;gap.consume(minute(60000,opening,opening+1,opening-1,opening))
    near(gap.position.price,executionFill(opening,side,2,gap.costs).price)
  }
})

test('amount sizing and reservations include price costs without exceeding cash, isolated or cross budgets',()=>{
  const {quantityForOrder}=sizing,{executionReference}=load('executionCosts')
  for(const mode of ['cash','isolated','cross'])for(const side of [1,-1])for(const kind of ['market','limit','stop']){
    const account=new ReplayAccount();account.initialBalance=1000;account.reset(100)
    account.margin=mode==='cash'?{mode,leverage:1,maintenance:0}:{mode,leverage:10,maintenance:.005}
    account.costs={maker:.001,taker:.002,funding:false,spread:.01,slippage:.005,impactDepth:100000}
    const price=kind==='market'?100:kind==='limit'?(side===1?90:110):(side===1?110:90)
    const quantity=quantityForOrder(1000,side,kind,price,100,account.costs,account.margin,.000001)
    assert.ok(quantity>0);assert.equal(account.place(side,kind,price,quantity,0),true,`${mode}/${side}/${kind}: ${account.lastError}`)
    assert.ok(account.available>=-1e-7)
    if(account.pending){account.quote(executionReference(price,side,account.costs)+side*(kind==='limit'?-1:1)*1e-9,1);assert.ok(account.position,`${mode}/${side}/${kind}: ${account.lastError}`)}
    assert.ok(account.available>=-1e-7,`${mode}/${side}/${kind}: ${account.available}`)
    assert.equal(account.close(2),true)
  }
})

test('price costs move liquidation thresholds and cannot open a book below its closing margin requirement',()=>{
  const {executionFill}=load('executionCosts')
  for(const mode of ['isolated','cross'])for(const side of [1,-1]){
    const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.margin={mode,leverage:10,maintenance:.005}
    account.costs={maker:0,taker:.001,funding:false,spread:.02,slippage:.01,impactDepth:10000}
    assert.equal(account.place(side,'market',100,20,0),true)
    const level=account.liquidationPrice
    assert.ok(Number.isFinite(level)&&level>0)
    account.quote(level,1);assert.equal(account.position,undefined)
    assert.equal(account.trades[0].reason,'liquidation');near(account.trades[0].exit,executionFill(level,-side,20,account.costs).price)
    const invalid=new ReplayAccount();invalid.initialBalance=100;invalid.reset(100);invalid.margin={mode,leverage:100,maintenance:.005};invalid.costs={maker:0,taker:0,funding:false,spread:.04,slippage:.01}
    const quantity=mode==='cross'?20:10
    assert.equal(invalid.place(side,'market',100,quantity,0),false);assert.equal(invalid.position,undefined)
    assert.equal(invalid.lastError,'paperInsufficientMargin')
  }
  const overflow=new ReplayAccount();overflow.reset(100);assert.equal(overflow.place(1,'market',100,Number.MAX_VALUE,0),false)
})

test('scale-ins, partial exits and checkpoint restore preserve execution evidence and allocate it only once',()=>{
  const {readReplayCheckpoint}=load('replaySession'),{validExecutionFill}=load('executionCosts')
  const account=new ReplayAccount();account.reset(100);account.costs={maker:.001,taker:.002,funding:false,spread:.01,slippage:.005,impactDepth:10000}
  account.place(1,'market',100,2,0);account.quote(105,1);account.place(1,'market',105,3,2)
  const original=account.position.entryExecution
  account.close(3,'manual',110,1)
  near(account.trades[0].entryExecution.spreadCost+account.position.entryExecution.spreadCost,original.spreadCost)
  const checkpoint={version:1,symbol:'test',timeframe:'1m',cellId:'one',sessionId:'test',time:3,synchronized:false,speed:1,amount:1000,account:account.snapshot()}
  const checked=readReplayCheckpoint(checkpoint);assert.ok(checked)
  const restored=new ReplayAccount();restored.restore(checked.account);near(restored.position.entryExecution.spreadCost,account.position.entryExecution.spreadCost)
  restored.close(4,'manual',112)
  near(restored.trades.reduce((sum,trade)=>sum+trade.entryExecution.impactCost,0),original.impactCost)
  const total=restored.priceCosts;near(total.impact,original.impactCost+restored.trades.reduce((sum,trade)=>sum+trade.exitExecution.impactCost,0))
  for(const trade of restored.trades){assert.equal(validExecutionFill(trade.entryExecution,trade.quantity,trade.side,trade.entry),true);assert.equal(validExecutionFill(trade.exitExecution,trade.quantity,-trade.side,trade.exit),true)}
  checkpoint.account.entries[0].execution.impactCost+=100
  assert.equal(readReplayCheckpoint(checkpoint),undefined)
})

test('cross liquidation accounts for executable cash collateral while excluding isolated price gains and costs',()=>{
  const {crossMarginPortfolio}=load('paperCapital'),{closingCost}=load('executionCosts')
  const create=(mode,quantity)=>{
    const account=new ReplayAccount();account.initialBalance=1000;account.reset(100)
    account.margin=mode==='cash'?{mode,leverage:1,maintenance:0}:{mode,leverage:10,maintenance:.005}
    account.costs={maker:0,taker:.001,funding:false,spread:.02,slippage:.01,impactDepth:10000}
    assert.equal(account.place(1,'market',100,quantity,0),true)
    return account
  }
  const cross=create('cross',20),cash=create('cash',1),isolated=create('isolated',1),accounts=[cross,cash,isolated]
  cross.marginPortfolio=()=>crossMarginPortfolio(accounts,1000)
  const level=cross.liquidationPrice;isolated.quote(200,1);near(cross.liquidationPrice,level)
  cross.quote(level,2);assert.equal(cross.trades[0].reason,'liquidation')
  const remaining=crossMarginPortfolio(accounts,1000)
  near(remaining.equity-closingCost(1,1,100,cash.costs),level*20*.005)
  assert.ok(cash.position&&isolated.position)
})

test('nonlinear closing liquidity checks both candle extremes, honors nearer profits and rechecks partial stops',()=>{
  const create=(quantity=1,maintenance=.9)=>{
    const account=new ReplayAccount();account.reset(100);account.margin={mode:'isolated',leverage:1,maintenance};account.costs={maker:0,taker:0,funding:false,impactDepth:100}
    assert.equal(account.place(1,'market',100,quantity,0),true)
    return account
  }
  const account=create();near(account.liquidationPrice,1100)
  account.consume(minute(60000,100,1200,99,100))
  assert.equal(account.trades[0].reason,'liquidation');near(account.trades[0].exitExecution.referencePrice,1100);near(account.trades[0].exit,990)
  const nearTarget=create();nearTarget.setProtection({takeProfit:1000},1);nearTarget.consume(minute(60000,100,1200,99,100))
  assert.equal(nearTarget.trades[0].reason,'tp');near(nearTarget.trades[0].exit,1000)
  const lateTarget=create();lateTarget.setProtection({takeProfit:1150},1);lateTarget.consume(minute(60000,100,1200,99,100))
  assert.equal(lateTarget.trades[0].reason,'liquidation');near(lateTarget.trades[0].exitExecution.referencePrice,1100)
  const partial=create(2);partial.addExit(90,1,1);partial.consume(minute(60000,100,600,80,100))
  assert.equal(partial.trades.length,1);assert.equal(partial.trades[0].reason,'sl');assert.equal(partial.position.quantity,1)
  const unbounded=create(1,0);assert.equal(unbounded.liquidationPrice,undefined)
})

test('isolated leverage reserves collateral, keeps nominal fees, and restores partial books',()=>{
  const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.margin={mode:'isolated',leverage:10,maintenance:.005};account.costs={maker:.001,taker:.002,funding:false}
  assert.equal(account.place(1,'market',100,20,1),true)
  assert.equal(account.used,200);assert.equal(account.balance,996)
  account.place(1,'limit',90,2,2);assert.ok(Math.abs(account.reserved-18.18)<1e-10)
  account.cancelAll(3);account.close(4,'manual',110,5)
  assert.equal(account.position.quantity,15);assert.equal(account.used,150)
  const restored=new ReplayAccount();restored.restore(account.snapshot())
  assert.equal(restored.used,150);assert.equal(restored.balance,account.balance);assert.equal(restored.liquidationPrice,account.liquidationPrice)
  restored.close(5,'manual',105);assert.equal(restored.used,0);assert.equal(restored.trades.length,2)
})

test('long and short liquidations use maintenance and close fees, preserve better stops, and fill opening gaps',()=>{
  for(const side of [1,-1]){
    const make=()=>{const account=new ReplayAccount();account.reset(100);account.margin={mode:'isolated',leverage:10,maintenance:.005};account.costs={maker:0,taker:.001,funding:false};account.place(side,'market',100,2,0);return account}
    const account=make(),liquidation=account.liquidationPrice
    account.consume(minute(60000,100,side===-1?120:102,side===1?80:98,100))
    assert.equal(account.trades[0].reason,'liquidation');assert.ok(Math.abs(account.trades[0].exit-liquidation)<1e-9)
    const safe=make();safe.setProtection({stopLoss:side===1?95:105},1)
    safe.consume(minute(60000,100,120,80,100));assert.equal(safe.trades[0].reason,'sl')
    const gap=make(),opening=side===1?75:130;gap.consume(minute(60000,opening,opening+1,opening-1,opening))
    assert.equal(gap.trades[0].reason,'liquidation');assert.equal(gap.trades[0].exit,opening)
  }
})

test('liquidation wins ambiguous targets, supports partial stops, and cancels scale-ins',()=>{
  const make=()=>{const account=new ReplayAccount();account.reset(100);account.margin={mode:'isolated',leverage:10,maintenance:.005};account.place(1,'market',100,2,0);return account}
  const account=make();account.setProtection({takeProfit:110},1);account.place(1,'limit',70,1,2)
  account.consume(minute(60000,100,115,85,105))
  assert.equal(account.trades[0].reason,'liquidation');assert.equal(account.pendingOrders.length,0);assert.equal(account.position,undefined)
  const partial=make();partial.addExit(95,1,1);partial.consume(minute(60000,100,105,85,100))
  assert.deepEqual(partial.trades.map(trade=>[trade.reason,trade.quantity]),[['sl',1],['liquidation',1]])
})

test('late funding only reduces the collateral of exposure retained after intervening exits and additions',()=>{
  const account=new ReplayAccount();account.reset(100);account.margin={mode:'isolated',leverage:10,maintenance:.005};account.costs={maker:0,taker:0,funding:true}
  account.place(1,'market',100,2,10);account.close(30,'manual',100,1);account.place(1,'market',100,1,40)
  account.applyFunding({time:20,rate:.01,markPrice:100})
  assert.equal(account.position.margin.funding,1);assert.equal(account.funding[0].payment,2)
  assert.equal(account.used,19);assert.equal(account.equity,account.available+account.marginEquity)
  const before=account.liquidationPrice;account.applyFunding({time:20,rate:.01,markPrice:100});assert.equal(account.liquidationPrice,before)
  const restored=new ReplayAccount();restored.restore(account.snapshot());assert.equal(restored.position.margin.funding,1)
  restored.quote(90,50);assert.equal(restored.trades.at(-1).reason,'liquidation')
})

test('cross margin uses remaining account equity and current market value rather than isolated collateral',()=>{
  const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.margin={mode:'cross',leverage:10,maintenance:.005}
  account.place(1,'market',100,20,0);account.quote(70,1)
  assert.equal(account.used,140);assert.equal(account.equity,400);assert.equal(account.available,260);assert.equal(account.position.quantity,20)
  assert.ok(Math.abs(account.liquidationPrice-1000/19.9)<1e-9)
  const restored=new ReplayAccount();restored.restore(account.snapshot());restored.quote(50,2)
  assert.equal(restored.trades[0].reason,'liquidation');assert.equal(restored.trades[0].exit,50)
})

test('cross fills cannot borrow the closing profit of an unrevealed candle',()=>{
  const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.margin={mode:'cross',leverage:10,maintenance:.005}
  account.place(1,'market',100,90,0);assert.equal(account.place(1,'limit',90,1,1),true)
  account.consume(minute(60000,100,111,90,110))
  assert.equal(account.position.quantity,90);assert.equal(account.pendingOrders.length,0);assert.equal(account.lastError,'paperInsufficientFunds')
})

test('fees reserve cash, charge both sides and survive a partial-close restore without double charging',()=>{
  const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.costs={maker:.001,taker:.002,funding:false}
  assert.equal(account.place(1,'market',100,2,0),true)
  assert.ok(Math.abs(account.balance-999.6)<1e-10)
  account.place(1,'limit',90,1,1);assert.ok(Math.abs(account.reserved-90.09)<1e-10);account.cancelAll(2)
  account.close(3,'manual',110,1)
  assert.ok(Math.abs(account.trades[0].profit-9.58)<1e-10)
  assert.ok(Math.abs(account.balance-1009.38)<1e-10)
  const restored=new ReplayAccount();restored.initialBalance=1000
  restored.restore(JSON.parse(JSON.stringify({pendingOrders:account.pendingOrders,position:account.position,entries:account.entries,entryLedger:account.entryLedger,trades:account.trades,price:110,funding:account.funding})))
  assert.equal(restored.balance,account.balance);restored.close(4,'tp',120,1,true)
  assert.ok(Math.abs(restored.balance-1029.26)<1e-10);assert.ok(Math.abs(restored.fees-.74)<1e-10)
  const poor=new ReplayAccount();poor.initialBalance=100;poor.costs={maker:0,taker:.01,funding:false};poor.reset(100)
  assert.equal(poor.place(1,'market',100,1,0),false);assert.equal(poor.trades.length,0)
})

test('late funding settles the original long or short book once using settlement-time exposure',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100);account.costs={maker:0,taker:0,funding:true}
    account.place(side,'market',100,2,10);const oldBook=account.position.bookId
    account.close(30,'manual',100,1);account.close(50,'manual',100,1)
    account.place(side,'market',100,4,60)
    account.applyFunding({time:40,rate:.001,markPrice:120});account.applyFunding({time:40,rate:.001,markPrice:120})
    assert.equal(account.funding.length,1);assert.equal(account.funding[0].bookId,oldBook)
    assert.equal(account.funding[0].quantity,1);assert.equal(account.funding[0].payment,.12*side)
    assert.equal(account.balance,account.initialBalance-.12*side)
    account.applyFunding({time:60,rate:.001,markPrice:120});assert.equal(account.funding.length,1,'a newly opened book at settlement time has no prior exposure')
    account.applyFunding({time:70,rate:-.001,markPrice:120});assert.equal(account.funding.length,2)
    assert.equal(account.funding[1].payment,-.48*side)
  }
})

test('restoring a legacy zero-fee position does not charge new rates during additions or its final exit',()=>{
  const account=new ReplayAccount();account.costs={maker:.001,taker:.002,funding:true}
  account.restore({price:100,trades:[],entries:[{orderId:'legacy',side:1,kind:'market',price:100,quantity:1,time:1}],
    position:{side:1,price:100,quantity:1,enteredAt:1,exits:[]}})
  assert.deepEqual(account.costs,{maker:0,taker:0,funding:false})
  account.place(1,'market',100,1,2);account.close(3,'manual',110)
  assert.equal(account.balance,account.initialBalance+20);assert.equal(account.fees,0)
})

test('funding history follows every page and refuses a page that does not advance',async()=>{
  const info={id:'binance:usdm:BTCUSDT'},calls=[]
  const {loadFundingHistory}=load('fundingHistory',{'./api':{chartApi:{funding:async(_id,start)=>{
    calls.push(start);return start===10?{items:[{time:11,rate:.001,markPrice:100}],next_start:12}:{items:[{time:20,rate:-.001,markPrice:101}],next_start:null}
  }}}})
  assert.deepEqual((await loadFundingHistory(info,10,20)).map(row=>row.time),[11,20]);assert.deepEqual(calls,[10,12])
  const broken=load('fundingHistory',{'./api':{chartApi:{funding:async()=>({items:[],next_start:10})}}})
  await assert.rejects(()=>broken.loadFundingHistory(info,10,20),/advance/)
})

test('index hour aggregation keeps the half-hour boundary used by native history', () => {
  const start=Date.UTC(2026,10,25,14,30), offset=30*60000
  assert.equal(periodStart(start+10*60000,'1h',offset),start)
  assert.equal(periodEnd(start+10*60000,'1h',offset),start+3600000)
  const current=aggregateMinute(undefined,minute(start+10*60000),'1h',offset)
  assert.equal(current.time,start)
  assert.equal(current.closeTime,start+3600000)
  assert.equal(current.closed,false)
})

test('quantity sizing uses plain decimals and rounds percentages down to the contract step', () => {
  assert.equal(formatQuantity(1e-8), '0.00000001')
  assert.equal(formatQuantity(1.25e-7), '0.000000125')
  assert.equal(formatQuantity(1e21), '1000000000000000000000')
  assert.equal(formatQuantity(NaN), '')
  assert.equal(quantityAtPercent(1, 25, 0.001), 0.25)
  assert.equal(quantityAtPercent(0.03, 50, 0.01), 0.01)
  assert.equal(quantityAtPercent(1.23, 50, 0.25), 0.5)
  assert.equal(quantityAtPercent(3e-8, 50, 1e-8), 1e-8)
  assert.equal(quantityAtPercent(0.03, 100, 0.01), 0.03)
  assert.equal(quantityAtPercent(0.03, 0, 0.01), 0)
  assert.equal(quantityPercent(0.25, 1), 25)
  assert.equal(quantityPercent(NaN, 1), 0)
})

test('quote amounts convert at the requested price without exceeding the budget or losing decimal steps', () => {
  assert.equal(quantityForAmount(1000, 60000, 0.00001), 0.01666)
  assert.equal(quantityForAmount(0.3, 0.1, 0.1), 3)
  assert.equal(quantityForAmount(12.5, 4, 0.25), 3)
  assert.equal(quantityForAmount(1, 60000, 0.0001), 0)
  assert.equal(quantityForAmount(NaN, 100), 0)
  assert.equal(quantityForAmount(100, 0), 0)
  for (const [amount, price, step] of [[1000,67366.11,0.00001],[100,102,0.001],[500,1800.25,0.0001]]) {
    const size=quantityForAmount(amount,price,step)
    assert.ok(size*price<=amount+Number.EPSILON*amount)
    assert.ok((size+step)*price>amount)
  }
})

test('candle pacing schedules one bar per second at 1x and preserves the waiting fraction across pause and speed changes', () => {
  const clock = new ReplayPacer()
  clock.reset(0);clock.play(0)
  assert.equal(clock.delay(0),1000);assert.equal(clock.delay(500),500)
  clock.setSpeed(2,500);assert.equal(clock.delay(500),250)
  clock.pause(625);assert.equal(clock.delay(999999),125)
  clock.play(1000000);assert.equal(clock.delay(1000125),0)
  clock.reset(1000125);assert.equal(clock.delay(1000125),500)
  assert.equal(clock.delay(9000000),0)
  clock.reset(9000000);assert.equal(clock.delay(9000000),500)
})

test('forming five-minute candle uses only consumed minutes and closes on the fifth update', () => {
  let candle
  for (let i = 0; i < 5; i++) {
    candle = aggregateMinute(candle, minute(i * 60000, 100, 104 + i, 98 - i, 102 + i), '5m')
    assert.equal(candle.high, 104 + i)
    assert.equal(candle.low, 98 - i)
    assert.equal(candle.close, 102 + i)
    assert.equal(candle.volume, (i + 1) * 2)
    assert.equal(candle.closed, i === 4)
  }
  const next = aggregateMinute(candle, minute(300000, 110, 111, 109, 110), '5m')
  assert.equal(next.open, 110); assert.equal(next.volume, 2); assert.equal(next.closed, false)
  assert.equal(periodStart(Date.UTC(2024, 1, 19), '1w'), Date.UTC(2024, 1, 19))
  assert.equal(periodEnd(Date.UTC(2024, 1, 15), '1M'), Date.UTC(2024, 2, 1))
})

test('date selection follows the chart timezone rather than the computer timezone', () => {
  assert.equal(replayDateTime('2026-11-20T12:00','Asia/Shanghai'), Date.UTC(2026,10,20,4))
  assert.equal(replayDateTime('2026-11-20T12:00','America/New_York'), Date.UTC(2026,10,20,17))
  assert.equal(replayDateInput(Date.UTC(2026,6,20,16),'America/New_York'),'2026-07-20T12:00')
  assert.ok(Number.isNaN(replayDateTime('2026-03-08T02:30','America/New_York')))
  assert.equal(replayDateTime('2026-11-20T12:00:17','Asia/Shanghai'),Date.UTC(2026,10,20,4,0,17))
  assert.equal(replayDateInput(Date.UTC(2026,10,20,4,0,17),'Asia/Shanghai',true),'2026-11-20T12:00:17')
})

test('chart orders can be moved before entry; TP/SL can be repeatedly moved without moving the filled entry', () => {
  const account = new ReplayAccount(); account.reset(100)
  account.prepare(1, 'limit', 95, 2, 0)
  assert.equal(account.move('entry', 96, 0), true)
  const tp=account.addExit(110,0),sl=account.addExit(90,0); account.submit(0)
  account.consume(minute(0, 100, 103, 94, 101))
  assert.equal(account.position.price, 96)
  assert.equal(account.move('entry', 97, 60000), false)
  assert.equal(account.move(sl, 98, 60000), true)
  assert.equal(account.move(sl, 99, 60000), true)
  assert.equal(account.move(tp, 112, 60000), true)
  assert.equal(account.move(tp, 90, 60000), false)
  account.consume(minute(60000, 101, 108, 98, 105))
  assert.equal(account.trades[0].exit, 99)
  assert.equal(account.realized, 6)
  assert.equal(account.position, undefined)
})

test('one-click orders scale into the net position or enter the pending book without leaving a draft',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100)
    assert.equal(account.place(side,'market',100,2,0),true)
    assert.equal(account.draft,undefined);assert.equal(account.pending,undefined);assert.equal(account.position.quantity,2)
    const position=account.position
    assert.equal(account.place(side,'market',100,3,0),true);assert.equal(account.position,position);assert.equal(position.quantity,5)
    account.close(1000)
    assert.equal(account.place(side,'limit',100-side*5,3,1000),true)
    assert.equal(account.draft,undefined);assert.equal(account.position,undefined);assert.equal(account.pending.quantity,3)
    assert.equal(account.move('entry',100-side*6,1000),true)
    account.cancel('entry')
    assert.equal(account.place(side,'market',100,0,1000),false)
    account.price=0;assert.equal(account.place(side,'market',100,1,1000),false)
    assert.equal(account.draft,undefined);assert.equal(account.pending,undefined);assert.equal(account.position,undefined)
  }
})

test('long/short P&L, bracket cancellation, gaps and same-minute ambiguity are deterministic', () => {
  const account = new ReplayAccount(); account.reset(100)
  account.prepare(-1, 'market', 100, 3, 0); account.addExit(90,0); account.addExit(105,0); account.submit(0)
  account.consume(minute(0, 100, 106, 89, 95))
  assert.equal(account.trades[0].reason, 'sl'); assert.equal(account.realized, -15)
  assert.equal(account.position, undefined)
  account.prepare(1, 'market', 95, 2, 60000); account.addExit(90,60000); account.submit(60000)
  account.consume(minute(60000, 85, 88, 83, 87))
  assert.equal(account.trades[1].exit, 85); assert.equal(account.realized, -35)
  account.prepare(-1, 'limit', 110, 1, 120000); account.submit(120000); account.cancel('entry')
  account.consume(minute(120000, 120, 125, 115, 122)); assert.equal(account.position, undefined)
})

test('a stop moved in the middle of a minute cannot use that minute’s earlier wick', () => {
  const account = new ReplayAccount(); account.reset(100)
  account.prepare(1, 'market', 100, 1, 0); const sl=account.addExit(90,0); account.submit(0)
  account.move(sl, 99, 30000)
  account.consume(minute(0, 100, 105, 95, 103))
  assert.ok(account.position)
  account.consume(minute(60000, 103, 104, 98, 102))
  assert.equal(account.trades[0].exit, 99)
})

test('a limit created mid-minute cannot reuse the earlier wick to stop a new position', () => {
  const account=new ReplayAccount();account.reset(100)
  account.prepare(1,'limit',95,1,30000);account.addExit(91,30000);account.submit(30000)
  account.consume(minute(0,100,104,89,94))
  assert.equal(account.position.price,94)
  assert.equal(account.trades.length,0)
  account.consume(minute(60000,94,96,90,93))
  assert.equal(account.trades[0].exit,91)
})

test('a marketable limit immediately executes a protective stop already crossed at the fill price',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100)
    account.prepare(side,'limit',100-side*10,2,0)
    account.addExit(100-side*15,0)
    account.quote(100-side*20,1000)
    assert.equal(account.submit(2000),true)
    assert.equal(account.position,undefined,JSON.stringify({side}))
    assert.equal(account.pending,undefined)
    assert.equal(account.trades.length,1)
    assert.equal(account.trades[0].reason,'sl')
    assert.equal(account.trades[0].entry,100-side*20)
    assert.equal(account.trades[0].exit,100-side*20)
    assert.equal(account.realized,0)
  }
})

test('a limit filled at the candle open can take profit later in that same candle',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100)
    account.prepare(side,'limit',100-side*5,2,0);account.addExit(100+side*10,0);account.submit(0)
    const open=100-side*10,close=open+side
    account.consume(minute(60000,open,115,85,close))
    assert.equal(account.position,undefined,JSON.stringify({side}))
    assert.equal(account.trades.length,1)
    assert.equal(account.trades[0].entry,open)
    assert.equal(account.trades[0].exit,100+side*10)
    assert.equal(account.trades[0].reason,'tp')
  }
})

test('an intrabar entry does not reuse an earlier possible profit wick, while an opening entry handles partial profit and stop priority',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100)
    account.prepare(side,'limit',100-side*5,2,0);account.addExit(100+side*10,0);account.submit(0)
    account.consume(minute(60000,100,115,85,100-side*4))
    assert.ok(account.position,'the profit wick may have preceded an intrabar entry')
    account.consume(minute(120000,100-side*4,115,85,100-side*4))
    assert.equal(account.trades[0].exit,100+side*10)
    account.reset(100);account.prepare(side,'limit',100-side*5,2,0)
    account.addExit(100+side*10,0,.5);account.addExit(100+side*12,0,.5);account.addExit(100-side*20,0);account.submit(0)
    account.consume(minute(60000,100-side*10,115,85,100-side*9))
    assert.equal(account.position.quantity,1)
    assert.deepEqual(account.trades.map(fill=>fill.quantity),[.5,.5])
    account.reset(100);account.prepare(side,'limit',100-side*5,2,0)
    account.addExit(100+side*10,0);account.addExit(100-side*20,0);account.submit(0)
    account.consume(minute(60000,100-side*10,125,75,100))
    assert.equal(account.trades[0].reason,'sl','unknown OHLC ordering still uses stop first')
  }
})

test('buy and sell limits fill at equality or a better price on submission, amendment and new observations',()=>{
  for(const side of [1,-1])for(const better of [0,2])for(const path of ['submit','amend','quote','candle']){
    const account=new ReplayAccount(),price=60756.7,market=price-side*better
    account.initialBalance=200000
    if(path==='submit'){account.reset(market);assert.equal(account.place(side,'limit',price,2,0),true)}
    else if(path==='amend'){
      account.reset(market);assert.equal(account.place(side,'limit',market-side*10,2,0),true)
      assert.equal(account.move('entry',price,1000),true)
    }else{
      account.reset(price+side*10);assert.equal(account.place(side,'limit',price,2,0),true)
      account.quote(price+side*.01,1000);assert.ok(account.pending)
      if(path==='quote')account.quote(market,2000)
      else account.consume(minute(60000,market,market+1,market-1,market))
    }
    assert.equal(account.pending,undefined,JSON.stringify({side,better,path}))
    assert.equal(account.position.price,market,JSON.stringify({side,better,path}))
    assert.equal(account.position.quantity,2)
  }
})

test('long and short full or partial exits execute on equality, gap quotes, candle wicks and opening gaps',()=>{
  for(const side of [1,-1])for(const kind of ['tp','sl'])for(const partial of [false,true])for(const path of ['equal','quote-gap','wick','open-gap']){
    const account=new ReplayAccount();account.reset(100);account.place(side,'market',100,2,0)
    const direction=side*(kind==='tp'?1:-1),price=100+direction*10
    account.addExit(price,0,partial?.5:undefined)
    account.quote(price-direction*.01,1000);assert.equal(account.trades.length,0)
    const expected=price+(path==='quote-gap'||path==='open-gap'?direction*2:0)
    if(path==='equal'||path==='quote-gap')account.quote(expected,2000)
    else if(path==='wick')account.consume(minute(60000,100,Math.max(100,price),Math.min(100,price),100))
    else account.consume(minute(60000,expected,expected+1,expected-1,expected))
    const label=JSON.stringify({side,kind,partial,path})
    assert.equal(account.trades.length,1,label);assert.equal(account.trades[0].reason,kind,label)
    assert.equal(account.trades[0].exit,expected,label);assert.equal(account.trades[0].quantity,partial?.5:2,label)
    assert.equal(account.position?.quantity,partial?1.5:undefined,label)
  }
})

test('new exit direction follows current price; profitable long and short stops can cross entry',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100);account.prepare(side,'market',100,2,0);account.submit(0)
    const stop=account.addExit(100-side*10,0)
    account.consume(minute(0,100,side===1?122:101,side===1?99:78,100+side*20))
    assert.equal(account.move(stop,100+side*10,60000),true)
    assert.equal(account.move(stop,100+side*15,60000),true)
    assert.equal(account.position.exits.find(exit=>exit.target===stop).kind,'sl')
    const newStop=account.addExit(100+side*12,60000,0.5),target=account.addExit(100+side*30,60000,1)
    assert.equal(account.position.exits.find(exit=>exit.target===newStop).kind,'sl')
    assert.equal(account.position.exits.find(exit=>exit.target===target).kind,'tp')
    assert.equal(account.move(stop,100+side*21,60000),false)
    assert.equal(account.position.exits.find(exit=>exit.target===stop).price,100+side*15)
    assert.equal(account.addExit(account.price,60000),undefined)
  }
})

test('dragging ordinary protection needs no quantity and updates the existing whole-position level',()=>{
  const account=new ReplayAccount();account.reset(100);account.prepare(1,'market',100,4,0);account.submit(0)
  const stop=account.addExit(95,0),profit=account.addExit(110,0)
  const partial=account.addExit(108,0,1)
  assert.equal(account.addExit(94,1000),stop)
  assert.equal(account.addExit(112,1000),profit)
  assert.equal(account.position.exits.length,3)
  assert.equal(account.position.exits.find(exit=>exit.target===stop).quantity,undefined)
  assert.equal(account.position.exits.find(exit=>exit.target===partial).quantity,1)
  account.consume(minute(60000,100,109,99,108))
  assert.equal(account.position.quantity,3)
  assert.equal(account.position.exits.find(exit=>exit.target===stop).quantity,undefined)
  assert.equal(account.position.exits.find(exit=>exit.target===profit).quantity,undefined)
})

test('multiple partial take profits retain the remaining position and full stop protection',()=>{
  const account=new ReplayAccount();account.reset(100);account.prepare(1,'market',100,10,0)
  account.addExit(120,0,3);account.addExit(110,0,2);const stop=account.addExit(95,0);account.submit(0)
  account.consume(minute(0,101,112,100,111))
  assert.equal(account.position.quantity,8);assert.equal(account.realized,20)
  assert.equal(account.position.exits.length,2);assert.equal(account.position.exits.find(exit=>exit.target===stop).quantity,undefined)
  account.consume(minute(60000,111,121,109,120))
  assert.equal(account.position.quantity,5);assert.equal(account.realized,80)
  assert.equal(account.move(stop,112,120000),true)
  account.consume(minute(120000,120,121,110,113))
  assert.equal(account.position,undefined);assert.equal(account.realized,140)
  assert.deepEqual(account.trades.map(trade=>[trade.quantity,trade.reason]),[[2,'tp'],[3,'tp'],[5,'sl']])
})

test('partial stops preserve other exits; exit quantities never exceed the remaining position',()=>{
  const account=new ReplayAccount();account.reset(100);account.prepare(-1,'market',100,5,0)
  account.addExit(105,0,2);const farther=account.addExit(110,0,5);const target=account.addExit(90,0);account.submit(0)
  account.consume(minute(0,100,106,99,104))
  assert.equal(account.position.quantity,3);assert.equal(account.realized,-10)
  assert.equal(account.position.exits.find(exit=>exit.target===farther).quantity,3)
  assert.equal(account.position.exits.find(exit=>exit.target===target).quantity,undefined)
  account.consume(minute(60000,104,105,89,91))
  assert.equal(account.position,undefined);assert.equal(account.realized,20)
  assert.deepEqual(account.trades.map(trade=>trade.quantity),[2,3])
})

test('same-minute partial fills use nearest levels first, stop first on ambiguity, and gap prices',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.reset(100);account.prepare(side,'market',100,4,0)
    account.addExit(100-side*10,0,1);account.addExit(100-side*5,0,1)
    account.addExit(100+side*20,0);account.addExit(100+side*10,0,1);account.submit(0)
    account.consume(minute(0,100,125,75,100))
    assert.deepEqual(account.trades.map(trade=>[trade.exit,trade.quantity,trade.reason]),[[100-side*5,1,'sl'],[100-side*10,1,'sl'],[100+side*10,1,'tp'],[100+side*20,1,'tp']])
    assert.equal(account.realized,15);assert.equal(account.position,undefined)
    account.prepare(side,'market',100,3,60000);account.addExit(100+side*10,60000,1);account.addExit(100+side*20,60000);account.submit(60000)
    const opening=100+side*25
    account.consume(minute(60000,opening,opening+1,opening-1,opening))
    assert.equal(account.trades.at(-1).exit,opening);assert.equal(account.trades.at(-2).exit,opening)
    assert.equal(account.position,undefined)
  }
})

test('partial exit edits are atomic and cannot retrospectively use an earlier wick',()=>{
  const account=new ReplayAccount();account.reset(100);account.prepare(1,'market',100,2,0);account.submit(0)
  const target=account.addExit(110,0,1)
  assert.equal(account.updateExit(target,115,3,1000),false)
  assert.equal(account.updateExit(target,95,1,1000),false)
  assert.deepEqual(account.position.exits[0],{target,kind:'tp',price:110,quantity:1,since:0})
  assert.equal(account.updateExit(target,108,0.5,30000),true)
  account.consume(minute(0,100,112,99,105))
  assert.equal(account.trades.length,0)
  account.consume(minute(60000,105,109,104,108))
  assert.equal(account.trades[0].quantity,0.5);assert.equal(account.position.quantity,1.5)
  const stop=account.addExit(104,120000,1)
  assert.equal(account.updateExit(stop,104,1.5,150000),true)
  account.consume(minute(120000,108,110,103,106));assert.equal(account.trades.length,1)
  account.consume(minute(180000,106,107,103,105));assert.equal(account.position,undefined)
})

test('scaling after partial exits uses remaining weighted cost and preserves full protection',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.initialBalance=10000;account.reset(100)
    assert.equal(account.place(side,'market',100,10,0),true)
    account.setProtection({takeProfit:100+side*50,stopLoss:side===1?50:200},0)
    account.quote(120,1);assert.equal(account.place(side,'market',120,5,1),true)
    assert.equal(account.position.quantity,15);assert.ok(Math.abs(account.position.price-1600/15)<1e-10)
    assert.equal(account.used,1600);assert.equal(account.available,8400)
    account.quote(130,2);account.close(2,'manual',130,5)
    assert.ok(Math.abs(account.realized-(130-1600/15)*5*side)<1e-10)
    account.quote(110,3);assert.equal(account.place(side,'market',110,5,3),true)
    assert.ok(Math.abs(account.position.price-(1600/15*10+550)/15)<1e-10)
    assert.equal(account.position.quantity,15);assert.equal(account.entries.length,3)
    assert.ok(account.position.exits.every(exit=>exit.quantity===undefined))
    account.close(4);assert.equal(account.position,undefined)
    assert.equal(account.trades.reduce((sum,fill)=>sum+fill.quantity,0),20)
    assert.ok(Math.abs(account.available-account.balance)<1e-10)
  }
})

test('multiple limits and a stop reserve cash, amend independently and merge into one position',()=>{
  const account=new ReplayAccount();account.initialBalance=1000;account.reset(100)
  assert.equal(account.place(1,'limit',90,2,0),true)
  assert.equal(account.place(1,'limit',80,3,0),true)
  assert.equal(account.place(1,'stop',110,1,0),true)
  assert.equal(account.pendingOrders.length,3);assert.equal(account.reserved,530);assert.equal(account.available,470)
  account.quote(90,1);assert.equal(account.position.quantity,2);assert.equal(account.reserved,350)
  const second=account.pending.id
  assert.equal(account.move(`order:${second}`,85,2),true)
  assert.equal(account.reserved,365);assert.equal(account.available,455)
  account.quote(85,3);assert.equal(account.position.quantity,5);assert.equal(account.position.price,87)
  account.quote(112,4);assert.equal(account.position.quantity,6);assert.equal(account.used,547)
  assert.equal(account.available,453);assert.equal(account.reserved,0)
  assert.deepEqual(account.entries.map(entry=>entry.kind),['limit','limit','stop'])
  account.close(5);assert.equal(account.available,1125)
})

test('stops trigger in either direction, respect equality, gaps and the creation time',()=>{
  for(const side of [1,-1])for(const path of ['equal','quote-gap','bar-gap','mid-minute']){
    const account=new ReplayAccount();account.reset(100)
    assert.equal(account.place(side,'stop',100-side*5,1,0),false)
    assert.equal(account.place(side,'stop',100+side*5,1,path==='mid-minute'?30000:0),true)
    if(path==='mid-minute'){
      account.consume(minute(0,100,110,90,100));assert.equal(account.position,undefined)
      account.consume(minute(60000,100,110,90,100));assert.equal(account.position.price,100+side*5)
    }else if(path==='bar-gap'){
      const open=100+side*8;account.consume(minute(60000,open,open+1,open-1,open));assert.equal(account.position.price,open)
    }else{
      const quote=100+side*(path==='equal'?5:8);account.quote(quote,60000);assert.equal(account.position.price,quote)
    }
    assert.equal(account.pendingOrders.length,0);assert.equal(account.entries[0].kind,'stop')
  }
})

test('insufficient funds reject entries and release a stop reservation after an unaffordable gap',()=>{
  const changes=[],account=new ReplayAccount();account.initialBalance=100;account.reset(100);account.onChange=change=>changes.push(change)
  assert.equal(account.place(1,'market',100,2,0),false);assert.equal(account.lastError,'paperInsufficientFunds')
  assert.equal(account.place(1,'stop',110,.9,0),true);assert.equal(account.reserved,99)
  account.quote(120,1000)
  assert.equal(account.position,undefined);assert.equal(account.pending,undefined);assert.equal(account.available,100)
  assert.equal(account.entries.length,0);assert.equal(changes.at(-1).type,'rejected')
})

test('opposite market, limit and stop orders reduce exposure without reversing or borrowing',()=>{
  for(const side of [1,-1]){
    const account=new ReplayAccount();account.initialBalance=1000;account.reset(100);account.place(side,'market',100,2,0)
    assert.equal(account.place(-side,'limit',100+side*10,.5,1),true)
    assert.equal(account.place(-side,'stop',100-side*5,.5,1),true)
    assert.deepEqual(account.position.exits.map(exit=>exit.kind),['tp','sl'])
    assert.equal(account.reserved,0);account.quote(100-side*5,2)
    assert.equal(account.position.quantity,1.5);assert.equal(account.trades[0].reason,'sl')
    account.place(-side,'market',account.price,10,3)
    assert.equal(account.position,undefined);assert.equal(account.entries.length,1)
    assert.equal(account.trades.reduce((sum,fill)=>sum+fill.quantity,0),2)
  }
})

test('an opening stop closes existing exposure and cancels unfilled additions before the candle wick',()=>{
  const account=new ReplayAccount();account.reset(100);account.place(1,'market',100,1,0)
  account.addExit(95,0);account.place(1,'limit',90,1,0)
  account.consume(minute(60000,80,100,75,90))
  assert.equal(account.position,undefined);assert.equal(account.pending,undefined);assert.equal(account.entries.length,1)
  assert.equal(account.trades.length,1);assert.equal(account.trades[0].exit,80)
})

function paperFixture(quote,options={}){
  const btc={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',timeframes:['1m','5m'],metadata:{mintick:0.01}},eth={...btc,id:'binance:spot:ETHUSDT',symbol:'ETHUSDT'}
  const symbolId=vue.ref(btc.id),timeframe=vue.ref('5m'),subscriptions=new Map(),unsubscribed=[]
  const cell={},workspace=vue.shallowRef({active:cell})
  const {createWorkspacePaper}=load('workspacePaper',{'./replayModel':model,'./replayQuantity':sizing,'./locale':{cw:key=>key},'./api':{chartApi:{quotes:async ids=>(await (quote??(async keys=>[{id:keys[0],price:100}]))(ids)).map(row=>({...row,updated_at:row.updated_at??Date.now()}))}}})
  const paper=createWorkspacePaper({workspace,symbols:vue.ref([btc,eth]),symbolId,timeframe,subscribe:(id,tf,callback)=>{subscriptions.set(id,{tf,callback});return()=>{subscriptions.delete(id);unsubscribed.push(id)}},...options})
  return{paper,btc,eth,symbolId,timeframe,workspace,subscriptions,unsubscribed}
}

test('healthy cross collateral keeps a working addition across unchanged quotes',async()=>{
  const previous=globalThis.localStorage,storage=new Map()
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  const {paper,btc,subscriptions}=paperFixture()
  try{
    paper.setInitialBalance(10000);paper.setMargin({mode:'cross',leverage:10,maintenance:.005})
    paper.amount.value=100
    assert.equal(await paper.place(1,'market',100),true)
    assert.equal(await paper.place(1,'limit',90),true)
    subscriptions.get(btc.id).callback({price:100,observedAt:Date.now()})
    assert.equal(paper.account.pendingOrders.length,1)
    assert.ok(paper.account.position)
  }finally{paper.dispose();globalThis.localStorage=previous}
})

test('live cross collateral is shared across symbols, closes fresh losing books first, and excludes isolated profit',async()=>{
  const previous=globalThis.localStorage,storage=new Map()
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  const state=paperFixture(),{paper,btc,eth,symbolId,subscriptions}=state
  try{
    paper.setInitialBalance(1000);assert.equal(paper.setMargin({mode:'cross',leverage:10,maintenance:.005}),true)
    paper.amount.value=500;await paper.place(1,'market',100);const first=paper.account
    symbolId.value=eth.id;paper.setMargin({mode:'cross',leverage:10,maintenance:.005});await paper.place(1,'market',100);const second=paper.account
    subscriptions.get(btc.id).callback({price:80,observedAt:Date.now()})
    await vue.nextTick()
    assert.equal(first.position,undefined);assert.equal(second.position,undefined)
    assert.equal(first.trades[0].reason,'liquidation');assert.equal(second.trades[0].reason,'liquidation');assert.equal(paper.capital.value.balance,0)
  }finally{paper.dispose();globalThis.localStorage=previous}
  const storage2=new Map();globalThis.localStorage={getItem:key=>storage2.get(key)??null,setItem:(key,value)=>storage2.set(key,value)}
  const mixed=paperFixture()
  try{
    const p=mixed.paper;p.setInitialBalance(1000);p.setMargin({mode:'cross',leverage:10,maintenance:.005});p.amount.value=500;await p.place(1,'market',100);const cross=p.account
    mixed.symbolId.value=mixed.eth.id;p.setMargin({mode:'isolated',leverage:10,maintenance:.005});p.amount.value=200;await p.place(1,'market',100);const isolated=p.account
    mixed.subscriptions.get(mixed.eth.id).callback({price:200,observedAt:Date.now()});assert.equal(isolated.unrealized,2000)
    mixed.subscriptions.get(mixed.btc.id).callback({price:84,observedAt:Date.now()})
    assert.equal(cross.position,undefined);assert.equal(cross.trades[0].reason,'liquidation');assert.ok(isolated.position)
    assert.ok(Math.abs(p.capital.value.available)<1e-8)
  }finally{mixed.paper.dispose();globalThis.localStorage=previous}
})

test('a cross margin call waits for a fresh quote before liquidating another symbol',async()=>{
  const previous=globalThis.localStorage,originalNow=Date.now,storage=new Map();let clock=originalNow()
  Date.now=()=>clock;globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  const {paper,btc,eth,symbolId,subscriptions}=paperFixture()
  try{
    paper.setInitialBalance(1000);paper.setMargin({mode:'cross',leverage:10,maintenance:.005});paper.amount.value=500;await paper.place(1,'market',100);const first=paper.account
    symbolId.value=eth.id;paper.setMargin({mode:'cross',leverage:10,maintenance:.005});await paper.place(1,'market',100);const second=paper.account
    clock+=180000;subscriptions.get(btc.id).callback({price:80,observedAt:clock})
    await vue.nextTick()
    assert.ok(first.position);assert.ok(second.position);assert.equal(second.trades.length,0)
    subscriptions.get(eth.id).callback({price:120,observedAt:clock});await vue.nextTick()
    assert.ok(first.position);assert.ok(second.position);assert.equal(paper.capital.value.equity,1000)
    subscriptions.get(eth.id).callback({price:100,observedAt:clock+1});await vue.nextTick()
    assert.equal(first.position,undefined);assert.equal(second.position,undefined);assert.equal(second.trades[0].exit,100)
  }finally{paper.dispose();globalThis.localStorage=previous;Date.now=originalNow}
})

test('the first cross order can use existing cash gains and its price costs fit that collateral budget',async()=>{
  const previous=globalThis.localStorage,storage=new Map()
  globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}
  const {paper,btc,eth,symbolId,subscriptions}=paperFixture()
  try{
    paper.setInitialBalance(1000);paper.amount.value=1000;assert.equal(await paper.place(1,'market',100),true)
    subscriptions.get(btc.id).callback({price:130,observedAt:Date.now()});near(paper.capital.value.available,0)
    symbolId.value=eth.id;paper.setMargin({mode:'cross',leverage:10,maintenance:.005})
    assert.equal(paper.setCosts({maker:.001,taker:.002,funding:false,spread:.01,slippage:.005,impactDepth:10000}),true)
    near(paper.capital.value.available,300);paper.amount.value=300
    assert.equal(await paper.place(1,'limit',95),true,paper.error.value)
    const pending=paper.account,available=paper.capital.value.available;symbolId.value=btc.id
    near(paper.capital.value.available,available);assert.ok(available>=0)
    pending.cancelAll(Date.now());symbolId.value=eth.id
    assert.equal(await paper.place(1,'market',100),true,paper.error.value)
    assert.ok(paper.account.position.margin.mode==='cross'&&paper.capital.value.available>=-1e-7)
    assert.ok(paper.account.position.quantity<30)
    symbolId.value=btc.id;assert.ok(paper.capital.value.available>=-1e-7)
  }finally{paper.dispose();globalThis.localStorage=previous}
})

test('closed and cancelled paper books release their quote feeds without stopping another open symbol',async()=>{
  const {paper,btc,eth,symbolId,subscriptions}=paperFixture()
  try{
    await paper.place(1,'market',100)
    symbolId.value=eth.id;await paper.place(1,'limit',90)
    assert.equal(subscriptions.size,2)
    paper.account.cancelAll(Date.now());await vue.nextTick()
    assert.equal(subscriptions.has(eth.id),false);assert.equal(subscriptions.has(btc.id),true)
    symbolId.value=btc.id;paper.account.addExit(110,Date.now())
    subscriptions.get(btc.id).callback({price:111,observedAt:Date.now()})
    assert.equal(paper.account.position,undefined);assert.equal(subscriptions.size,0)
    for(let i=0;i<35;i++){await paper.place(1,'market',100);await paper.close();assert.equal(subscriptions.size,0)}
  }finally{paper.dispose()}
})

test('gold price units never create a second cash balance for the same USDT currency',async()=>{
  const {paper,btc,eth,symbolId}=paperFixture()
  btc.currency=eth.currency='USDT';eth.metadata={...eth.metadata,quote_unit:'USDT/oz'}
  try{
    paper.amount.value=100000;assert.equal(await paper.place(1,'market',100),true)
    symbolId.value=eth.id
    assert.equal(paper.capital.value.available,0)
    paper.amount.value=100;assert.equal(await paper.place(1,'market',100),false)
    assert.equal(paper.error.value,'paperInsufficientFunds')
  }finally{paper.dispose()}
})

test('live paper orders follow new quotes and never fill using earlier candle wicks',async()=>{
  const {paper,btc,subscriptions}=paperFixture()
  try{
    paper.amount.value=190
    assert.equal(await paper.place(1,'limit',95),true)
    assert.equal(paper.active.value,true);assert.equal(paper.account.price,100);assert.equal(paper.account.draft,undefined);assert.ok(paper.account.pending)
    const update=price=>subscriptions.get(btc.id).callback({price,observedAt:Date.now()})
    update(100);assert.ok(paper.account.pending);assert.equal(paper.account.position,undefined)
    update(94);assert.equal(paper.account.position.price,94);assert.equal(paper.account.position.quantity,2)
    update(105);paper.account.addExit(110,Date.now(),0.5);paper.account.addExit(101,Date.now())
    update(111);assert.equal(paper.account.position.quantity,1.5);assert.equal(paper.account.trades[0].exit,111)
    update(100);assert.equal(paper.account.position,undefined);assert.equal(paper.account.trades[1].quantity,1.5)
    assert.equal(paper.account.realized,17.5)
  }finally{paper.dispose()}
})

test('live capital is shared across symbols in the same quote unit and excludes working reservations',async()=>{
  const {paper,btc,eth,symbolId}=paperFixture()
  try{
    assert.equal(paper.setInitialBalance(1000),true)
    paper.amount.value=600;assert.equal(await paper.place(1,'market',100),true)
    assert.equal(paper.capital.value.available,400);assert.equal(paper.setInitialBalance(2000),false)
    symbolId.value=eth.id;paper.amount.value=500
    assert.equal(await paper.place(1,'limit',80),false)
    paper.amount.value=400;assert.equal(await paper.place(1,'limit',80),true)
    assert.equal(paper.capital.value.available,0);assert.equal(paper.capital.value.reserved,400)
    paper.account.cancelAll();assert.equal(paper.capital.value.available,400)
    symbolId.value=btc.id;assert.equal(await paper.close(),true)
    assert.equal(paper.capital.value.available,1000);assert.equal(paper.capital.value.canConfigure,true)
  }finally{paper.dispose()}
})

test('an exit triggered by the fresh quote cannot turn a pending reduction click into a new opposite position',async()=>{
  let price=100
  const {paper}=paperFixture(async ids=>[{id:ids[0],price}])
  try{
    paper.amount.value=100;assert.equal(await paper.place(1,'market',100),true)
    paper.account.addExit(95,Date.now());price=90
    assert.equal(await paper.place(-1,'market',100),false)
    assert.equal(paper.account.position,undefined);assert.equal(paper.account.trades.length,1)
    assert.equal(paper.account.trades[0].reason,'sl');assert.equal(paper.account.entries.length,1)
    assert.equal(paper.error.value,'paperPositionChanged')
  }finally{paper.dispose()}
})

test('paper orders reject stale quotes and preserve the real observation time',async()=>{
  const now=Date.now(),old=paperFixture(async ids=>[{id:ids[0],price:80,updated_at:now-3600000}])
  try { assert.equal(await old.paper.place(1,'market',0),false);assert.equal(old.paper.account.position,undefined) }
  finally {old.paper.dispose()}
  const current=paperFixture(async ids=>[{id:ids[0],price:100,updated_at:now-1000}])
  try {
    assert.equal(await current.paper.place(1,'limit',95),true)
    current.subscriptions.get(current.btc.id).callback({price:94,observedAt:now-500})
    assert.ok(current.paper.account.pending, 'a delayed quote predates the order')
    current.subscriptions.get(current.btc.id).callback({price:94,observedAt:Date.now()})
    assert.equal(current.paper.account.position.price,94)
    current.subscriptions.get(current.btc.id).callback({price:1,observedAt:now-3600000})
    assert.equal(current.paper.account.price,94)
  } finally {current.paper.dispose()}
})

test('live order edits require an executable quote, while cancellation stays available',async t=>{
  let now=Date.now(),updated_at=now
  t.mock.method(Date,'now',()=>now)
  const {paper}=paperFixture(async ids=>[{id:ids[0],price:100,updated_at}])
  const orders=load('workspaceTradingOrders',{'./locale':{cw:key=>key}}).createWorkspaceTradingOrders({
    target:vue.shallowRef(paper),paper:()=>paper,replay:{active:vue.ref(false)},beforeChange:()=>{}})
  try{
    await paper.place(1,'limit',90)
    now+=600000
    await orders.move('entry',105)
    assert.equal(paper.account.pending.price,90);assert.equal(paper.account.position,undefined)
    await orders.remove('entry');assert.equal(paper.account.pending,undefined)
    updated_at=now;await paper.place(1,'limit',90)
    orders.openEditor('entry',105);await orders.applyPrice()
    assert.equal(paper.account.position.price,100)
  } finally {orders.dispose();paper.dispose()}
})

test('a fresh live quote can execute entries and exits while the separate HTTP quote endpoint fails',async()=>{
  for(const side of [1,-1])for(const kind of ['tp','sl']){
    let live,calls=0
    const {paper}=paperFixture(async()=>{calls++;throw Error('quote endpoint unavailable')},{latestQuote:()=>live})
    try {
      live={price:100,observedAt:Date.now()-3600000}
      assert.equal(await paper.place(side,'market',100),false)
      assert.equal(paper.account.position,undefined)
      live={price:100,observedAt:Date.now()};paper.amount.value=200
      assert.equal(await paper.place(side,'market',100),true)
      assert.equal(paper.account.position.quantity,2)
      const direction=side*(kind==='tp'?1:-1)
      paper.account.addExit(100+direction*10,Date.now())
      live={price:100+direction*10,observedAt:Date.now()+1}
      assert.equal(await paper.close(),true)
      assert.equal(paper.account.position,undefined)
      assert.equal(paper.account.trades.length,1)
      assert.equal(paper.account.trades[0].reason,kind,'a triggered exit must settle before manual close')
      assert.equal(calls,1,'the current stream quote needs no HTTP request')
    }finally{paper.dispose()}
  }
})

test('live paper positions survive period and symbol changes and keep receiving their own market quotes',async()=>{
  const {paper,btc,eth,symbolId,timeframe,subscriptions,unsubscribed}=paperFixture()
  try{
    paper.amount.value=100
    await paper.place(1,'market',100)
    const btcAccount=paper.account,position=paper.account.position
    timeframe.value='1m';assert.equal(paper.account,btcAccount);assert.equal(paper.account.position,position)
    symbolId.value=eth.id;assert.equal(paper.active.value,false);assert.equal(paper.account.position,undefined)
    await paper.place(-1,'market',100)
    subscriptions.get(btc.id).callback({price:104,observedAt:Date.now()})
    subscriptions.get(eth.id).callback({price:98,observedAt:Date.now()})
    assert.equal(paper.account.unrealized,2)
    symbolId.value=btc.id;assert.equal(paper.account,btcAccount);assert.equal(paper.account.position,position);assert.equal(paper.account.unrealized,4)
    assert.equal(subscriptions.size,2);assert.equal(subscriptions.get(btc.id).tf,'1m')
  }finally{paper.dispose()}
  assert.deepEqual(unsubscribed.sort(),[btc.id,eth.id].sort())
})

test('live paper quote failures and late responses do not create orders for a different selected market',async()=>{
  let release
  const fixture=paperFixture(async ids=>{await new Promise(resolve=>{release=resolve});return[{id:ids[0],price:100}]})
  try{
    const preparing=fixture.paper.place(1,'limit',95)
    fixture.symbolId.value=fixture.eth.id;release();assert.equal(await preparing,false)
    assert.equal(fixture.paper.active.value,false);assert.equal(fixture.subscriptions.size,0)
    fixture.symbolId.value=fixture.btc.id;assert.equal(fixture.paper.active.value,false)
  }finally{fixture.paper.dispose()}
  const unavailable=paperFixture(async ids=>[{id:ids[0],error:'offline'}])
  try{assert.equal(await unavailable.paper.place(1,'market',100),false);assert.equal(unavailable.paper.active.value,false);assert.equal(unavailable.paper.error.value,'offline')}
  finally{unavailable.paper.dispose()}
})

test('live paper cannot duplicate an existing order or recreate it after disposal',async()=>{
  let requests=0
  const {paper,subscriptions}=paperFixture(async ids=>{requests++;return[{id:ids[0],price:100}]})
  await paper.place(1,'limit',95)
  const order=paper.account.pending
  assert.equal(await paper.place(-1,'limit',110),false);assert.equal(paper.account.pending,order);assert.equal(requests,1)
  paper.dispose();assert.equal(await paper.place(1,'limit',95),false);assert.equal(subscriptions.size,0)
})

test('one-click live market orders use the current quote and the quantity selected at click time',async()=>{
  let release
  const {paper}=paperFixture(async ids=>{await new Promise(resolve=>{release=resolve});return[{id:ids[0],price:102}]})
  try{
    paper.amount.value=204
    const placing=paper.place(1,'market',0)
    paper.amount.value=918
    assert.equal(await paper.place(1,'market',0),false)
    release();assert.equal(await placing,true)
    assert.equal(paper.account.position.price,102);assert.equal(paper.account.position.quantity,2)
    assert.equal(paper.account.draft,undefined);assert.equal(paper.account.pending,undefined)
  }finally{paper.dispose()}
})

test('live paper keeps the quote amount fixed and uses market or limit price to determine the position size',async()=>{
  let price=200
  const {paper}=paperFixture(async ids=>[{id:ids[0],price}])
  try {
    paper.amount.value=100
    assert.equal(await paper.place(1,'market',0),true)
    assert.equal(paper.account.position.quantity,0.5)
    paper.account.close(Date.now())
    price=100
    assert.equal(await paper.place(1,'market',0),true)
    assert.equal(paper.account.position.quantity,1)
    paper.account.close(Date.now())
    price=200
    assert.equal(await paper.place(1,'limit',100),true)
    assert.equal(paper.account.pending.quantity,1)
    assert.equal(paper.account.pending.price,100)
    assert.equal(paper.amount.value,100)
  } finally {paper.dispose()}
})

test('replay series use verified market identities, paginate and clamp requests to known history', async () => {
  const spot={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',exchange:'binance',market:'spot'},perp={...spot,id:'binance:usdm:BTCUSDT',market:'usdm'}
  const requests=[]
  const {resolveReplaySymbol,loadReplaySeries}=load('replaySeries',{
    './marketIdentity':{fromVela:value=>value.replace(/^(opentrading|replay\d*):/,''),timeframes:{'1':'1m'}},
    './api':{chartApi:{async replayBars(query){requests.push(query);return{bars:Array.from({length:Math.min(query.limit,(query.end-query.start)/60000)},(_,i)=>minute(query.start+i*60000))}}}},
  })
  assert.equal(resolveReplaySymbol('BINANCE:BTCUSDT.P',[spot,perp],spot),perp)
  assert.equal(resolveReplaySymbol('BTCUSDT',[spot,perp],perp),perp)
  const rows=await loadReplaySeries(spot,'1',{from:0,to:3000*60000},1500*60000)
  assert.equal(rows.length,1500)
  assert.equal(requests.length,2)
  assert.ok(requests.every(query=>query.end===1500*60000&&query.limit<=1000))
  assert.equal(rows.at(-1).closeTime,1500*60000)
})

test('replay indicator history walks backward beyond the first page without duplicate or future candles', async () => {
  const symbol = { id: 'binance:spot:BTCUSDT' }, requests = [], source = Array.from({ length: 3000 }, (_, i) => minute(i * 60000))
  const { loadReplaySeries } = load('replaySeries', {
    './marketIdentity': { timeframes: { '1': '1m' } },
    './api': { chartApi: { async replayBars(query) {
      requests.push(query)
      return { bars: source.filter(bar => bar.closeTime <= query.end).slice(-query.limit) }
    } } },
  })
  const rows = await loadReplaySeries(symbol, '1', { limit: 2500, to: 4000 * 60000 }, 3000 * 60000)
  assert.equal(rows.length, 2500)
  assert.equal(rows[0].time, 500 * 60000)
  assert.equal(rows.at(-1).closeTime, 3000 * 60000)
  assert.equal(new Set(rows.map(bar => bar.time)).size, 2500)
  assert.deepEqual(requests.map(query => query.limit), [1000, 1000, 500])
})

test('replay provider reveals one minute at a time, emits forming candles, restores live and cancels stale loads', async () => {
  const previous = { document: globalThis.document, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval }
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
  globalThis.setInterval = () => 1; globalThis.clearInterval = () => {}
  const start = Date.UTC(2026, 0, 1), symbol = { id: 'binance:spot:BTCUSDT', symbol: 'BTCUSDT', timeframes: ['1m','5m'], metadata: {mintick: 0.01} }
  let provider, unsubscribe
  const emitted = [], switches = []
  const chart = { market: {bars: 1000}, renderer: {setWallClock() {}}, data: {registerProvider(_name, value) {provider=value}, async ready() {}},
    async setMarket(value) { switches.push(value); unsubscribe?.(); if(/^replay\d*:/.test(value.symbol)) unsubscribe=provider.subscribe('', '', bar=>emitted.push(bar)) } }
  const { createWorkspaceReplay } = load('workspaceReplay', {
    './replayModel': model, './replayQuantity': sizing, './locale': {cw: key=>key}, './marketIdentity': {fromVela: value=>value.replace(/^(opentrading|replay\d*):/,''),velaSymbol: value=>'opentrading:'+value,timeframes:{'5':'5m'}},
    './api': {chartApi: {async replayBars(query) {
      if (!('start' in query)) return {bars: [{...minute(start-300000), closeTime:start}],symbol}
      return {bars: Array.from({length:10},(_,i)=>minute(query.start+i*60000)),symbol}
    }}},
  })
  const r = createWorkspaceReplay({workspace:vue.shallowRef({active:{id:'c1',symbol:'opentrading:'+symbol.id,timeframe:'5',chart}}),symbols:vue.ref([symbol])})
  try {
    await r.start(start)
    assert.equal(r.active.value, true)
    assert.equal((await provider.getBars(symbol.id, '5', {})).at(-1).time, start-300000)
    await r.step()
    assert.equal(r.now.value,start+60000);assert.equal(emitted[0].closed,false)
    for(let i=1;i<5;i++)await r.step()
    assert.equal(r.now.value, start+300000)
    assert.equal(emitted.length, 5)
    assert.deepEqual(emitted.map(bar=>bar.closed), [false,false,false,false,true])
    assert.equal((await provider.getBars(symbol.id, '5', {})).at(-1).closeTime, start+300000)
    const identity=switches.at(-1).symbol
    await r.start(start)
    assert.notEqual(switches.at(-1).symbol,identity)
    assert.equal((await provider.getBars(symbol.id,'5',{})).at(-1).time,start-300000)
    await r.exit()
    assert.equal(switches.at(-1).symbol, 'opentrading:'+symbol.id)
    assert.equal(r.active.value, false)
  } finally { r.dispose(); Object.assign(globalThis, previous) }
})

async function replayFixture(task, reply, options = {}) {
  const previous={document:globalThis.document,setInterval:globalThis.setInterval,clearInterval:globalThis.clearInterval,setTimeout:globalThis.setTimeout,clearTimeout:globalThis.clearTimeout,performance:globalThis.performance}
  globalThis.document={hidden:false,addEventListener(){},removeEventListener(){}}
  const timers=[]
  globalThis.setInterval=callback=>{timers.push(callback);return timers.length};globalThis.clearInterval=()=>{}
  if(options.performance)globalThis.performance=options.performance
  const timeouts=new Map();let timeoutId=0
  globalThis.setTimeout=(callback,delay)=>{const id=++timeoutId;timeouts.set(id,{callback,due:performance.now()+delay});return id}
  globalThis.clearTimeout=id=>timeouts.delete(id)
  const start=Date.UTC(2026,0,1),symbol={id:'binance:spot:BTCUSDT',symbol:'BTCUSDT',timeframes:['1m','1d'],session:'24x7',metadata:{mintick:.01},...options.symbol}
  const messages=[]
  let provider,unsubscribe,cell
  const chart={market:{bars:1000,symbol:'opentrading:'+symbol.id,timeframe:options.timeframe??'D'},renderer:{setWallClock(){}},data:{registerProvider(_key,value){provider=value},async ready(){}},async setMarket(value){
    Object.assign(chart.market,value)
    if(value.timeframe)cell.timeframe=value.timeframe
    if(value.symbol)cell.symbol=value.symbol
    unsubscribe?.();if(/^replay\d*:/.test(chart.market.symbol))unsubscribe=provider.subscribe('','',bar=>messages.push(bar))
  }}
  const {createWorkspaceReplay}=load('workspaceReplay',{
    './replayModel':model,'./replayQuantity':sizing,'./locale':{cw:key=>key},'./marketIdentity':{fromVela:value=>value.replace(/^(opentrading|replay\d*):/,''),velaSymbol:value=>'opentrading:'+value,timeframes:{D:'1d',W:'1w',M:'1M','1':'1m','5':'5m','15':'15m','60':'1h'}},
    './api':{chartApi:{replayBars:query=>reply(query,start,symbol)}},
  })
  cell={id:'c1',symbol:'opentrading:'+symbol.id,timeframe:options.timeframe??'D',chart}
  const replay=createWorkspaceReplay({workspace:vue.shallowRef({active:cell}),symbols:vue.ref([symbol]),settled:options.settled})
  const tick=async()=>{timers.forEach(callback=>callback());for(const [id,task]of [...timeouts])if(task.due<=performance.now()){timeouts.delete(id);task.callback()}for(let i=0;i<12;i++)await Promise.resolve()}
  try { await task(replay,start,messages,{cell,tick,provider:()=>provider}) } finally { replay.dispose();Object.assign(globalThis,previous) }
}

function replayViewReply(query,_start,symbol){
  if(query.start===undefined){
    const time=periodStart(query.end-1,query.timeframe),closeTime=periodEnd(time,query.timeframe)
    return{symbol,bars:[{...minute(time),closeTime,volume:(closeTime-time)/60000*2}]}
  }
  return{symbol,bars:Array.from({length:Math.min(query.limit,Math.floor((query.end-query.start)/60000))},(_,i)=>minute(query.start+i*60000))}
}

test('larger replay steps consume every source minute and preserve intrastep protective fills',async()=>{
  await replayFixture(async(r,start,messages)=>{
    await r.start(start);r.account.prepare(1,'market',100,1,start);r.account.addExit(103,start);r.account.submit(start)
    r.stepInterval.value='5m';await r.step()
    assert.equal(r.now.value,start+300000);assert.equal(messages.length,5)
    assert.equal(r.account.trades.length,1);assert.equal(r.account.trades[0].exitedAt,start+60000)
    assert.equal(r.account.trades[0].exit,103);assert.equal(r.snapshot().stepInterval,'5m')
  },replayViewReply,{timeframe:'60'})
})

test('index playback and interval changes cross only server-verified lunch closures',async()=>{
  await replayFixture(async(r,start)=>{
    await r.start(start);assert.equal(r.error.value,'')
    await r.step();await r.step();assert.equal(r.now.value,start+2*60000)
    await r.step();assert.equal(r.now.value,start+93*60000)
    r.amount.value=100;assert.equal(r.place(1,'market'),true)
    const position=r.account.position
    await r.setTimeframe('5')
    assert.equal(r.error.value,'');assert.equal(r.now.value,start+93*60000);assert.equal(r.account.position,position)
  },(query,start,symbol)=>{
    if(query.start===undefined)return replayViewReply(query,start,symbol)
    const first=start+2*60000,last=start+92*60000
    const bars=Array.from({length:query.limit},(_,i)=>minute(query.start+i*60000)).filter(bar=>bar.closeTime<=query.end&&(bar.time<first||bar.time>=last))
    return{symbol,bars,replay_coverage:{complete:true,non_trading_ranges:[{start:Math.max(query.start,first),end:Math.min(query.end,last)}].filter(row=>row.start<row.end),missing_ranges:[],next_start:bars.at(-1)?.closeTime??last}}
  },{timeframe:'1',symbol:{id:'index:index:CN_CSI300',symbol:'CN_CSI300',market:'index',timeframes:['1m','5m']}})
})

test('index date seeking jumps across a closed holiday window and never accepts a declared missing trading minute',async()=>{
  let missing=false
  await replayFixture(async(r,start)=>{
    await r.start(start);assert.equal(r.error.value,'');assert.equal(r.now.value,start+3000*60000)
    r.amount.value=100;r.place(1,'market');const position=r.account.position
    missing=true;await r.start(start)
    assert.equal(r.error.value,'replayGap');assert.equal(r.account.position,position)
  },(query,start,symbol)=>{
    if(query.start===undefined)return replayViewReply(query,start,symbol)
    const opening=start+3000*60000
    if(query.start<opening)return{symbol,bars:[],replay_coverage:{complete:true,non_trading_ranges:[{start:query.start,end:query.end}],missing_ranges:[],next_start:opening}}
    const result=replayViewReply(query,start,symbol)
    return{...result,replay_coverage:{complete:!missing,non_trading_ranges:[],missing_ranges:missing?[{start:opening,end:opening+60000}]:[],next_start:result.bars.at(-1).closeTime}}
  },{timeframe:'1',symbol:{id:'index:index:US_SP500',symbol:'US_SP500',market:'index',timeframes:['1m']}})
})

test('the replay controller settles opening-entry profits on the first revealed minute of a larger chart candle',async()=>{
  for(const side of [1,-1])await replayFixture(async(r,start)=>{
    await r.start(start);const limit=100-side*5;r.amount.value=2*limit
    assert.equal(r.place(side,'limit',limit),true)
    r.account.addExit(100+side*10,start)
    await r.step()
    assert.equal(r.now.value,start+60000)
    assert.equal(r.account.position,undefined)
    assert.equal(r.account.trades.length,1)
    assert.equal(r.account.trades[0].entry,100-side*10)
    assert.equal(r.account.trades[0].exit,100+side*10)
    assert.equal(r.account.trades[0].quantity,2)
  },(query,start,symbol)=>query.start===undefined?replayViewReply(query,start,symbol):({symbol,bars:Array.from({length:query.limit??200},(_,i)=>minute(query.start+i*60000,100-side*10,115,85,100-side*9))}),
    {timeframe:'5',symbol:{timeframes:['1m','5m']}})
})

test('random replay samples verified history across months and starts playing the current symbol and interval',async()=>{
  const previousRandom=Math.random,requests=[],month=Date.UTC(2020,0,1),day=86400000
  Math.random=()=>0
  try{
    await replayFixture(async(r,start,_messages,{cell})=>{
      await r.start(start);r.account.prepare(1,'market',r.account.price,2,start);r.account.submit(start)
      await r.startRandom()
      assert.equal(r.now.value,month+12*day);assert.equal(r.active.value,true);assert.equal(r.playing.value,true)
      assert.equal(r.account.position,undefined);assert.equal(r.account.trades.length,0);assert.equal(r.timeframe.value,'15m')
      assert.equal(cell.timeframe,'15');assert.equal(r.symbol.value.id,'binance:spot:BTCUSDT')
      assert.ok(requests.some(query=>query.timeframe==='1M'&&query.start===0&&query.limit===1000))
      assert.ok(requests.some(query=>query.timeframe==='1d'&&query.start===month))
    },(query,start,symbol)=>{
      requests.push(query)
      if(query.timeframe==='1M')return{symbol,bars:[{...minute(month),closeTime:Date.UTC(2020,1,1)}]}
      if(query.timeframe==='1d'&&query.start===month)return{symbol,bars:[{...minute(month+11*day),closeTime:month+12*day},{...minute(month+12*day),closeTime:month+13*day}]}
      return replayViewReply(query,start,symbol)
    },{timeframe:'15',symbol:{timeframes:['1m','15m','1d','1M']}})
  }finally{Math.random=previousRandom}
})

test('random VIX replay selects within the minute vendor retention window',async()=>{
  const requests=[], day=86400000, recent=Math.floor(Date.now()/day)*day-10*day
  await replayFixture(async replay=>{
    await replay.startRandom()
    assert.equal(replay.active.value,true)
    const discovery=requests.find(query=>query.timeframe==='1d'&&query.start!==undefined)
    assert.ok(discovery.start>Date.now()-29*day)
    assert.ok(!requests.some(query=>query.timeframe==='1M'&&query.start===0))
  },(query,start,symbol)=>{
    requests.push(query)
    if(query.timeframe==='1d'&&query.start!==undefined)
      return {symbol,bars:[{...minute(recent),closeTime:recent+day},{...minute(recent+day),closeTime:recent+2*day}]}
    return replayViewReply(query,start,symbol)
  },{timeframe:'15',symbol:{id:'index:index:US_VIX',symbol:'US_VIX',timeframes:['1m','15m','1d','1M'],metadata:{intraday_retention_days:{'1m':29}}}})
})

test('random replay replaces dates with no minute source and validates the new candidate before starting',async()=>{
  const random=Math.random,month=Date.UTC(2020,0,1),day=86400000,missing=month+12*day,valid=month+13*day,queries=[]
  Math.random=()=>0
  try{
    await replayFixture(async(r,start)=>{
      await r.start(start);r.account.place(1,'market',r.account.price,2,start)
      await r.startRandom()
      assert.equal(r.now.value,valid);assert.equal(r.error.value,'');assert.equal(r.playing.value,true)
      assert.equal(r.account.position,undefined)
      const starts=queries.filter(q=>q.timeframe==='1m'&&q.start!==undefined)
      assert.ok(starts.some(q=>q.start===missing));assert.ok(starts.some(q=>q.start===valid))
      assert.ok(starts.every(q=>q.end-q.start<=1000*60000&&q.limit<=1000))
    },(query,start,symbol)=>{
      queries.push(query)
      if(query.timeframe==='1M')return{symbol,bars:[{...minute(month),closeTime:month+31*day}]}
      if(query.timeframe==='1d'&&query.start===month)return{symbol,bars:[{...minute(month+11*day),closeTime:missing},{...minute(missing),closeTime:valid}]}
      if(query.timeframe==='1m'&&query.start===missing)return{symbol,bars:[]}
      return replayViewReply(query,start,symbol)
    },{timeframe:'15',symbol:{timeframes:['1m','15m','1d','1M']}})
  }finally{Math.random=random}
})

test('random network failures preserve the position and retry the same candidate with automatic playback',async()=>{
  const random=Math.random,month=Date.UTC(2020,0,1),day=86400000,candidate=month+12*day,queries=[]
  let offline=true
  Math.random=()=>0
  try{
    await replayFixture(async(r,start)=>{
      await r.start(start);r.account.place(1,'market',r.account.price,2,start)
      const position=r.account.position
      await r.startRandom()
      assert.equal(r.error.value,'network offline');assert.equal(r.account.position,position);assert.equal(r.now.value,start)
      const overview=queries.filter(q=>q.timeframe==='1M').length
      offline=false;await r.retry()
      assert.equal(r.now.value,candidate);assert.equal(r.error.value,'');assert.equal(r.playing.value,true)
      assert.equal(queries.filter(q=>q.timeframe==='1M').length,overview)
    },(query,start,symbol)=>{
      queries.push(query)
      if(query.timeframe==='1M')return{symbol,bars:[{...minute(month),closeTime:month+31*day}]}
      if(query.timeframe==='1d'&&query.start===month)return{symbol,bars:[{...minute(month+11*day),closeTime:candidate}]}
      if(query.timeframe==='1m'&&query.start===candidate&&offline)throw new Error('network offline')
      return replayViewReply(query,start,symbol)
    },{timeframe:'15',symbol:{timeframes:['1m','15m','1d','1M']}})
  }finally{Math.random=random}
})

test('random replay falls back to a verified recent minute window rather than requiring full history',async()=>{
  const queries=[]
  await replayFixture(async r=>{
    await r.startRandom()
    assert.equal(r.active.value,true);assert.equal(r.playing.value,true);assert.equal(r.error.value,'')
    assert.ok(queries.some(q=>q.timeframe==='1m'&&q.start===undefined&&q.limit===1000))
    assert.ok(queries.filter(q=>q.timeframe==='1m'&&q.start!==undefined).every(q=>q.end-q.start<=1000*60000))
  },(query,start,symbol)=>{
    queries.push(query)
    if(query.timeframe==='1M'||query.timeframe==='1d')return{symbol,bars:[]}
    return replayViewReply(query,start,symbol)
  },{timeframe:'15',symbol:{timeframes:['1m','15m','1d','1M']}})
})

test('random replay uses a recent verified source window when coarse history predates minute coverage',async()=>{
  const previous=Math.random,month=Date.UTC(2020,0,1),day=86400000,candidate=month+12*day,requests=[]
  Math.random=()=>0
  let fallback
  try{
    await replayFixture(async r=>{
      await r.startRandom()
      assert.equal(r.now.value,fallback);assert.equal(r.active.value,true);assert.equal(r.playing.value,true)
      assert.ok(requests.some(q=>q.timeframe==='1m'&&q.start===undefined&&q.limit===1000))
      assert.ok(requests.filter(q=>q.timeframe==='1m'&&q.start!==undefined).every(q=>q.end-q.start<=1000*60000))
    },(query,start,symbol)=>{
      requests.push(query)
      if(query.timeframe==='1M')return{symbol,bars:[{...minute(month),closeTime:month+31*day}]}
      if(query.timeframe==='1d'&&query.start===month)return{symbol,bars:[{...minute(month+11*day),closeTime:candidate}]}
      if(query.timeframe==='1m'&&query.start===candidate)return{symbol,bars:[]}
      if(query.timeframe==='1m'&&query.start===undefined){fallback=periodStart(query.end-60000,'15m');return{symbol,bars:[minute(query.end-60000)]}}
      return replayViewReply(query,start,symbol)
    },{timeframe:'15',symbol:{timeframes:['1m','15m','1d','1M']}})
  }finally{Math.random=previous}
})

test('random replay supports daily-only instruments using available trading days',async()=>{
  await replayFixture(async r=>{
    await r.startRandom()
    assert.equal(r.active.value,true);assert.equal(r.playing.value,true);assert.equal(r.sourceStep.value,'1d')
    assert.ok(r.now.value<periodStart(Date.now(),'1d'));assert.equal(r.now.value%86400000,0)
  },(query,_start,symbol)=>{
    const day=86400000
    if(query.start===undefined)return{symbol,bars:[{...minute(query.end-2*day),closeTime:query.end-day},{...minute(query.end-day),closeTime:query.end}]}
    return{symbol,bars:[{...minute(query.start),closeTime:query.start+day}]}
  },{timeframe:'D',symbol:{timeframes:['1d'],session:'regular'}})
})

test('leaving during random date discovery discards the result without starting playback',async()=>{
  let release,calls=0
  await replayFixture(async r=>{
    const random=r.startRandom();assert.equal(r.loading.value,true)
    await r.exit();release();await random
    assert.equal(r.active.value,false);assert.equal(r.playing.value,false);assert.equal(r.loading.value,false)
    assert.equal(r.error.value,'');assert.equal(calls,1)
  },async(_query,_start,symbol)=>{calls++;await new Promise(resolve=>{release=resolve});return{symbol,bars:[]}},
  {timeframe:'5',symbol:{timeframes:['1m','5m','1d','1M']}})
})

test('switching replay intervals preserves exact time, position, exits, fills, speed and partial candles',async()=>{
  await replayFixture(async(r,start,messages,{cell})=>{
    await r.start(start);r.account.prepare(1,'market',r.account.price,2,start);r.account.submit(start)
    r.account.addExit(90,start);r.account.addExit(110,start,0.5)
    for(let i=0;i<5;i++)await r.step();r.account.close(r.now.value,'manual',r.account.price,0.5)
    r.setSpeed(30)
    const at=r.now.value,position=r.account.position,snapshot=JSON.stringify(r.account),provider=cell.symbol
    for(const interval of ['15','1','5','15']){
      await r.setTimeframe(interval)
      assert.equal(r.now.value,at);assert.equal(r.account.position,position);assert.equal(JSON.stringify(r.account),snapshot)
      assert.equal(cell.symbol,provider);assert.equal(cell.timeframe,interval)
      assert.equal(r.speed.value,30);assert.equal(r.active.value,true);assert.equal(r.open.value,true);assert.equal(r.playing.value,false)
      const last=r.visibleBars.at(-1)
      assert.equal(last.closed,interval!=='15');assert.equal(last.volume,interval==='1'?2:10)
    }
    for(let i=0;i<10;i++)await r.step()
    assert.equal(r.now.value,start+15*60000);assert.equal(messages.length,15)
    assert.equal(r.visibleBars.at(-1).volume,30);assert.equal(r.account.trades.length,1)
  },replayViewReply,{timeframe:'5'})
})

test('interval changes preserve pending orders and drafts without filling or recreating them',async()=>{
  await replayFixture(async(r,start)=>{
    await r.start(start);r.account.prepare(1,'limit',95,2,start);r.account.addExit(90,start);r.account.addExit(110,start,1);r.account.submit(start)
    const pending=r.account.pending,snapshot=JSON.stringify(pending)
    await r.setTimeframe('15');await r.setTimeframe('1')
    assert.equal(r.account.pending,pending);assert.equal(JSON.stringify(r.account.pending),snapshot);assert.equal(r.account.position,undefined)
    r.account.cancel('entry');r.account.prepare(-1,'limit',110,3,start)
    const draft=r.account.draft
    await r.setTimeframe('5');assert.equal(r.account.draft,draft);assert.equal(r.account.trades.length,0)
  },replayViewReply,{timeframe:'5'})
})

test('a playing replay resumes at the same speed after an interval load without counting load time',async()=>{
  let tick=0,release,hold=false
  await replayFixture(async(r,start,_messages,clock)=>{
    await r.start(start);r.setSpeed(2);r.play();tick=65000;await clock.tick()
    assert.equal(r.now.value,start+60000)
    hold=true;const changing=r.setTimeframe('15');await Promise.resolve()
    const at=r.now.value
    assert.equal(r.loading.value,true);assert.equal(r.playing.value,true)
    tick+=40000;await clock.tick();assert.equal(r.now.value,at)
    release();await changing
    assert.equal(r.playing.value,true);assert.equal(r.speed.value,2);assert.equal(r.now.value,at)
    tick+=500;await clock.tick()
    assert.equal(r.now.value,at+60000)
  },async(...args)=>{if(hold&&args[0].timeframe==='15m'){hold=false;await new Promise(resolve=>{release=resolve})}return replayViewReply(...args)},
  {timeframe:'5',performance:{now:()=>tick}})
})

test('automatic minute playback never interpolates timestamps or catches up while indicators are processing',async()=>{
  let tick=0,hold=false,release
  await replayFixture(async(r,start,messages,timer)=>{
    await r.start(start);r.play()
    tick=999;await timer.tick();assert.equal(r.now.value,start);assert.equal(messages.length,0)
    tick=1000;await timer.tick();assert.equal(r.now.value,start+60000);assert.equal(messages.length,1)
    tick=1500;await timer.tick();assert.equal(r.now.value,start+60000)
    hold=true;tick=2000;await timer.tick()
    assert.equal(r.processing.value,true);assert.equal(r.now.value,start+120000)
    tick=65000;await timer.tick();assert.equal(messages.length,2);assert.equal(r.now.value,start+120000)
    release();for(let i=0;i<12;i++)await Promise.resolve()
    tick=65999;await timer.tick();assert.equal(messages.length,2)
    tick=66000;await timer.tick();assert.equal(messages.length,3);assert.equal(r.now.value,start+180000)
    r.pause();tick=999999;await timer.tick();assert.equal(messages.length,3);assert.equal(r.now.value,start+180000)
  },replayViewReply,{timeframe:'5',performance:{now:()=>tick},settled:async()=>{if(hold){hold=false;await new Promise(resolve=>{release=resolve})}}})
})

test('rapid interval changes keep only the latest selection; leaving discards a late view load',async()=>{
  let hold=false,release
  await replayFixture(async(r,start)=>{
    await r.start(start);await r.step();const at=r.now.value
    hold=true;const first=r.setTimeframe('15');await Promise.resolve()
    await r.setTimeframe('1');release();await first
    assert.equal(r.timeframe.value,'1m');assert.equal(r.now.value,at);assert.equal(r.error.value,'');assert.equal(r.loading.value,false)
    hold=true;const last=r.setTimeframe('15');await Promise.resolve()
    await r.exit();release();await last
    assert.equal(r.active.value,false);assert.equal(r.open.value,false);assert.equal(r.loading.value,false);assert.equal(r.playing.value,false)
  },async(...args)=>{if(hold&&args[0].timeframe==='15m'){hold=false;await new Promise(resolve=>{release=resolve})}return replayViewReply(...args)}, {timeframe:'5'})
})

test('failed interval loading retains the existing view and orders; retry does not restart or advance replay',async()=>{
  let fail=true
  await replayFixture(async(r,start)=>{
    await r.start(start);r.account.prepare(1,'market',r.account.price,1,start);r.account.submit(start);await r.step()
    const position=r.account.position,at=r.now.value,last=r.visibleBars.at(-1)
    await r.setTimeframe('15')
    assert.equal(r.timeframe.value,'5m');assert.equal(r.account.position,position);assert.equal(r.now.value,at);assert.equal(r.visibleBars.at(-1),last);assert.ok(r.error.value)
    fail=false;await r.retry()
    assert.equal(r.timeframe.value,'15m');assert.equal(r.account.position,position);assert.equal(r.now.value,at);assert.equal(r.error.value,'')
  },(...args)=>{if(fail&&args[0].timeframe==='15m')throw new Error('offline');return replayViewReply(...args)}, {timeframe:'5'})
})

test('changing interval during indicator processing finishes the current minute only and never consumes it twice',async()=>{
  let hold=true,release
  await replayFixture(async(r,start,messages)=>{
    await r.start(start)
    const step=r.step();const changing=r.setTimeframe('15')
    assert.equal(r.now.value,start+60000);release();await step;await changing
    assert.equal(r.now.value,start+60000);assert.equal(r.visibleBars.at(-1).volume,2)
    await r.step();assert.equal(messages.length,2);assert.equal(r.now.value,start+120000)
    for(let i=2;i<15;i++)await r.step()
    assert.equal(messages.length,15);assert.equal(r.visibleBars.at(-1).volume,30)
  },replayViewReply,{timeframe:'5',settled:async()=>{if(hold){hold=false;await new Promise(resolve=>{release=resolve})}}})
})

test('minute stepping across history pages consumes every minute of a daily candle exactly once',async()=>{
  await replayFixture(async(r,start,messages)=>{
    await r.start(start);for(let i=0;i<1440;i++)await r.step()
    assert.equal(r.now.value,start+1440*60000)
    assert.equal(messages.length,1440)
    assert.equal(messages.at(-1).closed,true)
    assert.equal(messages.at(-1).volume,1440*2)
  },(query,start,symbol)=>({symbol,bars:query.start===undefined?[{...minute(start-86400000),closeTime:start}]:Array.from({length:query.limit},(_,i)=>minute(query.start+i*60000))}))
})

test('replay shows its first history page before older candles finish and never exposes its prefetched future', async () => {
  let release
  const older = new Promise(resolve => { release = resolve })
  await replayFixture(async (r, start, _messages, context) => {
    await r.start(start)
    const batches = [], provider = context.provider()
    const pending = provider.getBarsProgressive(r.symbol.value.id, '5', { limit: 1000 }, bars => batches.push(bars))
    for (let i = 0; i < 6; i++) await Promise.resolve()
    assert.equal(batches[0].length, 200)
    assert.ok(batches[0].every(bar => bar.closeTime <= r.now.value))
    release()
    const full = await pending
    assert.equal(full.length, 1000)
    assert.equal(new Set(full.map(bar => bar.time)).size, 1000)
    assert.ok(full.every(bar => bar.closeTime <= r.now.value))
  }, async (query, _start, symbol) => {
    if (query.start !== undefined) return replayViewReply(query, _start, symbol)
    if (query.limit > 200) await older
    return { symbol, bars: Array.from({ length: query.limit }, (_, i) => {
      const time = query.end - (query.limit - i) * 300000
      return { ...minute(time), closeTime: time + 300000 }
    }) }
  }, { timeframe: '5', symbol: { timeframes: ['1m','5m'] } })
})

test('failed ahead-of-time fetching keeps verified playback running and retries at the buffer boundary', async () => {
  let failing = true, calls = 0
  await replayFixture(async (r, start) => {
    await r.start(start)
    for (let i = 0; i < 12; i++) await Promise.resolve()
    assert.equal(r.error.value, '')
    for (let i = 0; i < 200; i++) await r.step()
    assert.equal(r.now.value, start + 200 * 60000)
    assert.equal(calls, 1, 'a failed prefetch must not spin while verified candles remain')
    await r.step()
    assert.ok(r.error.value)
    assert.equal(r.now.value, start + 200 * 60000)
    failing = false; await r.retry()
    assert.equal(r.now.value, start + 201 * 60000)
    assert.equal(r.error.value, '')
  }, (query, start, symbol) => {
    if (query.start >= start + 200 * 60000) { calls++; if (failing) throw new Error('temporary network failure') }
    return replayViewReply(query, start, symbol)
  }, { timeframe: '5' })
})

test('a missing minute pauses replay without touching orders and resumes after repair', async () => {
  let missing = true
  await replayFixture(async (r, start, messages) => {
    await r.start(start)
    for (let i = 0; i < 200; i++) await r.step()
    assert.equal(r.now.value, start + 200 * 60000)
    r.account.prepare(1, 'limit', 95, 2, r.now.value); r.account.submit(r.now.value)
    const pending = r.account.pending, snapshot = JSON.stringify(r.account)
    await r.step()
    assert.equal(r.error.value, 'replayGap')
    assert.equal(r.playing.value, false)
    assert.equal(r.now.value, start + 200 * 60000)
    assert.equal(messages.length, 200)
    assert.equal(JSON.stringify(r.account), snapshot)
    missing = false; await r.retry()
    assert.equal(r.error.value, '')
    assert.equal(r.now.value, start + 201 * 60000)
    assert.equal(messages.length, 201)
    assert.equal(r.account.pending, pending)
    assert.equal(r.account.trades.length, 0)
  }, (query, start, symbol) => {
    const result = replayViewReply(query, start, symbol)
    if (missing && query.start >= start + 200 * 60000) {
      result.bars = result.bars.filter((_, i) => i !== 1).map(bar => ({ ...bar, low: 80 }))
    }
    return result
  }, { timeframe: '5' })
})

test('a monthly replay view uses closed days and hours plus only its final minutes without advancing the account', async () => {
  const requests = [], day = 86400000
  await replayFixture(async (r, start) => {
    await r.start(start + 20 * day + 17 * 3600000)
    for (let i = 0; i < 13; i++) await r.step()
    const at = r.now.value, before = requests.length
    r.account.prepare(1,'market',r.account.price,2,at); r.account.submit(at)
    const position = JSON.stringify(r.account.position)
    await r.setTimeframe('M')
    const view = requests.slice(before), monthStart = periodStart(at, '1M')
    assert.equal(r.now.value, at)
    assert.equal(JSON.stringify(r.account.position), position)
    assert.equal(r.visibleBars.at(-1).volume, (at - monthStart) / 60000 * 2)
    assert.equal(r.visibleBars.at(-1).closed, false)
    assert.ok(view.some(query => query.timeframe === '1d'))
    assert.ok(view.some(query => query.timeframe === '4h'))
    assert.ok(view.filter(query => query.timeframe === '1m').every(query => query.limit < 60))
    assert.ok(view.every(query => query.end <= at), 'no partial candle may read after the replay clock')
    assert.ok(view.length <= 6, 'rebuilding a month should not walk thousands of individual minutes')
  }, (query, start, symbol) => {
    requests.push(query)
    const size = query.timeframe === '1M' ? 31 * day : periodEnd(query.start ?? query.end - 1, query.timeframe) - periodStart(query.start ?? query.end - 1, query.timeframe)
    if (query.start === undefined) return { symbol, bars: [{ ...minute(query.end - size), closeTime: query.end, volume: size / 60000 * 2 }] }
    return { symbol, bars: Array.from({ length: Math.min(query.limit, Math.floor((query.end-query.start)/size)) }, (_, i) => {
      const time = query.start + i * size; return { ...minute(time), closeTime: time + size, volume: size / 60000 * 2 }
    }) }
  }, { timeframe: '15', symbol: { timeframes: ['1m','5m','15m','30m','1h','4h','1d','1w','1M'] } })
})

test('leaving while a date is loading discards the late history response',async()=>{
  let release
  const waiting=new Promise(resolve=>{release=resolve})
  await replayFixture(async(r,start)=>{
    const pending=r.start(start)
    assert.equal(r.loading.value,true)
    await r.exit();release();await pending
    assert.equal(r.active.value,false);assert.equal(r.loading.value,false)
    assert.equal(r.visibleBars.length,0)
  },async(query,start,symbol)=>{await waiting;return{symbol,bars:query.start===undefined?[{...minute(start-86400000),closeTime:start}]:[minute(start)]}})
})

test('a failed initial load can retry the same selected date',async()=>{
  let failing=true
  await replayFixture(async(r,start)=>{
    await r.start(start);assert.equal(r.active.value,false);assert.ok(r.error.value)
    failing=false;await r.retry()
    assert.equal(r.active.value,true);assert.equal(r.now.value,start);assert.equal(r.error.value,'')
  },(query,start,symbol)=>{
    if(failing)throw new Error('offline')
    return{symbol,bars:query.start===undefined?[{...minute(start-86400000),closeTime:start}]:[minute(start)]}
  })
})

test('chart order coordinates stay accurate with pane offsets and a logarithmic scale',()=>{
  let definition,geometry
  load('replayOrderLayer',{'@luxalgo/vela/plugin':{registerRendererLayer(value){definition=value}}})
  const source={host:{getBoundingClientRect:()=>({left:10,top:20,right:1010})},lines:[{target:'exit:1',price:256,label:'SL',color:'red',draggable:true}],geometry:value=>{geometry=value}}
  const layer=definition.create(),canvas={width:1000,height:800,getContext:()=>context,getBoundingClientRect:()=>({left:50,top:80})}
  const context=new Proxy({canvas},{get:(target,key)=>key==='canvas'?target.canvas:()=>{},set:()=>true})
  layer.mount(canvas)
  const coords={dpr:1,width:900,barCount:100,pxPerBar:()=>10,logicalToX:index=>900-(105-index)*10,priceToY:price=>500-Math.log2(price)*25,yToPrice:y=>2**((500-y)/25),xToLogical:x=>x/10,logicalToTime:index=>index*60000}
  layer.render({data:source,coords,bounds:{top:40,height:500},scale:{},theme:{}})
  assert.equal(geometry.lines[0].y,360)
  assert.equal(source.pointAt(150,380).price,256)
  assert.equal(source.hitAt(150,380),'exit:1')
  assert.equal(source.pointAt(150,85),undefined)
  assert.ok(geometry.labelRight<=40+coords.logicalToX(95)-15,'labels must stop before the latest five candles')
  coords.width=120;coords.logicalToX=index=>120-(105-index)*10
  layer.render({data:source,coords,bounds:{top:40,height:500},scale:{},theme:{}})
  assert.ok(geometry.labelLeft>=40+coords.logicalToX(99)+15,'narrow charts can use the empty space after the newest candle')
  assert.ok(geometry.labelRight>geometry.labelLeft)
})
