<template>
  <div :class="['signal-page min-h-full text-slate-900 transition-colors dark:text-slate-100', { 'signal-page--embedded': embedded }, theme === 'dark' ? 'signal-page--dark' : 'signal-page--light']">
    <section class="signal-content">
      <header class="signal-toolbar">
        <h1 v-if="!embedded" class="app-title">
          {{ t('marketSignals.title') }}
        </h1>
      <div v-if="!error || totalCount > 0" class="signal-navigation" role="group" :aria-label="t('marketSignals.currentIndicators')">
        <button type="button" class="summary-card" :aria-pressed="activeGroup === 'all'" @click="activeGroup = 'all'">
          <span>{{ t('marketSignals.currentIndicators') }}</span>
          <strong>{{ totalCount }}</strong>
        </button>
        <button v-for="group in groups" :key="group.definition.id" type="button" class="summary-card" :title="t('marketSignals.lastUpdated', { time: group.latestUpdatedLabel })" :aria-pressed="activeGroup === group.definition.id" @click="activeGroup = group.definition.id">
          <span>{{ group.definition.title }}</span>
          <strong>{{ group.cards.length }}</strong>
        </button>
      </div>

        <div class="signal-actions"><AppLayoutSwitch v-model="pageLayout" :options="layoutOptions" />
        <button type="button" class="app-button-secondary signal-refresh" :disabled="loading" @click="refresh">
          <AppActionLabel :busy="loading" :idle="t('marketSignals.refresh')" :pending="t('marketSignals.refreshing')" />
        </button></div>
      </header>

      <AppFeedback :message="error" :action-label="t('app.retry')" :action-disabled="loading" @action="refresh" />

      <div v-if="loading && totalCount === 0" class="signal-card-grid">
        <div v-for="item in 6" :key="item" class="h-72 animate-pulse border border-slate-200 bg-white/70 dark:border-slate-800 dark:bg-slate-900/50"></div>
      </div>

      <template v-else-if="totalCount > 0">
        <section v-if="selectedCard" class="signal-detail app-panel p-5" aria-labelledby="signal-detail-title">
          <header class="flex flex-wrap items-center justify-between gap-3"><h2 id="signal-detail-title" class="app-section-title">{{ t('indicator.' + selectedCard.indicator.indicator_id, selectedCard.indicator.name) }}</h2><button type="button" class="app-button-secondary" @click="selectedId = ''">{{ t('workspaceViews.close') }}</button></header>
          <div class="my-4 flex flex-wrap items-baseline gap-4"><strong class="text-3xl">{{ selectedCard.valueLabel }}</strong><span class="change-pill" :class="changeToneClass(selectedCard.changeValue)">{{ t("marketSignals.changePeriod", { days: changeDays }) }} {{ selectedCard.changeLabel }}</span><span class="text-xs app-muted">{{ selectedCard.lastUpdatedLabel }}</span></div>
          <IndicatorChart v-if="selectedCard.indicator.history.length >= 2" :key="selectedId" :indicator="selectedCard.indicator" height="h-80" />
          <p v-else class="py-12 text-center app-muted">{{ t('marketSignals.collectingHistory', { count: selectedCard.indicator.history.length }) }}</p>
          <p v-if="selectedCard.indicator.description" class="mt-4 text-sm app-muted">{{ selectedCard.indicator.description }}</p>
        </section>

        <section v-for="group in visibleGroups" :key="group.definition.id" class="signal-group">
          <div :class="['category-heading', `category-heading--${group.definition.accent}`]">
            <div>
              <h2 class="text-lg font-semibold text-slate-950 dark:text-white">{{ group.definition.title }}</h2>
            </div>
            <div class="text-sm font-semibold text-slate-500 dark:text-slate-400">{{ t('marketSignals.itemCount', { count: group.cards.length }) }}</div>
          </div>

          <div v-if="group.cards.length > 0 && pageLayout === 'cards'" class="signal-card-grid" :class="{ 'has-four': group.cards.length === 4 }">
            <article v-for="card in group.cards" :key="card.indicator.indicator_id" class="metric-card">
              <button type="button" class="flex w-full items-start justify-between gap-3 text-left" :aria-expanded="selectedId === card.indicator.indicator_id" @click="selectIndicator(card.indicator.indicator_id)">
                <div class="min-w-0">
                  <h3 class="text-sm font-semibold text-slate-950 dark:text-white" :title="card.indicator.indicator_id">
                    {{ $t('indicator.' + card.indicator.indicator_id, card.indicator.name) }}
                  </h3>
                </div>
                <span :class="['change-pill', changeToneClass(card.changeValue)]">{{ t("marketSignals.changePeriod", { days: changeDays }) }} {{ card.changeLabel }}</span>
              </button>

              <div class="metric-card-readout">
                <div class="min-w-0 text-2xl font-semibold text-slate-950 dark:text-white">{{ card.valueLabel }}</div>
                <div class="text-left text-xs app-muted">{{ card.lastUpdatedLabel }}</div>
              </div>

              <div class="metric-card-chart">
                <IndicatorChart v-if="card.indicator.history.length >= 2" :indicator="card.indicator" height="h-40" />
                <div v-else class="flex h-40 items-center justify-center px-4 text-center text-sm text-stone-400 dark:text-slate-500">
                  {{ $t('marketSignals.collectingHistory', { count: card.indicator.history.length }) }}
                </div>
              </div>

              <p v-if="card.indicator.description" class="metric-card-description">
                {{ card.indicator.description }}
              </p>
            </article>
          </div>

          <div v-else-if="group.cards.length > 0" class="signal-compact-list">
            <button v-for="card in group.cards" :key="card.indicator.indicator_id" type="button" :aria-expanded="selectedId === card.indicator.indicator_id" @click="selectIndicator(card.indicator.indicator_id)">
              <strong>{{ t('indicator.' + card.indicator.indicator_id, card.indicator.name) }}</strong><span class="signal-list-value">{{ card.valueLabel }}</span><span class="change-pill" :class="changeToneClass(card.changeValue)">{{ t("marketSignals.changePeriod", { days: changeDays }) }} {{ card.changeLabel }}</span><time>{{ card.lastUpdatedLabel }}</time>
            </button>
          </div>
          <div v-else class="empty-row">
            {{ $t('marketSignals.groupEmpty') }}
          </div>
        </section>
      </template>
      <div v-else-if="!error" class="signal-panel flex min-h-[20rem] items-center justify-center p-8 text-center">
        <div class="max-w-lg">
          <h2 class="text-lg font-semibold text-slate-950 dark:text-white">{{ t('marketSignals.emptyTitle') }}</h2>
          <p class="mt-3 text-sm leading-6 text-stone-600 dark:text-slate-400">{{ t('marketSignals.emptyDescription') }}</p>
          <button type="button" class="app-button-primary app-touch-target mt-5" @click="refresh">{{ t('marketSignals.refresh') }}</button>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import AppLayoutSwitch from "@/components/AppLayoutSwitch.vue"
import { usePageLayout } from "@/composables/usePageLayout"
import { rememberPreferences } from '@/composables/rememberPreferences'
import { nextTick, computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import IndicatorChart from '@/components/IndicatorChart.vue'
import { useTheme } from '@/composables/useTheme'
import { useMarketSignalIndicators } from '@/modules/market'

defineProps<{ embedded?: boolean }>()

const { theme } = useTheme()
const { t } = useI18n()
const { loading, error, groups, totalCount, load, refresh, changeDays } = useMarketSignalIndicators()

const activeGroup = ref('all')
rememberPreferences('market-signals', { activeGroup }, { activeGroup: value => ['all', 'cycle', 'stablecoins', 'mining'].includes(value) })
const visibleGroups = computed(() => activeGroup.value === 'all' ? groups.value : groups.value.filter(group => group.definition.id === activeGroup.value))

const changeToneClass = (value: number | null) => {
  if (typeof value !== 'number' || Math.abs(value) < 0.01) {
    return 'border-stone-200 bg-stone-100 text-stone-600 dark:border-slate-600 dark:bg-slate-800/70 dark:text-slate-300'
  }
  if (value > 0) {
    return 'border-[#b8d2c4] bg-[#edf3ee] text-[#0f6b4f] dark:border-emerald-400/40 dark:bg-emerald-400/10 dark:text-emerald-300'
  }
  return 'border-[#efc4b5] bg-[#fff3ed] text-[#c84c28] dark:border-orange-400/40 dark:bg-orange-400/10 dark:text-orange-300'
}

onMounted(() => {
  load()
})

const pageLayout = usePageLayout('signals', ['cards', 'compact'] as const, 'cards')
const layoutOptions = computed(() => ['cards', 'compact'].map(value => ({ value, label: t(`workspaceViews.${value}`) })))
const selectedId = ref('')
const selectedCard = computed(() => visibleGroups.value.flatMap(group => group.cards).find(card => card.indicator.indicator_id === selectedId.value))
const selectIndicator = (id: string) => { selectedId.value = selectedId.value === id ? '' : id; if (selectedId.value) void nextTick(() => document.querySelector('.signal-detail')?.scrollIntoView({ block: 'nearest' })) }
</script>

<style scoped>
.signal-page { background: var(--ui-canvas); }
.signal-content { display:flex; flex-direction:column; gap:14px; width:100%; padding:14px 24px 24px; }
.signal-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px 16px; }
.signal-toolbar > .app-title { font-size:22px; }
.signal-actions { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-left:auto; }
.signal-refresh { min-height:32px; padding:5px 10px; font-size:12px; }
.signal-actions :deep(.app-layout-switch) { gap:2px; padding:2px; }
.signal-actions :deep(.app-layout-switch button) { min-height:30px; padding:4px 8px; font-size:12px; }
.signal-navigation { display:flex; flex-wrap:wrap; align-items:center; gap:4px; min-width:0; }
.signal-navigation .summary-card { display:inline-flex; align-items:baseline; gap:7px; min-height:34px; padding:6px 10px; }
.signal-navigation .summary-card strong { display:inline; margin:0; font-size:15px; }
.signal-group { display:flex; flex-direction:column; gap:8px; }
.category-heading h2 { font-size:15px; }
.signal-card-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr)); gap:12px; }
.signal-card-grid.has-four { grid-template-columns:repeat(4,minmax(0,1fr)); }
.metric-card-readout { display:flex; align-items:baseline; justify-content:space-between; gap:8px; margin-top:8px; }
.metric-card-chart { margin-top:8px; }
.metric-card-description { margin-top:8px; padding-top:8px; border-top:1px solid var(--ui-border); color:var(--ui-muted); font-size:12px; line-height:1.5; }
@container app-content (max-width:90rem) { .signal-card-grid.has-four { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@container app-content (max-width:48rem) { .signal-content { padding:12px; gap:12px; } .signal-card-grid,.signal-card-grid.has-four { grid-template-columns:minmax(0,1fr); } .signal-navigation { width:100%; } .signal-actions { margin-left:0; } }
@media(pointer:coarse) { .signal-refresh,.signal-navigation .summary-card,.signal-actions :deep(.app-layout-switch button) { min-height:40px; } }
.signal-panel, .metric-card { min-width: 0; border: 1px solid var(--ui-border); background: var(--ui-panel); border-radius: 8px; }
.summary-card { min-width: 0; border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-toolbar); }
.summary-card span, .summary-card em { display: block; color: var(--ui-muted); font-size: 12px; font-style: normal; }
.summary-card strong { display: block; margin-top: 6px; font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ui-title); }
.summary-card em { margin-top: 4px; }
.category-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px 16px; }
.metric-card { padding: 12px; }
.change-pill { flex-shrink: 0; border-width: 1px; border-radius: 4px; padding: 3px 6px; font-size: 12px; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums; }
.empty-row { border: 1px solid var(--ui-border); border-radius: 6px; background: var(--ui-panel); padding: 32px 20px; text-align: center; color: var(--ui-muted); }

.signal-compact-list { border-block:1px solid var(--ui-border); }
.signal-compact-list button { display:grid; grid-template-columns:minmax(180px,1fr) minmax(100px,.6fr) 170px 140px; gap:12px; align-items:center; width:100%; padding:10px 12px; text-align:left; border-bottom:1px solid var(--ui-border); font-size:13px; }
.signal-compact-list button:hover,.signal-compact-list button[aria-expanded=true] { background:var(--ui-hover); }
.signal-list-value { font-size:18px; font-weight:600; font-variant-numeric:tabular-nums; }
.signal-compact-list time { color:var(--ui-muted); font-size:11px; text-align: left; }
@container app-content (max-width:48rem) { .signal-compact-list button { grid-template-columns:minmax(0,1fr) auto; gap:8px 16px; } .signal-compact-list time { grid-column:1; text-align:left; grid-row:2; } }
</style>

<style scoped>
.signal-navigation .summary-card { border: 0; border-radius: 0; background: transparent; text-align: left; }
.signal-navigation .summary-card:hover { background: var(--ui-elevated); }
.signal-navigation .summary-card[aria-pressed=true] { background: color-mix(in srgb, var(--ui-accent) 8%, var(--ui-canvas)); }
.signal-navigation .summary-card[aria-pressed=true] strong { color: var(--ui-accent); }
</style>
