<template>
  <div class="app-page market-page binance-market-page">
    <div class="app-page-inner-wide binance-market-inner">
      <header class="app-workspace-header">
        <h1 class="app-title">{{ t('nav.binanceMarket') }}</h1>
        <BinancePositionRisk v-if="positions.length" :positions="positions" :items="links" :time="linkTime" />
        <span v-else-if="positionsUnavailable" class="app-muted text-xs">{{ t('linkage.positionsUnavailable') }}</span>
        <div class="binance-header-actions">
          <button type="button" class="app-button-secondary" :aria-pressed="autoRefresh" @click="autoRefresh = !autoRefresh">
            <span class="binance-live-dot" :class="{ 'is-active': autoRefresh }" aria-hidden="true" />
            {{ t('binanceMarket.autoRefresh') }} · {{ autoRefresh ? t('binanceMarket.autoRefreshOn') : t('binanceMarket.autoRefreshOff') }}
          </button>
          <button type="button" class="app-icon-button binance-refresh" :disabled="loading" :aria-label="t('binanceMarket.refresh')" :title="refreshTitle" @click="fetchData"><ArrowPathIcon :class="{ 'animate-spin': loading }" aria-hidden="true" /></button>
        </div>
      </header>
      <AppFeedback persistent :message="error" :action-label="t('common.retry')" :action-disabled="loading" @action="fetchData" />
      <div class="market-workspace" :class="{ 'has-chart': chartDialog.open }" @keydown.esc="onEscape">
        <div class="binance-controls">
          <div class="market-search-toolbar">
            <label class="block"><span class="sr-only">{{ t('workspaceViews.search') }}</span><input v-model="query" type="search" class="app-control w-full" :placeholder="t('workspaceViews.search')" /></label>
            <button type="button" class="market-filter-toggle app-button-secondary" :aria-expanded="filtersOpen" aria-controls="binance-filters" @click="filtersOpen = !filtersOpen"><AdjustmentsHorizontalIcon aria-hidden="true" />{{ t('ui.filters') }}</button>
          </div>
          <aside id="binance-filters" class="market-filters" :class="{ 'is-open': filtersOpen }">
            <div class="market-filter-group">
              <div class="market-filter-options" role="group" :aria-label="t('binanceMarket.tables.monitor')">
                <button v-for="item in [
                  { key: 'all', label: t('binanceMarket.filters.all') },
                  { key: 'focus', label: t('binanceMarket.filters.focus') },
                  { key: 'momentum', label: t('binanceMarket.filters.momentum') },
                  { key: 'natural', label: t('binanceMarket.filters.natural') },
                ]" :key="item.key" type="button" @click="mode = item.key" class="app-segment-button" :class="{ 'is-active': mode === item.key }" :aria-pressed="mode === item.key">{{ item.label }}</button>
              </div>
              <select v-model="assetFilter" class="app-control binance-asset-filter" :aria-label="t('binanceMarket.assets.label')">
                <option value="crypto">{{ t('binanceMarket.assets.crypto') }}</option>
                <option value="tradfi">{{ t('binanceMarket.assets.tradfi') }}</option>
                <option value="all">{{ t('binanceMarket.assets.all') }}</option>
              </select>
              <div class="market-filter-options" role="group" :aria-label="t('binanceMarket.market.all')">
                <button v-for="item in [
                  { key: 'all', label: t('binanceMarket.market.all') },
                  { key: 'spot', label: t('binanceMarket.market.spot') },
                  { key: 'usdm', label: t('binanceMarket.market.usdm') },
                ]" :key="item.key" type="button" @click="marketFilter = item.key" class="app-segment-button" :class="{ 'is-active': marketFilter === item.key }" :aria-pressed="marketFilter === item.key">{{ item.label }}</button>
              </div>
              <div class="binance-rise-filter app-control">
                <label><input v-model="riseEnabled" type="checkbox" />{{ t('binanceMarket.minRisePct') }}</label>
                <input v-model.number="minRisePct" type="number" :min="changeThreshold.min" :max="changeThreshold.max" step="0.5"
                  :aria-label="t('binanceMarket.minRisePct')" @input="riseEnabled = true" />
                <span>%</span>
              </div>
              <label class="binance-rise-filter app-control" :title="t('binanceMarket.filters.liquidityRule')">
                <input v-model="hideIlliquid" type="checkbox" />
                {{ t('binanceMarket.filters.hideIlliquid') }}
              </label>
              <select v-if="assetFilter !== 'tradfi'" v-model="linkFilter" class="app-control binance-asset-filter linkage-filter"
                :aria-label="t('linkage.filter')" :title="t('linkage.filterRule')">
                <option v-for="key in linkOptions" :key="key" :value="key">{{ t('linkage.' + key) }}</option>
              </select>
              <button v-if="hasFilters" type="button" class="binance-clear-filters" @click="clearFilters">{{ t('ui.clearFilters') }}</button>
            </div>
          </aside>
        </div>

        <section id="binance-panel-monitor" class="market-results" :aria-label="t('binanceMarket.tables.monitorList')">
          <AppLoadingState v-if="loading && !available" :label="t('binanceMarket.refreshing')" />
          <div v-else class="app-panel binance-ranking" :class="{ 'app-responsive-table': !chartDialog.open }">
            <section v-if="inFocus" class="focus-groups" :aria-label="t('linkage.groups')">
              <div class="groups-heading">
                <div class="group-options" role="group" :aria-label="t('linkage.groups')">
                  <button v-for="kind in groupModes" :key="kind" type="button" :data-group-mode="kind"
                    :title="t(kind === 'shape' ? 'linkage.shapeRule' : 'linkage.groupRule')"
                    :aria-pressed="groupMode === kind" @click="groupMode = kind">
                    {{ t('linkage.' + kind) }}
                    <span v-if="groupSets[kind].length" class="group-count">{{ groupSets[kind].length }}</span>
                  </button>
                </div>
                <button v-if="groups.length || foldGroups" type="button" class="fold-groups"
                  :aria-pressed="foldGroups && !activeGroup" @click="toggleFold">
                  {{ t('linkage.fold') }}<span aria-hidden="true" />
                </button>
              </div>
              <div class="group-status" :class="{ 'sr-only': groups.length }" role="status">{{ groupSummary }}</div>
              <div v-if="groups.length" :key="groupMode" class="group-list">
                <button v-for="(group, index) in groups" :key="group.id" type="button" class="group-row"
                  :class="{ strong: group.strong }" :aria-pressed="group.id === activeGroup"
                  :aria-label="group.label + ' · ' + group.names" :title="group.label + ' · ' + group.names"
                  @click="selectGroup(group.id)">
                  <span class="group-index">{{ String(index + 1).padStart(2, '0') }}</span>
                  <span class="group-members">
                    <template v-for="(member, i) in group.members" :key="member"><span v-if="i" class="group-divider">·</span>{{ shortName(member) }}</template>
                  </span>
                  <CheckIcon v-if="group.id === activeGroup" aria-hidden="true" />
                  <ChevronRightIcon v-else aria-hidden="true" />
                </button>
              </div>
            </section>
            <div :class="{ 'group-results': inFocus }" class="app-panel-header flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 v-if="!chartDialog.open" class="font-semibold text-[var(--ui-title)]">{{ t('binanceMarket.tables.monitorList') }}</h2>
                <button v-if="inFocus && activeGroup" type="button" class="group-back" @click="showAllGroups">
                  <ChevronLeftIcon aria-hidden="true" />{{ t('linkage.back') }}
                </button>
                <p class="app-muted">{{ available ? t('binanceMarket.resultCount', { count: listRows.length }) : t('ui.dataUnavailable') }}</p>
                <span v-if="!chartDialog.open && scoresPending && scoresRemaining" class="app-muted text-xs">{{ t('binanceMarket.pendingCount', { count: scoresRemaining }) }}</span>
                <span v-if="!chartDialog.open && unverifiedCount" class="app-muted text-xs">{{ t('binanceMarket.unverifiedCount', { count: unverifiedCount }) }}</span>
              </div>
              <button v-if="!chartDialog.open" type="button" class="binance-metrics-toggle app-touch-target"
                :aria-expanded="showMetrics" @click="showMetrics = !showMetrics">
                {{ t(showMetrics ? 'binanceMarket.hideMetrics' : 'binanceMarket.showMetrics') }}
                <ChevronDownIcon class="h-4 w-4" :class="{ 'rotate-180': showMetrics }" aria-hidden="true" />
              </button>
              <select v-model="sort" class="app-control binance-sort" :aria-label="t('binanceMarket.tables.sort')">
                <option :value="null">{{ t('binanceMarket.tables.defaultSort') }}</option>
                <template v-for="column in rankColumns" :key="column.field">
                  <option :value="{ field: column.field, direction: 'desc' }">{{ column.field === 'price_change_pct' ? t('binanceMarket.tables.gainersFirst') : column.label + ' ↓' }}</option>
                  <option :value="{ field: column.field, direction: 'asc' }">{{ column.field === 'price_change_pct' ? t('binanceMarket.tables.losersFirst') : column.label + ' ↑' }}</option>
                </template>
              </select>
            </div>
            <div ref="listViewport" class="app-table-scroll" tabindex="0" :aria-label="t('binanceMarket.tables.monitorList')"
              @scroll.passive="updateVisibleRow" @keydown="onListKey">
              <table class="app-data-table w-full text-left text-sm">
                <thead v-if="!chartDialog.open" class="app-table-head">
                  <tr>
                    <th>{{ t('binanceMarket.columns.asset') }}</th>
                    <th v-for="column in rankColumns" :key="column.field"
                      :aria-sort="columnOrder(column.field)">
                      <button type="button" class="app-touch-target" @click="toggleSort(column.field)"
                        :title="columnOrder(column.field) === 'other' ? t('binanceMarket.tables.defaultSort') : undefined">
                        {{ column.field === 'price_change_pct' && sort?.field === column.field
                          ? t(sort.direction === 'desc' ? 'binanceMarket.tables.gainersFirst' : 'binanceMarket.tables.losersFirst') : column.label }}
                        <span aria-hidden="true">{{ sortDirectionIcon(!!columnOrder(column.field), sort?.direction ?? 'desc') }}</span>
                      </button>
                    </th>
                    <template v-if="showMetrics">
                      <th>5m</th>
                      <th>1h</th>
                      <th>{{ t('binanceMarket.columns.naturalScore') }}</th>
                      <th>{{ t('binanceMarket.columns.momentumScore') }}</th>
                    </template>
                    <th>{{ statusHeading }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="item in renderedRows" :key="toItemKey(item)" class="app-table-row market-row-clickable"
                    :class="{ 'is-selected': isSelected(item) }" :data-pair="toItemKey(item)" @click="selectRow(item)">
                    <td class="app-table-primary" :data-label="t('binanceMarket.columns.asset')">
                      <div class="binance-pair-name">
                        <button type="button" class="binance-symbol app-touch-target font-semibold text-[var(--ui-title)]"
                          :title="formatMarketLabel(item)" :aria-pressed="isChosen(item)"
                          :aria-label="chartLabel(item)" @click.stop="selectRow(item)">
                          <span>{{ displaySymbol(item.symbol) }}</span>
                        </button>
                        <button v-for="venue in rowMarkets(item)" :key="toItemKey(venue)" type="button"
                          class="binance-venue" :data-market="venue.market"
                          :title="venue.symbol === item.symbol ? formatMarketLabel(venue) : chartLabel(venue)"
                          :aria-pressed="isChosen(venue)" :aria-label="chartLabel(venue)"
                          @click.stop="selectRow(item, false, venue)">
                          <BinanceMarketIcon :market="venue.market" />
                        </button>
                        <span v-if="item.asset_class === 'tradfi'" class="binance-tradfi text-violet-600 dark:text-violet-400"
                          role="img" :aria-label="t('binanceMarket.assets.tradfi')" :title="t('binanceMarket.assets.tradfi')">
                          <BuildingLibraryIcon />
                        </span>
                        <span v-if="!inFocus && info(item)?.high" class="binance-btc" role="img"
                          :aria-label="info(item)?.hint" :title="info(item)?.hint">₿</span>
                        <span v-if="item.spread" class="binance-spread" role="img" v-bind="spreadHint(item.spread)"
                          :class="Math.abs(item.spread.percent) > 5 ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'">
                          <ExclamationTriangleIcon />
                        </span>
                      </div>
                      <div class="text-xs app-muted pair-meta">{{ pairPrice(item) }}
                        <span v-if="!activeGroup && info(item)?.group" class="pair-group" :class="{ strong: info(item)?.group?.strong }"
                          :title="info(item)?.group?.names">{{ info(item)?.group?.label }}</span>
                        <span v-if="info(item)?.overlap" class="pair-held" :title="info(item)?.overlap">{{ t('linkage.overlap') }}</span>
                      </div>
                    </td>
                    <td v-for="column in visibleColumns" :key="column.field" :data-label="column.label" :class="metricTone(item, column.field)"
                      :title="column.field === 'beta' || column.field === 'correlation' ? info(item)?.hint : sourceHint(item)">
                      {{ formatMetric(item, column.field) }}
                      <small v-if="!chartDialog.open && column.field === 'quote_volume' && item.turnover_comparison && scoreSource(item) === item" class="app-muted ml-1"
                        :title="turnoverHint(item)">{{ item.turnover_comparison.ratio.toFixed(2) }}×</small>
                    </td>
                    <template v-if="!chartDialog.open && showMetrics">
                      <td data-label="5m" :title="sourceHint(item)" :class="valueTone(item.monitor?.change_5m_pct)">{{ formatSigned(item.monitor?.change_5m_pct) }}</td>
                      <td data-label="1h" :title="sourceHint(item)" :class="valueTone(item.monitor?.change_1h_pct)">{{ formatSigned(item.monitor?.change_1h_pct) }}</td>
                      <td :data-label="t('binanceMarket.columns.naturalScore')">{{ formatScore(item.monitor?.natural_score) }}</td>
                      <td :data-label="t('binanceMarket.columns.momentumScore')">{{ formatScore(item.monitor?.momentum_score) }}</td>
                    </template>
                    <td class="binance-row-status" :data-label="statusHeading"
                      :title="inFocus ? info(item)?.peerHint : sourceHint(item)">
                      <template v-if="inFocus && item.asset_class !== 'tradfi'">
                        <button v-if="info(item)?.label" type="button" class="link-status"
                          :class="{ grouped: info(item)?.group, strong: info(item)?.group?.strong }"
                          :aria-label="item.symbol + ' · ' + statusHeading + ' · ' + info(item)?.label"
                          :aria-pressed="isSelected(item) && !!chartRow && linkKey(chartRow) === info(item)?.peerKey"
                          @click.stop="selectPeer(info(item)?.peerKey, item)">
                          {{ info(item)?.label }}
                        </button>
                        <span v-else-if="!linkFor(item) || focusFailed.has(linkKey(item))" class="app-muted">{{ linkStatus(item) }}</span>
                      </template>
                      <span v-else-if="item.monitor?.verdict" class="inline-flex rounded-full px-3 py-1 text-xs font-semibold ring-1" :class="verdictTone(item.monitor.verdict)">
                        {{ formatVerdict(item.monitor.verdict) }}
                      </span>
                      <span v-else class="app-muted">{{ pendingStatus(item) }}</span>
                    </td>
                  </tr>
                  <tr v-if="!listRows.length" class="app-table-empty-row">
                    <td :colspan="chartDialog.open ? 3 : (showMetrics ? 6 : 2) + rankColumns.length" class="text-center app-muted">{{ emptyText }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-if="renderedRows.length < listRows.length" ref="moreRows" :key="rowCount" aria-hidden="true" />
            </div>
          </div>
        </section>

        <BinanceSymbolChartDialog
          :open="chartDialog.open"
          v-model:timeframe="chartTimeframe"
          v-model:details-open="detailsOpen"
          inline
          class="market-detail"
          :market-label="chartMarketLabel"
          :market="chartDialog.market"
          :title="chartTitle"
          :symbol="chartSymbol"
          :contract-detail="contractDetail"
          :contract-detail-loading="contractDetailLoading"
          :contract-detail-error="contractDetailError"
          :monitor-item="detailItem"
          :format-score="formatScore"
          :format-signed="formatSigned"
          :format-compact="formatDetailAmount"
          :value-tone="valueTone"
          :verdict-tone="verdictTone"
          :format-verdict="formatVerdict"
          :format-follow-status="formatFollowStatus"
          :format-reason="formatReason"
          @close="collapseChart"
        >
          <template #linkage>
            <BinanceLinkageDetail v-if="chartRow?.monitor && chartRow.asset_class !== 'tradfi'"
              :item="linkFor(chartRow)" :time="linkTime" :status="linkStatus(chartRow)"
              :focus-peers="inFocus ? focusPeers(linkKey(chartRow)) : undefined"
              :queued="info(chartRow)?.overlap || ''" :accessible="accessible" @select="selectPeer" />
          </template>
          <template #navigation>
            <div class="binance-stepper" @keydown="onListKey">
              <button type="button" :disabled="selectedIndex <= 0" :aria-label="t('binanceMarket.previousPair')"
                :title="t('binanceMarket.previousPair')" @click="moveSelection(-1)"><ChevronUpIcon aria-hidden="true" /></button>
              <button type="button" :disabled="selectedIndex + 1 >= listRows.length" :aria-label="t('binanceMarket.nextPair')"
                :title="t('binanceMarket.nextPair')" @click="moveSelection(1)"><ChevronDownIcon aria-hidden="true" /></button>
            </div>
          </template>
        </BinanceSymbolChartDialog>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AdjustmentsHorizontalIcon, ArrowPathIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon } from '@heroicons/vue/24/outline'
import BuildingLibraryIcon from '@heroicons/vue/20/solid/BuildingLibraryIcon'
import ExclamationTriangleIcon from '@heroicons/vue/20/solid/ExclamationTriangleIcon'
import AppFeedback from '@/components/AppFeedback.vue'
import AppLoadingState from '@/components/AppLoadingState.vue'
import BinanceMarketIcon from '@/components/market/BinanceMarketIcon.vue'
import BinanceLinkageDetail from '@/components/market/BinanceLinkageDetail.vue'
import BinancePositionRisk from '@/components/market/BinancePositionRisk.vue'
import { shortName } from '@/modules/market/binanceLinkage'
import { useBinanceGroups } from '@/modules/market/useBinanceGroups'
import { useBinanceRowFormat } from '@/modules/market/useBinanceRowFormat'
import { useBinanceSelection } from '@/modules/market/useBinanceSelection'
import { useBinanceNavigation } from '@/modules/market/useBinanceNavigation'
import BinanceSymbolChartDialog from '@/components/market/BinanceSymbolChartDialog.vue'
import { useBinanceMarketPage } from '@/modules/market'
import { changeThreshold, contractOnly, scoreSource, type BinanceMarketRow, type MarketSortField } from '@/modules/market/binanceMarketShared'

defineOptions({ name: 'BinanceMarket' })

const { t } = useI18n()
const page = useBinanceMarketPage()
const {
  loading, available, error, minRisePct, riseEnabled, hideIlliquid, mode, marketFilter, assetFilter, autoRefresh, updatedAt,
  showMetrics, scoresPending, scoresRemaining, unverifiedCount, sort, toggleSort, detailItem, fetchData,
  chartDialog, chartSymbol, chartTitle, chartTimeframe, query, chartMarketLabel, detailsOpen, contractDetail, contractDetailLoading,
  contractDetailError,
  linkKey, linkFor, positions, positionsUnavailable,
  focusFailed,
  formatSigned, formatScore, formatTime, displaySymbol, formatMarketLabel,
  formatVerdict, formatFollowStatus, formatReason, sortDirectionIcon, valueTone, verdictTone, toItemKey,
} = page
const selection = useBinanceSelection(page)
const { chartRow, rowMarkets, chartLabel, isChosen, isSelected } = selection
const grouping = useBinanceGroups(page, selection)
const {
  filtersOpen, linkOptions, linkFilter, foldGroups, groupModes, groupMode, links, linkPending, linkFailed,
  linkTime, inFocus, statusHeading, activeGroup, groupSets, groups, focusPeers, groupSummary,
  toggleFold, showAllGroups, listRows, accessible, linkStatus, info,
} = grouping
const {
  selectGroup, selectPeer, rowCount, moreRows, renderedRows, listViewport, updateVisibleRow, selectedIndex,
  selectRow, collapseChart, moveSelection, onListKey, onEscape,
} = useBinanceNavigation(page, selection, grouping)
const { spreadHint, pairPrice, formatDetailAmount, turnoverHint, formatMetric, metricTone, sourceHint } = useBinanceRowFormat(page)
const refreshTitle = computed(() => {
  if (loading.value) return t('binanceMarket.refreshing')
  return updatedAt.value ? t('binanceMarket.updatedAt', { time: formatTime(updatedAt.value) }) : t('binanceMarket.refresh')
})
const emptyText = computed(() => {
  if (linkFilter.value !== 'all' && assetFilter.value !== 'tradfi') {
    if (linkPending.value || scoresPending.value) return t('linkage.loading')
    if (linkFailed.value.size) return t('linkage.failed')
  }
  if (!available.value) return t('ui.dataUnavailable')
  if (scoresPending.value && mode.value !== 'all') return t('binanceMarket.status.calculating')
  return t('binanceMarket.tables.noMonitorRows')
})
const hasFilters = computed(() => mode.value !== 'all' || marketFilter.value !== 'all' || assetFilter.value !== 'all' || riseEnabled.value || hideIlliquid.value || query.value || sort.value || linkFilter.value !== 'all' || foldGroups.value)
function pendingStatus(item: BinanceMarketRow) {
  if (item.low_volume) return t('binanceMarket.status.lowVolume')
  if (item.coarse_tick) return t('binanceMarket.status.coarseTick')
  if (item.unverified) return t('binanceMarket.status.unverified')
  if (item.turnover_comparison?.below_normal) return t('binanceMarket.status.belowNormal')
  if (item.frequent_gaps) return t('binanceMarket.status.illiquid')
  if (item.scoreUnavailable) return t('binanceMarket.status.insufficient')
  return item.scoreEligible && scoresPending.value ? t('binanceMarket.status.calculating') : '--'
}
function clearFilters() {
  linkFilter.value = 'all'
  foldGroups.value = false
  query.value = ''
  mode.value = 'all'
  marketFilter.value = 'all'
  assetFilter.value = 'all'
  riseEnabled.value = false
  hideIlliquid.value = false
  minRisePct.value = changeThreshold.defaultValue
  sort.value = null
}

function columnOrder(field: MarketSortField) {
  if (!sort.value) return field === 'price_change_pct' ? 'other' : undefined
  if (sort.value.field === field) return sort.value.direction === 'asc' ? 'ascending' : 'descending'
}
const rankColumns = computed(() => ([
  { field: 'price_change_pct', label: t('binanceMarket.columns.change24hShort') },
  { field: 'quote_volume', label: t('binanceMarket.columns.quoteVolume') },
  { field: 'funding_rate_pct', label: t('binanceMarket.columns.funding') },
  { field: 'oi_change_24h_pct', label: t('binanceMarket.columns.oi24h') },
  { field: 'correlation', label: t('linkage.correlation') },
  { field: 'beta', label: 'BTC β' },
] as const).filter(column => (showMetrics.value || chartDialog.value.open || column.field === 'price_change_pct')
  && (assetFilter.value !== 'tradfi' || !['correlation', 'beta'].includes(column.field))
  && (marketFilter.value !== 'spot' || !contractOnly(column.field))))
watch(rankColumns, columns => {
  if (sort.value && !columns.some(column => column.field === sort.value?.field)) sort.value = null
}, { flush: 'sync' })
const visibleColumns = computed(() => chartDialog.value.open
  ? rankColumns.value.filter(column => column.field === (sort.value?.field ?? 'price_change_pct'))
  : rankColumns.value)
</script>

<style scoped>
/* Keep market data near the top; these overrides apply only to this page. */
.binance-market-page { height:100%; }
.binance-market-inner { height:100%; padding:16px 24px; max-width:none; gap:12px; }
.app-workspace-header { gap:8px 16px; }
.app-title { font-size:22px; }
.binance-header-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
.binance-header-actions .app-button-secondary { min-height:32px; padding:5px 10px; font-size:12px; }
.binance-refresh { width:32px; height:32px; min-width:32px; min-height:32px; }
.binance-refresh svg,.market-filter-toggle svg { width:16px; height:16px; }
.market-workspace { flex:1; min-height:0; gap:10px 12px; align-items:stretch; grid-template-rows:auto minmax(240px,1fr); }
.market-workspace.has-chart { grid-template-columns:clamp(288px,23%,360px) minmax(0,1fr); grid-template-rows:auto minmax(380px,1fr); }
.market-results,.market-detail { min-height:0; }
.binance-ranking { display:flex; flex-direction:column; height:100%; overflow:hidden; container:ranking / size; }
.focus-groups { flex:none; font-size:12px; }
.groups-heading,.group-options,.group-options button,.fold-groups,.group-back { display:flex; align-items:center; }
.groups-heading { padding:0 12px; justify-content:space-between; flex-wrap:wrap; gap:0 8px; border-bottom:1px solid var(--ui-border); }
.group-options { gap:16px; }
.group-options button { gap:6px; height:42px; white-space:nowrap; font-size:13px; color:var(--ui-muted); }
.group-options button[aria-pressed=true] { color:var(--ui-title); font-weight:600; box-shadow:inset 0 -2px var(--ui-blue); }
.group-count { min-width:18px; padding-inline:5px; border-radius:6px; line-height:18px; font-size:11px; font-variant-numeric:tabular-nums; background:var(--ui-elevated); }
[aria-pressed=true] > .group-count { background:color-mix(in srgb,var(--ui-blue) 15%,transparent); color:var(--ui-blue); }
.fold-groups { gap:6px; color:var(--ui-muted); min-height:30px; white-space:nowrap; }
.fold-groups span { display:flex; align-items:center; width:25px; height:15px; padding:2px; background:var(--ui-borderStrong); border-radius:9px; }
.fold-groups span::before { content:""; width:11px; height:11px; background:white; border-radius:50%; box-shadow:0 1px 2px #0002; }
.fold-groups[aria-pressed=true] span { justify-content:flex-end; background:var(--ui-blue); }
.group-options button:hover,.fold-groups:hover { color:var(--ui-title); }
.group-status:not(.sr-only) { padding:8px 12px; color:var(--ui-muted); }
.group-list {
  --row-height:32px;
  --visible:4;
  display:grid;
  grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));
  grid-auto-rows:var(--row-height);
  max-height:calc(var(--row-height) * var(--visible));
  margin:6px;
  overflow-y:auto;
  overscroll-behavior:contain;
  scroll-snap-type:y mandatory;
  scrollbar-width:thin;
}
.group-row {
  display:grid;
  grid-template-columns:2ch minmax(0,1fr) 16px;
  align-items:center;
  gap:12px;
  padding:0 8px;
  border-radius:5px;
  scroll-snap-align:start;
  text-align:left;
  color:var(--ui-text);
  font-size:13px;
  font-weight:500;
}
.group-index { color:var(--ui-muted); font-size:11px; font-variant-numeric:tabular-nums; }
.group-members { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.group-divider { padding:0 7px; color:var(--ui-muted); }
.group-row svg,.group-back svg { width:14px; height:14px; stroke-width:2; }
.group-row svg { color:var(--ui-muted); opacity:.65; }
.group-row:hover { background:var(--ui-elevated); color:var(--ui-title); }
.group-row[aria-pressed=true] { background:color-mix(in srgb,var(--ui-blue) 11%,transparent); color:var(--ui-title); }
.group-row[aria-pressed=true] :is(svg,.group-index) { color:var(--ui-blue); opacity:1; font-weight:600; stroke-width:2.5; }
.group-row:focus-visible { outline:2px solid var(--ui-blue); outline-offset:-2px; }
.group-results { flex:none; border-top:1px solid var(--ui-border); }
.group-back { gap:3px; min-height:28px; margin-left:-3px; font-size:12px; color:var(--ui-blue); }
.group-back:hover { text-decoration:underline; text-underline-offset:3px; }
.has-chart .group-results { background:var(--ui-toolbar); padding:3px 12px; }
.has-chart .group-results > div { align-items:center; gap:10px; }
.has-chart .group-results .binance-sort { background-color:transparent; border-color:transparent; color:var(--ui-muted); padding-left:4px; margin-right:-6px; }
.has-chart .group-results .binance-sort:hover { color:var(--ui-title); }
@container ranking (width < 320px) {
  .groups-heading { padding-inline:10px; }
  .group-options { gap:12px; }
  .group-options button { gap:4px; font-size:12px; }
  .group-row { gap:9px; }
}
@container ranking (height < 460px) { .group-list { --visible:3; } }
@container ranking (height < 340px) { .group-list { --visible:2; } }
@container ranking (height < 250px) {
  .group-list { --visible:1; margin-block:2px; }
  .group-options button { height:34px; }
}
.binance-btc { display:inline-grid; flex:none; place-items:center; border:1.5px solid currentColor; border-radius:50%; width:15px; height:15px; margin:0 3px; font:bold 12px/1 Arial,sans-serif; transform:rotate(12deg); color:#ed931c; }
.pair-group,.pair-held { margin-left:6px; font-size:11px; }
.pair-group,.link-status.grouped { color:var(--ui-blue); }
.pair-held,.group-row.strong .group-index,.pair-group.strong,.link-status.strong { color:var(--ui-warningInk,#ce8c1f); }
.link-status { font-size:12px; color:var(--ui-muted); min-height:20px; cursor:pointer; font-variant-numeric:tabular-nums; }
.has-chart .link-status { display:block; max-width:125px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.link-status[aria-pressed=true],.link-status:hover,.link-status:focus-visible { color:var(--ui-title); text-decoration:underline; text-underline-offset:3px; }
.has-chart .market-row-clickable .pair-meta { white-space:normal; }
.app-workspace-header :deep(.risk-body) { position:absolute; inset-block-start:100%; right:0; z-index:10; width:min(340px,85vw); box-shadow:0 8px 24px #0003; }
@media (max-width:800px) {
  .app-workspace-header :deep(.risk-body) { position:static; }
}
.binance-ranking .app-table-scroll { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; scrollbar-width:thin; }
.app-table-head { position:sticky; top:0; z-index:1; }
.market-row-clickable.is-selected { background:color-mix(in srgb,var(--ui-blue) 12%,var(--ui-panel)); box-shadow:inset 3px 0 var(--ui-blue); }
.binance-stepper { display:inline-flex; flex:none; align-items:center; border:1px solid var(--ui-border); border-radius:5px; }
.binance-stepper button { display:grid; place-items:center; width:30px; height:28px; }
.binance-stepper button + button { border-left:1px solid var(--ui-border); }
.binance-stepper button:disabled { opacity:.35; }
.binance-stepper button:enabled:hover { background:var(--ui-hover); }
.binance-stepper svg { width:16px; height:16px; stroke-width:2; }
.binance-controls { display:grid; grid-template-columns:minmax(180px,240px) minmax(0,1fr); align-items:start; gap:8px 12px; grid-column:1/-1; }
.market-search-toolbar { grid-column:auto; gap:8px; }
.market-search-toolbar input { min-height:34px; padding:6px 10px; font-size:13px; }
.market-filter-group { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; }
.binance-asset-filter { min-height:34px; padding:4px 8px; font-size:12px; cursor:pointer; }
.market-filter-options { display:flex; flex-wrap:wrap; align-items:center; gap:2px; padding:2px; border:1px solid var(--ui-border); border-radius:5px; }
.market-filter-options .app-segment-button { min-height:28px; padding:4px 8px; font-size:12px; }
.binance-rise-filter { display:inline-flex; align-items:center; gap:5px; min-height:34px; padding:4px 8px; color:var(--ui-muted); font-size:12px; }
.binance-rise-filter label { display:inline-flex; gap:5px; align-items:center; cursor:pointer; }
.binance-rise-filter input[type=checkbox] { width:14px; height:14px; margin:0; accent-color:var(--ui-accent); }
.binance-rise-filter input[type=number] { width:42px; min-width:0; padding:0; border:0; background:transparent; color:var(--ui-text); font:inherit; font-weight:600; text-align:center; }
.binance-clear-filters { min-height:30px; padding:4px 2px; color:var(--ui-muted); font-size:12px; text-decoration:underline; text-underline-offset:3px; }
.binance-metrics-toggle { display:inline-flex; align-items:center; gap:4px; margin-left:auto; font-size:12px; color:var(--ui-muted); }
.binance-metrics-toggle:hover { color:var(--ui-title); }
.binance-sort { display:none; min-width:0; max-width:100%; min-height:32px; padding:4px 8px; font-size:12px; }
.has-chart .binance-sort { display:block; max-width:68%; }
@container (max-width:40rem) { .binance-sort { display:block; } }
.app-table-head button { display:inline-flex; align-items:center; gap:5px; white-space:nowrap; }
.app-table-head button:hover, .app-table-head [aria-sort] { color:var(--ui-title); }
.app-data-table td { white-space:nowrap; }
.binance-pair-name { display:inline-flex; align-items:center; max-width:100%; }
.binance-symbol { display:flex; min-width:0; align-items:center; margin-right:4px; }
.binance-venue,.binance-tradfi,.binance-spread { display:grid; place-items:center; flex:none; width:22px; height:24px; border-radius:5px; }
.binance-tradfi svg,.binance-spread svg { width:16px; height:16px; }
.binance-venue:hover { background:var(--ui-hover); }
.binance-venue[aria-pressed=true] { background:color-mix(in srgb,var(--ui-blue) 16%,transparent); }
.binance-venue[data-market=spot][aria-pressed=true] { background:rgb(251 191 36 / 16%); }
@media(pointer:coarse) { .binance-venue { width:32px; height:32px; } }
.has-chart .app-data-table,.has-chart tbody { display:block; }
.has-chart .market-row-clickable { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:2px 8px; padding:7px 12px; }
.has-chart .market-row-clickable:has(.binance-symbol:focus-visible) { outline:1px solid var(--ui-blue); outline-offset:-1px; }
.has-chart .binance-symbol:focus-visible { outline:none; }
.has-chart .market-row-clickable td { display:block; padding:0; font-size:13px; }
.has-chart .market-row-clickable .app-table-primary { grid-row:span 2; min-width:0; }
.binance-symbol span,.has-chart .app-table-primary > div:not(.binance-pair-name) { overflow:hidden; text-overflow:ellipsis; }
.has-chart .binance-row-status { font-size:11px; color:var(--ui-muted); }
.has-chart .binance-row-status > span { font-size:11px; line-height:16px; background:none; box-shadow:none; padding:0; }
.has-chart .market-row-clickable td:not(.app-table-primary) { justify-self:end; }
.has-chart .market-row-clickable:first-child { border-top:none; }
.app-panel-header { padding:8px 12px; }
.app-panel-header > div { display:flex; flex-wrap:wrap; align-items:baseline; gap:8px 12px; }
.app-panel-header h2 { font-size:14px; }
.app-panel-header p { font-size:12px; }
.app-data-table :is(th,td) { padding:6px 12px; }
.app-data-table .app-touch-target { min-height:24px; }
@container app-content (min-width:64rem) {
  .binance-controls > .market-filters { grid-column:2; }
}
@container app-content (max-width:63.99rem) {
  .binance-controls { grid-template-columns:minmax(0,1fr); }
  .market-filters { grid-column:1/-1; }
  .market-filters:not(.is-open) { display:none; }
  .market-search-toolbar > label { flex:1; }
}
@container app-content (max-width:52rem) {
  .market-workspace.has-chart { grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(340px,3fr) minmax(170px,2fr); }
  .has-chart .market-detail { grid-row:2; }
  .has-chart .market-results { grid-row:3; }
}
@container app-content (max-width:48rem) {
  .binance-market-inner { padding:12px; }
  .binance-header-actions { gap:6px; }
  .app-data-table :is(th,td) { padding:6px 10px; }
}
@media(pointer:coarse) {
  .binance-header-actions .app-button-secondary,.market-filter-options .app-segment-button,.market-filter-toggle { min-height:40px; }
  .binance-stepper button { width:36px; height:36px; }
}
.binance-live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ui-faint); }
.binance-live-dot.is-active { background: var(--ui-accent); }
</style>
