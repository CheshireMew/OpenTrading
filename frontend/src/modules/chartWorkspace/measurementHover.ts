import { watch } from 'vue'
import i18n from '@/i18n'

type Measurement = { id: string; price: string; period: string }
export type MeasurementPicking = { at: (x: number, y: number) => Measurement | null }

export function installMeasurementHover(plot: HTMLElement, picking: MeasurementPicking) {
  const tooltip = plot.ownerDocument.createElement('div')
  tooltip.className = 'cw-measure-tooltip'
  tooltip.setAttribute('role', 'tooltip')
  tooltip.hidden = true
  plot.append(tooltip)
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: { id: string; clientX: number; clientY: number; canvas: HTMLCanvasElement } | undefined
  const hide = () => {
    clearTimeout(timer); timer = undefined; pending = undefined
    tooltip.hidden = true
  }
  const move = (event: PointerEvent) => {
    if (event.buttons || event.pointerType === 'touch' || !(event.target instanceof HTMLCanvasElement)) { hide(); return }
    const canvas = event.target, rect = canvas.getBoundingClientRect()
    const measurement = picking.at(event.clientX - rect.left, event.clientY - rect.top)
    if (!measurement) { hide(); return }
    if (pending?.id === measurement.id && Math.hypot(event.clientX - pending.clientX, event.clientY - pending.clientY) <= 4) return
    hide()
    pending = { id: measurement.id, clientX: event.clientX, clientY: event.clientY, canvas }
    timer = setTimeout(() => {
      timer = undefined
      if (!pending) return
      const rect = pending.canvas.getBoundingClientRect()
      const current = picking.at(pending.clientX - rect.left, pending.clientY - rect.top)
      if (!current || current.id !== pending.id) { hide(); return }
      const period = i18n.global.locale.value === 'en' ? current.period : current.period
        .replace(/(\d+) bars?/, '$1 根 K 线').replace(', ', ' · ')
        .replace(/(\d+)d\b/g, '$1天').replace(/(\d+)h\b/g, '$1小时')
        .replace(/(\d+)m\b/g, '$1分钟').replace(/(\d+)s\b/g, '$1秒')
      tooltip.textContent = `${current.price}\n${period}`
      tooltip.hidden = false
      const bounds = plot.getBoundingClientRect(), gap = 12
      const x = pending.clientX - bounds.left, y = pending.clientY - bounds.top
      const left = x + gap + tooltip.offsetWidth <= bounds.width ? x + gap : x - gap - tooltip.offsetWidth
      const top = y + gap + tooltip.offsetHeight <= bounds.height ? y + gap : y - gap - tooltip.offsetHeight
      tooltip.style.left = `${Math.max(4, Math.min(left, bounds.width - tooltip.offsetWidth - 4))}px`
      tooltip.style.top = `${Math.max(4, Math.min(top, bounds.height - tooltip.offsetHeight - 4))}px`
    }, 550)
  }
  plot.addEventListener('pointermove', move)
  plot.addEventListener('pointerleave', hide)
  plot.addEventListener('pointerdown', hide, true)
  plot.addEventListener('pointercancel', hide)
  plot.addEventListener('wheel', hide, { passive: true })
  plot.addEventListener('keydown', hide)
  window.addEventListener('blur', hide)
  window.addEventListener('resize', hide)
  document.addEventListener('visibilitychange', hide)
  const stopLocale = watch(i18n.global.locale, hide)
  return () => {
    hide(); stopLocale(); tooltip.remove()
    plot.removeEventListener('pointermove', move)
    plot.removeEventListener('pointerleave', hide)
    plot.removeEventListener('pointerdown', hide, true)
    plot.removeEventListener('pointercancel', hide)
    plot.removeEventListener('wheel', hide)
    plot.removeEventListener('keydown', hide)
    window.removeEventListener('blur', hide)
    window.removeEventListener('resize', hide)
    document.removeEventListener('visibilitychange', hide)
  }
}
