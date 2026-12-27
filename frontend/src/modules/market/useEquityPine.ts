import { computed, onBeforeUnmount, ref, shallowReactive, shallowRef, watch, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { WorkspaceDocument } from '../chartWorkspace/generatedContracts'
import type { EquityScreenRowResponse } from './contracts'
import type { PineValues, ScreenScript, ScreenSnapshot } from './equityPine.mjs'
import { compare, stepMs, type Frame, type Operator, type ScreenRow } from './equityScreen'
import { readScreen } from './useEquityScanData'

export const sampleScript = `//@version=6
indicator("Volume & ATR")
baseline = ta.sma(volume, 10)[1]
rvol = baseline > 0 ? volume / baseline : na
atrPct = ta.atr(14) / close * 100
signal = rvol >= 2 and atrPct >= 0.3
plot(signal ? 1 : 0, "Signal")
plot(rvol, "RVOL")
plot(atrPct, "ATR %")
alertcondition(signal, "Breakout", "Volume & ATR")`

function snapshot(row: ScreenRow, frame: Frame, quote: EquityScreenRowResponse): ScreenSnapshot | undefined {
  const bars = quote.bars
  if (!bars?.length || !quote.history_id || quote.history_id !== row.quote?.history_id
      || bars.length !== row.quote.count || quote.close_time !== row.quote.close_time) return
  const chain = row.source_id === 'binance_alpha'
  const [, platform, symbol] = row.chart_id.split(':')
  const currency = chain ? 'USD' : 'USDT'
  const base = chain ? row.symbol : row.symbol.slice(0, -4)
  return {
    rows: bars, step: stepMs[frame], timeframe: frame,
    symbol: {
      id: row.chart_id, symbol, exchange: chain ? platform : 'binance', market: chain ? 'web3' : 'spot',
      currency, name: base + '/' + currency, timeframes: [frame], timezone: 'Etc/UTC', session: '24x7',
      metadata: {
        basecurrency: base, mintick: quote.mintick, pointvalue: 1, mincontract: quote.mincontract,
        minmove: 1, pricescale: quote.mintick ? Math.round(1 / quote.mintick) : undefined,
      },
    },
  }
}

function send(worker: Worker, message: { script: ScreenScript } | { snapshot: ScreenSnapshot }, signal: AbortSignal,
              failure: string, timeout: string) {
  return new Promise<{ error?: string; values?: PineValues }>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      worker.onmessage = worker.onerror = null
    }
    const abort = () => { finish(); reject(new DOMException('Cancelled', 'AbortError')) }
    const timer = setTimeout(() => { finish(); reject(Error(timeout)) }, 'script' in message ? 30000 : 10000)
    worker.onmessage = event => { finish(); resolve(event.data) }
    worker.onerror = event => { finish(); reject(Error(event.message || failure)) }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else worker.postMessage(message)
  })
}

export function useEquityPine(
  enabled: Ref<boolean>, rows: Ref<ScreenRow[]>, frame: Ref<Frame>, close: Ref<number | undefined>,
) {
  const { t } = useI18n()
  const scripts = shallowRef<WorkspaceDocument[]>([])
  const choices = computed(() => scripts.value.filter(doc => doc.data.source && !doc.data.library_id))
  const documentError = ref(false)
  const selected = ref('example')
  const source = ref(sampleScript)
  const running = ref(false), finished = ref(false), error = ref(''), onlyHits = ref(true)
  const output = ref(''), operator = ref<Operator>('>'), threshold = ref<number | ''>(0)
  const results = shallowReactive(new Map<string, PineValues>())
  const errors = shallowReactive(new Map<string, string>())
  const outputs = ref<string[]>([])
  let request: AbortController | undefined
  let worker: Worker | undefined

  watch(enabled, async value => {
    if (!value) { if (running.value) reset(); return }
    try {
      const { chartApi } = await import('../chartWorkspace/api')
      scripts.value = await chartApi.documents('scripts')
      documentError.value = false
    } catch { documentError.value = true }
  }, { immediate: true })

  function pick(id: string) {
    selected.value = id
    if (id === 'example') source.value = sampleScript
    else if (id) source.value = String(choices.value.find(item => item.id === id)?.data.source ?? '')
    else source.value = ''
  }

  function reset() {
    request?.abort()
    worker?.terminate()
    request = worker = undefined
    running.value = finished.value = false
    results.clear()
    errors.clear()
    outputs.value = []
    error.value = ''
  }
  const candidateIds = computed(() => rows.value.map(row => row.chart_id).join(','))
  watch([source, selected, frame, close, candidateIds], () => reset())
  watch([source, selected], () => { output.value = ''; operator.value = '>'; threshold.value = 0 })
  onBeforeUnmount(reset)

  function value(row: ScreenRow) {
    const values = results.get(row.chart_id)
    if (!values) return null
    return values[output.value] ?? (output.value.startsWith('alert:') ? 0 : null)
  }
  function matches(row: ScreenRow) {
    return threshold.value !== '' && compare(value(row), operator.value, threshold.value)
  }
  const hits = computed(() => rows.value.filter(matches).length)
  const missing = computed(() => rows.value.filter(row => results.has(row.chart_id) && value(row) == null).length)

  async function run() {
    if (!close.value || running.value || !source.value.trim() || !rows.value.length) return
    reset()
    running.value = true
    const controller = request = new AbortController()
    const { signal } = controller
    const pending = rows.value.slice()
    const cutoff = close.value, timeframe = frame.value
    const fail = t('screen.pine.failed')
    try {
      const [{ capturePineLibraries, pineLibraryCatalog }, { preferredPineSettings }] = await Promise.all([
        import('../chartWorkspace/pineLibraryCatalog'), import('../chartWorkspace/indicatorPreferences'),
      ])
      if (signal.aborted) return
      const script: ScreenScript = {
        source: source.value,
        libraries: capturePineLibraries(source.value, pineLibraryCatalog(scripts.value)),
        settings: selected.value && selected.value !== 'example' ? preferredPineSettings(selected.value) ?? {} : {},
      }
      const instance = worker = new Worker(new URL('./equityPine.worker.ts', import.meta.url), { type: 'module' })
      const execute = (message: { script: ScreenScript } | { snapshot: ScreenSnapshot }) =>
        send(instance, message, signal, fail, t('screen.pine.timeout'))
      const preparation = await execute({ script })
      if (preparation.error) throw Error(preparation.error)
      while (!signal.aborted && pending.length) {
        const batch = pending.splice(0, 12)
        const data = await readScreen(batch.map(row => row.chart_id), timeframe, cutoff, true, signal)
        if (data.close_time !== cutoff || data.timeframe !== timeframe) throw Error(t('screen.pine.changed'))
        for (const row of batch) {
          if (signal.aborted) return
          const quote = data.items.find(item => item.chart_id === row.chart_id)
          const input = quote && snapshot(row, timeframe, quote)
          if (!input) { errors.set(row.chart_id, t('screen.pine.changed')); continue }
          const result = await execute({ snapshot: input })
          if (signal.aborted) return
          if (!result.values || result.error) {
            errors.set(row.chart_id, result.error || fail)
            continue
          }
          const names = Object.keys(result.values)
          if (!names.length) throw Error(t('screen.pine.noOutput'))
          for (const name of names) if (!outputs.value.includes(name)) outputs.value.push(name)
          if (!output.value) output.value = names[0]
          results.set(row.chart_id, result.values)
        }
      }
      if (!signal.aborted) {
        if (!outputs.value.includes(output.value)) output.value = outputs.value[0] ?? ''
        if (!results.size) error.value = errors.values().next().value || fail
        finished.value = true
      }
    } catch (e) {
      if (!signal.aborted) error.value = e instanceof Error ? e.message : fail
    } finally {
      if (request === controller) {
        worker?.terminate()
        running.value = false
        request = worker = undefined
      }
    }
  }
  return {
    source, selected, choices, pick, documentError, running, finished, error, output, outputs, operator, threshold,
    onlyHits, results, errors, value, matches, hits, missing, run, reset,
  }
}
