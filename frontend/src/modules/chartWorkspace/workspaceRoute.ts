import { watch, type Ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { supportsTimeframe } from './intervals.mjs'
import { velaTimeframe } from './marketIdentity'
import type { createWorkspaceChart } from './workspaceChart'

export function chartWorkspaceLink(symbol: string, timeframe: string) {
  return { name: 'Dashboard', query: { symbol, timeframe }, state: { openChart: true } }
}

export function useWorkspaceRoute(chart: ReturnType<typeof createWorkspaceChart>, loading: Ref<boolean>,
    active: () => boolean, fail: (error: unknown) => void) {
  const { workspace, selectSymbol, activeSymbol, activeSymbolId, setPeriod } = chart
  const route = useRoute(), history = useRouter().options.history
  let applied: { key: string; entry: unknown } | undefined
  async function applyRouteSelection() {
    if (!active() || loading.value || !workspace.value || route.name !== 'Dashboard') return
    const symbol = typeof route.query.symbol === 'string' ? route.query.symbol : ''
    const period = typeof route.query.timeframe === 'string' ? route.query.timeframe : ''
    const key = JSON.stringify([symbol, period])
    // Returning to a cached URL preserves manual edits. Opening a market
    // link in a new history entry explicitly selects that chart again.
    const entry = history.state?.position ?? route.query
    if (!symbol || (key === applied?.key && (!history.state?.openChart || applied.entry === entry))) return
    const selection = { key, entry }
    applied = selection
    await selectSymbol(symbol)
    if (!active() || selection !== applied || activeSymbolId.value !== symbol) return
    if (period && supportsTimeframe(activeSymbol.value,period)) await setPeriod(velaTimeframe(period))
  }
  watch(() => [route.name, route.query.symbol, route.query.timeframe, loading.value], () => { void applyRouteSelection().catch(fail) })
  return applyRouteSelection
}
