import type { InputSchema, InputValue } from '@luxalgo/vela'
import { h, render as renderIcon } from 'vue'
import IconEye from '@tabler/icons-vue/icons/IconEye'
import IconEyeOff from '@tabler/icons-vue/icons/IconEyeOff'
import { cw } from './locale'
import { MA_COLORS, MA_DEFAULT_WIDTH, MA_LINES_KEY, MA_SOURCES, movingAverageLines, movingAverageOpacity } from './movingAverages'
import { movingAverageColorControl } from './movingAverageColorControl'
import { movingAverageWidthControl } from './movingAverageWidthControl'

function visibilityIcon(visible: boolean) {
  const host = document.createElement('span')
  renderIcon(h(visible ? IconEye : IconEyeOff, { size: 18, stroke: '1.5', 'aria-hidden': 'true', focusable: 'false' }), host)
  const icon = host.firstElementChild!.cloneNode(true)
  renderIcon(null, host)
  return icon
}

export type IndicatorSettingsDetail = {
  id: string
  values: Record<string, InputValue>
  propValues: Record<string, InputValue>
  tabs: { name: string; inputs: InputSchema[]; body: HTMLElement }[]
  inputBody?: HTMLElement
  onCancel?: () => void
  onReset?: () => void
  onClose?: (outcome: 'accept' | 'cancel' | 'rebuild') => void
  commit: (key: string, value: InputValue) => void
}

export function configureMovingAverageSettings(type: string | undefined, detail: IndicatorSettingsDetail) {
  if (type !== 'sma' && type !== 'ema') return
  const body = document.createElement('div')
  body.className = 'cw-ma-settings'
  const lines = movingAverageLines(detail.values)
  let opacity = movingAverageOpacity(detail.values)
  const fields = ['length', 'offset', 'color', 'width'] as const
  const commitExtras = () => detail.commit(MA_LINES_KEY, JSON.stringify(lines.slice(1).map(({ id, length, offset, color, width, visible }) => ({ id, length, offset, color, width, visible }))))
  const update = (index: number, key: typeof fields[number] | 'visible', value: InputValue) => {
    Object.assign(lines[index]!, { [key]: value })
    if (index === 0) detail.commit(key, value)
    else commitExtras()
  }
  const render = () => {
    body.replaceChildren()
    const sourceLabel = document.createElement('label'), sourceTitle = document.createElement('span'), sourceControl = document.createElement('select')
    sourceLabel.className = 'cw-ma-source'; sourceTitle.textContent = cw('maSource')
    sourceControl.dataset.maSource = ''; sourceControl.setAttribute('aria-label', cw('maSource'))
    for (const source of MA_SOURCES) { const option = document.createElement('option'); option.value = source; option.textContent = source; sourceControl.append(option) }
    sourceControl.value = lines[0]!.source
    sourceControl.addEventListener('change', () => {
      for (const line of lines) line.source = sourceControl.value
      detail.commit('source', sourceControl.value)
    })
    sourceLabel.append(sourceTitle, sourceControl)
    const controls = document.createElement('div'), opacityLabel = document.createElement('label')
    const opacityTitle = document.createElement('span'), opacityControl = document.createElement('input'), opacityValue = document.createElement('output')
    controls.className = 'cw-ma-controls'; opacityLabel.className = 'cw-ma-opacity'
    opacityTitle.textContent = cw('maOpacity'); opacityValue.textContent = `${opacity}%`
    opacityControl.type = 'range'; opacityControl.min = '0'; opacityControl.max = '100'; opacityControl.step = '1'
    opacityControl.value = String(opacity); opacityControl.dataset.maOpacity = ''
    opacityControl.setAttribute('aria-label', cw('maOpacity')); opacityControl.setAttribute('aria-valuetext', `${opacity}%`)
    opacityControl.style.setProperty('--cw-ma-opacity', `${opacity}%`)
    opacityControl.addEventListener('input', () => {
      opacity = Number(opacityControl.value); opacityValue.textContent = `${opacity}%`
      opacityControl.setAttribute('aria-valuetext', `${opacity}%`)
      opacityControl.style.setProperty('--cw-ma-opacity', `${opacity}%`)
      detail.commit('opacity', opacity)
    })
    opacityLabel.append(opacityTitle, opacityControl, opacityValue); controls.append(sourceLabel, opacityLabel)
    const table = document.createElement('div')
    table.className = 'cw-ma-table'; table.setAttribute('role', 'table')
    const header = document.createElement('div')
    header.className = 'cw-ma-row cw-ma-head'; header.setAttribute('role', 'row')
    for (const key of fields) {
      const label = document.createElement('span'); label.setAttribute('role', 'columnheader')
      label.textContent = cw('ma' + key[0]!.toUpperCase() + key.slice(1)); header.append(label)
    }
    const actions = document.createElement('span'); actions.setAttribute('role', 'columnheader'); header.append(actions)
    table.append(header)
    lines.forEach((line, index) => {
      const row = document.createElement('div')
      row.className = 'cw-ma-row'; row.setAttribute('role', 'row'); row.dataset.lineId = line.id
      row.style.setProperty('--cw-ma-line-color', line.color)
      for (const key of fields) {
        const cell = document.createElement('span'); cell.setAttribute('role', 'cell')
        const label = `${type === 'sma' ? 'MA' : 'EMA'} ${index + 1} · ${cw('ma' + key[0]!.toUpperCase() + key.slice(1))}`
        if (key === 'width') {
          cell.append(movingAverageWidthControl(line, label, width => update(index, 'width', width)))
          row.append(cell); continue
        }
        if (key === 'color') {
          cell.append(movingAverageColorControl(line, label, color => {
            update(index, 'color', color); row.style.setProperty('--cw-ma-line-color', line.color)
          }))
          row.append(cell); continue
        }
        const control = document.createElement('input')
        control.type = 'number'
        control.min = key === 'length' ? '1' : '-500'; control.max = key === 'length' ? '5000' : '500'; control.step = '1'
        control.dataset.field = key
        control.setAttribute('aria-label', label)
        control.value = String(line[key])
        control.addEventListener('change', () => {
          if (!control.checkValidity() || !control.value) { control.value = String(line[key]); return }
          update(index, key, Number(control.value))
        })
        cell.append(control); row.append(cell)
      }
      const removeCell = document.createElement('span'), toggle = document.createElement('button'), remove = document.createElement('button')
      removeCell.className = 'cw-ma-actions'; toggle.type = 'button'; toggle.className = 'cw-ma-visibility'
      const refreshVisibility = () => {
        const label = cw(line.visible ? 'maHideLine' : 'maShowLine', { length: line.length })
        row.classList.toggle('is-hidden', !line.visible)
        toggle.setAttribute('aria-label', label); toggle.title = label; toggle.setAttribute('aria-pressed', String(line.visible))
        toggle.replaceChildren(visibilityIcon(line.visible))
      }
      toggle.addEventListener('click', () => { update(index, 'visible', !line.visible); refreshVisibility() })
      refreshVisibility()
      removeCell.setAttribute('role', 'cell'); remove.type = 'button'; remove.className = 'cw-ma-remove'; remove.textContent = '×'
      remove.disabled = lines.length === 1
      remove.setAttribute('aria-label', cw('maRemoveLine', { length: line.length })); remove.title = cw('maRemoveLine', { length: line.length })
      remove.addEventListener('click', () => {
        lines.splice(index, 1)
        if (index === 0) for (const key of [...fields, 'visible'] as const) detail.commit(key, lines[0]![key])
        commitExtras(); render()
      })
      removeCell.append(toggle, remove); row.append(removeCell); table.append(row)
    })
    const add = document.createElement('button')
    add.type = 'button'; add.className = 'cw-ma-add'; add.textContent = '+ ' + cw('maAddLine')
    add.addEventListener('click', () => {
      const length = [60, 120, 200].find(length => !lines.some(line => line.length === length)) ?? 20
      lines.push({ id: crypto.randomUUID(), length, source: lines[0]!.source, offset: 0, color: MA_COLORS[lines.length % MA_COLORS.length]!, width: MA_DEFAULT_WIDTH, visible: true })
      commitExtras(); render()
      const input = body.querySelector<HTMLInputElement>('.cw-ma-row:last-child input[data-field=length]')
      input?.focus(); input?.select()
    })
    body.append(controls, table, add)
  }
  render(); detail.inputBody = body
}
