<template>
  <section id="settings-binance" class="app-settings-section">
    <div><h2 class="app-section-title">{{ $t('settings.binanceAccount') }}</h2></div>
    <div>
      <AppFeedback :persistent="!config" :message="error" :action-label="!config ? $t('common.retry') : undefined" @action="load" />
      <div class="mb-5 flex flex-wrap items-center justify-between gap-3">
        <p class="text-sm text-[var(--ui-muted)]">{{ $t('settings.binanceLocalHint') }}</p>
        <span class="text-sm" :class="config?.readOnly ? 'text-emerald-600 dark:text-emerald-400' : 'text-[var(--ui-muted)]'" role="status">
          {{ loading ? $t('settings.loading') : !config ? '—' : config.readOnly ? $t('settings.binanceReadOnly') : config?.configured ? $t('settings.binanceUnchecked') : $t('settings.apiKeyUnset') }}
        </span>
      </div>
      <form :inert="!config || loading" autocomplete="off" @submit.prevent="save">
        <div class="grid gap-5 md:grid-cols-2">
          <label class="space-y-2"><span class="label">API Key</span>
            <input v-model.trim="keyDraft" class="binance-account-input" type="password" autocomplete="off" name="binance-api-key" :disabled="busy || loading || !config"
              :placeholder="config?.apiKeyPreview || $t('settings.apiKeyPlaceholder')" />
          </label>
          <label class="space-y-2"><span class="label">Secret Key</span>
            <input v-model.trim="secretDraft" class="binance-account-input" type="password" autocomplete="new-password" name="binance-api-secret" :disabled="busy || loading || !config"
              :placeholder="config?.apiSecretSet ? $t('settings.binanceKeepSecret') : $t('settings.binanceSecretPlaceholder')" />
          </label>
        </div>
        <fieldset class="mt-5 flex flex-wrap gap-5" :disabled="busy || loading || !config">
          <legend class="sr-only">{{ $t('settings.binanceMarkets') }}</legend>
          <label v-for="market in marketOptions" :key="market.id" class="flex items-center gap-2 text-sm">
            <input v-model="markets" type="checkbox" :value="market.id" />{{ $t(market.label) }}
          </label>
        </fieldset>
        <label class="mt-5 block max-w-xs space-y-2">
          <span class="label">{{ $t('settings.binanceHistoryRange') }}</span>
          <select v-model.number="historyDays" class="binance-account-input" :disabled="busy || loading || !config" name="binance-history-days">
            <option v-for="days in [7, 30, 90]" :key="days" :value="days">{{ $t('chartWorkspace.myTradesDays', { days }) }}</option>
          </select>
        </label>
        <div class="settings-save-bar mt-6 flex flex-wrap items-center gap-3 border-t border-[var(--ui-border)] py-4">
          <button type="submit" class="app-button-primary app-touch-target px-4 py-2" :disabled="busy || loading || !canSave">
            <AppActionLabel :busy="busy && action === 'save'" :idle="$t('settings.binanceSaveCheck')" :pending="$t('settings.binanceChecking')" />
          </button>
          <button type="button" class="app-button-secondary app-touch-target px-4 py-2" :disabled="busy || !config?.configured" @click="check">
            <AppActionLabel :busy="busy && action === 'check'" :idle="$t('settings.binanceCheck')" :pending="$t('settings.binanceChecking')" />
          </button>
          <button v-if="config?.configured" type="button" class="app-button-secondary app-touch-target px-4 py-2 text-rose-600 dark:text-rose-300" :disabled="busy" @click="clear">{{ $t('settings.clearKey') }}</button>
          <AppFeedback :message="message" kind="success" />
        </div>
      </form>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { systemApi } from '@/modules/system/api'
import type { BinanceAccountConfigResponse } from '@/modules/system/contracts'
import { apiErrorMessage } from '@/api/request'
import AppFeedback from '@/components/AppFeedback.vue'
import AppActionLabel from '@/components/AppActionLabel.vue'

const { t } = useI18n(), config = ref<BinanceAccountConfigResponse>()
const keyDraft = ref(''), secretDraft = ref(''), markets = ref<('spot' | 'usdm' | 'coinm')[]>(['spot', 'usdm'])
const historyDays = ref<7 | 30 | 90>(30)
const loading = ref(true), busy = ref(false), action = ref(''), error = ref(''), message = ref('')
const marketOptions = [{ id: 'spot', label: 'settings.binanceSpot' }, { id: 'usdm', label: 'settings.binanceUsdm' }, { id: 'coinm', label: 'settings.binanceCoinm' }] as const
const canSave = computed(() => !!config.value && !loading.value && markets.value.length > 0 && (keyDraft.value && secretDraft.value || config.value?.configured && !keyDraft.value && !secretDraft.value))
function eraseDrafts() { keyDraft.value = ''; secretDraft.value = '' }
function apply(value: BinanceAccountConfigResponse) {
  config.value = value; markets.value = [...(value.markets ?? ['spot', 'usdm'])]; eraseDrafts()
  historyDays.value = value.historyDays ?? 30
  window.dispatchEvent(new Event('opentrading:binance-account-changed'))
}
async function load() {
  loading.value = true; error.value = ''
  try { config.value = await systemApi.getBinanceAccount(); markets.value = [...(config.value.markets ?? ['spot', 'usdm'])]; historyDays.value = config.value.historyDays ?? 30 }
  catch (cause) { error.value = apiErrorMessage(cause, t('settings.loadFailed')) }
  finally { loading.value = false }
}
async function perform(kind: string, operation: () => Promise<BinanceAccountConfigResponse>) {
  if (!config.value || loading.value || busy.value) return
  busy.value = true; action.value = kind; error.value = ''; message.value = ''
  try { apply(await operation()); message.value = t(kind === 'clear' ? 'settings.keyCleared' : 'settings.saved') }
  catch (cause) {
    error.value = apiErrorMessage(cause, t('settings.saveFailed'))
    if (kind === 'check' && config.value) {
      config.value = { ...config.value, readOnly: false }
      window.dispatchEvent(new Event('opentrading:binance-account-changed'))
    }
  }
  finally { busy.value = false }
}
function save() {
  if (!canSave.value || busy.value) return
  return perform('save', () => systemApi.saveBinanceAccount({ apiKey: keyDraft.value || null, apiSecret: secretDraft.value || null, markets: [...markets.value], historyDays: historyDays.value }))
}
function check() { return perform('check', () => systemApi.checkBinanceAccount()) }
function clear() {
  const savedMarkets = config.value?.markets?.length ? [...config.value.markets] : ['spot', 'usdm'] as const
  return perform('clear', () => systemApi.saveBinanceAccount({ apiKey: '', apiSecret: '', markets: [...savedMarkets] }))
}
onMounted(load)
onDeactivated(eraseDrafts)
onBeforeUnmount(eraseDrafts)
</script>

<style scoped>
.binance-account-input { @apply w-full border bg-white px-3 py-2 text-sm font-semibold text-stone-900 outline-none transition focus:border-emerald-700 disabled:cursor-not-allowed disabled:bg-stone-100 disabled:text-stone-500 dark:border-gray-700 dark:bg-gray-900 dark:text-white; border-color:var(--ui-border); }
</style>
