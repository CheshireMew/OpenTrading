import type { Ref } from 'vue'
import type { Side, OrderKind, OrderProtection } from './replayModel'
import type { PaperDependencies, PaperLifetime, PaperPortfolio } from './paperPortfolio'
import type { PaperQuotes } from './paperQuotes'
import type { PaperFunding } from './paperFunding'
import { capitalUnit, readPaperCapital } from './paperCapital'
import { readCosts } from './executionCosts'
import { readMargin } from './paperMargin'
import { sizeTrade, roundToTick } from './replayQuantity'
import { cw } from './locale'

export function createPaperOrders(
  deps: Pick<PaperDependencies, 'workspace' | 'journal' | 'symbolId' | 'timeframe'>,
  life: PaperLifetime,
  portfolio: PaperPortfolio,
  { syncFunding, scheduleFunding }: PaperFunding,
  { executableBook, executableQuote, receive, syncSubscriptions }: PaperQuotes,
  state: { amount: Ref<number>; loading: Ref<boolean>; error: Ref<string> },
) {
  const { amount, loading, error } = state
  const { accounts, account, symbol, contexts, capitalFor, balances, group, ensure, costs, margin,
    needsMarks, marksReady } = portfolio
  const roundedPrice = (price: number) => roundToTick(price, symbol.value?.metadata?.mintick)
  // Reserve the command before waiting for the shared capital lock. A second
  // click must not queue another order while the journal is still flushing.
  async function guarded(operation: () => Promise<boolean>): Promise<boolean> {
    const info = symbol.value
    if (life.disposed || !life.initialized || loading.value) {
      if (!life.initialized && !error.value) error.value = cw('browserStorageUnavailable')
      return false
    }
    loading.value = true
    error.value = ''
    try {
      if (!info || !deps.journal) return await operation()
      const unit = capitalUnit(info)
      return await deps.journal.withCapital(unit, async () => {
        if (life.disposed || deps.symbolId.value !== info.id) return false
        const stored = readPaperCapital()[unit]
        if (stored !== undefined && stored !== balances.value[unit] && capitalFor(unit).canConfigure) {
          balances.value = { ...balances.value, [unit]: stored }
          for (const target of group(unit)) target.initialBalance = stored
        }
        return operation()
      })
    } catch (cause) {
      if (!life.disposed && deps.symbolId.value === info?.id) {
        error.value = cause instanceof Error ? cause.message : String(cause)
      }
      return false
    } finally {
      loading.value = false
    }
  }

  function change(operation: (time: number) => boolean, requiresQuote = true) {
    const info = symbol.value, target = account(), owner = target.order
    return guarded(async () => {
      if (!info || !owner || target !== account() || target.order !== owner) return false
      if (requiresQuote) {
        await syncFunding(info, target)
        const quote = target.costs.mode === 'book' ? await executableBook(info, target) : await executableQuote(info)
        if (life.disposed || account() !== target || deps.symbolId.value !== info.id) return false
        receive(info, quote.price, quote.observedAt)
        if (target.order !== owner) throw Error(cw('paperPositionChanged'))
        if (!target.canMatchEntry?.()) throw Error(cw('alertQuoteUnavailable'))
      }
      const ok = operation(Date.now())
      syncSubscriptions()
      await deps.journal?.flush()
      return ok
    })
  }
  function place(side: Side, kind: OrderKind, price: number, protection: OrderProtection = {}) {
    return guarded(()=>placeOrder(side,kind,price,protection))
  }
  async function placeOrder(side: Side, kind: OrderKind, price: number, protection: OrderProtection) {
    const info = symbol.value, cell = deps.workspace.value?.active, budget = amount.value
    const existingPosition = account().position
    const plan = { ...protection }
    if (life.disposed || !info || !cell) return false
    if (account().side !== undefined && account().side !== side && !account().position) { error.value = cw('paperOppositeSide'); return false }
    if (!Number.isFinite(budget) || budget <= 0) { error.value = cw('replayInvalidOrder');return false }
    if (deps.journal && (!deps.journal.available.value || deps.journal.error.value)) throw new Error(deps.journal.error.value || cw('browserStorageUnavailable'))
    let target=accounts.get(info.id)
    const mode=target?.position||target?.pendingOrders.length?target.costs.mode:readCosts(info).mode
    if(mode==='book')target??=ensure(info)
    if(target?.entryLedger.some(entry=>entry.fundingEnabled))await syncFunding(info,target)
    const current = mode==='book'?await executableBook(info,target!):await executableQuote(info)
    if (life.disposed || deps.symbolId.value !== info.id || deps.workspace.value?.active !== cell) return false
    target??=ensure(info)
    if(!target.position&&!target.pendingOrders.length){target.costs=readCosts(info);target.margin=readMargin(info);target.pointValue=Number(info.metadata?.pointvalue??1)}
    const entryPrice = kind === 'market' ? current.price : roundedPrice(price)
    const quantity = sizeTrade({
      amount: budget, side, kind, price: entryPrice, current: current.price, position: existingPosition,
      costs: costs.value, margin: margin.value, minContract: info.metadata?.mincontract,
      pointValue: target.pointValue, liquidity: target.liquidity,
    })
    if (!(quantity > 0)) { error.value = cw('replayInvalidOrder'); return false }
    if (life.disposed || deps.symbolId.value !== info.id) return false
    contexts.set(info.id, { mode: 'paper', sessionId: 'paper:' + info.id, symbol: info, timeframe: deps.timeframe.value })
    const createdAt = Date.now()
    receive(info, current.price, current.observedAt)
    if (existingPosition && target.position !== existingPosition) { error.value = cw('paperPositionChanged'); return false }
    const unit = capitalUnit(info)
    if ((!existingPosition || existingPosition.side === side) && (target.margin.mode === 'cross' || needsMarks(unit)) && !marksReady(unit)) {
      error.value = cw('alertQuoteUnavailable'); return false
    }
    if (!target.place(side, kind, entryPrice, quantity, createdAt, plan)) { error.value = cw(target.lastError || 'replayInvalidOrder'); return false }
    syncSubscriptions()
    await deps.journal?.flush()
    scheduleFunding()
    return true
  }
  function close(quantity?: number) { return guarded(()=>closeOrder(quantity)) }
  async function closeOrder(quantity?: number) {
    const info = symbol.value, target = account(), position = target.position
    if (life.disposed || !info || !position) return false
    await syncFunding(info, target)
    const current = target.costs.mode==='book'?await executableBook(info,target):await executableQuote(info)
    if (life.disposed || deps.symbolId.value !== info.id) return false
    receive(info, current.price, current.observedAt)
    if (target.position === position&&!target.close(Date.now(), 'manual', current.price, quantity ?? target.position.quantity)){error.value=cw(target.lastError||'replayInvalidOrder');return false}
    syncSubscriptions()
    await deps.journal?.flush()
    return true
  }
  return { roundedPrice, place, change, close }
}
