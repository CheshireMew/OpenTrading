<template>
  <section class="es-screen" :class="{ 'es-expanded': filtersOpen }" :aria-label="t(pineMode ? 'screen.tabs.pine' : 'screen.tabs.screener')">
    <div class="es-controls es-toolbar">
      <label class="eq-search">
        <MagnifyingGlassIcon aria-hidden="true" />
        <input ref="searchInput" v-model.trim="query" type="search" :aria-label="t('equities.search')" :placeholder="t('screen.search')" />
        <button v-if="query" type="button" :aria-label="t('equities.clearSearch')" @click.prevent="query = ''"><XMarkIcon /></button>
      </label>
      <button type="button" class="eq-control es-toggle" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
        <AdjustmentsHorizontalIcon />{{ t('ui.filters') }}<span v-if="filterCount">{{ filterCount }}</span>
      </button>
      <select v-model="selection.source" :aria-label="t('screen.cols.venue')">
        <option value="all">{{ t('screen.venues') }}</option>
        <option value="binance_bstocks">Binance bStocks</option>
        <option value="binance_alpha">{{ t('screen.ondo') }}</option>
      </select>
      <select v-model="listId" :aria-label="t('screen.watchlists')">
        <option value="">{{ t('screen.watchlists') }}</option>
        <option v-for="list in lists" :key="list.id" :value="list.id">{{ list.name }}</option>
      </select>
      <div class="es-frame" role="group" :aria-label="t('screen.frame')">
        <button v-for="key in timeframes" :key="key" type="button" :aria-pressed="frame === key"
                @click="selection.frame = key">{{ t('screen.frames.' + key) }}</button>
      </div>
      <div class="es-refresh">
        <label v-if="!pineMode" class="es-check"><input v-model="auto" type="checkbox" />{{ t('screen.auto') }}</label>
        <button type="button" class="eq-control" :disabled="loading || pine.running" :aria-label="t('screen.refresh')" :title="t('screen.refresh')" @click="reload">
          <ArrowPathIcon :class="{ 'animate-spin': loading }" /><span>{{ t('screen.refresh') }}</span>
        </button>
      </div>
    </div>
    <EquityScreenFilters v-model="selection" />
    <EquityPinePanel v-if="pineMode" :pine="pine" :count="candidates.length" :pending="pending" />
    <p v-if="partial" class="es-issue" role="status">{{ t('screen.partial', { sources: partial }) }}</p>
    <p v-if="listError" class="es-issue" role="status">{{ t('screen.listError') }}</p>
    <p v-if="failed && !prices.size" class="es-issue" role="alert">{{ t('screen.loadError') }}</p>
    <p v-else-if="unavailable" class="es-issue" role="alert">{{ t('screen.failed', { count: unavailable }) }}</p>
    <p v-if="reportErrors" class="es-issue" role="alert">{{ t('screen.reportFailed', { count: reportErrors }) }}</p>

    <div class="es-status">
      <div class="es-views" role="group" :aria-label="t('screen.columns')">
        <button v-for="(_, key) in views" :key="key" type="button" :aria-pressed="view === key" @click="view = key">{{ t('screen.views.' + key) }}</button>
      </div>
      <span v-if="close" class="es-hint" :title="timezone">{{ t('screen.asof', { time: dateTime(close) }) }}</span>
      <label class="es-check" :title="t('screen.inactiveHint')"><input v-model="inactive" type="checkbox" />{{ t('screen.inactive', { count: inactiveCount }) }}</label>
      <span class="es-count" role="status">
        <template v-if="loading">{{ t('screen.quotes', { done: priced, total: scoped.length }) }}</template>
        <template v-else-if="remaining.length">{{ t('screen.reports', { done: tickers.length - remaining.length, total: tickers.length }) }}</template>
        <template v-else>{{ t('screen.matches', { count: visibleRows.length, total: scoped.length }) }}</template>
      </span>
    </div>
    <div class="es-line">
      <span v-if="loading || remaining.length" :style="{ width: progress + '%' }" />
    </div>
    <div v-if="visibleRows.length" class="es-table-wrap" tabindex="0" :aria-label="t('screen.table')" role="region">
      <table class="es-table">
        <thead>
          <tr>
            <th v-for="key in columns" :key="key" scope="col" :class="{ 'es-ticker': key === 'ticker', 'es-venue': key === 'venue' }"
                :aria-sort="sort === key ? (ascending ? 'ascending' : 'descending') : undefined">
              <button type="button" :title="columnTip(key)" @click="order(key)">
                {{ key === 'pine' && pine.output.startsWith('plot:') ? pine.output.slice(5) : t('screen.cols.' + key) }}
                <ChevronUpIcon v-if="sort === key" :class="{ 'es-desc': !ascending }" />
              </button>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in visibleRows" :key="row.chart_id" :class="{ 'es-old': !current(row) }">
            <td class="es-ticker">
              <RouterLink :to="chartWorkspaceLink(row.chart_id, frame)" :title="t('screen.chart', { ticker: row.symbol })">
                <EquityCompanyLogo :ticker="row.ticker" :src="row.company.logo_url" />
                <span>
                  <strong>{{ row.ticker }}</strong>
                  <small class="es-company">{{ !current(row) ? t('screen.inactiveRow') : row.company.name_zh || row.company.name }}</small>
                  <small class="es-token">{{ row.source_id === 'binance_bstocks' ? 'bStocks' : 'Ondo' }}</small>
                  <small v-if="!current(row)" class="es-token">{{ t('screen.inactiveRow') }}</small>
                </span>
                <ArrowUpRightIcon />
              </RouterLink>
            </td>
            <td class="es-venue" :title="row.chart_id">
              <span>{{ row.source_id === 'binance_bstocks' ? 'bStocks' : 'Ondo · ' + row.chart_id.split(':')[1].toUpperCase() }}</span>
              <small>{{ row.symbol }}</small>
            </td>
            <td v-for="key in valueColumns" :key="key" :class="cellColor(row, key)">
              <template v-if="key === 'trend'">{{ row.trend ? t('screen.trends.' + row.trend) : '—' }}</template>
              <template v-else-if="key === 'time'">
                <span :title="t('screen.history', { count: row.quote?.count ?? 0, gaps: row.quote?.gaps ?? 0 })">
                  {{ row.quote?.close_time ? dateTime(row.quote.close_time) : '—' }}
                  <span v-if="row.quote?.gaps" class="es-gaps">∗</span>
                </span>
                <small v-if="row.quote?.truncated">{{ t('screen.short', { count: row.quote.count }) }}</small>
                <small v-if="!current(row) && row.quote?.last_trade_time !== row.quote?.close_time">{{ row.quote?.last_trade_time ? t('screen.last', { time: dateTime(row.quote.last_trade_time) }) : t('screen.noTrade') }}</small>
              </template>
              <template v-else-if="key === 'period'">
                <a v-if="row.report?.status === 'ok' && row.report.source && row.report.period_end" class="es-text" :href="row.report.source" target="_blank" rel="noopener noreferrer"
                   :title="t('screen.filed', { time: row.report.filed })">{{ row.report.period_end }}<ArrowUpRightIcon /></a>
                <span v-else>{{ reportState(row) }}</span>
              </template>
              <template v-else-if="key === 'pine'">
                <span v-if="pine.errors.has(row.chart_id)" class="es-negative" :title="pine.errors.get(row.chart_id)">{{ t('screen.pine.error') }}</span>
                <span v-else :class="{ 'es-positive': pine.matches(row) }">{{ metricText(key, pine.value(row)) }}</span>
              </template>
              <template v-else-if="key === 'rvol'">
                <span class="es-meter" :style="{ '--fill': Math.min(100, (row.values.rvol ?? 0) * 25) + '%' }">{{ metricText(key, row.values.rvol) }}</span>
              </template>
              <template v-else-if="key === 'price'">{{ metricText(key, row.values.price) }}<small class="es-currency">{{ row.source_id === 'binance_bstocks' ? 'USDT' : 'USD' }}</small></template>
              <template v-else-if="key !== 'ticker' && key !== 'venue'">{{ metricText(key, row.values[key]) }}</template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <AppLoadingState v-else-if="pending" :label="t(loading ? 'screen.loading' : 'screen.fetching')" :rows="6" />
    <div v-else-if="!failed || prices.size" class="es-empty">
      <p>{{ t(!all.length ? 'screen.noSource' : !inactive && inactiveCount === scoped.length && inactiveCount ? 'screen.allInactive' : 'screen.empty') }}</p>
      <button v-if="showPine && pine.onlyHits" type="button" class="es-text" @click="pine.onlyHits = false">{{ t('screen.pine.all') }}</button>
      <button v-else-if="!inactive && inactiveCount" type="button" class="es-text" @click="inactive = true">{{ t('screen.inactive', { count: inactiveCount }) }}</button>
      <button v-else-if="all.length && !failed" type="button" class="es-text" @click="reset">{{ t('equities.reset') }}</button>
    </div>
    <p v-if="showPine && pine.errors.size" class="es-issue">{{ Array.from(pine.errors.values())[0] }}</p>
    <div class="es-foot">
      <p v-if="view === 'financial' || needsReports">{{ t('screen.estimate') }}</p>
      <p v-if="missingReports">{{ t('screen.unsupported', { count: missingReports }) }}</p>
      <p v-if="hasGaps">{{ t('screen.gaps') }}</p>
      <p v-if="hasTruncated">{{ t('screen.truncated') }}</p>
      <details>
        <summary>{{ t('screen.info') }}</summary>
        <p>{{ t('screen.basis') }}</p>
        <p>{{ t('screen.valuation') }}</p>
        <p>{{ t('screen.health') }}</p>
        <a href="https://www.sec.gov/search-filings/edgar-application-programming-interfaces" target="_blank" rel="noopener noreferrer">SEC EDGAR <ArrowUpRightIcon /></a>
      </details>
    </div>
  </section>
</template>

<script setup lang="ts">
import { chartWorkspaceLink } from '@/modules/chartWorkspace/workspaceRoute'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { AdjustmentsHorizontalIcon, ArrowPathIcon, ArrowUpRightIcon, ChevronUpIcon, MagnifyingGlassIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import AppLoadingState from '@/components/AppLoadingState.vue'
import EquityCompanyLogo from './EquityCompanyLogo.vue'
import EquityScreenFilters from './EquityScreenFilters.vue'
import EquityPinePanel from './EquityPinePanel.vue'
import { useDateTime } from '@/composables/useDateTime'
import { readPreferences, writePreferences } from '@/composables/rememberPreferences'
import type { EquityCatalogResponse } from '@/modules/market/contracts'
import type { WorkspaceDocument } from '@/modules/chartWorkspace/generatedContracts'
import {
  defaultSelection, hasReportFilter, matches, metricText, metrics, productsOf, screenRow, sortRows, timeframes, validSelection,
  views, type Column, type ScreenRow,
} from '@/modules/market/equityScreen'
import { useEquityScanData } from '@/modules/market/useEquityScanData'
import { useEquityPine } from '@/modules/market/useEquityPine'
import './equityTokenScreen.css'

const props = defineProps<{ catalog: EquityCatalogResponse; pineMode: boolean }>()
const { t, locale } = useI18n()
const { timezone } = useDateTime()
const dateFormatter = computed(() => new Intl.DateTimeFormat(locale.value, {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: timezone.value,
}))
const dateTime = (time: number) => dateFormatter.value.format(time)
const saved = readPreferences('equity-screen')
const selection = ref(validSelection(saved.selection) ? saved.selection : defaultSelection())
const auto = ref(saved.auto !== false)
const inactive = ref(false)
const view = ref<keyof typeof views>('overview')
const sort = ref<Column>('rvol'), ascending = ref(false)
const lists = shallowRef<WorkspaceDocument[]>([])
const listId = ref(''), listError = ref(false)
const filtersOpen = ref(false)
const filterCount = computed(() => selection.value.rules.length +
  [listId.value, selection.value.type !== 'all', selection.value.trend !== 'all', selection.value.source !== 'all'].filter(Boolean).length)
const query = ref(''), searchInput = ref<HTMLInputElement>()
const frame = computed(() => selection.value.frame)
const all = computed(() => productsOf(props.catalog))
const partial = computed(() => props.catalog.sources.filter(s => ['binance_bstocks', 'binance_alpha', 'binance_stocks'].includes(s.id) && s.status !== 'ok').map(s => s.label).join(' / '))
watch([selection, auto], () => writePreferences('equity-screen', { selection: selection.value, auto: auto.value }), { deep: true })

const scoped = computed(() => {
  const { type, source } = selection.value
  const term = query.value.toLowerCase()
  const codes = lists.value.find(list => list.id === listId.value)?.data.symbols
  const watchlist = new Set(Array.isArray(codes) ? codes : [])
  return all.value.filter(token => {
    if (type !== 'all' && token.company.asset_type !== type) return false
    if (source !== 'all' && token.source_id !== source) return false
    if (listId.value && !watchlist.has(token.chart_id)) return false
    return !term || [token.ticker, token.company.name, token.company.name_zh, token.symbol].some(value => value.toLowerCase().includes(term))
  })
})
const { prices, priced, close, loading, active, failed, reports, reload, useFinancials } = useEquityScanData(
  all, scoped, frame, computed(() => auto.value && !props.pineMode),
)
function current({ quote }: ScreenRow) {
  return quote?.status === 'ok' && quote.last_trade_time === quote.close_time
}
const observed = computed(() => scoped.value.flatMap(token => {
  const quote = prices.get(token.chart_id)
  return quote?.status === 'ok' || quote?.status === 'stale' ? [screenRow(token, quote, reports.get(token.ticker))] : []
}))
const inactiveCount = computed(() => observed.value.filter(row => !current(row)).length)
const unavailable = computed(() => scoped.value.filter(row => ['unavailable', 'empty'].includes(prices.get(row.chart_id)?.status ?? '')).length)
const technicalRows = computed(() => observed.value.filter(row => (inactive.value || current(row)) && matches(row, selection.value, true)))
const needsReports = computed(() => view.value === 'financial' || hasReportFilter(selection.value))
const tickers = computed(() => needsReports.value ? [...new Set(technicalRows.value.filter(row => row.company.asset_type === 'stock').map(row => row.ticker))] : [])
const remaining = useFinancials(tickers)
const reportErrors = computed(() => tickers.value.filter(key => reports.get(key)?.status === 'unavailable').length)
const missingReports = computed(() => tickers.value.filter(key => ['stale', 'unsupported'].includes(reports.get(key)?.status ?? '')).length)
const pending = computed(() => loading.value || (hasReportFilter(selection.value) && remaining.value.length > 0))
const progress = computed(() => loading.value
  ? priced.value / Math.max(1, scoped.value.length) * 100
  : (1 - remaining.value.length / Math.max(1, tickers.value.length)) * 100)
const candidates = computed(() => technicalRows.value.filter(row => matches(row, selection.value)))
const pine = reactive(useEquityPine(computed(() => props.pineMode && active.value), candidates, frame, close))
const showPine = computed(() => props.pineMode && pine.finished)
const valueColumns = computed<Column[]>(() => showPine.value ? ['pine', ...views[view.value]] : views[view.value])
const columns = computed<Column[]>(() => ['ticker', 'venue', ...valueColumns.value])
const visibleRows = computed(() => {
  const hitsOnly = showPine.value && pine.finished && pine.onlyHits && pine.results.size > 0
  return sortRows(hitsOnly ? candidates.value.filter(pine.matches) : candidates.value, sort.value, ascending.value, pine.value)
})
const hasGaps = computed(() => visibleRows.value.some(row => row.quote?.gaps))
const hasTruncated = computed(() => visibleRows.value.some(row => row.quote?.truncated))
function order(key: Column) {
  ascending.value = sort.value === key ? !ascending.value : ['ticker', 'venue', 'trend'].includes(key)
  sort.value = key
}
watch(columns, next => {
  if (!next.includes(sort.value)) {
    sort.value = view.value === 'financial' ? 'roe' : view.value === 'trend' ? 'vs20' : 'rvol'
    ascending.value = false
  }
})
function cellColor(row: ScreenRow, key: Column) {
  if (key === 'trend') return row.trend === 'bull' ? 'es-positive' : row.trend === 'bear' ? 'es-negative' : ''
  if (key === 'change' || key === 'vs20' || key === 'vs60' || key === 'vs120') {
    const value = row.values[key] ?? 0
    return value > 0 ? 'es-positive' : value < 0 ? 'es-negative' : ''
  }
  return ''
}
function reportState(row: ScreenRow) {
  return row.company.asset_type === 'etf' ? '—' : row.report ? t('screen.report.' + row.report.status) : '…'
}
function columnTip(key: Column) {
  return metrics.some(k => k === key) ? t('screen.tips.' + key) : t('screen.cols.' + key)
}
function reset() {
  query.value = listId.value = ''
  selection.value = { ...defaultSelection(), frame: frame.value }
  inactive.value = false
}
function shortcut(event: KeyboardEvent) {
  if (event.key !== '/' || event.ctrlKey || event.altKey || event.metaKey || (event.target as HTMLElement)?.closest('input, textarea, select, [contenteditable=true]')) return
  event.preventDefault()
  searchInput.value?.focus()
}
async function loadLists() {
  try {
    const { browserWorkspaceDocuments, waitForWorkspaceWrites } = await import('@/modules/personal/workspaceDocuments')
    await waitForWorkspaceWrites()
    lists.value = await browserWorkspaceDocuments.list('watchlists')
    if (!lists.value.some(item => item.id === listId.value)) listId.value = ''
    listError.value = false
  } catch { listError.value = true }
}
onMounted(() => window.addEventListener('keydown', shortcut))
onActivated(() => { window.addEventListener('keydown', shortcut); void loadLists() })
onDeactivated(() => window.removeEventListener('keydown', shortcut))
onBeforeUnmount(() => window.removeEventListener('keydown', shortcut))
</script>
