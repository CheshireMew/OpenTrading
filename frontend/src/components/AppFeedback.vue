<template><!-- Messages are displayed outside the page layout. --></template>

<script setup lang="ts">
import { onActivated, onBeforeUnmount, onDeactivated, ref, useId, watch } from 'vue'
import { dismissFeedback, forgetFeedback, showFeedback, type FeedbackKind } from '@/app/feedback'

const props = withDefaults(defineProps<{
  message?: string | null; kind?: FeedbackKind; active?: boolean
  actionLabel?: string; actionDisabled?: boolean
}>(), { kind: 'error', active: true })
const emit = defineEmits<{ action: []; dismiss: [] }>()
const id = 'feedback-' + useId(), pageActive = ref(true)
watch([() => props.message, () => props.active, pageActive, () => props.actionDisabled, () => props.kind, () => props.actionLabel], ([message, active, visible]) => {
  if (!message?.trim() || !active || !visible) { dismissFeedback(id); return }
  showFeedback({ id, message: message.trim(), kind: props.kind, actionLabel: props.actionLabel,
    actionDisabled: props.actionDisabled, action: () => emit('action'), dismiss: () => emit('dismiss') })
}, { immediate: true })
onActivated(() => { pageActive.value = true })
onDeactivated(() => { pageActive.value = false; dismissFeedback(id) })
onBeforeUnmount(() => forgetFeedback(id))
</script>
