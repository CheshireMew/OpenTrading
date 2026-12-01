import { shallowRef } from 'vue'

export type FeedbackKind = 'error' | 'warning' | 'success' | 'info'
export type FeedbackMessage = {
  id: string
  message: string
  kind: FeedbackKind
  actionLabel?: string
  actionDisabled?: boolean
  action?: () => void
  dismiss?: () => void
}

export const feedbackMessages = shallowRef<FeedbackMessage[]>([])
const timers = new Map<string, { handle?: ReturnType<typeof setTimeout>; remaining: number; started: number }>()
const recent = new Map<string, { message: string; at: number }>()

export function dismissFeedback(id: string) {
  clearTimeout(timers.get(id)?.handle)
  timers.delete(id)
  feedbackMessages.value = feedbackMessages.value.filter(item => item.id !== id)
}

export function resumeFeedback(id: string) {
  const timer = timers.get(id)
  if (!timer || timer.handle !== undefined) return
  timer.started = Date.now()
  timer.handle = setTimeout(() => dismissFeedback(id), timer.remaining)
}

export function pauseFeedback(id: string) {
  const timer = timers.get(id)
  if (!timer || timer.handle === undefined) return
  clearTimeout(timer.handle)
  timer.handle = undefined
  timer.remaining = Math.max(0, timer.remaining - (Date.now() - timer.started))
}

export function showFeedback(item: FeedbackMessage) {
  const current = feedbackMessages.value.find(message => message.id === item.id)
  if (current) {
    feedbackMessages.value = feedbackMessages.value.map(message => message.id === item.id ? item : message)
    if (current.message === item.message) return
  }
  const previous = recent.get(item.id)
  if (!current && previous?.message === item.message && Date.now() - previous.at < 60_000) return
  if (feedbackMessages.value.some(message => message.id !== item.id && message.message === item.message)) return
  dismissFeedback(item.id)
  while (feedbackMessages.value.length >= 3) dismissFeedback(feedbackMessages.value[0]!.id)
  feedbackMessages.value = [...feedbackMessages.value, item]
  recent.set(item.id, { message: item.message, at: Date.now() })
  timers.set(item.id, { remaining: item.kind === 'error' || item.kind === 'warning' ? 6000 : 3500, started: 0 })
  resumeFeedback(item.id)
}

export function forgetFeedback(id: string) {
  dismissFeedback(id)
  recent.delete(id)
}

export function actOnFeedback(item: FeedbackMessage) {
  if (item.actionDisabled) return
  forgetFeedback(item.id)
  item.action?.()
}
