<template>
  <div class="app-page halving-page">
    <div class="app-page-inner-wide halving-layout">
    <h1 class="app-title">{{ $t('nav.halving') }}</h1>
    <!-- Summary Cards -->
    <div class="halving-summary-grid halving-summary-strip">
      <!-- Card 1: Countdown -->
      <div class="app-card relative overflow-hidden transition-all">
        <h3 class="text-sm font-medium text-stone-500 dark:text-slate-400">{{ $t('halving.nextHalvingEstimate') }}</h3>
        <div class="halving-next-value">
          <p class="halving-estimate-date font-semibold text-stone-950 dark:text-white">{{ nextHalvingDate || '—' }}</p>
          <span v-if="daysToHalving !== null" class="halving-countdown">
            <ClockIcon class="h-3.5 w-3.5" aria-hidden="true" />
            {{ daysToHalving }} {{ $t('halving.daysLeft') }}
          </span>
        </div>
        <AppFeedback persistent :message="halvingEstimateFailed?$t(nextHalvingDate?'halving.estimateStale':'halving.estimateUnavailable'):''" kind="warning" />
      </div>

      <!-- Card 2: Price -->
      <div class="app-card relative overflow-hidden transition-all">
        <div class="halving-price-label"><h3 class="text-sm font-medium text-stone-500 dark:text-slate-400">{{ $t(priceStale && currentPrice != null ? 'halving.lastQuote' : 'halving.currentPrice') }}</h3><span>BTC/USDT</span></div>
        <div class="halving-next-value">
          <p class="halving-current-price font-semibold text-stone-950 dark:text-white">{{ formatPrice(currentPrice) }}</p>
          <time :datetime="currentPriceUpdatedAt || undefined" class="app-muted text-xs">{{ currentPriceUpdatedAt ? formatDateTime(currentPriceUpdatedAt) : '\u00a0' }}</time>
        </div>
      </div>

      <!-- Card 3: Cycle Progress -->
      <div class="halving-progress-card app-card relative overflow-hidden">
        <div class="halving-progress-label">
          <h3 class="text-sm font-medium text-stone-500 dark:text-slate-400">{{ $t('halving.cycleProgress') }}</h3>
          <span v-if="cycleProgress !== null" class="text-xs font-semibold text-[var(--ui-title)]">{{ cycleProgress }}%</span>
        </div>
        <div v-if="cycleProgress !== null">
          <div class="halving-progress-track flex overflow-hidden bg-stone-200 dark:bg-gray-700" role="progressbar" :aria-label="$t('halving.cycleProgress')" :aria-valuenow="cycleProgress" :aria-valuemin="0" :aria-valuemax="100">
            <div :style="{ width: cycleProgress + '%' }" class="flex flex-col justify-center whitespace-nowrap bg-[var(--ui-accent)] text-center text-[var(--ui-onAccent)] shadow-none transition-all duration-1000 ease-out"></div>
          </div>
          <div class="halving-progress-dates app-muted">
            <span>{{ lastHalvingDate }}</span>
            <span>{{ $t('halving.estimatedDate', { date: nextHalvingDate }) }}</span>
          </div>
        </div>
        <p v-else class="mt-2 text-stone-500 dark:text-slate-400">—</p>
      </div>
    </div>

    <AppFeedback persistent :message="error" :action-label="$t('halving.retry')" @action="retry" />

    <!-- Main Chart -->
    <div class="app-panel halving-chart-panel">
      <div class="halving-chart-toolbar">
        <div class="halving-chart-heading">
           <h2 class="flex items-center text-base font-semibold text-stone-950 dark:text-white">
             <ChartBarIcon class="mr-2 h-5 w-5 text-[var(--ui-title)]" aria-hidden="true" />
             {{ $t('halving.chartTitle') }}
           </h2>
           <div v-if="showPhases" class="flex flex-wrap items-center gap-1.5 text-xs text-stone-500 dark:text-slate-400">
                <span class="h-2.5 w-2.5 rounded-sm bg-green-500/20 border border-green-500/50"></span>
                <span>{{ $t('halving.accumulation') }}</span>
                <span class="h-2.5 w-2.5 rounded-sm bg-orange-500/20 border border-orange-500/50"></span>
                <span>{{ $t('halving.bullRun') }}</span>
           </div>
        </div>

        <div class="halving-chart-controls">
           <!-- Scale Toggle -->
           <div class="halving-scale-controls flex border border-stone-200 bg-white dark:border-slate-700 dark:bg-gray-700">
               <button
                  type="button"
                  @click="scaleType = 'logarithmic'"
                  class="app-segment-button" :aria-pressed="scaleType === 'logarithmic'"
                  :class="{ 'is-active': scaleType === 'logarithmic' }"
               >
                  {{ $t('halving.log') }}
               </button>
               <button
                  type="button"
                  @click="scaleType = 'linear'"
                  class="app-segment-button" :aria-pressed="scaleType === 'linear'"
                  :class="{ 'is-active': scaleType === 'linear' }"
               >
                  {{ $t('halving.linear') }}
               </button>
           </div>

           <!-- Phases Toggle -->
           <label class="inline-flex items-center cursor-pointer">
              <input type="checkbox" v-model="showPhases" class="sr-only peer">
              <div class="peer relative h-5 w-9 bg-stone-200 peer-checked:bg-[var(--ui-accent)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--ui-accent)] peer-focus-visible:ring-offset-2 dark:bg-gray-700 after:absolute after:start-[2px] after:top-[2px] after:h-4 after:w-4 after:border after:border-gray-300 after:bg-white after:transition-all after:content-[''] peer-checked:after:translate-x-full peer-checked:after:border-[var(--ui-onAccent)] peer-checked:after:bg-[var(--ui-onAccent)] rtl:peer-checked:after:-translate-x-full dark:border-gray-600"></div>
              <span class="ms-2 text-xs font-medium text-stone-900 dark:text-gray-300">{{ $t('halving.phases') }}</span>
            </label>
        </div>
      </div>

      <div class="app-chart-frame halving-chart-frame">
        <canvas ref="chartCanvas" role="img" :aria-label="$t('halving.chartTitle')"></canvas>
        <div v-if="loading" class="absolute inset-0 flex items-center justify-center bg-gray-50/80 backdrop-blur-sm dark:bg-gray-900/80">
          <div class="flex flex-col items-center">
             <div class="h-12 w-12 animate-spin rounded-full border-4 border-[var(--ui-accent)] border-t-transparent"></div>
             <span class="mt-3 text-sm font-medium text-stone-500">{{ $t('halving.loading') }}</span>
          </div>
        </div>
      </div>
      <ChartTimeRange :model-value="visibleRange" :domain="chartRanges.domain" :points="overviewPoints" :presets="rangePresets" compact class="halving-time-range" @update:model-value="setVisibleRange" />
    </div>
    </div>
  </div>
</template>

<script setup>
import AppFeedback from '@/components/AppFeedback.vue'
import { ClockIcon, ChartBarIcon } from '@heroicons/vue/24/outline'
import ChartTimeRange from '@/components/ChartTimeRange.vue'
import { useHalvingPage } from '@/modules/market'

const {
  loading,
  error,
  retry,
  chartCanvas,
  visibleRange,
  setVisibleRange,
  chartRanges,
  rangePresets,
  overviewPoints,
  currentPrice, currentPriceUpdatedAt, priceStale, formatDateTime,
  showPhases,
  scaleType,
  halvingEstimateFailed,
  lastHalvingDate,
  nextHalvingDate,
  daysToHalving,
  cycleProgress,
  formatPrice,
} = useHalvingPage()
</script>

<style scoped>
.halving-page { height:100%; }
.halving-layout { display:flex; flex-direction:column; height:100%; gap:12px; padding:18px 24px 16px; }
.halving-layout > :not([hidden]) ~ :not([hidden]) { margin-block:0; }
.halving-layout > h1 { flex:none; font-size:24px; }
.halving-summary-strip { display:grid; grid-template-columns:minmax(0,1.2fr) minmax(0,.8fr) minmax(0,1.4fr); flex:none; border-block:1px solid var(--ui-border); gap:0; }
.halving-summary-strip .app-card { min-width:0; min-height:88px; border:0; border-radius:0; background:transparent; padding:12px 16px; }
.halving-summary-strip .app-card + .app-card { border-left:1px solid var(--ui-border); }
.halving-summary-strip h3 { font-size:12px; }
.halving-next-value { display:flex; flex-wrap:wrap; align-items:baseline; gap:4px 12px; margin-top:6px; }
.halving-estimate-date,.halving-current-price { font-size:24px; line-height:1.25; font-variant-numeric:tabular-nums; white-space:nowrap; }
.halving-countdown { display:inline-flex; align-items:center; gap:4px; font-size:12px; white-space:nowrap; color:var(--ui-muted); }
.halving-price-label,.halving-progress-label { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.halving-price-label > span { font-size:11px; color:var(--ui-muted); }
.halving-next-value time { display:block; flex-basis:100%; font-variant-numeric:tabular-nums; }
.halving-summary-strip .halving-progress-card { grid-column:auto; }
.halving-progress-track { height:6px; margin-top:10px; }
.halving-progress-dates { display:flex; justify-content:space-between; gap:8px; margin-top:8px; font-size:11px; }
.halving-chart-panel { display:flex; flex:1 0 420px; flex-direction:column; gap:8px; min-height:420px; padding:12px; }
.halving-chart-toolbar,.halving-chart-heading,.halving-chart-controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; }
.halving-chart-toolbar { flex:none; justify-content:space-between; }
.halving-chart-controls { margin-left:auto; gap:12px; }
.halving-scale-controls { padding:2px; }
.halving-scale-controls .app-segment-button { min-height:28px; padding:3px 10px; font-size:12px; }
.halving-chart-frame { position:relative; flex:1; min-height:280px; min-width:0; width:100%; padding:4px; }
.halving-chart-panel > .halving-time-range { --range-color:var(--ui-favorite); flex:none; margin-top:0; }
@container app-content (max-width:56rem) {
  .halving-layout { padding:16px; }
  .halving-summary-strip { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .halving-summary-strip .app-card { min-height:104px; padding:10px 12px; }
  .halving-summary-strip .halving-progress-card { grid-column:1 / -1; border-left:0; border-top:1px solid var(--ui-border); }
}
@container app-content (max-width:34rem) {
  .halving-layout { gap:10px; padding:12px; }
  .halving-layout > h1 { font-size:22px; }
  .halving-summary-strip .app-card { padding:10px 8px; }
  .halving-next-value { gap:4px; }
  .halving-estimate-date,.halving-current-price { font-size:20px; }
  .halving-price-label { align-items:flex-start; flex-direction:column; gap:2px; }
  .halving-chart-panel { padding:8px; }
  .halving-chart-toolbar { gap:6px; }
  .halving-chart-heading { gap:6px 12px; }
}
@media (pointer:coarse) { .halving-scale-controls .app-segment-button { min-height:40px; } }
</style>
