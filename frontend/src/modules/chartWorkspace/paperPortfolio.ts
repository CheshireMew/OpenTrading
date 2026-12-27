import { computed, reactive, ref, type Ref } from 'vue'
import type { ChartSymbol } from './api'
import { ReplayAccount } from './replayModel'
import { readCosts } from './executionCosts'
import { readMargin } from './paperMargin'
import { capitalUnit, DEFAULT_PAPER_CAPITAL, paperCapital, crossMarginPortfolio, readPaperCapital } from './paperCapital'
import type { LiveQuote } from './provider'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { freshObservation } from './quoteFreshness'
import type { PaperJournal } from './paperJournal'
import { recordEntries, recordPriceCosts, type PaperContext, type PaperRecord } from './paperJournalModel'
import {paperStore} from '@/modules/personal/browserPaperStore'

export type PaperDependencies = {
  workspace: Ref<VelaWorkspace | undefined>; symbols: Ref<ChartSymbol[]>
  symbolId: Ref<string>; timeframe: Readonly<Ref<string>>
  subscribe: (id: string, timeframe: string, onQuote: (quote: LiveQuote) => void) => () => void
  latestQuote?: (id: string) => LiveQuote | undefined
  journal?: PaperJournal
}
export type PaperLifetime = { initialized: boolean; disposed: boolean }

export const usableQuote = (quote: LiveQuote | undefined): quote is LiveQuote => !!quote &&
  Number.isFinite(quote.price) && quote.price > 0 && freshObservation(quote.observedAt)

export function createPaperPortfolio(deps: PaperDependencies, life: PaperLifetime) {
  const accounts = reactive(new Map<string, ReplayAccount>()), idle = reactive(new ReplayAccount())
  const symbol = computed(() => deps.symbols.value.find(info => info.id === deps.symbolId.value))
  const active = computed(() => accounts.has(deps.symbolId.value))
  const observed = new Map<string, LiveQuote>()
  const contexts = new Map<string, PaperContext>(), trackers: ReturnType<PaperJournal['track']>[] = []
  const storedHistory = new Map<string, {rows:PaperRecord[]; balance:ReplayAccount['history']}>()
  const balances = ref(readPaperCapital())
  const costs = computed(() => {
    const target=accounts.get(deps.symbolId.value),settings=target?.costs
    return target?.position || target?.pendingOrders.length ? settings! : readCosts(symbol.value)
  })
  const group = (unit: string) => [...accounts].filter(([id]) => capitalUnit(contexts.get(id)?.symbol) === unit).map(([, account]) => account)
  const capitalFor = (unit: string,cross=false) => paperCapital(group(unit), balances.value[unit] ?? DEFAULT_PAPER_CAPITAL,cross)
  const crossPortfolio=(unit:string)=>crossMarginPortfolio(group(unit),balances.value[unit]??DEFAULT_PAPER_CAPITAL)
  // The price used to value each leg must be the observation we checked.
  // A restored lastPrice, a disconnected book or an unrelated chart tick
  // must never substitute for a live mark on that leg.
  function marksReady(unit: string) {
    for (const [id, target] of accounts) {
      if (!target.position || target.position.margin?.mode === 'isolated' || capitalUnit(contexts.get(id)?.symbol) !== unit) continue
      const quote = observed.get(id)
      if (!usableQuote(quote) || quote.price !== target.price) return false
      if (target.costs.mode === 'book' && (!Number.isFinite(target.executableQuote(1)) || !Number.isFinite(target.executableQuote(-1)))) return false
    }
    return true
  }
  function needsMarks(unit: string) {
    return group(unit).some(target => target.position?.margin?.mode === 'cross' || target.pendingOrders.some(order => order.margin?.mode === 'cross'))
  }
  const marginChecks = new Map<string, number>()
  function checkCross(unit: string, time: number) {
    if (marginCallBusy || !life.initialized || life.disposed) return
    // Commit all marks from a single snapshot before making an irreversible
    // decision. A stream with only one position needs no batching.
    if (group(unit).filter(t => t.position && t.position.margin?.mode !== 'isolated').length < 2) {
      settleCross(unit, time)
      return
    }
    const pending = marginChecks.get(unit)
    marginChecks.set(unit, Math.max(pending ?? time, time))
    if (pending !== undefined) return
    queueMicrotask(() => {
      const at = marginChecks.get(unit)!
      marginChecks.delete(unit)
      if (!life.disposed) settleCross(unit, at)
    })
  }
  let marginCallBusy=false
  function settleCross(unit:string,time:number){
    if(marginCallBusy || !marksReady(unit))return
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
        const quote=observed.get(id)!
        target.close(Math.max(time, quote.observedAt, target.position!.enteredAt),'liquidation',quote.price)
      }
    }finally{marginCallBusy=false}
  }
  const capital = computed(() => capitalFor(capitalUnit(symbol.value),margin.value.mode==='cross'))
  const account = () => accounts.get(deps.symbolId.value) ?? idle
  const margin=computed(()=>{const target=accounts.get(deps.symbolId.value),settings=target?.margin;return target?.position||target?.pendingOrders.length?settings!:readMargin(symbol.value)})
  const hasOrder = computed(() => !!account().order)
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
      target.onMarginCall=time=>checkCross(unit,time)
      target.canMatchEntry=()=>!needsMarks(unit)||marksReady(unit)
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

  async function restore() {
    let restored = false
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
      if (saved && (saved.state === 'pending' || saved.state === 'open')) restored = true
    }
    return { ids, restored }
  }

  function dispose() {
    for (const tracker of trackers.splice(0)) tracker.dispose()
  }

  function reset() {
    dispose()
    accounts.clear()
    contexts.clear()
    storedHistory.clear()
    observed.clear()
    balances.value = readPaperCapital()
  }

  return { accounts, contexts, observed, symbol, active, balances, group, capital, capitalFor,
    costs, margin, account, hasOrder, ensure, marksReady, needsMarks, checkCross, restore, reset, dispose }
}

export type PaperPortfolio = ReturnType<typeof createPaperPortfolio>
