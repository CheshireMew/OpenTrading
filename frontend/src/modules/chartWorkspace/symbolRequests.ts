import type { ChartSymbol } from './api'

// Provider registries are independent, but their catalog reads need not be.
// Failures and empty discoveries stay retryable; explicit refresh skips the TTL.
export function createSymbolRequests(fetch: (symbol?: string, wait?: boolean) => Promise<ChartSymbol[]>) {
  const entries = new Map<string, { pending?: Promise<ChartSymbol[]>; result?: ChartSymbol[]; at: number }>()
  return (symbol?: string, options: { waitForRefresh?: boolean } = {}) => {
    const key = JSON.stringify([symbol ?? '', !!options.waitForRefresh])
    const cached = entries.get(key)
    if (cached?.pending) return cached.pending
    if (!options.waitForRefresh && cached?.result && Date.now() - cached.at < 60_000) return Promise.resolve(cached.result)
    const entry = { at: 0 } as { pending?: Promise<ChartSymbol[]>; result?: ChartSymbol[]; at: number }
    entries.delete(key); entries.set(key, entry)
    entry.pending = fetch(symbol, options.waitForRefresh).then(result => {
      if (result.length) { entry.result = result; entry.at = Date.now() }
      return result
    }).finally(() => {
      entry.pending = undefined
      if (!entry.result || options.waitForRefresh) entries.delete(key)
      for (const [oldKey, old] of entries) { if (entries.size <= 128) break; if (!old.pending) entries.delete(oldKey) }
    })
    return entry.pending
  }
}
