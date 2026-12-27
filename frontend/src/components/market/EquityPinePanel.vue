<template>
  <section class="es-pine">
    <div class="es-controls">
      <CodeBracketIcon class="es-code-icon" />
      <select :value="pine.selected" :aria-label="t('screen.pine.script')" @change="choose">
        <option value="example">{{ t('screen.pine.example') }}</option>
        <option value="">{{ t('screen.pine.custom') }}</option>
        <optgroup v-if="pine.choices.length" :label="t('screen.pine.library')">
          <option v-for="script in pine.choices" :key="script.id" :value="script.id">{{ script.name }}</option>
        </optgroup>
      </select>
      <button type="button" class="es-text" :aria-expanded="expanded" @click="expanded = !expanded">
        {{ t(expanded ? 'screen.pine.hide' : 'screen.pine.edit') }}
      </button>
      <span class="es-hint">{{ t('screen.pine.scope', { count }) }}</span>
      <button v-if="pine.running" type="button" class="eq-control es-run" @click="pine.reset"><StopIcon />{{ t('screen.pine.stop') }}</button>
      <button v-else type="button" class="es-primary es-run" :disabled="pending || !count || !pine.source.trim()" @click="start">
        <PlayIcon />{{ t(pending ? 'screen.pine.waiting' : 'screen.pine.run') }}
      </button>
    </div>
    <div v-if="expanded" class="es-editor">
      <textarea ref="editor" :value="pine.source" :aria-label="t('screen.pine.code')" spellcheck="false"
                autocorrect="off" autocapitalize="off" @input="update" @keydown.ctrl.enter.prevent="start" />
      <p class="es-hint">{{ t('screen.pine.help') }}</p>
    </div>
    <p v-if="pine.documentError" class="es-negative">{{ t('screen.pine.documentError') }}</p>
    <p v-if="pine.error" class="es-negative" role="alert">{{ pine.error }}</p>
    <div v-if="pine.running" class="es-progress" role="status">
      <progress :max="count || 1" :value="pine.results.size + pine.errors.size" />
      {{ pine.results.size + pine.errors.size }} / {{ count }}
    </div>
    <div v-if="pine.finished" class="es-controls es-pine-results">
      <template v-if="pine.outputs.length">
        <select v-model="pine.output" :aria-label="t('screen.pine.output')">
          <option v-for="key in pine.outputs" :key="key" :value="key">{{ outputName(key) }}</option>
        </select>
        <select v-model="pine.operator" :aria-label="t('screen.operator')">
          <option v-for="op in operators" :key="op" :value="op">{{ op }}</option>
        </select>
        <input v-model.number="pine.threshold" type="number" step="any" required :aria-label="t('screen.threshold')" />
        <label class="es-check"><input v-model="pine.onlyHits" type="checkbox" />{{ t('screen.pine.only') }}</label>
        <strong>{{ t('screen.pine.hits', { count: pine.hits, total: count }) }}</strong>
        <span v-if="pine.missing" class="es-hint">{{ t('screen.pine.missing', { count: pine.missing }) }}</span>
      </template>
      <button v-if="pine.errors.size" type="button" class="es-text" @click="pine.onlyHits = false">{{ t('screen.pine.errors', { count: pine.errors.size }) }}</button>
      <button type="button" class="es-text" @click="pine.reset">{{ t('screen.pine.clear') }}</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { nextTick, ref, type UnwrapNestedRefs } from 'vue'
import { useI18n } from 'vue-i18n'
import { CodeBracketIcon, PlayIcon, StopIcon } from '@heroicons/vue/24/outline'
import { operators } from '@/modules/market/equityScreen'
import type { useEquityPine } from '@/modules/market/useEquityPine'

const props = defineProps<{
  pine: UnwrapNestedRefs<ReturnType<typeof useEquityPine>>
  count: number
  pending: boolean
}>()
const { t } = useI18n()
const editor = ref<HTMLTextAreaElement>()
const expanded = ref(!props.pine.selected)
function outputName(key: string) {
  if (key.startsWith('plot:')) return key.slice(5)
  if (key.startsWith('alert:')) return t('screen.pine.alert') + ' · ' + key.slice(6)
  return t('screen.pine.' + key)
}
function choose(event: Event) {
  const id = (event.target as HTMLSelectElement).value
  props.pine.pick(id)
  if (!id) { expanded.value = true; nextTick(() => editor.value?.focus()) }
}
function update(event: Event) {
  props.pine.selected = ''
  props.pine.source = (event.target as HTMLTextAreaElement).value
}
function start() {
  if (props.pending) return
  void props.pine.run()
}
</script>
