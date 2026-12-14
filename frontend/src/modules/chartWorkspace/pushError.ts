import { computed } from 'vue'
import { webPushError } from '../research/webPush'
import { cw } from './locale'

const localized = new Set(['pushPermissionRequired', 'pushTooManyRules', 'pushTechnicalUnavailable', 'pushPayloadTooLarge'])
export const pushError = computed(() => {
  const code = webPushError.value
  if (!code) return ''
  return localized.has(code) ? cw(code) : cw('pushSyncFailed') + ' ' + code
})
