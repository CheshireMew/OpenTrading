<template>
  <div class="chart-time-range" :class="{ 'is-compact': compact, 'is-dragging': drag }">
    <div class="time-range-header">
      <span class="time-range-dates"><time>{{ dateText(modelValue[0]) }}</time><span aria-hidden="true">—</span><time>{{ dateText(modelValue[1]) }}</time></span>
      <div class="time-range-presets">
        <button v-for="preset in presets" :key="preset.label" type="button" :disabled="!enabled" :aria-pressed="matches(preset.range)" @click="emit('update:modelValue', [...preset.range])">{{ preset.label }}</button>
        <button type="button" :disabled="!enabled" :aria-pressed="matches(domain)" @click="emit('update:modelValue', [...domain])">{{ t('chartControls.all') }}</button>
      </div>
    </div>
    <div ref="track" class="time-range-track" @pointerdown="begin($event, 'move', true)" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="drag = undefined">
      <svg class="time-range-overview" viewBox="0 0 1000 48" preserveAspectRatio="none" aria-hidden="true">
        <path :d="overview.area" class="time-range-area" />
        <path :d="overview.line" class="time-range-line" vector-effect="non-scaling-stroke" />
      </svg>
      <div class="time-range-shade" :style="{ left: '0', width: left + '%' }" />
      <div class="time-range-shade" :style="{ right: '0', width: (100 - right) + '%' }" />
      <div class="time-range-window" :style="{ left: left + '%', width: (right - left) + '%' }" role="slider" :tabindex="enabled ? 0 : -1" :aria-label="t('chartControls.moveRange')" :aria-valuemin="domain[0]" :aria-valuemax="domain[1]" :aria-valuenow="modelValue[0]" :aria-valuetext="dateText(modelValue[0]) + ' — ' + dateText(modelValue[1])" @pointerdown.stop="begin($event, 'move')" @keydown="key($event, 'move')" />
      <button v-for="edge in ['start', 'end'] as const" :key="edge" type="button" class="time-range-handle" :data-edge="edge" role="slider" :disabled="!enabled" :style="{ left: (edge === 'start' ? left : right) + '%' }" :aria-label="t(edge === 'start' ? 'chartControls.rangeStart' : 'chartControls.rangeEnd')" :aria-valuemin="edge === 'start' ? domain[0] : modelValue[0] + minimumSpan" :aria-valuemax="edge === 'end' ? domain[1] : modelValue[1] - minimumSpan" :aria-valuenow="modelValue[edge === 'start' ? 0 : 1]" :aria-valuetext="dateText(modelValue[edge === 'start' ? 0 : 1])" @pointerdown.stop="begin($event, edge)" @keydown="key($event, edge)"><span aria-hidden="true" /></button>
    </div>
    <div class="time-range-ticks" aria-hidden="true"><span v-for="(time, index) in ticks" :key="index">{{ tickText(time) }}</span></div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'

type Range = [number, number]
type Mode = 'start' | 'end' | 'move'
const props = withDefaults(defineProps<{
  modelValue: Range
  domain: Range
  points: { time: number; value: number | null }[]
  presets?: { label: string; range: Range }[]
  compact?: boolean
}>(), { presets: () => [], compact: false })
const emit = defineEmits<{ 'update:modelValue': [range: Range] }>()
const { t, locale } = useI18n()
const track = ref<HTMLElement>()
const drag = ref<{ pointer: number; x: number; width: number; mode: Mode; range: Range }>()
const duration = computed(() => Math.max(0, props.domain[1] - props.domain[0]))
const enabled = computed(() => duration.value > 0 && props.points.length > 1)
const minimumSpan = computed(() => Math.min(duration.value, Math.max(1, duration.value / 1000)))
const percent = (time: number) => duration.value ? Math.max(0, Math.min(100, (time - props.domain[0]) / duration.value * 100)) : 0
const left = computed(() => percent(props.modelValue[0]))
const right = computed(() => percent(props.modelValue[1]))
const matches = (range: Range) => range.every((time, index) => Math.abs(time - props.modelValue[index]!) < 1)
const dateText = (time: number) => enabled.value ? new Date(time).toLocaleDateString(locale.value, { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }) : '—'
const ticks = computed(() => {
  const count = props.compact ? 3 : 5
  return Array.from({ length: count }, (_, index) => props.domain[0] + duration.value * index / (count - 1))
})
const tickText = (time: number) => enabled.value ? new Date(time).toLocaleDateString(locale.value, { timeZone: 'UTC', year: 'numeric', ...(duration.value < 3 * 365 * 86400000 ? { month: 'short' as const } : {}) }) : ''

const overview = computed(() => {
  // Preserve each bucket's extrema so long histories stay recognizable without
  // putting thousands of SVG vertices into every indicator card.
  const points = props.points, sampled: typeof points = []
  const step = Math.max(1, Math.ceil(points.length / 240))
  for (let i = 0; i < points.length; i += step) {
    const bucket = points.slice(i, i + step).filter(point => point.value !== null && Number.isFinite(point.value))
    if (!bucket.length) continue
    const low = bucket.reduce((a, b) => a.value! < b.value! ? a : b)
    const high = bucket.reduce((a, b) => a.value! > b.value! ? a : b)
    sampled.push(...(low === high ? [low] : low.time < high.time ? [low, high] : [high, low]))
  }
  if (sampled.length < 2) return { line: '', area: '' }
  const values = sampled.map(point => point.value!), low = Math.min(...values), span = Math.max(...values) - low || 1
  const path = sampled.map(point => `${(percent(point.time) * 10).toFixed(2)},${(42 - (point.value! - low) / span * 34).toFixed(2)}`)
  return { line: 'M' + path.join('L'), area: `M${percent(sampled[0]!.time) * 10},48L${path.join('L')}L${percent(sampled[sampled.length - 1]!.time) * 10},48Z` }
})

function shift(mode: Mode, range: Range, delta: number) {
  const [min, max] = props.domain, [from, to] = range
  if (mode === 'start') emit('update:modelValue', [Math.max(min, Math.min(to - minimumSpan.value, from + delta)), to])
  else if (mode === 'end') emit('update:modelValue', [from, Math.max(from + minimumSpan.value, Math.min(max, to + delta))])
  else {
    const start = Math.max(min, Math.min(max - (to - from), from + delta))
    emit('update:modelValue', [start, start + to - from])
  }
}
function begin(event: PointerEvent, mode: Mode, center = false) {
  if (!enabled.value || event.button !== 0 || !track.value) return
  event.preventDefault()
  const bounds = track.value.getBoundingClientRect()
  let range: Range = [...props.modelValue]
  if (center) {
    const width = range[1] - range[0], time = props.domain[0] + (event.clientX - bounds.left) / bounds.width * duration.value
    const from = Math.max(props.domain[0], Math.min(props.domain[1] - width, time - width / 2))
    range = [from, from + width]; emit('update:modelValue', range)
  }
  drag.value = { pointer: event.pointerId, x: event.clientX, width: bounds.width, mode, range }
  track.value.setPointerCapture(event.pointerId)
}
function move(event: PointerEvent) {
  if (!drag.value || event.pointerId !== drag.value.pointer) return
  shift(drag.value.mode, drag.value.range, (event.clientX - drag.value.x) / drag.value.width * duration.value)
}
function finish(event: PointerEvent) {
  if (!drag.value || event.pointerId !== drag.value.pointer) return
  if (track.value?.hasPointerCapture(event.pointerId)) track.value.releasePointerCapture(event.pointerId)
  drag.value = undefined
}
function key(event: KeyboardEvent, mode: Mode) {
  const direction = ['ArrowLeft', 'ArrowDown', 'PageDown'].includes(event.key) ? -1 : ['ArrowRight', 'ArrowUp', 'PageUp'].includes(event.key) ? 1 : 0
  if (!enabled.value || !direction && event.key !== 'Home' && event.key !== 'End') return
  event.preventDefault()
  const index = mode === 'end' ? 1 : 0
  const delta = event.key === 'Home' ? props.domain[0] - props.modelValue[index]
    : event.key === 'End' ? props.domain[1] - props.modelValue[index]
    : direction * duration.value / 200 * (event.shiftKey || event.key.startsWith('Page') ? 10 : 1)
  shift(mode, props.modelValue, delta)
}
</script>

<style scoped>
.time-range-ticks{min-height:1.5em}
.chart-time-range{--range-color:var(--ui-blue);min-width:0;margin-top:16px;color:var(--ui-muted);font-size:11px;user-select:none}
.time-range-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 14px;margin-bottom:8px;min-height:24px}
.time-range-dates{display:inline-flex;align-items:center;gap:8px;font-variant-numeric:tabular-nums;white-space:nowrap}
.time-range-dates>span{color:var(--ui-faint)}
.time-range-presets{display:flex;gap:4px;margin-left:auto}
.time-range-presets button{border:0;border-radius:4px;padding:4px 8px;background:transparent;color:var(--ui-muted);font:inherit;cursor:pointer}
.time-range-presets button:hover{background:var(--ui-hover);color:var(--ui-title)}
.time-range-presets button[aria-pressed=true]{background:var(--ui-elevated);color:var(--ui-text)}
.time-range-track{position:relative;height:44px;margin-inline:7px;border-radius:4px;background:var(--ui-canvas);box-shadow:inset 0 0 0 1px var(--ui-border);touch-action:none;cursor:pointer}
.time-range-overview{position:absolute;inset:1px 0;width:100%;height:calc(100% - 2px);overflow:hidden;pointer-events:none}
.time-range-area{fill:color-mix(in srgb,var(--range-color) 12%,transparent)}
.time-range-line{fill:none;stroke:var(--range-color);stroke-opacity:.5;stroke-width:1.2}
.time-range-shade{position:absolute;inset-block:0;background:color-mix(in srgb,var(--ui-panel) 70%,transparent);pointer-events:none}
.time-range-window{position:absolute;inset-block:0;border-block:1px solid color-mix(in srgb,var(--range-color) 55%,var(--ui-border));background:color-mix(in srgb,var(--range-color) 6%,transparent);cursor:grab}
.is-dragging .time-range-window{cursor:grabbing}
.time-range-handle{position:absolute;top:50%;display:grid;place-items:center;transform:translate(-50%,-50%);height:30px;width:12px;padding:0;border:1px solid var(--ui-borderStrong);border-radius:4px;background:var(--ui-panel);box-shadow:0 1px 3px #0002;cursor:ew-resize;touch-action:none}
.time-range-handle::before{content:'';position:absolute;inset:-7px}
.time-range-handle>span{width:3px;height:10px;border-inline:1px solid var(--ui-muted);pointer-events:none}
.time-range-handle:hover{border-color:var(--range-color)}
.time-range-handle:focus-visible,.time-range-window:focus-visible,.time-range-presets button:focus-visible{outline:2px solid var(--range-color);outline-offset:3px}
.time-range-ticks{display:flex;justify-content:space-between;margin:7px 1px 0;font-size:10px;color:var(--ui-faint);font-variant-numeric:tabular-nums}
.time-range-presets button:disabled,.time-range-handle:disabled{opacity:.4;cursor:default}
.is-compact{margin-top:10px;font-size:10px}.is-compact .time-range-track{height:32px}.is-compact .time-range-handle{height:26px}.is-compact .time-range-header{margin-bottom:6px}.is-compact .time-range-ticks{margin-top:5px}
@media(pointer:coarse){.time-range-handle::before{inset:-10px -14px}.time-range-presets button{min-height:32px}}
</style>
