<template>
  <WorkspacePopover ref="popover" class="cw-comparisons" :label="cw('compareSymbols')">
    <template #trigger><PlusCircleIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('compareSymbols') }}</span><small v-if="activeItems.length">{{ activeItems.length }}</small><ChevronDownIcon class="comparison-chevron" aria-hidden="true" /></template>
    <div class="cw-comparison-menu">
      <div class="comparison-menu-top"><button type="button" :disabled="disabled" @click="add"><PlusIcon class="cw-icon" aria-hidden="true" />{{ cw('addComparison') }}</button><select v-model="addMode" :aria-label="cw('comparisonAddMode')"><option v-for="mode in COMPARISON_MODES" :key="mode" :value="mode">{{ cw(comparisonModeLabel(mode)) }}</option></select></div>
      <WorkspaceComparisonRows v-if="activeItems.length" :items="activeItems" editable-mode @edit="(id, action, value) => controller.edit(activeCell, id, action, value)" />
      <p v-else>{{ cw('comparisonEmpty') }}</p>
    </div>
  </WorkspacePopover>
  <template v-for="cell in legends" :key="cell.id">
    <Teleport v-if="cell.host && cell.items.length" :to="cell.host">
      <div class="cw-comparison-legend" :aria-label="cw('compareSymbols')">
        <WorkspaceComparisonRows :items="cell.items" @edit="(id, action, color) => controller.edit(cell.id, id, action, color)" />
      </div>
    </Teleport>
  </template>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { PlusCircleIcon, PlusIcon, ChevronDownIcon } from '@heroicons/vue/24/outline'
import WorkspacePopover from './WorkspacePopover.vue'
import WorkspaceComparisonRows from './WorkspaceComparisonRows.vue'
import { cw } from '@/modules/chartWorkspace/locale'
import type { WorkspaceComparisons } from '@/modules/chartWorkspace/workspaceComparisons'
import { COMPARISON_MODES, comparisonModeLabel } from '@/modules/chartWorkspace/comparisonSeries'
const props = defineProps<{ controller: WorkspaceComparisons; activeCell: string; disabled?: boolean }>()
const { activeItems, legends, addMode } = props.controller
const emit = defineEmits<{ add: [] }>()
const popover = ref<InstanceType<typeof WorkspacePopover>>()
function add() { popover.value?.close(); emit('add') }
</script>

<style scoped>
.cw-comparisons { flex: 0 0 auto; }
.cw-comparisons :deep(summary) { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 4px 7px; border: 1px solid var(--cw-border); border-radius: 4px; list-style: none; cursor: pointer; white-space: nowrap; }
.cw-comparisons :deep(summary::-webkit-details-marker) { display: none; }
.cw-comparisons :deep(summary:hover) { background: var(--cw-hover); }
.cw-comparisons :deep(summary small) { min-width: 16px; padding: 0 3px; border-radius: 3px; background: var(--cw-hover); text-align: center; font-size: 11px; }
.comparison-chevron { width: 12px; height: 12px; }
.cw-comparison-menu { width: min(440px, calc(100vw - 24px)); padding: 8px; background: var(--cw-panel); color: var(--cw-text); border: 1px solid var(--cw-border); border-radius: 6px; box-shadow: 0 8px 30px #0003; }
.comparison-menu-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 0 3px 6px; }
.comparison-menu-top button { display: inline-flex; align-items: center; gap: 5px; }
.comparison-menu-top select { min-height: 28px; max-width: 140px; padding: 2px 5px; border: 1px solid var(--cw-border); border-radius: 3px; background: var(--cw-panel); color: inherit; font-size: 12px; }
.cw-comparison-menu p { color: var(--cw-muted); font-size: 12px; }
.cw-comparison-menu p { margin: 4px 3px; padding: 5px 0; }
.cw-comparison-menu > :deep(.comparison-rows) { max-height: 300px; overflow: auto; overscroll-behavior: contain; }
.cw-comparison-legend { position: absolute; z-index: 10; right: calc(var(--vela-scale-gutter, 64px) + 8px); bottom: calc(var(--vela-price-pane-bottom, 22px) + 8px); width: min(320px, calc(100% - var(--vela-toolbar-gutter, 0px) - var(--vela-scale-gutter, 64px) - 24px)); max-height: min(135px, 45%); overflow: auto; scrollbar-width: thin; overscroll-behavior: contain; pointer-events: auto; border: 1px solid var(--vela-border); border-radius: 4px; background: color-mix(in srgb, var(--vela-bg) 90%, transparent); }
.cw-comparison-legend:hover { background: var(--vela-bg); }
</style>
