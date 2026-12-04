<template>
    <section class="cw-study-template-menu" :aria-label="cw('indicatorTemplates')" :aria-busy="busy">
      <button type="button" class="cw-template-save app-button-secondary" :disabled="busy || !workspace" @click="save"><IconPlus :size="17" aria-hidden="true" />{{ cw('saveIndicatorTemplate') }}</button>
      <div v-for="item in filtered" :key="item.id" class="cw-study-template-row">
        <button type="button" :disabled="busy || !workspace" @click="apply(item)">{{ item.name }}</button>
        <button type="button" class="cw-template-remove" :disabled="busy" :aria-label="cw('removeIndicatorTemplate',{name:item.name})" @click="remove(item)"><IconX :size="15" /></button>
      </div>
      <p v-if="!filtered.length">{{ cw(templates.length ? 'noIndicatorsFound' : 'noIndicatorTemplates') }}</p>
    </section>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import IconX from '@tabler/icons-vue/icons/IconX'
import IconPlus from '@tabler/icons-vue/icons/IconPlus'
import { applyIndicatorTemplate, readIndicatorTemplates, removeIndicatorTemplate, saveIndicatorTemplate, type IndicatorTemplate } from '@/modules/chartWorkspace/indicatorTemplates'
import { cw } from '@/modules/chartWorkspace/locale'
const props = defineProps<{ workspace?: VelaWorkspace; query?: string; requestName: (title: string, value: string) => Promise<string | null>; confirm: (name: string, replace?: boolean) => Promise<boolean | undefined> }>()
const emit = defineEmits<{ error: [cause: unknown]; changed: []; applied: [] }>()
const templates = shallowRef<IndicatorTemplate[]>([]), busy = ref(false)
const filtered = computed(() => templates.value.filter(item => item.name.toLocaleLowerCase().includes((props.query ?? '').trim().toLocaleLowerCase())))
let abort: AbortController | undefined, disposed = false
function refresh() { try { templates.value = readIndicatorTemplates() } catch (cause) { emit('error', cause) } }
async function save() {
  const cell = props.workspace?.active
  if (!cell || busy.value) return
  busy.value = true
  try {
    const name = await props.requestName(cw('saveIndicatorTemplate'), cw('newIndicatorTemplate'))
    if (!name || disposed) return
    if (templates.value.some(item => item.name === name.trim()) && !await props.confirm(name, true)) return
    await saveIndicatorTemplate(name, cell); refresh()
  } catch (cause) { emit('error', cause) } finally { busy.value = false }
}
async function remove(item: IndicatorTemplate) {
  if (busy.value) return
  busy.value = true
  try { if (await props.confirm(item.name) && !disposed) { await removeIndicatorTemplate(item.id); refresh() } }
  catch (cause) { emit('error', cause) } finally { busy.value = false }
}
async function apply(item: IndicatorTemplate) {
  if (busy.value || !props.workspace) return
  busy.value = true; abort = new AbortController()
  try {
    await applyIndicatorTemplate(props.workspace.active, item, { signal: abort.signal, changed: () => emit('changed'), failed: cause => emit('error', cause) })
    emit('applied')
  } catch (cause) { if (!disposed) emit('error', cause) } finally { busy.value = false; abort = undefined }
}
onMounted(() => { refresh(); window.addEventListener('storage', refresh); window.addEventListener('opentrading:indicator-templates', refresh) })
onBeforeUnmount(() => { disposed = true; abort?.abort(); window.removeEventListener('storage', refresh); window.removeEventListener('opentrading:indicator-templates', refresh) })
</script>
<style scoped>
.cw-study-template-menu{display:grid;align-content:start;gap:8px;min-width:0;padding:12px 4px;color:var(--ui-text)}.cw-study-template-row{display:flex;min-width:0;border-bottom:1px solid var(--ui-border)}.cw-study-template-row>button:first-child{flex:1;min-width:0;overflow-wrap:anywhere;text-align:left;padding:10px 8px}.cw-study-template-row:hover{background:var(--ui-hover)}.cw-template-remove{flex:0 0 34px;display:grid;place-items:center;color:var(--ui-muted)}.cw-template-remove:hover{color:var(--ui-negativeInk)}.cw-template-save{display:flex;align-items:center;gap:7px;justify-self:start;margin-bottom:8px}.cw-study-template-menu p{margin:0;padding:24px 12px;color:var(--ui-muted);font-size:13px;text-align:center}button:disabled{opacity:.5}
</style>
