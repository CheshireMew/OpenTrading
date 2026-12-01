<template>
  <section class="liquidity-page" :class="{ 'liquidity-page--embedded': embedded }" :aria-label="t('nav.signalLab')">
    <header class="liquidity-header">
      <div v-if="!embedded"><p class="eyebrow">{{ t('signalLab.pageKicker') }}</p><h1>{{ t('nav.signalLab') }}</h1></div>
        <div class="toolbar">
          <div class="toolbar-control">
            <span>{{ t('signalLab.historyRange') }}</span>
            <div class="segmented" role="group" :aria-label="t('signalLab.historyRange')">
              <button v-for="period in periods" :key="period" type="button" :aria-pressed="days === period"
                      :disabled="refreshing" @click="days = period">{{ t(`signalLab.range${period}`) }}</button>
            </div>
          </div>
          <div class="toolbar-control">
            <span>{{ t('signalLab.changeWindow') }}</span>
            <div class="segmented" role="group" :aria-label="t('signalLab.changeWindow')">
              <button v-for="period in windows" :key="period" type="button" :aria-pressed="changeDays === period"
                      :disabled="refreshing" @click="changeDays = period">{{ t('signalLab.days', { count: period }) }}</button>
            </div>
          </div>
          <button v-if="!PUBLIC_SITE" class="liquidity-button primary" type="button" :disabled="refreshing" @click="refreshLiquidity">
            {{ t(refreshing ? 'signalLab.refreshing' : 'signalLab.refresh') }}
          </button>
        </div>
      <div class="header-actions">
        <span class="date-pill">{{ today }}</span>
        <button type="button" class="liquidity-button" :disabled="loading || refreshing" @click="loadLiquidity">{{ t('signalLab.reload') }}</button>
      </div>
    </header>
    <div class="liquidity-content">
      <div v-if="liquidityError" class="notice error" role="alert">
        <strong>{{ t('signalLab.readError') }}</strong>
        <span>{{ liquidityError }}</span>
        <button type="button" class="liquidity-button" @click="loadLiquidity">{{ t('common.retry') }}</button>
      </div>
      <div v-else-if="(!liquidity && (loading || refreshing)) || refreshSummary || liquidity?.score === null" class="notice" :class="status.tone" role="status" aria-live="polite">{{ status.text }}</div>

      <div v-if="liquidity" class="content-grid">
        <article class="panel score-panel">
          <p class="eyebrow">{{ t('signalLab.currentRegime') }}</p>
          <div class="gauge" :style="{ '--score': liquidity.score ?? 0, '--gauge-color': pressureColor(liquidity.score) }">
            <div class="gauge-value">{{ n(liquidity.score, 0) }}<small>/100</small></div>
          </div>
          <strong class="score-state" :class="{ pressure: liquidity.tone === 'pressure' }">{{ backendText(liquidity.state) }}</strong>
          <p class="muted">{{ t('signalLab.scoreDirection') }}</p>
          <dl class="score-meta">
            <div><dt>{{ t('signalLab.coverage') }}</dt><dd>{{ pct(liquidity.coverage) }}</dd></div>
            <div><dt>{{ t('signalLab.rawScore') }}</dt><dd>{{ n(liquidity.raw_score) }}</dd></div>
            <div><dt>{{ t('signalLab.historySample') }}</dt><dd>{{ t('signalLab.weeks', { count: n(liquidity.thresholds.sample_size, 0) }) }}</dd></div>
            <div><dt>{{ t('signalLab.changeWindow') }}</dt><dd>{{ t('signalLab.days', { count: changeDays }) }}</dd></div>
          </dl>
        </article>

        <article class="panel history-panel">
          <div class="panel-head">
            <div><h2>{{ t('signalLab.pressureHistory') }}</h2></div>
            <span class="legend"><i></i>{{ t('signalLab.pressure') }}</span>
          </div>
          <SignalLabChart v-if="liquidity.history.length" :label="t('signalLab.pressureHistory')" :dates="liquidity.history.map(point=>point.date)" :series="[{name:t('signalLab.pressure'),values:liquidity.history.map(point=>point.score)}]" :min="0" :max="100" :thresholds="[liquidity.thresholds.p20,liquidity.thresholds.p50,liquidity.thresholds.p80]" />
          <p v-else class="empty">{{ t('signalLab.noPressure') }}</p>
        </article>

        <article class="panel wide">
          <div class="panel-head">
            <div><h2>{{ t('signalLab.drivers') }}</h2></div>
            <span class="muted">{{ liquidity.updated_at ? t('signalLab.lastObserved', { date: dateText(liquidity.updated_at) }) : t('signalLab.noObservation') }}</span>
          </div>
          <ol v-if="liquidity.alerts.length" class="driver-grid">
            <li v-for="(alert, index) in liquidity.alerts" :key="alert" class="driver">
              <span aria-hidden="true">{{ index + 1 }}</span>{{ backendText(alert) }}
            </li>
          </ol>
          <p v-else class="empty">{{ t('signalLab.noDrivers') }}</p>
        </article>

        <article class="panel wide">
          <div class="panel-head">
            <div><h2>{{ t('signalLab.indicators') }}</h2></div>
            <span class="muted">{{ t('signalLab.pressureScale') }}</span>
          </div>
          <div class="indicator-scroll">
            <table class="indicator-table" :aria-label="t('signalLab.indicators')">
              <colgroup><col v-for="column in columns" :key="column" :class="`col-${column}`"></colgroup>
              <thead class="sr-only"><tr><th v-for="column in columns" :key="column" scope="col">{{ t(`signalLab.${column}`) }}</th></tr></thead>
              <tbody v-for="group in indicatorGroups" :key="group.label" class="indicator-group">
                <tr class="indicator-group-row">
                  <th :colspan="columns.length" scope="rowgroup"><strong>{{ backendText(group.label) }}</strong><span>{{ backendText(group.description) }}</span></th>
                </tr>
                <tr class="indicator-column-head" aria-hidden="true">
                  <th v-for="column in columns" :key="column">{{ t(`signalLab.${column}`) }}</th>
                </tr>
                <tr v-for="{ item, component, spark } in group.rows" :key="item.indicator_id" class="indicator-row">
                  <td class="indicator-name" :data-label="t('signalLab.indicator')"><button type="button" class="indicator-open" aria-haspopup="dialog" :aria-label="t('workspaceViews.openDetail', { name: backendText(item.name) })" @click="selectedId = item.indicator_id"><strong>{{ backendText(item.name) }}<ArrowUpRightIcon aria-hidden="true" /></strong><small>{{ backendText(item.description) }}</small></button></td>
                  <td :data-label="t('signalLab.value')">{{ n(item.current_value) }} <small v-if="item.current_value !== null">{{ backendText(item.unit) }}</small></td>
                  <td :data-label="t('signalLab.trend')">
                    <button v-if="spark" type="button" class="indicator-spark-open" aria-haspopup="dialog" :aria-label="t('workspaceViews.openDetail', { name: backendText(item.name) })" @click="selectedId = item.indicator_id"><svg class="spark" viewBox="0 0 76 24" aria-hidden="true"><path :d="spark" /></svg></button>
                    <span v-else>—</span>
                  </td>
                  <td :data-label="t('signalLab.pressureScore')">
                    <span v-if="component?.score != null" class="pressure-bar"
                          :style="{ '--pressure': component.score + '%', '--bar-color': pressureColor(component.score) }">
                      <i aria-hidden="true"></i><b>{{ n(component.score, 0) }}</b>
                    </span>
                    <span v-else>—</span>
                  </td>
                  <td :data-label="t('signalLab.pressureZ')">{{ signed(component?.z_score) }}</td>
                  <td :data-label="t('signalLab.percentile')">{{ pct(component?.percentile) }}</td>
                  <td :data-label="t('signalLab.weight')">{{ item.is_scored ? pct(component?.effective_weight) : t('signalLab.observationOnly') }}</td>
                  <td :data-label="t('signalLab.contribution')">{{ signed(component?.contribution, 3) }}</td>
                  <td :data-label="t('signalLab.date')">
                    <span class="lag" :class="{ stale: item.is_stale }">{{ item.last_updated ? dateText(item.last_updated) : t('signalLab.noData') }}<template v-if="item.data_lag_days !== null"> · {{ t('signalLab.lagDays', { count: item.data_lag_days }) }}</template></span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </article>

        <article class="panel wide methodology">
          <div><h2>{{ t('signalLab.methodTitle') }}</h2></div>
          <p class="method-intro">{{ t('signalLab.intro') }}</p>
          <div class="method-grid">
            <div v-for="step in methodSteps" :key="step"><strong>{{ t(`signalLab.method${step}`) }}</strong><p>{{ t(`signalLab.method${step}Body`) }}</p></div>
          </div>
          <p class="scope-note"><strong>{{ t('signalLab.scope') }}</strong> {{ backendText(liquidity.data_scope_note) }}</p>
        </article>
      </div>
    </div>
    <LiquidityIndicatorDialog v-if="selectedIndicator" :indicator="selectedIndicator" :component="selectedComponent" :initial-days="days" :load-history="loadIndicatorHistory" @close="selectedId = ''" />
  </section>
</template>

<script setup lang="ts">
import SignalLabChart from '@/components/market/SignalLabChart.vue'
import LiquidityIndicatorDialog from '@/components/market/LiquidityIndicatorDialog.vue'
import { ArrowUpRightIcon } from '@heroicons/vue/24/outline'
import { computed, onDeactivated, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiGet, apiPost } from '@/api/request'
import { PUBLIC_SITE } from '@/app/publicSite'
import { useDateTime } from '@/composables/useDateTime'
import { backendText } from '@/i18n/backendText'
import type { SignalLabIndicator, SignalLabLiquidityResponse, SignalLabPoint, SignalLabPressureComponent } from '@/modules/market/contracts'
import { useSignalResource } from '@/modules/market/signalLab'

defineProps<{ embedded?: boolean }>()

const { t, locale } = useI18n()
const { formatDate } = useDateTime()
const today = computed(() => formatDate(new Date(), { weekday: 'short', month: 'long' }))
const periods = [180, 365, 1095, 1825]
const windows = [7, 30, 90]
const columns = ['indicator', 'value', 'trend', 'pressureScore', 'pressureZ', 'percentile', 'weight', 'contribution', 'date']
const methodSteps = ['Direction', 'Normalize', 'Weight', 'Rank']
const days = ref(365)
const changeDays = ref(30)
const refreshing = ref(false)
const refreshSummary = ref<{ series: number; rows: number }>()
const { data: liquidity, loading, error: liquidityError, load } = useSignalResource<SignalLabLiquidityResponse>()
const selectedId = ref('')
const selectedIndicator = computed(() => liquidity.value?.indicators.find(item => item.indicator_id === selectedId.value))
const selectedComponent = computed(() => liquidity.value?.components.find(item => item.indicator_id === selectedId.value))
const detailCache = new Map<string, SignalLabIndicator>()
watch(liquidity, () => detailCache.clear())
onDeactivated(() => { selectedId.value = '' })
async function loadIndicatorHistory(indicatorId: string, period: number, signal: AbortSignal): Promise<SignalLabIndicator> {
  const key = `${indicatorId}:${period}`
  const cached = detailCache.get(key)
  if (cached) return cached
  const item = await apiGet('signal_lab_liquidity_indicator', { query: { indicator_id: indicatorId, days: period }, signal })
  if (!signal.aborted) detailCache.set(key, item)
  return item
}

const dateText = (value: string) => {
  const date = value.slice(0, 10)
  return locale.value === 'zh-CN' ? date.replace(/-/g, '/') : date
}
const n = (value: number | null | undefined, decimals = 2) => typeof value === 'number' && Number.isFinite(value)
  ? value.toLocaleString(locale.value, { maximumFractionDigits: decimals })
  : '—'
const pct = (value: number | null | undefined) => value == null ? '—' : `${n(value, 1)}%`
const signed = (value: number | null | undefined, decimals = 2) => value != null && value > 0 ? `+${n(value, decimals)}` : n(value, decimals)

function pressureColor(value: number | null): string {
  const thresholds = liquidity.value?.thresholds
  if (value === null || !thresholds) return 'var(--liquidity-neutral)'
  if (value >= thresholds.p80) return 'var(--liquidity-red)'
  if (value >= thresholds.p50) return 'var(--liquidity-amber)'
  return 'var(--liquidity-green)'
}

function fetchLiquidity(signal: AbortSignal) {
  return apiGet('signal_lab_liquidity', { signal, query: { days: days.value, change_days: changeDays.value } })
}

function loadLiquidity() {
  refreshSummary.value = undefined
  return load(fetchLiquidity)
}

async function refreshLiquidity() {
  if (PUBLIC_SITE) return loadLiquidity()
  refreshing.value = true
  refreshSummary.value = undefined
  try {
    await load(async signal => {
      const updated = await apiPost('refresh_signal_lab_liquidity', {}, { signal, client: 'longTask' })
      const result = days.value === 365 && changeDays.value === 30 ? updated.liquidity : await fetchLiquidity(signal)
      if (!signal.aborted) {
        refreshSummary.value = { series: updated.refresh.series_count, rows: updated.refresh.row_count }
      }
      return result
    })
  } finally {
    refreshing.value = false
  }
}

watch([days, changeDays], loadLiquidity, { immediate: true })

const status = computed(() => {
  if (refreshing.value) return { tone: 'info', text: t('signalLab.refreshingNote') }
  if (loading.value || !liquidity.value) return { tone: 'info', text: t('signalLab.loading') }
  if (refreshSummary.value) {
    const { series, rows } = refreshSummary.value
    return { tone: 'success', text: t('signalLab.refreshed', { series: n(series, 0), rows: n(rows, 0) }) }
  }
  return liquidity.value.score === null
    ? { tone: 'warning', text: t('signalLab.noScore') }
    : { tone: 'success', text: t('signalLab.scoreCoverage', { coverage: n(liquidity.value.coverage, 1) }) }
})

function miniChartPath(history: SignalLabPoint[]): string {
  const values = history.slice(-50).map(point => point.value)
  if (values.length < 2) return ''
  const minimum = Math.min(...values)
  const range = Math.max(...values) - minimum || 1
  return values.map((value, index) =>
    `${index === 0 ? 'M' : 'L'}${(index * 74 / (values.length - 1)).toFixed(1)},${(22 - (value - minimum) * 20 / range).toFixed(1)}`,
  ).join(' ')
}

const indicatorGroups = computed(() => {
  const groups = new Map<string, {
    label: string
    description: string
    rows: { item: SignalLabIndicator; component?: SignalLabPressureComponent; spark: string }[]
  }>()
  const byIndicator = new Map(liquidity.value?.components.map(item => [item.indicator_id, item]))
  for (const item of liquidity.value?.indicators ?? []) {
    let group = groups.get(item.group_label)
    if (!group) {
      group = { label: item.group_label, description: item.group_description, rows: [] }
      groups.set(item.group_label, group)
    }
    group.rows.push({ item, component: byIndicator.get(item.indicator_id), spark: miniChartPath(item.history) })
  }
  return [...groups.values()]
})

</script>

<style scoped src="./signalLabLiquidity.css"></style>
