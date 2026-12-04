import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './style.css'
import './styles/workspace-layouts.css'
import { applyImportedPreferences } from './modules/personal/browserPreferences'
import {applySyncPreferences,watchPersonalSyncConnection} from './modules/personal/personalSyncData'

async function start() {
  await applyImportedPreferences().catch(() => {})
  await applySyncPreferences().catch(()=>{})
  const [{ default: App }, { default: router }, { default: i18n }] = await Promise.all([import('./App.vue'), import('./router'), import('./i18n')])
  createApp(App).use(createPinia()).use(router).use(i18n).mount('#app')
  watchPersonalSyncConnection(async()=>{(await import('./modules/personal/personalSync')).startPersonalSync()})
}
void start()
