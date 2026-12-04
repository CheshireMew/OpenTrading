<template>
  <section id="settings-personal-sync" class="app-settings-section">
    <div><h2 class="app-section-title">{{ cw('syncTitle') }}</h2><p class="app-settings-description">{{ cw('syncHint') }}</p></div>
    <div class="sync-settings">
      <form v-if="joining&&!personalSyncConnection" @submit.prevent="operate(()=>connectPersonalSync(code))">
        <label>{{ cw('syncCode') }}<input v-model="code" class="app-control" type="password" maxlength="160" required autocomplete="off" spellcheck="false" /></label>
        <div class="sync-controls"><button class="app-button-primary app-touch-target" type="submit" :disabled="busy">{{ cw('syncConnect') }}</button><button class="app-button-secondary app-touch-target" type="button" :disabled="busy" @click="joining=false">{{ cw('cancel') }}</button></div>
      </form>
      <div v-else-if="!personalSyncConnection" class="sync-controls"><button class="app-button-primary app-touch-target" type="button" :disabled="busy" @click="operate(()=>connectPersonalSync())">{{ cw('syncCreate') }}</button><button class="app-button-secondary app-touch-target" type="button" :disabled="busy" @click="joining=true">{{ cw('syncJoin') }}</button></div>
      <template v-else>
        <p role="status">{{ personalSyncBusy?cw('syncWorking'):personalSyncConnection.lastAt?cw('syncLast',{time:formatDate(personalSyncConnection.lastAt)}):cw('syncPending') }}</p>
        <div class="sync-controls"><button type="button" class="app-button-secondary app-touch-target" :disabled="busy" @click="operate(syncPersonalData)">{{ cw('syncNow') }}</button><button type="button" class="app-button-secondary app-touch-target" :disabled="disconnecting" @click="copyCode">{{ cw('syncCopyCode') }}</button><button type="button" class="app-button-secondary app-touch-target" :disabled="disconnecting" @click="disconnect">{{ cw('syncDisconnect') }}</button></div>
        <input v-if="shownCode" ref="codeField" :value="shownCode" class="app-control" readonly :aria-label="cw('syncCode')" @focus="codeField?.select()" />
        <p class="app-settings-description">{{ cw('syncCodeHint') }}</p>
        <details><summary>{{ cw('syncManage') }}</summary><button type="button" class="app-button-secondary app-touch-target" :disabled="busy" @click="removeSpace">{{ cw('syncDeleteSpace') }}</button></details>
      </template>
      <AppFeedback :message="error||personalSyncError" />
      <AppFeedback :message="status||(personalSyncConflicts?cw('syncConflicts',{count:personalSyncConflicts}):'')" kind="success" />
      <details v-if="copies.length"><summary>{{ cw('syncPreferenceCopies') }}</summary><div v-for="copy in copies" :key="copy.id" class="sync-preference-copy"><span>{{ copyName(copy) }}</span><button type="button" class="app-button-secondary app-touch-target" :disabled="busy" @click="operate(async()=>{await restoreSyncPreferenceConflict(copy.id);await syncPersonalData()})">{{ cw('syncRestorePreference') }}</button></div></details>
    </div>
    <AppConfirmDialog ref="confirmation" />
  </section>
</template>
<script setup lang="ts">
import {computed,nextTick,onMounted,ref,watch} from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import AppConfirmDialog from '@/components/AppConfirmDialog.vue'
import {cw,formatDate} from '@/modules/chartWorkspace/locale'
import {personalSyncConnection,personalSyncBusy,personalSyncError,personalSyncConflicts,
  refreshPersonalSyncStatus,connectPersonalSync,disconnectPersonalSync,deletePersonalSyncSpace,personalSyncCode,syncPersonalData,startPersonalSync} from '@/modules/personal/personalSync'
import {syncPreferenceConflicts,restoreSyncPreferenceConflict} from '@/modules/personal/personalSyncData'
const joining=ref(false),code=ref(''),working=ref(false),disconnecting=ref(false),error=ref(''),status=ref(''),shownCode=ref('')
const codeField=ref<HTMLInputElement>(),confirmation=ref<InstanceType<typeof AppConfirmDialog>>(),copies=ref<{id:string;key:string;value:string}[]>([])
const busy=computed(()=>working.value||personalSyncBusy.value)
const message=(cause:unknown)=>cause instanceof Error?(cause.message.startsWith('sync')?cw(cause.message):cause.message):String(cause)
async function refresh(){await refreshPersonalSyncStatus();copies.value=await syncPreferenceConflicts()}
async function operate(work:()=>Promise<unknown>){
  if(working.value)return
  working.value=true;error.value='';status.value='';shownCode.value=''
  try{await work();if(personalSyncConnection.value){joining.value=false;code.value=''}await refresh()}
  catch(cause){error.value=message(cause)}
  finally{working.value=false}
}
async function copyCode(){
  error.value='';status.value=''
  try{
    const value=await personalSyncCode()
    try{await navigator.clipboard.writeText(value);status.value=cw('syncCodeCopied')}
    catch{shownCode.value=value;await nextTick();codeField.value?.focus();codeField.value?.select()}
  }catch(cause){error.value=message(cause)}
}
async function disconnect(){
  if(disconnecting.value)return
  disconnecting.value=true;error.value='';status.value='';shownCode.value=''
  try{await disconnectPersonalSync();await refresh()}catch(cause){error.value=message(cause)}
  finally{disconnecting.value=false}
}
async function removeSpace(){
  if(await confirmation.value?.confirm(cw('syncTitle'),cw('syncDeleteMessage')))await operate(deletePersonalSyncSpace)
}
function copyName(copy:{key:string;value:string}){
  const key=decodeURIComponent(copy.key.slice(5))
  if(key==='locale')return copy.value==='en'?'English':'简体中文'
  if(key==='theme')return cw(copy.value==='light'?'syncLight':'syncDark')
  if(key.includes('indicator-templates'))return cw('syncIndicatorTemplates')
  if(key.includes('drawing-templates'))return cw('syncDrawingTemplates')
  if(key.endsWith('.periods'))return cw('syncPeriods')
  return cw('syncInterfacePreferences')
}
watch(()=>personalSyncConnection.value?.lastAt,()=>{void syncPreferenceConflicts().then(value=>{copies.value=value}).catch(()=>{})})
onMounted(()=>{startPersonalSync();void refresh().catch(cause=>{error.value=message(cause)})})
</script>
<style scoped>
.sync-settings,.sync-settings form{display:flex;flex-direction:column;gap:12px;min-width:0}.sync-settings p{margin:0}.sync-controls{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.sync-settings label{display:grid;gap:6px;font-size:13px}.sync-settings input{width:100%;max-width:480px}.sync-settings summary{cursor:pointer;font-size:13px;color:var(--ui-muted);margin-bottom:8px}.sync-preference-copy{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:8px}
</style>
