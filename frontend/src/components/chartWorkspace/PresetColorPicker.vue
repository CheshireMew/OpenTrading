<template><div ref="host" /></template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { presetColorControl } from '@/modules/chartWorkspace/presetColorControl'

const props = defineProps<{ value: string; label: string }>()
const emit = defineEmits<{ change: [color: string] }>()
const host = ref<HTMLElement>()
let control: ReturnType<typeof presetColorControl> | undefined
onMounted(() => {
  control = presetColorControl(() => props.value, () => props.label, color => emit('change', color))
  host.value!.append(control.el)
})
watch(() => [props.value, props.label], () => control?.refresh())
onBeforeUnmount(() => control?.close())
</script>
