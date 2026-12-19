import { onBeforeUnmount, onMounted } from 'vue'
import { getLocalStorage, readStorageValue } from '@/utils/storage'

import { researchApi } from './api'
import {
  loadDeliveredNotificationIds,
  WINDOWS_NOTIFICATION_DELIVERED_KEY,
} from './notificationEvents'
import { deliverAlertEvent, prepareAlertAudio, alertDeliveryStatus } from './alertDelivery'
import { PUBLIC_SITE } from '@/app/publicSite'
import { evaluateBrowserAlerts } from './browserResearch'
import { browserNotificationStore } from '@/modules/personal/browserStore'
import { createBrowserPriceAlerts } from './browserPriceAlerts'
import { startWebPush } from './webPush'
import {evaluateBrowserTechnicalAlerts} from './browserTechnicalAlerts'

const POLL_INTERVAL_MS = 3_000

export const useDesktopAlertNotifications = () => {
  let timer: number | undefined
  let technicalTimer: number | undefined, refreshTimer: number | undefined, retryTimer: number | undefined
  let running = false
  let deliveryRequested = false
  let disposed = false
  let prices: ReturnType<typeof createBrowserPriceAlerts> | undefined
  let stopPush: (() => void) | undefined
  const controller = new AbortController()
  const memoryDelivered = new Set<string>(), pendingReceipts = new Set<string>()
  let memoryCursor: string | null = null, migrated = false, pendingState = false
  const commit = async (ids: string[], cursor: string | null) => {
    for (const id of ids) { memoryDelivered.add(id); pendingReceipts.add(id) }
    memoryCursor = cursor; migrated = true; pendingState = true
    try {
      await browserNotificationStore.commit([...pendingReceipts], cursor)
      pendingReceipts.clear()
      pendingState = false
    } catch { /* Retain session receipts until persistent storage recovers. */ }
  }
  const deliverPending = async () => {
      const state = await browserNotificationStore.state().catch(() => ({ cursor: memoryCursor, migrated }))
      if (!state.migrated && !migrated) {
        const storage = getLocalStorage()
        let stored: string | null = null
        try { stored = storage ? readStorageValue(storage, WINDOWS_NOTIFICATION_DELIVERED_KEY) : null } catch { /* No legacy receipts to migrate. */ }
        await commit(loadDeliveredNotificationIds(stored), state.cursor)
      }
      let cursor = pendingState ? memoryCursor : state.cursor
      // Bound each poll without returning to the head until the backlog is drained.
      // Delivery receipts are independent of the user's acknowledgement state.
      for (let batch = 0; batch < 5 && !disposed; batch++) {
        const page = await researchApi.listEvents('alert_triggered', true, 100, cursor ?? undefined, controller.signal)
        if (disposed) return
        const items = page.items ?? []
        const delivered = items.length ? await browserNotificationStore.delivered(items.map(event => event.id)).catch(() => new Set<string>()) : new Set<string>()
        const pending = items.filter(event => !event.acknowledgedAt && !delivered.has(event.id) && !memoryDelivered.has(event.id)).reverse()
        let next = cursor
        try {
          for (const event of pending) {
            if (disposed) break
            await deliverAlertEvent(event)
            memoryDelivered.add(event.id); pendingReceipts.add(event.id)
          }
          next = disposed ? cursor : page.nextCursor ?? null
        } finally {
          // A receipt failure must not suppress delivery or repeat an event
          // already delivered earlier in this poll or session.
          if (pendingState || pendingReceipts.size || cursor !== next) await commit([], next)
        }
        cursor = next
        if (!cursor) break
      }
      if (cursor || pendingState) retryDelivery()
  }

  const retryDelivery = () => {
    if (!PUBLIC_SITE || disposed || retryTimer !== undefined) return
    retryTimer = window.setTimeout(() => { retryTimer = undefined; void poll() }, POLL_INTERVAL_MS)
  }
  const poll = async () => {
    if (disposed) return
    if (running) { deliveryRequested = true; return }
    running = true
    try {
      do {
        deliveryRequested = false
        if (navigator.locks) {
          await navigator.locks.request('opentrading:alert-delivery', { ifAvailable: true }, async lock => {
            if (lock) await deliverPending()
            else retryDelivery()
          })
        } else await deliverPending()
      } while (deliveryRequested && !disposed)
    } catch {
      retryDelivery()
    } finally {
      running = false
    }
  }

  const checkMarket = () => {
    void evaluateBrowserAlerts(controller.signal).then(result => {
      if (result.triggeredCount) { void poll(); prices?.refresh() }
    }).catch(() => {})
  }
  const checkTechnical = () => {
    void evaluateBrowserTechnicalAlerts(controller.signal, () => void poll()).catch(() => {})
  }
  // Price subscriptions own the enabled-rule snapshot, including changes from
  // other tabs. Keep active monitoring alive even when the page is hidden.
  const schedule = (market: boolean, technical: boolean) => {
    if (disposed) return
    if (market && timer === undefined) {
      checkMarket()
      timer = window.setInterval(checkMarket, POLL_INTERVAL_MS)
    } else if (!market && timer !== undefined) {
      window.clearInterval(timer); timer = undefined
    }
    if (technical && technicalTimer === undefined) {
      checkTechnical()
      technicalTimer = window.setInterval(checkTechnical, 1000)
    } else if (!technical && technicalTimer !== undefined) {
      window.clearInterval(technicalTimer); technicalTimer = undefined
    }
  }

  const unlockAudio = () => {
    if (prices?.soundEnabled() || alertDeliveryStatus.value === 'alertSoundBlocked') void prepareAlertAudio().then(ready => {
      if (ready && alertDeliveryStatus.value === 'alertSoundBlocked') alertDeliveryStatus.value = ''
    })
  }

  const pollWhenVisible = () => {
    if (document.visibilityState !== 'visible') return
    void poll()
    prices?.refresh()
    if (PUBLIC_SITE && timer !== undefined) checkMarket()
    if (technicalTimer !== undefined) checkTechnical()
  }

  onMounted(() => {
    stopPush = startWebPush(() => void poll())
    void poll()
    if (PUBLIC_SITE) {
      prices = createBrowserPriceAlerts(() => void poll(), schedule)
      // Reconcile lost cross-tab events and storage recovery infrequently.
      refreshTimer = window.setInterval(() => { prices?.refresh(); void poll() }, typeof BroadcastChannel === 'undefined' ? POLL_INTERVAL_MS : 60_000)
    } else timer = window.setInterval(poll, POLL_INTERVAL_MS)
    window.addEventListener('pointerdown', unlockAudio, true)
    window.addEventListener('keydown', unlockAudio, true)
    window.addEventListener('focus', pollWhenVisible)
    document.addEventListener('visibilitychange', pollWhenVisible)
    window.addEventListener('opentrading:notification-permission', pollWhenVisible)
  })

  onBeforeUnmount(() => {
    disposed = true
    prices?.dispose()
    stopPush?.()
    controller.abort()
    if (timer !== undefined) window.clearInterval(timer)
    if (technicalTimer !== undefined) window.clearInterval(technicalTimer)
    if (refreshTimer !== undefined) window.clearInterval(refreshTimer)
    if (retryTimer !== undefined) window.clearTimeout(retryTimer)
    window.removeEventListener('focus', pollWhenVisible)
    document.removeEventListener('visibilitychange', pollWhenVisible)
    window.removeEventListener('opentrading:notification-permission', pollWhenVisible)
    window.removeEventListener('pointerdown', unlockAudio, true)
    window.removeEventListener('keydown', unlockAudio, true)
  })
}
