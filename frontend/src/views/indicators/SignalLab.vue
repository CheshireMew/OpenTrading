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
            <AppActionLabel :busy="refreshing" :idle="t('signalLab.refresh')" :pending="t('signalLab.refreshing')" />
          </button>
        </div>
      <div class="header-actions">
        <span class="date-pill">{{ today }}</span>
        <button type="button" class="liquidity-button" :disabled="loading || refreshing" @click="loadLiquidity">{{ t('signalLab.reload') }}</button>
      </div>
    </header>
    <div class="liquidity-content">
      <AppFeedback :message="liquidityError" :action-label="t('common.retry')" @action="loadLiquidity" />
      <AppFeedback :message="liquidity?.score===null?t('signalLab.noScore'):''" kind="warning" />
      <AppFeedback :message="liquidity?.indicators.some(item=>item.is_scored&&item.is_stale)?t('signalLab.staleScore'):''" kind="warning" />

      <div v-if="liquidity" class="content-grid">
        <article class="panel score-panel">
          <p class="eyebrow">{{ t('signalLab.pressureKicker') }}</p>
          <div class="gauge" :style="{ '--score': liquidity.score ?? 0, '--gauge-color': pressureColor(liquidity.score) }">
            <div class="gauge-value">{{ n(liquidity.score, 0) }}<small>/100</small></div>
          </div>
          <strong class="score-state historical">{{ historicalRank }}</strong>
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
          <SignalLabChart v-if="liquidity.history.length" preference-key="liquidity-pressure" :label="t('signalLab.pressureHistory')" :dates="liquidity.history.map(point=>point.date)" :series="[{name:t('signalLab.pressure'),values:liquidity.history.map(point=>point.score)}]" :min="0" :max="100" :thresholds="[liquidity.thresholds.p20,liquidity.thresholds.p50,liquidity.thresholds.p80]" />
          <p v-else class="empty">{{ t('signalLab.noPressure') }}</p>
        </article>

        <article v-if="liquidity.assessment" class="panel wide environment-panel">
          <div class="panel-head">
            <h2>{{ t('signalLab.environment') }}</h2>
            <strong class="environment-state" :class="liquidity.assessment.tone">{{ t(`signalLab.assessment.state_${liquidity.assessment.state_code}`) }}</strong>
          </div>
          <div class="environment-grid">
            <section v-for="panel in environmentPanels" :key="panel.id" class="environment-axis" :data-axis="panel.id">
              <h3>{{ t(`signalLab.assessment.axis_${panel.id}`) }}</h3>
              <dl class="environment-metrics">
                <div v-for="row in panel.rows" :key="row.id" :data-metric="row.id">
                  <dt>{{ row.label }}</dt>
                  <dd>{{ row.signed ? signed(row.value, row.decimals) : n(row.value, row.decimals) }}<small v-if="row.unit"> {{ row.unit }}</small></dd>
                  <time v-if="row.date">{{ row.baselineDate ? dateText(row.baselineDate) + ' → ' : '' }}{{ dateText(row.date) }}</time>
                </div>
              </dl>
              <p v-if="panel.id === 'funding' && liquidity.assessment.policy_transition" class="data-pending">{{ t('signalLab.pendingMatchedSofr') }}</p>
              <dl class="source-dates"><div v-for="(date, id) in panel.source_dates" :key="id"><dt>{{ sourceName(String(id)) }}</dt><dd>{{ dateText(date) }}</dd></div></dl>
            </section>
          </div>
          <p v-for="issue in liquidity.assessment.issues" :key="issue.code + JSON.stringify(issue.params)" class="assessment-issue">{{ t(`signalLab.assessment.metric_${issue.params.metric}`) }} · {{ t('signalLab.noData') }}</p>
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
                  <th :colspan="columns.length" scope="rowgroup"><strong>{{ backendText(group.label) }}</strong></th>
                </tr>
                <tr class="indicator-column-head" aria-hidden="true">
                  <th v-for="column in columns" :key="column">{{ t(`signalLab.${column}`) }}</th>
                </tr>
                <tr v-for="{ item, component, spark } in group.rows" :key="item.indicator_id" class="indicator-row">
                  <td class="indicator-name" :data-label="t('signalLab.indicator')"><button type="button" class="indicator-open" aria-haspopup="dialog" :aria-label="t('workspaceViews.openDetail', { name: backendText(item.name) })" @click="selectedId = item.indicator_id"><strong>{{ backendText(item.name) }}<ArrowUpRightIcon aria-hidden="true" /></strong></button></td>
                  <td :data-label="t('signalLab.value')">{{ n(item.current_value, item.unit === 'B USD' ? 3 : 2) }} <small v-if="item.current_value !== null">{{ backendText(item.unit) }}</small></td>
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

      </div>
    </div>
    <LiquidityIndicatorDialog v-if="selectedIndicator" :key="selectedIndicator.indicator_id" :indicator="selectedIndicator" :component="selectedComponent" :initial-days="days" :load-history="loadIndicatorHistory" @close="selectedId = ''" />
  </section>
</template>

<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import SignalLabChart from '@/components/market/SignalLabChart.vue'
import LiquidityIndicatorDialog from '@/components/market/LiquidityIndicatorDialog.vue'
import { ArrowUpRightIcon } from '@heroicons/vue/24/outline'
import { computed, onDeactivated, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiGet, apiPost } from '@/api/request'
import { PUBLIC_SITE } from '@/app/publicSite'
import { useDateTime } from '@/composables/useDateTime'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { backendText } from '@/i18n/backendText'
import type { SignalLabIndicator, SignalLabLiquidityResponse, SignalLabPoint, SignalLabPressureComponent, SignalLabLiquidityMetric } from '@/modules/market/contracts'
import { useSignalResource } from '@/modules/market/signalLab'

defineProps<{ embedded?: boolean }>()

const { t, locale } = useI18n()
const { formatDate } = useDateTime()
const today = computed(() => formatDate(new Date(), { weekday: 'short', month: 'long' }))
const periods = [180, 365, 1095, 1825]
const windows = [7, 30, 90]
const columns = ['indicator', 'value', 'trend', 'pressureScore', 'pressureZ', 'percentile', 'weight', 'contribution', 'date']
const days = ref(365)
const changeDays = ref(30)
rememberPreferences('signal-lab', { days, changeDays }, { days: value => periods.includes(value), changeDays: value => windows.includes(value) })
const refreshing = ref(false)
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
const environmentPanels = computed(() => {
  const assessment = liquidity.value?.assessment
  if (!assessment) return []
  type Row = { id: string; label: string; value: number | null | undefined; unit: string; decimals: number; signed?: boolean; date?: string | null; baselineDate?: string | null }
  const metrics = assessment.metrics
  const label = (key: string, days = assessment.change_days) => t(`signalLab.metricLabels.${key}`, { days })
  const metric = (id: string, key: string, name: string, unit: string, scale = 1, delta = false, decimals = 2): Row => {
    const item: SignalLabLiquidityMetric | undefined = metrics?.[key]
    const value = item?.available ? (delta ? item.delta : item.value) : null
    return { id, label: name, value: value == null ? null : value / scale, unit, decimals, signed: delta,
      date: item?.date, baselineDate: delta ? item?.baseline_date : null }
  }
  const market = (id: string, name: string, unit = ''): Row => {
    const item = liquidity.value?.indicators.find(item => item.indicator_id === id)
    return { id, label: name, value: item?.is_stale ? null : item?.current_value, unit, decimals: 2, date: item?.last_updated }
  }
  const rows: Record<string, Row[]> = {
    supply: [metric('netChange', 'net', label('netChange'), 'B USD', 1000, true),
      metric('reservesChange', 'reserves', label('reservesChange'), 'B USD', 1000, true),
      metric('net90Change', 'net90', label('netChange', 90), 'B USD', 1000, true),
      metric('reserves90Change', 'reserves90', label('reservesChange', 90), 'B USD', 1000, true)],
    funding: [metric('spread', 'spread', 'SOFR−IORB', 'bp'),
      { id: 'spreadMedian', label: label('spreadMedian'), value: assessment.funding_median_bp, unit: 'bp', decimals: 2 },
      metric('policy', 'policy', 'IORB', '%'),
      metric('policyChange', 'policy', label('policyChange'), 'bp', 0.01, true),
      metric('srf', 'srf', label('srf'), 'B USD', 1, false, 3)],
    buffer: [metric('onrrp', 'onrrp', 'ON RRP', 'B USD', 1, false, 3),
      metric('onrrpChange', 'onrrp', label('onrrpChange'), 'B USD', 1, true, 3),
      metric('reserves', 'reserves', label('reserves'), 'B USD', 1000, false, 3),
      { id: 'bufferRatio', label: label('bufferRatio'), value: assessment.buffer_ratio_pct, unit: '%', decimals: 4 }],
    market: [market('VIX', 'VIX'), market('HY_SPREAD', label('hySpread'), '%'), market('US10Y_REAL', label('realYield'), '%')],
  }
  return assessment.panels.map(panel => ({ ...panel, rows: rows[panel.id] ?? [] }))
})
const historicalRank = computed(() => {
  const value = liquidity.value?.score
  const rank = value == null ? 'unknown' : value <= 20 ? 'low' : value < 50 ? 'midLow' : value < 80 ? 'midHigh' : 'high'
  return t(`signalLab.rank_${rank}`)
})
const sourceName = (id: string) => id === 'IORB' ? 'IORB' : id === 'SOFR_IORB' ? 'SOFR−IORB'
  : ({ FED_BALANCE: 'Fed', RESERVES: t('signalLab.assessment.reservesLabel'), TGA: 'TGA', ONRRP: 'ON RRP', SRF_USAGE: 'SRF', US10Y_REAL: '10Y Real', HY_SPREAD: 'HY Spread' } as Record<string, string>)[id] ?? id

function pressureColor(value: number | null): string {
  const thresholds = liquidity.value?.thresholds
  if (value === null || !thresholds) return 'var(--liquidity-neutral)'
  if (value >= thresholds.p80) return 'var(--liquidity-red)'
  if (value >= thresholds.p50) return 'var(--liquidity-amber)'
  return 'var(--liquidity-neutral)'
}

function fetchLiquidity(signal: AbortSignal) {
  return apiGet('signal_lab_liquidity', { signal, query: { days: days.value, change_days: changeDays.value } })
}

function loadLiquidity() {
  return load(fetchLiquidity)
}

async function refreshLiquidity() {
  if (PUBLIC_SITE) return loadLiquidity()
  refreshing.value = true
  try {
    await load(async signal => {
      const updated = await apiPost('refresh_signal_lab_liquidity', {}, { signal, client: 'longTask' })
      const result = days.value === 365 && changeDays.value === 30 ? updated.liquidity : await fetchLiquidity(signal)
      return result
    })
  } finally {
    refreshing.value = false
  }
}

watch([days, changeDays], loadLiquidity, { immediate: true })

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
    rows: { item: SignalLabIndicator; component?: SignalLabPressureComponent; spark: string }[]
  }>()
  const byIndicator = new Map(liquidity.value?.components.map(item => [item.indicator_id, item]))
  for (const item of liquidity.value?.indicators ?? []) {
    let group = groups.get(item.group_label)
    if (!group) {
      group = { label: item.group_label, rows: [] }
      groups.set(item.group_label, group)
    }
    group.rows.push({ item, component: byIndicator.get(item.indicator_id), spark: miniChartPath(item.history) })
  }
  return [...groups.values()]
})

</script>

<style scoped src="./signalLabLiquidity.css"></style>
