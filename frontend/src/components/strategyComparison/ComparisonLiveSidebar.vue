<template>
  <aside class="comparison-sidebar">
    <section class="app-panel comparison-side-panel" aria-labelledby="comparison-positions-title">
      <header class="comparison-side-heading">
        <h2 id="comparison-positions-title">{{ t('strategyComparison.position') }}</h2>
        <span :title="t('strategyComparison.unrealizedBasis')">{{ t('strategyComparison.unrealized') }}</span>
      </header>
      <div v-if="!positions.length" class="comparison-side-empty">{{ t(loading && !status ? 'common.loading' : 'strategyComparison.noPositions') }}</div>
      <ul v-else class="comparison-side-list" tabindex="0" :aria-label="t('strategyComparison.position')">
        <li v-for="position in positions" :key="position.id" class="comparison-position" :data-strategy="position.id">
          <div class="comparison-row-heading">
            <span class="comparison-strategy-name" :title="t(`strategyComparison.names.${position.id}`)"><i :style="{ background: colors[position.id] }" />{{ t(`strategyComparison.names.${position.id}`) }}</span>
            <span class="comparison-direction" :class="position.position">{{ t(`strategyComparison.positions.${position.position}`) }}</span>
          </div>
          <div class="comparison-position-values">
            <div class="comparison-position-size">
              <span>{{ number(Math.abs(position.quantity), 6) }} <small>BTC</small></span>
              <small>{{ t('strategyComparison.entryPrice') }} {{ position.entry_price == null ? '—' : number(position.entry_price) }}</small>
            </div>
            <div class="comparison-position-pnl" :class="sign(position.pnl)" :title="t('strategyComparison.unrealizedBasis')">
              <strong>{{ position.pnl === null ? '—' : signed(position.pnl) }} <small>USDT</small></strong>
              <span>{{ position.returnPct === null ? '—' : `${signed(position.returnPct)}%` }}</span>
            </div>
          </div>
          <p v-if="position.pending" class="comparison-pending">{{ t(`strategyComparison.pending.${position.pending}`) }}</p>
        </li>
      </ul>
    </section>
    <section class="app-panel comparison-side-panel" aria-labelledby="comparison-entries-title">
      <header class="comparison-side-heading"><h2 id="comparison-entries-title">{{ t('strategyComparison.recentEntries') }}</h2></header>
      <div v-if="!recentEntries.length" class="comparison-side-empty">{{ t('strategyComparison.noEntries') }}</div>
      <ul v-else class="comparison-side-list" tabindex="0" :aria-label="t('strategyComparison.recentEntries')">
        <li v-for="fill in recentEntries" :key="fill.sequence" class="comparison-entry" :data-sequence="fill.sequence">
          <div class="comparison-row-heading">
            <span class="comparison-strategy-name" :title="t(`strategyComparison.names.${fill.sleeve}`)"><i :style="{ background: colors[fill.sleeve] }" />{{ t(`strategyComparison.names.${fill.sleeve}`) }}</span>
            <span class="comparison-direction" :class="fill.side === 'buy' ? 'long' : 'short'">{{ t(fill.side === 'buy' ? 'strategyComparison.openLong' : 'strategyComparison.openShort') }}</span>
          </div>
          <div class="comparison-entry-details"><span>{{ number(fill.quantity, 6) }} BTC</span><span>{{ number(fill.price) }} <small>USDT</small></span></div>
          <time :datetime="new Date(fill.time).toISOString()">{{ formatDateTime(fill.time) }}</time>
        </li>
      </ul>
    </section>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDateTime } from '@/composables/useDateTime'
import type { ComparisonAccount, ComparisonFill, ComparisonStatus } from '@/modules/tools/generatedContracts'

const props = defineProps<{
  status: ComparisonStatus | null
  fills: ComparisonFill[]
  colors: Record<ComparisonAccount['id'], string>
  loading: boolean
}>()
const { t, locale } = useI18n()
const { formatDateTime } = useDateTime()
const number = (value: number, digits = 2) => value.toLocaleString(locale.value, { minimumFractionDigits: digits === 2 ? 2 : 0, maximumFractionDigits: digits })
const signed = (value: number) => `${value > 0 ? '+' : ''}${number(value)}`
const sign = (value: number | null) => value === null || Math.abs(value) < 1e-8 ? '' : value > 0 ? 'is-positive' : 'is-negative'

const positions = computed(() => (props.status?.accounts ?? [])
  .filter(account => account.id !== 'buy_hold' && account.position !== 'flat' && account.quantity !== 0)
  .map(account => {
    const price = props.status?.price
    const entry = account.entry_price
    const pnl = price != null && Number.isFinite(price) && entry != null && entry > 0
      ? account.quantity * (price - entry) : null
    const notional = entry == null ? 0 : Math.abs(account.quantity) * entry
    return { ...account, pnl, returnPct: pnl === null || !notional ? null : pnl / notional * 100 }
  }))
const recentEntries = computed(() => props.fills
  .filter(fill => fill.kind === 'entry' && fill.sleeve !== 'buy_hold')
  .sort((a, b) => b.time - a.time || b.sequence - a.sequence)
  .slice(0, 8))
</script>

<style scoped>
.comparison-sidebar{display:grid;grid-template-rows:minmax(0,1.4fr) minmax(0,1fr);gap:14px;min-width:0;min-height:0;contain:size}
.comparison-side-panel{display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden}
.comparison-side-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;min-height:48px;padding:12px 16px;border-bottom:1px solid var(--ui-border)}
.comparison-side-heading h2{margin:0;font-size:13px;font-weight:600}
.comparison-side-heading>span{color:var(--ui-muted);font-size:10px;white-space:nowrap}
.comparison-side-list{list-style:none;margin:0;padding:0 16px;overflow-y:auto;min-height:0;overscroll-behavior:contain;scrollbar-width:thin;font-variant-numeric:tabular-nums}
.comparison-side-list:focus-visible{outline:2px solid var(--ui-muted);outline-offset:-2px}
.comparison-position,.comparison-entry{padding:13px 0;border-bottom:1px solid var(--ui-border)}
.comparison-side-list>li:last-child{border-bottom:0}
.comparison-row-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.comparison-strategy-name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-size:12px;font-weight:500}
.comparison-strategy-name i{display:inline-block;width:6px;height:6px;margin-right:7px;border-radius:50%;vertical-align:middle}
.comparison-direction{flex:none;font-size:10px;font-weight:500}
.comparison-direction.long,.is-positive{color:#089981}
.comparison-direction.short,.is-negative{color:#f23645}
.comparison-position-values{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-top:8px;font-size:12px}
.comparison-position-size,.comparison-position-pnl{display:flex;flex-direction:column;gap:3px;min-width:0}
.comparison-position-size>small{font-size:10px;color:var(--ui-muted)}
.comparison-position-pnl{flex:none;text-align:right}
.comparison-position-pnl strong{font-size:14px;font-weight:600;line-height:1.2}
.comparison-position-pnl>span{font-size:11px}
.comparison-position-pnl small,.comparison-position-size span small,.comparison-entry-details small{font-size:9px;font-weight:400;color:var(--ui-muted)}
.comparison-entry-details{display:flex;justify-content:space-between;gap:10px;margin-top:7px;font-size:11px}
.comparison-entry time,.comparison-pending{display:block;margin:4px 0 0;font-size:10px;color:var(--ui-muted)}
.comparison-side-empty{display:grid;place-items:center;flex:1;min-height:96px;padding:20px 16px;font-size:12px;color:var(--ui-muted);text-align:center}
@media(max-width:1050px){.comparison-sidebar{contain:none;grid-template-columns:minmax(0,1fr) minmax(0,1fr);grid-template-rows:auto}.comparison-side-list{max-height:320px}}
@media(max-width:600px){.comparison-sidebar{grid-template-columns:minmax(0,1fr)}}
</style>
