<template>
  <div class="pine-history">
    <div class="pine-history-bar">
      <select :aria-label="cw('pastRuns')" :value="selectedId" @change="select(($event.target as HTMLSelectElement).value)">
        <option value="">{{ cw('pastRuns') }}</option>
        <option v-if="selected && !items.some(row=>row.id===selected?.id)" :value="selected.id">{{ label(selected) }}</option>
        <option v-for="item in items" :key="item.id" :value="item.id">{{ label(item) }}</option>
      </select>
      <button type="button" :aria-expanded="open" @click="open=!open">{{ cw('runHistoryManage') }}</button>
    </div>
    <section v-if="open" class="pine-history-panel" :aria-label="cw('pastRuns')" :aria-busy="loading">
      <form class="pine-history-filters" @submit.prevent="search">
        <input v-model="query" type="search" :aria-label="cw('runHistorySearch')" :placeholder="cw('runHistorySearch')" />
        <select v-model="status" :aria-label="cw('status')" @change="search"><option value="">{{ cw('paperAllStates') }}</option><option v-for="value in statuses" :key="value" :value="value">{{ statusLabel(value) }}</option></select>
        <button type="submit" :disabled="loading">{{ cw('runHistorySearchButton') }}</button>
        <button type="button" :disabled="deleting||!checked.length" @click="remove(checked)">{{ cw('runHistoryDeleteSelected',{count:checked.length}) }}</button>
      </form>
      <div class="pine-history-scroll"><table>
        <thead><tr><th><input type="checkbox" :aria-label="cw('runHistorySelectPage')" :checked="selectable.length>0&&selectable.every(row=>checked.includes(row.id))" :disabled="!selectable.length||deleting" @change="togglePage" /></th><th>{{ cw('myScript') }}</th><th>{{ cw('selectSymbol') }}</th><th>{{ cw('status') }}</th><th>{{ cw('runHistoryCreated') }}</th><th></th></tr></thead>
        <tbody><tr v-for="item in items" :key="item.id">
          <td><input v-model="checked" type="checkbox" :value="item.id" :disabled="active(item)||deleting" :aria-label="cw('runHistorySelect',{name:item.request.script_name||item.request.script_id})" /></td>
          <td><button type="button" @click="select(item.id)">{{ item.request.script_name||item.request.script_id }}</button></td>
          <td>{{ item.request.symbol }} · {{ item.request.timeframe }}</td><td>{{ statusLabel(item.status) }}</td><td>{{ formatDate(item.created_at,true) }}</td>
          <td><button type="button" :disabled="active(item)||deleting" @click="remove([item.id])">{{ cw('runHistoryDelete') }}</button></td>
        </tr><tr v-if="loaded && !items.length && !loading && !error"><td colspan="6">{{ cw('runHistoryEmpty') }}</td></tr></tbody>
      </table></div>
      <div class="pine-history-pages"><button type="button" :disabled="loading||offset===0" @click="navigate(offset-limit)">{{ cw('previous') }}</button><span v-if="loaded">{{ total?offset+1:0 }}–{{ Math.min(offset+items.length,total) }} / {{ total }}</span><button type="button" :disabled="loading||offset+items.length>=total" @click="navigate(offset+limit)">{{ cw('next') }}</button></div>
    </section>
    <AppFeedback persistent :message="error" :action-label="cw('retryRequest')" :action-disabled="loading || deleting" @action="retry" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import AppFeedback from '@/components/AppFeedback.vue'
import { chartApi, type PineRun } from '@/modules/chartWorkspace/api'
import { cw, formatDate } from '@/modules/chartWorkspace/locale'
import { apiErrorMessage } from '@/api/request'

const props=defineProps<{selectedId:string;selected?:PineRun}>()
const emit=defineEmits<{'update:selectedId':[string];select:[];updated:[PineRun[]]}>()
const open=ref(false),items=ref<PineRun[]>([]),total=ref(0),offset=ref(0),query=ref(''),status=ref(''),checked=ref<string[]>([])
rememberPreferences('pine-run-history', { query, status })
const loaded = ref(false), retryOffset = ref(0)
let retryDelete: string[] | undefined
let filter = { query: query.value.trim(), status: status.value }
function retry() {
  if (retryDelete) void remove(retryDelete)
  else navigate(retryOffset.value)
}
const loading=ref(false),deleting=ref(false),error=ref(''),limit=20
const statuses=['queued','loading','running','completed','failed','cancelled','interrupted'] as const
const active=(row:PineRun)=>['queued','loading','running'].includes(row.status)
const selectable=computed(()=>items.value.filter(row=>!active(row)))
const statusLabel=(value:string)=>cw(({loading:'loadingMarket'} as Record<string,string>)[value]??value)
const label=(row:PineRun)=>`${formatDate(row.created_at,true)} · ${row.request.script_name||row.request.script_id} · ${statusLabel(row.status)}`
let generation=0,disposed=false
async function load(nextOffset=offset.value):Promise<PineRun[]> {
  const epoch=++generation
  retryDelete = undefined
  retryOffset.value = Math.max(0, nextOffset)
  loading.value=true;error.value=''
  try{
    const result=await chartApi.runPage({...filter,offset:retryOffset.value,limit})
    if(disposed||epoch!==generation)return items.value
    if(result.offset>=result.total&&result.offset>0)return load(Math.max(0,Math.ceil(result.total/limit)-1)*limit)
    loaded.value = true
    items.value=result.items??[];total.value=result.total;offset.value=result.offset;checked.value=[]
    emit('updated',items.value)
    return items.value
  }catch(cause){if(!disposed&&epoch===generation)error.value=apiErrorMessage(cause,cw('runRequestFailed'));throw cause}
  finally{if(!disposed&&epoch===generation)loading.value=false}
}
async function refresh(){return load()}
function navigate(nextOffset:number){void load(nextOffset).catch(()=>{})}
function search(){
  filter = { query: query.value.trim(), status: status.value }
  loaded.value=false;items.value=[];total.value=offset.value=0;checked.value=[]
  navigate(0)
}
function select(id:string){emit('update:selectedId',id);emit('select')}
function togglePage(event:Event){checked.value=(event.target as HTMLInputElement).checked?selectable.value.map(row=>row.id):[]}
async function remove(ids:string[]){
  const keys=[...new Set(ids)]
  if(deleting.value||!keys.length||!window.confirm(cw('runHistoryDeleteConfirm',{count:keys.length})))return
  deleting.value=true;error.value=''
  try{
    await chartApi.removeRuns(keys)
    if(disposed)return
    // The parent invalidates in-flight result reads before accepting a new selection.
    if(keys.includes(props.selectedId)){emit('update:selectedId','');emit('select')}
    await refresh().catch(()=>{})
  }catch(cause){
    if(!disposed){
      retryDelete = keys
      error.value=apiErrorMessage(cause,cw('runHistoryDeleteFailed'))
    }
  }
  finally{deleting.value=false}
}
onBeforeUnmount(()=>{disposed=true;generation++})
defineExpose({refresh})
</script>

<style scoped>
.pine-history{flex-shrink:0;border-bottom:1px solid var(--cw-border);padding:6px 12px;font-size:11px}.pine-history-bar,.pine-history-filters,.pine-history-pages{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.pine-history-bar select{max-width:min(560px,75%)}.pine-history button,.pine-history input,.pine-history select{font:inherit;color:inherit;background:var(--cw-input);border:1px solid var(--cw-border);border-radius:4px;padding:4px 7px;min-height:28px}.pine-history button{cursor:pointer}.pine-history button:disabled{opacity:.4;cursor:default}.pine-history input[type=checkbox]{min-height:0;accent-color:var(--cw-accent)}.pine-history-panel{padding-top:10px}.pine-history-filters input[type=search]{flex:1;min-width:130px}.pine-history-scroll{max-height:230px;overflow:auto;margin-top:8px}.pine-history table{border-collapse:collapse;width:100%;text-align:left;white-space:nowrap}.pine-history th,.pine-history td{border-bottom:1px solid var(--cw-border);padding:5px 8px}.pine-history th{color:var(--cw-muted);font-weight:500}.pine-history-pages{justify-content:flex-end;padding-top:8px}.pine-history :is(button,input,select):focus-visible{outline:2px solid var(--cw-accent);outline-offset:2px}
</style>
