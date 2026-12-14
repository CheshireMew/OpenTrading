import i18n from '@/i18n'

export const cw = (key: string, params: Record<string, string | number> = {}) =>
  i18n.global.t('chartWorkspace.' + key, params)
