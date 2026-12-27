<template>
  <div
    v-if="open"
    :class="inline ? 'binance-inline-chart' : 'fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-2 backdrop-blur-sm sm:p-4'"
    @click.self="!inline && $emit('close')"
  >
    <section
      ref="dialogRef"
      :role="inline ? 'region' : 'dialog'"
      :aria-modal="inline ? undefined : true"
      aria-labelledby="binance-chart-dialog-title"
      aria-describedby="binance-chart-market"
      tabindex="-1"
      class="flex h-[min(88dvh,820px)] w-full max-w-7xl flex-col overflow-hidden border border-[var(--ui-borderStrong)] bg-[var(--ui-panel)] shadow-2xl outline-none dark:border-slate-700 dark:bg-slate-800"
    >
      <header class="binance-chart-toolbar">
        <h3 id="binance-chart-dialog-title" class="sr-only" aria-live="polite">{{ title }}</h3>
        <span id="binance-chart-market" class="sr-only">{{ marketLabel }} · {{ timeframe }}</span>
        <slot name="navigation" />
        <div class="binance-periods" role="group" :aria-label="t('chartWorkspace.timeframe')">
          <button v-for="period in periods" :key="period" type="button" :aria-pressed="timeframe === period"
            @click="timeframe = period">{{ period }}</button>
        </div>
        <select v-model="timeframe" class="app-control binance-period-select" :aria-label="t('chartWorkspace.timeframe')">
          <option v-for="period in periods" :key="period" :value="period">{{ period }}</option>
        </select>
        <div class="binance-chart-tools">
          <div ref="toolbarHost" class="binance-native-tools vela-ui" />
          <button v-if="inline && hasSidePanel" type="button" class="app-button-secondary binance-details-toggle"
            :aria-expanded="detailsOpen" @click="detailsOpen = !detailsOpen">
            {{ t('binanceMarket.chartDetails') }}
          </button>
          <AddToResearchButton
            v-if="symbol"
            :symbol="symbol"
            asset-class="crypto"
            :display-name="title"
            :source-context="{ route: '/indicators/binance-market', marketLabel, timeframe }"
          />
          <RouterLink :to="chartWorkspaceLink(chartSymbol, timeframe)"
            class="app-icon-button" :aria-label="t('chartControls.openWorkspace')" :title="t('chartControls.openWorkspace')">
            <ArrowTopRightOnSquareIcon class="h-5 w-5" />
          </RouterLink>
        </div>
        <button type="button" class="app-icon-button binance-chart-close"
          :aria-label="t(inline ? 'binanceMarket.collapseChart' : 'binanceMarket.close')"
          :title="t(inline ? 'binanceMarket.collapseChart' : 'binanceMarket.close')"
          @click="$emit('close')">
          <XMarkIcon class="h-5 w-5" />
        </button>
      </header>

      <AppFeedback :message="contractDetailError" :active="open" />
      <div class="binance-chart-body grid min-h-0 flex-1 overflow-y-auto bg-[var(--ui-panel)] lg:overflow-hidden" :class="{ 'lg:grid-cols-[minmax(0,1fr)_460px]': !inline && hasSidePanel }">
        <div class="binance-chart-plot relative min-h-[320px] sm:min-h-[420px]">
          <MarketChart v-if="toolbarHost" price-alerts indicator-layout="binance-market-indicators" :volume="false" :toolbar-host="toolbarHost"
            :symbol="chartSymbol" :timeframe="timeframe" :title="title" :preview="preview" />
        </div>

        <aside v-if="hasSidePanel && (!inline || detailsOpen)" class="border-t border-slate-800 bg-white p-5 dark:bg-slate-800 lg:overflow-y-auto lg:border-l lg:border-t-0">
          <slot name="linkage" />
          <div v-if="monitorItem" class="flex items-start justify-between gap-3">
            <div>
              <p class="text-sm text-slate-500 dark:text-slate-400">{{ renderFollowStatus(monitorItem.follow_status) }}</p>
              <h4 class="mt-1 text-lg font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.tables.monitor') }}</h4>
            </div>
            <span class="inline-flex rounded-full px-3 py-1 text-xs font-semibold ring-1" :class="renderVerdictTone(monitorItem.verdict)">
              {{ renderVerdict(monitorItem.verdict) }}
            </span>
          </div>

          <p v-if="monitorItem?.score_source_market" class="mt-2 text-xs app-muted">
            {{ t('binanceMarket.sharedScore', { market: t('binanceMarket.market.' + monitorItem.score_source_market) }) }}
          </p>
          <div v-if="monitorItem" class="mt-5 grid grid-cols-2 gap-3">
            <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
              <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.change24hShort') }}</div>
              <div class="mt-2 text-lg font-semibold" :class="renderValueTone(monitorItem.price_change_pct)">{{ renderSigned(monitorItem.price_change_pct) }}</div>
            </div>
            <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
              <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.quoteVolume') }}</div>
              <div class="mt-2 text-lg font-semibold text-slate-900 dark:text-white">{{ renderCompact(monitorItem.quote_volume) }}</div>
            </div>
            <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
              <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.naturalScore') }}</div>
              <div class="mt-2 text-lg font-semibold text-slate-900 dark:text-white">{{ renderScore(monitorItem.natural_score) }}</div>
            </div>
            <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
              <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.momentumScore') }}</div>
              <div class="mt-2 text-lg font-semibold text-slate-900 dark:text-white">{{ renderScore(monitorItem.momentum_score) }}</div>
            </div>
          </div>

          <div v-if="monitorItem" class="mt-5 space-y-3 border border-[var(--ui-border)] bg-white p-4 text-stone-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white">
            <div class="flex items-center justify-between gap-4 text-sm">
              <span class="text-slate-500 dark:text-slate-400">5m / 1h</span>
              <span>{{ renderSigned(monitorItem.change_5m_pct) }} / {{ renderSigned(monitorItem.change_1h_pct) }}</span>
            </div>
            <div class="flex items-center justify-between gap-4 text-sm">
              <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.distanceFromHigh') }}</span>
              <span :class="renderValueTone(monitorItem.pullback_from_high_pct, false)">{{ renderSigned(monitorItem.pullback_from_high_pct) }}</span>
            </div>
            <div class="flex items-center justify-between gap-4 text-sm">
              <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.ema20Gap') }}</span>
              <span>{{ renderSigned(monitorItem.ema20_gap_5m_pct) }} / {{ renderSigned(monitorItem.ema20_gap_1h_pct) }}</span>
            </div>
            <div class="flex items-center justify-between gap-4 text-sm">
              <span class="text-slate-500 dark:text-slate-400">RSI</span>
              <span>{{ renderSigned(monitorItem.rsi_5m, 1, '', false) }} / {{ renderSigned(monitorItem.rsi_1h, 1, '', false) }}</span>
            </div>
            <div class="flex items-center justify-between gap-4 text-sm" v-if="monitorItem.funding_rate_pct !== null && monitorItem.funding_rate_pct !== undefined">
              <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.funding') }}</span>
              <span :class="renderValueTone(monitorItem.funding_rate_pct)">{{ renderSigned(monitorItem.funding_rate_pct, 3) }}</span>
            </div>
          </div>

          <div v-if="monitorItem" class="mt-5">
            <h5 class="text-sm font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.columns.basis') }}</h5>
            <div class="mt-3 flex flex-wrap gap-2">
              <span
                v-for="reason in monitorItem.reasons || []"
                :key="reason"
                class="border border-[#b8d2c4] bg-[#edf3ee] px-3 py-1.5 text-sm text-[#0f6b4f] dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
              >
                {{ renderReason(reason) }}
              </span>
            </div>
          </div>

          <div v-if="contractDetailLoading" class="mt-5 border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 text-sm text-slate-500 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-400">
            {{ t('binanceMarket.contractDetail.loading') }}
          </div>

          <section v-if="contractDetail" class="mt-5 space-y-4">
            <div>
              <h4 class="text-lg font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.contractDetail.title') }}</h4>
            </div>

            <div class="grid grid-cols-2 gap-3">
              <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
                <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.oi') }}</div>
                <div class="mt-2 text-lg font-semibold text-slate-900 dark:text-white">{{ renderCompact(latestOpenInterest?.sum_open_interest_value) }}</div>
              </div>
              <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
                <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.oi24h') }}</div>
                <div class="mt-2 text-lg font-semibold" :class="renderValueTone(openInterestChange24h)">{{ renderSigned(openInterestChange24h) }}</div>
              </div>
              <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
                <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.takerBuySell') }}</div>
                <div class="mt-2 text-lg font-semibold text-slate-900 dark:text-white">{{ renderSigned(latestTakerVolume?.buy_sell_ratio, 2, '', false) }}</div>
              </div>
              <div class="border border-[var(--ui-border)] bg-[var(--ui-panel)] px-4 py-3 dark:border-slate-700 dark:bg-slate-900/70">
                <div class="text-xs uppercase tracking-[0.18em] app-muted">{{ t('binanceMarket.columns.basisPremium') }}</div>
                <div class="mt-2 text-lg font-semibold" :class="renderValueTone(latestBasisRatePct)">{{ renderSigned(latestBasisRatePct, 3) }}</div>
              </div>
            </div>

            <div class="space-y-2 border border-[var(--ui-border)] bg-white p-4 text-stone-900 dark:border-slate-700 dark:bg-slate-900 dark:text-white">
              <div class="flex items-center justify-between gap-4 text-sm">
                <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.globalLongShort') }}</span>
                <span>{{ renderSigned(latestLongShort?.long_short_ratio, 2, '', false) }}</span>
              </div>
              <div class="flex items-center justify-between gap-4 text-sm">
                <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.topTraderAccounts') }}</span>
                <span>{{ renderSigned(latestTopAccounts?.long_short_ratio, 2, '', false) }}</span>
              </div>
              <div class="flex items-center justify-between gap-4 text-sm">
                <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.topTraderPositions') }}</span>
                <span>{{ renderSigned(latestTopPositions?.long_short_ratio, 2, '', false) }}</span>
              </div>
              <div class="flex items-center justify-between gap-4 text-sm">
                <span class="text-slate-500 dark:text-slate-400">{{ t('binanceMarket.columns.liquidations') }}</span>
                <span>{{ renderCompact(forceOrderQuoteSum) }}</span>
              </div>
            </div>

            <div class="space-y-3">
              <MiniSeries :title="t('binanceMarket.contractDetail.openInterest')" :rows="openInterestRows" value-key="sum_open_interest_value" :format-value="renderCompact" />
              <MiniSeries :title="t('binanceMarket.contractDetail.takerVolume')" :rows="takerVolumeRows" value-key="buy_sell_ratio" :format-value="formatRatioValue" />
              <MiniSeries :title="t('binanceMarket.contractDetail.basis')" :rows="basisRows" value-key="basis_rate" :format-value="formatRateValue" />
              <MiniSeries :title="t('binanceMarket.contractDetail.liquidations')" :rows="forceOrderRows" value-key="cum_quote" :format-value="renderCompact" />
            </div>
          </section>
        </aside>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { chartWorkspaceLink } from '@/modules/chartWorkspace/workspaceRoute'
import AppFeedback from '@/components/AppFeedback.vue'
import { XMarkIcon, ArrowTopRightOnSquareIcon } from '@heroicons/vue/24/outline'
import { RouterLink } from 'vue-router'
import AddToResearchButton from '@/components/research/AddToResearchButton.vue'
import { lazyView } from '@/app/lazyView'
const MarketChart = lazyView(() => import('@/components/MarketChart.vue'))
import { useModalDialog } from '@/composables/useModalDialog'
import { startChartPreview, type ChartPreview } from '@/modules/chartData/history'
import { binanceChartPeriods as periods, type BinanceChartPeriod } from '@/modules/market/binanceMarketShared'
import type { BinanceBreakoutMonitorItem, BinanceContractResearchDetail } from '@/modules/market/contracts'
import { computed, defineComponent, h, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { percentChange } from '@/utils/number'

const { t } = useI18n()

const props = defineProps<{
  inline?: boolean
  open: boolean
  marketLabel: string
  market?: string
  title: string
  symbol: string
  contractDetail?: BinanceContractResearchDetail | null
  contractDetailLoading?: boolean
  contractDetailError?: string
  monitorItem?: BinanceBreakoutMonitorItem | null
  formatScore?: (value: number | null | undefined) => string
  formatSigned?: (value: number | null | undefined, digits?: number, suffix?: string, withSign?: boolean) => string
  formatCompact?: (value: number | null | undefined) => string
  valueTone?: (value: number | null | undefined, positiveIsGood?: boolean) => string
  verdictTone?: (verdict: string | null | undefined) => string
  formatVerdict?: (verdict: string | null | undefined) => string
  formatFollowStatus?: (status: string | null | undefined) => string
  formatReason?: (reason: string | null | undefined) => string
}>()

const emit = defineEmits<{
  close: []
}>()

const toolbarHost = shallowRef<HTMLElement>()
const timeframe = defineModel<BinanceChartPeriod>('timeframe', { default: '5m' })
const detailsOpen = defineModel<boolean>('detailsOpen', { default: false })
const chartSymbol = computed(() => `binance:${props.market || 'spot'}:${props.symbol}`)
const preview = shallowRef<ChartPreview>()
watch([() => props.open && chartSymbol.value, timeframe], ([symbol, period], _, onCleanup) => {
  if (!symbol) {
    preview.value = undefined
    timeframe.value = '5m'
    return
  }
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  preview.value = startChartPreview(symbol, period, 288, controller.signal)
}, { immediate: true })

const { dialogRef } = useModalDialog(computed(() => props.open && !props.inline), () => emit('close'))

const renderScore = (value: number | null | undefined) => props.formatScore?.(value) ?? '--'
const renderSigned = (value: number | null | undefined, digits = 2, suffix = '%', withSign = true) => (
  props.formatSigned?.(value, digits, suffix, withSign) ?? '--'
)
const renderCompact = (value: number | null | undefined) => props.formatCompact?.(value) ?? '--'
const renderValueTone = (value: number | null | undefined, positiveIsGood = true) => (
  props.valueTone?.(value, positiveIsGood) ?? 'text-slate-500 dark:text-slate-400'
)
const renderVerdictTone = (value: string | null | undefined) => (
  props.verdictTone?.(value) ?? 'bg-stone-100 text-stone-600 ring-stone-300/70 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-600/40'
)
const renderVerdict = (value: string | null | undefined) => props.formatVerdict?.(value) ?? value ?? '--'
const renderFollowStatus = (value: string | null | undefined) => props.formatFollowStatus?.(value) ?? value ?? '--'
const renderReason = (value: string | null | undefined) => props.formatReason?.(value) ?? value ?? '--'

const hasSidePanel = computed(() => Boolean(props.monitorItem || props.market === 'usdm' || props.contractDetail || props.contractDetailLoading))
const openInterestRows = computed(() => props.contractDetail?.open_interest.items?.slice(-6).reverse() || [])
const takerVolumeRows = computed(() => props.contractDetail?.taker_volume.items?.slice(-6).reverse() || [])
const basisRows = computed(() => props.contractDetail?.basis.items?.slice(-6).reverse() || [])
const forceOrderRows = computed(() => props.contractDetail?.force_orders.items?.slice(-6).reverse() || [])
const lastItem = <T>(items: T[] | null | undefined): T | null => (
  items?.length ? items[items.length - 1] : null
)
const latestOpenInterest = computed(() => lastItem(props.contractDetail?.open_interest.items))
const latestTakerVolume = computed(() => lastItem(props.contractDetail?.taker_volume.items))
const latestBasis = computed(() => lastItem(props.contractDetail?.basis.items))
const latestLongShort = computed(() => lastItem(props.contractDetail?.long_short_ratio.items))
const latestTopAccounts = computed(() => lastItem(props.contractDetail?.top_trader_accounts.items))
const latestTopPositions = computed(() => lastItem(props.contractDetail?.top_trader_positions.items))
const latestBasisRatePct = computed(() => (
  latestBasis.value?.basis_rate === null || latestBasis.value?.basis_rate === undefined
    ? null
    : latestBasis.value.basis_rate * 100
))
const openInterestChange24h = computed(() => {
  const items = props.contractDetail?.open_interest.items || []
  if (items.length <= 24) return null
  const current = Number(items[items.length - 1]?.sum_open_interest)
  const previous = Number(items[items.length - 25]?.sum_open_interest)
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null
  return percentChange(current, previous)
})
const forceOrderQuoteSum = computed(() => (
  (props.contractDetail?.force_orders.items || []).reduce((sum, item) => sum + (Number(item.cum_quote) || 0), 0)
))

const formatRatioValue = (value: number | null | undefined) => renderSigned(value, 2, '', false)
const formatRateValue = (value: number | null | undefined) => (
  value === null || value === undefined ? '--' : renderSigned(Number(value) * 100, 3)
)

const MiniSeries = defineComponent({
  props: {
    title: { type: String, required: true },
    rows: { type: Array, required: true },
    valueKey: { type: String, required: true },
    formatValue: { type: Function, required: true },
  },
  setup(seriesProps) {
    const formatTime = (row: Record<string, unknown>) => {
      const raw = row.timestamp ?? row.time ?? row.update_time
      const timestamp = Number(raw)
      if (!Number.isFinite(timestamp) || timestamp <= 0) return '--'
      return new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp))
    }
    return () => h('section', { class: 'border border-[var(--ui-border)] bg-[var(--ui-panel)] p-4 dark:border-slate-700 dark:bg-slate-900/70' }, [
      h('h5', { class: 'text-sm font-semibold text-slate-900 dark:text-white' }, seriesProps.title),
      h('div', { class: 'mt-3 space-y-2' }, (seriesProps.rows as Record<string, unknown>[]).length
        ? (seriesProps.rows as Record<string, unknown>[]).map((row, index) => h('div', { key: index, class: 'flex items-center justify-between gap-3 text-sm' }, [
          h('span', { class: 'text-slate-500 dark:text-slate-400' }, formatTime(row)),
          h('span', { class: 'font-medium text-slate-900 dark:text-white' }, String(seriesProps.formatValue(row[seriesProps.valueKey] as number | null | undefined))),
        ]))
        : [h('div', { class: 'text-sm app-muted' }, '--')]),
    ])
  },
})
</script>

<style scoped>
.binance-chart-body>aside{scrollbar-gutter:stable}
.binance-chart-plot { display: flex; flex-direction: column; }
.binance-chart-plot > .market-chart { flex: 1; height: auto; }
@media(max-width:1023px){.binance-chart-body{display:flex;flex-direction:column}.binance-chart-body>aside{flex:none}.binance-chart-plot{flex:none;height:420px}}
@media(max-width:639px){.binance-chart-plot{height:320px}}
@media (max-height: 650px) {
  .binance-chart-body { overflow-y: auto; }
  .binance-chart-plot { min-height: min(320px, calc(88dvh - 130px)); }
}
.binance-inline-chart { container:binance-chart / inline-size; }
.binance-inline-chart > section { height:100%; max-width:none; background:var(--ui-panel); border:0; box-shadow:none; }
.binance-chart-toolbar {
  container:binance-tools / inline-size;
  display:flex; flex:none; align-items:center; gap:8px; padding:6px 10px;
  border-bottom:1px solid var(--ui-border); background:var(--ui-panel); white-space:nowrap;
}
.binance-periods { display:flex; flex:none; align-items:center; gap:2px; }
.binance-periods button {
  min-width:32px; min-height:30px; padding:0 6px; border-radius:4px;
  font-size:13px; font-weight:500; color:var(--ui-muted); font-variant-numeric:tabular-nums;
}
.binance-periods button:hover { background:var(--ui-hover); color:var(--ui-title); }
.binance-periods button[aria-pressed=true] { background:var(--ui-accent); color:var(--ui-onAccent); font-weight:600; }
.binance-period-select { display:none; flex:none; min-height:30px; padding:3px 6px; font-size:13px; }
.binance-chart-tools {
  display:flex; flex:1; min-width:0; align-items:center; gap:6px;
  overflow-x:auto; scrollbar-width:thin; overscroll-behavior-inline:contain;
}
.binance-chart-tools > * { flex:none; }
/* The chart mounts its style, indicators and undo controls asynchronously.
   Reserve their space so the other actions and the plot stay in place. */
.binance-native-tools { display:flex; align-items:center; margin-right:auto; min-width:13rem; min-height:32px; }
.binance-native-tools::before { content:''; height:18px; border-left:1px solid var(--ui-border); margin-right:6px; }
.binance-native-tools :deep(.vela-widget-topbar) {
  padding:0; border:0; min-height:32px; gap:4px; background:transparent; color:var(--ui-text);
}
.binance-native-tools :deep(.vela-sep) { flex-basis:1px; }
.binance-native-tools :deep(.vela-topbar-right:empty) { display:none; }
.binance-chart-toolbar :is(.app-button-secondary,.app-icon-button) { min-height:30px; font-size:12px; }
.binance-chart-toolbar .app-button-secondary { padding:4px 8px; }
.binance-chart-toolbar .app-icon-button { flex:none; width:30px; height:30px; min-width:30px; }
.binance-details-toggle[aria-expanded=true] { background:var(--ui-elevated); color:var(--ui-title); }
.binance-inline-chart .binance-chart-body { display:flex; flex-direction:row; overflow:hidden; }
.binance-inline-chart .binance-chart-plot { flex:1; height:auto; min-width:0; min-height:0; }
.binance-inline-chart aside { flex:0 0 320px; border:0; border-left:1px solid var(--ui-border); padding:12px; overflow:auto; background:var(--ui-panel); }
@container binance-chart (max-width:54rem) {
  .binance-inline-chart .binance-chart-body:has(aside) { flex-direction:column; overflow-y:auto; }
  .binance-inline-chart .binance-chart-plot:has(+ aside) { flex:0 0 70%; }
  .binance-inline-chart aside { flex:none; overflow:visible; border-left:0; border-top:1px solid var(--ui-border); }
}
@container binance-tools (max-width:52rem) {
  .binance-periods { display:none; }
  .binance-period-select { display:block; }
}
@media(pointer:coarse) {
  .binance-periods button,.binance-period-select,.binance-chart-toolbar .app-icon-button { min-height:36px; min-width:36px; }
}
</style>
