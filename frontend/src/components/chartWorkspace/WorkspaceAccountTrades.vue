<template>
  <template v-if="!PUBLIC_SITE">
    <button type="button" data-my-trades :class="{ active: enabled }" :aria-pressed="enabled" :disabled="!supported"
      :aria-busy="loading"
      :title="supported ? cw('myTradesHint') : cw('myTradesUnsupported')" @click="toggle">
      {{ cw('myTrades') }}
    </button>
    <button v-if="enabled" type="button" class="cw-account-refresh" :disabled="loading" :aria-label="cw('refreshMyTrades')" :title="cw('refreshMyTrades')" @click="refresh">↻</button>
    <Teleport to="body">
      <div v-if="hovered" class="cw-account-tooltip" role="tooltip" :style="{ left: tooltipX + 'px', top: tooltipY + 'px' }">
        <strong>{{ cw(tradeAction(hovered)) }} · {{ hovered.symbol }}</strong>
        <span>{{ cw(hovered.market === 'spot' ? 'accountSpot' : hovered.market === 'usdm' ? 'accountUsdm' : 'accountCoinm') }} · {{ formatDate(hovered.time) }}</span>
        <span>{{ cw('tradePrice') }} {{ formatNumber(hovered.price, 8) }} · {{ cw('tradeQuantity') }} {{ formatNumber(hovered.quantity, 8) }}</span>
        <span v-if="hovered.realizedPnl != null">{{ cw('tradeRealizedPnl') }} {{ formatNumber(hovered.realizedPnl, 8) }} {{ hovered.settlementAsset }}</span>
      </div>
    </Teleport>
  </template>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from 'vue'
import type { VelaWorkspace } from '@luxalgo/vela/workspace'
import { PUBLIC_SITE } from '@/app/publicSite'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { systemApi } from '@/modules/system/api'
import type { BinanceAccountTrade, BinanceTradeHistoryResponse } from '@/modules/system/contracts'
import { apiErrorMessage, isRequestCanceled, normalizeApiError } from '@/api/request'
import { WorkspaceRenderer } from '@/modules/chartWorkspace/chartPresentation'
import { fromVela } from '@/modules/chartWorkspace/marketIdentity'
import { accountTradeSymbol, tradeAction } from '@/modules/chartWorkspace/accountTradeMarkers.mjs'
import { cw, formatDate, formatNumber } from '@/modules/chartWorkspace/locale'

const props = defineProps<{ workspace?: VelaWorkspace }>(), emit = defineEmits<{ error: [unknown] }>()
const enabled = ref(false), days = ref(30), loading = ref(false), revision = ref(0)
const hovered = shallowRef<BinanceAccountTrade>(), tooltipX = ref(0), tooltipY = ref(0)
const cache = new Map<string, BinanceTradeHistoryResponse>()
let workspaceOffs: (() => void)[] = [], cellOffs: (() => void)[] = [], controller = new AbortController(), disposed = false
let rangeRequest: Promise<number> | undefined
let active = true, blocked = false, operation: Promise<void> | undefined
let syncTimer: ReturnType<typeof setTimeout> | undefined
const SYNC_INTERVAL = 5 * 60_000
const stopPreferences = PUBLIC_SITE ? () => {} : rememberPreferences('account-history-display', { enabled })
const activeSymbol = computed(() => { revision.value; return accountTradeSymbol(fromVela(props.workspace?.active.symbol ?? '')) })
const supported = computed(() => !!activeSymbol.value)
const key = (symbol: string) => symbol + ':' + days.value
const symbolsForWorkspace = () => [...new Set((props.workspace?.cells() ?? []).map(cell => accountTradeSymbol(fromVela(cell.symbol))).filter((id): id is string => !!id))]

function apply() {
  for (const cell of props.workspace?.cells() ?? []) {
    const symbol = accountTradeSymbol(fromVela(cell.symbol)), renderer = WorkspaceRenderer.forHost(cell.host)
    renderer?.setAccountTrades(enabled.value && symbol ? cache.get(key(symbol))?.trades ?? [] : [])
  }
}
function canSync() { return !disposed && !PUBLIC_SITE && enabled.value && active && !document.hidden && !!props.workspace && !blocked }
function stopTimer() { if (syncTimer !== undefined) clearTimeout(syncTimer); syncTimer = undefined }
function scheduleSync() {
  if (syncTimer !== undefined || operation || !canSync()) return
  syncTimer = setTimeout(() => { syncTimer = undefined; void load(true) }, SYNC_INTERVAL)
}
function pauseSync() {
  stopTimer(); controller.abort(); controller = new AbortController(); operation = undefined
  loading.value = false; hovered.value = undefined
}
function failed(cause: unknown) {
  const status = normalizeApiError(cause).status
  if (status === 403 || status === 409) {
    blocked = true; pauseSync(); cache.clear(); revision.value++; apply()
  }
  emit('error', new Error(apiErrorMessage(cause, cw('myTradesFailed'))))
}
function load(refresh = false): Promise<void> {
  if (!canSync()) return Promise.resolve()
  if (operation) return operation
  stopTimer(); loading.value = true
  const symbols = symbolsForWorkspace(), task = fetchTrades(symbols, refresh)
  operation = task
  const finished = () => {
    if (operation !== task) return
    operation = undefined; loading.value = false
    if (symbolsForWorkspace().some(symbol => !symbols.includes(symbol))) void load()
    else scheduleSync()
  }
  void task.then(finished, finished)
  return task
}
async function fetchTrades(symbols: string[], refresh: boolean) {
  const token = controller.signal
  const request = rangeRequest ??= systemApi.getBinanceAccount().then(config => config.historyDays ?? 30)
  try { const value = await request; if (disposed || token.aborted) return; days.value = value }
  catch (cause) {
    if (rangeRequest === request) rangeRequest = undefined
    if (!disposed && !token.aborted && !isRequestCanceled(cause)) failed(cause)
    return
  }
  await Promise.all(symbols.map(async symbol => {
    const id = key(symbol)
    if (!refresh && cache.has(id)) return
    try {
      const response = await systemApi.binanceTrades(symbol, days.value, refresh, token)
      if (disposed || token.aborted) return
      cache.set(id, response); revision.value++; apply()
      if (!response.complete && response.warnings.length) emit('error', new Error(response.warnings.join('；')))
    } catch (cause) {
      if (!disposed && !token.aborted && !isRequestCanceled(cause)) failed(cause)
    }
  }))
}
function refresh() { blocked = false; void load(true) }
function toggle() {
  enabled.value = !enabled.value; hovered.value = undefined
  if (!enabled.value) pauseSync()
  apply(); if (enabled.value) refresh()
}
function bindCells() {
  cellOffs.forEach(off => off()); cellOffs = []
  for (const cell of props.workspace?.cells() ?? []) {
    const move = (event: PointerEvent) => {
      if (!enabled.value) return
      hovered.value = WorkspaceRenderer.forHost(cell.host)?.accountTrades.hitAt?.(event.clientX, event.clientY)
      tooltipX.value = Math.max(8, Math.min(event.clientX+14, window.innerWidth-330))
      tooltipY.value = Math.max(8, Math.min(event.clientY+14, window.innerHeight-140))
    }
    const leave = () => { hovered.value = undefined }
    cell.host.addEventListener('pointermove', move); cell.host.addEventListener('pointerleave', leave)
    cellOffs.push(() => { cell.host.removeEventListener('pointermove', move); cell.host.removeEventListener('pointerleave', leave) })
  }
  revision.value++; apply(); void load()
}
const stopWorkspace = watch(() => props.workspace, workspace => {
  workspaceOffs.forEach(off => off()); workspaceOffs = []
  if (workspace) workspaceOffs = [workspace.on('cell:active', () => { revision.value++; hovered.value = undefined; apply(); void load() }),
    workspace.on('cell:created', bindCells), workspace.on('layout:changed', bindCells), workspace.on('state:changed', bindCells)]
  bindCells()
}, { immediate: true, flush: 'post' })
function accountChanged() { pauseSync(); blocked = false; rangeRequest = undefined; cache.clear(); revision.value++; apply(); void load(true) }
function visibilityChanged() { if (document.hidden) pauseSync(); else void load(true) }
if (!PUBLIC_SITE) {
  window.addEventListener('opentrading:binance-account-changed', accountChanged)
  document.addEventListener('visibilitychange', visibilityChanged)
}
onActivated(() => { active = true; void load(true) })
onDeactivated(() => { active = false; pauseSync() })
onBeforeUnmount(() => {
  disposed = true; pauseSync(); stopWorkspace(); stopPreferences(); workspaceOffs.forEach(off => off()); cellOffs.forEach(off => off())
  window.removeEventListener('opentrading:binance-account-changed', accountChanged)
  document.removeEventListener('visibilitychange', visibilityChanged)
  for (const cell of props.workspace?.cells() ?? []) WorkspaceRenderer.forHost(cell.host)?.setAccountTrades([])
  cache.clear()
})
</script>

<style>
.cw-account-refresh{font-size:16px!important;padding-inline:5px!important}
.cw-account-tooltip{position:fixed;z-index:6000;display:grid;gap:5px;max-width:320px;padding:10px 12px;border:1px solid var(--ui-border);border-radius:5px;background:var(--ui-panel,#181818);color:var(--ui-text,#eee);box-shadow:0 5px 18px #0004;font:12px/1.5 Arial,"Microsoft YaHei",sans-serif;pointer-events:none}
.cw-account-tooltip strong{font-weight:600}.cw-account-tooltip span{display:block;font-size:11px}
</style>
