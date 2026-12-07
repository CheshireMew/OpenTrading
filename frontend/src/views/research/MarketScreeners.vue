<template>
  <div class="app-page"><div class="app-page-inner-wide">
    <section class="app-page-header flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between"><div><h1 class="app-title">{{ t('screeners.title') }}</h1></div><button type="button" class="app-button-primary" @click="newScreener">{{ t('screeners.new') }}</button></section>
    <AppFeedback :message="error" />
    <div class="grid gap-5 xl:grid-cols-[18rem_minmax(0,1fr)]">
      <aside class="app-panel"><div class="app-panel-header"><h2 class="app-section-title">{{ t('screeners.saved') }}</h2><label class="mt-3 flex items-center gap-2 text-sm app-muted"><input v-model="includeArchived" type="checkbox" @change="loadScreeners" />{{ t('screeners.includeArchived') }}</label></div><div class="space-y-2 p-3"><button v-for="item in screeners" :key="item.id" type="button" class="w-full rounded px-3 py-3 text-left" :class="active?.id===item.id?'bg-emerald-50 dark:bg-emerald-950/20':'hover:bg-stone-50 dark:hover:bg-slate-700/40'" @click="select(item)"><span class="block font-semibold">{{ item.name }}</span><span v-if="item.archivedAt || item.description" class="mt-1 block text-xs app-muted">{{ item.archivedAt ? t('screeners.archived') : item.description }}</span></button><p v-if="!screeners.length" class="p-5 text-sm app-muted">{{ t('screeners.empty') }}</p></div></aside>
      <main class="space-y-5">
        <section v-if="editing" class="app-panel p-5"><div class="flex items-center justify-between"><h2 class="app-section-title">{{ active ? t('screeners.edit') : t('screeners.create') }}</h2><button type="button" class="text-sm app-muted underline" @click="editing=false; clearError()">{{ t('screeners.cancel') }}</button></div><form class="mt-5 space-y-4" @submit.prevent="save"><div class="grid gap-3 md:grid-cols-2"><label class="space-y-1"><span class="label">{{ t('screeners.name') }}</span><input v-model.trim="form.name" class="app-control w-full" required /></label><label class="space-y-1"><span class="label">{{ t('screeners.description') }}</span><input v-model.trim="form.description" class="app-control w-full" /></label></div><div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><label class="space-y-1"><span class="label">{{ t('screeners.market') }}</span><select v-model="form.market" class="app-control w-full"><option value="all">{{ t('binanceMarket.market.all') }}</option><option value="spot">{{ t('binanceMarket.market.spot') }}</option><option value="usdm">{{ t('binanceMarket.market.usdm') }}</option></select></label><label class="space-y-1"><span class="label">{{ t('screeners.minChange') }}</span><input v-model="form.minChange" type="number" step="any" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.minVolume') }}</span><input v-model="form.minVolume" type="number" step="any" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.breakoutScore') }}</span><input v-model="form.breakout" type="number" min="0" max="100" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.maxFunding') }}</span><input v-model="form.maxFunding" type="number" step="any" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.minOi') }}</span><input v-model="form.minOi" type="number" step="any" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.minRsi') }}</span><input v-model="form.minRsi" type="number" min="0" max="100" step="any" class="app-control w-full" /></label><label class="space-y-1"><span class="label">{{ t('screeners.maxRsi') }}</span><input v-model="form.maxRsi" type="number" min="0" max="100" step="any" class="app-control w-full" /></label><label class="flex items-center gap-2 pt-6"><input v-model="form.includeWeb3" type="checkbox" />{{ t('screeners.includeWeb3') }}</label><label class="space-y-1"><span class="label">{{ t('screeners.web3Chain') }}</span><input v-model.trim="form.web3ChainId" class="app-control w-full" placeholder="56" /></label><label class="space-y-1"><span class="label">{{ t('screeners.maxWeb3Risk') }}</span><input v-model="form.maxWeb3Risk" type="number" min="0" max="5" class="app-control w-full" /></label><label class="space-y-1 xl:col-span-2"><span class="label">{{ t('screeners.symbols') }}</span><input v-model.trim="form.symbols" class="app-control w-full" :placeholder="t('screeners.symbolsPlaceholder')" /></label></div><button type="submit" class="app-button-primary" :disabled="saving"><AppActionLabel :busy="saving" :idle="t('screeners.save')" :pending="t('screeners.saving')" /></button></form></section>
        <template v-if="active && !editing">
          <section class="app-panel p-5"><div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between"><div><h2 class="text-xl font-semibold">{{ active.name }}</h2><p v-if="active.description" class="mt-2 text-sm app-muted">{{ active.description }}</p><p class="mt-3 text-xs app-muted">{{ filterSummary }}</p></div><div class="flex flex-wrap gap-2"><button type="button" class="app-button-secondary" @click="editActive">{{ t('screeners.edit') }}</button><button type="button" class="app-button-secondary" :disabled="saving || running" @click="removeScreener">{{ t('ui.delete') }}</button><button type="button" class="app-button-primary" :disabled="running || !!active.archivedAt" @click="run()"><AppActionLabel :busy="running" :idle="t('screeners.runNow')" :pending="t('screeners.running')" /></button></div></div><div class="mt-5 flex flex-col gap-2 sm:flex-row sm:items-end"><label class="space-y-1"><span class="label">{{ t('screeners.replayAt') }}</span><input v-model="replayAt" type="datetime-local" class="app-control" /></label><button type="button" class="app-button-secondary" :disabled="running || !replayAt" @click="run(replayAt)">{{ t('screeners.replay') }}</button></div></section>
          <section v-if="lastRun" class="app-panel overflow-hidden"><div class="app-panel-header flex items-center justify-between"><div><h2 class="app-section-title">{{ lastRun.historicalReplay?t('screeners.historicalResult'):t('screeners.currentResult') }}</h2><p class="mt-1 text-xs app-muted">{{ dateTime(lastRun.snapshotAsOf) }}</p></div><span class="app-chip">{{ lastRun.resultCount }}</span></div><div class="app-table-scroll"><table class="min-w-[1100px] w-full text-sm"><thead class="app-table-head"><tr><th class="px-3 py-2 text-left">{{ t('screeners.columns.market') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.symbol') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.price') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.change') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.volume') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.funding') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.breakout') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.oi') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.rsi') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.heat') }}</th><th class="px-3 py-2 text-left">{{ t('screeners.columns.risk') }}</th></tr></thead><tbody><tr v-for="(row,index) in lastRun.resultItems || []" :key="`${String(row.symbol)}-${index}`" class="app-table-row"><td class="px-3 py-3">{{ marketLabel(row.market) }}</td><td class="px-3 py-3 font-semibold"><router-link :to="assetLink(row)" class="text-emerald-700 hover:underline dark:text-emerald-300">{{ row.symbol }}</router-link></td><td class="px-3 py-3 text-left">{{ num(row.lastPrice) }}</td><td class="px-3 py-3 text-left">{{ pct(row.priceChangePct) }}</td><td class="px-3 py-3 text-left">{{ num(row.quoteVolume) }}</td><td class="px-3 py-3 text-left">{{ pct(row.fundingRatePct) }}</td><td class="px-3 py-3 text-left">{{ num(row.breakoutScore) }}</td><td class="px-3 py-3 text-left">{{ pct(row.oiChange1hPct) }}</td><td class="px-3 py-3 text-left">{{ num(row.rsi) }}</td><td class="px-3 py-3 text-left">{{ num(row.heatScore) }}</td><td class="px-3 py-3 text-left">{{ num(row.web3RiskLevel) }}</td></tr><tr v-if="!lastRun.resultCount"><td colspan="11" class="p-8 text-center app-muted">{{ t('screeners.noMatches') }}</td></tr></tbody></table></div></section>
          <section class="app-panel"><div class="app-panel-header"><h2 class="app-section-title">{{ t('screeners.history') }}</h2></div><div class="divide-y divide-stone-200 dark:divide-slate-700"><button v-for="item in runs" :key="item.id" type="button" class="flex w-full items-center justify-between p-4 text-left hover:bg-stone-50 dark:hover:bg-slate-700/30" @click="lastRun=item"><span>{{ dateTime(item.snapshotAsOf) }}</span><span class="app-chip">{{ item.resultCount }}</span></button><p v-if="!runs.length" class="p-8 text-center app-muted">{{ t('screeners.noHistory') }}</p></div></section>
        </template>
        <section v-else-if="!editing" class="app-panel p-12 text-center app-muted">{{ t('screeners.choose') }}</section>
      </main>
    </div>
    <AppConfirmDialog ref="confirmation" />
  </div></div>
</template>

<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import AppConfirmDialog from '@/components/AppConfirmDialog.vue'
import { useRequestError } from '@/composables/useRequestError';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'; import { useI18n } from 'vue-i18n'; import { useDateTime } from '@/composables/useDateTime'; import { researchApi } from '@/modules/research'; import type { MarketScreenerRunResponse, SavedMarketScreenerResponse } from '@/modules/research/contracts'
import { rememberPreferences } from '@/composables/rememberPreferences'
const { t }=useI18n(); const screeners=ref<SavedMarketScreenerResponse[]>([]); const active=ref<SavedMarketScreenerResponse|null>(null); const runs=ref<MarketScreenerRunResponse[]>([]); const lastRun=ref<MarketScreenerRunResponse|null>(null); const includeArchived=ref(false); const editing=ref(false); const saving=ref(false); const running=ref(false); const { error, setError, clearError } = useRequestError(t); const replayAt=ref('')
const confirmation=ref<InstanceType<typeof AppConfirmDialog>>()
const activeId=ref('')
rememberPreferences('market-screeners', { includeArchived, activeId, replayAt })
watch(active, item => { activeId.value = item?.id ?? '' }, { flush: 'sync' })
let restoreSelection=true
let disposed=false, generation=0, listGeneration=0
const current=(attempt:number,id:string|null)=>!disposed&&attempt===generation&&(active.value?.id??null)===id
function changeSelection(){++generation;running.value=false;saving.value=false;clearError()}
onBeforeUnmount(()=>{disposed=true;++generation;++listGeneration})
async function removeScreener(){
  const item=active.value,attempt=generation
  if(!item||saving.value||running.value||!await confirmation.value?.confirm(item.name,t('ui.deleteScreenerContents'))||!current(attempt,item.id)||saving.value||running.value)return
  saving.value=true;clearError()
  try{
    await researchApi.deleteScreener(item.id,item.version)
    if(current(attempt,item.id)){changeSelection();active.value=null;runs.value=[];lastRun.value=null;editing.value=false}
    await loadScreeners()
  }catch(reason){if(current(attempt,item.id))setError(reason,'ui.retryOperation')}
  finally{if(current(attempt,item.id))saving.value=false}
}
const blank=()=>({name:'',description:'',market:'all' as 'all'|'spot'|'usdm',minChange:'',minVolume:'',breakout:'',maxFunding:'',minOi:'',minRsi:'',maxRsi:'',includeWeb3:false,web3ChainId:'',maxWeb3Risk:'',symbols:''}); const form=reactive(blank())
const optional=(value:string)=>value===''?null:Number(value); const body=()=>({name:form.name,description:form.description,filters:{market:form.market,quoteAsset:'USDT',minPriceChangePct:optional(form.minChange),maxPriceChangePct:null,minQuoteVolume:optional(form.minVolume),maxFundingRatePct:optional(form.maxFunding),minBreakoutScore:optional(form.breakout),minOiChange1hPct:optional(form.minOi),minRsi:optional(form.minRsi),maxRsi:optional(form.maxRsi),includeWeb3:form.includeWeb3,web3ChainId:form.web3ChainId||null,maxWeb3RiskLevel:optional(form.maxWeb3Risk),symbols:form.symbols.split(',').map(v=>v.trim()).filter(Boolean),limit:100}})
const loadScreeners=async()=>{
  const request=++listGeneration,selection=generation
  try{
    const response=await researchApi.listScreeners(includeArchived.value)
    if(disposed||request!==listGeneration)return
    screeners.value=response.items||[]
    if(restoreSelection&&selection===generation){
      restoreSelection=false
      const saved=screeners.value.find(item=>item.id===activeId.value)
      if(saved)await select(saved)
      else activeId.value=''
    }
    if(active.value){
      const updated=screeners.value.find(v=>v.id===active.value?.id)
      if(!updated){changeSelection();active.value=null;runs.value=[];lastRun.value=null;editing.value=false}
      else active.value=updated
    }
  }catch(reason){if(!disposed&&request===listGeneration&&selection===generation)setError(reason,'ui.retryOperation')}
}
const select=async(item:SavedMarketScreenerResponse)=>{
  changeSelection();const attempt=generation
  active.value=item;editing.value=false;lastRun.value=null;runs.value=[]
  try{const response=await researchApi.listScreenerRuns(item.id);if(current(attempt,item.id)){runs.value=response.items||[];lastRun.value=runs.value[0]||null}}
  catch(reason){if(current(attempt,item.id))setError(reason,'ui.retryOperation')}
}
const newScreener=()=>{changeSelection();active.value=null;runs.value=[];lastRun.value=null;Object.assign(form,blank());editing.value=true}
const editActive=()=>{if(!active.value)return;changeSelection();const f=active.value.filters;Object.assign(form,{name:active.value.name,description:active.value.description,market:f.market,minChange:f.minPriceChangePct??'',minVolume:f.minQuoteVolume??'',breakout:f.minBreakoutScore??'',maxFunding:f.maxFundingRatePct??'',minOi:f.minOiChange1hPct??'',minRsi:f.minRsi??'',maxRsi:f.maxRsi??'',includeWeb3:f.includeWeb3,web3ChainId:f.web3ChainId??'',maxWeb3Risk:f.maxWeb3RiskLevel??'',symbols:(f.symbols||[]).join(', ')});editing.value=true}
const save=async()=>{
  if(saving.value)return
  const item=active.value,id=item?.id??null,attempt=++generation,payload=body()
  clearError();saving.value=true
  try{
    const saved=item?await researchApi.updateScreener(item.id,{...payload,expectedVersion:item.version}):await researchApi.createScreener(payload)
    await loadScreeners()
    if(current(attempt,id))await select(saved)
  }catch(reason){if(current(attempt,id))setError(reason,'ui.retryOperation')}
  finally{if(current(attempt,id))saving.value=false}
}
const run=async(asOf?:string)=>{
  const item=active.value
  if(!item||running.value)return
  const attempt=++generation
  clearError();running.value=true
  try{
    const result=await researchApi.runScreener(item.id,asOf?new Date(asOf).toISOString():undefined)
    if(!current(attempt,item.id))return
    lastRun.value=result
    const response=await researchApi.listScreenerRuns(item.id)
    if(current(attempt,item.id))runs.value=response.items||[]
  }catch(reason){if(current(attempt,item.id))setError(reason,'ui.retryOperation')}
  finally{if(current(attempt,item.id))running.value=false}
}
const filterSummary=computed(()=>{if(!active.value)return '';const f=active.value.filters;const parts=[t('screeners.markets.'+f.market)];for(const [field,key,op] of [['minPriceChangePct','minChange','≥'],['maxPriceChangePct','maxChange','≤'],['minQuoteVolume','minVolume','≥'],['minBreakoutScore','breakoutScore','≥'],['maxFundingRatePct','maxFunding','≤'],['minOiChange1hPct','minOi','≥'],['minRsi','minRsi','≥'],['maxRsi','maxRsi','≤']] as const){if(f[field]!=null)parts.push(`${t('screeners.'+key)} ${op} ${f[field]}`)}if(f.symbols?.length)parts.push(f.symbols.join(', '));if(f.includeWeb3){parts.push('Web3');if(f.web3ChainId)parts.push(f.web3ChainId);if(f.maxWeb3RiskLevel!=null)parts.push(`${t('screeners.maxWeb3Risk')} ≤ ${f.maxWeb3RiskLevel}`)}return parts.join(' · ')});const {formatDateTime:dateTime}=useDateTime();const marketLabel=(value:unknown)=>['spot','usdm','all'].includes(String(value))?t('screeners.markets.'+value):String(value??'—');const asNumber=(v:unknown)=>typeof v==='number'?v:Number(v);const num=(v:unknown)=>Number.isFinite(asNumber(v))?new Intl.NumberFormat(undefined,{maximumFractionDigits:4}).format(asNumber(v)):'--';const pct=(v:unknown)=>Number.isFinite(asNumber(v))?`${asNumber(v).toFixed(2)}%`:'--';const displaySymbol=(v:unknown)=>{const text=String(v||'');return text.endsWith('USDT')?`${text.slice(0,-4)}/USDT`:text};const assetLink=(row:Record<string,unknown>)=>row.market==='web3'?{path:`/research/assets/${encodeURIComponent(String(row.contractAddress||row.symbol))}`,query:{asset_class:'web3',chain_id:String(row.chainId||''),platform:String(row.platform||'')}}:`/research/assets/${encodeURIComponent(displaySymbol(row.symbol)+(row.market==='usdm'?':PERPETUAL':''))}`;onMounted(loadScreeners)
</script>
