import type { IndicatorHandle, Vela } from '@luxalgo/vela'
import type { IndicatorSettingsDetail } from './movingAverageSettings'
import { cw } from './locale'
import { timeframes, velaTimeframe } from './marketIdentity'
import {periodSettings,periodLabel} from './customPeriods'

export const INDICATOR_VISIBILITY_KEY = '__opentrading_visibility'
type Rule = { periods: string[] | null; visible: boolean }
const periods = [['1', 'minute1'], ['5', 'minute5'], ['15', 'minute15'], ['30', 'minute30'],
  ['60', 'hour1'], ['240', 'hour4'], ['D', 'day'], ['W', 'week'], ['M', 'month']] as const
const installed = new WeakMap<Vela, { hidden: boolean; setHidden: (hidden: boolean) => void }>()

export function workspaceIndicatorsHidden(chart: Vela) { return installed.get(chart)?.hidden ?? false }
export function setWorkspaceIndicatorsHidden(chart: Vela, hidden: boolean) {
  installIndicatorVisibility(chart)
  installed.get(chart)?.setHidden(hidden)
}

export function indicatorVisibilityRule(value: unknown, visible = true): Rule {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value
    if (parsed && typeof parsed === 'object' && (parsed.periods === null || Array.isArray(parsed.periods)))
      return { periods: parsed.periods === null ? null : [...new Set<string>(parsed.periods.filter((p: unknown) => typeof p === 'string').map((p: string) => velaTimeframe(timeframes[p] ?? p)))], visible: parsed.visible !== false }
  } catch { /* Older layouts have no rule. */ }
  return { periods: null, visible }
}

export function indicatorVisibleOn(rule: Rule, timeframe: string) {
  return rule.visible && (rule.periods === null || rule.periods.includes(velaTimeframe(timeframes[timeframe] ?? timeframe)))
}

export function installIndicatorVisibility(chart: Vela) {
  if (installed.has(chart)) return
  let applying = false, timeframe = chart.market.timeframe ?? '60'
  const state = { hidden: false, setHidden: (hidden: boolean) => {
    state.hidden = hidden
    chart.indicators().forEach(apply)
  } }
  installed.set(chart, state)
  const find = (id: string) => chart.indicators().find(handle => handle.id === id)
  const apply = (handle?: IndicatorHandle) => {
    if (!handle || applying) return
    let raw = handle.inputValues()[INDICATOR_VISIBILITY_KEY]
    if (typeof raw !== 'string' && !state.hidden) return
    applying = true
    try {
      if (typeof raw !== 'string') {
        raw = JSON.stringify({ periods: null, visible: handle.visible })
        handle.setInput(INDICATOR_VISIBILITY_KEY, raw)
      }
      handle.setVisible(!state.hidden && indicatorVisibleOn(indicatorVisibilityRule(raw), timeframe))
    } finally { applying = false }
  }
  chart.on('indicator:added', ({ id }) => apply(find(id)))
  chart.on('indicator:inputs', ({ id }) => apply(find(id)))
  chart.on('indicator:visibility', ({ id, visible }) => {
    if (applying) return
    const handle = find(id), raw = handle?.inputValues()[INDICATOR_VISIBILITY_KEY]
    if (!handle || typeof raw !== 'string') return
    const rule = indicatorVisibilityRule(raw)
    applying = true
    try { handle.setInput(INDICATOR_VISIBILITY_KEY, JSON.stringify({ ...rule, visible })) } finally { applying = false }
    apply(handle)
  })
  const market = (event: { timeframe: string }) => { timeframe = event.timeframe; chart.indicators().forEach(apply) }
  chart.on('load:start', market); chart.on('market:changed', market)
  chart.indicators().forEach(apply)
}

export function configureIndicatorVisibility(handle: IndicatorHandle | undefined, detail: IndicatorSettingsDetail, timeframe?:string) {
  if (!handle) return
  const original = handle.inputValues()[INDICATOR_VISIBILITY_KEY]
  const initial = indicatorVisibilityRule(original, handle.visible)
  detail.onCancel = () => {
    if (handle.inputValues()[INDICATOR_VISIBILITY_KEY] !== original)
      handle.setInput(INDICATOR_VISIBILITY_KEY, typeof original === 'string' ? original : JSON.stringify(initial))
  }
  detail.onReset = () => {
    if (typeof handle.inputValues()[INDICATOR_VISIBILITY_KEY] === 'string')
      handle.setInput(INDICATOR_VISIBILITY_KEY, JSON.stringify({ periods: null, visible: true }))
  }
  const body = document.createElement('div'); body.className = 'cw-period-visibility'
  const controls: HTMLInputElement[] = []
  const allLabel = document.createElement('label'), all = document.createElement('input')
  all.type = 'checkbox'; all.dataset.visibilityAll = ''; all.checked = initial.periods === null
  allLabel.append(all, document.createTextNode(cw('allTimeframes'))); body.append(allLabel)
  const grid = document.createElement('div'); grid.className = 'cw-period-visibility-grid'; body.append(grid)
  const commit = () => {
    const visible = indicatorVisibilityRule(handle.inputValues()[INDICATOR_VISIBILITY_KEY], initial.visible).visible
    detail.commit(INDICATOR_VISIBILITY_KEY, JSON.stringify({ periods: all.checked ? null : controls.filter(input => input.checked).map(input => input.value), visible }))
  }
  const options=new Map<string,string>(periods.map(([value,key])=>[value,cw(key)]))
  for(const count of [1,5,10,15,30,45])options.set(count+'S',periodLabel(count+'S'))
  for(const value of [...periodSettings.value.custom,...(initial.periods??[]),...(timeframe?[timeframe]:[])]){
    const period=velaTimeframe(value)
    if(!options.has(period))options.set(period,periodLabel(value))
  }
  for (const [value, text] of options) {
    const label = document.createElement('label'), input = document.createElement('input')
    input.type = 'checkbox'; input.value = value; input.dataset.visibilityPeriod = value
    input.checked = initial.periods === null || initial.periods.includes(value)
    input.addEventListener('change', () => { all.checked = controls.every(control => control.checked); commit() })
    label.append(input, document.createTextNode(text)); grid.append(label); controls.push(input)
  }
  all.addEventListener('change', () => { for (const control of controls) control.checked = all.checked; commit() })
  detail.tabs.push({ name: cw('indicatorVisibility'), inputs: [], body })
}
