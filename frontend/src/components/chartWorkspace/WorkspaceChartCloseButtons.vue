<template>
  <Teleport v-for="cell in cells" :key="cell.id" :to="cell.host">
    <button type="button" class="cw-chart-close" :data-cell-id="cell.id" :disabled="busy"
      :aria-label="cw('closeChart')" :title="cw('closeChart')" @click.stop="close(cell.id)" @keydown.stop @contextmenu.stop.prevent>
      <XMarkIcon aria-hidden="true" />
    </button>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { cw } from '@/modules/chartWorkspace/locale'

const props = defineProps<{ workspace?: VelaWorkspace; busy: boolean; closeChart: (id: string) => Promise<void> }>()
const emit = defineEmits<{ error: [unknown] }>()
const revision = ref(0)
const cells = computed(() => { revision.value; const all = props.workspace?.cells() ?? []; return all.length > 1 ? all : [] })
let release = () => {}
watch(() => props.workspace, workspace => {
  release()
  if (!workspace) { revision.value++; return }
  const refresh = () => { revision.value++ }
  const host = workspace.context().host
  // Cells activate on capture-phase pointerdown. Stop that earlier at the root
  // so closing a background chart does not change the user's active survivor.
  const pointer = (event: PointerEvent) => {
    if (event.target instanceof Element && event.target.closest('.cw-chart-close')) { event.stopPropagation(); event.preventDefault() }
  }
  host.addEventListener('pointerdown', pointer, true)
  const offs = [workspace.on('cell:created', refresh), workspace.on('cell:destroyed', refresh), workspace.on('layout:changed', refresh)]
  release = () => { offs.forEach(off => off()); host.removeEventListener('pointerdown', pointer, true) }
  refresh()
}, { immediate: true, flush: 'sync' })
async function close(id: string) { try { await props.closeChart(id) } catch (error) { emit('error', error) } }
onBeforeUnmount(() => release())
</script>

<style>
.cw-chart-close{position:absolute;top:5px;right:5px;z-index:12;display:grid;place-items:center;width:32px;height:32px;padding:6px;border:1px solid transparent;border-radius:4px;background:var(--vela-bg);color:var(--vela-fg-muted);cursor:pointer;touch-action:manipulation}
.cw-chart-close svg{width:18px;height:18px;stroke-width:1.5}
.cw-chart-close:hover{background:var(--vela-hover-strong);color:var(--vela-fg)}
.cw-chart-close:focus-visible{outline:2px solid var(--vela-focus);outline-offset:-2px}
.cw-chart-close:disabled{opacity:.5;cursor:default}
@media(pointer:coarse){.cw-chart-close{width:40px;height:40px}}
</style>
