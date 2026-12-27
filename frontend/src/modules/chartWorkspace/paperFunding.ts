import { ref } from 'vue'
import type { ChartSymbol } from './api'
import type { ReplayAccount } from './replayModel'
import type { PaperJournal } from './paperJournal'
import type { PaperLifetime, PaperPortfolio } from './paperPortfolio'
import { paperStore } from '@/modules/personal/browserPaperStore'
import { loadFundingHistory } from './fundingHistory'
import { cw } from './locale'

export function createPaperFunding(
  { accounts, contexts }: Pick<PaperPortfolio, 'accounts' | 'contexts'>,
  journal: PaperJournal | undefined, life: PaperLifetime,
) {
  const costError = ref('')
  const fundingRequests = new Map<string, Promise<void>>(), fundingChecked = new Map<string, number>()
  const fundingAbort = new AbortController()
  let fundingTimer: ReturnType<typeof setTimeout> | undefined
  async function syncFunding(info: ChartSymbol, target: Pick<ReplayAccount, 'entryLedger' | 'applyFunding'>) {
    const since = Math.min(...target.entryLedger.filter(entry => entry.fundingEnabled).map(entry => entry.fundingSince ?? entry.time))
    if (!Number.isFinite(since) || life.disposed) return
    const pending = fundingRequests.get(info.id)
    if (pending) return pending
    const end = Date.now(), start = Math.max(since, (fundingChecked.get(info.id) ?? since) - 86_400_000)
    const operation = (async () => {
      const rates = await loadFundingHistory(info, start, end, fundingAbort.signal)
      if (life.disposed) return
      for (const rate of rates) target.applyFunding(rate)
      await journal?.flush()
      await paperStore.fundingChecked(info.id, end)
      fundingChecked.set(info.id, end); costError.value = ''
    })()
    fundingRequests.set(info.id, operation)
    try { await operation } catch (cause) { if (!life.disposed) costError.value = cw('paperFundingFailed') + ' ' + (cause instanceof Error ? cause.message : String(cause)); throw cause }
    finally { fundingRequests.delete(info.id) }
  }
  function scheduleFunding() {
    if (life.disposed || fundingTimer !== undefined) return
    const needs = [...accounts].filter(([, target]) => target.entryLedger.some(entry => entry.fundingEnabled) &&
      (target.position || target.trades.some(trade => trade.exitedAt > Date.now() - 86_400_000)))
    if (!needs.length) return
    fundingTimer = setTimeout(() => {
      fundingTimer = undefined
      void Promise.allSettled(needs.map(([id, target]) => syncFunding(contexts.get(id)!.symbol, target))).then(scheduleFunding)
    }, 60_000)
  }

  function dispose() {
    fundingAbort.abort()
    clearTimeout(fundingTimer)
  }
  return { syncFunding, scheduleFunding, costError, dispose }
}

export type PaperFunding = ReturnType<typeof createPaperFunding>
