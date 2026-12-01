import { computed, reactive, ref, type Ref } from 'vue'
import type { LiveQuote } from './provider'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { chartApi, type ChartSymbol } from './api'
import { ReplayAccount, type Side, type OrderKind } from './replayModel'
import { quantityForAmount } from './replayQuantity'
import { cw } from './locale'
import { freshObservation } from './quoteFreshness'
import type { PaperJournal } from './paperJournal'
import type { PaperContext, PaperRecord } from './paperJournalModel'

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
  const subscriptions = new Map<string, () => void>()
  const observed = new Map<string, LiveQuote>()
  const contexts = new Map<string, PaperContext>(), trackers: ReturnType<PaperJournal['track']>[] = []
  const account = () => accounts.get(deps.symbolId.value) ?? idle
  const hasOrder = computed(() => !!account().order)
  let disposed = false
  let initialization: Promise<void> | undefined
  function ensure(info: ChartSymbol, saved?: PaperRecord) {
    if (!accounts.has(info.id)) {
      const target = reactive(new ReplayAccount())
      accounts.set(info.id, target)
      contexts.set(info.id, { mode: 'paper', sessionId: 'paper:' + info.id, symbol: info, timeframe: saved?.timeframe ?? deps.timeframe.value })
      if (saved) {
        const rows = deps.journal!.records.value.filter(row => row.mode === 'paper' && row.symbol.id === info.id).sort((a, b) => a.createdAt - b.createdAt)
        target.restore({ pending: saved.state === 'pending' ? JSON.parse(JSON.stringify(saved.pending)) : undefined, position: saved.state === 'open' ? JSON.parse(JSON.stringify(saved.position)) : undefined,
          trades: rows.flatMap(row => JSON.parse(JSON.stringify(row.fills))), price: saved.lastPrice })
      }
      if (deps.journal) trackers.push(deps.journal.track(target, () => contexts.get(info.id), saved))
    }
    return accounts.get(info.id)!
  }
  function receive(info: ChartSymbol, price: number, time: number) {
    if (!disposed && Number.isFinite(price) && price > 0 && freshObservation(time) && time >= (observed.get(info.id)?.observedAt ?? -Infinity)) {
      observed.set(info.id, { price, observedAt: time }); accounts.get(info.id)?.quote(price, time)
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
  async function initialize() {
    if (!deps.journal) return
    return initialization ??= (async () => {
      loading.value = true
      try {
        await deps.journal!.ready
        if (disposed || !deps.journal!.available.value) return
        const rows = deps.journal!.records.value.filter(row => row.mode === 'paper')
        const ids = [...new Set(rows.map(row => row.symbol.id))]
        for (const id of ids) {
          const history = rows.filter(row => row.symbol.id === id).sort((a, b) => a.createdAt - b.createdAt)
          const saved = history.find(row => row.state === 'pending' || row.state === 'open') ?? history[history.length - 1]!
          const info = deps.symbols.value.find(info => info.id === id) ?? saved.symbol
          ensure(info, saved)
          if (saved.state === 'pending' || saved.state === 'open') { restored.value = true; subscribe(info) }
          const current = latestQuote(info)
          if (current) receive(info, current.price, current.observedAt)
        }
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
  function roundedPrice(price: number) {
    const tick = Number(symbol.value?.metadata?.mintick) || 0.00000001
    return Number((Math.round(price / tick) * tick).toPrecision(12))
  }
  async function place(side: Side, kind: OrderKind, price: number) {
    const info = symbol.value, cell = deps.workspace.value?.active, budget = amount.value
    if (disposed || loading.value || !info || !cell || hasOrder.value) return false
    if (!Number.isFinite(budget) || budget <= 0) { error.value = cw('replayInvalidOrder');return false }
    loading.value = true; error.value = ''
    try {
      if (deps.journal && (!deps.journal.available.value || deps.journal.error.value)) throw new Error(deps.journal.error.value || cw('browserStorageUnavailable'))
      const current = await executableQuote(info)
      if (disposed || deps.symbolId.value !== info.id || deps.workspace.value?.active !== cell) return false
      const entryPrice = kind === 'market' ? current.price : roundedPrice(price)
      const quantity = quantityForAmount(budget, entryPrice, Number(info.metadata?.mincontract))
      if (!(quantity > 0)) { error.value = cw('replayInvalidOrder'); return false }
      const target = ensure(info)
      contexts.set(info.id, { mode: 'paper', sessionId: 'paper:' + info.id, symbol: info, timeframe: deps.timeframe.value })
      const createdAt = Date.now()
      receive(info, current.price, current.observedAt)
      if (!target.place(side, kind, entryPrice, quantity, createdAt)) return false
      subscribe(info)
      await deps.journal?.flush()
      return true
    } catch (cause) { if (!disposed) error.value = cause instanceof Error ? cause.message : String(cause); return false }
    finally { loading.value = false }
  }
  async function close() {
    const info = symbol.value, target = account(), position = target.position
    if (disposed || loading.value || !info || !position) return false
    loading.value = true; error.value = ''
    try {
      const current = await executableQuote(info)
      if (disposed || deps.symbolId.value !== info.id) return false
      receive(info, current.price, current.observedAt)
      if (target.position === position) target.close(Date.now())
      await deps.journal?.flush()
      return true
    } catch (cause) { if (!disposed) error.value = cause instanceof Error ? cause.message : String(cause); return false }
    finally { loading.value = false }
  }
  function dispose() { disposed = true; for (const off of subscriptions.values()) off(); subscriptions.clear(); trackers.forEach(tracker => tracker.dispose()) }
  return { active, symbol, timeframe: deps.timeframe, amount, loading, error, restored, hasOrder, roundedPrice, place, close, initialize, dispose,
    get account() { return account() }, get chart() { return deps.workspace.value?.active.chart } }
}
export type WorkspacePaper = ReturnType<typeof createWorkspacePaper>
