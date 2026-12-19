import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './style.css'
import './styles/workspace-layouts.css'
import { applyImportedPreferences } from './modules/personal/browserPreferences'
import {applySyncPreferences,watchPersonalSyncConnection} from './modules/personal/personalSyncData'

const recovery = document.getElementById('app-recovery') as HTMLAnchorElement | null
function offerReload(path = location.href) {
  if (!recovery) return
  recovery.href = path
  recovery.hidden = false
  recovery.classList.add('load-failed')
  recovery.setAttribute('role', 'alert')
}
async function start() {
  await applyImportedPreferences().catch(() => {})
  await applySyncPreferences().catch(()=>{})
  const [{ default: App }, { default: router }, { default: i18n }] = await Promise.all([import('./App.vue'), import('./router'), import('./i18n')])
  router.onError((_error, to) => offerReload(router.resolve(to).href))
  router.afterEach((_to, _from, failure) => { if (recovery && !failure) recovery.hidden = true })
  createApp(App).use(createPinia()).use(router).use(i18n).mount('#app')
  watchPersonalSyncConnection(async()=>{(await import('./modules/personal/personalSync')).startPersonalSync()})
}
void start().catch(() => offerReload())
