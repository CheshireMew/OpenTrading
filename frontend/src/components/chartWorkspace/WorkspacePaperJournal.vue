<template>
  <section class="paper-journal" :aria-label="cw('paperJournal')" :aria-busy="queryLoading">
    <header class="paper-tools">
      <select v-model="mode" :aria-label="cw('paperMode')"><option value="">{{ cw('paperAllModes') }}</option><option value="paper">{{ cw('paperTrading') }}</option><option value="replay">{{ cw('replay') }}</option></select>
      <select v-model="symbol" :aria-label="cw('selectSymbol')"><option value="">{{ cw('paperAllSymbols') }}</option><option v-for="info in symbols" :key="info.id" :value="info.id">{{ symbolName(info) }} · {{ workspaceMarketLabel(info.id) }}</option></select>
      <select v-model="state" :aria-label="cw('paperState')"><option value="">{{ cw('paperAllStates') }}</option><option v-for="item in states" :key="item" :value="item">{{ cw('paperState_'+item) }}</option></select>
      <label>{{ cw('start') }} <input v-model="from" type="date" :aria-label="cw('paperFrom')" /></label><label>{{ cw('end') }} <input v-model="to" type="date" :aria-label="cw('paperTo')" /></label>
      <span class="paper-spacer" />
      <button type="button" :disabled="busy || !filtered.length" @click="copyReview">{{ cw('paperCopyReview') }}</button>
      <button type="button" :disabled="busy || !filtered.length" @click="download">{{ cw('paperExport') }}</button>
      <button type="button" :disabled="busy || imported" @click="fileInput?.click()">{{ cw('browserBackupImport') }}</button>
      <button v-if="imported" type="button" @click="reload">{{ cw('browserBackupApply') }}</button>
      <input ref="fileInput" type="file" hidden accept=".json,application/json" @change="restore" />
    </header>
    <div class="paper-body">
      <BinancePositionRisk v-if="mode !== 'replay' && positions.length" :positions="positions" :items="items"
        :time="asOf ? formatDateTime(asOf) : ''" />
      <AppFeedback :message="status" kind="success" :action-label="imported?cw('browserBackupApply'):undefined" @action="reload" />
      <AppFeedback :message="messageText(error)" />
      <label v-if="reviewText" class="paper-review">{{ cw('paperManualCopy') }}<textarea ref="reviewArea" readonly :value="reviewText" rows="5" @focus="reviewArea?.select()" /></label>
      <div v-if="summary.length" class="paper-metrics">
        <div v-for="metric in summary" :key="metric.mode+':'+metric.unit"><strong :class="profitClass(metric.realized)">{{ formatNumber(metric.realized) }} {{ unitLabel(metric.unit) }}</strong><span>{{ cw(metric.mode==='paper'?'paperTrading':'replay') }} · {{ cw('replayRealized') }} · {{ cw('paperClosedCount',{count:metric.closed}) }} · {{ cw('paperWinRate') }} {{ metric.winRate === null ? '—' : formatNumber(metric.winRate*100,1)+'%' }}</span></div>
      </div>
      <div v-if="!filtered.length" class="paper-empty">{{ cw(journal.records.value.length ? 'paperNoMatches' : 'paperEmpty') }}</div>
      <div v-else class="paper-content" :class="{'paper-has-detail':!!selected}">
        <div class="paper-list">
          <div class="paper-table-scroll"><table><thead><tr><th>{{ cw('selectSymbol') }}</th><th>{{ cw('paperMode') }}</th><th>{{ cw('paperState') }}</th><th>{{ cw('replaySide') }}</th><th>{{ cw('paperOpenedAt') }}</th><th>{{ cw('replayEntry') }}</th><th>{{ cw('replayQuantity') }}</th><th>{{ cw('replayRealized') }}</th><th>{{ cw('paperNote') }}</th></tr></thead>
            <tbody><tr v-for="row in pageRows" :key="row.id" :class="{selected:row.id===selectedId}"><td><button type="button" :aria-expanded="selectedId===row.id" :title="cw('paperViewDetails')" @click="selectedId=selectedId===row.id?'':row.id">{{ symbolName(row.symbol) }} <small>{{ workspaceMarketLabel(row.symbol.id) }}</small></button></td><td>{{ cw(row.mode==='paper'?'paperTrading':'replay') }}</td><td>{{ cw('paperState_'+row.state) }}</td><td :class="row.side===1?'paper-profit':'paper-loss'">{{ cw(row.side===1?'replayBuy':'replaySell') }}</td><td>{{ formatDateTime(entryTime(row)) }}</td><td>{{ formatNumber(entryPrice(row),8) }}</td><td>{{ formatQuantity(row.quantity) }}</td><td :class="profitClass(row.profit)">{{ formatNumber(row.profit) }} {{ unitLabel(row.unit) }}</td><td class="paper-note-preview" :title="row.note">{{ row.note || '—' }}</td></tr></tbody>
          </table></div>
          <footer class="paper-pagination"><button type="button" :disabled="page===0" @click="page--">{{ cw('previous') }}</button><span>{{ filtered.length ? page*pageSize+1 : 0 }}–{{ Math.min((page+1)*pageSize,filtered.length) }} / {{ filtered.length }}</span><button type="button" :disabled="(page+1)*pageSize>=filtered.length" @click="page++">{{ cw('next') }}</button></footer>
        </div>
        <aside v-if="selected" class="paper-detail" :aria-label="cw('paperViewDetails')">
          <header><strong>{{ symbolName(selected.symbol) }} · {{ cw('paperState_'+selected.state) }}</strong><button type="button" :aria-label="cw('close')" @click="selectedId=''">×</button></header>
          <dl><dt>{{ cw('paperOrderType') }}</dt><dd>{{ cw(selected.placed.kind==='market'?'paperMarketOrder':selected.placed.kind==='stop'?'paperStopOrder':'paperLimitOrder') }} · {{ selected.timeframe }}</dd><dt>{{ cw('paperPlacedAt') }}</dt><dd>{{ formatDateTime(selected.placed.createdAt) }}</dd><template v-if="selected.state==='closed'"><dt>{{ cw('replayTime') }}</dt><dd>{{ formatDateTime(selected.fills[selected.fills.length-1]?.exitedAt) }}</dd></template><template v-if="selected.position"><dt>{{ cw('paperRemaining') }}</dt><dd>{{ formatQuantity(selected.position.quantity) }}</dd></template></dl>

          <label class="paper-note-label">{{ cw('paperNote') }}<textarea v-model="drafts[selected.id]" rows="4" :placeholder="cw('paperNotePlaceholder')" /></label>
          <button type="button" :disabled="busy || drafts[selected.id]===selected.note" @click="saveNote">{{ cw('save') }}</button>
          <dl><dt>{{ cw('paperFeesPaid') }}</dt><dd>{{ formatNumber(recordEntries(selected).reduce((sum,entry)=>sum+(entry.fee??0),0)+selected.fills.reduce((sum,fill)=>sum+(fill.exitFee??0),0),8) }} {{ unitLabel(paperUnit(selected)) }}</dd><dt>{{ cw('paperFundingPaid') }}</dt><dd>{{ formatNumber((selected.funding??[]).reduce((sum,row)=>sum+row.payment,0),8) }} {{ unitLabel(paperUnit(selected)) }}</dd></dl>
          <dl v-if="priceCosts.spread||priceCosts.slippage||priceCosts.impact"><dt>{{ cw('paperSpreadCost') }}</dt><dd>{{ formatNumber(priceCosts.spread,8) }} {{ unitLabel(paperUnit(selected)) }}</dd><dt>{{ cw('paperSlippageCost') }}</dt><dd>{{ formatNumber(priceCosts.slippage,8) }} {{ unitLabel(paperUnit(selected)) }}</dd><dt>{{ cw('paperImpactCost') }}</dt><dd>{{ formatNumber(priceCosts.impact,8) }} {{ unitLabel(paperUnit(selected)) }}</dd></dl>
          <div v-if="selected.funding?.length" class="paper-fills"><h3>{{ cw('paperEvent_funding') }}</h3><article v-for="payment in selected.funding" :key="payment.id"><div>{{ formatDateTime(payment.time) }} · {{ formatNumber(payment.rate*100,6) }}%</div><div>{{ formatQuantity(payment.quantity) }} × {{ formatNumber(payment.markPrice,8) }} <strong>{{ formatNumber(payment.payment,8) }} {{ unitLabel(paperUnit(selected)) }}</strong></div></article></div>
          <div v-if="recordEntries(selected).length" class="paper-fills"><h3>{{ cw('paperEntryFills') }}</h3><article v-for="entry in recordEntries(selected)" :key="entry.fillId??entry.orderId"><div>{{ formatDateTime(entry.time) }} · {{ cw(entry.kind==='market'?'paperMarketOrder':entry.kind==='stop'?'paperStopOrder':'paperLimitOrder') }}</div><div>{{ formatQuantity(entry.quantity) }} × {{ formatNumber(entry.price,8) }}<small v-if="entry.execution"> · {{ cw(entry.execution.book?'paperBookReferencePrice':'paperReferencePrice') }} {{ formatNumber(entry.execution.referencePrice,8) }}</small></div><BookFillDetails :book="entry.execution?.book" /></article></div>
          <div v-if="selected.fills.length" class="paper-fills"><h3>{{ cw('paperFills') }}</h3><article v-for="(fill,index) in selected.fills" :key="index"><div>{{ formatDateTime(fill.exitedAt) }} · {{ cw(fill.reason==='tp'?'replayTP':fill.reason==='sl'?'replaySL':fill.reason==='liquidation'?'paperLiquidation':'replayClose') }}</div><div>{{ formatQuantity(fill.quantity) }} × {{ formatNumber(fill.exit,8) }}<small v-if="fill.exitExecution"> · {{ cw(fill.exitExecution.book?'paperBookReferencePrice':'paperReferencePrice') }} {{ formatNumber(fill.exitExecution.referencePrice,8) }}</small> <strong :class="profitClass(fill.profit)">{{ formatNumber(fill.profit) }} {{ unitLabel(paperUnit(selected)) }}</strong></div><BookFillDetails :book="fill.exitExecution?.book" /></article></div>
          <details class="paper-events"><summary>{{ cw('paperEvents') }} · {{ selected.events.length }}</summary><article v-for="(event,index) in selected.events" :key="index"><div><time>{{ formatDateTime(event.time) }}</time> · {{ cw('paperEvent_'+event.type) }}</div><div v-if="event.order">{{ formatNumber(event.order.price,8) }} × {{ formatQuantity(event.order.quantity) }}<span v-for="exit in event.order.exits" :key="exit.target"> · {{ cw(exit.kind==='tp'?'replayTP':'replaySL') }} {{ formatNumber(exit.price,8) }}{{ exit.quantity ? ' × '+formatQuantity(exit.quantity) : '' }}</span></div></article></details>
        </aside>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import AppFeedback from '@/components/AppFeedback.vue'
import BookFillDetails from './BookFillDetails.vue'
import BinancePositionRisk from '@/components/market/BinancePositionRisk.vue'
import { paperPositions } from '@/modules/market/binanceLinkage'
import { useBinanceLinkage } from '@/modules/market/useBinanceLinkage'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { PaperJournal } from '@/modules/chartWorkspace/paperJournal'
import { paperJournalExport, paperSummary, paperUnit, recordProfit, recordEntries, recordQuantity,recordPriceCosts, type PaperRecord, type PaperState } from '@/modules/chartWorkspace/paperJournalModel'
import { cw, formatNumber, messageText, symbolName, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'
import { replayDateTime } from '@/modules/chartWorkspace/replayModel'
import { formatQuantity } from '@/modules/chartWorkspace/replayQuantity'
import { useDateTime } from '@/composables/useDateTime'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { paperStore } from '@/modules/personal/browserPaperStore'
import type { PaperHistoryRow } from '@/modules/personal/paperHistory'

const props = defineProps<{ journal: PaperJournal }>()
const journal = props.journal, { timezone, formatDateTime } = useDateTime()
const mode = ref(''), symbol = ref(''), state = ref(''), from = ref(''), to = ref(''), page = ref(0), pageSize = 50
const positions = computed(() => paperPositions(journal.records.value))
const { items, asOf } = useBinanceLinkage(computed(() => mode.value === 'replay' ? [] : positions.value.map(p => p.key)))
rememberPreferences('paper-journal', { mode, symbol, state, from, to })
const busy = ref(false), error = ref(''), status = ref(''), imported = ref(false), selectedId = ref('')
const fileInput = ref<HTMLInputElement>(), reviewArea = ref<HTMLTextAreaElement>(), reviewText = ref('')
const drafts = reactive<Record<string,string>>({})
const states: PaperState[] = ['pending', 'open', 'closed', 'cancelled', 'interrupted', 'rejected']
const history = ref<Awaited<ReturnType<typeof paperStore.history>>>()
const queryLoading = ref(false)
const symbols = computed(() => history.value?.symbols ?? [])
const entryTime = (row: PaperHistoryRow) => row.entryAt
const entryPrice = (row: PaperHistoryRow) => row.entryPrice
const filter = computed(() => ({ mode: mode.value, symbolId: symbol.value, state: state.value,
  from: from.value ? replayDateTime(from.value+'T00:00',timezone.value) : undefined,
  to: to.value ? replayDateTime(to.value+'T23:59',timezone.value)+60_000 : undefined }))
const filtered = computed(() => ({ length: history.value?.count ?? 0 }))
const pageRows = computed(() => history.value?.rows ?? [])
const summary = computed(() => history.value?.summary ?? [])
const selected = ref<PaperRecord>()
let queryVersion = 0, detailVersion = 0
watch([filter, page, journal.historyVersion, journal.available], async () => {
  const version = ++queryVersion
  queryLoading.value = true
  try {
    await journal.ready
    const result = await paperStore.history(filter.value, page.value*pageSize, pageSize)
    if (version === queryVersion) history.value = result
  } catch (cause) { if (version === queryVersion) error.value = String(cause) }
  finally { if (version === queryVersion) queryLoading.value = false }
}, { immediate: true })
watch([selectedId, journal.historyVersion], async () => {
  const version = ++detailVersion, id = selectedId.value
  if (!id) { selected.value = undefined; return }
  try {
    const row = await paperStore.get(id)
    if (version !== detailVersion) return
    selected.value = row
    if (row && !(id in drafts)) drafts[id] = row.note
  } catch (cause) { if (version === detailVersion) error.value = String(cause) }
})
onBeforeUnmount(() => { queryVersion++; detailVersion++ })
const priceCosts=computed(()=>selected.value?recordPriceCosts(selected.value):{spread:0,slippage:0,impact:0})
const profitClass = (value: number) => value>0?'paper-profit':value<0?'paper-loss':''
const unitLabel = (unit: string) => unit.startsWith('points:') ? (symbols.value.find(info => info.id===unit.slice(7))?.name ?? '')+' '+cw('points') : unit
const reload = () => window.location.reload()
watch([mode,symbol,state,from,to], () => { page.value=0; selectedId.value=''; status.value=''; reviewText.value='' })
watch(() => filtered.value.length, count => { page.value=Math.min(page.value,Math.max(0,Math.ceil(count/pageSize)-1)) })
async function act(work: () => Promise<void>) {
  busy.value=true; error.value=''; status.value=''
  try { await work() } catch(cause) { error.value=cause instanceof Error?cause.message:String(cause) }
  finally { busy.value=false }
}
function saveNote() { return act(async () => { if(selected.value) { await journal.saveNote(selected.value.id,drafts[selected.value.id] ?? ''); status.value=cw('saved') } }) }
function download() { return act(async () => {
  await journal.flush().catch(() => {})
  const rows = await paperStore.filtered(filter.value)
  const url=URL.createObjectURL(new Blob([JSON.stringify(paperJournalExport(rows),null,2)],{type:'application/json'})), link=document.createElement('a')
  link.href=url; link.download='opentrading-paper-journal-'+new Date().toISOString().slice(0,10)+'.json'; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000)
  status.value=cw('paperExported',{count:filtered.value.length})
}) }
function copyReview() { return act(async () => {
  await journal.flush().catch(() => {})
  const text=cw('paperReviewRequest')+'\n\n'+JSON.stringify(paperJournalExport(await paperStore.filtered(filter.value)),null,2)
  try { if(!navigator.clipboard?.writeText)throw new Error(); await navigator.clipboard.writeText(text); status.value=cw('paperCopied'); reviewText.value='' }
  catch { reviewText.value=text; await nextTick(); reviewArea.value?.focus(); reviewArea.value?.select() }
}) }
async function restore(event: Event) {
  const input=event.target as HTMLInputElement, file=input.files?.[0]
  if(!file)return
  await act(async () => { const count=await journal.importRecords(await file.text()); imported.value=true; status.value=cw('paperImported',{count}) })
  input.value=''
}
</script>

<style scoped>
.paper-journal{display:flex;flex:1;flex-direction:column;min-height:0;color:var(--cw-text);font-size:12px}.paper-tools{display:flex;flex-wrap:wrap;align-items:center;gap:7px;padding:8px 12px;border-bottom:1px solid var(--cw-border)}.paper-tools label{display:flex;align-items:center;gap:5px;color:var(--cw-muted)}.paper-journal button,.paper-journal select,.paper-journal input,.paper-journal textarea{font:inherit;color:inherit;background:var(--cw-input);border:1px solid var(--cw-border);border-radius:4px;padding:5px 8px;box-sizing:border-box}.paper-journal select{max-width:230px}.paper-journal button{cursor:pointer;white-space:nowrap}.paper-journal button:hover{background:var(--cw-hover)}.paper-journal button:disabled{opacity:.45;cursor:default}.paper-journal :is(button,select,input,textarea):focus-visible{outline:2px solid var(--ui-blue);outline-offset:1px}.paper-spacer{flex:1}.paper-body{overflow:auto;min-height:0;flex:1;padding:10px 12px}.paper-hint{margin:0 0 10px;color:var(--cw-muted);line-height:1.6}.paper-error{color:var(--ui-negative);margin:8px 0}.paper-metrics{display:flex;flex-wrap:wrap;gap:12px 28px;margin:12px 0 16px}.paper-metrics>div{display:grid;gap:5px}.paper-metrics strong{font-size:17px;font-weight:600;font-variant-numeric:tabular-nums}.paper-metrics span{color:var(--cw-muted);font-size:11px}.paper-empty{display:grid;place-items:center;padding:30px 12px;color:var(--cw-muted);text-align:center;line-height:1.7}.paper-content{display:grid;gap:16px}.paper-has-detail{grid-template-columns:minmax(0,1fr) minmax(260px,320px)}.paper-list{min-width:0}.paper-table-scroll{overflow:auto}.paper-journal table{width:100%;border-collapse:collapse;white-space:nowrap;text-align: left;font-variant-numeric:tabular-nums}.paper-journal th,.paper-journal td{padding:8px 10px;border-bottom:1px solid var(--cw-border)}.paper-journal th{font-weight:500;color:var(--cw-muted);font-size:11px}.paper-journal th:first-child,.paper-journal td:first-child{text-align:left;padding-left:0}.paper-journal tr.selected{background:var(--cw-hover)}.paper-journal td button{display:grid;gap:3px;text-align:left;border:0;background:transparent;padding:0;color:var(--cw-text)}.paper-journal td button small{color:var(--cw-muted);font-size:10px}.paper-note-preview{max-width:140px;text-overflow:ellipsis;overflow:hidden}.paper-profit{color:var(--ui-positive)}.paper-loss{color:var(--ui-negative)}.paper-pagination{display:flex;justify-content:flex-end;align-items:center;gap:12px;padding:12px 0;color:var(--cw-muted)}.paper-detail{padding-left:16px;border-left:1px solid var(--cw-border);min-width:0}.paper-detail>header{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:14px}.paper-detail>header button{border:0;background:transparent;font-size:20px;padding:0 5px}.paper-detail dl{display:grid;grid-template-columns:auto 1fr;gap:8px 12px;margin:0 0 14px}.paper-detail dt{color:var(--cw-muted)}.paper-detail dd{margin:0;text-align: left;overflow-wrap:anywhere}.paper-note-label,.paper-review{display:grid;gap:7px;margin-bottom:8px;color:var(--cw-muted)}.paper-journal textarea{width:100%;resize:vertical;line-height:1.6;white-space:pre-wrap}.paper-detail h3{font-size:12px;font-weight:600;margin:16px 0 4px}.paper-detail article{line-height:1.7;overflow-wrap:anywhere;padding:8px 0;border-bottom:1px solid var(--cw-border);font-variant-numeric:tabular-nums}.paper-fills strong{display:inline-block;margin-inline-start:8px}.paper-events{margin-top:16px}.paper-events summary{cursor:pointer;color:var(--cw-muted)}.paper-events article>div+div{color:var(--cw-muted)}@media(max-width:1100px){.paper-has-detail{grid-template-columns:minmax(0,1fr)}.paper-detail{border-left:0;border-top:1px solid var(--cw-border);padding:16px 0 0}}@media(max-width:600px){.paper-tools{gap:6px}.paper-tools select{max-width:calc(50% - 6px)}.paper-spacer{display:none}.paper-tools input{min-width:0;max-width:140px}}
</style>
