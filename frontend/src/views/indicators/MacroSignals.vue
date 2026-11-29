<template>
  <section class="macro-signals">
    <header class="macro-header">
      <h1 class="app-title">{{ t('nav.macroSignals') }}</h1>
      <nav class="macro-sections" :aria-label="t('macroSignals.sections')">
        <RouterLink v-for="section in MACRO_SECTIONS" :key="section.id" :to="{ name: section.name }">{{ t(section.label) }}</RouterLink>
      </nav>
    </header>
    <RouterView v-slot="{ Component }">
      <KeepAlive><component :is="Component" embedded /></KeepAlive>
    </RouterView>
  </section>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { MACRO_SECTIONS, rememberMacroSection } from '@/modules/market/macroSections'

const { t } = useI18n()
const route = useRoute()
watch(() => route.name, rememberMacroSection, { immediate: true })
</script>

<style scoped>
.macro-signals { min-height: 100%; background: var(--ui-canvas); }
.macro-header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 20px; padding: 12px 24px; border-bottom: 1px solid var(--ui-border); background: var(--ui-panel); }
.macro-header h1 { flex: 0 0 auto; font-size:22px; }
.macro-sections { display: flex; gap: 4px; min-width: 0; max-width: 100%; overflow-x: auto; scrollbar-width: thin; }
.macro-sections a { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; min-height: 32px; padding: 5px 10px; border-radius: 4px; color: var(--ui-muted); font-size: 13px; font-weight: 500; white-space: nowrap; }
.macro-sections a:hover { color: var(--ui-title); background: var(--ui-hover); }
.macro-sections a.router-link-exact-active { color: var(--ui-title); background: var(--ui-elevated); font-weight: 600; }
@container app-content (max-width:48rem) { .macro-header { gap:6px 14px; padding:10px 12px; } }
@media (pointer:coarse) { .macro-sections a { min-height:40px; } }
</style>
