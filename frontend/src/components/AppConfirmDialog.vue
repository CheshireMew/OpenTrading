<template>
  <Teleport to="body">
    <div v-if="request" class="workspace-dialog-backdrop" @click.self="finish(false)">
      <section ref="dialogRef" class="workspace-dialog confirm-dialog" tabindex="-1" role="dialog" aria-modal="true" :aria-label="request.title">
        <h2>{{ request.title }}</h2><p>{{ request.message || t('ui.deletePermanent') }}</p>
        <footer><button ref="cancel" type="button" class="app-button-secondary" @click="finish(false)">{{ t('chartWorkspace.cancel') }}</button><button type="button" class="app-button-primary" :class="{'confirm-delete':request.destructive!==false}" @click="finish(true)">{{ request.confirmLabel || t('ui.delete') }}</button></footer>
      </section>
    </div>
  </Teleport>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useModalDialog } from '@/composables/useModalDialog'
const { t } = useI18n(), cancel = ref<HTMLButtonElement>()
type Confirmation = {title:string;message?:string;confirmLabel?:string;destructive?:boolean}
const request = ref<Confirmation & {resolve:(result:boolean)=>void}>()
function finish(value:boolean) { const current=request.value; request.value=undefined;current?.resolve(value) }
function ask(options:Confirmation):Promise<boolean> { finish(false); return new Promise(resolve=>{request.value={...options,resolve}}) }
function confirm(name:string,message?:string):Promise<boolean> { return ask({title:t('ui.deleteNamed',{name}),message}) }
const { dialogRef }=useModalDialog(computed(()=>!!request.value),()=>finish(false),cancel)
onBeforeUnmount(()=>finish(false))
defineExpose({confirm,ask})
</script>
<style scoped>
.confirm-dialog{display:flex;flex-direction:column;width:min(420px,calc(100vw - 32px));padding:20px;color:var(--ui-text)}h2{flex-shrink:0;font-size:16px;font-weight:600;margin:0}p{min-height:0;overflow:auto;font-size:13px;color:var(--ui-muted);line-height:1.65;margin:12px 0 20px}footer{display:flex;flex-shrink:0;flex-wrap:wrap;justify-content:flex-end;gap:8px}.confirm-delete,.confirm-delete:hover:not(:disabled){background:var(--ui-negativeInk);color:var(--ui-onAccent)}
</style>
