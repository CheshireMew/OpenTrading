<template>
  <section @keydown.esc="indicatorsOpen = false" class="chart-workspace" :class="{ 'cw-dark':theme==='dark' }">
    <header class="cw-header" :class="{ 'cw-initializing': !workspace }" :inert="!workspace">
      <button v-if="overflow" class="cw-scroll" type="button" :aria-label="cw('scrollToolsBack')" :disabled="atStart" @click="scrollTools(-1)"><ChevronLeftIcon class="cw-icon" /></button>
      <div ref="toolbar" class="cw-header-scroll" @scroll="measureTools">
      <button class="cw-symbol" aria-haspopup="dialog" :aria-expanded="searchOpen && searchMode==='chart'" @click="searchOpen=true;searchMode='chart'">{{ activeSymbol ? symbolName(activeSymbol) : cw('selectSymbol') }} <small>{{ activeSymbol?.exchange === 'hyperliquid' || activeSymbol?.market === 'coinm' ? workspaceMarketLabel(activeSymbol.id) : cw(marketLabelKey(activeSymbol?.market, activeSymbol?.metadata?.is_delivery === true)) }}</small><MagnifyingGlassIcon class="cw-icon" aria-hidden="true" /></button>
      <WorkspacePeriods :symbol="activeSymbol" :current="activeTimeframe" :apply="setPeriod" @preload="chart.preloadPeriod" @error="fail" />
      <WorkspaceComparisons :controller="chart.comparisons" :active-cell="activeCell" :disabled="!workspace" @add="searchMode='comparison';searchOpen=true" />
      <button :aria-label="cw('indicators')" ref="indicatorTrigger" :title="cw('indicators')" class="cw-toolbar-action" :aria-expanded="indicatorsOpen" @click="indicatorsOpen=!indicatorsOpen"><AdjustmentsHorizontalIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('indicators') }}</span></button>
      <button :aria-label="cw('priceAlerts')" type="button" class="cw-toolbar-action" :title="cw('priceAlerts')" :aria-expanded="alertsController.open.value" @click="alertsController.show()"><BellIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('priceAlerts') }}</span></button>
      <button :aria-label="cw('replay')" type="button" class="cw-toolbar-action" :aria-pressed="chart.replay.open.value" :disabled="isTickTimeframe(activeTimeframe)" :title="isTickTimeframe(activeTimeframe)?cw('tickReplayUnavailable'):cw('replay')" @click="chart.replay.open.value?chart.replay.exit():chart.replay.open.value=true"><BackwardIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('replay') }}</span></button>
      <button :aria-label="cw('patternSearch')" v-if="patternsController.available.value" type="button" class="cw-toolbar-action" :title="cw('patternSearch')" :aria-expanded="patternsController.open.value" :disabled="!workspace" @click="patternsController.show()"><IconChartLine class="cw-icon" :stroke-width="1.5" aria-hidden="true" /><span>{{ cw('patternSearch') }}</span></button>
      <button :aria-label="dt('title')" v-if="activeSymbol?.exchange==='binance' && ['spot','usdm'].includes(activeSymbol.market)" type="button" class="cw-toolbar-action" :title="dt('title')" :aria-expanded="derivativesOpen" :disabled="!workspace||chart.replay.active.value||!!snapshotRun" @click="derivativesOpen=!derivativesOpen"><IconChartLine class="cw-icon" :stroke-width="1.5" aria-hidden="true" /><span>{{ dt('title') }}</span></button>
      <WorkspaceLayoutMenu :layout="layout" :sync="sync" @layout="setLayout" @sync="setSync" />
      <button :aria-label="cw('floatingWindow')" type="button" class="cw-toolbar-action cw-floating-toggle" :class="{active:floating.active.value}" :aria-pressed="floating.active.value" :disabled="!floating.supported || floating.opening.value" :title="cw(!floating.supported?'floatingUnsupported':floating.active.value?'restoreChart':'floatingHint')" @click="floating.active.value?floating.close():floating.open()"><IconPictureInPicture class="cw-icon" :stroke-width="1.5" aria-hidden="true" /><span>{{ cw('floatingWindow') }}</span></button>
      <div ref="nativeToolsHost" class="cw-native-tools vela-ui" />
      <WorkspaceExport :workspace="workspace" @error="fail" />
      <button v-if="otConnected" type="button" class="cw-toolbar-action active" @click="disconnectOt">{{ cw('otDisconnect') }}</button>
      <button v-if="snapshotRun" type="button" @click="returnLive">{{ cw('returnLive') }}</button>
      <span class="cw-spacer" /><button :disabled="!ready.layouts" @click="saveNow(true)">{{ cw(saveStatus) }}</button><WorkspacePopover v-if="ready.layouts" :label="cw('manageLayout')"><div class="cw-document-actions"><button type="button" @click="saveAsLayout">{{ cw('saveLayoutAs') }}</button><button type="button" :disabled="layoutsController.managing.value || !layouts.some(item=>item.id===layoutId)" @click="layoutsController.renameLayout()">{{ cw('renameLayout') }}</button><button type="button" :disabled="layoutsController.managing.value || !layouts.some(item=>item.id===layoutId)" @click="removeLayout">{{ cw('deleteLayout') }}</button></div></WorkspacePopover>
      <select v-if="ready.layouts && layouts.length>1" :aria-label="cw('savedLayouts')" :value="layoutId" @change="switchLayout(($event.target as HTMLSelectElement).value)"><option v-for="item in layouts" :key="item.id" :value="item.id">{{ item.name }}</option></select>
      </div>
      <button v-if="overflow" class="cw-scroll" type="button" :aria-label="cw('scrollToolsForward')" :disabled="atEnd" @click="scrollTools(1)"><ChevronRightIcon class="cw-icon" /></button>
      <div class="cw-sidebar-actions">
        <button :aria-label="cw('paperTradingSettingsSection')" type="button" class="cw-toolbar-action cw-trading-toggle" :class="{active:tradingVisible}" :aria-pressed="tradingVisible" :title="cw('paperTradingSettingsSection')" aria-controls="cw-trading-dock" :disabled="!workspace || chart.replay.open.value" @click="toggleTrading"><ArrowsRightLeftIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('paperTradingSettingsSection') }}</span></button>
        <button :aria-label="cw('orderBook')" type="button" class="cw-toolbar-action cw-book-toggle" :class="{active:bookVisible}" :aria-pressed="bookVisible" :title="cw('orderBook')" aria-controls="cw-order-book" :disabled="!workspace" @click="toggleBook"><Bars3BottomLeftIcon class="cw-icon" aria-hidden="true" /><span>{{ cw('orderBook') }}</span></button>
        <button type="button" class="cw-sidebar-toggle" :class="{active:watchlistVisible}" :aria-label="cw('sidebar')" :title="cw('sidebar')" :aria-expanded="watchlistVisible" @click="toggleWatchlist"><IconLayoutSidebarRight class="cw-icon" :stroke-width="1.5" aria-hidden="true" /></button>
      </div>
    </header>
    <AppFeedback persistent :message="documentError" :action-label="cw('retryRequest')" @action="initialize" />
    <AppFeedback :persistent="!workspace" :message="messageText(error)" :action-label="!workspace?cw('reload'):undefined" @action="initialize" @dismiss="clearError" />
    <AppFeedback persistent :message="chart.journal.error.value ? cw('paperSaveFailed')+' '+messageText(chart.journal.error.value) : chart.paper.restoreError.value ? cw('paperRestoreFailed') : ''" :action-label="cw('retryRequest')" :action-disabled="chart.journal.saving.value || chart.paper.loading.value" @action="retryPaperStorage" />
    <AppFeedback :message="scriptConflict?cw('scriptConflict'):''" kind="warning" :active="bottomTab==='editor'" />

    <div class="cw-body">
      <div ref="center" class="cw-center">
        <div class="cw-chart-region">
          <div class="cw-chart-surface">
            <div ref="chartHost" class="cw-chart" @pointerdown.capture="layoutsController.beginViewportEdit"
              @wheel.capture.passive="layoutsController.beginViewportEdit" @keydown.capture="layoutsController.beginViewportEdit" />
            <div v-if="loading" class="cw-loading" :class="{ 'cw-restoring': !!workspace }" role="status" aria-live="polite">{{ cw('loadingChart') }}</div>
          </div>
        </div>
        <WorkspaceCursorMenu :controller="chart.cursor" />
        <WorkspaceReplay :controller="chart.replay" :paper="chart.paper" :workspace="workspace" :trading-host="tradingHost" :trading-open="tradingVisible" @close-trading="tradingOpen=false" />
        <WorkspaceIndicatorPicker v-model="indicatorsOpen" :workspace="workspace" :scripts="scripts" :favorites="favoriteIndicators" :busy="executing" :request-name="requestName" :confirm-template="confirmTemplate" @error="fail" @changed="layoutsController.dirty()" @native="addNative" @script="execution.addSavedScript" @edit="editIndicatorScript" @favorite="toggleFavorite" @editor="bottomTab='editor'" />
        <WorkspaceIndicatorShortcuts :workspace="workspace" @error="fail">
          <WorkspaceAccountTrades :workspace="workspace" @error="fail" />
        </WorkspaceIndicatorShortcuts>
        <WorkspaceChartCloseButtons :workspace="workspace" :busy="chart.closingChart.value" :close-chart="chart.closeChart" @error="fail" />
        <div class="cw-bottom" :style="{height:bottomTab?bottomHeight+'px':'auto'}">
          <div v-if="bottomTab" class="cw-horizontal-resizer" role="separator" aria-orientation="horizontal" tabindex="0" :aria-valuenow="bottomHeight" :aria-valuemin="180" :aria-valuemax="maxBottomHeight" :aria-label="cw('resizeBottom')" @keydown.up.prevent="bottomHeight=Math.min(maxBottomHeight,bottomHeight+20)" @keydown.down.prevent="bottomHeight=Math.max(180,bottomHeight-20)" @pointerdown="resizeBottom" />
          <nav class="cw-bottom-tabs"><button :aria-expanded="bottomTab==='editor'" :class="{active:bottomTab==='editor'}" @click="toggleBottom('editor')">{{ cw('pineEditor') }}</button><button :aria-expanded="bottomTab==='tester'" :class="{active:bottomTab==='tester'}" @click="toggleBottom('tester')">{{ cw('strategyTester') }}</button><button :aria-expanded="bottomTab==='paper'" :class="{active:bottomTab==='paper'}" @click="toggleBottom('paper')">{{ cw('paperJournal') }} <small>{{ chart.journal.records.value.length||'' }}</small></button><button :aria-expanded="bottomTab==='logs'" :class="{active:bottomTab==='logs'}" @click="toggleBottom('logs')">{{ cw('runLogs') }} <small>{{ logs.length||'' }}</small></button><span class="cw-spacer" /><span class="cw-feed" :title="messageText(feedError)">● {{ feedText }}</span><small>{{ cw('activeChart',{cell:activeCell}) }} · {{ symbolUnit(activeSymbol) }} · {{ historyText }}</small><button v-if="bottomTab" :aria-label="cw('close')" @click="bottomTab=''"><XMarkIcon class="cw-icon" aria-hidden="true" /></button></nav>
          <div v-show="bottomTab==='editor'" class="cw-editor-panel" :inert="!ready.scripts" :aria-busy="!ready.scripts">
            <div class="cw-editor-tools"><select v-model="scriptId" :aria-label="cw('myScript')" @change="openScript"><option v-for="item in scripts" :key="item.id" :value="item.id">{{ item.name }}{{ item.readonly?' · '+cw('original'):'' }}</option></select><button @click="newScript()">{{ cw('newScript') }}</button><button v-if="scriptConflict" @click="useSavedScript">{{ cw('useSavedScript') }}</button><button @click="saveScript(false)">{{ cw('save') }}</button><button @click="saveScript(true)">{{ cw('saveAs') }}</button><button @click="importFile?.click()">{{ cw('import') }}</button><button @click="exportScript">{{ cw('export') }}</button><button type="button" :disabled="!selectedScript || selectedScript.readonly || documents.managing.value" @click="documents.renameScript()">{{ cw('renameScript') }}</button><button type="button" :disabled="!selectedScript || selectedScript.readonly || documents.managing.value" @click="removeScript">{{ cw('deleteScript') }}</button><button @click="showCapabilities">{{ cw('compatibility') }}</button><input ref="importFile" type="file" accept=".pine,text/plain" hidden @change="importScript" /><span class="cw-spacer" /><span class="cw-version">{{ scriptDirty?cw('draft'):selectedScript?selectedScript.data.library_id??cw('version',{version:selectedScript.version}):'' }} {{ scriptRunning?'· '+messageText(scriptRunning):'' }}</span><button class="cw-primary" :disabled="executing" @click="addPine">{{ cw(executing?'calculating':'addToActive') }}</button><button v-if="executing" @click="cancelPine">{{ cw('stop') }}</button></div>
            <PineEditor v-if="editorMounted && ready.scripts" v-model="source" :dark="theme==='dark'" :read-only="scriptLoading" :scripts="scripts" :profile-context="pineProfileContext" :error="pineError" @run="addPine" @save="saveScript(false)" />
          </div>
          <StrategyTester v-if="testerMounted" v-show="bottomTab==='tester'" :symbol="activeSymbol" :timeframe="backendPeriod" :script="selectedScript" :scripts="scripts" :dark="theme==='dark'" @locate="locateTrade" @log="addLog" />
          <WorkspacePaperJournal v-show="bottomTab==='paper'" :journal="chart.journal" />
          <div v-if="bottomTab==='logs'" class="cw-log"><p v-if="!logs.length">{{ cw('noLogs') }}</p><p v-for="(item,index) in logs" :key="index">{{ formatDate(item.time,true) }}  {{ messageText(item.message) }}</p></div>
        </div>
      </div>
      <div v-if="rightOpen && !compactWorkspace" class="cw-vertical-resizer" role="separator" aria-orientation="vertical" tabindex="0" :aria-valuenow="rightWidth" :aria-valuemin="320" :aria-valuemax="520" :aria-label="cw('resizeWatchlist')" @keydown.left.prevent="rightWidth=Math.min(520,rightWidth+20)" @keydown.right.prevent="rightWidth=Math.max(320,rightWidth-20)" @pointerdown="resizeRight" />
      <WorkspacePatternSearch :controller="patternsController" />
      <WorkspaceDerivatives v-if="derivativesMounted" v-model:open="derivativesOpen" :symbol="activeSymbol" :replay="chart.replay.active.value||chart.replay.loading.value||!!snapshotRun" />
      <WorkspaceSidebar :visible="watchlistVisible" :compact="compactWorkspace" :width="rightWidth" :initializing="!workspace" :trading="tradingVisible" @close="compactWorkspace ? watchlistDrawerOpen=false : rightOpen=false">
        <WorkspaceWatchlist :initializing="!ready.watchlists" :controller="listsController" :symbols="symbols" :active-symbol-id="activeSymbolId" embedded closable
          :visible="true" :compact="false" :width="rightWidth"
          @select="selectSymbol" @preload="chart.preloadSymbol" @discovered="chart.registerSymbols" @add="searchMode='watchlist';searchOpen=true" @close="compactWorkspace ? watchlistDrawerOpen=false : rightOpen=false">
          <template #header-actions><WorkspaceSymbolDetails :symbol="activeSymbol" :quote="activeQuote" :active="watchlistVisible" /></template>
        </WorkspaceWatchlist>
        <div v-show="tradingVisible" id="cw-trading-dock" ref="tradingHost" class="cw-trading-dock" />
        <WorkspaceOrderBook v-show="bookVisible" id="cw-order-book" v-model:grouping="bookGrouping" v-model:quote="bookQuote" :symbol="activeSymbol" :price="activeQuote?.price" :change="activeQuote?.change" :active="bookVisible && !!workspace" :replay="chart.replay.active.value||chart.replay.loading.value||!!snapshotRun" />
      </WorkspaceSidebar>
    </div>
    <WorkspaceNamePrompt ref="namePrompt" />
    <AppConfirmDialog ref="confirmation" />
    <WorkspacePriceAlerts :controller="alertsController" :scripts="scripts" :watchlists="watchlists" />
    <WorkspacePriceAlertLines :controller="alertsController" />
    <div v-if="capabilitiesOpen" class="cw-modal-backdrop" @click.self="capabilitiesOpen=false"><section ref="capabilitiesDialogRef" tabindex="-1" class="cw-search cw-capabilities" role="dialog" aria-modal="true" :aria-label="cw('pineCompatibility')"><header><strong>Pine v5/v6 · PineTS {{ capabilities?.version }}</strong><button @click="capabilitiesOpen=false">{{ cw('close') }}</button></header><div><h3>{{ cw('supported') }}</h3><p v-for="item in capabilities?.supported" :key="item">{{ messageText(item) }}</p><h3>{{ cw('limited') }}</h3><p v-for="item in capabilities?.limited" :key="item">{{ messageText(item) }}</p><h3>{{ cw('unsupported') }}</h3><p v-for="item in capabilities?.unsupported" :key="item">{{ messageText(item) }}</p><p>{{ cw('analysisOnly') }}</p></div></section></div>
    <WorkspaceSymbolPicker v-model="searchOpen" :symbols="symbols" :initial-query="symbolSearchSeed" :title="searchMode === 'watchlist' ? 'addWatch' : searchMode === 'comparison' ? 'addComparison' : 'switchSymbol'" @select="pickSearch" @discovered="chart.registerSymbols" @preload="searchMode==='chart' && chart.preloadSymbol($event)" />
  </section>
</template>

<script setup lang="ts">
import {isTickTimeframe} from '@/modules/chartWorkspace/intervals.mjs'
import AppFeedback from '@/components/AppFeedback.vue'
import WorkspacePopover from '@/components/chartWorkspace/WorkspacePopover.vue'
import { useRequestError } from '@/composables/useRequestError'
import { computed, reactive, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { ChevronLeftIcon, ChevronRightIcon, MagnifyingGlassIcon, AdjustmentsHorizontalIcon, XMarkIcon, BellIcon, BackwardIcon, ArrowsRightLeftIcon, Bars3BottomLeftIcon } from '@heroicons/vue/24/outline'
import IconChartLine from '@tabler/icons-vue/icons/IconChartLine'
import IconLayoutSidebarRight from '@tabler/icons-vue/icons/IconLayoutSidebarRight'
import IconPictureInPicture from '@tabler/icons-vue/icons/IconPictureInPicture'
import { useI18n } from 'vue-i18n'
import { useModalDialog } from '@/composables/useModalDialog'
import { useTheme } from '@/composables/useTheme'
import WorkspaceWatchlist from '@/components/chartWorkspace/WorkspaceWatchlist.vue'
import WorkspaceSidebar from '@/components/chartWorkspace/WorkspaceSidebar.vue'
import WorkspaceOrderBook from '@/components/chartWorkspace/WorkspaceOrderBook.vue'
import WorkspaceSymbolDetails from '@/components/chartWorkspace/WorkspaceSymbolDetails.vue'
import WorkspaceLayoutMenu from '@/components/chartWorkspace/WorkspaceLayoutMenu.vue'
import WorkspacePriceAlertLines from '@/components/chartWorkspace/WorkspacePriceAlertLines.vue'
import WorkspaceNamePrompt from '@/components/chartWorkspace/WorkspaceNamePrompt.vue'
import AppConfirmDialog from '@/components/AppConfirmDialog.vue'
import WorkspaceSymbolPicker from '@/components/chartWorkspace/WorkspaceSymbolPicker.vue'
import WorkspaceComparisons from '@/components/chartWorkspace/WorkspaceComparisons.vue'
import { lazyView } from '@/app/lazyView'
import { chartApi, type PineCapabilities } from '@/modules/chartWorkspace/api'
import { timeframes } from '@/modules/chartWorkspace/marketIdentity'
import { useChartPairing } from '@/modules/chartWorkspace/cli/pairing'
import { useWorkspaceRoute } from '@/modules/chartWorkspace/workspaceRoute'
import { workspaceProfileContext } from '@/modules/chartWorkspace/workspaceProfileContext'
import { useWorkspaceDocumentSync } from '@/modules/chartWorkspace/workspaceDocumentSync'
import { marketLabelKey } from '@/modules/chartWorkspace/symbolSearch'
import { cw, messageText, formatDate, formatNumber, symbolName, symbolUnit, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'
import { createWorkspaceChart } from '@/modules/chartWorkspace/workspaceChart'
import { createWorkspaceLayouts } from '@/modules/chartWorkspace/workspaceLayouts'
import { createSharedWorkspaceWatchlists } from '@/modules/chartWorkspace/workspaceWatchlists'
import { createPineDocuments } from '@/modules/chartWorkspace/pineDocuments'
import { createPineExecution } from '@/modules/chartWorkspace/pineExecution'
import { useWorkspacePanels } from '@/modules/chartWorkspace/workspacePanels'
import WorkspaceIndicatorPicker from '@/components/chartWorkspace/WorkspaceIndicatorPicker.vue'
import WorkspaceIndicatorShortcuts from '@/components/chartWorkspace/WorkspaceIndicatorShortcuts.vue'
import WorkspaceAccountTrades from '@/components/chartWorkspace/WorkspaceAccountTrades.vue'
import WorkspaceChartCloseButtons from '@/components/chartWorkspace/WorkspaceChartCloseButtons.vue'
import { createWorkspaceAlerts } from '@/modules/chartWorkspace/workspaceAlerts'
import WorkspacePriceAlerts from '@/components/chartWorkspace/WorkspacePriceAlerts.vue'
import WorkspacePeriods from '@/components/chartWorkspace/WorkspacePeriods.vue'
import WorkspaceReplay from '@/components/chartWorkspace/WorkspaceReplay.vue'
import WorkspacePaperJournal from '@/components/chartWorkspace/WorkspacePaperJournal.vue'
import WorkspacePatternSearch from '@/components/chartWorkspace/WorkspacePatternSearch.vue'
import {dt} from '@/modules/chartWorkspace/derivativesLocale'
import { createWorkspacePatterns } from '@/modules/chartWorkspace/workspacePatterns'
import WorkspaceCursorMenu from '@/components/chartWorkspace/WorkspaceCursorMenu.vue'
import WorkspaceExport from '@/components/chartWorkspace/WorkspaceExport.vue'
import { createChartFloatingWindow } from '@/modules/chartWorkspace/floatingWindow'
import { mountFloatingChart } from '@/modules/chartWorkspace/floatingChart'
import { periodLabel } from '@/modules/chartWorkspace/customPeriods'

const StrategyTester = lazyView(() => import('@/components/chartWorkspace/StrategyTester.vue'))
const WorkspaceDerivatives = lazyView(() => import('@/components/chartWorkspace/WorkspaceDerivatives.vue'))
const PineEditor = lazyView(() => import('@/components/chartWorkspace/PineEditor.vue'))
defineOptions({ name: 'ChartWorkspace' })
const toolbar = ref<HTMLElement>(), overflow = ref(false), atStart = ref(true), atEnd = ref(true)
function measureTools() {
  const node = toolbar.value
  if (!node?.clientWidth) return
  const arrow = node.previousElementSibling as HTMLElement | null
  const space = arrow ? 2 * (arrow.offsetWidth + parseFloat(getComputedStyle(node.parentElement!).columnGap)) : 0
  const available = node.clientWidth + space
  overflow.value = node.scrollWidth > available + 1
  atStart.value = node.scrollLeft < 1
  atEnd.value = node.scrollLeft + node.clientWidth >= node.scrollWidth - 1
}
function scrollTools(direction: number) {
  const node = toolbar.value
  if (node) node.scrollBy({ left: direction * Math.max(60, node.clientWidth - 36) })
}
let resizeTools: ResizeObserver, observeTools: MutationObserver, measureFrame = 0
onMounted(() => {
  resizeTools = new ResizeObserver(() => {
    cancelAnimationFrame(measureFrame)
    measureFrame = requestAnimationFrame(measureTools)
  })
  const track = () => {
    resizeTools.disconnect()
    resizeTools.observe(toolbar.value!)
    for (const item of toolbar.value!.children) resizeTools.observe(item)
  }
  observeTools = new MutationObserver(track)
  observeTools.observe(toolbar.value!, { childList: true })
  track()
})
onBeforeUnmount(() => { cancelAnimationFrame(measureFrame); resizeTools?.disconnect(); observeTools?.disconnect() })
const { theme } = useTheme(), { t } = useI18n()
const chartHost = ref<HTMLElement>(), nativeToolsHost = ref<HTMLElement>(), tradingHost = ref<HTMLElement>(), importFile = ref<HTMLInputElement>()
const { error, setError, clearError } = useRequestError(t)
const loading = ref(true), logs = ref<{ time: number; message: string }[]>([])
const addLog = (message: string) => { logs.value = [{ time: Date.now(), message }, ...logs.value].slice(0, 200) }
function fail(cause: unknown) { setError(cause, 'chartWorkspace.loadFailed'); addLog(cause instanceof Error ? cause.message : String(cause)) }
const namePrompt = ref<InstanceType<typeof WorkspaceNamePrompt>>()
const confirmation=ref<InstanceType<typeof AppConfirmDialog>>()
async function removeLayout(){const item=layouts.value.find(item=>item.id===layoutId.value);if(item&&await confirmation.value?.confirm(item.name))await layoutsController.deleteLayout()}
async function removeScript(){const item=selectedScript.value;if(item&&await confirmation.value?.confirm(item.name))await documents.deleteScript()}
const requestName = (title: string, value: string) => namePrompt.value?.requestName(title, value) ?? Promise.resolve(null)
const confirmTemplate = (name: string, replace = false) => (replace
  ? confirmation.value?.ask({title:cw('replaceIndicatorTemplate',{name}),message:cw('replaceIndicatorTemplateHint'),confirmLabel:cw('save'),destructive:false})
  : confirmation.value?.confirm(name)) ?? Promise.resolve(false)
const symbolSearchSeed = ref('')
const chart = createWorkspaceChart({ host: chartHost, controlsHost: nativeToolsHost, theme, dirty: () => layoutsController.dirty(), refreshQuotes: () => void listsController.refreshQuotes(), onQuote: (id, quote) => listsController.receiveQuote(id, quote), log: addLog, onError: fail,
  viewportDirty: () => layoutsController.viewportDirty(),
  onSymbolSearch: query => { symbolSearchSeed.value = searchOpen.value && searchMode.value === 'chart' ? symbolSearchSeed.value + query : query; searchMode.value = 'chart'; searchOpen.value = true },
})
async function retryPaperStorage() { try { await chart.journal.retry(); await chart.paper.initialize() } catch { /* The journal keeps the save error visible. */ } }
const { workspace, symbols, activeCell, activeSymbolId, activeTimeframe, activeSymbol, backendPeriod, layout, historyText, feedText, feedError, sync, snapshotRun, selectSymbol, setPeriod, setLayout, setSync, returnLive, locateTrade } = chart
const pineProfileContext = () => workspaceProfileContext(chart)
const alertsController = createWorkspaceAlerts({ workspace, symbols, activeCell, replay: chart.replay })
const patternsController = createWorkspacePatterns({ workspace, symbols, activeCell, replay: chart.replay })
const derivativesOpen=ref(false), derivativesMounted=ref(false)
watch(derivativesOpen, open => { if (open) derivativesMounted.value = true })
const panels = useWorkspacePanels({ dirty: () => layoutsController.dirty(), resizeChart: () => workspace.value?.resize() })
const { center, rightOpen, rightWidth, bottomHeight, bottomTab, tradingOpen, bookOpen, bookGrouping, bookQuote, editorMounted, testerMounted, compactWorkspace, watchlistDrawerOpen, maxBottomHeight, watchlistVisible, toggleWatchlist, toggleTrading, toggleBook, toggleBottom, resizeRight, resizeBottom } = panels
const tradingVisible = computed(() => tradingOpen.value && watchlistVisible.value && !chart.replay.open.value)
const bookVisible = computed(() => bookOpen.value && watchlistVisible.value)
const listsController = createSharedWorkspaceWatchlists({ activeSymbolId, requestName, onError: fail })
const { watchlists, watchlistId, watchSymbols, persistWatch } = listsController
const activeQuote = computed(() => listsController.quotes.value[activeSymbolId.value])
const favoriteIndicators = ref<string[]>([])
let restoringInitialLayout = true, pendingList: string | undefined
const ready = reactive({ scripts: false, watchlists: false, layouts: false })
const titles = { scripts: 'myScripts', watchlists: 'watchlists', layouts: 'savedLayouts' }
type Part = keyof typeof ready
const failed = reactive(new Set<Part>()), pending = new Set<Part>()
const documentError = computed(() => failed.size ? cw('unavailableDocuments', { names: [...failed].map(key => cw(titles[key])).join(' / ') }) : '')
function restoreList(id?: string) {
  if (!ready.watchlists) { pendingList = id; return }
  listsController.restoreSelection(id ?? watchlists.value[0]?.id ?? 'default', restoringInitialLayout || !!pendingList)
  pendingList = undefined
}
const layoutsController = createWorkspaceLayouts({
  snapshot: () => {
    const state = chart.snapshot()
    // The first row is only a fallback while lists arrive. Treating it as
    // a user selection would replace the watchlist saved with the layout.
    const selection = restoringInitialLayout ? listsController.selectedId.value ?? 'default' : watchlistId.value
    return state ? { state, ...panels.snapshot(), watchlistId: pendingList ?? selection, favoriteIndicators: favoriteIndicators.value } : undefined
  },
  apply: data => { chart.restore(data); panels.restore(data); restoreList(data.watchlistId); favoriteIndicators.value = data.favoriteIndicators ?? [] },
  requestName, onError: fail,
})
const { layouts, layoutId, saveStatus, saveNow, saveAsLayout } = layoutsController
async function switchLayout(id: string) { if (chart.replay.active.value) await chart.replay.exit(); await layoutsController.switchLayout(id) }
const documents = createPineDocuments({ requestName, openEditor: () => { bottomTab.value = 'editor' }, onError: fail })
const { scripts, scriptId, source, scriptDirty, scriptLoading, scriptConflict, useSavedScript, selectedScript, openScript, saveScript, newScript, importScript, exportScript } = documents
const execution = createPineExecution({ workspace: () => workspace.value, documents, onError: fail, log: addLog, dirty: layoutsController.dirty })
const { executing, scriptRunning, pineError, addPine, cancelPine } = execution
watch(scriptId, () => { pineError.value = null })
watch(watchlistId, () => { layoutsController.dirty(); void nextTick(() => workspace.value?.resize()) })
const capabilities = ref<PineCapabilities>(), capabilitiesOpen = ref(false)
async function showCapabilities() { try { capabilities.value = await chartApi.capabilities(); capabilitiesOpen.value = true } catch (cause) { fail(cause) } }
const searchOpen = ref(false), searchMode = ref<'chart' | 'watchlist' | 'comparison'>('chart')
watch(searchOpen, open => { if (open) void chart.refreshCatalog().catch(fail); else symbolSearchSeed.value = '' })
function pickSearch(id: string) {
  if (searchMode.value === 'watchlist' && !watchSymbols.value.includes(id)) void persistWatch([...watchSymbols.value, id])
  else if (searchMode.value === 'chart') selectSymbol(id)
  else if (searchMode.value === 'comparison') chart.comparisons.add(id)
}
const { dialogRef: capabilitiesDialogRef } = useModalDialog(capabilitiesOpen, () => { capabilitiesOpen.value = false })
const indicatorTrigger = ref<HTMLButtonElement>()
const indicatorsOpen = ref(false)
watch(indicatorsOpen, async (open) => { if (!open) { await nextTick(); indicatorTrigger.value?.focus({ preventScroll: true }) } })
async function editIndicatorScript(id: string) { scriptId.value = id; await openScript(); bottomTab.value = 'editor' }
function toggleFavorite(type: string) { favoriteIndicators.value = favoriteIndicators.value.includes(type) ? favoriteIndicators.value.filter(value => value !== type) : [...favoriteIndicators.value, type]; layoutsController.dirty() }
function addNative(type: string) { try { workspace.value?.context().addNativeIndicator(type); indicatorsOpen.value = false } catch (cause) { fail(cause) } }
let disposed = false, initializing = false, routeActive = true
const isActive = () => routeActive && !disposed
const { otConnected, disconnectOt } = useChartPairing({
  chart, layouts: layoutsController, lists: listsController, documents, alerts: alertsController, ready,
}, {
  loading: computed(() => !workspace.value), active: isActive, fail,
  confirm: () => confirmation.value?.ask({ title:cw('otConnect'), message:cw('otAccess'), confirmLabel:cw('otConnect'), destructive:false }),
})
const applyRouteSelection = useWorkspaceRoute(chart, loading, isActive, fail)
const floatingLabel = computed(() => [symbolName(activeSymbol.value), periodLabel(activeTimeframe.value)].filter(Boolean).join(' · '))
const floating = createChartFloatingWindow({
  title: computed(() => `${floatingLabel.value} · OpenTrading`),
  mount: document => mountFloatingChart(document, { workspace, symbols, theme, label: floatingLabel,
    clock: chart.replay.actualTime, offline: () => !!snapshotRun.value, onError: fail }),
  changed: syncActivity,
  onError: () => fail(new Error(cw('floatingFailed'))),
})
function syncActivity() {
  if (disposed) return
  if (floating.active.value || routeActive && document.visibilityState !== 'hidden') {
    chart.resume(); listsController.resume(); alertsController.resume(); patternsController.setPaused(false)
  } else {
    flushWorkspace()
    chart.pause(true); chart.replay.pause(); listsController.pause(); alertsController.pause(); patternsController.setPaused(true)
  }
}
async function loadPart(key: Part, load: () => Promise<void>) {
  if (disposed || pending.has(key) || ready[key]) return
  pending.add(key)
  failed.delete(key)
  try {
    await load()
    if (disposed) return
    ready[key] = true
    if (key === 'watchlists') {
      if (pendingList) restoreList(pendingList)
      void listsController.refreshQuotes()
    }
  } catch (cause) {
    if (!disposed) { failed.add(key); addLog(cause instanceof Error ? cause.message : String(cause)) }
  } finally {
    pending.delete(key)
    refreshSyncedDocuments()
  }
}
async function startChart() {
  if (workspace.value) return
  try {
    const catalog = await chartApi.symbols()
    if (!disposed) {
      chart.initialize(catalog)
      layoutsController.beginRestore()
    }
  } catch (cause) { if (!disposed) { chart.initializationFailed(); fail(cause) } }
}
async function initialize() {
  if (disposed) return
  void loadPart('scripts', async () => {
    const scripts = await chartApi.documents('scripts')
    if (!disposed) await documents.initialize(scripts)
  })
  void loadPart('watchlists', listsController.loadWatchlists)
  if (initializing || ready.layouts) return
  initializing = true
  if (!workspace.value) { loading.value = true; clearError() }
  // Prefetch in parallel, but only the successful chart attempt may restore
  // a layout. A slow earlier read must not hold the next retry open.
  const layoutsRequest = chartApi.documents('layouts').then(layouts => ({ layouts }), cause => ({ cause }))
  await startChart()
  if (!disposed && workspace.value) {
    await loadPart('layouts', async () => {
      const result = await layoutsRequest
      if ('cause' in result) throw result.cause
      if (disposed) return
      await layoutsController.initialize(result.layouts)
      restoringInitialLayout = false
    })
  }
  initializing = false
  if (!disposed) loading.value = false
}
const { flushWorkspace, refreshSyncedDocuments } = useWorkspaceDocumentSync(
  layoutsController, listsController, documents, () => initializing || pending.size > 0, fail)
onMounted(() => {
  document.addEventListener('visibilitychange', syncActivity)
  syncActivity()
  void initialize().then(refreshSyncedDocuments)
})
onActivated(async () => {
  await nextTick()
  if (disposed) return
  if (!routeActive && (!workspace.value || failed.size)) void initialize().then(refreshSyncedDocuments)
  routeActive = true
  workspace.value?.resize()
  syncActivity()
  void applyRouteSelection().catch(fail)
})
onDeactivated(() => {
  routeActive = false
  syncActivity()
  void layoutsController.saveNow()
})
onBeforeUnmount(() => {
  disposed = true
  floating.dispose()
  document.removeEventListener('visibilitychange', syncActivity)
  patternsController.dispose(); alertsController.dispose(); execution.dispose(); documents.dispose(); listsController.dispose()
  layoutsController.dispose(); chart.dispose()
})
</script>

<style>
.cw-chart-surface{display:flex;flex:1;flex-direction:column;position:relative;min-width:0;min-height:0;overflow:hidden}
body.cw-floating-document{display:flex;width:100vw;height:100dvh;margin:0;overflow:hidden;background:var(--ui-panel);color:var(--ui-text)}
.cw-floating-document>.cw-floating-surface{position:relative;width:100%;height:100%;min-height:0}
.cw-floating-caption{position:absolute;top:8px;left:10px;z-index:6;max-width:calc(100% - 20px);padding:0 4px;margin-left:-4px;border-radius:3px;background:color-mix(in srgb,var(--vela-bg) 85%,transparent);color:var(--vela-fg);font:600 13px/20px var(--vela-font,Arial,sans-serif);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none;user-select:none}
.cw-floating-surface [data-vela-pane-at-top]{transform:translateY(28px)!important}
/* The floating document displays the live canvas stack, without workspace chrome.
   Keep these rules local to PiP so returning restores the existing panel layout. */
.cw-floating-document .vela-workspace>:not(.vela-ws-main),
.cw-floating-document .vela-ws-main>:not(.vela-ws-grid),
.cw-floating-document .vela-cell>:not(:has(>div>canvas)),
.cw-floating-document :is(.cw-trading-controls,.cw-replay-overlay,button,select,input,[role=menu],[role=dialog]){display:none!important}
.cw-chart-attribution:hover,.cw-chart-attribution:focus-visible{text-decoration:underline!important}
.cw-capabilities>div{padding:0 18px 18px;overflow:auto;line-height:1.6}.cw-capabilities h3{font-size:13px;margin:15px 0 7px}.cw-capabilities p{margin:5px 0;color:var(--cw-muted)}
.cw-no-drawing-sync{display:none!important}
.cw-measure-tooltip{position:absolute;z-index:21;pointer-events:none;max-width:calc(100% - 8px);padding:5px 8px;border:1px solid var(--vela-border);border-radius:4px;background:var(--vela-bg);color:var(--vela-fg-muted);font:12px/1.5 var(--vela-font,Arial,sans-serif);white-space:pre-wrap;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.cw-measure-tooltip[hidden]{display:none}
.chart-workspace{--cw-bg:var(--ui-panel);--cw-panel:var(--ui-toolbar);--cw-border:var(--ui-border);--cw-text:var(--ui-text);--cw-muted:var(--ui-muted);--cw-hover:var(--ui-hover);--cw-accent:var(--ui-accent);display:flex;flex-direction:column;height:100%;min-height:400px;background:var(--cw-bg);color:var(--cw-text);font-family:inherit;font-size:13px;overflow:hidden}.chart-workspace.cw-dark{--cw-bg:var(--ui-panel);--cw-panel:var(--ui-toolbar);--cw-border:var(--ui-border);--cw-text:var(--ui-text);--cw-muted:var(--ui-muted);--cw-hover:var(--ui-hover);--cw-accent:var(--ui-accent)}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) :is(button,select,input){font:inherit;color:inherit;background:transparent;border:1px solid transparent;border-radius:4px;min-height:28px}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) button{padding:3px 7px;font-weight:600;cursor:pointer;white-space:nowrap}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) button:hover{background:var(--cw-hover)}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) button:disabled{opacity:.45;cursor:default}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) :is(input,select){border-color:var(--cw-border);padding:4px 7px;background:var(--cw-panel);max-width:100%}.chart-workspace input[type=checkbox]{min-height:0}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) button.active{color:var(--cw-accent);background:var(--cw-hover)}.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) :is(button,select,input):focus-visible{outline:2px solid var(--cw-accent);outline-offset:1px}.cw-header{height:48px;min-height:48px;display:flex;align-items:center;gap:5px;padding:0 10px;border-bottom:1px solid var(--cw-border);background:var(--cw-panel);z-index:4}.cw-symbol{font-weight:600!important;font-size:14px!important}.cw-symbol small{font-weight:500;color:var(--cw-muted);font-size:11px}.cw-periods{display:flex;border-left:1px solid var(--cw-border);border-right:1px solid var(--cw-border);padding:0 5px}.cw-spacer{flex:1}.cw-body{display:flex;flex:1;min-height:0;position:relative}.cw-center{flex:1;min-width:0;display:flex;flex-direction:column;position:relative}.cw-chart-region{position:relative;display:flex;flex:1;min-height:100px;min-width:0;overflow:hidden}.cw-chart{min-height:100px;flex:1;position:relative;overflow:hidden}.cw-search>header,.cw-indicator-picker>header{display:flex;gap:3px;padding:10px;border-bottom:1px solid var(--cw-border);align-items:center;justify-content:space-between}.cw-vertical-resizer{width:4px;background:var(--cw-border);cursor:col-resize;flex-shrink:0}.cw-horizontal-resizer{height:4px;background:var(--cw-border);cursor:row-resize;position:absolute;top:-2px;width:100%;z-index:5}.cw-bottom{flex-shrink:0;display:flex;flex-direction:column;position:relative;border-top:1px solid var(--cw-border);min-height:34px}.cw-bottom-tabs{display:flex;align-items:center;gap:12px;min-height:33px;padding:0 10px;background:var(--cw-panel);border-bottom:1px solid var(--cw-border)}.cw-bottom-tabs small,.cw-version{color:var(--cw-muted)}.cw-feed{font-size:11px;color:var(--cw-muted)}.cw-editor-panel{display:flex;flex:1;min-height:0;flex-direction:column}.cw-editor-panel[style*="display: none"]{display:none}.cw-editor-tools{display:flex;align-items:center;gap:5px;padding:5px 10px;min-height:38px;border-bottom:1px solid var(--cw-border)}.cw-editor-tools select{max-width:260px}.cw-primary{background:var(--cw-accent)!important;color:var(--ui-onAccent)!important;padding:5px 12px!important}.cw-notice{display:flex;gap:10px;align-items:center;background:#703d1a22;color:#c78131;padding:6px 14px;z-index:5}.cw-notice span{flex:1}.cw-loading{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none;background:var(--cw-bg);z-index:3;color:var(--cw-muted)}.cw-log{overflow:auto;padding:10px 16px;color:var(--cw-muted);line-height:1.8}.cw-error{color:#e35b6a;padding:5px 12px}.cw-modal-backdrop{position:fixed;inset:0;background:#0008;z-index:90;display:grid;place-items:center}.cw-search{width:560px;max-width:90vw;height:560px;max-height:85vh;background:var(--cw-bg);border:1px solid var(--cw-border);border-radius:8px;box-shadow:0 20px 80px #0006;display:flex;flex-direction:column}.cw-search>input{margin:12px;min-height:36px}.cw-indicator-picker{position:absolute;left:25%;top:12px;width:310px;z-index:15;background:var(--cw-panel);border:1px solid var(--cw-border);box-shadow:0 10px 35px #0005;padding-bottom:8px}.cw-indicator-picker>input{margin:10px;width:calc(100% - 20px)}.cw-indicator-picker>label{display:flex;align-items:center;gap:6px;margin:0 12px 10px}.cw-indicator-row{display:flex;align-items:center;padding:1px 8px}.cw-indicator-row>button:last-child{flex:1;text-align:left}.cw-chart .vela-workspace{height:100%!important}.cw-chart .vela-topbar{min-height:32px!important}.cw-chart .vela-topbar:empty{display:none}@container app-content (max-width:1250px){.cw-periods button{padding:3px 5px}.cw-version{display:none}.cw-header{gap:2px}}@media(max-width:950px){.cw-vertical-resizer{display:none}.cw-header{overflow-x:auto}.cw-bottom-tabs{gap:3px}}

.cw-icon{display:inline-block;width:18px;height:18px;flex-shrink:0;vertical-align:middle}
.cw-initializing{visibility:hidden}
.cw-header-scroll>.cw-toolbar-action,.cw-sidebar-actions>.cw-toolbar-action{display:inline-flex;align-items:center;justify-content:center;gap:5px}
.chart-workspace .cw-header .cw-sidebar-toggle{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0}
.cw-sidebar-actions { display: flex; align-items: center; align-self: stretch; gap: 5px; padding-left: 6px; background: var(--cw-panel); }
.cw-starred{fill:currentColor}
.chart-workspace :is(.cw-header,.cw-bottom,.cw-notice,.cw-indicator-picker,.cw-modal-backdrop) :is(button,select,input):focus-visible,.chart-workspace summary:focus-visible{outline:2px solid var(--cw-accent);outline-offset:1px}
.cw-symbol{display:inline-flex;align-items:center;gap:5px}
.cw-header-scroll>.cw-layout{white-space:nowrap}
.cw-header{flex-wrap:nowrap;flex-shrink:0;height:48px;padding-block:5px;overflow:visible}
.cw-header>*{flex-shrink:0}
.cw-header>.cw-header-scroll{display:flex;flex:1 1 auto;align-items:center;gap:inherit;min-width:0;height:100%;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;overscroll-behavior-inline:contain}
.cw-header-scroll>*{flex-shrink:0}
.cw-header-scroll>.cw-spacer{flex:1 1 auto}
.cw-header-scroll>select{max-width:160px}
.cw-header button.active{font-weight:700}
.cw-header{position:relative}
.cw-bottom-tabs>small{font-size:11px}
.cw-search>header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid var(--cw-border)}
.cw-bottom-tabs{min-width:0}
.cw-bottom-tabs>button{flex-shrink:0}
.cw-editor-tools{flex-wrap:wrap;flex-shrink:0}
.cw-indicator-picker{max-width:calc(100% - 24px);left:50%;transform:translateX(-50%);max-height:calc(100% - 24px);overflow:auto}
@media(max-width:767px){
  .chart-workspace{min-height:0}
  .cw-header{min-height:44px}
  .cw-header button,.cw-header select{min-height:36px}
  .cw-bottom-tabs{overflow-x:auto;overscroll-behavior-inline:contain;min-height:40px}
  .cw-bottom-tabs>.cw-spacer,.cw-bottom-tabs>.cw-feed,.cw-bottom-tabs>small{display:none}
  .cw-bottom-tabs>button{min-height:36px;padding-inline:10px}
  .cw-search>input{min-height:44px}
  .cw-notice{flex-wrap:wrap}
  .cw-notice span{flex-basis:100%;overflow-wrap:anywhere}
}

.chart-workspace{min-height:0}
.cw-body{position:relative;overflow-y:auto}
.cw-chart .vela-widget-bottombar{min-width:0;overflow:visible}
.cw-chart .vela-widget-bottombar>*{flex-shrink:0}
.cw-chart .vela-widget-bottombar>.cw-bottom-shortcuts{display:flex;align-items:center;gap:2px;flex:1 1 0;min-width:0;height:100%;overflow-x:auto;scrollbar-width:none;overscroll-behavior-inline:contain}
.cw-chart .cw-bottom-shortcuts::-webkit-scrollbar{display:none}
.cw-chart .cw-bottom-shortcuts>*{flex-shrink:0}
.cw-chart .cw-bottom-shortcuts>.vela-bb-spacer{flex:0 0 auto;overflow:visible}
.cw-chart .cw-bottom-shortcuts .cw-indicator-shortcuts{overflow:visible}
.cw-chart .vela-ot-row[data-selected]{box-shadow:none}
.cw-chart .vela-statusline .vela-sl-meta{display:none!important}
.cw-chart .vela-ws-grid[data-multi='1'] .vela-cell[data-active='1']::after{border:1px solid var(--ui-borderStrong)}
.cw-chart .vela-sl-identity>select.cw-cell-timeframe{flex:none;field-sizing:content;width:auto;max-width:none;min-height:24px;padding:0 2px;padding-inline-end:20px!important;background-position:right 3px center!important;border:1px solid transparent;border-radius:4px;background-color:transparent;color:var(--vela-fg-muted);font:inherit;cursor:pointer}
.cw-chart .vela-sl-identity>select.cw-cell-timeframe:hover{background:var(--vela-hover);color:var(--vela-fg)}
.cw-chart .vela-sl-identity>select.cw-cell-timeframe:focus-visible{outline:2px solid var(--vela-focus);outline-offset:1px}
.cw-cell-timeframe option{background:var(--vela-bg);color:var(--vela-fg)}
.cw-cell-timeframe option{background:var(--cw-panel);color:var(--cw-text)}
/* Wheel zoom and the context-menu reset keep navigation off the plot. */
.cw-chart div:has(> .vela-cc-btn){display:none!important}
.cw-chart .vela-dtb svg[data-cw-drawing-icon],.cw-chart .vela-dtb-flyout svg[data-cw-drawing-icon]{width:100%;height:100%}
.cw-chart .vela-dtb-flyout .vela-dtb-item{min-height:34px;gap:10px!important;padding:6px 12px!important}
.cw-chart .vela-dtb-flyout .vela-dtb-item>span:first-child:has(svg[data-cw-drawing-icon]){width:24px!important;height:24px!important}
.cw-chart .vela-widget-style svg[data-cw-drawing-icon]{width:24px;height:24px}
.cw-chart :is(.vela-sl-avatar,.vela-ot-avatar,.vela-sp-avatar) img{object-fit:contain!important;object-position:center;border-radius:0!important}
.cw-chart :is(.vela-sl-avatar,.vela-ot-avatar,.vela-sp-avatar):has(img){border-radius:0;overflow:visible;background:transparent}
.cw-native-tools{display:flex;align-items:center;flex:0 0 auto;min-width:0;max-width:100%}
.cw-native-tools:empty{display:none}
.cw-native-tools .vela-widget-topbar{padding:0;border:0;gap:4px;min-height:32px}
.cw-native-tools .vela-widget-topbar button{display:inline-flex;align-items:center;justify-content:center;flex:0 0 32px;width:32px;height:32px;min-height:32px;padding:0;border:0}
.cw-native-tools .vela-widget-topbar .vela-icon{width:18px;height:18px;font-size:18px}
.cw-native-tools svg[data-cw-drawing-icon]{width:100%;height:100%}
.cw-native-tools .vela-topbar-right{margin-left:4px;padding-left:4px;border-left:1px solid var(--ui-border)}
.cw-native-tools .vela-topbar-right:empty{display:none}
@media(pointer:coarse){.cw-header{height:56px;min-height:56px}.cw-native-tools .vela-widget-topbar button{width:44px;height:44px;min-height:44px;flex-basis:44px}}
/* Keep Vela cards stable between sections; override its inline shell minimum
   so short windows scroll the fields rather than push the footer out of view. */
@media(max-width:950px){
  .cw-chart .vela-panel{position:absolute;right:0;inset-block:0;z-index:12;max-width:calc(100% - 48px);box-shadow:-6px 0 20px #0002}
}

.cw-loading.cw-restoring{background:transparent;place-items:end center;padding-bottom:32px}
.chart-workspace .cw-header .cw-scroll{display:grid;place-items:center;width:24px;padding:0;height:32px;color:var(--cw-muted)}
.chart-workspace .cw-editor-tools,.cw-bottom-tabs{flex-wrap:nowrap;white-space:nowrap;overflow-x:auto;overscroll-behavior-inline:contain;scrollbar-width:thin;flex-shrink:0}
.chart-workspace .cw-editor-tools>*{flex-shrink:0}
.chart-workspace .cw-editor-tools select{max-width:min(240px,45vw)}
@media(max-width:1100px){
  .chart-workspace .cw-header{padding-inline:4px;gap:2px}
  .chart-workspace .cw-sidebar-actions{gap:1px;padding-left:2px;border-left:1px solid var(--cw-border)}
  .chart-workspace .cw-header .cw-toolbar-action:has(.cw-icon){min-width:32px;padding-inline:4px}
  .cw-header .cw-toolbar-action:has(.cw-icon)>span{display:none}
  .cw-header .cw-periods .cw-period-favorites{display:none}
  .cw-header .cw-periods .sr-only{position:static;clip:auto;clip-path:none;overflow:visible;width:auto;height:auto;margin:0}
}
@media(max-width:600px){
  .cw-header .cw-symbol small,.cw-header .cw-symbol .cw-icon{display:none}
  .chart-workspace .cw-header .cw-symbol{max-width:30vw;overflow:hidden;display:block;text-overflow:ellipsis;padding-inline:3px}
  .chart-workspace .cw-header .cw-scroll{width:21px}
  .chart-workspace .cw-bottom-tabs,.chart-workspace .cw-editor-tools{padding-inline:4px;gap:2px}
}
</style>
