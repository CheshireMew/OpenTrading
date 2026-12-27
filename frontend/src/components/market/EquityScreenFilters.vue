<template>
  <div class="es-conditions">
    <div class="es-controls">
      <select v-model="selection.type" :aria-label="t('equities.assetType')">
        <option value="all">{{ t('equities.allAssets') }}</option>
        <option value="stock">{{ t('equities.stock') }}</option>
        <option value="etf">{{ t('equities.etf') }}</option>
      </select>
      <select v-model="selection.trend" :aria-label="t('screen.cols.trend')">
        <option value="all">{{ t('screen.allTrends') }}</option>
        <option v-for="key in trends" :key="key" :value="key">{{ t('screen.trends.' + key) }}</option>
      </select>
      <div v-for="(rule, index) in selection.rules" :key="index" class="es-chip">
        <button type="button" :title="t('screen.edit')" @click="edit(index)">
          {{ t('screen.cols.' + rule.metric) }} {{ sign(rule.operator) }} {{ rule.value }}
        </button>
        <button type="button" :aria-label="t('screen.remove', { label: t('screen.cols.' + rule.metric) })" @click="remove(index)"><XMarkIcon /></button>
      </div>
      <button type="button" class="eq-control es-add" :aria-expanded="editing !== null" @click="edit(-1)">
        <PlusIcon />{{ t('screen.add') }}
      </button>
      <button v-if="modified" type="button" class="es-text" @click="clear">{{ t('equities.reset') }}</button>
      <div class="es-preset-controls">
        <select v-model="selected" :aria-label="t('screen.schemes')" @change="apply">
          <option value="">{{ t('screen.schemes') }}</option>
          <optgroup :label="t('screen.examples')">
            <option v-for="(_, key) in examples" :key="key" :value="key">{{ t('screen.presets.' + key) }}</option>
          </optgroup>
          <optgroup v-if="saved.length" :label="t('screen.saved')">
            <option v-for="(scheme, i) in saved" :key="scheme.name" :value="'saved-' + i">{{ scheme.name }}</option>
          </optgroup>
        </select>
        <button type="button" class="eq-control" :aria-expanded="saving" @click="openSave"><BookmarkIcon />{{ t('screen.save') }}</button>
        <button v-if="savedIndex >= 0" type="button" class="es-text" @click="forget">{{ t('screen.forget') }}</button>
      </div>
    </div>
    <form v-if="editing !== null" class="es-inline-editor" @submit.prevent="commit">
      <select ref="fieldInput" v-model="metric" :aria-label="t('screen.metric')">
        <optgroup v-for="(group, name) in { overview: technical, financial }" :key="name" :label="t('screen.views.' + name)">
          <option v-for="key in group" :key="key" :value="key">{{ t('screen.cols.' + key) }}</option>
        </optgroup>
      </select>
      <select v-model="operator" :aria-label="t('screen.operator')">
        <option v-for="op in operators" :key="op" :value="op">{{ sign(op) }}</option>
      </select>
      <input v-model.number="threshold" type="number" step="any" required :aria-label="t('screen.threshold')" />
      <button type="submit" class="es-primary">{{ t('screen.apply') }}</button>
      <button type="button" class="es-text" @click="editing = null">{{ t('screen.cancel') }}</button>
      <span class="es-hint">{{ t('screen.tips.' + metric) }}</span>
    </form>
    <form v-if="saving" class="es-inline-editor" @submit.prevent="save">
      <input ref="nameInput" v-model.trim="name" required maxlength="48" :placeholder="t('screen.name')" :aria-label="t('screen.name')" />
      <button type="submit" class="es-primary" :disabled="!name">{{ t('screen.save') }}</button>
      <button type="button" class="es-text" @click="saving = false">{{ t('screen.cancel') }}</button>
      <span class="es-hint">{{ t('screen.local') }}</span>
      <span v-if="saveError" role="alert" class="es-negative">{{ saveError }}</span>
    </form>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { BookmarkIcon, PlusIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { useI18n } from 'vue-i18n'
import { getLocalStorage } from '@/utils/storage'
import {
  defaultSelection, financial, operators, technical, trends, validSelection,
  type Metric, type Operator, type ScreenSelection,
} from '@/modules/market/equityScreen'

const { t } = useI18n()
const selection = defineModel<ScreenSelection>({ required: true })
const examples: Record<string, Partial<ScreenSelection>> = {
  activity: { rules: [{ metric: 'rvol', operator: '>=', value: 2 }, { metric: 'atr_pct', operator: '>=', value: 0.3 }] },
  uptrend: { trend: 'bull', rules: [{ metric: 'vs20', operator: '>', value: 0 }] },
  balance: { type: 'stock', rules: [{ metric: 'liabilities_pct', operator: '<=', value: 50 }, { metric: 'roe', operator: '>=', value: 10 }] },
}
const selected = ref('')
const metric = ref<Metric>('rvol'), operator = ref<Operator>('>='), threshold = ref<number | ''>(2)
const fieldInput = ref<HTMLSelectElement>(), nameInput = ref<HTMLInputElement>()
const editing = ref<number | null>(null), saving = ref(false)
const name = ref(''), saveError = ref('')
const modified = computed(() => selection.value.rules.length || selection.value.type !== 'all' || selection.value.trend !== 'all')
const sign = (op: Operator) => op === '>=' ? '≥' : op === '<=' ? '≤' : op
const storageKey = 'opentrading:preferences:equity-schemes'
type Scheme = { name: string; selection: ScreenSelection }
function read(): Scheme[] {
  try {
    const stored = JSON.parse(getLocalStorage()?.getItem(storageKey) ?? '[]')
    return Array.isArray(stored) ? stored.filter(item => typeof item?.name === 'string' && validSelection(item.selection)) : []
  } catch { return [] }
}
const saved = ref<Scheme[]>(read())
const savedIndex = computed(() => selected.value.startsWith('saved-') ? Number(selected.value.slice(6)) : -1)
function copy<T>(data: T): T { return JSON.parse(JSON.stringify(data)) }
function clear() {
  editing.value = null
  selected.value = ''
  selection.value = { ...defaultSelection(), frame: selection.value.frame, source: selection.value.source }
}
function edit(index: number) {
  saving.value = false
  const rule = selection.value.rules[index]
  metric.value = rule?.metric ?? (selection.value.rules.some(item => item.metric === 'rvol') ? 'atr_pct' : 'rvol')
  operator.value = rule?.operator ?? '>='
  threshold.value = rule?.value ?? (metric.value === 'rvol' ? 2 : 0.3)
  editing.value = index
  nextTick(() => fieldInput.value?.focus())
}
function remove(index: number) {
  editing.value = null
  selection.value.rules.splice(index, 1)
}
function commit() {
  if (editing.value == null || !Number.isFinite(threshold.value)) return
  const rule = { metric: metric.value, operator: operator.value, value: Number(threshold.value) }
  if (editing.value === -1) selection.value.rules.push(rule)
  else selection.value.rules.splice(editing.value, 1, rule)
  editing.value = null
}
function apply() {
  editing.value = null
  saving.value = false
  if (!selected.value) return clear()
  if (savedIndex.value >= 0) selection.value = copy(saved.value[savedIndex.value].selection)
  else selection.value = { ...defaultSelection(), frame: selection.value.frame, source: selection.value.source, ...copy(examples[selected.value]) }
}
function openSave() {
  name.value = ''
  saveError.value = ''
  editing.value = null
  saving.value = !saving.value
  if (saving.value) nextTick(() => nameInput.value?.focus())
}
function persist(next: Scheme[]) {
  try {
    const storage = getLocalStorage()
    if (!storage) throw Error()
    storage.setItem(storageKey, JSON.stringify(next))
    saved.value = next
    return true
  } catch {
    saving.value = true
    saveError.value = t('screen.saveError')
    return false
  }
}
function save() {
  if (!name.value) return
  if (saved.value.some(item => item.name === name.value)) { saveError.value = t('screen.duplicate'); return }
  if (persist([...saved.value, { name: name.value, selection: copy(selection.value) }])) {
    selected.value = 'saved-' + (saved.value.length - 1)
    saving.value = false
  }
}
function forget() {
  if (persist(saved.value.filter((_, i) => i !== savedIndex.value))) selected.value = ''
}
watch(selection, s => {
  const expected = savedIndex.value >= 0 ? saved.value[savedIndex.value]?.selection : examples[selected.value]
  if (expected && Object.entries(expected).some(([key, value]) => JSON.stringify(s[key as keyof ScreenSelection]) !== JSON.stringify(value))) selected.value = ''
}, { deep: true })
</script>
