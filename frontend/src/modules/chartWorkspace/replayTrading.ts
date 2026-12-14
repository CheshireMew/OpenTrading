import { computed, reactive, ref, type Ref } from 'vue'
import { type ChartSymbol } from './api'
import { ReplayAccount, type Side, type OrderKind, type OrderProtection } from './replayModel'
import { paperCapital } from './paperCapital'
import { sizeTrade, roundToTick } from './replayQuantity'
import { cw } from './locale'
import type { PaperJournal } from './paperJournal'
import { readCosts, writeCosts, validCosts, type ExecutionCosts, type FundingRate } from './executionCosts'
import { loadFundingHistory } from './fundingHistory'
import { readMargin, writeMargin, validMargin, type MarginSettings } from './paperMargin'

export function createReplayTrading(deps: {
  journal?: PaperJournal
  symbol: Ref<ChartSymbol | undefined>
  active: Ref<boolean>; loading: Ref<boolean>; error: Ref<string>; now: Ref<number>
  readonly ceiling: number
  readonly signal: AbortSignal
  pause(): void
  changed(): void
}) {
  const { symbol, active, loading, error, now, pause, changed } = deps
  const amount = ref(1000)
  const account = reactive(new ReplayAccount())
  const costs = computed(() => account.costs), costError = ref('')
  const margin=computed(()=>account.margin)
  function setMargin(value:MarginSettings){
    error.value=''
    if(account.position||account.pendingOrders.length){error.value=cw('paperCostsLocked');return false}
    if(!symbol.value||!validMargin(value)||value.mode!=='cash'&&value.maintenance+account.costs.taker>=1/value.leverage){error.value=cw('paperInvalidMargin');return false}
    try{writeMargin(symbol.value,value)}catch{error.value=cw('paperCostsSaveFailed');return false}
    account.margin={...value};changed();return true
  }
  let fundingRates: FundingRate[] = [], fundingIndex = 0
  async function setCosts(value: ExecutionCosts) {
    if (account.position || account.pendingOrders.length) { error.value = cw('paperCostsLocked'); return false }
    if (!symbol.value || !validCosts(value)||value.mode==='book') { error.value = cw('paperInvalidCosts'); return false }
    if(account.margin.mode!=='cash'&&account.margin.maintenance+value.taker>=1/account.margin.leverage){error.value=cw('paperInvalidMargin');return false}
    const signal = deps.signal, info = symbol.value
    loading.value = true; pause()
    try {
      const rates = value.funding && !account.costs.funding ? await loadFundingHistory(info, now.value, deps.ceiling, signal) : undefined
      if (signal.aborted) return false
      writeCosts(info, value)
      if (rates) { fundingRates = rates; fundingIndex = 0 }
      account.costs = { ...value }; error.value = ''; return true
    } catch (cause) { error.value = cause instanceof Error ? cause.message : cw('paperCostsSaveFailed'); return false }
    finally { if (!signal.aborted) {loading.value = false;changed()} }
  }
  const capital = computed(() => paperCapital([account], account.initialBalance))
  function setInitialBalance(value: number) {
    if (!capital.value.canConfigure) { error.value = cw('paperCapitalLocked'); return false }
    if (!Number.isFinite(value) || value <= 0 || value + account.realized < 0) { error.value = cw('paperInvalidCapital'); return false }
    account.initialBalance = value; error.value = ''; changed(); return true
  }
  const roundedPrice = (price: number) => roundToTick(price, symbol.value?.metadata?.mintick)
  const hasOrder = computed(() => !!(account.draft || account.pending || account.position))
  function place(side: Side, kind: OrderKind, price = account.price, protection: OrderProtection = {}) {
    if (!active.value || loading.value) return false
    if (deps.journal && (!deps.journal.available.value || deps.journal.error.value)) { error.value = deps.journal.error.value || cw('browserStorageUnavailable'); return false }
    const entryPrice = kind === 'market' ? account.price : roundedPrice(price)
    const quantity = sizeTrade({
      amount: amount.value, side, kind, price: entryPrice, current: account.price, position: account.position,
      costs: account.costs, margin: account.margin, minContract: symbol.value?.metadata?.mincontract,
      pointValue: account.pointValue,
    })
    const placed = account.place(side, kind, entryPrice, quantity, now.value, protection)
    error.value = placed ? '' : cw(account.lastError || 'replayInvalidOrder')
    return placed
  }
  async function prepareTrading(info: ChartSymbol, startAt: number, signal: AbortSignal) {
    const settings = { ...readCosts(info), mode: undefined }
    const settlements = settings.funding ? await loadFundingHistory(info, startAt, deps.ceiling, signal) : []
    return (initialPrice: number) => {
      account.reset(initialPrice)
      account.pointValue = Number(info.metadata?.pointvalue ?? 1)
      account.costs = settings
      account.margin = readMargin(info)
      fundingRates = settlements
      fundingIndex = 0
      costError.value = ''
    }
  }
  function settleFunding() {
    while (fundingRates[fundingIndex] && fundingRates[fundingIndex]!.time <= now.value) {
      account.applyFunding(fundingRates[fundingIndex++]!)
    }
    account.checkMargin(now.value)
  }
  return {
    account, amount, capital, setInitialBalance, costs, setCosts, costError, margin, setMargin,
    roundedPrice, place, hasOrder, prepareTrading, settleFunding,
  }
}
