<template>
  <button v-if="compact && visible" class="cw-sidebar-backdrop" type="button" :aria-label="cw('close')" @click="emit('close')" />
  <aside v-show="visible" ref="sidebarHost" class="cw-sidebar" :class="{ 'cw-sidebar-drawer': compact, 'cw-sidebar-initializing': initializing }" :style="{ width: width + 'px' }" :inert="initializing"
    tabindex="-1" :role="compact ? 'dialog' : undefined" :aria-modal="compact ? true : undefined" :aria-label="cw('sidebar')">
    <slot />
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useModalDialog } from '@/composables/useModalDialog'
import { cw } from '@/modules/chartWorkspace/locale'

const props = defineProps<{
  visible: boolean; compact: boolean; width: number; initializing?: boolean
}>()
const emit = defineEmits<{ close: [] }>()
const { dialogRef: sidebarHost } = useModalDialog(computed(() => props.compact && props.visible), () => emit('close'))
</script>

<style>
.cw-sidebar { display: flex; flex: 0 0 auto; flex-direction: column; min-width: 320px; max-width: 520px; min-height: 0; background: var(--ui-panel); color: var(--ui-text); outline: none; }
.cw-sidebar-initializing { visibility: hidden; }
.cw-sidebar-backdrop { position: absolute; inset: 0; z-index: 29; border: 0; border-radius: 0; background: #0005; }
.cw-sidebar-drawer { position: absolute; inset-block: 0; right: 0; z-index: 30; min-width: 0; max-width: calc(100% - 32px); box-shadow: -8px 0 24px #0003; }
</style>
