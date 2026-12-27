import i18n from '@/i18n'
import zh from '@/i18n/zh-CN.json'
import en from '@/i18n/en.json'
import { createMessageTranslator } from './messageTranslation.mjs'
import type { ChartSymbol } from './generatedContracts'

import { cw } from '@/i18n/workspace'
export { cw }

export const symbolName = (symbol?: ChartSymbol): string => symbol
  ? String((i18n.global.locale.value.startsWith('zh') ? symbol.metadata?.name_zh : symbol.metadata?.name_en) ?? symbol.name) : ''
export const symbolUnit = (symbol?: ChartSymbol) => symbol?.metadata?.quote_unit === 'points' ? cw('points') : String((i18n.global.locale.value.startsWith('zh')?symbol?.metadata?.quote_unit_zh:undefined) ?? symbol?.metadata?.quote_unit ?? symbol?.currency ?? '')
export const symbolTicker = (symbol?: ChartSymbol): string => String(symbol?.metadata?.display_symbol ?? symbol?.symbol ?? '')

export const messageText = createMessageTranslator(
  [zh.chartWorkspace, en.chartWorkspace, {
    magnifierUnsupported: '暂不支持 Bar Magnifier 成交模拟',
    capCommon: 'Pine v5/v6 常用指标与 strategy',
    capHistory: '历史 OHLC 成交模拟不是逐 tick 还原',
  }], cw,
)

export function formatNumber(value: unknown, digits = 4): string {
  return typeof value === 'number' && Number.isFinite(value)
    ? value.toLocaleString(i18n.global.locale.value, { maximumFractionDigits: digits }) : '—'
}

export function formatDate(value: number, timeOnly = false, timeZone?: string): string {
  const date = new Date(value)
  return timeOnly ? date.toLocaleTimeString(i18n.global.locale.value, { timeZone }) : date.toLocaleString(i18n.global.locale.value, { timeZone })
}

export const workspaceMarketLabel = (id: string) => id.startsWith('hyperliquid:')
  ? `Hyperliquid · ${cw(id.startsWith('hyperliquid:usdm:') ? 'perpetual' : 'spot')}`
  : id.startsWith('binance:coinm:') ? cw(id.endsWith('_PERP') ? 'binanceCoinmPerpetual' : 'binanceCoinmDelivery')
  : id.includes(':usdm:') ? cw(/_\d{6}$/.test(id) ? 'binanceDelivery' : 'binancePerpetual')
  : id.startsWith('binance:reference:') ? cw('goldReference')
  : id.startsWith('binance:alpha:') ? cw('binanceAlpha')
  : id.startsWith('web3:') ? `${({ ethereum: 'Ethereum', bsc: 'BSC', base: 'Base', solana: 'Solana' } as Record<string, string>)[id.split(':')[1]!] ?? id.split(':')[1]} · ${cw('web3')}`
  : id.startsWith('index:') ? cw('index') : id.startsWith('fx:') ? cw('fx')
  : id.startsWith('commodity:') ? cw('commodity') : id.startsWith('yahoo:stock:') ? cw('stock')+' · Yahoo Finance'
  : id.startsWith('yahoo:etf:') ? 'ETF · Yahoo Finance' : id.startsWith('okx:') ? cw('okxSpot') : cw('binanceSpot')

export const exchangeLabel = (exchange: string) => exchange.toLowerCase() === 'binance'
  ? cw('binance') : exchange === 'hyperliquid' ? 'Hyperliquid' : exchange.toUpperCase()
