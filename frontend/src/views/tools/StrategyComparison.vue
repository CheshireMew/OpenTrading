<template>
  <div class="app-page strategy-page">
    <div class="app-page-inner-wide strategy-inner">
      <header class="app-workspace-header strategy-header">
        <div class="strategy-heading"><h1 class="app-title">{{ t('strategyComparison.title') }}</h1><span class="strategy-paper">{{ t('strategyComparison.paper') }}</span></div>
        <div class="strategy-modes" role="tablist" :aria-label="t('strategyComparison.mode')">
          <button v-for="item in modes" :id="`comparison-tab-${item}`" :key="item" role="tab" :aria-selected="mode === item" :aria-controls="`comparison-panel-${item}`" :disabled="busy" @click="changeMode(item)">{{ t(`strategyComparison.modes.${item}`) }}</button>
        </div>
        <div class="strategy-actions">
          <span v-if="mode === 'live' && status" class="strategy-status" :class="{ running: status.status === 'running' && !stale && !status.last_error }"><i />{{ t(`strategyComparison.status.${status.status}`) }}</span>
          <button v-if="mode === 'live' && status?.can_start" class="app-button-primary" :disabled="busy" @click="start">{{ t(busy ? 'strategyComparison.starting' : 'strategyComparison.start') }}</button>
          <button v-if="mode === 'live' && status?.can_stop && !confirmStop" class="app-button-secondary" :disabled="busy" @click="confirmStop = true">{{ t('strategyComparison.stop') }}</button>
          <button class="app-icon-button" :disabled="loading || busy" :aria-label="t('strategyComparison.refresh')" @click="refresh"><ArrowPathIcon class="h-4 w-4" :class="{ 'animate-spin': loading }" /></button>
        </div>
      </header>
      <div class="strategy-context"><span>BTC/USDT</span><span>{{ fixedPattern ? t('strategyComparison.fixedInitial') : t('strategyComparison.initial', { amount: number(status?.initial_equity ?? 100000, 0) }) }}</span><span>{{ t('strategyComparison.fee') }}</span><span v-if="mode === 'live' && status?.price && !clocksDiffer">BTC {{ number(status.price) }} USDT</span><span v-if="mode === 'history' && history">{{ t(history.timeframe === '1m' ? 'strategyComparison.minuteBars' : 'strategyComparison.historyBars', { count: history.bars.toLocaleString(locale) }) }}</span></div>
      <AppFeedback persistent :message="error" :action-label="t('common.retry')" :action-disabled="loading || busy" @action="refresh" />
      <details v-if="mode === 'history' && supplementSources" class="strategy-rules">
        <summary>{{ t('strategyComparison.supplementSources', { sources: supplementSources }) }}</summary>
        <p v-if="history?.supplement_fills?.length">{{ t('strategyComparison.supplementTrades') }}</p>
        <p v-for="fill in history?.supplement_fills" :key="fill.sequence">
          {{ formatDateTime(fill.time) }} · {{ t(`strategyComparison.names.${fill.sleeve}`) }} ·
          {{ action(fill) }} · {{ number(fill.price) }} USDT · {{ venueName(fill.supplement_exchange) }}
        </p>
      </details>
      <div v-if="mode === 'live' && confirmStop" class="strategy-stop-confirm" role="alert"><span>{{ t('strategyComparison.stopConfirm') }}</span><button class="app-button-secondary" :disabled="busy" @click="confirmStop = false">{{ t('strategyComparison.cancel') }}</button><button class="app-button-primary" :disabled="busy" @click="stop">{{ t(busy ? 'strategyComparison.stopping' : 'strategyComparison.stop') }}</button></div>
      <AppFeedback :message="mode === 'live' ? status?.last_error || (stale ? t('strategyComparison.stale') : '') : ''" kind="warning" />
      <div :id="`comparison-panel-${mode}`" class="strategy-mode-panel" role="tabpanel" :aria-labelledby="`comparison-tab-${mode}`" :aria-busy="loading">
        <div class="strategy-dashboard" :class="{ 'has-sidebar': mode === 'live' }">
          <section class="app-panel strategy-chart-panel">
            <div class="strategy-chart-heading">
              <h2>{{ t('strategyComparison.returns') }}</h2>
              <div class="strategy-ranges">
                <button v-if="returnsChart?.filtered" @click="returnsChart?.restore()">{{ t('strategyComparison.showAllLines') }}</button>
                <button v-if="canLog" :aria-pressed="logScale" :title="t('strategyComparison.logHint')" @click="logScale = !logScale">{{ t('strategyComparison.logScale') }}</button>
              </div>
              <div class="strategy-ranges" :aria-label="t('strategyComparison.range')">
                <button v-for="item in ranges" :key="item" :aria-pressed="range === item" @click="changeRange(item)">{{ t(`strategyComparison.ranges.${item}`) }}</button>
              </div>
            </div>
            <ComparisonReturnsChart ref="returnsChart" :key="mode + ':' + range" :log-scale="canLog && logScale" :points="curve" :detail-points="detailPoints" :accounts="status?.accounts" :sleeves="displayAccounts.map(account => account.id)" :started-at="status?.started_at ?? null" :mode="mode" :loading="loading" @detail="loadDetail" />
            <div class="strategy-chart-foot">
              <span v-if="mode === 'history' && history">{{ t('strategyComparison.historyPeriod', { start: formatDateTime(curve[0]?.time ?? history.start), end: formatDateTime(curve[curve.length - 1]?.time ?? history.end) }) }}</span>
              <span v-else-if="status?.started_at">{{ t('strategyComparison.since', { time: formatDateTime(status.started_at) }) }}</span>
              <span v-else-if="mode === 'live'">{{ t('strategyComparison.waiting') }}</span>
              <span v-if="mode === 'live' && status?.updated_at">{{ t('strategyComparison.updated', { time: formatDateTime(status.updated_at) }) }}</span>
              <span v-if="mode === 'history'">{{ t(seven ? 'strategyComparison.minuteBasis' : 'strategyComparison.historyBasis') }}</span>
            </div>
          </section>
          <ComparisonLiveSidebar v-if="mode === 'live'" :status="liveStatus" :fills="liveFills" :colors="colors" :loading="loading" />
        </div>
        <section v-if="status" class="app-panel strategy-table-panel">
          <div class="strategy-table-scroll"><table class="strategy-table">
            <thead><tr><th>{{ t('strategyComparison.strategy') }}</th><th>{{ t('strategyComparison.return') }}</th><th v-if="mode === 'history'">{{ t('strategyComparison.annualized') }}</th><th>{{ t('strategyComparison.equity') }}</th><th>{{ t('strategyComparison.drawdown') }}</th><th>{{ t(mode === 'history' ? 'strategyComparison.endingPosition' : 'strategyComparison.position') }}</th><th>{{ t('strategyComparison.closedTrades') }}</th><th>{{ t('strategyComparison.fees') }}</th></tr></thead>
            <tbody><tr v-for="account in displayAccounts" :key="account.id">
              <th scope="row"><span class="strategy-dot" :style="{ background: colors[account.id] }" />{{ (account.id === 'supertrend' && seven ? t('strategyComparison.superMomentum') : t(`strategyComparison.names.${account.id}`)) }}<template v-if="account.id !== 'buy_hold'"> · {{ t(`strategyComparison.periods.${account.timeframe ?? '4h'}`) }}</template><small v-if="clocksDiffer && account.observed_at"> · {{ formatDateTime(account.observed_at) }}</small></th>
              <td class="strategy-return" :class="sign(account.return_pct)">{{ percent(account.return_pct) }}</td>
              <td v-if="mode === 'history'">{{ account.annualized_return_pct == null ? '—' : percent(account.annualized_return_pct) }}</td>
              <td>{{ number(account.equity) }}<small> USDT</small></td><td>{{ number(account.max_drawdown_pct) }}%</td>
              <td><span>{{ t(`strategyComparison.positions.${account.position}`) }}</span><small v-if="account.quantity"> {{ number(Math.abs(account.quantity), 6) }} BTC</small><span v-if="mode === 'live' && account.pending" class="strategy-pending">{{ t(`strategyComparison.pending.${account.pending}`) }}</span></td>
              <td>{{ account.closed_trades }}</td><td>{{ number(account.fees) }}<small> USDT</small></td>
            </tr></tbody>
          </table></div>
        </section>
        <section class="app-panel strategy-fills-panel">
          <h2>{{ t(mode === 'history' ? 'strategyComparison.historicalTrades' : 'strategyComparison.recentTrades') }}</h2>
          <div v-if="!fills.length" class="strategy-no-fills">{{ t('strategyComparison.noTrades') }}</div>
          <div v-else class="strategy-table-scroll"><table class="strategy-table">
            <thead><tr><th>{{ t('strategyComparison.time') }}</th><th>{{ t('strategyComparison.strategy') }}</th><th>{{ t('strategyComparison.action') }}</th><th>{{ t('strategyComparison.price') }}</th><th>{{ t('strategyComparison.quantity') }}</th><th>{{ t('strategyComparison.fees') }}</th><th>{{ t('strategyComparison.realized') }}</th></tr></thead>
            <tbody><tr v-for="fill in fills" :key="fill.sequence"><td>{{ formatDateTime(fill.time) }}</td><td>{{ (fill.sleeve === 'supertrend' && seven ? t('strategyComparison.superMomentum') : t(`strategyComparison.names.${fill.sleeve}`)) }}</td><td>{{ action(fill) }}</td><td>{{ number(fill.price) }} <small v-if="fill.supplement_exchange">{{ venueName(fill.supplement_exchange) }}</small></td><td>{{ number(fill.quantity, 6) }} BTC</td><td>{{ number(fill.fee) }}</td><td :class="sign(fill.realized_pnl)">{{ fill.realized_pnl === null ? '—' : number(fill.realized_pnl) }}</td></tr></tbody>
          </table></div>
        </section>
      </div>
      <details v-if="seven" class="strategy-rules">
        <summary>{{ t('strategyComparison.rules') }}</summary>
        <p v-if="mode === 'history'">{{ t('strategyComparison.minuteMethod') }}</p>
        <p v-for="i in 9" :key="i">{{ t(i === 9 && fixedPattern ? 'strategyComparison.fixedPatternRule' : `strategyComparison.liveRules[${i - 1}]`) }}</p>
      </details>
      <details v-else class="strategy-rules"><summary>{{ t('strategyComparison.rules') }}</summary><p>{{ t('strategyComparison.rulesDonchian') }}</p><p>{{ t('strategyComparison.rulesMomentum') }}</p><p>{{ t('strategyComparison.rulesNeutral') }}</p><p>{{ t('strategyComparison.rulesAroon') }}</p><p>{{ t('strategyComparison.rulesSupertrend') }}</p><p>{{ t('strategyComparison.rulesEma20') }}</p><p>{{ t('strategyComparison.execution') }}</p><p>{{ t(mode === 'history' ? 'strategyComparison.historyMethod' : 'strategyComparison.recovery') }}</p></details>
    </div>
  </div>
</template>

<script setup lang="ts">
import { comparisonFormat } from '@/modules/tools/comparisonFormat'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowPathIcon } from '@heroicons/vue/24/outline'
import AppFeedback from '@/components/AppFeedback.vue'
import ComparisonReturnsChart from '@/components/strategyComparison/ComparisonReturnsChart.vue'
import { seriesColors } from '@/components/strategyComparison/series'
import { useTheme } from '@/composables/useTheme'
import ComparisonLiveSidebar from '@/components/strategyComparison/ComparisonLiveSidebar.vue'
import { useDateTime } from '@/composables/useDateTime'
import { normalizeApiError } from '@/api/request'
import { strategyComparisonApi as api } from '@/modules/tools/strategyComparisonApi'
import type { ComparisonStatus, ComparisonHistory, ComparisonCurvePoint, ComparisonFill } from '@/modules/tools/generatedContracts'

const { t, locale } = useI18n()
const { formatDateTime } = useDateTime()
const modes = ['live', 'history'] as const
type Mode = typeof modes[number]
const mode = ref<Mode>('live')
const liveStatus = ref<ComparisonStatus | null>(null)
const liveCurve = ref<ComparisonCurvePoint[]>([])
const liveFills = ref<ComparisonFill[]>([])
const detailPoints = ref<ComparisonCurvePoint[]>([])
const history = ref<ComparisonHistory | null>(null)
const venues: Record<string, string> = { okx: 'OKX', gate: 'Gate', kucoin: 'KuCoin' }
const venueName = (id?: string | null) => id ? venues[id] ?? id.toUpperCase() : ''
const supplementSources = computed(() => Object.entries(history.value?.supplement_bars ?? {})
  .sort((a, b) => b[1] - a[1])
  .map(([id, count]) => `${venueName(id)} ${count.toLocaleString(locale.value)}`).join(' · '))
const status = computed<ComparisonStatus | null>(() => {
  if (mode.value === 'live') return liveStatus.value
  const h = history.value
  return h ? { status: 'stopped', symbol: h.symbol, timeframe: h.timeframe, initial_equity: h.initial_equity,
    commission_pct: h.commission_pct, recipe_version: h.recipe_version, started_at: h.start, updated_at: h.end,
    stopped_at: h.end, price: null, last_error: null, can_start: false, can_stop: false, accounts: h.accounts } : null
})
const pattern = computed(() => status.value?.accounts.find(a => a.id === 'structure_1h'))
const seven = computed(() => !!pattern.value)
const fixedPattern = computed(() => pattern.value?.initial_equity === 10000)
const displayAccounts = computed(() => {
  const accounts = status.value?.accounts ?? []
  const benchmark = accounts.find(a => a.id === 'buy_hold')
  return benchmark ? [benchmark, ...accounts.filter(a => a !== benchmark)] : accounts
})
const curve = computed(() => mode.value === 'history' ? history.value?.points ?? [] : liveCurve.value)
const returnsChart = ref<InstanceType<typeof ComparisonReturnsChart>>()
const logScale = ref(true)
const canLog = computed(() => mode.value === 'history' && seven.value === true &&
  !!history.value?.accounts.every(a => a.max_drawdown_pct < 100))
const fills = computed(() => mode.value === 'history' ? history.value?.fills ?? [] : liveFills.value)
const loading = ref(false), busy = ref(false), error = ref(''), confirmStop = ref(false), now = ref(Date.now())
const ranges = ['all', '7d', '30d', '90d'] as const
type Range = typeof ranges[number]
const range = ref<Range>('all')
let requestedRange: Range = 'all'
const { theme } = useTheme()
const colors = computed(() => seriesColors(theme.value))
const pollInterval = computed(() => Math.max(5, liveStatus.value?.refresh_interval_seconds ?? 5) * 1000)
const stale = computed(() => mode.value === 'live' && liveStatus.value?.status === 'running' && !!liveStatus.value.updated_at && now.value - liveStatus.value.updated_at > Math.max(120000, pollInterval.value + 120000))
const { number, percent, sign } = comparisonFormat(locale, 'strategy')
const action = (fill: ComparisonFill) => fill.kind === 'entry'
  ? t(fill.side === 'buy' ? 'strategyComparison.openLong' : 'strategyComparison.openShort')
  : t(fill.reason === 'stop' ? 'strategyComparison.stopLoss' : fill.side === 'sell' ? 'strategyComparison.closeLong' : 'strategyComparison.closeShort')
let controller: AbortController | null = null
let timer: ReturnType<typeof setInterval> | null = null
let active = false
const clocksDiffer = computed(() => {
  const run = liveStatus.value
  return mode.value === 'live' && run?.accounts.some(a => a.observed_at != null && a.observed_at !== run.updated_at)
})
let curveAt = ''
let nextPollAt = 0
let detailTimer: ReturnType<typeof setTimeout> | null = null
let detailController: AbortController | null = null
let detailKey = ''

function clearDetail() {
  if (detailTimer) clearTimeout(detailTimer)
  detailTimer = null; detailController?.abort(); detailController = null
  detailKey = ''; detailPoints.value = []
}
function loadDetail(from: number, to: number, limit: number) {
  const key = `${mode.value}:${from}:${to}:${limit}`
  if (key === detailKey) return
  if (detailTimer) clearTimeout(detailTimer)
  detailController?.abort()
  detailKey = key
  detailTimer = setTimeout(async () => {
    detailTimer = null
    const request = detailController = new AbortController()
    try {
      const result = await api[mode.value === 'live' ? 'curve' : 'history'](from, request.signal, to, limit)
      if (!request.signal.aborted) detailPoints.value = result.points
    } catch { if (!request.signal.aborted) detailKey = '' }
    finally { if (detailController === request) detailController = null }
  }, 400)
}

async function refresh() {
  if (loading.value || busy.value) return
  loading.value = true
  const request = controller = new AbortController()
  try {
    if (mode.value === 'history') {
      const end = history.value?.end ?? Date.now()
      const since = requestedRange === 'all' ? undefined : end - Number(requestedRange.slice(0, -1)) * 86400000
      const result = await api.history(since, request.signal)
      if (request.signal.aborted) return
      history.value = result
    } else {
      const next = await api.status(request.signal)
      if (request.signal.aborted) return
      now.value = Date.now()
      if (next.status === 'not_started') { liveCurve.value = []; liveFills.value = []; curveAt = '' }
      const observed = [next.recipe_version, next.updated_at, ...next.accounts.map(a => a.observed_at)].join('/')
      const changed = observed !== curveAt || !liveCurve.value.length
      if (next.status !== 'not_started' && changed) {
        const since = requestedRange === 'all' ? undefined : Date.now() - Number(requestedRange.slice(0, -1)) * 86400000
        const [points, trades] = await Promise.all([api.curve(since, request.signal), api.fills(request.signal)])
        if (request.signal.aborted) return
        liveCurve.value = points.points; liveFills.value = trades.items; curveAt = observed
      }
      liveStatus.value = next
    }
    if (range.value !== requestedRange) clearDetail()
    range.value = requestedRange
    error.value = ''
  } catch (cause) {
    if (!request.signal.aborted) error.value = normalizeApiError(cause).payload?.detail ?? t('strategyComparison.loadError')
  } finally {
    if (controller === request) { loading.value = false; controller = null; nextPollAt = Date.now() + pollInterval.value }
  }
}
async function control(kind: 'start' | 'stop') {
  if (busy.value || mode.value !== 'live') return
  busy.value = true
  cancelRead()
  try {
    liveStatus.value = await api[kind]()
    confirmStop.value = false; error.value = ''; curveAt = ''
  } catch (cause) { error.value = normalizeApiError(cause).payload?.detail ?? t('strategyComparison.actionError') }
  finally { busy.value = false }
  if (!error.value) await refresh()
}
const start = () => control('start')
const stop = () => control('stop')
function cancelRead() { controller?.abort(); controller = null; loading.value = false }
function changeMode(value: Mode) {
  if (mode.value === value || busy.value) return
  cancelRead(); clearDetail(); mode.value = value; requestedRange = range.value = 'all'; curveAt = ''; confirmStop.value = false; error.value = ''
  if (value === 'history') history.value = null
  else { liveCurve.value = []; liveFills.value = []; liveStatus.value = null }
  void refresh()
}
function changeRange(value: Range) {
  if (busy.value || (requestedRange === value && !error.value)) return
  requestedRange = value; curveAt = ''; cancelRead(); clearDetail(); void refresh()
}
function visibility() { if (active && document.visibilityState === 'visible' && mode.value === 'live') void refresh() }
function activate() {
  if (active) return
  active = true; void refresh()
  timer = setInterval(() => { now.value = Date.now(); if (document.visibilityState === 'visible' && mode.value === 'live' && (pollInterval.value === 5000 || now.value >= nextPollAt)) void refresh() }, 5000)
}
function deactivate() { active = false; if (timer) clearInterval(timer); timer = null; cancelRead(); clearDetail() }
onMounted(() => { document.addEventListener('visibilitychange', visibility); activate() })
onActivated(activate)
onDeactivated(deactivate)
onBeforeUnmount(() => { deactivate(); document.removeEventListener('visibilitychange', visibility) })
</script>

<style scoped>
.strategy-chart-heading{flex-wrap:wrap}
.strategy-chart-panel .strategy-chart-heading h2{margin-right:auto}
.strategy-chart-heading .strategy-ranges:empty{display:none}
.strategy-header{display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);min-height:38px}.strategy-heading{min-height:38px}.strategy-modes{justify-self:center}.strategy-actions{justify-self:end}
@media(max-width:767px),(hover:none),(pointer:coarse){.strategy-heading{min-height:44px}}
.strategy-history-note{margin:8px 12px 0;font-size:11px;color:var(--ui-muted)}
.strategy-dashboard{display:grid;min-width:0;gap:18px}.strategy-dashboard.has-sidebar{grid-template-columns:minmax(0,1fr) clamp(320px,27vw,380px)}
@media(max-width:1050px){.strategy-dashboard.has-sidebar{grid-template-columns:minmax(0,1fr)}}
.strategy-inner{display:grid;gap:18px;padding-bottom:28px}.strategy-header{gap:16px;margin-bottom:0}.strategy-heading,.strategy-actions{display:flex;align-items:center;gap:12px}.strategy-paper{color:var(--ui-muted);font-size:12px;border:1px solid var(--ui-border);padding:2px 7px;border-radius:4px}.strategy-context{display:flex;flex-wrap:wrap;gap:8px 22px;font-size:12px;color:var(--ui-muted)}.strategy-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ui-muted)}.strategy-status i{width:6px;height:6px;border-radius:50%;background:var(--ui-muted)}.strategy-status.running i{background:#089981}.strategy-chart-panel{padding:18px 12px 12px;min-width:0}.strategy-chart-heading{display:flex;align-items:center;justify-content:space-between;padding:0 12px 12px;gap:12px}.strategy-chart-heading h2,.strategy-fills-panel h2{margin:0;font-size:14px;font-weight:600}.strategy-ranges{display:flex;gap:4px}.strategy-ranges button{font-size:12px;padding:4px 9px;border-radius:4px;color:var(--ui-muted)}.strategy-ranges button[aria-pressed=true]{color:var(--ui-text);background:var(--ui-hover)}.strategy-chart-foot{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 12px 0;color:var(--ui-muted);font-size:11px}.strategy-table-panel{overflow:hidden;min-width:0}.strategy-table-scroll{overflow-x:auto;min-width:0}.strategy-table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}.strategy-table th,.strategy-table td{padding:15px 18px;text-align:right;border-bottom:1px solid var(--ui-border)}.strategy-table thead th{color:var(--ui-muted);font-weight:400;font-size:11px}.strategy-table th:first-child,.strategy-table td:first-child{text-align:left}.strategy-table tbody th{font-weight:500}.strategy-table tbody tr:last-child th,.strategy-table tbody tr:last-child td{border-bottom:0}.strategy-table small{color:var(--ui-muted);font-size:10px}.strategy-return{font-size:17px;font-weight:600}.strategy-positive{color:#089981}.strategy-negative{color:#f23645}.strategy-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:8px;vertical-align:middle}.strategy-pending{display:block;font-size:10px;color:var(--ui-muted);margin-top:3px}.strategy-fills-panel{padding:18px 0 0;min-width:0}.strategy-fills-panel h2{padding:0 18px 12px}.strategy-no-fills{padding:22px 18px 28px;color:var(--ui-muted);font-size:12px}.strategy-rules{font-size:12px;color:var(--ui-muted);line-height:1.8}.strategy-rules summary{cursor:pointer;color:var(--ui-text)}.strategy-rules p{margin:8px 0}.strategy-stop-confirm{display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap;font-size:12px}.strategy-stop-confirm span{margin-right:auto;color:var(--ui-muted)}
@media(max-width:760px){.strategy-header{flex-wrap:wrap}.strategy-heading{flex:1}.strategy-actions{flex-wrap:wrap;gap:8px}.strategy-context{gap:8px 14px}.strategy-table th,.strategy-table td{padding:14px 12px}.strategy-chart-heading{padding-left:4px;padding-right:4px}.strategy-inner{gap:14px}.strategy-chart-panel{padding-left:8px;padding-right:8px}}
.strategy-modes{display:flex;align-items:center;gap:16px}.strategy-modes button{padding:7px 0;font-size:13px;color:var(--ui-muted);border-bottom:2px solid transparent}.strategy-modes button[aria-selected=true]{color:var(--ui-text);border-bottom-color:var(--ui-text)}.strategy-mode-panel{display:grid;gap:18px;min-width:0}@media(max-width:760px){.strategy-modes{order:3;flex-basis:100%}.strategy-header{display:flex;flex-wrap:wrap}.strategy-mode-panel{gap:14px}}
@media(max-width:760px){
  .strategy-header{display:grid;grid-template-columns:minmax(0,1fr) auto auto;grid-template-rows:minmax(44px,auto) minmax(44px,auto);gap:4px 8px}
  .strategy-heading{grid-area:1/1;gap:6px}
  .strategy-actions{display:contents}
  .strategy-status{grid-area:1/2}
  .strategy-actions .app-icon-button{grid-area:1/3;justify-self:end}
  .strategy-actions :is(.app-button-primary,.app-button-secondary){grid-area:2/2/3/4;justify-self:end}
  .strategy-modes{grid-area:2/1;justify-self:start;gap:12px}
}
</style>
