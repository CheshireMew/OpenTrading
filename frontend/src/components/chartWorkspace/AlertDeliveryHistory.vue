<template>
  <details class="delivery-history" @toggle="toggle">
    <summary>{{ cw('remoteHistory') }}</summary>
    <AppFeedback :message="error" />
    <div class="delivery-list"><article v-for="item in items" :key="item.id"><div><strong>{{ item.title||item.ruleId }}</strong><span>{{ item.channel==='email'?cw('remoteEmail'):'Webhook' }} · {{ cw('remoteStatus_'+item.status) }}</span></div><time>{{ formatDate(item.createdAt) }}</time><p v-if="item.error">{{ item.error }}</p><button v-if="item.status==='failed'" type="button" class="app-button-secondary" :disabled="busy" @click="retry(item.id)">{{ cw('retry') }}</button></article><p v-if="!items.length&&!busy">{{ cw('remoteNoDeliveries') }}</p></div>
    <button type="button" class="app-button-secondary" :disabled="busy" @click="refresh()">{{ cw('refresh') }}</button><button v-if="next" type="button" class="app-button-secondary" :disabled="busy" @click="refresh(true)">{{ cw('remoteMore') }}</button>
  </details>
</template>
<script setup lang="ts">
import {ref} from 'vue'
import AppFeedback from '@/components/AppFeedback.vue'
import {cw,formatDate} from '@/modules/chartWorkspace/locale'
import type {AlertDeliveryState} from '@/modules/chartWorkspace/generatedContracts'
import {alertDeliveryPage,retryAlertDelivery} from '@/modules/research/webPush'
const props=defineProps<{ruleId?:string}>()
const items=ref<AlertDeliveryState[]>([]),next=ref<string|null>(),busy=ref(false),error=ref('')
function toggle(event:Event){if((event.target as HTMLDetailsElement).open)void refresh()}
async function refresh(more=false){if(busy.value)return;busy.value=true;error.value='';try{const page=await alertDeliveryPage(props.ruleId,more?next.value??undefined:undefined);items.value=more?[...items.value,...page.items]:page.items;next.value=page.nextCursor}catch(cause){error.value=String((cause as Error).message??cause)}finally{busy.value=false}}
async function retry(id:string){busy.value=true;error.value='';try{const row=await retryAlertDelivery(id);items.value=items.value.map(item=>item.id===id?row:item)}catch(cause){error.value=String((cause as Error).message??cause)}finally{busy.value=false}}
</script>
<style scoped>
.delivery-history{padding:8px 0;border-top:1px solid var(--ui-border)}.delivery-history summary{cursor:pointer}.delivery-list{max-height:240px;overflow:auto;margin:8px 0;font-size:12px}.delivery-list article{padding:8px 0;border-bottom:1px solid var(--ui-border)}.delivery-list article>div{display:flex;justify-content:space-between;gap:8px}.delivery-list p{color:var(--ui-muted);overflow-wrap:anywhere}.delivery-list time{color:var(--ui-muted)}
</style>
