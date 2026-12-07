import { watch, type Ref } from 'vue'
import { getLocalStorage } from '@/utils/storage'
import { isRecord } from '@/utils/typeGuards'

const PREFIX = 'opentrading:preferences:'
type Fields = Record<string, Ref<any>>
type Rules<T extends Fields> = Partial<{ [K in keyof T]: (value: T[K]['value']) => boolean }>

export function readPreferences(key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(getLocalStorage()?.getItem(PREFIX + key) ?? 'null')
    return isRecord(value) ? value : {}
  } catch { return {} }
}

export function writePreferences(key: string, value: Record<string, unknown>) {
  try { getLocalStorage()?.setItem(PREFIX + key, JSON.stringify(value)) } catch { /* Keep controls usable if storage is unavailable. */ }
}

function restoreValue(saved: unknown, fallback: any): any {
  if (typeof fallback === 'number') return typeof saved === 'number' && Number.isFinite(saved) ? saved : fallback
  // Vue's number inputs can turn a string model into a number. Restore the
  // textual value too, including zero and an intentionally empty input.
  if (typeof fallback === 'string' && typeof saved === 'number' && Number.isFinite(saved)) return String(saved)
  if (Array.isArray(fallback)) return Array.isArray(saved) && saved.every(item => typeof item === typeof fallback[0]) ? saved : fallback
  if (isRecord(fallback)) return Object.fromEntries(Object.entries(fallback).map(([key, value]) => [key, restoreValue(isRecord(saved) ? saved[key] : undefined, value)]))
  return typeof saved === typeof fallback && saved !== null ? saved : fallback
}

/** Restore before registering page requests/watchers. Preferences have no cache
 * expiry; synchronous writes also survive an immediate reload or unmount. */
export function rememberPreferences<T extends Fields>(key: string, fields: T, rules: Rules<T> = {}) {
  const saved = readPreferences(key)
  for (const [name, field] of Object.entries(fields)) {
    if (!(name in saved)) continue
    const value = restoreValue(saved[name], field.value)
    if (!rules[name] || rules[name]!(value)) field.value = value
  }
  return watch(Object.values(fields), () => {
    writePreferences(key, Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value])))
  }, { deep: true, flush: 'sync' })
}
