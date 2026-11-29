import type { OHLCV } from '@luxalgo/vela'
import { BASE } from './api'

export type MarketBarMessage = { type: 'bar'; symbol: string; timeframe: string; bar: OHLCV; live?: boolean; observed_at?: number }
export type MarketStatusMessage = { type: 'status'; symbol: string; timeframe: string; status: string; error?: string }
type Listener = { bar: (message: MarketBarMessage) => void; status: (message: MarketStatusMessage) => void; reset: () => void }
type Channel = { symbol: string; timeframe: string; generation: number; sequence: number; listeners: Set<Listener>; status?: MarketStatusMessage }

// One browser connection for all chart hosts. A provider owns its listeners,
// never the shared socket; hiding or destroying one chart cannot stop another.
export function createMarketStream() {
  const channels = new Map<string, Channel>()
  let socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined
  let generation = 0, reconnects = 0, connected = false
  const notify = (channel: Channel, action: (listener: Listener) => void) => {
    for (const listener of [...channel.listeners]) {
      try { action(listener) } catch (error) { console.error('Chart stream listener failed', error) }
    }
  }
  const send = (type: string, channel: Channel) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, symbol: channel.symbol, timeframe: channel.timeframe, generation: channel.generation }))
  }
  function connect() {
    if (!channels.size || socket && socket.readyState < 2) return
    clearTimeout(retry); retry = undefined
    const current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BASE}/stream`)
    socket = current
    current.onopen = () => {
      if (socket !== current) return
      const reconnect = connected; connected = true
      for (const channel of channels.values()) {
        channel.generation = ++generation; channel.sequence = 0
        if (reconnect) notify(channel, listener => listener.reset())
        send('subscribe', channel)
      }
    }
    current.onmessage = event => {
      if (socket !== current) return
      let message: MarketBarMessage | MarketStatusMessage
      try { message = JSON.parse(event.data) } catch { return }
      if (!message || typeof message !== 'object') return
      const channel = channels.get(JSON.stringify([message.symbol, message.timeframe]))
      const envelope = message as typeof message & { generation?: number; sequence?: number }
      if (!channel || envelope.generation !== channel.generation) return
      if (envelope.sequence != null) {
        if (!Number.isFinite(envelope.sequence) || envelope.sequence <= channel.sequence) return
        channel.sequence = envelope.sequence
      }
      if (message.type === 'bar' && message.bar && ['time', 'open', 'high', 'low', 'close', 'volume'].every(key =>
        Number.isFinite(message.bar[key as keyof OHLCV]))) {
        reconnects = 0
        notify(channel, listener => listener.bar(message as MarketBarMessage))
      } else if (message.type === 'status') {
        channel.status = message as MarketStatusMessage
        if (message.status === 'live') reconnects = 0
        notify(channel, listener => listener.status(message as MarketStatusMessage))
      }
    }
    current.onclose = () => {
      if (socket !== current) return
      socket = undefined
      for (const channel of channels.values()) {
        channel.status = { type: 'status', symbol: channel.symbol, timeframe: channel.timeframe, status: 'offline' }
        notify(channel, listener => listener.status(channel.status!))
      }
      if (channels.size) retry = setTimeout(connect, Math.min(30_000, 2000 * 2 ** Math.min(reconnects++, 4)))
    }
  }
  function subscribe(symbol: string, timeframe: string, listener: Listener) {
    const key = JSON.stringify([symbol, timeframe])
    let channel = channels.get(key)
    const joiningLiveChannel = !!channel && socket?.readyState === WebSocket.OPEN
    if (!channel) {
      channel = { symbol, timeframe, generation: ++generation, sequence: 0, listeners: new Set() }
      channels.set(key, channel)
      send('subscribe', channel)
    }
    channel.listeners.add(listener)
    if (joiningLiveChannel) listener.reset()
    if (channel.status) listener.status(channel.status)
    connect()
    let released = false
    return () => {
      if (released) return
      released = true
      channel!.listeners.delete(listener)
      if (!channel!.listeners.size) { send('unsubscribe', channel!); channels.delete(key) }
      if (!channels.size) {
        clearTimeout(retry); retry = undefined; connected = false; reconnects = 0
        const current = socket; socket = undefined; current?.close()
      }
    }
  }
  function refresh(symbol: string, timeframe: string) {
    const channel = channels.get(JSON.stringify([symbol, timeframe]))
    if (!channel) return
    channel.generation = ++generation; channel.sequence = 0; channel.status = undefined
    notify(channel, listener => listener.reset())
    send('subscribe', channel); connect()
  }
  return { subscribe, refresh, inspect: () => ({ channels: channels.size, listeners: [...channels.values()].reduce((sum, channel) => sum + channel.listeners.size, 0), connected: socket?.readyState === WebSocket.OPEN }) }
}

export const sharedMarketStream = createMarketStream()
