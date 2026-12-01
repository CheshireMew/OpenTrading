<template>
  <Teleport :to="activeModalHost??'body'">
    <div class="app-toasts">
      <article v-for="item in feedbackMessages" :key="item.id" class="app-toast" :class="'app-toast-'+item.kind"
        :role="item.kind==='error'||item.kind==='warning'?'alert':'status'"
        @mouseenter="pauseFeedback(item.id)" @mouseleave="resumeFeedback(item.id)"
        @focusin="pauseFeedback(item.id)" @focusout="resumeFeedback(item.id)">
        <p>{{ item.message }}</p>
        <button v-if="item.actionLabel" type="button" class="app-toast-action" :disabled="item.actionDisabled" @click="actOnFeedback(item)">{{ item.actionLabel }}</button>
        <button type="button" class="app-toast-close" :aria-label="t('common.close')" @click="dismissFeedback(item.id);item.dismiss?.()">×</button>
      </article>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { activeModalHost } from '@/composables/useModalDialog'
import { feedbackMessages, dismissFeedback, pauseFeedback, resumeFeedback, actOnFeedback } from '@/app/feedback'
const { t } = useI18n()
</script>

<style scoped>
.app-toasts{position:fixed;right:16px;bottom:16px;z-index:200;display:grid;gap:8px;width:min(400px,calc(100vw - 32px));max-height:calc(100dvh - 32px);pointer-events:none}
.app-toast{display:flex;align-items:center;gap:10px;min-width:0;padding:10px 10px 10px 14px;border:1px solid var(--ui-borderStrong);border-radius:6px;background:var(--ui-panel);color:var(--ui-text);box-shadow:0 4px 20px #0002;pointer-events:auto;font:13px/1.5 Arial,"Microsoft YaHei",sans-serif}
.app-toast p{flex:1;min-width:0;max-height:120px;overflow:auto;overflow-wrap:anywhere;margin:0}
.app-toast-error{border-left:3px solid var(--ui-negative)}.app-toast-warning{border-left:3px solid var(--ui-favorite)}.app-toast-success{border-left:3px solid var(--ui-positive)}
.app-toast button{flex-shrink:0;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;font:inherit}
.app-toast button:focus-visible{outline:2px solid var(--ui-accent);outline-offset:2px}.app-toast button:hover{background:var(--ui-hover)}.app-toast button:disabled{opacity:.45;cursor:default}
.app-toast-action{max-width:110px;padding:5px;text-decoration:underline}.app-toast-close{width:28px;height:28px;font-size:20px!important}
</style>
