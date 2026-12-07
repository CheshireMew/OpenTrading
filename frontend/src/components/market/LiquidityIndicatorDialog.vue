<template>
  <Teleport to="body">
    <div class="workspace-dialog-backdrop liquidity-detail-backdrop" @click.self="emit('close')">
      <section ref="dialogRef" class="workspace-dialog liquidity-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="liquidity-detail-title" tabindex="-1">
        <header class="liquidity-detail-header">
          <div><h2 id="liquidity-detail-title">{{ backendText(indicator.name) }}</h2><p class="app-muted">{{ backendText(indicator.group_label) }}</p></div>
          <button ref="closeButton" type="button" class="app-icon-button" :aria-label="t('workspaceViews.close')" :title="t('workspaceViews.close')" @click="emit('close')"><XMarkIcon aria-hidden="true" /></button>
        </header>
        <div class="liquidity-detail-content" :aria-busy="loading">
          <p class="liquidity-detail-description app-muted">{{ backendText(indicator.description) }}</p>
          <dl class="liquidity-detail-metrics">
            <div class="liquidity-detail-value"><dt>{{ t('signalLab.value') }}</dt><dd>{{ n(current.current_value) }} <small>{{ backendText(current.unit) }}</small></dd></div>
            <div><dt>{{ t('signalLab.pressureScore') }}</dt><dd>{{ n(component?.score, 0) }}</dd></div>
            <div><dt>{{ t('signalLab.pressureZ') }}</dt><dd>{{ signed(component?.z_score) }}</dd></div>
            <div><dt>{{ t('signalLab.percentile') }}</dt><dd>{{ pct(component?.percentile) }}</dd></div>
            <div><dt>{{ t('signalLab.weight') }}</dt><dd>{{ indicator.is_scored ? pct(component?.effective_weight) : t('signalLab.observationOnly') }}</dd></div>
            <div><dt>{{ t('signalLab.contribution') }}</dt><dd>{{ signed(component?.contribution, 3) }}</dd></div>
          </dl>
          <div class="liquidity-detail-toolbar">
            <div class="liquidity-detail-periods" role="group" :aria-label="t('signalLab.historyRange')"><button v-for="period in periods" :key="period" type="button" :aria-pressed="days === period" @click="days = period">{{ t(`signalLab.range${period}`) }}</button></div>
            <time v-if="current.last_updated" class="app-muted">{{ t('signalLab.lastObserved', { date: formatDate(current.last_updated) }) }}<template v-if="current.data_lag_days !== null"> · {{ t('signalLab.lagDays', { count: current.data_lag_days }) }}</template></time>
          </div>
          <AppFeedback :message="error" :action-label="t('common.retry')" @action="reload" />
          <div class="liquidity-detail-chart">
            <IndicatorChart v-if="chartIndicator && chartIndicator.history.length >= 2" :key="`${indicator.indicator_id}:${historyDays}`" :preference-key="`liquidity-indicator:${indicator.indicator_id}:${historyDays}`" :indicator="chartIndicator" height="liquidity-detail-plot" />
            <AppLoadingState v-else-if="loading" :label="t('signalLab.historyLoading')" :rows="4" />
            <p v-else-if="!error" class="liquidity-detail-empty app-muted">{{ t('marketSignals.collectingHistory', { count: history?.history.length ?? 0 }) }}</p>
          </div>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { XMarkIcon } from '@heroicons/vue/24/outline'
import IndicatorChart from '@/components/IndicatorChart.vue'
import AppLoadingState from '@/components/AppLoadingState.vue'
import { useModalDialog } from '@/composables/useModalDialog'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { useDateTime } from '@/composables/useDateTime'
import { backendText } from '@/i18n/backendText'
import type { SignalLabIndicator, SignalLabPressureComponent } from '@/modules/market/contracts'
import { useSignalResource } from '@/modules/market/signalLab'

const props = defineProps<{
  indicator: SignalLabIndicator
  component?: SignalLabPressureComponent
  initialDays: number
  loadHistory: (id: string, days: number, signal: AbortSignal) => Promise<SignalLabIndicator>
}>()
const emit = defineEmits<{ close: [] }>()
const { t, locale } = useI18n()
const { formatDate } = useDateTime()
const periods = [180, 365, 1095, 1825]
const days = ref(props.initialDays)
const historyDays = ref(props.initialDays)
rememberPreferences('liquidity-indicator:' + props.indicator.indicator_id, { days }, { days: value => periods.includes(value) })
const closeButton = ref<HTMLButtonElement>()
const { dialogRef } = useModalDialog(computed(() => true), () => emit('close'), closeButton)
const { data: history, loading, error, load } = useSignalResource<SignalLabIndicator>()
const current = computed(() => history.value ?? props.indicator)
const chartIndicator = computed(() => history.value && { ...history.value, name: backendText(history.value.name), unit: backendText(history.value.unit) })
const n = (value: number | null | undefined, decimals = 2) => typeof value === 'number' && Number.isFinite(value)
  ? value.toLocaleString(locale.value, { maximumFractionDigits: decimals }) : '—'
const pct = (value: number | null | undefined) => value == null ? '—' : `${n(value, 1)}%`
const signed = (value: number | null | undefined, decimals = 2) => value != null && value > 0 ? `+${n(value, decimals)}` : n(value, decimals)
const reload = () => {
  const period = days.value
  return load(async signal => {
    const item = await props.loadHistory(props.indicator.indicator_id, period, signal)
    if (!signal.aborted) historyDays.value = period
    return item
  })
}
watch([() => props.indicator, days], reload, { immediate: true })
</script>

<style scoped>
.liquidity-detail-backdrop { padding:16px; }
.liquidity-detail-dialog { display:flex; flex-direction:column; width:min(1200px,100%); height:min(820px,calc(100dvh - 32px)); overflow:hidden; outline:none; }
.liquidity-detail-header { display:flex; flex:none; align-items:center; justify-content:space-between; gap:12px; padding:14px 18px; border-bottom:1px solid var(--ui-border); }
.liquidity-detail-header h2 { font-size:18px; font-weight:600; }
.liquidity-detail-header p { margin-top:2px; font-size:12px; }
.liquidity-detail-header button { flex:none; }
.liquidity-detail-header svg { width:20px; height:20px; }
.liquidity-detail-content { display:flex; flex-direction:column; flex:1; gap:12px; min-height:0; overflow:auto; overscroll-behavior:contain; padding:14px 18px; }
.liquidity-detail-description { flex:none; font-size:13px; line-height:1.5; }
.liquidity-detail-metrics { display:grid; grid-template-columns:1.6fr repeat(5,minmax(0,1fr)); gap:8px 16px; flex:none; padding-bottom:12px; border-bottom:1px solid var(--ui-border); }
.liquidity-detail-metrics dt { color:var(--ui-muted); font-size:11px; }
.liquidity-detail-metrics dd { margin-top:3px; font-size:17px; font-weight:600; overflow-wrap:anywhere; font-variant-numeric:tabular-nums; }
.liquidity-detail-metrics small { font-size:11px; font-weight:400; }
.liquidity-detail-value dd { font-size:22px; }
.liquidity-detail-toolbar { display:flex; flex:none; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 16px; }
.liquidity-detail-toolbar time { font-size:11px; }
.liquidity-detail-periods { display:flex; gap:2px; padding:2px; border:1px solid var(--ui-border); border-radius:5px; }
.liquidity-detail-periods button { min-height:30px; padding:4px 10px; border-radius:3px; color:var(--ui-muted); font-size:12px; }
.liquidity-detail-periods button[aria-pressed=true] { color:var(--ui-title); background:var(--ui-hover); }
.liquidity-detail-periods button:focus-visible { outline:2px solid var(--ui-accent); outline-offset:1px; }
.liquidity-detail-error { display:flex; flex:none; align-items:center; justify-content:space-between; gap:12px; }
.liquidity-detail-chart { display:flex; flex:1; flex-direction:column; min-height:420px; min-width:0; }
.liquidity-detail-chart :deep(.indicator-chart) { display:flex; flex:1; flex-direction:column; min-height:0; }
.liquidity-detail-chart :deep(.liquidity-detail-plot) { flex:1; min-height:240px; width:100%; }
.liquidity-detail-chart :deep(.chart-navigation),.liquidity-detail-chart :deep(.chart-time-range) { flex:none; }
.liquidity-detail-empty { display:grid; flex:1; place-content:center; text-align:center; font-size:13px; }
@media(max-width:700px) {
  .liquidity-detail-backdrop { padding:8px; }
  .liquidity-detail-dialog { height:calc(100dvh - 16px); }
  .liquidity-detail-header { padding:12px; }
  .liquidity-detail-header h2 { font-size:16px; }
  .liquidity-detail-content { padding:12px; }
  .liquidity-detail-metrics { grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; }
  .liquidity-detail-metrics dd,.liquidity-detail-value dd { font-size:17px; }
}
@media(pointer:coarse) { .liquidity-detail-periods button { min-height:40px; } }
</style>
