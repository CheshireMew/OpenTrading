<template>
  <section class="cw-book" :aria-label="cw('orderBook')">
    <header><strong>{{ symbolName(symbol) }}</strong><span>{{ cw('bookTop20') }}</span></header>
    <div class="cw-book-controls"><label>{{ cw('bookGrouping') }}<select v-model.number="multiple"><option v-for="value in [1,5,10,50,100]" :key="value" :value="value">{{ value }}×</option></select></label><select v-model="quote" :aria-label="cw('bookQuantityMode')"><option :value="false">{{ cw('bookQuantity') }} ({{ base }})</option><option :value="true">{{ cw('bookAmount') }} ({{ symbol?.currency }})</option></select></div>
    <p v-if="notice" class="cw-book-status" role="status">{{ notice }}</p>
    <template v-if="ladder&&!notice">
      <div class="cw-book-columns"><span>{{ cw('bookPrice') }} ({{ symbol?.currency }})</span><span>{{ cw(quote?'bookAmount':'bookQuantity') }}</span><span>{{ cw('bookCumulative') }}</span></div>
      <div class="cw-book-scroll"><div v-for="row in [...ladder.asks].reverse()" :key="'a'+row.price" class="cw-book-row cw-book-ask" :style="bar(row.total)"><span>{{ row.price }}</span><span>{{ formatNumber(quote?row.notional:row.quantity,6) }}</span><span>{{ formatNumber(row.total,6) }}</span></div>
      <div class="cw-book-spread"><span>{{ cw('bookSpread') }} {{ formatNumber(ladder.spread,10) }}</span><span>{{ formatNumber(ladder.spreadPercent,4) }}%</span></div>
      <div v-for="row in ladder.bids" :key="'b'+row.price" class="cw-book-row cw-book-bid" :style="bar(row.total)"><span>{{ row.price }}</span><span>{{ formatNumber(quote?row.notional:row.quantity,6) }}</span><span>{{ formatNumber(row.total,6) }}</span></div></div>
      <footer><span>Binance · {{ symbol?.market==='usdm'?cw('perpetual'):cw('spot') }}</span><time>{{ formatDate(state.book!.receivedAt,true) }}</time></footer>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, onActivated, onDeactivated, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { ChartSymbol } from '@/modules/chartWorkspace/api'
import { BASE } from '@/modules/chartWorkspace/api'
import { aggregateBook, connectOrderBook, type BookState } from '@/modules/chartWorkspace/orderBook.mjs'
import { cw, formatDate, formatNumber, symbolName } from '@/modules/chartWorkspace/locale'

const props=defineProps<{symbol?:ChartSymbol;active:boolean;replay:boolean}>()
const multiple=ref(1),quote=ref(false),clock=ref(Date.now()),hidden=ref(document.hidden)
const awake=ref(true)
onActivated(()=>{awake.value=true});onDeactivated(()=>{awake.value=false})
const state=shallowRef<BookState>({status:'connecting',observedAt:Date.now()})
const supported=computed(()=>props.symbol?.exchange==='binance'&&['spot','usdm'].includes(props.symbol.market))
const base=computed(()=>String(props.symbol?.metadata?.basecurrency??(props.symbol?.symbol.endsWith(props.symbol.currency)?props.symbol.symbol.slice(0,-props.symbol.currency.length):props.symbol?.symbol)??''))
const notice=computed(()=>props.replay?cw('bookReplayUnavailable'):!supported.value?cw('bookUnsupported'):hidden.value||!props.active?cw('bookPaused'):state.value.status!=='live'?cw('book'+state.value.status):clock.value-state.value.observedAt>5000?cw('bookStale'):'')
const ladder=computed(()=>{
  if(!state.value.book)return undefined
  try{return aggregateBook(state.value.book,Number(props.symbol?.metadata?.mintick)||0.01,multiple.value,quote.value)}catch{return undefined}
})
const maximum=computed(()=>{const asks=ladder.value?.asks??[],bids=ladder.value?.bids??[];return Math.max(asks[asks.length-1]?.total??0,bids[bids.length-1]?.total??0,1e-30)})
const bar=(total:number)=>({'--book-fill':Math.min(100,total/maximum.value*100)+'%'})
let stop:(()=>void)|undefined
const visibility=()=>{hidden.value=document.hidden}
document.addEventListener('visibilitychange',visibility)
const timer=setInterval(()=>{clock.value=Date.now()},1000)
watch(()=>[props.symbol?.id,props.active,props.replay,hidden.value,awake.value],()=>{
  stop?.();stop=undefined;state.value={status:'connecting',observedAt:Date.now()}
  if(!props.active||props.replay||hidden.value||!awake.value||!supported.value||!props.symbol)return
  multiple.value=1
  stop=connectOrderBook({symbol:props.symbol.id,url:`${location.protocol==='https:'?'wss:':'ws:'}//${location.host}${BASE}/order-book/stream?${new URLSearchParams({symbol:props.symbol.id})}`,publish:value=>{state.value=value;clock.value=Date.now()}})
},{immediate:true})
onBeforeUnmount(()=>{stop?.();clearInterval(timer);document.removeEventListener('visibilitychange',visibility)})
</script>
<style scoped>
.cw-book{display:flex;flex-direction:column;min-height:0;flex:1;font-size:12px;font-variant-numeric:tabular-nums}header{display:flex;justify-content:space-between;gap:8px;padding:12px}header strong{font-weight:600}header>span,footer{color:var(--ui-muted)}.cw-book-controls{display:flex;gap:10px;padding:0 12px 12px}.cw-book-controls label{display:flex;gap:5px;align-items:center}.cw-book-controls select{max-width:180px;border:1px solid var(--ui-border);border-radius:4px;padding:4px;background:var(--ui-panel)}.cw-book-columns,.cw-book-row{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:8px;padding:4px 12px;text-align:right}.cw-book-columns{color:var(--ui-muted);border-block:1px solid var(--ui-border);padding-block:8px}.cw-book-columns>span:first-child,.cw-book-row>span:first-child{text-align:left}.cw-book-scroll{overflow:auto;min-height:0;scrollbar-gutter:stable}.cw-book-row{background:linear-gradient(to left,var(--book-tint) var(--book-fill),transparent var(--book-fill));line-height:19px}.cw-book-ask{--book-tint:color-mix(in srgb,var(--ui-negativeInk) 12%,transparent)}.cw-book-bid{--book-tint:color-mix(in srgb,var(--ui-positiveInk) 12%,transparent)}.cw-book-ask>span:first-child{color:var(--ui-negativeInk)}.cw-book-bid>span:first-child{color:var(--ui-positiveInk)}.cw-book-spread{display:flex;justify-content:space-between;padding:9px 12px;border-block:1px solid var(--ui-border)}footer{display:flex;justify-content:space-between;gap:8px;padding:10px 12px;margin-top:auto}.cw-book-status{padding:25px 16px;color:var(--ui-muted);line-height:1.6}
</style>
