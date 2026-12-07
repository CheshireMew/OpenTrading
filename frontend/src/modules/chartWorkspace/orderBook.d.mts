export type BookLevel = { price: string; quantity: string }
export const BOOK_GROUPINGS: readonly number[]
export const BOOK_DISPLAY_INTERVALS: readonly number[]
export function bookDecimal(value: string | number): { units: bigint; scale: number }
export function bookDecimalString(units: bigint, scale: number): string
export type OrderBook = { symbol: string; sequence: string; receivedAt: number; bids: BookLevel[]; asks: BookLevel[] }
export type BookStatus = 'connecting' | 'reconnecting' | 'live' | 'unavailable'
export type BookState = { status: BookStatus; book?: OrderBook; observedAt: number }
export type AggregatedLevel = { price: string; quantity: number; notional: number; total: number }
export function parseBook(message: unknown, symbol: string): OrderBook
export function aggregateBook(book: OrderBook, tickSize: string | number, multiple?: number, quote?: boolean): { bids: AggregatedLevel[]; asks: AggregatedLevel[]; spread: number; spreadPercent: number; mid: number }
export function createBookDisplay(options: { publish: (state: BookState) => void; interval?: number; now?: () => number; schedule?: typeof setTimeout; cancel?: typeof clearTimeout }): { push: (state: BookState) => void; clear: () => void; setPaused: (paused: boolean) => void; setInterval: (interval: number) => void }
export function connectOrderBook(options: { url: string; symbol: string; publish: (state: BookState) => void; socket?: (url: string) => WebSocket; now?: () => number; schedule?: typeof setTimeout; cancel?: typeof clearTimeout }): () => void
