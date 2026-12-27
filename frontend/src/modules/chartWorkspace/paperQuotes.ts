import { watch, markRaw } from 'vue'
import { usableQuote, type PaperPortfolio, type PaperDependencies, type PaperLifetime } from './paperPortfolio'
import type { ReplayAccount } from './replayModel'
import { capitalUnit } from './paperCapital'
import { bookMarket } from './executionCosts'
import type { LiveQuote } from './provider'
import { chartApi, BASE, type ChartSymbol } from './api'
import { cw } from './locale'
import { freshObservation } from './quoteFreshness'
import {createBookLiquidity} from './bookLiquidity.mjs'
import {connectOrderBook,type BookState} from './orderBook.mjs'

export function createPaperQuotes(
  deps: Pick<PaperDependencies, 'symbolId' | 'subscribe' | 'latestQuote'>,
  { accounts, contexts, observed, needsMarks, checkCross }: Pick<PaperPortfolio,
    'accounts' | 'contexts' | 'observed' | 'needsMarks' | 'checkCross'>,
  life: PaperLifetime, scheduleFunding: () => void,
) {
  const subscriptions = new Map<string, () => void>()
  const books=new Map<string,{liquidity:ReturnType<typeof createBookLiquidity>;release:()=>void;state:BookState;waiters:Set<()=>void>}>()
  function receive(info: ChartSymbol, price: number, time: number) {
    if (!life.disposed && Number.isFinite(price) && price > 0 && freshObservation(time) && time >= (observed.get(info.id)?.observedAt ?? -Infinity)) {
      const target=accounts.get(info.id)
      if (target?.costs.mode === 'book' || time < (target?.position?.enteredAt ?? 0)) return
      observed.set(info.id, { price, observedAt: time })
      target?.quote(price, time)
      const unit=capitalUnit(info)
      if(needsMarks(unit))checkCross(unit,time)
      syncSubscriptions()
    }
  }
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
      if(life.disposed||books.get(info.id)!==subscription)return
      subscription.state=state;liquidity.update(state);target.liquidityRevision++
      const bid=liquidity.quote(-1),ask=liquidity.quote(1)
      if(bid!==undefined&&ask!==undefined){
        const mid=(bid+ask)/2,time=state.observedAt
        observed.set(info.id,{price:mid,observedAt:time});target.quote(mid,time)
        const unit=capitalUnit(info);if(needsMarks(unit))checkCross(unit,time)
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
        if(life.disposed||books.get(info.id)!==subscription||subscription.state.status==='unavailable'){finish();return}
        const bid=subscription.liquidity.quote(-1),ask=subscription.liquidity.quote(1)
        if(bid!==undefined&&ask!==undefined)finish({price:(bid+ask)/2,observedAt:subscription.state.observedAt})
      }
      const timer=setTimeout(()=>finish(),12000);subscription.waiters.add(check);check()
    })
  }
  function syncSubscriptions() {
    if (life.disposed||!life.initialized) return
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
  // Cancellation and protection changes can also originate directly on the chart.
  // Batch an order's transient book changes rather than opening duplicate feeds.
  const stopSubscriptions = watch(() => [deps.symbolId.value,...[...accounts].map(([id, target]) => [id, !!target.position, target.pendingOrders.length,target.costs.mode])], syncSubscriptions, { flush: 'post' })

  function dispose() {
    stopSubscriptions()
    for (const off of subscriptions.values()) off()
    subscriptions.clear()
    for (const book of books.values()) {
      book.release()
      for (const wake of book.waiters) wake()
    }
    books.clear()
  }
  return { receive, latestQuote, executableQuote, executableBook, syncSubscriptions, dispose }
}

export type PaperQuotes = ReturnType<typeof createPaperQuotes>
