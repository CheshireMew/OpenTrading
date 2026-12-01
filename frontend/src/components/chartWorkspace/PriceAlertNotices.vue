<template>
  <AppFeedback :message="alertNotices.length&&alertDeliveryStatus==='alertSoundBlocked'?cw('alertSoundBlocked'):''" kind="warning" :action-label="cw('alertTestSound')" @action="retryAudio" />
  <AppFeedback v-for="event in alertNotices" :key="event.id" :message="event.title+(event.body?' · '+event.body:'')" kind="warning" @dismiss="dismissAlertNotice(event.id)" />
</template>
<script setup lang="ts">
import { alertNotices, dismissAlertNotice, alertDeliveryStatus, playAlertSound } from '@/modules/research/alertDelivery'
import AppFeedback from '@/components/AppFeedback.vue'
import { cw } from '@/modules/chartWorkspace/locale'
async function retryAudio() { if (await playAlertSound()) alertDeliveryStatus.value = '' }
</script>
