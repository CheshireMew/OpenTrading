<template>
  <Teleport to="body">
    <div v-if="visible" class="derivatives-scrim" @pointerdown.self="emit('update:open',false)">
      <section ref="dialogRef" class="cw-derivatives-dialog" role="dialog" aria-modal="true" :aria-label="dt('title')" tabindex="-1">
        <header class="derivatives-header"><div><strong>{{ dt('title') }}</strong><span>{{ symbol?.symbol }} · Binance · {{ dt('hourly') }}</span></div><button type="button" :aria-label="dt('close')" @click="emit('update:open',false)"><XMarkIcon /></button></header>
        <form class="derivatives-controls" @submit.prevent="applyDate">
          <label>{{ dt('window') }}<select v-model.number="hours"><option :value="1">{{ dt('hour') }}</option><option :value="4">{{ dt('fourHours') }}</option><option :value="24">{{ dt('day') }}</option><option :value="168">{{ dt('week') }}</option></select></label>
          <label>{{ dt('asOf') }}<input v-model="dateDraft" type="datetime-local" min="2019-09-13T00:00" :max="maxDate" step="3600" required :aria-label="dt('asOf')+' · '+dt('localTime')" /></label>
          <button type="submit" :disabled="loading||replay">{{ dt('view') }}</button><button type="button" @click="date='';dateDraft=localHourInput(Date.now())" :disabled="!date">{{ dt('live') }}</button><button type="button" :disabled="loading||replay" @click="load(false)"><ArrowPathIcon />{{ dt('refresh') }}</button>
        </form>
        <AppFeedback persistent :message="error" :active="visible" :action-label="dt('retry')" @action="load(false)" @dismiss="error=''" />
        <div v-if="replay" class="derivatives-empty">{{ dt('replay') }}</div>
        <div v-else-if="loading&&!data" class="derivatives-empty" role="status">{{ dt('loading') }}</div>
        <div v-else-if="data" class="derivatives-content" :aria-busy="loading">
          <div class="derivatives-summary">
            <article v-for="id in ['oi','oi_notional','funding_pct','spot_delta','perp_delta']" :key="id"><span>{{ dt(id) }}</span><strong>{{ formatNumber(metric(id)?.value,id==='funding_pct'?5:3) }} <small>{{ metric(id)?.unit }}</small></strong><span v-if="metric(id)?.change_pct!=null">{{ dt('change') }} {{ signed(metric(id)?.change_pct) }}%</span></article>
            <article><span>{{ dt('oiPercentile') }}</span><strong>{{ formatNumber(metric('oi')?.percentile,1) }}<small v-if="metric('oi')?.percentile!=null"> / 100</small></strong><span>{{ dt('samples') }} {{ metric('oi')?.samples??0 }}</span></article>
          </div>
          <div class="derivatives-timestamps"><span>{{ dt('asOf') }} {{ formatDate(data.as_of) }}</span><span>{{ collectionLabel }}<template v-if="data.collection.last_success"> · {{ formatDate(data.collection.last_success) }}</template></span><span v-if="loading" role="status">{{ dt('loading') }}</span></div>
          <div class="derivatives-grid"><DerivativesChart v-for="spec in DERIVATIVES_CHARTS" :key="spec.title" :spec="spec" :data="data" :dark="theme==='dark'" :group="group" /></div>
          <details class="derivatives-sources"><summary>{{ dt('sources') }}</summary><p><a href="https://data.binance.vision/" target="_blank" rel="noopener noreferrer">{{ dt('archive') }}</a></p><div class="derivatives-source-table"><table><thead><tr><th>{{ dt('source') }}</th><th>{{ dt('status') }}</th><th>{{ dt('requested') }}</th><th>{{ dt('stored') }}</th></tr></thead><tbody><tr v-for="source in data.sources" :key="source.id"><td>{{ dt(source.id) }}</td><td>{{ dt(source.state==='stored'||source.state==='ok'?'saved':source.state) }}</td><td>{{ source.records }}</td><td>{{ source.stored_first_time?formatDate(source.stored_first_time):'—' }} — {{ source.stored_last_time?formatDate(source.stored_last_time):'—' }}</td></tr></tbody></table></div></details>
        </div>
        <div v-else class="derivatives-empty">{{ dt('empty') }}</div>
      </section>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import {computed,onActivated,onBeforeUnmount,onDeactivated,onMounted,ref,shallowRef,useId,watch} from 'vue'
import {connect,disconnect} from 'echarts/core'
import {ArrowPathIcon,XMarkIcon} from '@heroicons/vue/24/outline'
import AppFeedback from '@/components/AppFeedback.vue'
import {useModalDialog} from '@/composables/useModalDialog'
import {useTheme} from '@/composables/useTheme'
import {chartApi,type ChartSymbol,type ChartDerivatives} from '@/modules/chartWorkspace/api'
import {dt} from '@/modules/chartWorkspace/derivativesLocale'
import {DERIVATIVES_CHARTS,localHourInput} from '@/modules/chartWorkspace/derivativesPresentation'
import {formatDate,formatNumber} from '@/modules/chartWorkspace/locale'
import DerivativesChart from './DerivativesChart.vue'

const props=defineProps<{open:boolean;symbol?:ChartSymbol;replay:boolean}>()
const emit=defineEmits<{'update:open':[value:boolean]}>()
const {theme}=useTheme()
const hours=ref<1|4|24|168>(24),date=ref(''),paused=ref(false),loading=ref(false),error=ref('')
const dateDraft=ref(localHourInput(Date.now()))
const data=shallowRef<ChartDerivatives>()
const visible=computed(()=>props.open&&!paused.value)
const {dialogRef}=useModalDialog(visible,()=>emit('update:open',false))
const group='derivatives-'+useId()
const maxDate=computed(()=>localHourInput(Date.now()))
const metric=(id:string)=>data.value?.metrics.find(item=>item.id===id)
const signed=(value:number|null|undefined)=>typeof value==='number'?(value>0?'+':'')+formatNumber(value,2):'—'
const collectionLabel=computed(()=>dt(data.value?.collection.state==='failed'?'collectionFailed':data.value?.collection.last_success?'collecting':'pending'))
let generation=0,request:AbortController|undefined,timer:ReturnType<typeof setTimeout>|undefined
function applyDate(){if(Number.isFinite(new Date(dateDraft.value).getTime())){if(date.value===dateDraft.value)void load(false);else date.value=dateDraft.value}else error.value=dt('validDate')}
function stop(){generation++;request?.abort();request=undefined;clearTimeout(timer);timer=undefined;loading.value=false}
async function load(reset:boolean){
  stop()
  if(reset){data.value=undefined;error.value=''}
  if(!visible.value||props.replay||!props.symbol||document.visibilityState==='hidden')return
  const symbol=props.symbol.id,version=generation,controller=new AbortController()
  request=controller;loading.value=true;error.value=''
  try{
    await chartApi.trackDerivatives(symbol,controller.signal)
    const response=await chartApi.derivatives(symbol,hours.value,date.value?new Date(date.value).getTime():undefined,controller.signal)
    if(version!==generation)return
    data.value=response
  }catch(cause){if(version===generation&&!controller.signal.aborted)error.value=cause instanceof Error?cause.message:dt('failed')}
  finally{if(version===generation){loading.value=false;request=undefined;if(!date.value)timer=setTimeout(()=>void load(false),60_000)}}
}
watch(()=>[visible.value,props.symbol?.id,props.replay,hours.value,date.value],()=>void load(true),{immediate:true})
function visibility(){if(document.visibilityState==='hidden')stop();else void load(false)}
onMounted(()=>{connect(group);document.addEventListener('visibilitychange',visibility)})
onActivated(()=>{paused.value=false})
onDeactivated(()=>{paused.value=true;stop()})
onBeforeUnmount(()=>{stop();disconnect(group);document.removeEventListener('visibilitychange',visibility)})
</script>

<style scoped>
.derivatives-scrim{position:fixed;inset:0;z-index:90;display:grid;place-items:start center;padding:28px;background:#0005}.cw-derivatives-dialog{display:flex;flex-direction:column;width:min(1120px,calc(100vw - 56px));height:calc(100dvh - 56px);max-height:1100px;background:var(--ui-panel);color:var(--ui-text);border:1px solid var(--ui-border);border-radius:12px;box-shadow:0 20px 80px #0005;overflow:hidden;outline:none;font-size:12px}.derivatives-header{display:flex;align-items:center;justify-content:space-between;padding:16px 20px;border-bottom:1px solid var(--ui-border)}.derivatives-header>div{display:flex;align-items:baseline;gap:16px}.derivatives-header strong{font-size:15px}.derivatives-header span{color:var(--ui-muted)}.cw-derivatives-dialog button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:4px 8px;background:transparent;border:1px solid var(--ui-border);border-radius:5px;color:inherit;cursor:pointer;font:inherit}.cw-derivatives-dialog button:disabled{opacity:.45;cursor:default}.cw-derivatives-dialog button:hover:not(:disabled){background:var(--ui-hover)}.cw-derivatives-dialog svg{width:16px;height:16px}.derivatives-header button{border:0}.derivatives-controls{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid var(--ui-border);flex-wrap:wrap}.derivatives-controls label{display:flex;align-items:center;gap:8px;color:var(--ui-muted)}.derivatives-controls input,.derivatives-controls select{height:30px;max-width:215px;border:1px solid var(--ui-border);border-radius:5px;background:var(--ui-panel);color:var(--ui-text);padding:3px 6px;font:inherit}.derivatives-content{overflow-y:auto;min-height:0;padding:18px 20px}.derivatives-summary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px 20px}.derivatives-summary article{display:flex;flex-direction:column;gap:5px;font-variant-numeric:tabular-nums}.derivatives-summary article>span{color:var(--ui-muted);font-size:11px}.derivatives-summary strong{font-size:20px;font-weight:600;white-space:nowrap}.derivatives-summary small{font-size:11px;font-weight:400;color:var(--ui-muted)}.derivatives-timestamps{display:flex;gap:10px 24px;flex-wrap:wrap;margin:18px 0;color:var(--ui-muted);font-size:11px}.derivatives-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.derivatives-empty{display:grid;place-items:center;flex:1;min-height:240px;color:var(--ui-muted);padding:24px}.derivatives-sources{margin-top:22px}.derivatives-sources summary{cursor:pointer}.derivatives-sources p{margin:12px 0;color:var(--ui-muted)}.derivatives-sources a{color:inherit}.derivatives-source-table{overflow-x:auto}.derivatives-sources table{width:100%;border-collapse:collapse;font-size:11px;text-align:left}.derivatives-sources th,.derivatives-sources td{padding:9px 10px;border-bottom:1px solid var(--ui-border);white-space:nowrap}.derivatives-sources th{font-weight:500;color:var(--ui-muted)}
@media(max-width:700px){.derivatives-scrim{padding:10px}.cw-derivatives-dialog{width:calc(100vw - 20px);height:calc(100dvh - 20px)}.derivatives-header,.derivatives-controls{padding:12px}.derivatives-header>div{gap:8px;flex-wrap:wrap}.derivatives-header span{font-size:10px}.derivatives-content{padding:14px 12px}.derivatives-grid{grid-template-columns:1fr}.derivatives-summary{grid-template-columns:repeat(2,minmax(0,1fr))}.derivatives-summary strong{font-size:17px}.derivatives-controls{gap:8px}.derivatives-controls label{font-size:11px}}
</style>
