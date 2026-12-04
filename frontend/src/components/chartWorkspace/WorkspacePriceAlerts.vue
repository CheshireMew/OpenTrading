<template>
  <Teleport to="body">
    <div v-if="open" class="workspace-dialog-backdrop" @click.self="close">
      <section ref="dialogRef" class="workspace-dialog price-alert-dialog" tabindex="-1" role="dialog" aria-modal="true" :aria-label="cw('priceAlerts')">
        <header><strong>{{ cw(settingsOpen ? 'alertSettings' : editing ? form.id ? 'alertEdit' : 'addPriceAlert' : 'priceAlerts') }}</strong><div class="alert-header-actions"><button v-if="!editing && !settingsOpen" class="app-icon-button" type="button" :disabled="saving" :aria-label="cw('alertSettings')" :title="cw('alertSettings')" @click="showSettings"><Cog6ToothIcon /></button><button class="app-icon-button" type="button" :aria-label="cw('close')" @click="close">×</button></div></header>
        <AppFeedback :message="error" :active="open" />
        <p v-if="preparingRemote" role="status">{{ cw('remoteSyncing') }}</p>
        <AppFeedback v-if="webPushError&&!replayMode" :message="pushError" :action-label="cw('retry')" @action="retryRemote" />
        <nav v-if="!editing&&!settingsOpen&&!replayMode" class="alert-tabs" :aria-label="cw('technicalKind')"><button type="button" :class="{active:tab==='price'}" :disabled="saving" @click="tab='price'">{{ cw('priceAlerts') }}</button><button type="button" :class="{active:tab==='technical'}" :disabled="saving" @click="tab='technical'">{{ cw('technicalAlerts') }}</button></nav>
        <WorkspaceTechnicalAlerts v-if="tab==='technical'&&!editing&&!settingsOpen&&!replayMode" :controller="controller" :scripts="scripts" :watchlists="watchlists" />
        <form v-else-if="editing || settingsOpen" @submit.prevent="submit">
          <p v-if="editing" class="alert-symbol">{{ selectedSymbol?.name }} · {{ selectedSymbol ? workspaceMarketLabel(selectedSymbol.id) : '' }}</p>
          <label>{{ cw('alertCondition') }}<select v-model="fields.operator" class="app-control"><option value="crosses">{{ cw('alertCrosses') }}</option><option value="crosses_above">{{ cw('alertCrossesAbove') }}</option><option value="crosses_below">{{ cw('alertCrossesBelow') }}</option><option value="gte">{{ cw('alertAbove') }}</option><option value="lte">{{ cw('alertBelow') }}</option></select></label>
          <label v-if="editing">{{ cw('alertPrice') }}<input v-model="form.price" class="app-control" type="number" inputmode="decimal" step="any" min="0" required /></label>
          <label>{{ cw('alertFrequency') }}<select v-model="fields.once" class="app-control"><option :value="true">{{ cw('alertOnce') }}</option><option :value="false">{{ cw('alertRepeat') }}</option></select></label>
          <label v-if="editing&&!replayMode">{{ cw('alertExpires') }}<input v-model="form.expiresAt" class="app-control" type="datetime-local" /></label>
          <fieldset><legend>{{ cw('alertNotify') }}</legend><label><input v-model="fields.sound" type="checkbox" />{{ cw('alertSound') }}</label><label><input v-model="fields.windows" type="checkbox" />{{ cw('alertDesktop') }}</label><button type="button" class="app-button-secondary" @click="testSound">{{ cw('alertTestSound') }}</button></fieldset>
          <AlertRemoteChannels v-if="editing&&!replayMode" v-model="form.remote" />
          <div v-if="!replayMode" class="alert-push"><button type="button" class="app-button-secondary" :disabled="webPushBusy" @click="webPushEnabled?disableWebPush():enableWebPush()">{{ cw(webPushEnabled?'pushDisable':'pushEnable') }}</button><button v-if="webPushError&&webPushEnabled" type="button" class="app-button-secondary" :disabled="webPushBusy" @click="syncWebPush">{{ cw('retry') }}</button><p class="alert-hint">{{ cw('pushSharingHint') }}</p><AppFeedback :message="pushError" /></div>

          <AppFeedback :message="alertDeliveryStatus?cw(alertDeliveryStatus):''" kind="warning" :active="open" />
          <footer><button type="button" class="app-button-secondary" :disabled="saving||preparingRemote" @click="cancel">{{ cw('cancel') }}</button><button type="submit" class="app-button-primary" :disabled="saving||preparingRemote || (editing && !(Number(form.price)>0))"><AppActionLabel :busy="saving||preparingRemote" :idle="cw('save')" :pending="cw('saving')" /></button></footer>
        </form>
        <div v-else class="alert-list">
          <div class="alert-list-tools"><button class="app-button-primary" type="button" :disabled="saving" @click="add()">{{ cw('alertAddAtCurrentPrice') }}</button></div>
          <div v-if="!replayMode" class="alert-push"><button type="button" class="app-button-secondary" :disabled="webPushBusy" @click="webPushEnabled?disableWebPush():enableWebPush()">{{ cw(webPushEnabled?'pushDisable':'pushEnable') }}</button><button v-if="webPushError&&webPushEnabled" type="button" class="app-button-secondary" :disabled="webPushBusy" @click="syncWebPush">{{ cw('retry') }}</button><p class="alert-hint">{{ cw('pushSharingHint') }}</p><AppFeedback :message="pushError" /></div>
          <AppFeedback :message="alertDeliveryStatus?cw(alertDeliveryStatus):''" kind="warning" :active="open" />
          <p v-if="!alerts.length" class="alert-hint">{{ cw('alertEmpty') }}</p>
          <article v-for="alert in alerts" :key="alert.id">
            <div><strong>{{ alert.name }}</strong><p>{{ conditionLabel(alert.operator) }} · {{ formatNumber(alert.threshold,10) }} · {{ alert.configuration?.expiresAt&&Date.parse(String(alert.configuration.expiresAt))<=Date.now()?cw('alertExpired'):cw(alert.enabled ? 'alertActive' : alert.lastTriggeredAt ? 'alertTriggered' : 'alertPaused') }}</p><p v-if="alert.lastTriggeredAt">{{ cw('alertLastTriggered') }} {{ formatDate(new Date(alert.lastTriggeredAt).getTime()) }}</p></div>
            <div class="alert-actions"><button type="button" class="app-button-secondary" :disabled="saving" @click="edit(alert)">{{ cw('alertEdit') }}</button><button type="button" class="app-button-secondary" :disabled="saving" @click="change(alert)">{{ cw(alert.enabled ? 'alertPause' : 'alertResume') }}</button><button type="button" class="app-button-secondary alert-delete" :disabled="saving" @click="remove(alert)">{{ cw('alertDelete') }}</button></div>
          </article>

        </div>
        <AlertDeliveryHistory v-if="!editing&&!settingsOpen&&!replayMode" />
      </section>
    </div>
  </Teleport>
</template>
<script setup lang="ts">
import AppActionLabel from '@/components/AppActionLabel.vue'
import AppFeedback from '@/components/AppFeedback.vue'
import { computed,ref } from 'vue'
import WorkspaceTechnicalAlerts from './WorkspaceTechnicalAlerts.vue'
import AlertRemoteChannels from './AlertRemoteChannels.vue'
import AlertDeliveryHistory from './AlertDeliveryHistory.vue'
import {prepareRemoteDelivery} from '@/modules/research/webPush'
import type {WorkspaceDocument} from '@/modules/chartWorkspace/api'
import { Cog6ToothIcon } from '@heroicons/vue/24/outline'
import { useModalDialog } from '@/composables/useModalDialog'
import type { createWorkspaceAlerts } from '@/modules/chartWorkspace/workspaceAlerts'
import { cw, formatNumber, formatDate, workspaceMarketLabel } from '@/modules/chartWorkspace/locale'
import { alertDeliveryStatus, playAlertSound } from '@/modules/research/alertDelivery'
import { webPushEnabled, webPushBusy, webPushError, enableWebPush, disableWebPush, syncWebPush } from '@/modules/research/webPush'
const props = withDefaults(defineProps<{ controller: ReturnType<typeof createWorkspaceAlerts>;scripts?:WorkspaceDocument[];watchlists?:WorkspaceDocument[] }>(),{scripts:()=>[],watchlists:()=>[]})
const tab=ref<'price'|'technical'>('price')
const { open, editing, settingsOpen, settingsForm, showSettings, saveSettings, saving, error, form, selectedSymbol, alerts, replayMode, add, edit, save, change, remove } = props.controller
const fields = computed(() => settingsOpen.value ? settingsForm : form)
const pushError=computed(()=>webPushError.value?(['pushPermissionRequired','pushTooManyRules','pushTechnicalUnavailable','pushPayloadTooLarge'].includes(webPushError.value)?cw(webPushError.value):cw('pushSyncFailed')+' '+webPushError.value):'')
function close() { if (!saving.value) open.value = false }
const { dialogRef } = useModalDialog(open, close)
function conditionLabel(operator: string) { return cw(({crosses:'alertCrosses',crosses_above:'alertCrossesAbove',crosses_below:'alertCrossesBelow',gte:'alertAbove',lte:'alertBelow'} as Record<string,string>)[operator] ?? operator) }
async function testSound() { if (!await playAlertSound()) alertDeliveryStatus.value = 'alertSoundBlocked' }
const preparingRemote=ref(false)
async function submit() {
  if(preparingRemote.value)return
  if(settingsOpen.value){saveSettings();return}
  preparingRemote.value=true
  try{
    if(form.remote&&!replayMode.value)Object.assign(form,await prepareRemoteDelivery(form.remote,form.windows,false))
    if(open.value&&editing.value){
      const remote=!!form.remote,saved=await save({keepOpen:remote})
      if(saved&&remote){await syncWebPush();if(!webPushError.value)open.value=false}
    }
  }catch(cause){const message=String((cause as Error).message??cause);error.value=message.startsWith('remote')?cw(message):message}
  finally{preparingRemote.value=false}
}
function cancel() { settingsOpen.value = false; editing.value = false; error.value = '' }
async function retryRemote(){await syncWebPush();if(!webPushError.value)error.value=''}
</script>
<style scoped>
.price-alert-dialog{display:flex;flex-direction:column;width:min(540px,calc(100vw - 24px));height:auto;max-height:min(600px,calc(100dvh - 32px));overflow:hidden;color:var(--app-text)}
.price-alert-dialog>header,.price-alert-dialog>.alert-message{flex-shrink:0}
.price-alert-dialog>form,.price-alert-dialog>.alert-list{flex:1;min-height:0;overflow:auto;align-content:start;scrollbar-gutter:stable;overscroll-behavior:contain}
header{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid var(--app-border)}
.alert-header-actions{display:flex;align-items:center;gap:4px}.alert-header-actions svg{width:18px;height:18px}
.alert-tabs{display:flex;gap:18px;padding:0 18px;border-bottom:1px solid var(--app-border);flex-shrink:0}.alert-tabs button{padding:12px 0;background:none;border:0;border-bottom:2px solid transparent;color:var(--ui-muted);font-size:13px;cursor:pointer}.alert-tabs button.active{color:var(--app-text);border-color:var(--app-accent)}
form,.alert-list{padding:18px}form{display:grid;gap:16px}form>label{display:grid;gap:6px;font-size:13px}form .app-control{width:100%;min-height:40px}
.alert-symbol{font-weight:600;margin:0}fieldset{display:flex;flex-wrap:wrap;gap:14px;align-items:center;border:0;padding:0}legend{font-size:13px;margin-bottom:10px}fieldset label{display:flex;align-items:center;gap:6px;font-size:13px}
.alert-hint{font-size:12px;line-height:1.7;color:var(--ui-muted);margin:0}.alert-message{font-size:13px;line-height:1.6;padding:12px 18px;background:var(--ui-elevated);overflow-wrap:anywhere}
footer,.alert-list-tools,.alert-actions{display:flex;gap:8px;flex-wrap:wrap}footer{justify-content:flex-end}.alert-list{display:grid;gap:16px}article{border-top:1px solid var(--app-border);padding-top:16px;display:grid;gap:12px}article strong{font-size:14px}article p{font-size:12px;color:var(--ui-muted);margin:6px 0;overflow-wrap:anywhere}
</style>
