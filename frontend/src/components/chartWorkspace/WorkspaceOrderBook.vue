<template>
  <section class="cw-book" :aria-label="cw('orderBook')">
    <header>
      <div class="cw-book-title"><strong>{{ cw('orderBook') }}</strong><span :title="symbol ? symbolName(symbol) + ' · ' + workspaceMarketLabel(symbol.id) : undefined">{{ symbolName(symbol) }}<template v-if="symbol"> · {{ workspaceMarketLabel(symbol.id) }}</template></span></div>
      <slot name="actions" />
    </header>
    <div class="cw-book-controls">
      <label>{{ cw('bookGrouping') }}<select v-model.number="multiple"><option v-for="value in BOOK_GROUPINGS" :key="value" :value="value">{{ value }}×</option></select></label>
      <select v-model="quote" :aria-label="cw('bookQuantityMode')"><option :value="false">{{ cw('bookQuantity') }} ({{ base }})</option><option :value="true">{{ cw('bookAmount') }} ({{ symbol?.currency }})</option></select>
      <label class="cw-book-refresh">{{ cw('bookRefresh') }}<select v-model.number="refreshInterval" :aria-label="cw('bookRefreshInterval')"><option v-for="value in BOOK_DISPLAY_INTERVALS" :key="value" :value="value">{{ cw('bookRefreshSeconds',{seconds:value/1000}) }}</option></select></label>
    </div>
    <p v-if="blocked||!ladder" class="cw-book-status" role="status">{{ blocked||notice }}</p>
    <template v-if="ladder&&!blocked">
      <div class="cw-book-columns"><span>{{ cw('bookPrice') }} ({{ symbol?.currency }})</span><span>{{ cw(quote?'bookAmount':'bookQuantity') }}</span><span>{{ cw('bookCumulative') }}</span></div>
      <div class="cw-book-ladder">
        <div class="cw-book-side cw-book-asks"><div v-for="(row,index) in ladder.asks" :key="index" class="cw-book-row cw-book-ask" :style="bar(row.total)"><span>{{ row.price }}</span><span>{{ formatNumber(quote?row.notional:row.quantity,6) }}</span><span>{{ formatNumber(row.total,6) }}</span></div></div>
        <div class="cw-book-current">
          <strong class="cw-book-last" :class="{ 'cw-book-up': (shownChange ?? 0) > 0, 'cw-book-down': (shownChange ?? 0) < 0 }" :aria-label="cw('lastPrice')">{{ formatNumber(shownPrice,8) }}</strong>
          <div class="cw-book-spread"><span>{{ cw('bookSpread') }} {{ formatNumber(ladder.spread,10) }}</span><span>{{ formatNumber(ladder.spreadPercent,4) }}%</span></div>
        </div>
        <div class="cw-book-side cw-book-bids"><div v-for="(row,index) in ladder.bids" :key="index" class="cw-book-row cw-book-bid" :style="bar(row.total)"><span>{{ row.price }}</span><span>{{ formatNumber(quote?row.notional:row.quantity,6) }}</span><span>{{ formatNumber(row.total,6) }}</span></div></div>
      </div>
      <footer><span>{{ cw('bookTop20') }}</span><span class="cw-book-connection" role="status" :title="notice">{{ notice }}</span><time>{{ formatDate(state.book!.receivedAt,true) }}</time></footer>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, onActivated, onDeactivated, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { ChartSymbol } from '@/modules/chartWorkspace/api'
import { BASE } from '@/modules/chartWorkspace/api'
import { BOOK_GROUPINGS, BOOK_DISPLAY_INTERVALS, aggregateBook, connectOrderBook, createBookDisplay, type BookState } from '@/modules/chartWorkspace/orderBook.mjs'
import { rememberPreferences } from '@/composables/rememberPreferences'
import { cw, formatDate, formatNumber, symbolName, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'

const props=defineProps<{symbol?:ChartSymbol;price?:number|null;change?:number|null;active:boolean;replay:boolean}>()
const multiple=defineModel<number>('grouping',{default:1}),quote=defineModel<boolean>('quote',{default:false})
const refreshInterval=ref(1000)
rememberPreferences('order-book', { refreshInterval }, { refreshInterval: value=>BOOK_DISPLAY_INTERVALS.includes(value) })
const clock=ref(Date.now()),hidden=ref(document.hidden)
const shownPrice=ref(props.price),shownChange=ref(props.change)
const refreshQuote=()=>{shownPrice.value=props.price;shownChange.value=props.change}
const awake=ref(true)
onActivated(()=>{awake.value=true});onDeactivated(()=>{awake.value=false})
const state=shallowRef<BookState>({status:'connecting',observedAt:Date.now()})
// Keep display snapshots by instrument. A transport status must not erase the
// last readable ladder, or put one instrument's prices under another's name.
const snapshots=new Map<string,BookState>()
const display=createBookDisplay({interval:refreshInterval.value,publish:value=>{
  const previous=snapshots.get(props.symbol?.id??'')
  state.value=value.book?value:{...value,book:previous?.book,observedAt:previous?.observedAt??value.observedAt}
  clock.value=Date.now()
}})
const supported=computed(()=>props.symbol?.exchange==='binance'&&['spot','usdm'].includes(props.symbol.market))
const base=computed(()=>String(props.symbol?.metadata?.basecurrency??(props.symbol?.symbol.endsWith(props.symbol.currency)?props.symbol.symbol.slice(0,-props.symbol.currency.length):props.symbol?.symbol)??''))
const blocked=computed(()=>props.replay?cw('bookReplayUnavailable'):!supported.value?cw('bookUnsupported'):'')
const notice=computed(()=>hidden.value||!props.active||!awake.value?cw('bookPaused'):state.value.status!=='live'?cw('book'+state.value.status):clock.value-state.value.observedAt>5000?cw('bookStale'):'')
const ladder=computed(()=>{
  if(!state.value.book)return undefined
  try{return aggregateBook(state.value.book,Number(props.symbol?.metadata?.mintick)||0.01,multiple.value,quote.value)}catch{return undefined}
})
const maximum=computed(()=>{const asks=ladder.value?.asks??[],bids=ladder.value?.bids??[];return Math.max(asks[asks.length-1]?.total??0,bids[bids.length-1]?.total??0,1e-30)})
const bar=(total:number)=>({'--book-fill':Math.min(100,total/maximum.value*100)+'%'})
let stop:(()=>void)|undefined
const visibility=()=>{hidden.value=document.hidden}
document.addEventListener('visibilitychange',visibility)
watch(hidden,value=>{display.setPaused(value);if(!value){clock.value=Date.now();refreshQuote()}},{immediate:true,flush:'sync'})
let timer:ReturnType<typeof setInterval>|undefined
watch(refreshInterval,value=>{
  display.setInterval(value)
  clearInterval(timer)
  timer=setInterval(()=>{if(!hidden.value&&awake.value&&props.active){clock.value=Date.now();refreshQuote()}},value)
  if(!hidden.value&&awake.value&&props.active)refreshQuote()
},{immediate:true,flush:'sync'})
watch(()=>[props.symbol?.id,props.active,props.replay,awake.value],()=>{
  stop?.();stop=undefined;display.clear()
  const symbol=props.symbol?.id??'',previous=snapshots.get(symbol)
  state.value={status:'connecting',book:previous?.book,observedAt:previous?.observedAt??Date.now()}
  refreshQuote()
  if(!props.active||props.replay||!awake.value||!supported.value||!props.symbol)return
  stop=connectOrderBook({symbol,url:`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}${BASE}/order-book/stream?${new URLSearchParams({symbol})}`,publish:value=>{
    if(value.status==='live'&&value.book){
      snapshots.delete(symbol);snapshots.set(symbol,value)
      if(snapshots.size>8)snapshots.delete(snapshots.keys().next().value!)
    }
    display.push(value)
  }})
},{immediate:true})
onBeforeUnmount(()=>{stop?.();display.clear();clearInterval(timer);document.removeEventListener('visibilitychange',visibility)})
</script>
<style scoped>
.cw-book { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; font-size: 12px; font-variant-numeric: tabular-nums; }
header { display: flex; flex: 0 0 auto; align-items: center; justify-content: space-between; gap: 8px; min-height: 44px; padding: 6px 12px; }
.cw-book-title { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cw-book-title strong { flex: 0 0 auto; color: var(--ui-title); font-weight: 600; }
.cw-book-title > span { overflow: hidden; color: var(--ui-muted); text-overflow: ellipsis; white-space: nowrap; }
.cw-book-controls { display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 0 12px 8px; }
.cw-book-controls label { display: flex; flex: 0 0 auto; align-items: center; gap: 5px; }
.cw-book-controls select { min-width: 0; max-width: 180px; padding: 4px; border: 1px solid var(--ui-border); border-radius: 4px; background: var(--ui-panel); }
.cw-book-controls > select { margin-left: auto; }
.cw-book-refresh { margin-left: auto; }
.cw-book-columns, .cw-book-row { display: grid; grid-template-columns: minmax(0,1.2fr) repeat(2,minmax(0,1fr)); gap: 8px; padding: 2px 12px; text-align: left; }
.cw-book-columns { flex: 0 0 auto; padding-block: 7px; border-block: 1px solid var(--ui-border); color: var(--ui-muted); }
.cw-book-columns > span, .cw-book-row > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-book-columns > span:first-child, .cw-book-row > span:first-child { text-align: left; }
.cw-book-ladder { display: grid; flex: 1; grid-template-rows: minmax(0,1fr) auto minmax(0,1fr); min-height: 0; }
.cw-book-side { display: flex; flex-direction: column; min-height: 0; overflow: auto; overflow-anchor: none; scroll-behavior: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.cw-book-asks { flex-direction: column-reverse; }
.cw-book-row { flex: 0 0 auto; line-height: 19px; background: linear-gradient(to left,var(--book-tint) var(--book-fill),transparent var(--book-fill)); }
.cw-book-ask { --book-tint: color-mix(in srgb,var(--ui-negativeInk) 12%,transparent); }
.cw-book-bid { --book-tint: color-mix(in srgb,var(--ui-positiveInk) 12%,transparent); }
.cw-book-ask > span:first-child, .cw-book-down { color: var(--ui-negativeInk); }
.cw-book-bid > span:first-child, .cw-book-up { color: var(--ui-positiveInk); }
.cw-book-current { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 6px 12px; border-block: 1px solid var(--ui-border); }
.cw-book-last { overflow: hidden; font-size: 18px; font-weight: 600; text-overflow: ellipsis; }
.cw-book-spread { display: flex; flex: 0 0 auto; flex-direction: column; gap: 2px; color: var(--ui-muted); font-size: 11px; text-align: left; }
footer { display: grid; flex: 0 0 auto; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; gap: 8px; padding: 7px 12px; color: var(--ui-muted); font-size: 11px; }
.cw-book-connection { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cw-book-status { flex: 1; margin: 0; padding: 20px 16px; color: var(--ui-muted); line-height: 1.6; overflow: auto; }
</style>
