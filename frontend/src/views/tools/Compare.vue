<template>
  <div class="app-page compare-page">
    <div ref="pageInner" class="app-page-inner-wide compare-page-inner" :style="{ '--compare-chart-offset': `${chartOffset}px` }">
    <div ref="overview" v-show="!expandedChart" class="compare-overview">
    <header class="app-workspace-header"><h1 class="app-title">{{ $t('nav.compare') }}</h1></header>
    <!-- Configuration Panel -->
    <div class="app-hero-panel compare-config">
      <div class="compare-field compare-symbol-field">
        <label class="mb-1 block text-xs font-bold uppercase tracking-wide text-stone-500 dark:text-slate-400">{{ $t('compare.symbolA') }}</label>
        <SymbolSearchBox v-model="config.symbolA" :aria-label="$t('compare.symbolA')" output-mode="base" @select="handleSymbolSelect" />
      </div>

      <div class="compare-versus">
         <span class="app-muted">VS</span>
      </div>

      <div class="compare-field compare-symbol-field">
        <label class="mb-1 block text-xs font-bold uppercase tracking-wide text-stone-500 dark:text-slate-400">{{ $t('compare.symbolB') }}</label>
        <SymbolSearchBox v-model="config.symbolB" :aria-label="$t('compare.symbolB')" output-mode="base" @select="handleSymbolSelect" />
      </div>

      <div class="compare-field compare-period-field">
        <label for="compare-timeframe" class="mb-1 block text-xs font-bold uppercase tracking-wide text-stone-500 dark:text-slate-400">{{ $t('compare.timeframe') }}</label>
        <select id="compare-timeframe" v-model="config.timeframe" class="app-control w-full">
          <option value="5m">{{ $t('compare.tf.5m') }}</option>
          <option value="15m">{{ $t('compare.tf.15m') }}</option>
          <option value="1h">{{ $t('compare.tf.1h') }}</option>
          <option value="4h">{{ $t('compare.tf.4h') }}</option>
          <option value="1d">{{ $t('compare.tf.1d') }}</option>
          <option value="1w">{{ $t('compare.tf.1w') }}</option>
          <option value="1M">{{ $t('compare.tf.1M') }}</option>
        </select>
      </div>

      <div class="compare-field compare-days-field">
        <label for="compare-days" class="mb-1 block text-xs font-bold uppercase tracking-wide text-stone-500 dark:text-slate-400">{{ $t('compare.days') }}</label>
        <input id="compare-days" v-model.number="config.days" type="number" min="1" max="90" class="app-control w-full" />
      </div>

      <button type="button" @click="fetchComparisonData" :disabled="loading || !canCompare" class="app-button-primary compare-submit">
        <ArrowPathIcon v-if="loading" class="h-4 w-4 animate-spin" aria-hidden="true" />
        {{ loading ? $t('compare.analyzing') : $t('compare.compare') }}
      </button>
    </div>

    <div v-if="errorMessage" role="alert" class="flex flex-wrap items-center justify-between gap-3 border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-200">
      <span>{{ errorMessage }}</span>
      <button v-if="initialized" type="button" class="app-button-secondary app-touch-target" :disabled="loading || initializing" @click="ready ? fetchComparisonData() : initialize()">{{ $t('common.retry') }}</button>
    </div>

    <section v-if="statistics" class="app-metric-strip compare-metrics">
      <article v-for="card in [
        [$t('compare.returnA'), statistics.symbol_a_return_pct],
        [$t('compare.returnB'), statistics.symbol_b_return_pct],
        [$t('compare.excessReturn'), statistics.excess_return_pct],
        [$t('compare.correlation'), statistics.return_correlation],
        [$t('compare.alignedPoints'), statistics.aligned_points],
      ]" :key="card[0]" class="py-4"><p class="text-xs app-muted">{{ card[0] }}</p><p class="app-metric-value">{{ formatStatistic(card[1]) }}</p></article>
    </section>

    </div>

    <div v-if="(loading || !initialized) && !hasData" role="status" aria-live="polite" class="app-panel flex min-h-[28rem] items-center justify-center p-8 text-center app-muted">
      {{ $t('compare.loadingData') }}
    </div>

    <div v-else-if="initialized && !errorMessage && !hasData" class="app-panel flex min-h-[28rem] items-center justify-center p-8 text-center">
      <div class="max-w-md"><h2 class="app-section-title">{{ $t('compare.emptyTitle') }}</h2><p class="app-subtitle mt-2">{{ $t('compare.emptyDescription') }}</p></div>
    </div>

    <!-- Charts Grid -->
    <div v-else-if="hasData" class="compare-charts" :class="{ 'compare-chart-expanded': expandedChart }">

      <!-- Ratio Chart (Full Width) -->
      <div class="app-panel relative flex flex-col overflow-hidden transition-colors compare-ratio-chart" data-chart="ratio" v-show="!expandedChart || expandedChart === 'ratio'">
        <div class="compare-chart-surface">
          <MarketChart ref="chartRatioRef" :symbol="resultSymbols.symbolA + ' / ' + resultSymbols.symbolB" :timeframe="config.timeframe" :data="ratioBars" :volume="false" @ready="syncCharts" @range-change="syncRange('ratio', $event)">
            <template #title><h2 class="compare-chart-title" :title="ratioHint">{{ $t('compare.ratio') }}: {{ resultSymbols.symbolA }} / {{ resultSymbols.symbolB }}</h2></template>
          </MarketChart>
        </div>
        <div class="compare-chart-actions">
          <button type="button" class="app-icon-button compare-expand-chart" :aria-pressed="expandedChart === 'ratio'"
            :aria-label="$t(expandedChart === 'ratio' ? 'compare.restoreCharts' : 'compare.expandChart')"
            :title="$t(expandedChart === 'ratio' ? 'compare.restoreCharts' : 'compare.expandChart')" @click="toggleExpanded('ratio')">
            <ArrowsPointingInIcon v-if="expandedChart === 'ratio'" aria-hidden="true" /><ArrowsPointingOutIcon v-else aria-hidden="true" />
          </button>
        </div>
      </div>

      <div class="compare-price-charts" v-show="expandedChart !== 'ratio'">
        <!-- Chart A -->
        <div class="app-panel relative flex flex-col overflow-hidden transition-colors" data-chart="a" v-show="!expandedChart || expandedChart === 'a'">
          <div class="compare-chart-surface">
            <MarketChart ref="chartARef" :symbol="symbolLabel(resultSymbols.symbolA)" :timeframe="config.timeframe" :data="barsA" :volume="false" @ready="syncCharts" @range-change="syncRange('a', $event)">
              <template #title><h2 class="compare-chart-title text-blue-600 dark:text-blue-400">{{ symbolLabel(resultSymbols.symbolA) }}</h2></template>
            </MarketChart>
          </div>
          <div class="compare-chart-actions">
            <button type="button" class="app-icon-button compare-expand-chart" :aria-pressed="expandedChart === 'a'"
              :aria-label="$t(expandedChart === 'a' ? 'compare.restoreCharts' : 'compare.expandChart')"
              :title="$t(expandedChart === 'a' ? 'compare.restoreCharts' : 'compare.expandChart')" @click="toggleExpanded('a')">
              <ArrowsPointingInIcon v-if="expandedChart === 'a'" aria-hidden="true" /><ArrowsPointingOutIcon v-else aria-hidden="true" />
            </button>
          </div>
        </div>

        <!-- Chart B -->
        <div class="app-panel relative flex flex-col overflow-hidden transition-colors" data-chart="b" v-show="!expandedChart || expandedChart === 'b'">
          <div class="compare-chart-surface">
            <MarketChart ref="chartBRef" :symbol="symbolLabel(resultSymbols.symbolB)" :timeframe="config.timeframe" :data="barsB" :volume="false" @ready="syncCharts" @range-change="syncRange('b', $event)">
              <template #title><h2 class="compare-chart-title text-purple-600 dark:text-purple-400">{{ symbolLabel(resultSymbols.symbolB) }}</h2></template>
            </MarketChart>
          </div>
          <div class="compare-chart-actions">
            <button type="button" class="app-icon-button compare-expand-chart" :aria-pressed="expandedChart === 'b'"
              :aria-label="$t(expandedChart === 'b' ? 'compare.restoreCharts' : 'compare.expandChart')"
              :title="$t(expandedChart === 'b' ? 'compare.restoreCharts' : 'compare.expandChart')" @click="toggleExpanded('b')">
              <ArrowsPointingInIcon v-if="expandedChart === 'b'" aria-hidden="true" /><ArrowsPointingOutIcon v-else aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue"
import { useI18n } from "vue-i18n"
const formatStatistic = value => value == null ? '—' : typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 3 }) : value
import { ArrowPathIcon, ArrowsPointingOutIcon, ArrowsPointingInIcon } from '@heroicons/vue/24/outline'
import MarketChart from '@/components/MarketChart.vue'
import SymbolSearchBox from '@/components/SymbolSearchBox.vue'
import { useComparePage } from '@/modules/tools'

const {
  config,
  loading,
  initialized,
  initializing,
  ready,
  initialize,
  errorMessage,
  hasData,
  resultSymbols,
  dataA,
  dataB,
  dataRatio,
  statistics,
  ratioSource,
  chartARef,
  chartBRef,
  chartRatioRef,
  syncCharts,
  syncRange,
  fetchComparisonData,
  handleSymbolSelect,
  symbolLabel,
  canCompare,
} = useComparePage()

// Comparison DTO times are seconds; Vela consumes epoch milliseconds.
const nativeBars = rows => rows.map(row => ({ ...row, time: row.time * 1000, volume: 0 }))
const barsA = computed(() => nativeBars(dataA.value))
const barsB = computed(() => nativeBars(dataB.value))
const ratioBars = computed(() => nativeBars(dataRatio.value))
const { t } = useI18n()
const expandedChart = ref(null)
const pageInner = ref(), overview = ref(), chartOffset = ref(180)
let overviewObserver
onMounted(() => {
  overviewObserver = new ResizeObserver(() => {
    const height = overview.value?.getBoundingClientRect().height
    if (!height || !pageInner.value) return
    const style = getComputedStyle(pageInner.value)
    chartOffset.value = Math.ceil(height + parseFloat(style.paddingTop) + parseFloat(style.rowGap) + 12)
  })
  if (overview.value) overviewObserver.observe(overview.value)
})
onBeforeUnmount(() => overviewObserver?.disconnect())
const toggleExpanded = id => {
  expandedChart.value = expandedChart.value === id ? null : id
  if (expandedChart.value) void nextTick(() => pageInner.value?.scrollIntoView({ block: 'start' }))
}
const ratioHint = computed(() => {
  const source = ratioSource.value
  if (!source) return ''
  if (source.ratio_price_basis === 'exchange_pair' || source.ratio_price_basis === 'inverse_exchange_pair') {
    return t(source.ratio_price_basis === 'exchange_pair' ? 'compare.nativePairHint' : 'compare.inversePairHint',
      { exchange: source.ratio_source_exchange?.toUpperCase() || '', pair: source.ratio_source_symbol || '' })
  }
  return t('compare.sampledRatioHint', { period: t(`compare.tf.${source.ratio_sample_timeframe || '1m'}`) })
})
</script>

<style scoped>
.compare-page-inner { display:flex; min-height:100dvh; flex-direction:column; gap:12px; max-width:none; padding:16px 24px 24px; }
.compare-page-inner > :not([hidden]) ~ :not([hidden]) { margin-top:0; }
.compare-overview { display:flex; flex-direction:column; gap:10px; min-width:0; }
.app-title { font-size:22px; }
.compare-config { display:grid; grid-template-columns:minmax(160px,1fr) 20px minmax(160px,1fr) 140px 100px auto; align-items:center; gap:10px; padding:10px 12px; }
.compare-field { display:flex; align-items:center; gap:8px; min-width:0; }
.compare-field > label { flex:none; margin:0; font-size:12px; font-weight:500; white-space:nowrap; text-transform:none; letter-spacing:0; }
.compare-symbol-field > :deep(.relative) { flex:1; min-width:0; }
.compare-symbol-field :deep(.symbol-trigger),.compare-field > .app-control { height:34px; min-height:34px; padding:5px 10px; font-size:13px; }
.compare-field > .app-control { flex:1; min-width:0; width:100%; }
.compare-versus { text-align:center; font-size:12px; font-weight:600; }
.compare-submit { min-height:34px; padding:5px 14px; font-size:13px; white-space:nowrap; }
.compare-metrics { grid-template-columns:repeat(5,minmax(0,1fr)); }
.compare-metrics > article { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 10px; padding:8px 10px; }
.compare-metrics .app-metric-value { margin:0; font-size:17px; line-height:1.3; }
.compare-charts { display:grid; gap:14px; min-width:0; }
.compare-chart-surface { display:flex; flex:1; min-width:0; min-height:0; }
.compare-chart-title { margin:0; font-size:13px; font-weight:600; }
.compare-chart-actions { display:flex; justify-content:flex-end; flex:none; padding:2px 6px; }
.compare-expand-chart { width:30px; height:30px; min-height:30px; }
.compare-expand-chart svg { width:18px; height:18px; }
.compare-ratio-chart { height:max(420px,calc(100dvh - var(--compare-chart-offset))); min-height:420px; }
.compare-price-charts { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; }
.compare-price-charts > div { height:max(360px,55dvh); min-height:360px; min-width:0; }
.compare-chart-expanded .compare-price-charts { grid-template-columns:minmax(0,1fr); }
.compare-chart-expanded .compare-ratio-chart,.compare-chart-expanded .compare-price-charts > div { height:max(420px,calc(100dvh - 32px)); }
@container app-content (max-width:64rem) {
  .compare-config { grid-template-columns:repeat(6,minmax(0,1fr)); gap:8px 12px; }
  .compare-symbol-field { grid-column:span 3; }
  .compare-period-field,.compare-days-field,.compare-submit { grid-column:span 2; }
  .compare-versus { display:none; }
}
@container app-content (max-width:48rem) {
  .compare-page-inner { gap:10px; padding:12px; }
  .compare-overview { gap:8px; }
  .compare-config { padding:10px; gap:8px; }
  .compare-field { flex-direction:column; align-items:stretch; gap:3px; }
  .compare-field > label { font-size:11px; }
  .compare-config .compare-submit { align-self:end; }
  .compare-symbol-field :deep(.symbol-trigger),.compare-field > .app-control,.compare-submit { min-height:40px; height:40px; }
  .compare-metrics { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .compare-metrics > article { gap:4px 8px; padding:6px 8px; }
  .compare-metrics > article:last-child { grid-column:1/-1; }
  .compare-metrics .app-metric-value { font-size:16px; }
  .compare-ratio-chart { height:max(400px,calc(100dvh - var(--compare-chart-offset))); min-height:400px; }
  .compare-price-charts { grid-template-columns:minmax(0,1fr); }
  .compare-chart-expanded .compare-ratio-chart,.compare-chart-expanded .compare-price-charts > div { height:max(420px,calc(100dvh - 24px)); }
}
@media(pointer:coarse) {
  .compare-symbol-field :deep(.symbol-trigger),.compare-field > .app-control,.compare-submit { min-height:44px; height:44px; }
  .compare-expand-chart { min-width:40px; min-height:40px; }
}
</style>
