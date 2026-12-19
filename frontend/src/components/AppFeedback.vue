<template>
  <div v-if="persistent && active && message?.trim()" role="alert" class="app-request-error">
    <span>{{ message }}</span>
    <button v-if="actionLabel" type="button" :disabled="actionDisabled" @click="emit('action')">{{ actionLabel }}</button>
  </div>
</template>

<script setup lang="ts">
import { onActivated, onBeforeUnmount, onDeactivated, ref, useId, watch } from 'vue'
import { dismissFeedback, forgetFeedback, showFeedback, type FeedbackKind } from '@/app/feedback'

const props = withDefaults(defineProps<{
  message?: string | null; kind?: FeedbackKind; active?: boolean; persistent?: boolean
  actionLabel?: string; actionDisabled?: boolean
}>(), { kind: 'error', active: true })
const emit = defineEmits<{ action: []; dismiss: [] }>()
const id = 'feedback-' + useId(), pageActive = ref(true)
watch([() => props.message, () => props.active, pageActive, () => props.actionDisabled, () => props.kind, () => props.actionLabel, () => props.persistent], ([message, active, visible]) => {
  if (props.persistent || !message?.trim() || !active || !visible) { dismissFeedback(id); return }
  showFeedback({ id, message: message.trim(), kind: props.kind, actionLabel: props.actionLabel,
    actionDisabled: props.actionDisabled, action: () => emit('action'), dismiss: () => emit('dismiss') })
}, { immediate: true })
onActivated(() => { pageActive.value = true })
onDeactivated(() => { pageActive.value = false; dismissFeedback(id) })
onBeforeUnmount(() => forgetFeedback(id))
</script>

<style scoped>
.app-request-error { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:8px 12px; color:var(--ui-negative); background:var(--ui-panel); font-size:13px; overflow-wrap:anywhere }
.app-request-error button { color:var(--ui-accent); font:inherit; flex-shrink:0; text-decoration:underline; padding:5px; cursor:pointer }
</style>
