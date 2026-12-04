import { PRESET_COLORS, buildPresetColorGrid } from '../src/modules/chartWorkspace/presetColors.mjs'

// Runs inside Vela, using its existing color parsing and alpha serialization.
function buildColorPicker(color, theme, onChange) {
  const parsed = splitColor(color)
  let hex = parsed.hex6, alpha = parsed.alpha
  const root = document.createElement('div')
  root.style.cssText = 'display:flex;flex-direction:column;gap:10px;width:max-content;'
  const grid = buildPresetColorGrid(OPENTRADING_COLOR_PRESETS, hex, value => {
    hex = value; onChange(combineColor(hex, alpha))
  })
  const opacity = document.createElement('label'), title = document.createElement('span')
  const range = document.createElement('input'), readout = document.createElement('output')
  opacity.style.cssText = 'display:flex;align-items:center;gap:8px;font:inherit;color:var(--vela-fg-muted);'
  title.textContent = 'Opacity'; title.style.fontSize = '11px'
  range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1'; range.value = String(Math.round(alpha * 100))
  range.setAttribute('aria-label', 'Opacity'); range.setAttribute('aria-valuetext', `${Math.round(alpha * 100)}%`)
  range.style.cssText = 'flex:1;width:72px;min-width:0;height:24px;min-height:24px;padding:0;margin:0;border:0;background:transparent;accent-color:var(--vela-fg);cursor:pointer;'
  readout.textContent = `${Math.round(alpha * 100)}%`
  readout.style.cssText = 'min-width:4ch;text-align:right;font-size:12px;font-variant-numeric:tabular-nums;'
  range.addEventListener('input', () => {
    alpha = Number(range.value) / 100; readout.textContent = `${range.value}%`
    range.setAttribute('aria-valuetext', `${range.value}%`); onChange(combineColor(hex, alpha))
  })
  opacity.append(title, range, readout); root.append(grid.el, opacity)
  return root
}

export function patchPresetColors(source, name) {
  const startMarker = '// src/ui/components/color-picker/view.ts\n'
  const start = source.indexOf(startMarker), end = source.indexOf('function colorField(', start)
  if (start < 0 || end < 0 || source.indexOf(startMarker, start + 1) >= 0) throw new Error(`Unexpected Vela color picker: ${name}`)
  const current = source.slice(start, end)
  if (!current.includes('function buildColorPicker(')) throw new Error(`Missing Vela color picker: ${name}`)
  return source.slice(0, start) + startMarker + '// OpenTrading: shared preset colors, with no custom color editor.\n'
    + `var OPENTRADING_COLOR_PRESETS = ${JSON.stringify(PRESET_COLORS)};\nvar FIELD_CHECKER = transparencyChecker(8);\n`
    + buildPresetColorGrid.toString() + '\n' + buildColorPicker.toString() + '\n' + source.slice(end)
}
