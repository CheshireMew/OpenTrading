import { onActivated, onDeactivated, onScopeDispose, ref } from 'vue'
import { parseUtcDate } from '@/utils/utcDate'

// Pending requests cannot extend the previous observation's validity.
export function useQuoteExpiry() {
  const expired = ref(false)
  let deadline: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = true, disposed = false

  function check() {
    clearTimeout(timer)
    if (deadline === undefined || disposed) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) expired.value = true
    else if (!expired.value && active) timer = setTimeout(check, Math.min(remaining, 2_147_483_647))
  }

  function accept(until?: string | null) {
    const next = until == null ? undefined : parseUtcDate(until)?.getTime()
    if (disposed || (until != null && (next === undefined || next <= Date.now()))) return false
    deadline = next
    expired.value = false
    check()
    return true
  }

  function resume() {
    active = true
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', check)
    check()
  }
  function pause() {
    active = false
    clearTimeout(timer)
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', check)
  }
  resume()
  onActivated(resume)
  onDeactivated(pause)
  onScopeDispose(() => { disposed = true; pause() })
  return { expired, accept }
}
