<template>
  <div class="app-page dca-page" :aria-busy="initializing">
    <div ref="pageInner" class="app-page-inner-wide dca-page-inner" :style="{ '--dca-chart-offset': `${chartOffset}px` }">
      <div ref="overview" class="dca-overview">
      <header class="app-workspace-header"><h1 class="app-title">{{ $t('nav.dca') }}</h1></header>
      <span v-if="initializing" role="status" class="sr-only">{{ $t('ui.initializing') }}</span>
      <AppFeedback persistent :message="initializationError" :action-label="$t('common.retry')" :action-disabled="initializing" @action="initialize" />
      <section class="dca-market-context app-panel">
        <div class="dca-market-strip">
          <h2 class="app-section-title">{{ $t('dca.market') }}</h2>
          <dl class="dca-context-values">
            <div><dt>{{ $t(isIndexSelected ? 'dca.lastClose' : priceStale && marketData.currentPrice != null ? 'dca.lastQuote' : 'dca.currentPrice') }}</dt><dd>{{ marketData.currentPrice != null ? formatMoney(marketData.currentPrice, marketData.pricingCurrency) : '—' }}</dd><span v-if="marketData.pricingSymbol" class="app-muted text-xs">{{ marketData.pricingSymbol }}</span></div>
            <div><dt>{{ $t('dca.rsi14') }}</dt><dd>{{ marketData.rsi ?? '—' }}</dd></div>
            <div><dt>{{ $t('dca.fgIndex') }}</dt><dd :class="marketData.sentiment != null ? sentimentClass : 'app-muted'">{{ marketData.sentiment ?? $t('ui.unavailable') }}</dd><span v-if="marketData.sentimentLabel" class="app-muted text-xs">{{ backendText(marketData.sentimentLabel) }}</span></div>
          </dl>
          <div class="dca-market-actions"><time v-if="marketData.updatedAt" class="app-muted">{{ $t('dca.marketUpdated', { time: formatDateTime(marketData.updatedAt) }) }}</time><button type="button" class="app-icon-button" :disabled="!ready || marketData.loading" :aria-label="$t('dca.refreshMarket')" :title="marketData.loading ? $t('dca.marketLoading') : $t('dca.refreshMarket')" @click="fetchMarketIndicators"><ArrowPathIcon :class="{ 'animate-spin': marketData.loading }" aria-hidden="true" /></button></div>
        </div>
        <AppFeedback persistent :message="marketData.error" kind="warning" />
      </section>
      </div>
      <div class="dca-workspace" :class="{ 'dca-results-expanded': resultsExpanded }">
        <aside v-show="!resultsExpanded" class="dca-configuration min-w-0">
          <form class="app-panel dca-config-panel" :inert="!ready" @submit.prevent="runSimulation">
            <h2 class="app-section-title">{{ $t('dca.config') }}</h2>
            <div class="dca-primary-fields">
              <div class="dca-symbol-field"><label class="label">{{ $t('dca.pair') }}</label><SymbolSearchBox v-model="config.symbol" crypto-quote="USDT" :aria-label="$t('dca.pair')" /></div>
              <label><span class="label">{{ config.strategy === 'value_averaging' ? $t('dca.dailyTarget', { currency: displayCurrency }) : $t('dca.dailyBase', { currency: displayCurrency }) }}</span><input id="dca-amount" required :disabled="!ready || !rateAvailable" :aria-invalid="ready && rateAvailable && (!Number.isFinite(Number(displayAmount)) || Number(displayAmount) <= 0)" aria-describedby="dca-amount-hint" v-model.number="displayAmount" type="number" min="0" step="any" class="app-control w-full" /><p v-if="ready && !rateAvailable" id="dca-amount-hint" role="alert" class="text-sm app-muted">{{ $t('dca.rateMissing', { currency: displayCurrency }) }} <button type="button" class="underline" :disabled="loadingRates" @click="loadCurrencyRates()">{{ $t('common.retry') }}</button></p><p v-else-if="ready && (!Number.isFinite(Number(displayAmount)) || Number(displayAmount) <= 0)" id="dca-amount-hint" class="mt-1 text-xs text-rose-700 dark:text-rose-300">{{ $t('dca.amountPositive') }}</p></label>
              <div><AppDateField v-model="config.start_date" :label="$t('dca.startDate')" :min="dcaStartMin" :max="dcaStartMax" input-class="app-control w-full" label-class="label" /></div>
              <label class="dca-strategy-field"><span class="label">{{ $t('dca.strategy') }}</span><select id="dca-strategy" v-model="config.strategy" class="app-control w-full"><option value="standard">{{ $t('dca.strategies.standard') }}</option><option value="ema_deviation">{{ $t('dca.strategies.ema20') }}</option><option value="rsi_dynamic">{{ $t('dca.strategies.rsi') }}</option><option v-if="!isIndexSelected" value="ahr999">{{ $t('dca.strategies.ahr999') }}</option><option v-if="!isIndexSelected" value="fear_greed">{{ $t('dca.strategies.fg') }}</option><option value="value_averaging">{{ $t('dca.strategies.va') }}</option></select></label>
              <label v-if="config.strategy && config.strategy !== 'standard' && config.strategy !== 'value_averaging'"><span class="label">{{ $t('dca.strength') }}</span><input id="dca-strength" v-model.number="config.strategy_params.multiplier" type="number" min="0.1" max="100" step="0.1" class="app-control w-full" /></label>
            </div>
            <div class="dca-execution-settings"><label><span class="label">{{ $t('dca.investTime') }}</span><select id="dca-investment-time" v-model="config.investment_time" class="app-control w-full"><option v-for="time in ['00:00','02:00','04:00','06:00','08:00','10:00','12:00','14:00','16:00','18:00','20:00','22:00','23:00']" :key="time" :value="time">{{ time }}</option></select></label><label><span class="label">{{ $t('dca.timezone') }}</span><AppTimezoneSelect id="dca-timezone" :aria-label="$t('dca.timezone')" /></label></div>
            <AppFeedback persistent :message="errorMessage" />
            <AppFeedback persistent :message="chartFailed ? $t('common.chartUnavailable') : ''" :action-label="$t('common.retry')" @action="renderCharts" />
            <button type="submit" :disabled="loading || !canRunSimulation" class="app-button-primary dca-submit w-full"><ArrowPathIcon class="h-4 w-4 animate-spin" :class="{ invisible: !loading }" aria-hidden="true" /><AppActionLabel :busy="loading" :idle="$t('dca.calculate')" :pending="$t('dca.calculating')" /></button>
          </form>
        </aside>
        <section class="dca-results min-w-0" :aria-label="$t('dca.asset')" :aria-busy="loading">
          <AppFeedback :message="result?.data_quality==='synthetic_and_exchange_proxy'?$t('dca.syntheticHistoryWarning'):''" kind="warning" />
          <template v-if="result">
            <div ref="resultHeader" class="dca-result-header">
            <div v-if="resultContext" class="dca-result-context">
              <div><strong>{{ resultContext.symbol }}</strong><span>{{ resultStrategy }}</span><span>{{ $t('dca.resultDailyAmount', { amount: formatMoney(resultContext.amount, 'USDT') }) }}</span><span>{{ resultPeriod }}</span></div>
            </div>
            <dl class="dca-output-values app-metric-strip">
              <div><dt :title="$t('dca.roiBasis')">{{ $t('dca.roi') }}</dt><dd :class="result.roi == null ? '' : isPositiveRoi ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'">{{ result.roi == null ? '—' : result.roi.toFixed(2) + '%' }}</dd></div>
              <div><dt>{{ $t('dca.currentValue') }}</dt><dd>{{ formatMoney(result.final_value, result.pricing_currency || 'USDT') }}</dd></div>
              <div><dt>{{ $t('dca.totalInvested') }}</dt><dd>{{ formatMoney(result.total_invested, result.pricing_currency || 'USDT') }}</dd></div>
              <template v-if="resultContext.strategy === 'value_averaging'">
                <div><dt>{{ $t('dca.grossInvested') }}</dt><dd>{{ result.gross_invested == null ? '—' : formatMoney(result.gross_invested, result.pricing_currency || 'USDT') }}</dd></div>
                <div><dt>{{ $t('dca.withdrawn') }}</dt><dd>{{ result.total_withdrawn == null ? '—' : formatMoney(result.total_withdrawn, result.pricing_currency || 'USDT') }}</dd></div>
                <div><dt>{{ $t('dca.pnl') }}</dt><dd>{{ formatMoney(result.profit_loss, result.pricing_currency || 'USDT') }}</dd></div>
              </template>
              <div><dt>{{ $t('dca.avgCost') }}</dt><dd>{{ formatMoney(result.average_cost, result.pricing_currency || 'USDT') }}</dd></div>
              <div><dt>{{ $t('dca.holdings') }}</dt><dd>{{ (result.total_coins || 0).toFixed(6) }}</dd></div>
              <div><dt>{{ $t('dca.dcaDays') }}</dt><dd>{{ result.total_days || 0 }}</dd></div>
            </dl>
            </div>
            <section class="dca-roi-panel dca-chart-panel app-panel"><h2 class="app-section-title">{{ $t('dca.roiTrend') }}</h2><div class="dca-roi-plot"><canvas ref="roiChartCanvas" role="img" :aria-label="$t('dca.roiTrend')" /></div><div class="dca-chart-actions"><button type="button" class="app-icon-button dca-expand-results" :aria-pressed="resultsExpanded" :aria-label="$t(resultsExpanded ? 'dca.collapseResults' : 'dca.expandResults')" :title="$t(resultsExpanded ? 'dca.collapseResults' : 'dca.expandResults')" @click="toggleResults"><ArrowsPointingInIcon v-if="resultsExpanded" aria-hidden="true" /><ArrowsPointingOutIcon v-else aria-hidden="true" /></button></div></section>
            <div class="dca-supporting-charts"><section class="dca-chart-panel app-panel"><h2 class="app-section-title mb-4">{{ $t('dca.priceVsCost') }}</h2><div class="dca-supporting-plot"><canvas ref="priceChartCanvas" role="img" :aria-label="$t('dca.priceVsCost')" /></div></section><section class="dca-chart-panel app-panel"><h2 class="app-section-title mb-4">{{ $t('dca.dailyAmount') }}</h2><div class="dca-supporting-plot"><canvas ref="investmentChartCanvas" role="img" :aria-label="$t('dca.dailyAmount')" /></div></section></div>
          </template>
          <div v-else-if="loading" class="app-panel"><AppLoadingState :label="$t('dca.calculating')" :rows="6" /></div>
          <div v-else class="dca-empty">
            <AppEmptyState :title="$t('dca.emptyResultTitle')"  :icon="PresentationChartLineIcon" /></div>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup>
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import { useDateTime } from '@/composables/useDateTime'
import { backendText } from '@/i18n/backendText'
import { ArrowPathIcon, ArrowsPointingOutIcon, ArrowsPointingInIcon, PresentationChartLineIcon } from '@heroicons/vue/24/outline'
import AppEmptyState from '@/components/AppEmptyState.vue'
import AppLoadingState from '@/components/AppLoadingState.vue'
import AppDateField from '@/components/AppDateField.vue'
import AppTimezoneSelect from '@/components/AppTimezoneSelect.vue'
import SymbolSearchBox from '@/components/SymbolSearchBox.vue'
import { useDcaPage } from '@/modules/tools'

const {
  config,
  initializing,
  initializationError,
  initialize,
  ready,
  displayAmount, rateAvailable, loadCurrencyRates, loadingRates,
  loading,
  errorMessage,
  chartFailed, renderCharts,
  result,
  resultContext,
  marketData,
  fetchMarketIndicators,
  roiChartCanvas,
  priceChartCanvas,
  investmentChartCanvas,
  runSimulation,
  isPositiveRoi,
  isIndexSelected, priceStale,
  dcaStartMin,
  dcaStartMax,
  canRunSimulation,
  sentimentClass,
  displayCurrency,
  formatMoney,
} = useDcaPage()

const { t } = useI18n()
const { formatDateTime } = useDateTime()
const resultStrategy = computed(() => {
  const key = { standard:'standard', ema_deviation:'ema20', rsi_dynamic:'rsi', ahr999:'ahr999', fear_greed:'fg', value_averaging:'va' }[resultContext.value?.strategy]
  return key ? t(`dca.strategies.${key}`) : ''
})
const resultPeriod = computed(() => {
  const history = result.value?.history || []
  return history.length ? `${history[0].date.slice(0,10)} — ${history[history.length-1].date.slice(0,10)}` : ''
})
const resultsExpanded = ref(false)
const pageInner = ref(), overview = ref(), resultHeader = ref(), chartOffset = ref(250)
let sizeObserver
const updateChartSize = () => {
  if (!pageInner.value || !overview.value) return
  const style = getComputedStyle(pageInner.value)
  chartOffset.value = Math.ceil(overview.value.getBoundingClientRect().height + (resultHeader.value?.getBoundingClientRect().height || 0)
    + parseFloat(style.paddingTop) + parseFloat(style.rowGap) * 2 + 12)
}
const observeSize = () => {
  sizeObserver?.disconnect()
  for (const element of [overview.value, resultHeader.value]) if (element) sizeObserver?.observe(element)
  updateChartSize()
}
onMounted(() => { sizeObserver = new ResizeObserver(updateChartSize); observeSize() })
watch([overview, resultHeader], observeSize, { flush:'post' })
onBeforeUnmount(() => sizeObserver?.disconnect())
const toggleResults = () => {
  resultsExpanded.value = !resultsExpanded.value
  if (resultsExpanded.value) void nextTick(() => document.querySelector('.dca-results')?.scrollIntoView({ block:'nearest' }))
}
</script>

<style scoped>
.dca-page-inner { display:flex; flex-direction:column; gap:12px; max-width:none; padding:16px 24px 24px; }
.dca-page-inner > :not([hidden]) ~ :not([hidden]) { margin-top:0; }
.dca-overview { display:flex; flex-direction:column; gap:10px; min-width:0; }
.app-title { font-size:22px; }
.dca-market-context { padding:8px 12px; }
.dca-market-strip { display:flex; flex-wrap:wrap; align-items:center; gap:8px 18px; }
.dca-market-strip > h2 { flex:none; font-size:13px; }
.dca-context-values { display:grid; flex:1; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px 18px; min-width:0; }
.dca-context-values > div { display:flex; flex-wrap:wrap; align-items:baseline; gap:3px 8px; min-width:0; }
.dca-context-values dt { color:var(--ui-muted); font-size:12px; }
.dca-context-values dd { margin:0; font-size:17px; font-weight:600; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; }
.dca-market-actions { display:flex; align-items:center; gap:6px; }
.dca-market-actions time { font-size:11px; }
.dca-market-actions button { width:30px; height:30px; min-height:30px; }
.dca-market-actions svg { width:16px; height:16px; }
.dca-workspace { display:grid; grid-template-columns:minmax(0,1fr); gap:14px; align-items:start; }
.dca-config-panel { display:flex; flex-direction:column; gap:12px; padding:12px; }
.dca-config-panel > h2 { font-size:14px; }
.dca-primary-fields { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px 12px; }
.dca-primary-fields > *,.dca-execution-settings > label { min-width:0; }
.dca-config-panel :deep(.label) { margin-bottom:3px; font-size:12px; font-weight:500; }
.dca-config-panel :deep(.symbol-trigger),.dca-config-panel :deep(.app-control) { height:34px; min-height:34px; padding:5px 8px; font-size:13px; }
.dca-execution-settings { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; padding-top:10px; border-top:1px solid var(--ui-border); }
.dca-submit { min-height:36px; padding:6px 12px; font-size:13px; }
.dca-results { display:flex; flex-direction:column; gap:12px; }
.dca-result-header { display:flex; flex-direction:column; gap:8px; min-width:0; }
.dca-result-context { padding-block:0; }
.dca-result-context > div { display:flex; align-items:baseline; flex-wrap:wrap; gap:5px 12px; font-size:12px; color:var(--ui-muted); }
.dca-result-context strong { font-size:15px; color:var(--ui-title); }
.dca-output-values { grid-template-columns:repeat(3,minmax(0,1fr)); }
.dca-output-values > * { padding:7px 10px; }
.dca-output-values dt { font-size:11px; }
.dca-output-values dd { margin-top:3px; font-size:19px; }
.dca-chart-panel { min-width:0; padding:12px; }
.dca-chart-panel > h2 { font-size:14px; margin-bottom:8px; }
.dca-roi-panel { display:flex; flex-direction:column; height:max(360px,calc(100dvh - var(--dca-chart-offset))); }
.dca-roi-plot { position:relative; flex:1; min-height:250px; min-width:0; }
.dca-supporting-charts { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); min-width:0; gap:14px; }
.dca-supporting-plot { position:relative; height:clamp(230px,34dvh,360px); min-width:0; }
.dca-chart-actions { display:flex; justify-content:flex-end; flex:none; padding-top:2px; }
.dca-expand-results { width:30px; height:30px; min-height:30px; }
.dca-expand-results svg { width:18px; height:18px; }
.dca-empty { display:grid; min-height:340px; align-items:center; border-block:1px solid var(--ui-border); background:var(--ui-toolbar); }
@container app-content (min-width:60rem) {
  .dca-workspace { grid-template-columns:300px minmax(0,1fr); }
  .dca-primary-fields { grid-template-columns:minmax(0,1fr); }
  .dca-configuration { position:sticky; top:12px; }
}
@container app-content (min-width:86rem) { .dca-output-values:not(:has(> :nth-child(7))) { grid-template-columns:repeat(6,minmax(0,1fr)); } }
@container app-content (max-width:60rem) {
  .dca-market-strip > h2 { margin-right:auto; }
  .dca-market-actions { order:0; }
  .dca-context-values { order:1; flex-basis:100%; }
}
@container app-content (max-width:48rem) {
  .dca-page-inner { gap:10px; padding:12px; }
  .dca-market-strip { gap:6px 10px; }
  .dca-market-actions time { display:none; }
  .dca-context-values { gap:6px 10px; }
  .dca-context-values > div { display:grid; grid-template-rows:auto auto 16px; align-content:start; gap:2px; }
  .dca-context-values > div > span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; line-height:16px; }
  .dca-context-values dd { font-size:16px; }
  .dca-config-panel { gap:10px; }
  .dca-symbol-field,.dca-strategy-field { grid-column:1/-1; }
  .dca-primary-fields { gap:8px; }
  .dca-config-panel :deep(.symbol-trigger),.dca-config-panel :deep(.app-control) { min-height:40px; height:40px; }
  .dca-submit { min-height:40px; }
  .dca-output-values { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .dca-output-values > * { padding:6px 8px; }
  .dca-output-values dd { font-size:17px; }
  .dca-supporting-charts { grid-template-columns:minmax(0,1fr); }
  .dca-roi-panel { height:420px; }
}
.dca-workspace.dca-results-expanded { grid-template-columns:minmax(0,1fr); }
@media(pointer:coarse) {
  .dca-config-panel :deep(.symbol-trigger),.dca-config-panel :deep(.app-control),.dca-submit { min-height:44px; height:44px; }
  .dca-expand-results { min-height:40px; min-width:40px; }
}
</style>
