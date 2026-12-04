<template>
  <button v-if="compact && visible && !embedded" class="watch-backdrop" type="button" :aria-label="cw('close')" @click="emit('close')" />
  <component :is="embedded ? 'div' : 'aside'" v-if="visible" ref="dialogRef" class="watch-panel" :class="{ 'watch-drawer': compact && !embedded, 'watch-embedded': embedded }" :style="embedded ? undefined : { width: width + 'px' }"
    tabindex="-1" :role="compact && !embedded ? 'dialog' : undefined" :aria-modal="compact && !embedded ? true : undefined" :aria-label="cw('watchlist')" >
    <header class="watch-header">
      <div class="watch-list-select">
        <select v-model="watchlistId" :aria-label="cw('watchlists')" :disabled="!watchlists.length">
          <option v-for="item in watchlists" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
      </div>
      <button v-if="editing" class="watch-icon" type="button" :aria-label="cw('finishWatchlistEditing')" :title="cw('finishWatchlistEditing')" @click="editing = false"><IconCheck /></button>
      <button class="watch-icon" type="button" :aria-label="cw('addWatchSymbol')" :title="cw('addWatchSymbol')" :disabled="!watchlist" @click="emit('add')"><IconPlus /></button>
      <WorkspacePopover ref="optionsMenu" class="watch-options" :label="cw('watchlistActions')">
        <template #trigger><IconDots :size="20" stroke="1.25" aria-hidden="true" /><span class="sr-only">{{ cw('watchlistActions') }}</span></template>
        <div class="watch-menu">
          <button type="button" @click="listAction(controller.newWatchlist)"><IconPlaylistAdd />{{ cw('createWatchlist') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(controller.renameWatchlist)"><IconPencil />{{ cw('renameList') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(controller.copyWatchlist)"><IconCopy />{{ cw('watchCopyList') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(controller.addGroup)"><IconFolderPlus />{{ cw('watchAddGroup') }}</button>
          <button type="button" :disabled="importing" @click="listAction(()=>importFile?.click())"><IconFileImport />{{ cw('watchImportList') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(()=>downloadList(false))"><IconFileExport />{{ cw('watchExportList') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(()=>downloadList(true))"><IconFileExport />{{ cw('watchExportText') }}</button>
          <details class="watch-columns"><summary>{{ cw('watchColumns') }}</summary><label v-for="column in WATCH_COLUMNS" :key="column"><input type="checkbox" :checked="settings.columns.includes(column)" @change="toggleColumn(column,($event.target as HTMLInputElement).checked)" />{{ columnLabel(column) }}</label></details>
          <button type="button" :disabled="!watchlist || controller.managing.value" @click="removeList"><IconTrash />{{ cw('deleteWatchlist') }}</button>
          <button type="button" :disabled="!watchlist" @click="listAction(() => { editing = !editing })"><IconListDetails />{{ cw(editing ? 'finishWatchlistEditing' : 'editWatchlist') }}</button>
        </div>
      </WorkspacePopover>
      <button v-if="closable || (compact && !embedded)" class="watch-icon watch-close" type="button" :aria-label="cw('close')" :title="cw('close')" @click="emit('close')"><IconX /></button>
    </header>
    <AppFeedback :message="pendingWatch.includes(watchlistId)?cw('pendingWatch'):''" kind="warning" :action-label="cw('retrySave')" @action="controller.persistWatch(watchSymbols)" />
    <AppFeedback :message="importError" />
    <input ref="importFile" type="file" accept=".txt,.csv,.json,text/plain,text/csv,application/json" hidden @change="importList" />
    <div class="watch-rows">
      <table v-if="watchSymbols.length" :class="{ 'watch-editing': editing }" :style="{minWidth:Math.max(320,120+settings.columns.length*72)+'px'}">
        <colgroup><col class="watch-symbol-column" /><col v-for="column in settings.columns" :key="column" :class="'watch-'+column+'-column'" /><col class="watch-remove-column" /></colgroup>
        <thead><tr><th scope="col" :aria-sort="sortDirection('symbol')"><button type="button" @click="sortBy('symbol')">{{ cw('symbol') }}{{ sortArrow('symbol') }}</button></th><th v-for="column in settings.columns" :key="column" scope="col" :aria-sort="sortDirection(column)"><button type="button" @click="sortBy(column)">{{ columnLabel(column) }}{{ sortArrow(column) }}</button></th><th scope="col"><span class="sr-only">{{ cw('editWatchlist') }}</span></th></tr></thead>
        <tbody>
          <template v-for="group in rowGroups" :key="group.id">
          <tr v-if="settings.groups.length" class="watch-group" @dragover.prevent @drop.prevent="dropGroup(group.id)"><td :colspan="settings.columns.length+2"><div><strong>{{ group.name }}</strong><button v-if="group.id" type="button" :aria-label="cw('watchRenameGroup')" @click="controller.renameGroup(group.id)"><IconPencil :size="13" /></button><button v-if="group.id" type="button" :aria-label="cw('watchRemoveGroup')" @click="removeGroup(group.id)"><IconX :size="13" /></button></div></td></tr>
          <tr v-for="id in group.symbols" :key="id" :class="{ selected: activeSymbolId === id }" draggable="true"
            @dragstart="startDrag($event, id)" @dragend="dragIndex = -1" @dragover.prevent @drop.prevent="controller.moveWatch(watchSymbols.indexOf(id),group.id)" @pointerenter="emit('preload', id)" @click="emit('select', id)">
            <td :title="symbolTitle(id)"><div class="watch-symbol-cell"><button type="button" class="watch-flag" :class="{'watch-flag-set':!!settings.flags[id]}" :style="{color:settings.flags[id]||undefined}" :aria-label="cw('watchFlag')" :title="cw('watchFlag')" @click.stop="controller.cycleFlag(id)"><IconFlag :size="12" :fill="settings.flags[id]?'currentColor':'none'" /></button><button class="watch-symbol" type="button" :aria-label="symbolTitle(id)" :aria-pressed="activeSymbolId === id" @focus="emit('preload', id)" @click.stop="emit('select', id)">
              <WorkspaceSymbolIcon :symbol="symbolsById.get(id)" :fallback="id" /><span>{{ displaySymbol(id) }}</span>
            </button></div></td>
            <td v-for="column in settings.columns" :key="column" :class="['price','change','change_pct'].includes(column)?quoteClass(id):''" :title="column==='change_pct'?messageText(quotes[id]?.error ?? quotes[id]?.basis):cellText(id,column)">{{ cellText(id,column) }}</td>
            <td><button class="watch-remove" type="button" :disabled="controller.managing.value" :aria-label="cw('removeSymbol', { symbol: displaySymbol(id) })" :title="cw('removeSymbol', { symbol: displaySymbol(id) })" @click.stop="controller.removeWatch(id)"><IconX :size="14" stroke="1.25" /></button></td>
          </tr>
          </template>
        </tbody>
      </table>
      <div v-else-if="watchlist" class="watch-empty"><p>{{ cw('emptyWatchlist') }}</p><button type="button" class="mt-2 underline" @click="emit('add')">{{ cw('addWatchSymbol') }}</button></div>
    </div>
    <section v-if="activeSymbol" class="watch-instrument">
      <strong>{{ symbolName(activeSymbol) }}</strong>
      <small>{{ workspaceMarketLabel(activeSymbol.id) }}</small>
      <div class="watch-price" :class="quoteClass(activeSymbol.id)">{{ priceText(activeQuote?.price) }} <small>{{ symbolUnit(activeSymbol) }}</small> <small v-if="activeSymbol.metadata?.data_status === 'delayed'" :title="sourceHint">{{ cw('delayedQuotes') }}</small></div>

      <AppFeedback :message="messageText(activeQuote?.error)" />
      <dl>
        <dt>{{ cw('unit') }}</dt><dd>{{ activeSymbol.metadata?.quote_unit ? symbolUnit(activeSymbol) : activeSymbol.metadata?.basecurrency ?? cw('notProvided') }}</dd>
        <dt>{{ cw(activeSymbol.metadata?.quote_unit === 'points' ? 'quoteUnit' : 'quoteCurrency') }}</dt><dd>{{ symbolUnit(activeSymbol) }}</dd>
        <dt>{{ cw('change') }}</dt><dd>{{ priceText(activeQuote?.change) }}</dd>
        <dt>{{ cw('minimumTick') }}</dt><dd>{{ activeSymbol.metadata?.mintick ?? cw('notProvided') }}</dd>
        <dt>{{ cw('updatedAt') }}</dt><dd>{{ activeQuote?.updated_at ? formatDate(activeQuote.updated_at, true) : '—' }}</dd>
      </dl>
      <footer v-if="$slots.actions"><slot name="actions" /></footer>
    </section>
  </component>
  <AppConfirmDialog ref="confirmation" />
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import { computed, ref, onBeforeUnmount } from 'vue'
import IconPlus from '@tabler/icons-vue/icons/IconPlus'
import IconX from '@tabler/icons-vue/icons/IconX'
import IconDots from '@tabler/icons-vue/icons/IconDots'
import IconCheck from '@tabler/icons-vue/icons/IconCheck'
import IconCopy from '@tabler/icons-vue/icons/IconCopy'
import IconFolderPlus from '@tabler/icons-vue/icons/IconFolderPlus'
import IconFileImport from '@tabler/icons-vue/icons/IconFileImport'
import IconFileExport from '@tabler/icons-vue/icons/IconFileExport'
import IconFlag from '@tabler/icons-vue/icons/IconFlag'
import IconPlaylistAdd from '@tabler/icons-vue/icons/IconPlaylistAdd'
import IconPencil from '@tabler/icons-vue/icons/IconPencil'
import IconListDetails from '@tabler/icons-vue/icons/IconListDetails'
import IconTrash from '@tabler/icons-vue/icons/IconTrash'
import AppConfirmDialog from '@/components/AppConfirmDialog.vue'
import { useI18n } from 'vue-i18n'
import WorkspacePopover from './WorkspacePopover.vue'
import WorkspaceSymbolIcon from './WorkspaceSymbolIcon.vue'
import { useModalDialog } from '@/composables/useModalDialog'
import { cw, formatDate, formatNumber, messageText, workspaceMarketLabel, symbolName, symbolUnit, symbolTicker } from '@/modules/chartWorkspace/locale'
import type { ChartSymbol } from '@/modules/chartWorkspace/api'
import type { WorkspaceWatchlists } from '@/modules/chartWorkspace/workspaceWatchlists'
import { WATCH_COLUMNS, importWatchlist, watchlistText, type WatchColumn, type WatchSort } from '@/modules/chartWorkspace/watchlistModel'
import { chartApi } from '@/modules/chartWorkspace/api'

const props = defineProps<{
  controller: WorkspaceWatchlists
  symbols: ChartSymbol[]
  activeSymbolId: string
  visible: boolean
  compact: boolean
  width: number
  embedded?: boolean
  closable?: boolean
}>()
const sourceHint = computed(() => {
  const metadata = activeSymbol.value?.metadata
  const days = metadata?.intraday_retention_days as Record<string, number> | undefined
  return cw('delayedIndexSource', { source: String(metadata?.intraday_source ?? 'Yahoo Finance'),
    minuteDays: days?.['1m'] ?? 29, otherDays: days?.['5m'] ?? 59, hourDays: days?.['1h'] ?? 729 })
})
const emit = defineEmits<{ add: []; select: [id: string]; preload: [id: string]; close: []; discovered: [symbols: ChartSymbol[]] }>()
const { watchlists, watchlist, watchlistId, watchSymbols, pendingWatch, quotes, dragIndex, settings } = props.controller
const { dialogRef } = useModalDialog(computed(() => props.visible && props.compact && !props.embedded), () => emit('close'))
const symbolsById = computed(() => new Map(props.symbols.map(item => [item.id, item])))
const activeSymbol = computed(() => symbolsById.value.get(props.activeSymbolId))
const activeQuote = computed(() => quotes.value[props.activeSymbolId])
const editing = ref(false)
const importFile = ref<HTMLInputElement>(), importing = ref(false), importError = ref('')
let disposed = false
onBeforeUnmount(() => { disposed = true })
const optionsMenu = ref<InstanceType<typeof WorkspacePopover>>()
const {t}=useI18n(),confirmation=ref<InstanceType<typeof AppConfirmDialog>>()
async function removeList(){optionsMenu.value?.close();const list=watchlist.value;if(list&&await confirmation.value?.confirm(list.name,t('ui.deleteWatchlistContents')))await props.controller.deleteWatchlist()}
function listAction(action: () => unknown) { optionsMenu.value?.close(); void action() }
const displaySymbol = (id: string) => {
  const symbol = symbolsById.value.get(id)
  if (symbol?.metadata?.display_symbol) return symbolName(symbol)
  const ticker = symbol?.market === 'alpha' || symbol?.market === 'web3' ? symbol.name.split('/')[0] : symbol?.symbol
  return (ticker ?? id.split(':').pop() ?? id) + (symbol?.market === 'usdm' ? '.P' : '')
}
const symbolTitle = (id: string) => [displaySymbol(id), symbolTicker(symbolsById.value.get(id)), workspaceMarketLabel(id), messageText(quotes.value[id]?.basis)].filter(Boolean).join(' · ')
const priceText = (value: unknown) => formatNumber(value, 8)
const signedText = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? (value > 0 ? '+' : '') + priceText(value) : '—'
const percentText = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? `${value > 0 ? '+' : ''}${value.toFixed(2)}%` : '—'
const quoteClass = (id: string) => {
  const change = quotes.value[id]?.change ?? 0
  return change > 0 ? 'watch-up' : change < 0 ? 'watch-down' : ''
}
const columnLabel = (column: WatchColumn) => cw(({price:'lastPrice',change:'change',change_pct:'changePercent',market:'watchMarketColumn',currency:'quoteCurrency',updated_at:'updatedAt'})[column])
function cellText(id: string, column: WatchColumn) {
  const quote = quotes.value[id]
  return column === 'price' ? priceText(quote?.price) : column === 'change' ? signedText(quote?.change)
    : column === 'change_pct' ? percentText(quote?.change_pct) : column === 'market' ? workspaceMarketLabel(id)
    : column === 'currency' ? symbolUnit(symbolsById.value.get(id)) : quote?.updated_at ? formatDate(quote.updated_at, true) : '—'
}
const rowGroups = computed(() => {
  const sort = settings.value.sort, ids = [...watchSymbols.value]
  if (sort) ids.sort((a,b) => {
    const value = (id: string): string | number | null => sort.column === 'symbol' ? displaySymbol(id) : ['market','currency'].includes(sort.column)
      ? cellText(id,sort.column as WatchColumn) : (quotes.value[id]?.[sort.column as 'price'] as number | null | undefined) ?? null
    const left=value(a),right=value(b)
    if (left==null||typeof left==='number'&&!Number.isFinite(left)) return right==null?0:1
    if (right==null||typeof right==='number'&&!Number.isFinite(right)) return -1
    const compare=typeof left==='number'&&typeof right==='number'?left-right:String(left).localeCompare(String(right))
    return (sort.direction==='asc'?compare:-compare)||watchSymbols.value.indexOf(a)-watchSymbols.value.indexOf(b)
  })
  return [{id:'',name:cw('watchUngrouped')},...settings.value.groups].map(group=>({...group,symbols:ids.filter(id=>(settings.value.symbolGroups[id]??'')===group.id)}))
})
function sortBy(column: NonNullable<WatchSort>['column']) {
  const current=settings.value.sort
  void props.controller.setSort(current?.column===column?current.direction==='asc'?{column,direction:'desc'}:null:{column,direction:'asc'})
}
const sortDirection = (column: string) => settings.value.sort?.column===column?settings.value.sort.direction==='asc'?'ascending':'descending':'none'
const sortArrow = (column: string) => settings.value.sort?.column===column?settings.value.sort.direction==='asc'?' ↑':' ↓':''
function toggleColumn(column: WatchColumn, visible: boolean) { void props.controller.setColumns(visible?WATCH_COLUMNS.filter(key=>key===column||settings.value.columns.includes(key)):settings.value.columns.filter(key=>key!==column)) }
async function removeGroup(id: string) { const group=settings.value.groups.find(item=>item.id===id);if(group&&await confirmation.value?.confirm(group.name,cw('watchRemoveGroupHint')))await props.controller.removeGroup(id) }
function dropGroup(group: string) { const id=watchSymbols.value[dragIndex.value];dragIndex.value=-1;if(id)void props.controller.assignGroup(id,group) }
async function importList(event: Event) {
  const field=event.target as HTMLInputElement,file=field.files?.[0];field.value=''
  if (!file||importing.value) return
  importing.value=true;importError.value=''
  try {
    const catalog=await chartApi.symbols(undefined,{waitForRefresh:true})
    const imported=importWatchlist(await file.text(),catalog,file.name.replace(/\.[^.]+$/,''))
    if(disposed)return
    emit('discovered',catalog);await props.controller.createList(imported.name,imported.data)
  } catch(cause) {
    const error=cause as Error&{symbols?:string[]}
    importError.value=cause instanceof SyntaxError?cw('watchImportInvalid'):['watchImportInvalid','watchImportEmpty'].includes(error.message)?cw(error.message)
      :error.message==='watchImportUnknown'?cw('watchImportUnknown',{symbols:error.symbols?.join(', ')??''}):messageText(error.message)
  } finally {importing.value=false}
}
function downloadList(plain: boolean) {
  const list=watchlist.value;if(!list)return
  const text=plain?watchlistText(list.data,props.symbols):JSON.stringify({format:'opentrading-watchlist',version:1,name:list.name,data:list.data},null,2)
  const url=URL.createObjectURL(new Blob([text],{type:plain?'text/plain;charset=utf-8':'application/json;charset=utf-8'})),link=document.createElement('a')
  link.href=url;link.download=list.name.replace(/[<>:"/\\|?*]/g,'_')+(plain?'.txt':'.json');link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
}
function startDrag(event: DragEvent, id: string) {
  dragIndex.value = watchSymbols.value.indexOf(id)
  if(settings.value.sort)void props.controller.setSort(null)
  event.dataTransfer?.setData('text/plain', id)
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
</script>

<style scoped>
.watch-symbol-cell{display:flex;align-items:center;min-width:0}.watch-rows .watch-symbol-cell .watch-symbol{min-width:0;flex:1;width:auto}.watch-flag{display:grid;place-items:center;flex:0 0 16px;min-width:16px;height:28px;padding:0!important;color:var(--ui-muted);opacity:0}.watch-flag-set,.watch-rows tr:hover .watch-flag,.watch-rows tr:focus-within .watch-flag{opacity:1}.watch-group>td{height:32px;background:var(--ui-toolbar);color:var(--ui-muted)}.watch-group>td>div{display:flex;align-items:center;gap:4px}.watch-group strong{font-size:11px;font-weight:600;flex:1}.watch-group button{display:grid;place-items:center;width:24px;height:24px}.watch-rows th>button{width:100%;height:100%;padding:0;font:inherit;text-align:inherit}.watch-columns summary{padding:8px 10px;cursor:pointer}.watch-columns label{display:flex;align-items:center;gap:8px;min-height:32px;padding:4px 12px;font-size:12px}.watch-columns input{accent-color:var(--ui-accent)}@media(pointer:coarse){.watch-flag{opacity:1;flex-basis:32px;min-width:32px;height:44px}.watch-group button{width:44px;height:44px}}
.watch-panel { display: flex; flex: 0 0 auto; flex-direction: column; min-width: 320px; max-width: 520px; min-height: 0; background: var(--ui-panel); color: var(--ui-text); font-size: 13px; outline: none; }
.watch-panel.watch-embedded { flex: 1; min-width: 0; max-width: none; }
.watch-header { display: flex; flex: 0 0 auto; align-items: center; gap: 4px; min-height: 48px; padding: 4px 8px 4px 12px; border-bottom: 1px solid var(--ui-border); }
.watch-list-select { position: relative; flex: 1; min-width: 0; }
.watch-header .watch-list-select select { display: block; width: 100%; min-width: 0; padding: 5px 22px 5px 0; border: 0; appearance: none; outline-offset: 2px; background: transparent; color: var(--ui-title); font-size: 15px; font-weight: 600; text-overflow: ellipsis; cursor: pointer; }
.watch-list-select option { background: var(--ui-panel); color: var(--ui-text); }
.watch-list-select > svg { position: absolute; top: 50%; right: 3px; transform: translateY(-50%); pointer-events: none; color: var(--ui-muted); }
.watch-panel button { border-radius: 4px; color: inherit; white-space: nowrap; }
.watch-panel button:hover { background: var(--ui-hover); }
.watch-panel button:disabled { color: var(--ui-faint); opacity: 1; }
.watch-icon { display: inline-flex; flex: 0 0 32px; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; }
.watch-icon svg { width: 20px; height: 20px; }
.watch-options { position: relative; flex: 0 0 32px; }
.watch-options :deep(summary) { display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 4px; list-style: none; cursor: pointer; }
.watch-options :deep(summary::-webkit-details-marker) { display: none; }
.watch-options :deep(summary:hover), .watch-options[open] :deep(summary) { background: var(--ui-hover); }
.watch-menu { position: absolute; z-index: 8; top: calc(100% + 6px); right: 0; width: max-content; min-width: 180px; padding: 5px; border: 1px solid var(--ui-borderStrong); border-radius: 6px; background: var(--ui-panel); box-shadow: 0 8px 24px #0003; }
.watch-menu button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 34px; padding: 6px 10px; text-align: left; }
.watch-menu svg { width: 18px; height: 18px; }
.watch-notice { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 10px; background: var(--ui-elevated); font-size: 12px; }
.watch-rows { flex: 1; min-height: 74px; overflow: auto; overscroll-behavior: contain; }
.watch-rows table { width: 100%; min-width: 320px; table-layout: fixed; border-collapse: collapse; font-variant-numeric: tabular-nums; }
.watch-symbol-column { width: 35%; }.watch-price-column { width: 25%; }.watch-change-column { width: 20%; }.watch-percent-column { width: 20%; }
.watch-remove-column { width: 32px; }
.watch-rows th { position: sticky; top: 0; z-index: 1; height: 34px; padding: 0 5px; border-bottom: 1px solid var(--ui-borderStrong); background: var(--ui-panel); color: var(--ui-muted); font-size: 12px; font-weight: 500; text-align: right; white-space: nowrap; }
.watch-rows td { height: 32px; padding: 0 5px; overflow: hidden; border-bottom: 1px solid var(--ui-border); font-size: 13px; text-align: right; text-overflow: ellipsis; white-space: nowrap; }
.watch-rows :is(td, th):first-child { padding-left: 8px; padding-right: 2px; text-align: left; }
.watch-rows :is(td, th):last-child { padding-right: 8px; }
.watch-rows tr { cursor: pointer; }
.watch-rows tr.selected { background: var(--ui-hover); }
.watch-rows tbody tr:hover { background: var(--ui-hover); }
.watch-rows .watch-symbol { display: flex; align-items: center; gap: 7px; width: 100%; min-width: 0; height: 31px; padding: 0; background: transparent; text-align: left; font-size: 13px; font-weight: 500; }
.watch-symbol > span:last-child { overflow: hidden; text-overflow: ellipsis; }
.watch-rows .watch-remove { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; padding: 0; color: var(--ui-muted); }
.watch-rows .watch-remove:hover { color: var(--ui-negative); }
.watch-empty { padding: 12px; color: var(--ui-muted); }
.watch-up { color: var(--ui-positiveInk) !important; }
.watch-down { color: var(--ui-negativeInk) !important; }
.watch-instrument { flex: 0 0 auto; max-height: 48%; overflow: auto; padding: 11px 12px; border-top: 1px solid var(--ui-border); }
.watch-instrument > strong { color: var(--ui-title); font-size: 15px; }
.watch-instrument small { font-size: 11px; color: var(--ui-muted); }
.watch-instrument > small { display: block; margin-top: 2px; }
.watch-price { margin: 8px 0; font-size: clamp(18px, 2vw, 24px); font-weight: 600; font-variant-numeric: tabular-nums; }
.watch-instrument dl { display: grid; grid-template-columns: 1fr auto; gap: 4px 8px; font-size: 12px; }
.watch-instrument dt { color: var(--ui-muted); }
.watch-instrument dd { margin: 0; text-align: right; }
.watch-instrument footer { display: flex; gap: 4px; margin-top: 6px; }
.watch-instrument footer button{min-height:32px;padding:4px 6px}
.watch-backdrop { position: absolute; inset: 0; z-index: 29; background: #0005 !important; border-radius: 0 !important; }
.watch-drawer { position: absolute; inset-block: 0; right: 0; z-index: 30; min-width: 0; max-width: calc(100% - 32px); box-shadow: -8px 0 24px #0003; }
@media(pointer:coarse){.watch-remove-column{width:44px}.watch-rows .watch-remove{width:44px;height:44px}.watch-rows td{height:44px}.watch-icon,.watch-options :deep(summary),.watch-instrument footer button{min-width:44px;min-height:44px}.watch-header{padding-left:8px}.watch-rows table{min-width:320px}}
</style>
