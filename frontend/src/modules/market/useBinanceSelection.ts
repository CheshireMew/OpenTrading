import { useI18n } from 'vue-i18n'
import type { useBinanceMarketPage } from './useBinanceMarketPage'
import { computed } from 'vue'
import type { BinanceInstrument, BinanceMarketRow } from './binanceMarketShared'

type SelectionInputs = Pick<ReturnType<typeof useBinanceMarketPage>,
  'marketFilter' | 'displaySymbol' | 'formatMarketLabel' | 'chartDialog' | 'chartSymbol' | 'toItemKey' | 'rows'>

export function useBinanceSelection({
  marketFilter, displaySymbol, formatMarketLabel, chartDialog, chartSymbol, toItemKey, rows,
}: SelectionInputs) {
  const { t } = useI18n()
  function rowMarkets(item: BinanceMarketRow): BinanceInstrument[] {
    if (marketFilter.value !== 'all' || !item.alternate) return [item]
    return item.market === 'usdm' ? [item, item.alternate] : [item.alternate, item]
  }
  function chartLabel(item: BinanceInstrument) {
    return t('workspaceViews.openDetail', { name: displaySymbol(item.symbol) + ' · ' + formatMarketLabel(item) })
  }
  function isCurrentChart(item: BinanceInstrument) {
    return chartDialog.value.open && chartSymbol.value === item.symbol && chartDialog.value.market === item.market
  }
  function isChosen(item: BinanceInstrument) {
    const { open, selectionKey } = chartDialog.value
    return open && (selectionKey ? selectionKey === toItemKey(item) : isCurrentChart(item))
  }
  function isSelected(item: BinanceMarketRow) {
    return rowMarkets(item).some(isChosen)
  }
  const chartRow = computed(() => rows.value.find(isCurrentChart))

  return { chartRow, rowMarkets, chartLabel, isCurrentChart, isChosen, isSelected }
}
