import { useI18n } from 'vue-i18n'
import type { useBinanceMarketPage } from './useBinanceMarketPage'
import { scoreSource, type BinanceMarketRow, type BinanceSpread, type MarketSortField } from './binanceMarketShared'

type Formatters = Pick<ReturnType<typeof useBinanceMarketPage>,
  'formatPrice' | 'formatCompact' | 'detailItem' | 'linkFor' | 'formatSigned' | 'valueTone' | 'formatMarketLabel'>

const quotePrice = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 })
const quoteVolume = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 })

export function useBinanceRowFormat({
  formatPrice, formatCompact, detailItem, linkFor, formatSigned, valueTone, formatMarketLabel,
}: Formatters) {
  const { t } = useI18n()
  function spreadHint(spread: BinanceSpread) {
    const headline = t(spread.percent > 0 ? 'binanceMarket.premium' : 'binanceMarket.discount', {
      percent: Math.abs(spread.percent).toFixed(2),
    })
    const prices = t('binanceMarket.spreadPrices', {
      spot: quotePrice.format(spread.spot), perpetual: quotePrice.format(spread.perpetual),
    })
    const title = [
      Math.abs(spread.percent) > 10 ? t('binanceMarket.extremeSpread', { headline }) : headline,
      prices,
      spread.units > 1 ? t('binanceMarket.spreadUnits', { units: spread.units }) : '',
    ].filter(Boolean).join('\n')
    return { title, 'aria-label': title }
  }
  function pairPrice(item: BinanceMarketRow) {
    const value = item.mark_price ?? item.last_price
    if (value == null) return '--'
    return item.quote_asset === 'USDT' ? formatPrice(value) : `${quotePrice.format(value)} ${item.quote_asset}`
  }
  function formatAmount(value: number | null | undefined, quote: string) {
    if (value == null) return '--'
    return quote === 'USDT' ? formatCompact(value) : `${quoteVolume.format(value)} ${quote}`
  }
  function formatDetailAmount(value: number | null | undefined) {
    return formatAmount(value, detailItem.value?.quote_asset ?? 'USDT')
  }
  function turnoverHint(item: BinanceMarketRow) {
    const history = item.turnover_comparison
    if (!history) return ''
    return t('binanceMarket.turnoverComparison', {
      days: history.days,
      median: formatAmount(history.median_quote_volume, item.quote_asset),
      threshold: history.threshold_usdt.toLocaleString('en-US', { maximumFractionDigits: 0 }),
    })
  }
  function formatMetric(item: BinanceMarketRow, field: MarketSortField) {
    if (field === 'correlation' || field === 'beta') return linkFor(item)?.[field]?.toFixed(2) ?? '—'
    if (field === 'quote_volume') return formatAmount(item.quote_volume, item.quote_asset)
    return formatSigned(item[field], field === 'funding_rate_pct' ? 4 : 2)
  }
  function metricTone(item: BinanceMarketRow, field: MarketSortField) {
    if (field === 'correlation' || field === 'beta') return ''
    return field === 'quote_volume' ? '' : valueTone(item[field])
  }
  function sourceHint(item: BinanceMarketRow) {
    const source = scoreSource(item)
    return source === item ? undefined : t('binanceMarket.sharedScore', { market: formatMarketLabel(source) })
  }

  return { spreadHint, pairPrice, formatDetailAmount, turnoverHint, formatMetric, metricTone, sourceHint }
}
