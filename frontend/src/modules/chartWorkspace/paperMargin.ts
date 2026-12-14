import type {ChartSymbol} from './api'
import {cashMargin,validMargin,type MarginSettings} from '../paper/margin'
export * from '../paper/margin'

export const PAPER_MARGIN_KEY='opentrading:paper-margin'
export function readMargin(symbol?:ChartSymbol):MarginSettings{
  try{const value=JSON.parse(globalThis.localStorage?.getItem(PAPER_MARGIN_KEY)??'{}')[symbol?.id??''];if(validMargin(value))return {...value}}catch{}
  return cashMargin()
}
export function writeMargin(symbol:ChartSymbol,value:MarginSettings){
  if(!validMargin(value))throw new Error('Invalid margin settings')
  let saved:Record<string,MarginSettings>={}
  try{saved=JSON.parse(globalThis.localStorage.getItem(PAPER_MARGIN_KEY)??'{}')}catch{}
  globalThis.localStorage.setItem(PAPER_MARGIN_KEY,JSON.stringify({...saved,[symbol.id]:value}))
}
