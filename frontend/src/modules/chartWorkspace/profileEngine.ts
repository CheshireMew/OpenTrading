import type { DataControl } from '@luxalgo/vela'
import type { NativeIndicatorContext, SeriesDataEngineHost } from '@luxalgo/vela/plugin'
import { volumeProfileRuntime } from './volumeProfile'

type Status = { loading: boolean; error?: string }
type Channel<T> = { source?: T; listeners: Set<() => void> }

export function createProfileChannel<T>() {
  const channels = new WeakMap<DataControl, Channel<T>>()
  return (data: DataControl) => {
    let channel = channels.get(data)
    if (!channel) {
      channel = { listeners: new Set() }
      channels.set(data, channel)
    }
    return channel
  }
}

export function profileSummary<T extends {status: Status}>(get: (data: DataControl) => Channel<T>, reportLoading = false) {
  let context: NativeIndicatorContext | undefined
  let suspended = false
  let channel: Channel<T> | undefined
  const emit = () => {
    if (!context || suspended) return
    const source = channel?.source
    context.emit({ paneAxis: 'none' })
    context.pushData(source)
    if (reportLoading) context.setStatus(source?.status.loading ? 'loading' : 'idle')
  }
  return {
    start(ctx: NativeIndicatorContext) {
      channel?.listeners.delete(emit)
      context = ctx
      channel = get(ctx.data)
      channel.listeners.add(emit)
      emit()
    },
    onBars: emit, onViewport: emit, setInputs: emit,
    suspend() { suspended = true },
    resume() { suspended = false; emit() },
    stop() { channel?.listeners.delete(emit); channel = undefined; context = undefined },
  }
}

/** A chart owns one in-flight refresh. A stale completion must never publish into a new viewport. */
export abstract class ProfileEngine {
  protected host?: SeriesDataEngineHost
  protected runtime?: ReturnType<typeof volumeProfileRuntime>
  protected active = false
  protected dirty = false
  protected desired = ''
  protected retryAt = 0
  protected generation = 0
  private stopped = false
  private abort?: AbortController
  private timer?: ReturnType<typeof setTimeout>

  protected abstract readonly delay: number
  protected abstract readonly status: Status
  protected abstract initialFrame(host: SeriesDataEngineHost): void
  protected abstract refreshSettings(): void
  protected abstract release(): void
  protected abstract clearCache(): void
  protected abstract publish(): void
  protected abstract compute(host: SeriesDataEngineHost, signal: AbortSignal): Promise<void>
  protected canSchedule() { return Date.now() >= this.retryAt }
  protected ready() { return true }
  protected settled() {}
  protected enabled() { return this.active && !this.stopped && !this.runtime?.paused }

  private activity = () => {
    if (this.runtime?.paused) this.cancel()
    else if (this.active) { this.desired = ''; this.dirty = true; this.schedule() }
  }

  start(host: SeriesDataEngineHost) {
    this.host = host
    this.runtime = volumeProfileRuntime(host.data)
    this.runtime.actions.add(this.activity)
    this.active = true
    this.initialFrame(host)
    this.publish()
    this.schedule()
  }

  suspend() { this.active = false; this.cancel(); this.publish() }
  resume() {
    if (this.stopped) return
    this.active = true
    this.desired = ''
    this.dirty = true
    this.refreshSettings()
    this.publish()
    this.schedule()
  }
  stop() {
    this.stopped = true
    this.active = false
    this.cancel()
    this.runtime?.actions.delete(this.activity)
    this.clearCache()
    this.publish()
  }
  onViewport() { if (this.active) this.schedule() }

  protected cancel() {
    this.generation++
    this.abort?.abort()
    this.abort = undefined
    clearTimeout(this.timer)
    this.timer = undefined
    this.release()
    this.status.loading = false
  }

  protected schedule() {
    if (!this.enabled() || !this.host || this.timer || this.abort || !this.ready() || !this.canSchedule()) return
    this.timer = setTimeout(() => { this.timer = undefined; void this.load() }, this.delay)
  }

  private async load() {
    if (!this.enabled() || !this.host || this.abort || !this.ready()) return
    const generation = ++this.generation
    const abort = this.abort = new AbortController()
    this.dirty = false
    this.status.loading = true
    this.status.error = undefined
    this.publish()
    try {
      await this.compute(this.host, abort.signal)
    } catch (error) {
      if (!abort.signal.aborted && generation === this.generation &&
          !(error instanceof DOMException && error.name === 'AbortError')) {
        this.status.error = error instanceof Error ? error.message : String(error)
        this.retryAt = Date.now() + 5000
      }
    } finally {
      if (this.abort === abort) this.abort = undefined
      if (generation === this.generation) {
        if (!this.dirty) this.settled()
        this.status.loading = false
        this.publish()
        if (this.dirty) this.schedule()
      }
    }
  }
}
