import type { OHLCV } from '@luxalgo/vela'
import { BASE } from '@/api/workspaceRequest'
import {isTickTimeframe} from './intervals.mjs'

export type MarketBarMessage = { type: 'bar'; symbol: string; timeframe: string; bar: OHLCV; live?: boolean; observed_at?: number }
export type MarketStatusMessage = { type: 'status'; symbol: string; timeframe: string; status: string; error?: string; code?: string; retryable?: boolean }
type Listener = { bar: (message: MarketBarMessage) => void; status: (message: MarketStatusMessage) => void; reset: () => void }
type Channel = { symbol: string; timeframe: string; generation: number; sequence: number; sentAtRelease?: number; listeners: Set<Listener>; status?: MarketStatusMessage; retry?: ReturnType<typeof setTimeout> }

// One browser connection for all chart hosts. A provider owns its listeners,
// never the shared socket; hiding or destroying one chart cannot stop another.
export function createMarketStream() {
  const channels = new Map<string, Channel>()
  let socket: WebSocket | undefined, retry: ReturnType<typeof setTimeout> | undefined
  let idleClose: ReturnType<typeof setTimeout> | undefined
  let connectingTimeout: ReturnType<typeof setTimeout> | undefined
  let generation = 0, reconnects = 0, connected = false, releases = 0
  const notify = (channel: Channel, action: (listener: Listener) => void) => {
    for (const listener of [...channel.listeners]) {
      try { action(listener) } catch (error) { console.error('Chart stream listener failed', error) }
    }
  }
  const send = (type: string, channel: Channel) => {
    if (type === 'subscribe') channel.sentAtRelease = releases
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, symbol: channel.symbol, timeframe: channel.timeframe, generation: channel.generation }))
  }
  function connect() {
    if (!channels.size || socket && socket.readyState < 2) return
    clearTimeout(retry); retry = undefined
    const current = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${BASE}/stream`)
    socket = current
    connectingTimeout = setTimeout(() => {
      if (socket !== current || current.readyState !== 0) return
      // Some proxies never finish the upgrade. Do not depend on the browser's
      // unspecified TCP timeout to notify consumers and enter normal backoff.
      current.onclose?.({} as CloseEvent)
      current.close()
    }, 12_000)
    current.onopen = () => {
      if (socket !== current) return
      clearTimeout(connectingTimeout); connectingTimeout = undefined
      const reconnect = connected; connected = true
      for (const channel of channels.values()) {
        channel.generation = ++generation; channel.sequence = 0; channel.status = undefined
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
      clearTimeout(channel.retry)
      if (envelope.sequence != null) {
        if (!Number.isFinite(envelope.sequence) || envelope.sequence <= channel.sequence) return
        if(isTickTimeframe(channel.timeframe)&&channel.sequence>0&&envelope.sequence>channel.sequence+1)notify(channel,listener=>listener.reset())
        channel.sequence = envelope.sequence
      }
      if (message.type === 'bar' && message.bar && ['time', 'open', 'high', 'low', 'close', 'volume'].every(key =>
        Number.isFinite(message.bar[key as keyof OHLCV]))) {
        reconnects = 0
        notify(channel, listener => listener.bar(message as MarketBarMessage))
      } else if (message.type === 'status') {
        channel.status = message as MarketStatusMessage
        if (message.code === 'subscription_limit') {
          // A release can cross the rejection on the wire. Otherwise wait for a free slot.
          if (channel.sentAtRelease !== releases) {
            refresh(channel.symbol, channel.timeframe)
            return
          }
        } else if (message.retryable) {
          channel.retry = setTimeout(() => {
            if (socket === current && channel.listeners.size && envelope.generation === channel.generation) {
              refresh(channel.symbol, channel.timeframe)
            }
          }, 5000)
        }
        if (message.status === 'live') reconnects = 0
        notify(channel, listener => listener.status(message as MarketStatusMessage))
      }
    }
    current.onclose = () => {
      if (socket !== current) return
      clearTimeout(connectingTimeout); connectingTimeout = undefined
      socket = undefined
      for (const channel of channels.values()) {
        clearTimeout(channel.retry)
        channel.status = { type: 'status', symbol: channel.symbol, timeframe: channel.timeframe, status: 'offline' }
        notify(channel, listener => listener.status(channel.status!))
      }
      if (channels.size) retry = setTimeout(connect, Math.min(30_000, 2000 * 2 ** Math.min(reconnects++, 4)))
    }
  }
  function subscribe(symbol: string, timeframe: string, listener: Listener) {
    clearTimeout(idleClose); idleClose = undefined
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
      if (!channel!.listeners.size) {
        clearTimeout(channel!.retry)
        channels.delete(key)
        if (channel!.status?.code !== 'subscription_limit') {
          send('unsubscribe', channel!)
          releases++
          const next = [...channels.values()].find(item => item.status?.code === 'subscription_limit')
          if (next) refresh(next.symbol, next.timeframe)
        }
      }
      if (!channels.size) {
        clearTimeout(retry); retry = undefined
        // A warm market switch briefly releases its old channel before attaching
        // the new one. Unsubscribe immediately, but reuse the socket across that
        // small gap rather than reopening TLS and the proxy connection each time.
        const current = socket
        idleClose = setTimeout(() => {
          idleClose = undefined
          if (channels.size || socket !== current) return
          clearTimeout(connectingTimeout); connectingTimeout = undefined
          socket = undefined; connected = false; reconnects = 0; current?.close()
        }, 250)
      }
    }
  }
  function refresh(symbol: string, timeframe: string) {
    const channel = channels.get(JSON.stringify([symbol, timeframe]))
    if (!channel) return
    clearTimeout(channel.retry)
    channel.generation = ++generation; channel.sequence = 0; channel.status = undefined
    notify(channel, listener => listener.reset())
    if (socket?.readyState === 0) {
      const stalled = socket
      socket = undefined
      clearTimeout(connectingTimeout); connectingTimeout = undefined
      stalled.close()
    }
    send('subscribe', channel); connect()
  }
  return { subscribe, refresh, inspect: () => ({ channels: channels.size, listeners: [...channels.values()].reduce((sum, channel) => sum + channel.listeners.size, 0), connected: socket?.readyState === WebSocket.OPEN }) }
}

export const sharedMarketStream = createMarketStream()
