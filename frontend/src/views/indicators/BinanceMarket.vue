<template>
  <div class="app-page market-page binance-market-page">
    <div class="app-page-inner-wide binance-market-inner">
      <header class="app-workspace-header">
        <h1 class="app-title">{{ t('nav.binanceMarket') }}</h1>
        <div class="binance-header-actions">
          <AppLayoutSwitch v-model="pageLayout" :options="layoutOptions" />
          <button type="button" class="app-button-secondary" :aria-pressed="autoRefresh" @click="autoRefresh = !autoRefresh">
            <span class="binance-live-dot" :class="{ 'is-active': autoRefresh }" aria-hidden="true" />
            {{ t('binanceMarket.autoRefresh') }} · {{ autoRefresh ? t('binanceMarket.autoRefreshOn') : t('binanceMarket.autoRefreshOff') }}
          </button>
          <button type="button" class="app-icon-button binance-refresh" :disabled="loading" :aria-label="t('binanceMarket.refresh')" :title="loading ? t('binanceMarket.refreshing') : t('binanceMarket.refresh')" @click="fetchData"><ArrowPathIcon :class="{ 'animate-spin': loading }" aria-hidden="true" /></button>
        </div>
      </header>
      <AppFeedback persistent :message="error" :action-label="t('common.retry')" :action-disabled="loading" @action="fetchData" />
      <div class="binance-overview-row">
        <AppTabs id="binance" v-model="activeView" :label="t('nav.binanceMarket')" :tabs="viewTabs" />
        <dl class="binance-summary">
          <div v-for="card in summaryCards" :key="card.label"><dt :title="card.hint">{{ card.label }}</dt><dd>{{ card.value }}</dd></div>
        </dl>
        <div class="binance-update"><span>{{ monitor.quote_asset }}</span><time>{{ t('binanceMarket.updatedAt', { time: formatTime(monitor.updated_at) }) }}</time></div>
      </div>
      <div class="market-workspace" :class="{ 'is-split': pageLayout === 'split', 'is-filters': pageLayout === 'filters' && activeView === 'monitor' }">
        <div class="binance-controls">
          <div class="market-search-toolbar">
            <label class="block"><span class="sr-only">{{ t('workspaceViews.search') }}</span><input v-model="query" type="search" class="app-control w-full" :placeholder="t('workspaceViews.search')" /></label>
            <button v-if="activeView === 'monitor'" type="button" class="market-filter-toggle app-button-secondary" :aria-expanded="filtersOpen" aria-controls="binance-filters" @click="filtersOpen = !filtersOpen"><AdjustmentsHorizontalIcon aria-hidden="true" />{{ t('ui.filters') }}</button>
          </div>
          <aside v-show="activeView === 'monitor'" id="binance-filters" class="market-filters" :class="{ 'is-open': filtersOpen }">
            <div class="market-filter-group">
              <div class="market-filter-options" role="group" :aria-label="t('binanceMarket.tables.monitor')">
                <button v-for="item in [
                  { key: 'focus', label: t('binanceMarket.filters.focus') },
                  { key: 'momentum', label: t('binanceMarket.filters.momentum') },
                  { key: 'natural', label: t('binanceMarket.filters.natural') },
                  { key: 'all', label: t('binanceMarket.filters.all') },
                ]" :key="item.key" type="button" @click="mode = item.key" class="app-segment-button" :class="{ 'is-active': mode === item.key }" :aria-pressed="mode === item.key">{{ item.label }}</button>
              </div>
              <div class="market-filter-options" role="group" :aria-label="t('binanceMarket.market.all')">
                <button v-for="item in [
                  { key: 'all', label: t('binanceMarket.market.all') },
                  { key: 'spot', label: t('binanceMarket.market.spot') },
                  { key: 'usdm', label: t('binanceMarket.market.usdm') },
                ]" :key="item.key" type="button" @click="marketFilter = item.key" class="app-segment-button" :class="{ 'is-active': marketFilter === item.key }" :aria-pressed="marketFilter === item.key">{{ item.label }}</button>
              </div>
              <label class="binance-rise-filter app-control">
                <span>{{ t('binanceMarket.minRisePct') }}</span>
                <input v-model.number="minRisePct" type="number" min="1" max="30" step="0.5" /><span>%</span>
              </label>
              <button v-if="mode !== 'all' || marketFilter !== 'all' || minRisePct !== 5" type="button" class="binance-clear-filters" @click="mode = 'all'; marketFilter = 'all'; minRisePct = 5">{{ t('ui.clearFilters') }}</button>
            </div>
          </aside>
          <AppTabs v-show="activeView === 'rankings'" id="binance-rank" v-model="activeRank" :label="t('binanceMarket.rankTitle')" :tabs="rankTabs" />
        </div>
        <div class="market-results" :id="`binance-panel-${activeView}`" role="tabpanel" :aria-labelledby="`binance-tab-${activeView}`" tabindex="0">
          <div v-if="pageLayout === 'split'" class="market-quick-list" :aria-label="t('nav.binanceMarket')">
            <button v-for="item in listRows" :key="toItemKey(item)" type="button" :aria-pressed="chartDialog.open && chartSymbol === item.symbol && chartDialog.market === item.market" :aria-label="t('workspaceViews.openDetail', { name: `${displaySymbol(item.symbol)} · ${formatMarketLabel(item)}` })" @click="selectRow(item)">
              <span><strong>{{ displaySymbol(item.symbol) }}</strong><small>{{ formatMarketLabel(item) }}</small></span>
              <span class="market-list-value" :class="valueTone(item.price_change_pct)">{{ formatSigned(item.price_change_pct) }}<small>{{ formatPrice(item.mark_price ?? item.last_price) }}</small></span>
            </button>
            <p v-if="!listRows.length" class="p-6 text-sm app-muted">{{ loading ? t('binanceMarket.refreshing') : currentDataAvailable ? t('binanceMarket.tables.noMonitorRows') : t('ui.dataUnavailable') }}</p>
          </div>
      <section v-show="activeView === 'monitor' && pageLayout !== 'split'" class="space-y-4">
        <AppLoadingState v-if="loading && !monitorAvailable" :label="t('binanceMarket.refreshing')" />
        <article v-else class="app-responsive-table app-panel overflow-hidden">
                <div class="app-panel-header flex items-center justify-between">
                  <div>
                    <h2 class="text-lg font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.tables.monitorList') }}</h2>
                    <p class="text-sm text-slate-500 dark:text-slate-400">{{ monitorAvailable ? t('binanceMarket.resultCount', { count: filteredItems.length }) : t('ui.dataUnavailable') }}</p>
                  </div>
                </div>

                <div class="app-table-scroll" tabindex="0" :aria-label="t('binanceMarket.tables.monitorList')">
                  <table class="app-data-table w-full min-w-[56rem] text-left text-sm">
                    <thead class="app-table-head">
                      <tr>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.asset') }}</th>
                        <th class="px-4 py-3 font-semibold">{{ t('binanceMarket.columns.today') }}</th>
                        <th class="px-4 py-3 font-semibold">15m</th>
                        <th class="px-4 py-3 font-semibold">1h</th>
                        <th class="px-4 py-3 font-semibold">{{ t('binanceMarket.columns.naturalScore') }}</th>
                        <th class="px-4 py-3 font-semibold">{{ t('binanceMarket.columns.momentumScore') }}</th>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.status') }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="item in filteredItems"
                        :key="`${item.market}-${item.symbol}`"
                        class="app-table-row market-row-clickable" @click="selectRow(item)"
                        :class="chartDialog.open && detailKey === toItemKey(item) ? 'bg-[var(--ui-hover)]' : ''"
                      >
                        <td class="app-table-primary px-5 py-4" :data-label="t('binanceMarket.columns.asset')">
                          <div class="flex items-center gap-3">
                            <span class="rounded-full bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600 dark:bg-slate-900 dark:text-slate-300">{{ formatMarketLabel(item) }}</span>
                            <div>
                              <button
                                type="button"
                                class="app-touch-target font-semibold text-slate-900 transition hover:text-[var(--ui-title)] dark:text-white"
                                @click.stop="openMonitorDetail(item)"
                              >
                                {{ displaySymbol(item.symbol) }}
                              </button>
                              <div class="text-xs text-slate-500 dark:text-slate-400">{{ formatPrice(item.mark_price ?? item.last_price) }}</div>
                            </div>
                          </div>
                        </td>
                        <td class="px-4 py-4 font-medium" :data-label="t('binanceMarket.columns.today')" :class="valueTone(item.price_change_pct)">{{ formatSigned(item.price_change_pct) }}</td>
                        <td class="px-4 py-4" data-label="15m" :class="valueTone(item.change_15m_pct)">{{ formatSigned(item.change_15m_pct) }}</td>
                        <td class="px-4 py-4" data-label="1h" :class="valueTone(item.change_1h_pct)">{{ formatSigned(item.change_1h_pct) }}</td>
                        <td class="px-4 py-4 text-slate-700 dark:text-slate-300" :data-label="t('binanceMarket.columns.naturalScore')">{{ formatScore(item.natural_score) }}</td>
                        <td class="px-4 py-4 text-slate-700 dark:text-slate-300" :data-label="t('binanceMarket.columns.momentumScore')">{{ formatScore(item.momentum_score) }}</td>
                        <td class="px-5 py-4" :data-label="t('binanceMarket.columns.status')">
                          <span class="inline-flex rounded-full px-3 py-1 text-xs font-semibold ring-1" :class="verdictTone(item.verdict)">
                            {{ formatVerdict(item.verdict) }}
                          </span>
                        </td>
                      </tr>
                      <tr v-if="!filteredItems.length" class="app-table-empty-row">
                        <td colspan="7" class="px-5 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                          {{ monitorAvailable ? t('binanceMarket.tables.noMonitorRows') : t('ui.dataUnavailable') }}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </article>
      </section>
      <section v-show="activeView === 'rankings' && pageLayout !== 'split'" class="space-y-4">

        <section v-show="activeRank === 'contracts'" id="binance-rank-panel-contracts" role="tabpanel" aria-labelledby="binance-rank-tab-contracts" tabindex="0">
          <AppLoadingState v-if="loading && !contractAvailable" :label="t('binanceMarket.refreshing')" />
          <article v-else class="app-responsive-table app-panel overflow-hidden">
                <div class="app-panel-header flex items-center justify-between">
                  <div>
                    <h2 class="text-lg font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.tables.rankContract') }}</h2>
                  </div>
                </div>

                <div class="app-table-scroll" tabindex="0" :aria-label="t('binanceMarket.tables.rankContract')">
                  <table class="app-data-table w-full min-w-[58rem] text-left text-sm">
                    <thead class="app-table-head">
                      <tr>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.asset') }}</th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="contractSort.field === 'price_change_pct' ? (contractSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleContractSort('price_change_pct')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="contractSort.field === 'price_change_pct' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.change24hShort') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(contractSort.field === 'price_change_pct', contractSort.direction) }}</span>
                          </button>
                        </th>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.price') }}</th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="contractSort.field === 'oi_change_24h_pct' ? (contractSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleContractSort('oi_change_24h_pct')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="contractSort.field === 'oi_change_24h_pct' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.oi24h') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(contractSort.field === 'oi_change_24h_pct', contractSort.direction) }}</span>
                          </button>
                        </th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="contractSort.field === 'funding_rate_pct' ? (contractSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleContractSort('funding_rate_pct')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="contractSort.field === 'funding_rate_pct' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.funding') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(contractSort.field === 'funding_rate_pct', contractSort.direction) }}</span>
                          </button>
                        </th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="contractSort.field === 'quote_volume' ? (contractSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleContractSort('quote_volume')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="contractSort.field === 'quote_volume' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.quoteVolume') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(contractSort.field === 'quote_volume', contractSort.direction) }}</span>
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr
                        v-for="item in contractRows"
                        :key="`${item.market}-${item.symbol}`"
                        class="app-table-row market-row-clickable" @click="selectRow(item)"
                      >
                        <td class="app-table-primary px-5 py-4 font-medium text-slate-900 dark:text-white" :data-label="t('binanceMarket.columns.asset')">
                          <button
                            type="button"
                            class="app-touch-target px-2 py-1 transition hover:bg-[var(--ui-hover)] hover:text-[var(--ui-title)]"
                            @click="openChart(item)"
                          >
                            {{ displaySymbol(item.symbol) }}
                          </button>
                        </td>
                        <td class="px-5 py-4" :data-label="t('binanceMarket.columns.change24hShort')" :class="valueTone(item.price_change_pct)">{{ formatSigned(item.price_change_pct) }}</td>
                        <td class="px-5 py-4 text-slate-600 dark:text-slate-300" :data-label="t('binanceMarket.columns.price')">{{ formatPrice(item.mark_price ?? item.last_price) }}</td>
                        <td class="px-5 py-4" :data-label="t('binanceMarket.columns.oi24h')" :class="valueTone(item.oi_change_24h_pct)">{{ formatSigned(item.oi_change_24h_pct) }}</td>
                        <td class="px-5 py-4" :data-label="t('binanceMarket.columns.funding')" :class="valueTone(item.funding_rate_pct)">{{ formatSigned(item.funding_rate_pct, 4) }}</td>
                        <td class="px-5 py-4 text-slate-600 dark:text-slate-300" :data-label="t('binanceMarket.columns.quoteVolume')">{{ formatCompact(item.quote_volume) }}</td>
                      </tr>
                      <tr v-if="!contractRows.length" class="app-table-empty-row">
                        <td colspan="6" class="px-5 py-8 text-center text-sm text-slate-400 dark:text-slate-500">{{ contractAvailable ? t('binanceMarket.tables.noContractRows') : t('ui.dataUnavailable') }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </article>
        </section>
        <section v-show="activeRank === 'spot'" id="binance-rank-panel-spot" role="tabpanel" aria-labelledby="binance-rank-tab-spot" tabindex="0">
          <AppLoadingState v-if="loading && !spotAvailable" :label="t('binanceMarket.refreshing')" />
          <article v-else class="app-responsive-table app-panel overflow-hidden">
                <div class="app-panel-header flex items-center justify-between">
                  <div>
                    <h2 class="text-lg font-semibold text-slate-900 dark:text-white">{{ t('binanceMarket.tables.rankSpot') }}</h2>
                  </div>
                </div>
                <div class="app-table-scroll" tabindex="0" :aria-label="t('binanceMarket.tables.rankSpot')">
                  <table class="app-data-table w-full min-w-[44rem] text-left text-sm">
                    <thead class="app-table-head">
                      <tr>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.asset') }}</th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="spotSort.field === 'price_change_pct' ? (spotSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleSpotSort('price_change_pct')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="spotSort.field === 'price_change_pct' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.change24hShort') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(spotSort.field === 'price_change_pct', spotSort.direction) }}</span>
                          </button>
                        </th>
                        <th class="px-5 py-3 font-semibold">{{ t('binanceMarket.columns.price') }}</th>
                        <th class="px-5 py-3 font-semibold" :aria-sort="spotSort.field === 'quote_volume' ? (spotSort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                          <button
                            type="button"
                            @click="toggleSpotSort('quote_volume')"
                            class="app-touch-target inline-flex items-center gap-2 transition"
                            :class="spotSort.field === 'quote_volume' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                          >
                            <span>{{ t('binanceMarket.columns.quoteVolume') }}</span>
                            <span class="text-xs">{{ sortDirectionIcon(spotSort.field === 'quote_volume', spotSort.direction) }}</span>
                          </button>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(item, index) in spotRows" :key="item.symbol || `spot-${index}`" class="app-table-row market-row-clickable" @click="selectRow(item)">
                        <td class="app-table-primary px-5 py-4 font-medium text-slate-900 dark:text-white" :data-label="t('binanceMarket.columns.asset')">
                          <button
                            type="button"
                            class="app-touch-target px-2 py-1 transition hover:bg-[var(--ui-hover)] hover:text-[var(--ui-title)]"
                            @click.stop="openChart({ ...item, market: 'spot' })"
                          >
                            {{ displaySymbol(item.symbol) }}
                          </button>
                        </td>
                        <td class="px-5 py-4" :data-label="t('binanceMarket.columns.change24hShort')" :class="valueTone(item.price_change_pct)">{{ formatSigned(item.price_change_pct) }}</td>
                        <td class="px-5 py-4 text-slate-600 dark:text-slate-300" :data-label="t('binanceMarket.columns.price')">{{ formatPrice(item.last_price) }}</td>
                        <td class="px-5 py-4 text-slate-600 dark:text-slate-300" :data-label="t('binanceMarket.columns.quoteVolume')">{{ formatCompact(item.quote_volume) }}</td>
                      </tr>
                      <tr v-if="!spotRows.length" class="app-table-empty-row">
                        <td colspan="4" class="px-5 py-8 text-center text-sm text-slate-400 dark:text-slate-500">{{ spotAvailable ? t('binanceMarket.tables.noSpotRows') : t('ui.dataUnavailable') }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </article>
        </section>
      </section>
        </div>
        <div v-if="pageLayout === 'split' && !chartDialog.open" class="market-detail-empty">{{ currentDataAvailable ? t('workspaceViews.selectItem') : t('ui.dataUnavailable') }}</div>
    <BinanceSymbolChartDialog
      :open="chartDialog.open"
      :inline="pageLayout === 'split'"
      :class="{ 'market-detail': pageLayout === 'split' }"
      :market-label="chartMarketLabel"
      :market="chartDialog.market"
      :title="chartTitle"
      :symbol="chartSymbol"
      :timeframe="chartTimeframe"
      :timeframes="chartTimeframes"
      :contract-detail="contractDetail"
      :contract-detail-loading="contractDetailLoading"
      :contract-detail-error="contractDetailError"
      :monitor-item="detailItem"
      :format-score="formatScore"
      :format-signed="formatSigned"
      :format-compact="formatCompact"
      :value-tone="valueTone"
      :verdict-tone="verdictTone"
      :format-verdict="formatVerdict"
      :format-follow-status="formatFollowStatus"
      :format-reason="formatReason"
      @close="closeChart"
      @update:timeframe="chartTimeframe = $event"
    />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import AppLayoutSwitch from "@/components/AppLayoutSwitch.vue"
import { usePageLayout } from "@/composables/usePageLayout"
import { rememberPreferences } from '@/composables/rememberPreferences'
defineOptions({ name: 'BinanceMarket' })

import { computed, ref } from 'vue'
import { AdjustmentsHorizontalIcon, ArrowPathIcon } from '@heroicons/vue/24/outline'
import AppTabs from '@/components/AppTabs.vue'
import AppLoadingState from '@/components/AppLoadingState.vue'
import BinanceSymbolChartDialog from '@/components/market/BinanceSymbolChartDialog.vue'
import { useBinanceMarketPage } from '@/modules/market'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const activeView = ref('monitor')
const activeRank = ref('contracts')
const currentDataAvailable = computed(() => activeView.value === 'monitor' ? monitorAvailable.value : activeRank.value === 'contracts' ? contractAvailable.value : spotAvailable.value)
const viewTabs = computed(() => [
  { id: 'monitor', label: t('binanceMarket.tables.monitor'), count: monitorAvailable.value ? filteredItems.value.length : undefined },
  { id: 'rankings', label: t('binanceMarket.rankTitle') },
])
const rankTabs = computed(() => [
  { id: 'contracts', label: t('binanceMarket.tables.rankContract'), count: contractAvailable.value ? contractRows.value.length : undefined },
  { id: 'spot', label: t('binanceMarket.tables.rankSpot'), count: spotAvailable.value ? spotRows.value.length : undefined },
])

const {
  loading,
  monitorAvailable, spotAvailable, contractAvailable,
  error,
  minRisePct,
  mode,
  marketFilter,
  autoRefresh,
  monitor,
  spotRows: allSpotRows,
  spotSort,
  contractRows: allContractRows,
  contractSort,
  filteredItems: allMonitorItems,
  detailKey,
  detailItem,
  chartDialog,
  chartSymbol,
  chartTitle,
  chartMarketLabel,
  chartTimeframe,
  chartTimeframes,
  contractDetail,
  contractDetailLoading,
  contractDetailError,
  openChart,
  closeChart,
  openMonitorDetail,
  summaryCards,
  fetchData,
  toggleSpotSort,
  toggleContractSort,
  formatSigned,
  formatScore,
  formatTime,
  formatPrice,
  formatCompact,
  displaySymbol,
  formatMarketLabel,
  formatVerdict,
  formatFollowStatus,
  formatReason,
  sortDirectionIcon,
  valueTone,
  verdictTone,
  toItemKey,
} = useBinanceMarketPage()

const pageLayout = usePageLayout('binance', ['table', 'split', 'filters'] as const, 'table')
const filtersOpen = ref(false)
const query = ref('')
rememberPreferences('binance-market-view', { activeView, activeRank, query, filtersOpen }, {
  activeView: value => ['monitor', 'rankings'].includes(value), activeRank: value => ['contracts', 'spot'].includes(value),
})
const layoutOptions = computed(() => ['table', 'split', 'filters'].map(value => ({ value, label: t(`workspaceViews.${value}`) })))
const matches = (item: { symbol?: string | null }) => !query.value || String(item.symbol || '').toLowerCase().includes(query.value.toLowerCase())
const filteredItems = computed(() => allMonitorItems.value.filter(matches))
const spotRows = computed(() => allSpotRows.value.filter(matches))
const contractRows = computed(() => allContractRows.value.filter(matches))
const listRows = computed(() => activeView.value === 'monitor' ? filteredItems.value : activeRank.value === 'contracts' ? contractRows.value.map(item => ({ ...item, market: 'usdm' })) : spotRows.value.map(item => ({ ...item, market: 'spot', mark_price: null })))
const selectRow = (item: any) => {
  const market = activeView.value === 'monitor' ? item.market : activeRank.value === 'contracts' ? 'usdm' : 'spot'
  if (pageLayout.value === 'split' && chartDialog.value.open && chartSymbol.value === item.symbol && chartDialog.value.market === market) { closeChart(); return }
  if (activeView.value === 'monitor') openMonitorDetail(item)
  else openChart({ ...item, market })
}
</script>

<style scoped>
/* Keep market data near the top; these overrides apply only to this page. */
.binance-market-inner { padding:16px 24px 24px; max-width:none; }
.binance-market-inner > :not([hidden]) ~ :not([hidden]) { margin-top:10px; }
.app-workspace-header { gap:8px 16px; }
.app-title { font-size:22px; }
.binance-header-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.binance-header-actions .app-button-secondary { min-height:32px; padding:5px 10px; font-size:12px; }
.binance-header-actions :deep(.app-layout-switch) { padding:2px; gap:2px; }
.binance-header-actions :deep(.app-layout-switch button) { min-height:30px; padding:4px 8px; font-size:12px; gap:5px; }
.binance-refresh { width:32px; height:32px; min-width:32px; min-height:32px; }
.binance-refresh svg,.market-filter-toggle svg { width:16px; height:16px; }
.binance-overview-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px 20px; border-bottom:1px solid var(--ui-border); }
.binance-overview-row :deep(.app-tabs) { flex:none; border:0; gap:4px; }
.binance-overview-row :deep(.app-tabs > button) { min-height:34px; padding:5px 10px; font-size:13px; }
.binance-summary { display:flex; flex-wrap:wrap; align-items:center; gap:8px 18px; margin:0; }
.binance-summary > div { display:flex; align-items:baseline; gap:7px; }
.binance-summary dt { font-size:12px; color:var(--ui-muted); }
.binance-summary dd { margin:0; font-size:15px; font-weight:600; color:var(--ui-title); font-variant-numeric:tabular-nums; }
.binance-update { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-left:auto; font-size:11px; color:var(--ui-muted); }
.binance-update > span { font-weight:600; }
.market-workspace { gap:10px 14px; }
.binance-controls { display:grid; grid-template-columns:minmax(180px,240px) minmax(0,1fr); align-items:start; gap:8px 12px; grid-column:1/-1; }
.market-search-toolbar { grid-column:auto; gap:8px; }
.market-search-toolbar input { min-height:34px; padding:6px 10px; font-size:13px; }
.market-filter-group { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; }
.market-filter-options { display:flex; flex-wrap:wrap; align-items:center; gap:2px; padding:2px; border:1px solid var(--ui-border); border-radius:5px; }
.market-filter-options .app-segment-button { min-height:28px; padding:4px 8px; font-size:12px; }
.binance-rise-filter { display:inline-flex; align-items:center; gap:5px; min-height:34px; padding:4px 8px; color:var(--ui-muted); font-size:12px; }
.binance-rise-filter input { width:42px; min-width:0; padding:0; border:0; background:transparent; color:var(--ui-text); font:inherit; font-weight:600; text-align:center; }
.binance-clear-filters { min-height:30px; padding:4px 2px; color:var(--ui-muted); font-size:12px; text-decoration:underline; text-underline-offset:3px; }
.binance-controls :deep(.app-tabs) { border:0; gap:4px; }
.binance-controls :deep(.app-tabs > button) { min-height:34px; padding:5px 10px; font-size:13px; }
.market-quick-list > button { min-height:52px; padding:8px 12px; gap:10px; }
.market-quick-list small { margin-top:2px; }
.market-detail-empty { min-height:160px; padding:48px 16px; }
.app-panel-header { padding:8px 12px; }
.app-panel-header > div { display:flex; flex-wrap:wrap; align-items:baseline; gap:8px 12px; }
.app-panel-header h2 { font-size:14px; }
.app-panel-header p { font-size:12px; }
.app-data-table :is(th,td) { padding:6px 12px; }
.app-data-table .app-touch-target { min-height:24px; }
@container app-content (min-width:64rem) {
  .binance-controls > .market-filters { grid-column:2; }
  .market-workspace.is-split { grid-template-columns:260px minmax(0,1fr); }
  .is-split .market-results { position:sticky; top:12px; }
  .is-split .market-quick-list { max-height:calc(100dvh - 192px); }
  .is-split :deep(.market-inline-dialog > section > header) { padding:10px 12px; gap:6px 12px; }
  .is-split :deep(.market-inline-dialog > section > header > div) { width:auto; }
  .is-split :deep(.market-inline-dialog > section > header h3) { font-size:18px; }
  .is-split :deep(.market-inline-dialog .app-segment-button) { min-height:30px; padding:4px 8px; font-size:12px; }
  .is-split :deep(.binance-chart-plot) { height:clamp(300px,calc(100dvh - 252px),800px)!important; min-height:300px!important; }
  .market-workspace.is-filters { grid-template-columns:190px minmax(0,1fr); }
  .is-filters .binance-controls { display:contents; }
  .is-filters .market-search-toolbar { grid-column:1/-1; }
  .is-filters .market-filters { grid-column:1; padding:12px; gap:12px; top:12px; }
  .is-filters .market-filter-group { gap:10px; align-items:stretch; }
  .is-filters .market-filter-options { gap:2px; }
  .is-filters .binance-rise-filter { width:100%; }
  .is-filters .market-results { grid-column:2; }
}
@container app-content (max-width:63.99rem) {
  .binance-controls { grid-template-columns:minmax(0,1fr); }
  .market-filters { grid-column:1/-1; }
  .market-filters:not(.is-open) { display:none; }
  .market-search-toolbar > label { flex:1; }
  .binance-summary { gap:6px 14px; }
  .binance-update { margin-left:0; }
  .is-split:has(.market-detail) .market-quick-list { max-height:168px; }
  .is-split :deep(.market-inline-dialog > section > header) { padding:10px 12px; gap:6px; }
  .is-split :deep(.market-inline-dialog > section > header h3) { font-size:18px; }
}
@container app-content (max-width:48rem) {
  .binance-market-inner { padding:12px; }
  .binance-header-actions { gap:6px; }
  .binance-overview-row { gap:6px 12px; padding-bottom:6px; }
  .binance-summary { width:100%; }
  .binance-summary > div { min-width:calc(50% - 8px); }
  .binance-update { width:100%; }
  .app-data-table :is(th,td) { padding:6px 10px; }
}
@media(pointer:coarse) {
  .binance-header-actions :deep(.app-layout-switch button),.binance-header-actions .app-button-secondary,.market-filter-options .app-segment-button,.market-filter-toggle { min-height:40px; }
  .market-quick-list > button { min-height:56px; }
}
.binance-live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ui-faint); }
.binance-live-dot.is-active { background: var(--ui-accent); }
[role=tabpanel]:focus { outline: none; }
</style>
