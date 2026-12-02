<template>
  <span class="app-action-label">
    <span :class="{ 'is-hidden': busy }" :aria-hidden="busy || undefined">{{ idle }}</span>
    <span :class="{ 'is-hidden': !busy }" :aria-hidden="!busy || undefined">{{ pending }}</span>
  </span>
</template>

<script setup lang="ts">
defineProps<{ busy: boolean; idle: string; pending: string }>()
</script>

<style scoped>
.app-action-label{display:inline-grid;vertical-align:middle}.app-action-label>span{grid-area:1/1;white-space:nowrap}.is-hidden{visibility:hidden}
</style>
