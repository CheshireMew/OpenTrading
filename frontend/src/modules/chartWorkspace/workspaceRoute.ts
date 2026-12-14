import { watch, type Ref } from 'vue'
import { useRoute } from 'vue-router'
import { supportsTimeframe } from './intervals.mjs'
import { velaTimeframe } from './provider'
import type { createWorkspaceChart } from './workspaceChart'

export function useWorkspaceRoute(chart: ReturnType<typeof createWorkspaceChart>, loading: Ref<boolean>,
    active: () => boolean, fail: (error: unknown) => void) {
  const { workspace, selectSymbol, activeSymbol, activeSymbolId, setPeriod } = chart
  const route = useRoute()
  let routeSelection = ''
  async function applyRouteSelection() {
    if (!active() || loading.value || !workspace.value || route.name !== 'Dashboard') return
    const symbol = typeof route.query.symbol === 'string' ? route.query.symbol : ''
    const period = typeof route.query.timeframe === 'string' ? route.query.timeframe : ''
    const selection = JSON.stringify([symbol, period])
    if (!symbol || selection === routeSelection) return
    routeSelection = selection
    await selectSymbol(symbol)
    if (!active() || selection !== routeSelection || activeSymbolId.value !== symbol) return
    if (supportsTimeframe(activeSymbol.value,period)) await setPeriod(velaTimeframe(period))
  }
  watch(() => [route.name, route.query.symbol, route.query.timeframe, loading.value], () => { void applyRouteSelection().catch(fail) })
  return applyRouteSelection
}
