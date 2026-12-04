<template>
  <div class="remote-channels">
    <div class="remote-toggles"><label :title="!notificationOptions?.emailConfigured?cw('remoteMailNotConfigured'):undefined"><input v-model="form.emailEnabled" type="checkbox" :disabled="!form.emailEnabled&&!notificationOptions?.emailConfigured" />{{ cw('remoteEmail') }}</label><label><input v-model="form.webhookEnabled" type="checkbox" />Webhook</label></div>
    <template v-if="form.emailEnabled">
      <label>{{ cw('remoteRecipient') }}<input ref="emailInput" v-model="form.email" class="app-control" type="email" maxlength="320" required /></label>
      <div v-if="notificationOptions?.emailVerification" class="remote-verification"><span v-if="verified">{{ cw('remoteVerified') }}</span><template v-else><button type="button" class="app-button-secondary" :disabled="busy||Date.now()<retryAt" @click="sendCode">{{ cw('remoteSendCode') }}</button><template v-if="challenge"><input v-model="code" class="app-control" inputmode="numeric" maxlength="6" :aria-label="cw('remoteCode')" @keydown.enter.stop.prevent="verify" /><button type="button" class="app-button-secondary" :disabled="busy||!/^\d{6}$/.test(code)" @click="verify">{{ cw('remoteVerify') }}</button></template></template></div>
    </template>
    <template v-if="form.webhookEnabled">
      <label>{{ cw('remoteWebhookUrl') }}<input v-model="form.url" class="app-control" type="url" placeholder="https://" maxlength="4096" required /></label>
      <label>{{ cw('remoteMessage') }}<textarea v-model="form.message" class="app-control" rows="3" maxlength="20000" :placeholder="cw('remoteMessageDefault')" /></label>
      <p class="remote-hint" v-text="variableHint" />
      <details><summary>{{ cw('remoteAdvanced') }}</summary><label>{{ cw('remoteHeaders') }}<textarea ref="headersInput" v-model="form.headers" class="app-control" rows="3" spellcheck="false" /></label><label>{{ cw('remoteSigningSecret') }}<input v-model="form.secret" class="app-control" type="password" maxlength="1000" autocomplete="off" /></label></details>
    </template>
    <p v-if="form.emailEnabled||form.webhookEnabled" class="remote-hint">{{ cw('remoteSharingHint') }}</p>
    <AppFeedback :message="error||headersError" />
  </div>
</template>
<script setup lang="ts">
import {computed,onBeforeUnmount,onMounted,reactive,ref,watch,watchEffect} from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import {cw} from '@/modules/chartWorkspace/locale'
import {notificationOptions,verifiedEmails,loadNotificationOptions,requestEmailVerification,confirmEmailVerification} from '@/modules/research/webPush'
const model=defineModel<string>({default:''})
const form=reactive({emailEnabled:false,email:'',webhookEnabled:false,url:'',headers:'{}',secret:'',message:''})
const error=ref(''),headersError=ref(''),busy=ref(false),challenge=ref(''),code=ref(''),retryAt=ref(0),clock=ref(Date.now())
const emailInput=ref<HTMLInputElement>(),headersInput=ref<HTMLTextAreaElement>()
const verified=computed(()=>verifiedEmails.value.includes(form.email.trim()))
const variableHint=computed(()=>cw('remoteVariables',Object.fromEntries(['ticker','exchange','close','time','message','event_id'].map(key=>[key,'{{'+key+'}}']))))
let published:string|undefined,loading=false
watch(model,value=>{if(value===published)return;published=undefined;loading=true;try{const data=JSON.parse(value||'{}');Object.assign(form,{emailEnabled:Object.prototype.hasOwnProperty.call(data,'email'),email:data.email??'',webhookEnabled:!!data.webhook,url:data.webhook?.url??'',headers:JSON.stringify(data.webhook?.headers??{},null,2),secret:data.webhook?.secret??'',message:data.webhook?.message??''})}catch{}finally{loading=false}},{immediate:true,flush:'sync'})
watch(form,()=>{
  if(loading)return
  let headers:Record<string,string>={}
  try{if(form.webhookEnabled){headers=JSON.parse(form.headers||'{}');if(!headers||typeof headers!=='object'||Array.isArray(headers)||Object.values(headers).some(value=>typeof value!=='string'))throw Error()}headersError.value=''}catch{headersError.value=cw('remoteInvalidHeaders');return}
  const data={...(form.emailEnabled?{email:form.email.trim()}:{}),...(form.webhookEnabled?{webhook:{url:form.url.trim(),headers,secret:form.secret,message:form.message}}:{})}
  published=Object.keys(data).length?JSON.stringify(data):'';model.value=published
},{deep:true,flush:'sync'})
watchEffect(()=>emailInput.value?.setCustomValidity(form.emailEnabled&&notificationOptions.value?.emailVerification&&!verified.value?cw('remoteVerifyRequired'):''))
watchEffect(()=>headersInput.value?.setCustomValidity(headersError.value))
async function sendCode(){busy.value=true;error.value='';try{const result=await requestEmailVerification(form.email.trim());challenge.value=result.id;retryAt.value=Date.now()+result.retryAfter!*1000}catch(cause){error.value=String((cause as Error).message??cause)}finally{busy.value=false}}
async function verify(){if(!challenge.value||busy.value)return;busy.value=true;error.value='';try{await confirmEmailVerification(challenge.value,code.value);challenge.value='';code.value=''}catch(cause){error.value=String((cause as Error).message??cause)}finally{busy.value=false}}
watch(()=>form.email,()=>{challenge.value='';code.value=''})
let timer:ReturnType<typeof setInterval>|undefined
onMounted(()=>{void loadNotificationOptions().catch(()=>{});timer=setInterval(()=>{clock.value=Date.now();if(clock.value>=retryAt.value)retryAt.value=0},1000)})
onBeforeUnmount(()=>{if(timer)clearInterval(timer)})
</script>
<style scoped>
.remote-channels{display:flex;flex-direction:column;gap:8px}.remote-channels label{display:flex;flex-direction:column;gap:5px}.remote-toggles,.remote-verification{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.remote-toggles label{flex-direction:row;align-items:center}.remote-hint{font-size:12px;color:var(--ui-muted);line-height:1.5}.remote-channels details label{margin-top:8px}.remote-channels textarea{resize:vertical;max-height:180px}.remote-verification input{width:100px}
</style>
