<template>
  <details v-if="book" class="paper-book-fill">
    <summary>{{ cw('paperBookFillDetails') }} · {{ formatDate(book.observedAt,true) }}</summary>
    <table><thead><tr><th>{{ cw('replayPrice') }}</th><th>{{ cw('replayQuantity') }}</th></tr></thead><tbody><tr v-for="level in book.levels" :key="level.price"><td>{{ formatNumber(level.price,12) }}</td><td>{{ formatQuantity(level.quantity) }}</td></tr></tbody></table>
  </details>
</template>
<script setup lang="ts">
import type {BookFillEvidence} from '@/modules/chartWorkspace/executionCosts'
import {cw,formatDate,formatNumber} from '@/modules/chartWorkspace/locale'
import {formatQuantity} from '@/modules/chartWorkspace/replayQuantity'
defineProps<{book?:BookFillEvidence}>()
</script>
<style scoped>
.paper-book-fill{margin-top:6px;font-size:11px}.paper-book-fill summary{cursor:pointer;color:var(--cw-muted)}.paper-book-fill table{width:100%;margin-top:6px;font-variant-numeric:tabular-nums}.paper-book-fill th,.paper-book-fill td{padding:3px 6px;text-align:right}.paper-book-fill th:first-child,.paper-book-fill td:first-child{text-align:left}
</style>
