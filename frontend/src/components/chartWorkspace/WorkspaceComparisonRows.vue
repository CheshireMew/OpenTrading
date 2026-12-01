<template>
  <div class="comparison-rows" @pointerdown.stop @keydown.stop>
    <div v-for="item in items" :key="item.id" class="comparison-row" :class="{ 'is-hidden': !item.visible, 'with-mode': editableMode }" :data-comparison-symbol="item.symbol" :data-status="item.status">
      <input type="color" :value="item.color" :aria-label="cw('comparisonColor', { symbol: item.name })" @input="emit('edit', item.id, 'color', ($event.target as HTMLInputElement).value)" />
      <span class="comparison-name" :title="item.name + ' · ' + workspaceMarketLabel(item.symbol) + ' · ' + cw(comparisonModeLabel(item.mode))">{{ item.name }}</span>
      <span v-if="!item.visible" class="comparison-value">{{ cw('comparisonHidden') }}</span>
      <button v-else-if="item.status === 'error'" type="button" class="comparison-retry" :title="messageText(item.error)" :aria-label="cw('comparisonRetry', { symbol: item.name })" @click="emit('edit', item.id, 'retry')">{{ cw('retryRequest') }}</button>
      <span v-else-if="item.status === 'loading'" class="comparison-value" role="status">{{ cw('loading') }}</span>
      <span v-else-if="item.status === 'same'" class="comparison-value">{{ cw('comparisonMainSymbol') }}</span>
      <span v-else-if="item.status === 'empty'" class="comparison-value" :title="cw('comparisonNoDataHint')">{{ cw('comparisonNoData') }}</span>
      <span v-else-if="item.mode === 'percent' && item.change !== undefined" class="comparison-value" :title="valueHint(item)">{{ item.change > 0 ? '+' : '' }}{{ formatNumber(item.change, 2) }}%</span>
      <span v-else-if="item.price !== undefined" class="comparison-value" :title="valueHint(item)">{{ formatNumber(item.price, 8) }}</span>
      <span v-else class="comparison-value" :title="cw('comparisonNoDataHint')">{{ cw('comparisonNoData') }}</span>
      <select v-if="editableMode" :value="item.mode" :aria-label="cw('comparisonModeFor', { symbol: item.name })" @change="emit('edit', item.id, 'mode', ($event.target as HTMLSelectElement).value)"><option v-for="mode in COMPARISON_MODES" :key="mode" :value="mode">{{ cw(comparisonModeLabel(mode)) }}</option></select>
      <button type="button" :aria-label="cw(item.visible ? 'hideComparison' : 'showComparison', { symbol: item.name })" :aria-pressed="item.visible" @click="emit('edit', item.id, 'toggle')"><EyeIcon v-if="item.visible" /><EyeSlashIcon v-else /></button>
      <button type="button" :aria-label="cw('removeComparison', { symbol: item.name })" @click="emit('edit', item.id, 'remove')"><XMarkIcon /></button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { EyeIcon, EyeSlashIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import type { ComparisonRow } from '@/modules/chartWorkspace/workspaceComparisons'
import { cw, formatDate, formatNumber, messageText, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'
import { COMPARISON_MODES, comparisonModeLabel } from '@/modules/chartWorkspace/comparisonSeries'
defineProps<{ items: ComparisonRow[]; editableMode?: boolean }>()
const emit = defineEmits<{ edit: [id: string, action: 'toggle' | 'remove' | 'color' | 'mode' | 'retry', value?: string] }>()
function valueHint(item: ComparisonRow) {
  return [item.price === undefined ? '' : `${formatNumber(item.price, 8)} ${item.unit}`.trim(),
    item.time === undefined ? '' : formatDate(item.time), item.delayed ? cw('delayedQuotes') : ''].filter(Boolean).join(' · ')
}
</script>

<style scoped>
.comparison-rows { min-width: 0; color: var(--vela-fg, var(--cw-text, var(--ui-text))); font: 12px Arial, "Microsoft YaHei", sans-serif; }
.comparison-row { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto 24px 24px; align-items: center; gap: 5px; min-height: 27px; padding: 0 6px; border-radius: 3px; }
.comparison-row.with-mode { grid-template-columns: 18px minmax(0, 1fr) auto 104px 24px 24px; }
.comparison-row:hover { background: var(--vela-hover, var(--cw-hover, var(--ui-hover))); }
.comparison-name { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.comparison-row.is-hidden .comparison-name { opacity: .55; }
.comparison-row input[type=color] { width: 14px; height: 14px; min-height: 0; padding: 0; border: 0; border-radius: 2px; background: transparent; cursor: pointer; }
.comparison-row input::-webkit-color-swatch-wrapper { padding: 0; }
.comparison-row input::-webkit-color-swatch { border: 0; border-radius: 2px; }
.comparison-value { color: var(--vela-fg-muted, var(--cw-muted, var(--ui-muted))); font-variant-numeric: tabular-nums; white-space: nowrap; }
.comparison-row select { width: 100%; min-width: 0; min-height: 26px; border: 1px solid var(--cw-border); border-radius: 3px; background: var(--cw-panel); color: inherit; font: inherit; }
.comparison-row button { display: inline-flex; align-items: center; justify-content: center; height: 24px; min-height: 24px; padding: 3px; border: 0; border-radius: 3px; background: transparent; color: inherit; cursor: pointer; }
.comparison-row button:hover { background: var(--vela-hover, var(--cw-hover, var(--ui-hover))); }
.comparison-row button:focus-visible, .comparison-row input:focus-visible { outline: 2px solid var(--vela-focus, var(--ui-blue)); outline-offset: 1px; }
.comparison-row button svg { width: 14px; height: 14px; }
.comparison-row .comparison-retry { padding: 2px 5px; color: var(--vela-danger, var(--ui-negative)); font: inherit; }
</style>
