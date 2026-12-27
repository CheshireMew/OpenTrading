<template>
  <details v-if="positions.length" class="paper-risk">
    <summary>
      {{ t('linkage.paper') }} · {{ t('linkage.exposure') }} {{ risk.missing === positions.length ? '—' : amount(risk.exposure) }}
      <strong v-if="risk.missing">{{ t('linkage.missing', { n: risk.missing }) }}</strong>
      <strong v-if="risk.groups.length">{{ t('linkage.repeated', { n: risk.groups.length }) }}</strong>
      <strong v-if="over">{{ t('linkage.excess') }}</strong>
    </summary>
    <div class="risk-body">
      <header>{{ t('linkage.paper') }} <span>{{ time }}</span></header>
      <div v-for="row in risk.holdings" :key="row.key" class="risk-row">
        <span>{{ shortName(row.key) }} · {{ t(row.key.startsWith('usdm:') ? 'binanceMarket.market.usdm' : 'binanceMarket.market.spot') }} · {{ t(row.side > 0 ? 'linkage.long' : 'linkage.short') }}</span>
        <span>{{ row.exposure == null ? '—' : amount(row.exposure) }}</span>
      </div>
      <p v-if="risk.missing">{{ t('linkage.partial') }}</p>
      <div class="risk-row">{{ t('linkage.stop') }} <span>{{ risk.covered ? amount(risk.risk) : '—' }}</span></div>
      <strong v-if="risk.uncovered">{{ t('linkage.uncovered', { n: risk.uncovered }) }}</strong>
      <label class="risk-row">{{ t('linkage.budget') }}
        <input v-model="budget" class="app-control" type="number" min="0" step="any" placeholder="USDT" />
      </label>
      <div v-for="group in risk.groups" :key="group.keys.join()" class="risk-row">
        <span>{{ group.keys.map(shortName).join(' / ') }}</span>
        <span :class="{ excess: cap && group.risk > cap }">{{ group.covered ? amount(group.risk) : '—' }}{{ cap ? ' / ' + amount(cap) : '' }}
          {{ group.uncovered ? t('linkage.incomplete') : '' }}</span>
      </div>
      <p>{{ t('linkage.paperRule') }}</p>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { portfolio, shortName, type Holding, type LinkMap } from '@/modules/market/binanceLinkage'

const props = defineProps<{ positions: Holding[]; items: LinkMap; time: string }>()
const { t } = useI18n()
const budget = ref<number | string>('')
rememberPreferences('binance-group-risk', { budget })
const cap = computed(() => Number(budget.value) > 0 ? Number(budget.value) : 0)
const risk = computed(() => portfolio(props.positions, props.items))
const over = computed(() => cap.value && risk.value.groups.some(g => g.risk > cap.value))
const amount = (value: number) => value.toFixed(2) + ' U'
</script>

<style scoped>
.paper-risk { position:relative; max-width:100%; font-size:12px; font-variant-numeric:tabular-nums; }
summary { cursor:pointer; }
strong { color:var(--ui-warningInk,#ce8c1f); margin-inline-start:4px; }
.risk-body { display:grid; gap:8px; padding:14px; border:1px solid var(--ui-border); border-radius:6px; background:var(--ui-panel); color:var(--ui-text); }
header,.risk-row { display:flex; justify-content:space-between; gap:8px; align-items:center; }
.risk-row span { overflow-wrap:anywhere; }
.risk-row span:last-child { text-align:right; }
input { width:100px; min-height:28px; }
p,header span { color:var(--ui-muted); line-height:1.5; }
.excess { color:var(--ui-negativeInk); }
</style>
