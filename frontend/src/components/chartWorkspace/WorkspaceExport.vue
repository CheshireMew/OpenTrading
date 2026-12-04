<template>
  <button type="button" class="cw-copy-chart" :disabled="!workspace || busy" :aria-label="cw('copyChartImage')" :title="cw(copied ? 'chartImageCopied' : 'copyChartImage')" :aria-busy="busy" @click="copy">
    <IconCheck v-if="copied" class="cw-icon" aria-hidden="true" /><IconCopy v-else class="cw-icon" aria-hidden="true" />
    <span class="sr-only" role="status">{{ copied ? cw('chartImageCopied') : '' }}</span>
  </button>
</template>
<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import IconCopy from '@tabler/icons-vue/icons/IconCopy'
import IconCheck from '@tabler/icons-vue/icons/IconCheck'
import { cw } from '@/modules/chartWorkspace/locale'
import { copyChartImage } from '@/modules/chartWorkspace/chartExport'
const props = defineProps<{ workspace?: VelaWorkspace }>()
const emit = defineEmits<{ error: [error: unknown] }>()
const busy = ref(false), copied = ref(false)
let feedback: ReturnType<typeof setTimeout> | undefined
async function copy() {
  if (!props.workspace || busy.value) return
  clearTimeout(feedback); copied.value = false; busy.value = true
  try {
    await copyChartImage(props.workspace)
    copied.value = true; feedback = setTimeout(() => { copied.value = false }, 2000)
  } catch (cause) { emit('error', cause) } finally { busy.value = false }
}
onBeforeUnmount(() => clearTimeout(feedback))
</script>
<style scoped>
.cw-copy-chart{display:inline-grid;place-items:center;flex:0 0 30px;min-width:30px;padding:5px!important}.cw-copy-chart[aria-busy=true]{opacity:.55}
</style>
