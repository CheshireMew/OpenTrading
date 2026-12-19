<template>
  <div class="app-page">
    <div class="app-page-inner-wide">
      <section class="app-page-header">
        <div class="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
          <div>
            <h1 class="app-title">{{ t('web3Rank.title') }}</h1>
            <p class="app-muted mt-2 text-xs">{{ updatedAt ? t('web3Rank.updatedAt', { time: formatDateTime(updatedAt) }) : '\u00a0' }}</p>
          </div>

          <div class="flex flex-wrap items-end gap-4">
            <AppLayoutSwitch v-model="pageLayout" :options="layoutOptions" />
          <button
            type="button"
            class="app-button-primary app-touch-target px-4 py-2"
            :disabled="refreshing"
            @click="refreshCurrent"
          >
            <AppActionLabel :busy="refreshing" :idle="t('web3Rank.refresh')" :pending="t('web3Rank.refreshing')" />
          </button>
            <div class="w-40">
              <label for="web3-chain" class="mb-1 block text-xs font-bold uppercase tracking-wide text-stone-500 dark:text-slate-400">{{ t('web3Rank.chain') }}</label>
              <select id="web3-chain" v-model="selectedChain" class="app-control w-full">
                <option v-for="item in currentChainOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      <AppFeedback persistent :message="activeView==='addresses' && addressPnl.length ? error : ''" />

<AppTabs id="web3" v-model="activeView" :label="t('web3Rank.title')" :tabs="viewTabs" />
      <label v-show="activeView === 'heat'" class="block"><span class="sr-only">{{ t('workspaceViews.search') }}</span><input v-model="query" type="search" class="app-control w-full" :placeholder="t('workspaceViews.search')" /></label>
      <AppFeedback persistent :message="activeView==='heat' && web3HeatRank.length ? web3Error : ''" />
      <div class="market-workspace" :class="{ 'is-split': pageLayout === 'split' && activeView === 'heat' }">
      <div class="market-results" :id="`web3-panel-${activeView}`" role="tabpanel" :aria-labelledby="`web3-tab-${activeView}`" tabindex="0">
        <div v-if="pageLayout === 'split' && activeView === 'heat'" class="market-quick-list">
          <button v-for="item in web3HeatRank" :key="`${item.chain_id}:${item.contract_address}`" type="button" :aria-pressed="web3Dialog.open && web3Dialog.token?.contract_address === item.contract_address && web3Dialog.token?.chain_id === item.chain_id" :aria-label="t('workspaceViews.openDetail', { name: item.symbol || item.contract_address })" @click.stop="selectToken(item)">
            <span><strong>{{ item.symbol || '—' }}</strong><small>{{ item.chain_id }} · #{{ item.rank }}</small></span><span class="market-list-value" :class="changeClass(item.metrics?.percent_change_24h)">{{ formatPercent(item.metrics?.percent_change_24h) }}<small>{{ t('web3Rank.columns.heat') }} {{ formatScore(item.heat_score) }}</small></span>
          </button>
          <p v-if="!web3HeatRank.length" class="p-6 text-sm app-muted">{{ heatEmptyMessage }}</p>
        </div>
      <section v-show="activeView === 'heat' && pageLayout !== 'split'">
            <article class="app-panel app-responsive-table overflow-hidden">
        <div class="app-panel-header flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="app-section-title">{{ t('web3Rank.heatRank.title') }}</h3>
          </div>

        </div>

        <div class="app-table-scroll" tabindex="0" :aria-label="t('web3Rank.heatRank.title')">
          <table class="app-data-table w-full min-w-[66rem] text-left text-sm">
            <thead class="app-table-head">
              <tr>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.rank') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.token') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.heat') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.signal') }}</th>
                <th class="px-5 py-3 font-semibold" :aria-sort="web3Sort.field === 'percent_change_24h' ? (web3Sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                  <button
                    type="button"
                    @click="toggleWeb3Sort('percent_change_24h')"
                    class="app-touch-target inline-flex items-center gap-2 transition"
                    :class="web3Sort.field === 'percent_change_24h' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                  >
                    <span>{{ t('web3Rank.columns.change24h') }}</span>
                    <span class="text-xs">{{ sortDirectionIcon(web3Sort.field === 'percent_change_24h', web3Sort.direction) }}</span>
                  </button>
                </th>
                <th class="px-5 py-3 font-semibold" :aria-sort="web3Sort.field === 'market_cap' ? (web3Sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                  <button
                    type="button"
                    @click="toggleWeb3Sort('market_cap')"
                    class="app-touch-target inline-flex items-center gap-2 transition"
                    :class="web3Sort.field === 'market_cap' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                  >
                    <span>{{ t('web3Rank.columns.marketCap') }}</span>
                    <span class="text-xs">{{ sortDirectionIcon(web3Sort.field === 'market_cap', web3Sort.direction) }}</span>
                  </button>
                </th>
                <th class="px-5 py-3 font-semibold" :aria-sort="web3Sort.field === 'liquidity' ? (web3Sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'">
                  <button
                    type="button"
                    @click="toggleWeb3Sort('liquidity')"
                    class="app-touch-target inline-flex items-center gap-2 transition"
                    :class="web3Sort.field === 'liquidity' ? 'text-slate-900 dark:text-white' : 'hover:text-slate-700 dark:hover:text-slate-200'"
                  >
                    <span>{{ t('web3Rank.columns.liquidity') }}</span>
                    <span class="text-xs">{{ sortDirectionIcon(web3Sort.field === 'liquidity', web3Sort.direction) }}</span>
                  </button>
                </th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.smartMoney') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="item in web3HeatRank"
                :key="`${item.chain_id}-${item.contract_address}`"
                class="app-table-row market-row-clickable" @click.stop="selectToken(item)"
              >
                <td class="px-5 py-4 text-slate-500 dark:text-slate-400" :data-label="t('web3Rank.columns.rank')">{{ item.rank ?? '--' }}</td>
                <td class="px-5 py-4 app-table-primary" :data-label="t('web3Rank.columns.token')">
                  <div class="flex items-center gap-3">
                    <Web3TokenIcon :src="item.icon_url" :symbol="item.symbol" />
                    <div>
                      <button type="button" class="app-touch-target font-semibold text-stone-950 transition hover:text-[var(--ui-title)] dark:text-white" @click.stop="selectToken(item)">
                        {{ item.symbol || '--' }}
                      </button>
                      <div class="max-w-[160px] truncate text-xs app-muted">{{ item.contract_address }}</div>
                    </div>
                  </div>
                </td>
                <td class="px-5 py-4 font-semibold text-[var(--ui-title)]" :data-label="t('web3Rank.columns.heat')">{{ formatScore(item.heat_score) }}</td>
                <td class="px-5 py-4" :data-label="t('web3Rank.columns.signal')">
                  <div class="flex max-w-[24rem] flex-wrap gap-1.5 text-xs">
                    <span v-if="item.ranks?.top_search" class="app-chip">{{ t('web3Rank.signals.search') }} #{{ item.ranks.top_search }}</span>
                    <span v-if="item.ranks?.trending" class="app-chip">{{ t('web3Rank.signals.trending') }} #{{ item.ranks.trending }}</span>
                    <span v-if="item.metrics?.social_hype" class="rounded-full bg-violet-500/10 px-2 py-1 text-violet-600 dark:text-violet-300">{{ t('web3Rank.signals.social') }} {{ formatCompact(item.metrics.social_hype) }}</span>
                    <span v-if="item.metrics?.smart_money_inflow" class="bg-[#edf3ee] px-2 py-1 text-[#0f6b4f] dark:bg-emerald-500/10 dark:text-emerald-300">{{ t('web3Rank.signals.smartMoney') }} {{ formatCompact(item.metrics.smart_money_inflow) }}</span>
                    <span v-if="item.ranks?.meme" class="rounded-full bg-amber-500/10 px-2 py-1 text-amber-600 dark:text-amber-300">Meme #{{ item.ranks.meme }}</span>
                  </div>
                </td>
                <td class="px-5 py-4" :class="changeClass(item.metrics?.percent_change_24h)" :data-label="t('web3Rank.columns.change24h')">{{ formatPercent(item.metrics?.percent_change_24h) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.marketCap')">{{ formatCompact(item.metrics?.market_cap) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.liquidity')">{{ formatCompact(item.metrics?.liquidity) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.smartMoney')">{{ formatCompact(item.metrics?.smart_money_inflow) }}</td>
              </tr>
              <tr v-if="!web3HeatRank.length">
                <td colspan="8" class="px-5 py-8 text-center text-sm app-muted">{{ heatEmptyMessage }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </article>


      </section>
      <section v-show="activeView === 'addresses'">
            <article class="app-panel app-responsive-table">
        <div class="app-panel-header">
          <h3 class="app-section-title">{{ t('web3Rank.addressPnlTitle') }}</h3>
        </div>
        <div class="app-table-scroll" tabindex="0" :aria-label="t('web3Rank.addressPnlTitle')">
          <table class="app-data-table w-full min-w-[52rem] text-left text-sm">
            <thead class="app-table-head">
              <tr>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.address') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.pnl') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.winRate') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.volume') }}</th>
                <th class="px-5 py-3 font-semibold">{{ t('web3Rank.columns.trades') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!addressPnl.length"><td colspan="5" class="px-5 py-10 text-center app-muted" role="status">{{ t(loading ? 'binanceMarket.loading' : error ? 'web3Rank.loadFailed' : 'web3Rank.noAddresses') }}</td></tr>
              <tr v-for="(item, index) in addressPnl" :key="item.address || `address-${index}`" class="app-table-row">
                <td class="px-5 py-4 font-medium text-stone-950 dark:text-white app-table-primary" :data-label="t('web3Rank.columns.address')">{{ item.address_label || item.address }}</td>
                <td class="px-5 py-4" :class="changeClass(item.realized_pnl)" :data-label="t('web3Rank.columns.pnl')">{{ formatCompact(item.realized_pnl) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.winRate')">{{ formatWinRate(item.win_rate) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.volume')">{{ formatCompact(item.total_volume) }}</td>
                <td class="px-5 py-4 text-stone-600 dark:text-slate-300" :data-label="t('web3Rank.columns.trades')">{{ item.total_tx_cnt ?? '--' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </article>
      </section>
      </div>
      <div v-if="pageLayout === 'split' && activeView === 'heat' && !web3Dialog.open" class="market-detail-empty">{{ t('workspaceViews.selectItem') }}</div>
    <BinanceWeb3TokenDialog
      :open="web3Dialog.open && activeView === 'heat'"
      :inline="pageLayout === 'split'"
      :class="{ 'market-detail': pageLayout === 'split' }"
      :token="web3Dialog.token"
      :interval="web3KlineInterval"
      :intervals="web3KlineIntervals"
      :detail-loading="web3DetailLoading"
      :detail-error="web3DetailError"
      :dynamic="web3Dynamic"
      :audit="web3Audit"
      :format-score="formatScore"
      :format-price="formatPrice"
      :format-signed="formatPercent"
      :format-compact="formatCompact"
      :value-tone="changeClass"
      @close="closeWeb3Token"
      @retry="retryWeb3TokenDetail"
      @update:interval="web3KlineInterval = $event"
    />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import { useDateTime } from '@/composables/useDateTime'
const { formatDateTime } = useDateTime()

import AppLayoutSwitch from "@/components/AppLayoutSwitch.vue"
import { usePageLayout } from "@/composables/usePageLayout"
import { rememberPreferences } from '@/composables/rememberPreferences'
defineOptions({ name: 'Web3MarketRank' })

import { useWeb3MarketRankPage } from '@/modules/market'
import BinanceWeb3TokenDialog from '@/components/market/BinanceWeb3TokenDialog.vue'
import Web3TokenIcon from '@/components/market/Web3TokenIcon.vue'
import { computed, ref } from 'vue'
import AppTabs from '@/components/AppTabs.vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const activeView = ref('heat')
const viewTabs = computed(() => [{ id: 'heat', label: t('ui.heatRank'), count: web3HeatRank.value.length }, { id: 'addresses', label: t('ui.addressActivity'), count: addressPnl.value.length }])

const {
  error,
  chainId,
  chainOptions,
  addressChainId,
  addressChainOptions,
  addressPnlUpdatedAt,
  heatUpdatedAt,
  loading,
  fetchData,
  addressPnl,
  web3HeatRank: allHeatRank,
  web3Loading,
  web3Error,
  web3Dialog,
  web3Dynamic,
  web3Audit,
  web3DetailLoading,
  web3DetailError,
  web3KlineInterval,
  web3KlineIntervals,
  web3Sort,
  fetchWeb3HeatRank,
  toggleWeb3Sort,
  openWeb3Token,
  closeWeb3Token,
  retryWeb3TokenDetail,
  formatScore,
  formatPercent,
  formatWinRate,
  formatPrice,
  formatCompact,
  sortDirectionIcon,
  changeClass,
} = useWeb3MarketRankPage()

const selectedChain = computed({
  get: () => activeView.value === 'addresses' ? addressChainId.value : chainId.value,
  set: value => { if (activeView.value === 'addresses') addressChainId.value = value; else chainId.value = value },
})
const currentChainOptions = computed(() => activeView.value === 'addresses' ? addressChainOptions : chainOptions.value)
const updatedAt = computed(() => activeView.value === 'addresses' ? addressPnlUpdatedAt.value : heatUpdatedAt.value)
const refreshing = computed(() => activeView.value === 'addresses' ? loading.value : web3Loading.value)
const refreshCurrent = () => activeView.value === 'addresses' ? fetchData() : fetchWeb3HeatRank()
const pageLayout = usePageLayout('web3', ['table', 'split'] as const, 'table')
const query = ref('')
rememberPreferences('web3-market-view', { activeView, query }, { activeView: value => ['heat', 'addresses'].includes(value) })
const layoutOptions = computed(() => ['table', 'split'].map(value => ({ value, label: t(`workspaceViews.${value}`) })))
const web3HeatRank = computed(() => allHeatRank.value.filter(item => `${item.symbol} ${item.contract_address}`.toLowerCase().includes(query.value.toLowerCase())))

const heatEmptyMessage = computed(() => web3Loading.value ? t('web3Rank.refreshing') : web3Error.value || t('web3Rank.heatRank.noRows'))

const selectToken = (item: typeof allHeatRank.value[number]) => {
  if (pageLayout.value === 'split' && web3Dialog.value.open && web3Dialog.value.token?.contract_address === item.contract_address && web3Dialog.value.token?.chain_id === item.chain_id) closeWeb3Token()
  else openWeb3Token(item)
}
</script>

<style scoped>
[role=tabpanel]:focus { outline: none; }
</style>
