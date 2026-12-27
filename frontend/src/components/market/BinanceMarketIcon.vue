<template>
  <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" class="shrink-0"
    :class="market === 'spot' ? 'text-amber-400' : 'text-blue-600 dark:text-blue-400'"
    fill="currentColor" stroke-linecap="round" stroke-linejoin="round">
    <template v-if="market === 'spot'">
      <circle cx="10" cy="10" r="9" />
      <path d="M13 6.8C12.3 6.2 11.3 6 10 6c-1.9 0-3 .8-3 2s1.2 1.7 3 2 3 .8 3 2-1.1 2-3 2c-1.3 0-2.5-.4-3.3-1.1M10 4.5V6m0 8v1.5"
        fill="none" stroke="#613600" stroke-width="1.9" />
    </template>
    <path v-else d="M5.6 15V3M2 6.8 5.6 3l3.6 3.8M14.4 5v12m-3.6-3.8 3.6 3.8 3.6-3.8"
      fill="none" stroke="currentColor" stroke-width="2.6" />
  </svg>
</template>

<script setup lang="ts">
defineProps<{ market: 'spot' | 'usdm' }>()
</script>
