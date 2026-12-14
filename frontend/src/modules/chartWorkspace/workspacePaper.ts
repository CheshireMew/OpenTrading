import { computed, reactive, ref, watch, markRaw, type Ref } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import type { LiveQuote } from './provider'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { chartApi, BASE, type ChartSymbol } from './api'
import { ReplayAccount, type Side, type OrderKind, type OrderProtection } from './replayModel'
import { sizeTrade, roundToTick } from './replayQuantity'
import { cw } from './locale'
import { freshObservation } from './quoteFreshness'
import type { PaperJournal } from './paperJournal'
import { recordEntries, recordPriceCosts, type PaperContext, type PaperRecord } from './paperJournalModel'
import {paperStore} from '@/modules/personal/browserPaperStore'
import { capitalUnit, DEFAULT_PAPER_CAPITAL, paperCapital,crossMarginPortfolio,readPaperCapital, writePaperCapital } from './paperCapital'
import { readCosts, writeCosts, validCosts, bookMarket, type ExecutionCosts } from './executionCosts'
import {createBookLiquidity} from './bookLiquidity.mjs'
import {connectOrderBook,type BookState} from './orderBook.mjs'
import { loadFundingHistory } from './fundingHistory'
import {readMargin,writeMargin,validMargin,type MarginSettings} from './paperMargin'

/** Real-time paper positions are independent of the historical replay account. */
export function createWorkspacePaper(deps: {
  workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>
  symbolId: Ref<string>; timeframe: Readonly<Ref<string>>
  subscribe: (id: string, timeframe: string, onQuote: (quote: LiveQuote) => void) => () => void
  latestQuote?: (id: string) => LiveQuote | undefined
  journal?: PaperJournal
}) {
  const accounts = reactive(new Map<string, ReplayAccount>()), idle = reactive(new ReplayAccount())
  const symbol = computed(() => deps.symbols.value.find(info => info.id === deps.symbolId.value))
  const active = computed(() => accounts.has(deps.symbolId.value))
  const amount = ref(1000), loading = ref(!!deps.journal), error = ref(''), restored = ref(false)
  const stopAmountPreference = rememberPreferences('paper-trading', { amount }, { amount: value => value > 0 })
  const subscriptions = new Map<string, () => void>()
  const observed = new Map<string, LiveQuote>()
  const books=new Map<string,{liquidity:ReturnType<typeof createBookLiquidity>;release:()=>void;state:BookState;waiters:Set<()=>void>}>()
  const contexts = new Map<string, PaperContext>(), trackers: ReturnType<PaperJournal['track']>[] = []
  const storedHistory = new Map<string, {rows:PaperRecord[]; balance:ReplayAccount['history']}>()
  const balances = ref(readPaperCapital())
  const costError = ref(''), costs = computed(() => {
    const target=accounts.get(deps.symbolId.value),settings=target?.costs
    return target?.position || target?.pendingOrders.length ? settings! : readCosts(symbol.value)
  })
  const fundingRequests = new Map<string, Promise<void>>(), fundingChecked = new Map<string, number>()
  const fundingAbort = new AbortController()
  let fundingTimer: ReturnType<typeof setTimeout> | undefined
  const group = (unit: string) => [...accounts].filter(([id]) => capitalUnit(contexts.get(id)?.symbol) === unit).map(([, account]) => account)
  const capitalFor = (unit: string,cross=false) => paperCapital(group(unit), balances.value[unit] ?? DEFAULT_PAPER_CAPITAL,cross)
  const crossPortfolio=(unit:string)=>crossMarginPortfolio(group(unit),balances.value[unit]??DEFAULT_PAPER_CAPITAL)
  let marginCallBusy=false
  function settleCross(unit:string,time:number){
    if(marginCallBusy)return
    const {equity,maintenance}=crossPortfolio(unit)
    if(equity>maintenance+Math.max(1,Math.abs(maintenance))*1e-10)return
    marginCallBusy=true
    try{
      for(const target of group(unit))if(target.margin.mode!=='isolated')target.cancelAll(time)
      const candidates=[...accounts].filter(([id,target])=>capitalUnit(contexts.get(id)?.symbol)===unit&&target.position&&target.position.margin?.mode!=='isolated')
        .sort((a,b)=>Number(b[1].position?.margin?.mode==='cross')-Number(a[1].position?.margin?.mode==='cross')||a[1].unrealized-b[1].unrealized)
      for(const [id,target] of candidates){
        const portfolio=crossPortfolio(unit)
        if(portfolio.equity>portfolio.maintenance+Math.max(1,Math.abs(portfolio.maintenance))*1e-10)break
        const info=contexts.get(id)!.symbol,quote=latestQuote(info)
        if(!quote)continue
        target.price=quote.price;target.close(time,'liquidation',quote.price)
      }
    }finally{marginCallBusy=false}
  }
  const capital = computed(() => capitalFor(capitalUnit(symbol.value),margin.value.mode==='cross'))
  const account = () => accounts.get(deps.symbolId.value) ?? idle
  const margin=computed(()=>{const target=accounts.get(deps.symbolId.value),settings=target?.margin;return target?.position||target?.pendingOrders.length?settings!:readMargin(symbol.value)})
  const hasOrder = computed(() => !!account().order)
  let disposed = false
  let initialized=!deps.journal
  let initialization: Promise<void> | undefined
  function ensure(info: ChartSymbol, saved?: PaperRecord) {
    if (!accounts.has(info.id)) {
      const target = reactive(new ReplayAccount())
      target.pointValue=Number(info.metadata?.pointvalue??1)
      target.costs = readCosts(info)
      target.margin=readMargin(info)
      accounts.set(info.id, target)
      contexts.set(info.id, { mode: 'paper', sessionId: 'paper:' + info.id, symbol: info, timeframe: saved?.timeframe ?? deps.timeframe.value })
      const unit = capitalUnit(info)
      if (saved?.initialBalance && (balances.value[unit] === undefined || ['open','pending'].includes(saved.state))) {
        balances.value[unit] = saved.initialBalance
        for(const sibling of group(unit))sibling.initialBalance=saved.initialBalance
      }
      target.initialBalance = balances.value[unit] ?? DEFAULT_PAPER_CAPITAL
      target.availableFunds = () => capitalFor(unit,target.margin.mode==='cross').available
      target.marginPortfolio=()=>crossPortfolio(unit)
      target.onMarginCall=time=>settleCross(unit,time)
      if (saved || storedHistory.has(info.id)) {
        const history = storedHistory.get(info.id)
        const rows = (history?.rows ?? deps.journal!.records.value.filter(row => row.mode === 'paper' && row.symbol.id === info.id)).sort((a, b) => a.createdAt - b.createdAt)
        target.restore({ pendingOrders: saved && ['pending', 'open'].includes(saved.state) ? JSON.parse(JSON.stringify(saved.pendingOrders ?? (saved.pending ? [saved.pending] : []))) : [],
          entries: saved ? recordEntries(saved) : [], position: saved?.state === 'open' ? JSON.parse(JSON.stringify(saved.position)) : undefined,
          trades: rows.flatMap(row => JSON.parse(JSON.stringify(row.fills))),
          entryLedger: rows.flatMap(row => JSON.parse(JSON.stringify(recordEntries(row)))),
          funding: rows.flatMap(row => JSON.parse(JSON.stringify(row.funding ?? []))), price: saved?.lastPrice ?? 0,pointValue:saved?.pointValue??Number(info.metadata?.pointvalue??1), history:history?.balance })
      }
      if (deps.journal) trackers.push(deps.journal.track(target, () => contexts.get(info.id), saved))
    }
    return accounts.get(info.id)!
  }
  function receive(info: ChartSymbol, price: number, time: number) {
    if (!disposed && Number.isFinite(price) && price > 0 && freshObservation(time) && time >= (observed.get(info.id)?.observedAt ?? -Infinity)) {
      observed.set(info.id, { price, observedAt: time }); const target=accounts.get(info.id)
      if(target?.costs.mode!=='book')target?.quote(price, time)
      const unit=capitalUnit(info)
      if(group(unit).some(target=>target.position?.margin?.mode==='cross'))settleCross(unit,time)
      syncSubscriptions()
    }
  }
  const usableQuote = (quote: LiveQuote | undefined): quote is LiveQuote => !!quote &&
    Number.isFinite(quote.price) && quote.price > 0 && freshObservation(quote.observedAt)
  function latestQuote(info: ChartSymbol, fallback?: LiveQuote) {
    let latest = usableQuote(fallback) ? fallback : undefined
    for (const quote of [observed.get(info.id), deps.latestQuote?.(info.id)]) {
      if (usableQuote(quote) && (!latest || quote.observedAt > latest.observedAt)) latest = quote
    }
    return latest
  }
  async function executableQuote(info: ChartSymbol): Promise<LiveQuote> {
    // A current stream observation is already executable. A separate HTTP
    // snapshot must not delay or veto it when that endpoint is slow or stale.
    const live = deps.latestQuote?.(info.id)
    if (usableQuote(live)) return latestQuote(info, live)!
    try {
      const quote = (await chartApi.quotes([info.id]))[0]
      const current = latestQuote(info, quote?.id === info.id && !quote.error && typeof quote.price === 'number'
        ? { price: quote.price, observedAt: quote.updated_at } : undefined)
      if (current) return current
      throw new Error(quote?.error || cw('alertQuoteUnavailable'))
    } catch (cause) {
      const current = latestQuote(info)
      if (current) return current
      throw cause
    }
  }
  function subscribe(info: ChartSymbol) {
    if (!subscriptions.has(info.id)) subscriptions.set(info.id, deps.subscribe(info.id, info.timeframes.includes('1m') ? '1m' : '1d',
      update => receive(info, update.price, update.observedAt)))
  }
  function subscribeBook(info:ChartSymbol,target:Pick<ReplayAccount,'liquidity'|'liquidityRevision'|'quote'|'costs'>){
    let current=books.get(info.id)
    if(current)return current
    const liquidity=markRaw(createBookLiquidity(info.id,Number(info.metadata?.mincontract)||0.00000001))
    current={liquidity,release:()=>{},state:{status:'connecting',observedAt:Date.now()},waiters:new Set()}
    books.set(info.id,current);target.liquidity=liquidity
    const url=new URL(BASE+'/order-book/stream',location.origin);url.protocol=location.protocol==='https:'?'wss:':'ws:';url.searchParams.set('symbol',info.id)
    const subscription=current
    const release=connectOrderBook({url:url.href,symbol:info.id,publish:state=>{
      if(disposed||books.get(info.id)!==subscription)return
      subscription.state=state;liquidity.update(state);target.liquidityRevision++
      const bid=liquidity.quote(-1),ask=liquidity.quote(1)
      if(bid!==undefined&&ask!==undefined){
        const mid=(bid+ask)/2,time=state.observedAt
        observed.set(info.id,{price:mid,observedAt:time});target.quote(mid,time)
        const unit=capitalUnit(info);if(group(unit).some(account=>account.position?.margin?.mode==='cross'))settleCross(unit,time)
      }
      for(const wake of subscription.waiters)wake()
      syncSubscriptions()
    }})
    const refresh=setInterval(()=>{target.liquidityRevision++;for(const wake of subscription.waiters)wake()},1000)
    subscription.release=()=>{clearInterval(refresh);release()}
    return subscription
  }
  async function executableBook(info:ChartSymbol,target:Pick<ReplayAccount,'liquidity'|'liquidityRevision'|'quote'|'costs'>):Promise<LiveQuote>{
    if(!bookMarket(info))throw Error(cw('paperBookUnsupported'))
    const subscription=subscribeBook(info,target)
    return new Promise((resolve,reject)=>{
      const finish=(quote?:LiveQuote)=>{clearTimeout(timer);subscription.waiters.delete(check);if(quote)resolve(quote);else reject(Error(cw('paperBookUnavailable')))}
      const check=()=>{
        if(disposed||books.get(info.id)!==subscription||subscription.state.status==='unavailable'){finish();return}
        const bid=subscription.liquidity.quote(-1),ask=subscription.liquidity.quote(1)
        if(bid!==undefined&&ask!==undefined)finish({price:(bid+ask)/2,observedAt:subscription.state.observedAt})
      }
      const timer=setTimeout(()=>finish(),12000);subscription.waiters.add(check);check()
    })
  }
  function syncSubscriptions() {
    if (disposed||!initialized) return
    for (const [id, release] of subscriptions) {
      const target = accounts.get(id)
      if (!target?.position && !target?.pendingOrders.length) { release(); subscriptions.delete(id) }
    }
    for (const [id, target] of accounts) if (target.position || target.pendingOrders.length) subscribe(contexts.get(id)!.symbol)
    for(const [id,subscription] of books){
      const target=accounts.get(id)
      if(target?.costs.mode==='book'&&(target.position||target.pendingOrders.length||id===deps.symbolId.value))continue
      books.delete(id);subscription.release();subscription.liquidity.update({status:'connecting',observedAt:Date.now()})
      if(target){target.liquidity=undefined;target.liquidityRevision++}
      for(const wake of subscription.waiters)wake()
    }
    for(const [id,target] of accounts)if(target.costs.mode==='book'&&(target.position||target.pendingOrders.length||id===deps.symbolId.value)&&bookMarket(contexts.get(id)?.symbol))subscribeBook(contexts.get(id)!.symbol,target)
    scheduleFunding()
  }
  async function syncFunding(info: ChartSymbol, target: Pick<ReplayAccount, 'entryLedger' | 'applyFunding'>) {
    const since = Math.min(...target.entryLedger.filter(entry => entry.fundingEnabled).map(entry => entry.fundingSince ?? entry.time))
    if (!Number.isFinite(since) || disposed) return
    const pending = fundingRequests.get(info.id)
    if (pending) return pending
    const end = Date.now(), start = Math.max(since, (fundingChecked.get(info.id) ?? since) - 86_400_000)
    const operation = (async () => {
      const rates = await loadFundingHistory(info, start, end, fundingAbort.signal)
      if (disposed) return
      for (const rate of rates) target.applyFunding(rate)
      await deps.journal?.flush()
      await paperStore.fundingChecked(info.id, end)
      fundingChecked.set(info.id, end); costError.value = ''
    })()
    fundingRequests.set(info.id, operation)
    try { await operation } catch (cause) { if (!disposed) costError.value = cw('paperFundingFailed') + ' ' + (cause instanceof Error ? cause.message : String(cause)); throw cause }
    finally { fundingRequests.delete(info.id) }
  }
  function scheduleFunding() {
    if (disposed || fundingTimer !== undefined) return
    const needs = [...accounts].filter(([, target]) => target.entryLedger.some(entry => entry.fundingEnabled) &&
      (target.position || target.trades.some(trade => trade.exitedAt > Date.now() - 86_400_000)))
    if (!needs.length) return
    fundingTimer = setTimeout(() => {
      fundingTimer = undefined
      void Promise.allSettled(needs.map(([id, target]) => syncFunding(contexts.get(id)!.symbol, target))).then(scheduleFunding)
    }, 60_000)
  }
  // Cancellation and protection changes can also originate directly on the chart.
  // Batch an order's transient book changes rather than opening duplicate feeds.
  const stopSubscriptions = watch(() => [deps.symbolId.value,...[...accounts].map(([id, target]) => [id, !!target.position, target.pendingOrders.length,target.costs.mode])], syncSubscriptions, { flush: 'post' })
  async function initialize() {
    if (!deps.journal) return
    return initialization ??= (async () => {
      loading.value = true
      try {
        await deps.journal!.ready
        if (disposed || !deps.journal!.available.value) return
        const archive = await paperStore.accounts()
        const rows = [...new Map([...archive.records, ...deps.journal!.records.value.filter(row => row.mode === 'paper')].map(row => [row.id,row])).values()]
        const infos = new Map([...archive.cells.map(cell => [cell.symbol.id,cell.symbol] as const), ...rows.map(row => [row.symbol.id,row.symbol] as const)])
        const ids = [...infos.keys()]
        for (const id of ids) {
          const history = rows.filter(row => row.symbol.id === id).sort((a, b) => a.createdAt - b.createdAt)
          const balance:ReplayAccount['history'] = {profit:0,fees:0,funding:0,costs:{spread:0,slippage:0,impact:0}}
          for (const cell of archive.cells.filter(cell => cell.symbol.id === id && !['open','pending'].includes(cell.state))) {
            balance.profit += cell.grossProfit; balance.fees += cell.fees; balance.funding += cell.fundingPaid
            for (const key of ['spread','slippage','impact'] as const) balance.costs[key] += cell.costs[key]
          }
          for (const row of history.filter(row => !['open','pending'].includes(row.state))) {
            balance.profit -= row.fills.reduce((sum,fill)=>sum+fill.profit,0)
            balance.fees -= row.fills.reduce((sum,fill)=>sum+(fill.entryFee??0)+(fill.exitFee??0),0)
            balance.funding -= (row.funding??[]).reduce((sum,payment)=>sum+payment.payment,0)
            const costs=recordPriceCosts(row)
            for (const key of ['spread','slippage','impact'] as const) balance.costs[key] -= costs[key]
          }
          storedHistory.set(id,{rows:history,balance})
          const saved = history.find(row => row.state === 'pending' || row.state === 'open') ?? history[history.length - 1]
          const info = deps.symbols.value.find(info => info.id === id) ?? infos.get(id)!
          ensure(info, saved)
          if (saved && (saved.state === 'pending' || saved.state === 'open')) restored.value = true
        }
        await Promise.allSettled([...accounts].map(([id, target]) => syncFunding(contexts.get(id)!.symbol, target)))
        if (disposed) return
        initialized=true
        syncSubscriptions()
        // Restore all reservations before letting any quote execute an order.
        for (const id of ids) { const current = latestQuote(contexts.get(id)!.symbol); if (current) receive(contexts.get(id)!.symbol, current.price, current.observedAt) }
        const active = ids.filter(id => !!accounts.get(id)?.order)
        if (active.length) {
          for (const quote of await chartApi.quotes(active)) {
            const info = contexts.get(quote.id)?.symbol
            if (info && !quote.error && typeof quote.price === 'number') {
              const current = latestQuote(info, { price: quote.price, observedAt: quote.updated_at })
              if (current) receive(info, current.price, current.observedAt)
            }
          }
        }
      } catch (cause) { if (!disposed) error.value = cause instanceof Error ? cause.message : String(cause) }
      finally { loading.value = false; if (!deps.journal!.available.value) initialization = undefined }
    })()
  }
  const roundedPrice = (price: number) => roundToTick(price, symbol.value?.metadata?.mintick)
  function setInitialBalance(value: number) {
    error.value = ''
    if (!capital.value.canConfigure) { error.value = cw('paperCapitalLocked'); return false }
    if (!Number.isFinite(value) || value <= 0 || value + capital.value.realized < 0) { error.value = cw('paperInvalidCapital'); return false }
    const unit = capitalUnit(symbol.value), next = { ...balances.value, ...readPaperCapital(), [unit]: value }
    try { writePaperCapital(next) } catch { error.value = cw('paperCapitalSaveFailed'); return false }
    balances.value = next
    for (const target of group(unit)) target.initialBalance = value
    return true
  }
  function setCosts(value: ExecutionCosts) {
    error.value = ''
    if (account().position || account().pendingOrders.length) { error.value = cw('paperCostsLocked'); return false }
    if (!symbol.value || !validCosts(value)) { error.value = cw('paperInvalidCosts'); return false }
    if(value.mode==='book'&&!bookMarket(symbol.value)){error.value=cw('paperBookUnsupported');return false}
    if(margin.value.mode!=='cash'&&margin.value.maintenance+value.taker>=1/margin.value.leverage){error.value=cw('paperInvalidMargin');return false}
    try { writeCosts(symbol.value, value) } catch { error.value = cw('paperCostsSaveFailed'); return false }
    ensure(symbol.value).costs = { ...value }; return true
  }
  function setMargin(value:MarginSettings){
    error.value=''
    if(account().position||account().pendingOrders.length){error.value=cw('paperCostsLocked');return false}
    if(!symbol.value||!validMargin(value)||value.mode!=='cash'&&value.maintenance+costs.value.taker>=1/value.leverage){error.value=cw('paperInvalidMargin');return false}
    try{writeMargin(symbol.value,value)}catch{error.value=cw('paperCostsSaveFailed');return false}
    ensure(symbol.value).margin={...value};return true
  }
  function guarded<T>(operation:()=>Promise<T>) {
    const info=symbol.value
    if(!info||!deps.journal)return operation()
    return deps.journal.withCapital(capitalUnit(info),async()=>{
      if(disposed||deps.symbolId.value!==info.id)return false
      const unit=capitalUnit(info),stored=readPaperCapital()[unit]
      if(stored!==undefined&&stored!==balances.value[unit]&&capitalFor(unit).canConfigure){
        balances.value[unit]=stored
        for(const target of group(unit))target.initialBalance=stored
      }
      return operation()
    }).catch(cause=>{error.value=cause instanceof Error?cause.message:String(cause);return false})
  }
  function place(side: Side, kind: OrderKind, price: number, protection: OrderProtection = {}) {
    return guarded(()=>placeOrder(side,kind,price,protection))
  }
  async function placeOrder(side: Side, kind: OrderKind, price: number, protection: OrderProtection) {
    const info = symbol.value, cell = deps.workspace.value?.active, budget = amount.value
    const existingPosition = account().position
    const plan = { ...protection }
    if (disposed || loading.value || !info || !cell) return false
    if (account().side !== undefined && account().side !== side && !account().position) { error.value = cw('paperOppositeSide'); return false }
    if (!Number.isFinite(budget) || budget <= 0) { error.value = cw('replayInvalidOrder');return false }
    loading.value = true; error.value = ''
    try {
      if (deps.journal && (!deps.journal.available.value || deps.journal.error.value)) throw new Error(deps.journal.error.value || cw('browserStorageUnavailable'))
      let target=accounts.get(info.id)
      const mode=target?.position||target?.pendingOrders.length?target.costs.mode:readCosts(info).mode
      if(mode==='book')target??=ensure(info)
      if(target?.entryLedger.some(entry=>entry.fundingEnabled))await syncFunding(info,target)
      const current = mode==='book'?await executableBook(info,target!):await executableQuote(info)
      if (disposed || deps.symbolId.value !== info.id || deps.workspace.value?.active !== cell) return false
      target??=ensure(info)
      if(!target.position&&!target.pendingOrders.length){target.costs=readCosts(info);target.margin=readMargin(info);target.pointValue=Number(info.metadata?.pointvalue??1)}
      const entryPrice = kind === 'market' ? current.price : roundedPrice(price)
      const quantity = sizeTrade({
        amount: budget, side, kind, price: entryPrice, current: current.price, position: existingPosition,
        costs: costs.value, margin: margin.value, minContract: info.metadata?.mincontract,
        pointValue: target.pointValue, liquidity: target.liquidity,
      })
      if (!(quantity > 0)) { error.value = cw('replayInvalidOrder'); return false }
      if (disposed || deps.symbolId.value !== info.id) return false
      contexts.set(info.id, { mode: 'paper', sessionId: 'paper:' + info.id, symbol: info, timeframe: deps.timeframe.value })
      const createdAt = Date.now()
      receive(info, current.price, current.observedAt)
      if (existingPosition && target.position !== existingPosition) { error.value = cw('paperPositionChanged'); return false }
      if (!target.place(side, kind, entryPrice, quantity, createdAt, plan)) { error.value = cw(target.lastError || 'replayInvalidOrder'); return false }
      syncSubscriptions()
      await deps.journal?.flush()
      scheduleFunding()
      return true
    } catch (cause) { if (!disposed&&deps.symbolId.value===info.id) error.value = cause instanceof Error ? cause.message : String(cause); return false }
    finally { loading.value = false }
  }
  function close(quantity?: number) { return guarded(()=>closeOrder(quantity)) }
  async function closeOrder(quantity?: number) {
    const info = symbol.value, target = account(), position = target.position
    if (disposed || loading.value || !info || !position) return false
    loading.value = true; error.value = ''
    try {
      await syncFunding(info, target)
      const current = target.costs.mode==='book'?await executableBook(info,target):await executableQuote(info)
      if (disposed || deps.symbolId.value !== info.id) return false
      receive(info, current.price, current.observedAt)
      if (target.position === position&&!target.close(Date.now(), 'manual', current.price, quantity ?? target.position.quantity)){error.value=cw(target.lastError||'replayInvalidOrder');return false}
      syncSubscriptions()
      await deps.journal?.flush()
      return true
    } catch (cause) { if (!disposed&&deps.symbolId.value===info.id) error.value = cause instanceof Error ? cause.message : String(cause); return false }
    finally { loading.value = false }
  }
  function dispose() { disposed = true; stopAmountPreference(); fundingAbort.abort(); clearTimeout(fundingTimer); stopSubscriptions(); for (const off of subscriptions.values()) off(); subscriptions.clear();for(const book of books.values()){book.release();for(const wake of book.waiters)wake()}books.clear(); trackers.forEach(tracker => tracker.dispose()) }
  return { active, symbol, timeframe: deps.timeframe, amount, capital, setInitialBalance, costs, setCosts, margin,setMargin,costError, loading, error, restored, hasOrder, roundedPrice, place, close, initialize, dispose,
    get account() { return account() }, get chart() { return deps.workspace.value?.active.chart } }
}
export type WorkspacePaper = ReturnType<typeof createWorkspacePaper>
