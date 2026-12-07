import { getNativeIndicator, registerNativeIndicator } from '@luxalgo/vela/plugin'
import type { InputValue, NativeIndicator, NativeIndicatorContext, NativeIndicatorDescriptor, NativeIndicatorOutput } from '@luxalgo/vela'

export const MA_LINES_KEY = 'additionalLines'
export const MA_SOURCES = ['Close', 'Open', 'High', 'Low', 'HL2', 'HLC3', 'OHLC4', 'HLCC4'] as const
export const MA_COLORS = ['#3786ff', '#f5a623', '#9b6dff', '#089981', '#e85d75', '#26c6da']
export const MA_WIDTHS = [0.5, 1, 2, 3, 4, 5] as const
export const MA_DEFAULT_WIDTH = 1
export type MovingAverageLine = { id: string; length: number; source: string; offset: number; color: string; width: number; visible: boolean }
type Inputs = Record<string, InputValue>
const integer = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback

export const movingAverageOpacity = (inputs: Inputs) => integer(inputs.opacity, 100, 0, 100)

export function movingAverageLines(inputs: Inputs): MovingAverageLine[] {
  const source = MA_SOURCES.includes(inputs.source as typeof MA_SOURCES[number]) ? String(inputs.source) : 'Close'
  const read = (line: Record<string, unknown>, id: string): MovingAverageLine => ({
    id, length: integer(line.length, 20, 1, 5000), offset: integer(line.offset, 0, -500, 500),
    source, width: typeof line.width === 'number' && Number.isFinite(line.width) ? Math.max(MA_WIDTHS[0], Math.min(5, line.width)) : MA_DEFAULT_WIDTH,
    visible: line.visible !== false,
    color: typeof line.color === 'string' && /^#[\da-f]{6}$/i.test(line.color) ? line.color : MA_COLORS[0]!,
  })
  // The first line keeps the original input keys, so existing layouts and scripts
  // setting length/source/offset/color retain their meaning.
  const lines = [read(inputs, 'primary')], ids = new Set(['primary'])
  try {
    const extra: unknown = JSON.parse(String(inputs[MA_LINES_KEY] ?? '[]'))
    if (Array.isArray(extra)) for (const [index, line] of extra.entries()) {
      if (!line || typeof line !== 'object' || Array.isArray(line)) continue
      let id = typeof line.id === 'string' && line.id ? line.id : `line-${index}`
      while (ids.has(id)) id += '-copy'
      ids.add(id); lines.push(read(line, id))
    }
  } catch { /* A legacy single-line indicator has no additional-line payload. */ }
  return lines
}

const extended = Symbol.for('opentrading.movingAverageDefinitions')
type MovingAverageDescriptor = NativeIndicatorDescriptor & { [extended]?: boolean }
export function registerMovingAverageDefinitions() {
  for (const type of ['sma', 'ema']) {
    const original = getNativeIndicator(type) as MovingAverageDescriptor | undefined
    if (!original || original[extended]) continue
    const label = type === 'sma' ? 'MA' : 'EMA'
    const descriptor: MovingAverageDescriptor = {
      ...original,
      [extended]: true,
      inputsSchema: () => [...original.inputsSchema(),
        { key: 'width', title: 'Width', type: 'float', defval: MA_DEFAULT_WIDTH, min: MA_WIDTHS[0], max: 5, step: 0.5 },
        { key: 'opacity', title: 'Opacity', type: 'int', defval: 100, min: 0, max: 100, step: 1 },
        { key: 'visible', title: 'Show line', type: 'bool', defval: true },
        { key: MA_LINES_KEY, title: 'Additional lines', type: 'string', defval: '[]' }],
      defaultInputs: () => ({ ...original.defaultInputs(), width: MA_DEFAULT_WIDTH, opacity: 100, visible: true, [MA_LINES_KEY]: '[]' }),
      create() {
        let context: NativeIndicatorContext | undefined, inputs: Inputs = {}, batching = false, suspended = false
        const children = new Map<string, { line: MovingAverageLine; instance: NativeIndicator; output: NativeIndicatorOutput }>()
        const publish = () => {
          if (!context || batching || suspended) return
          const opacity = movingAverageOpacity(inputs)
          context.emit({ series: [...children.values()].flatMap(({ line, output }) => (output.series ?? []).map(series => {
            const next = { ...series, id: `${series.id}:${line.id}`, title: `${label} ${line.length}`, visible: line.visible }
            if (next.kind === 'line') {
              const rgb = [1, 3, 5].map(start => parseInt(line.color.slice(start, start + 2), 16))
              next.style = { ...next.style, width: line.width,
                color: opacity === 100 ? line.color : `rgba(${rgb.join(', ')}, ${opacity / 100})` }
            }
            return next
          })) })
        }
        const batch = (run: () => void) => { batching = true; try { run() } finally { batching = false; publish() } }
        const configure = () => {
          if (!context) return
          batch(() => {
            const lines = movingAverageLines(inputs), keep = new Set(lines.map(line => line.id))
            for (const [id, child] of children) if (!keep.has(id)) { child.instance.stop(); children.delete(id) }
            for (const line of lines) {
              const values = { length: line.length, source: line.source, offset: line.offset, color: line.color }
              const previous = children.get(line.id)
              if (previous) {
                if (JSON.stringify(previous.line) === JSON.stringify(line)) continue
                previous.line = line; previous.instance.setInputs(values)
              } else {
                const child = { line, instance: original.create(), output: {} as NativeIndicatorOutput }
                children.set(line.id, child)
                child.instance.start({ ...context!, emit(output) { child.output = output; publish() } }, values)
                if (suspended) child.instance.suspend()
              }
            }
          })
        }
        return {
          start(ctx, values) { context = ctx; suspended = false; inputs = { ...original.defaultInputs(), ...values }; configure() },
          setInputs(values) { inputs = { ...inputs, ...values }; configure() },
          onBars() { batch(() => { for (const child of children.values()) child.instance.onBars() }) },
          onViewport(range) { batch(() => { for (const child of children.values()) child.instance.onViewport(range) }) },
          suspend() { suspended = true; for (const child of children.values()) child.instance.suspend() },
          resume() { suspended = false; batch(() => { for (const child of children.values()) child.instance.resume() }) },
          stop() { context = undefined; for (const child of children.values()) child.instance.stop(); children.clear() },
        }
      },
    }
    registerNativeIndicator(descriptor)
  }
}
