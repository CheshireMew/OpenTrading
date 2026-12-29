<template>
  <section id="settings-fred" class="app-settings-section">
    <div><h2 class="app-section-title">{{ t('settings.fredSource') }}</h2></div>
    <div class="fred-config-content" :aria-busy="!!action">
      <span v-if="action === 'load'" role="status" class="text-sm app-muted">{{ t('settings.loading') }}</span>
      <AppFeedback v-else-if="!config" persistent :message="error" :action-label="t('common.retry')" @action="run('load')" />
      <form v-else class="space-y-3" @submit.prevent="run('save')">
        <div class="flex flex-wrap items-center gap-3">
          <label v-if="!config.managedByEnvironment" class="label" for="fred-api-key">API Key</label>
          <span class="text-sm app-muted">{{ t(config.managedByEnvironment ? 'settings.fredEnvironment' :
            config.configured ? 'settings.fredConfigured' : 'settings.fredFallback') }}</span>
        </div>
        <input v-if="!config.managedByEnvironment" id="fred-api-key" v-model.trim="draft"
          class="fred-input" type="password" autocomplete="new-password" spellcheck="false"
          :disabled="!!action" :placeholder="t(config.configured ? 'settings.fredReplace' : 'settings.apiKeyPlaceholder')"
          @input="resetFeedback" />
        <div class="flex flex-wrap items-center gap-3">
          <button v-if="!config.managedByEnvironment" type="submit" class="app-button-primary app-touch-target px-4 py-2"
            :disabled="!!action || !draft">
            <AppActionLabel :busy="action === 'save'" :idle="t('settings.fredSave')" :pending="t('settings.fredChecking')" />
          </button>
          <button v-if="config.configured" type="button" class="app-button-secondary app-touch-target px-4 py-2"
            :disabled="!!action || !!draft" @click="run('check')">
            <AppActionLabel :busy="action === 'check'" :idle="t('settings.fredCheck')" :pending="t('settings.fredChecking')" />
          </button>
          <button v-if="config.configured && !config.managedByEnvironment" type="button"
            class="app-button-secondary app-touch-target px-4 py-2 text-rose-600 dark:text-rose-300"
            :disabled="!!action || !!draft" @click="run('clear')">{{ t('settings.clearKey') }}</button>
          <AppFeedback :message="message" kind="success" />
        </div>
        <AppFeedback :message="error" />
      </form>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiErrorMessage } from '@/api/request'
import { systemApi } from '@/modules/system/api'
import type { FredConfigResponse } from '@/modules/system/contracts'
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'

type Action = 'load' | 'save' | 'clear' | 'check'
const { t } = useI18n()
const config = ref<FredConfigResponse>()
const draft = ref('')
const action = ref<Action>()
const message = ref('')
const error = ref('')

function resetFeedback() {
  message.value = ''
  error.value = ''
}

async function run(kind: Action) {
  if (action.value || (kind === 'save' && !draft.value)) return
  if (kind === 'clear' && !window.confirm(t('settings.fredClearConfirm'))) return
  resetFeedback()
  action.value = kind
  try {
    if (kind === 'load') {
      config.value = await systemApi.getFredConfig()
    } else if (kind === 'check') {
      config.value = await systemApi.checkFredConfig()
      message.value = t('settings.fredVerified')
    } else {
      config.value = await systemApi.saveFredConfig({ apiKey: kind === 'clear' ? '' : draft.value })
      draft.value = ''
      message.value = t(kind === 'clear' ? 'settings.keyCleared' : 'settings.fredSaved')
    }
  } catch (cause) {
    const fallback = { load: 'loadFailed', check: 'fredCheckFailed', save: 'saveFailed', clear: 'clearFailed' }
    error.value = apiErrorMessage(cause, t(`settings.${fallback[kind]}`))
  } finally {
    action.value = undefined
  }
}

onMounted(() => run('load'))
onDeactivated(() => { draft.value = '' })
onBeforeUnmount(() => { draft.value = '' })
</script>

<style scoped>
/* Keep the following settings stationary until the credential read finishes.
   The loading/status/error states must not mount a writable form. */
.fred-config-content { min-block-size: 8rem; }
@media(max-width:767px) { .fred-config-content { min-block-size: 9rem; } }

.fred-input {
  @apply w-full border bg-white px-3 py-2 text-sm text-stone-900 outline-none focus:border-emerald-700 dark:border-gray-700 dark:bg-gray-900 dark:text-white;
  border-color: var(--ui-border);
}
</style>
