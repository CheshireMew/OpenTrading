<template>
  <WorkspacePopover v-if="symbol" ref="popover" class="cw-symbol-details" :label="cw('symbolDetails')">
    <template #trigger>{{ cw('details') }}</template>
    <section class="cw-instrument-details" :aria-label="cw('symbolDetails')">
      <strong>{{ symbolName(symbol) }}</strong>
      <small>{{ workspaceMarketLabel(symbol.id) }}</small>
      <div class="cw-instrument-price" :class="{ 'cw-price-up': (quote?.change ?? 0) > 0, 'cw-price-down': (quote?.change ?? 0) < 0 }">
        {{ formatNumber(quote?.price, 8) }} <small>{{ symbolUnit(symbol) }}</small>
        <small v-if="symbol.metadata?.data_status === 'delayed'" :title="sourceHint">{{ cw('delayedQuotes') }}</small>
      </div>
      <AppFeedback :message="messageText(quote?.error)" />
      <dl>
        <dt>{{ cw('unit') }}</dt><dd>{{ symbol.metadata?.quote_unit ? symbolUnit(symbol) : symbol.metadata?.basecurrency ?? cw('notProvided') }}</dd>
        <dt>{{ cw(symbol.metadata?.quote_unit === 'points' ? 'quoteUnit' : 'quoteCurrency') }}</dt><dd>{{ symbolUnit(symbol) }}</dd>
        <dt>{{ cw('change') }}</dt><dd>{{ formatNumber(quote?.change, 8) }}</dd>
        <dt>{{ cw('minimumTick') }}</dt><dd>{{ symbol.metadata?.mintick ?? cw('notProvided') }}</dd>
        <dt>{{ cw('updatedAt') }}</dt><dd>{{ quote?.updated_at ? formatDate(quote.updated_at, true) : '—' }}</dd>
      </dl>
    </section>
  </WorkspacePopover>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import WorkspacePopover from './WorkspacePopover.vue'
import type { ChartQuote, ChartSymbol } from '@/modules/chartWorkspace/api'
import { cw, formatDate, formatNumber, messageText, symbolName, symbolUnit, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'

const props = defineProps<{ symbol?: ChartSymbol; quote?: ChartQuote; active: boolean }>()
const popover = ref<InstanceType<typeof WorkspacePopover>>()
const sourceHint = computed(() => {
  const metadata = props.symbol?.metadata
  const days = metadata?.intraday_retention_days as Record<string, number> | undefined
  return cw('delayedIndexSource', { source: String(metadata?.intraday_source ?? 'Yahoo Finance'),
    minuteDays: days?.['1m'] ?? 29, otherDays: days?.['5m'] ?? 59, hourDays: days?.['1h'] ?? 729 })
})
watch(() => [props.symbol?.id, props.active], () => popover.value?.close(false))
</script>

<style scoped>
.cw-symbol-details { flex: 0 0 auto; font-size: 12px; }
.cw-symbol-details :deep(> summary) { min-height: 28px; padding: 4px 6px; color: var(--ui-muted); cursor: pointer; }
.cw-instrument-details { width: 300px; padding: 16px; border: 1px solid var(--ui-borderStrong); border-radius: 6px; background: var(--ui-panel); color: var(--ui-text); box-shadow: 0 8px 24px #0003; }
.cw-instrument-details > strong { color: var(--ui-title); font-size: 15px; }
.cw-instrument-details small { color: var(--ui-muted); font-size: 11px; }
.cw-instrument-details > small { display: block; margin-top: 3px; }
.cw-instrument-price { margin: 12px 0; font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
.cw-price-up { color: var(--ui-positiveInk); }
.cw-price-down { color: var(--ui-negativeInk); }
.cw-instrument-details dl { display: grid; grid-template-columns: 1fr auto; gap: 8px 16px; font-size: 12px; }
.cw-instrument-details dt { color: var(--ui-muted); }
.cw-instrument-details dd { margin: 0; text-align: left; }
@media(pointer:coarse) { .cw-symbol-details :deep(> summary) { min-height: 44px; } }
</style>
