import { ref } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { chartApi } from './api'
import { cw } from './locale'
import { capitalUnit, readPaperCapital, writePaperCapital } from './paperCapital'
import { writeCosts, validCosts, bookMarket, type ExecutionCosts } from './executionCosts'
import { writeMargin, marginAllowsFees, type MarginSettings } from './paperMargin'
import { createPaperPortfolio, type PaperDependencies } from './paperPortfolio'
import { createPaperQuotes } from './paperQuotes'
import { createPaperFunding } from './paperFunding'
import { createPaperOrders } from './paperOrders'

export function createWorkspacePaper(deps: PaperDependencies) {
  const life = { disposed: false, initialized: !deps.journal }
  const portfolio = createPaperPortfolio(deps, life)
  const { accounts, contexts, symbol, active, balances, group, capital, costs, margin, account, hasOrder, ensure } = portfolio
  const funding = createPaperFunding(portfolio, deps.journal, life)
  const { syncFunding, costError } = funding
  const quotes = createPaperQuotes(deps, portfolio, life, funding.scheduleFunding)
  const { receive, latestQuote, syncSubscriptions } = quotes
  const amount = ref(1000), loading = ref(!!deps.journal), error = ref(''), restored = ref(false)
  const restoreError = ref('')
  const stopAmountPreference = rememberPreferences('paper-trading', { amount }, { amount: value => value > 0 })
  const { roundedPrice, place, close, change } = createPaperOrders(
    deps, life, portfolio, funding, quotes, { amount, loading, error },
  )
  let initialization: Promise<void> | undefined
  async function initialize() {
    if (!deps.journal) return
    return initialization ??= (async () => {
      loading.value = true
      restoreError.value = error.value = ''
      try {
        await deps.journal!.ready
        if (life.disposed || !deps.journal!.available.value) return
        const { ids, restored: hasRestored } = await portfolio.restore()
        if (life.disposed) { portfolio.reset(); return }
        restored.value = hasRestored
        await Promise.allSettled([...accounts].map(([id, target]) => syncFunding(contexts.get(id)!.symbol, target)))
        if (life.disposed) return
        life.initialized=true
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
      } catch (cause) {
        if (!life.disposed) {
          error.value = cause instanceof Error ? cause.message : String(cause)
          if (!life.initialized) restoreError.value = error.value || cw('paperRestoreFailed')
        }
      }
      finally {
        loading.value = false
        if (!life.initialized) {
          initialization = undefined
          portfolio.reset()
          restored.value = false
        }
      }
    })()
  }
  function setInitialBalance(value: number) {
    if (!life.initialized || life.disposed || loading.value) return false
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
    if (!life.initialized || life.disposed || loading.value) return false
    error.value = ''
    if (account().position || account().pendingOrders.length) { error.value = cw('paperCostsLocked'); return false }
    if (!symbol.value || !validCosts(value)) { error.value = cw('paperInvalidCosts'); return false }
    if(value.mode==='book'&&!bookMarket(symbol.value)){error.value=cw('paperBookUnsupported');return false}
    if(!marginAllowsFees(margin.value, value.taker)){error.value=cw('paperInvalidMargin');return false}
    try { writeCosts(symbol.value, value) } catch { error.value = cw('paperCostsSaveFailed'); return false }
    ensure(symbol.value).costs = { ...value }; return true
  }
  function setMargin(value:MarginSettings){
    if (!life.initialized || life.disposed || loading.value) return false
    error.value=''
    if(account().position||account().pendingOrders.length){error.value=cw('paperCostsLocked');return false}
    if(!symbol.value||!marginAllowsFees(value, costs.value.taker)){error.value=cw('paperInvalidMargin');return false}
    try{writeMargin(symbol.value,value)}catch{error.value=cw('paperCostsSaveFailed');return false}
    ensure(symbol.value).margin={...value};return true
  }

  function dispose() {
    life.disposed = true
    stopAmountPreference()
    funding.dispose()
    quotes.dispose()
    portfolio.dispose()
  }
  return { active, symbol, timeframe: deps.timeframe, amount, capital, setInitialBalance, costs, setCosts, margin,setMargin,costError, loading, error, restored, restoreError, hasOrder, roundedPrice, place, close, change, initialize, dispose,
    get account() { return account() }, get chart() { return deps.workspace.value?.active.chart } }
}
export type WorkspacePaper = ReturnType<typeof createWorkspacePaper>
