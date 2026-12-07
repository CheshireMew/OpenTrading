<template>
  <button type="button" class="app-button-secondary inline-flex items-center justify-center gap-2" @click="openDialog">
    <BookmarkSquareIcon class="h-4 w-4" />
    {{ t('research.addToResearch') }}
  </button>

  <Teleport to="body">
    <div v-if="open" class="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/55 p-3 backdrop-blur-sm" @click.self="closeDialog">
      <section ref="dialogRef" role="dialog" aria-modal="true" aria-labelledby="add-research-title" tabindex="-1" class="research-add-dialog w-full max-w-xl border border-[var(--ui-borderStrong)] bg-[var(--ui-panel)] p-5 shadow-2xl outline-none dark:border-slate-700 dark:bg-slate-800 sm:p-6">
        <div class="flex shrink-0 items-start justify-between gap-4">
          <div>
            <h2 id="add-research-title" class="text-xl font-semibold text-stone-950 dark:text-white">{{ t('research.addSymbolTitle', { symbol: displayName || symbol }) }}</h2>
          </div>
          <button type="button" class="p-2 app-muted" :aria-label="t('common.close')" @click="closeDialog"><XMarkIcon class="h-5 w-5" /></button>
        </div>

        <div class="research-add-body">
          <form class="space-y-4" @submit.prevent="submit">
            <template v-if="loading || activeLists.length">
              <label class="block space-y-1">
                <span class="label">{{ t('research.watchlists') }}</span>
                <select v-model="watchlistId" class="app-control w-full" :disabled="loading">
                  <option v-if="loading" :value="watchlistId">{{ t('research.loading') }}</option>
                  <template v-else><option v-for="list in activeLists" :key="list.id" :value="list.id">{{ list.name }}</option></template>
                </select>
              </label>
            </template>
            <template v-else>
              <p class="text-sm app-muted">{{ t('research.createListBeforeAdding') }}</p>
              <input v-model.trim="newListName" class="app-control w-full" :placeholder="t('research.watchlistName')" maxlength="160" />
            </template>
            <label class="block space-y-1">
              <span class="label">{{ t('research.initialThesis') }}</span>
              <textarea v-model.trim="thesis" class="app-control min-h-28 w-full" maxlength="20000" />
            </label>
            <label class="block space-y-1">
              <span class="label">{{ t('research.tags') }}</span>
              <input v-model.trim="tags" class="app-control w-full" :placeholder="t('research.tagsPlaceholder')" />
            </label>
            <AppFeedback :message="error" />
            <div class="flex justify-end gap-2">
              <button type="button" class="app-button-secondary" @click="closeDialog">{{ t('research.cancel') }}</button>
              <button type="submit" class="app-button-primary" :disabled="loading || saving || (!watchlistId && !newListName)"><AppActionLabel :busy="saving" :idle="t('research.add')" :pending="t('research.saving')" /></button>
            </div>
          </form>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { BookmarkSquareIcon, XMarkIcon } from '@heroicons/vue/24/outline'
import { apiErrorMessage } from '@/api/request'
import { useModalDialog } from '@/composables/useModalDialog'
import { researchApi } from '@/modules/research'
import type { ResearchWatchItemCreateCommand, ResearchWatchItemResponse, ResearchWorkbenchResponse } from '@/modules/research/contracts'
import { readPreferences, rememberPreferences } from '@/composables/rememberPreferences'

const props = withDefaults(defineProps<{
  symbol: string
  assetClass?: 'crypto' | 'index' | 'cash' | 'web3'
  displayName?: string
  sourceContext?: ResearchWatchItemCreateCommand['sourceContext']
}>(), {
  assetClass: 'crypto',
  displayName: '',
  sourceContext: () => ({}),
})

const emit = defineEmits<{ added: [symbol: string, item: ResearchWatchItemResponse] }>()
const { t } = useI18n()
const open = ref(false)
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const data = ref<ResearchWorkbenchResponse>({ watchlists: [], items: [], notes: [], alerts: [], events: [], unacknowledgedEventCount: 0 })
const watchlistId = ref('')
rememberPreferences('add-to-research', { watchlistId })
const newListName = ref('')
const thesis = ref('')
const tags = ref('')
const { dialogRef } = useModalDialog(open, closeDialog)
const activeLists = computed(() => (data.value.watchlists || []).filter((list) => !list.archivedAt))

const openDialog = async () => {
  const previous = readPreferences('add-to-research').watchlistId
  if (typeof previous === 'string') watchlistId.value = previous
  open.value = true
  loading.value = true
  error.value = ''
  try {
    data.value = await researchApi.getWorkbench(20, 20)
    if (!activeLists.value.some(list => list.id === watchlistId.value)) watchlistId.value = activeLists.value[0]?.id || ''
  } catch (cause) {
    error.value = apiErrorMessage(cause, t('research.loadFailed'))
  } finally {
    loading.value = false
  }
}

function closeDialog() {
  open.value = false
  error.value = ''
}

const submit = async () => {
  saving.value = true
  error.value = ''
  try {
    let targetListId = watchlistId.value
    if (!targetListId) {
      const list = await researchApi.createWatchlist({ name: newListName.value, description: '' })
      targetListId = list.id
    }
    const item = await researchApi.createItem({
      watchlistId: targetListId,
      symbol: props.symbol,
      assetClass: props.assetClass,
      displayName: props.displayName,
      thesis: thesis.value,
      tags: tags.value.split(/[,，]/).map((value) => value.trim()).filter(Boolean),
      sourceContext: props.sourceContext,
    })
    watchlistId.value = targetListId
    emit('added', item.symbol, item)
    closeDialog()
  } catch (cause) {
    error.value = apiErrorMessage(cause, t('research.addFailed'))
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.research-add-dialog { display: flex; flex-direction: column; height: auto; max-height: min(560px, calc(100dvh - 24px)); overflow: hidden; }
.research-add-body { flex: 1; min-height: 0; margin-top: 24px; overflow: auto; scrollbar-gutter: stable; overscroll-behavior: contain; }
</style>
