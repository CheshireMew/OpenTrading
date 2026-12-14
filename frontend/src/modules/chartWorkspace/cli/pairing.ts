import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { Controllers } from './types'
import { cw } from '../locale'

export function useChartPairing(controllers: Omit<Controllers, 'active'>, options: {
  loading: Ref<boolean>
  active(): boolean
  confirm(): Promise<boolean> | undefined
  fail(error: unknown): void
}) {
  const { loading, fail } = options
  const { workspace } = controllers.chart
  const otConnected = ref(false)
  let closeConnection: (() => void) | undefined
  function disconnectOt() { closeConnection?.(); closeConnection = undefined; otConnected.value = false }
  async function connectOt(key: string) {
    if (!options.active() || !workspace.value) return
    const allow = await options.confirm()
    if (!allow || !options.active()) return
    const { connectLocal } = await import('./connection')
    if (!options.active()) return
    closeConnection = connectLocal(key, {
      ...controllers, active: () => options.active() && !loading.value,
    }, value=>{ otConnected.value=value }, ()=>fail(new Error(cw('otFailed'))))
  }
  let pairingPending = false
  function requestOtConnection() {
    const key = /^#ot-connect=([a-zA-Z0-9_-]{43})$/.exec(location.hash)?.[1]
    if (!key || !options.active()) return
    history.replaceState(history.state, '', location.pathname + location.search)
    if (pairingPending || otConnected.value) return
    pairingPending = true
    const ask = () => void connectOt(key).catch(fail).finally(() => { pairingPending = false })
    if (!loading.value && workspace.value) return ask()
    const stop = watch(loading, busy => { if (!busy) { stop(); ask() } })
  }
  onMounted(() => {
    window.addEventListener('hashchange',requestOtConnection)
    window.addEventListener('pagehide',disconnectOt)
    requestOtConnection()
  })
  onBeforeUnmount(() => {
    disconnectOt()
    window.removeEventListener('hashchange', requestOtConnection)
    window.removeEventListener('pagehide', disconnectOt)
  })
  return { otConnected, disconnectOt }
}
