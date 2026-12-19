import { sharedMarketStream, type MarketBarMessage } from '../chartData/marketStream'
import { freshAlertQuote } from '../chartData/quoteFreshness'
import { researchAll, researchTransaction } from '@/modules/personal/browserResearchStore'
import { evaluateBrowserPriceAlerts } from './browserResearch'
import type { ResearchAlertResponse } from './contracts'

/** App-owned subscriptions survive chart switches, hidden tabs and navigation. */
export function createBrowserPriceAlerts(triggered: () => void,
  onRules?: (market: boolean, technical: boolean) => void) {
  const subscriptions = new Map<string, () => void>(), previous = new Map<string, MarketBarMessage>()
  const channel = typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('opentrading:price-alerts')
  let rules: ResearchAlertResponse[] = [], disposed = false
  let refreshRequest: Promise<void> | undefined, refreshAgain = false
  let pending = Promise.resolve()

  function receive(message: MarketBarMessage) {
    if (disposed || !freshAlertQuote({ id: message.symbol, updated_at: message.observed_at })) return
    const prior = previous.get(message.symbol)
    if (prior && (message.observed_at! < prior.observed_at! || message.bar.time < prior.bar.time)) return
    previous.set(message.symbol, message)
    if (!message.live && !message.symbol.startsWith('index:')) return
    const snapshots = rules.filter(rule => rule.configuration?.chartSymbolId === message.symbol)
    const receivedAt = Date.now()
    // Do not collapse ticks to the latest price: an out-and-back move matters.
    pending = pending.then(async () => {
      if (disposed) return
      if (await evaluateBrowserPriceAlerts(message, snapshots, prior, receivedAt)) {
        triggered(); channel?.postMessage('triggered'); refreshQuietly()
      }
    }).catch(() => { /* The next tick/poll retries after a transient storage failure. */ })
  }
  async function refresh() {
    if (disposed) return
    if (refreshRequest) { refreshAgain = true; return refreshRequest }
    refreshRequest = (async () => {
      do {
        refreshAgain = false
        const current = await researchTransaction('readonly', tx => researchAll(tx, 'alerts', 'enabled', 1))
        if (disposed) return
        onRules?.(current.some(rule => !rule.configuration?.technical),
          current.some(rule => !!rule.configuration?.technical || !!rule.configuration?.expiresAt))
        rules = current.filter(rule => rule.configuration?.chartSymbolId&&!rule.configuration?.technical)
        const symbols = new Set(rules.map(rule => String(rule.configuration!.chartSymbolId)))
        for (const [symbol, release] of subscriptions) if (!symbols.has(symbol)) {
          release(); subscriptions.delete(symbol); previous.delete(symbol)
        }
        for (const symbol of symbols) if (!subscriptions.has(symbol)) {
          const timeframe = /^(fx|commodity):/.test(symbol) ? '1d' : '1m'
          subscriptions.set(symbol, sharedMarketStream.subscribe(symbol, timeframe, {
            bar: receive, status() {}, reset: () => { previous.delete(symbol) },
          }))
        }
      } while (refreshAgain && !disposed)
    })().finally(() => { refreshRequest = undefined })
    return refreshRequest
  }
  const refreshQuietly = () => { void refresh().catch(() => {}) }
  const changed = () => { channel?.postMessage('rules'); refreshQuietly() }
  if (channel) channel.onmessage = event => { if (event.data === 'triggered') triggered(); refreshQuietly() }
  window.addEventListener('opentrading:alerts-changed', changed)
  window.addEventListener('online', refreshQuietly)
  window.addEventListener('opentrading:personal-sync', refreshQuietly)
  refreshQuietly()
  return {
    refresh: refreshQuietly,
    soundEnabled: () => rules.some(rule => rule.notificationChannels?.includes('sound')),
    dispose() {
      disposed = true; channel?.close()
      window.removeEventListener('opentrading:alerts-changed', changed)
      window.removeEventListener('online', refreshQuietly)
      window.removeEventListener('opentrading:personal-sync', refreshQuietly)
      for (const release of subscriptions.values()) release()
      subscriptions.clear(); previous.clear()
    },
  }
}
