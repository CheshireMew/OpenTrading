import type { BinanceAccountTrade } from '@/modules/system/contracts'
export function accountTradeSymbol(id: string): string | null
export function tradeAction(trade: BinanceAccountTrade): string
export function projectAccountTrades(trades: readonly BinanceAccountTrade[], bars: readonly { time: number; closeTime?: number }[], range?: { from: number; to: number }): { trade: BinanceAccountTrade; chartTime: number; barIndex: number; action: string }[]
export function layoutAccountTradeBadges<T extends { x: number; width: number; side: 1 | -1; priceY: number; candleTop: number; candleBottom: number }>(points: T[]): (T & { left: number; right: number; top: number; bottom: number; height: number })[]
