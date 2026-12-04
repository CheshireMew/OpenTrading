import type { OHLCV } from '@luxalgo/vela'
import type { ChartSymbol, ChartFootprints, FootprintRequest, FootprintWindow, NativeFootprint } from './generatedContracts'
import type { VolumeProfile } from './volumeProfile'
export type TradeProfileState = 'loading'|'ready'|'empty'|'error'|'unsupported'|'partial'|'range'
export type TradeProfileAnchor = {time:number;key?:string}
export type TradeProfileResult = {profile:VolumeProfile;developingPoc:(TradeProfileAnchor&{barKey?:string;price:number})[];developingVaHigh:(TradeProfileAnchor&{barKey?:string;price:number})[];developingVaLow:(TradeProfileAnchor&{barKey?:string;price:number})[]}
export type TradeProfileTarget = {windows:FootprintWindow[];anchors:TradeProfileAnchor[];low:number;high:number;rows:number;developing:boolean;cutoff:number}
export type TradeProfileQuery = TradeProfileTarget&{symbol:string;maxTrades:number;valueArea:number;live:boolean}
export const PROFILE_TRADE_LIMIT:number
export function profileTradeLimit(value:unknown):number
export function tradeProfileTarget(bars:readonly OHLCV[],options:{end:(bar:OHLCV)=>number;cutoff?:number;rows?:number;developing?:boolean}):TradeProfileTarget|undefined
export function buildTradeVolumeProfile(footprints:NativeFootprint[],anchors:TradeProfileAnchor[],valueArea?:number,developing?:boolean):TradeProfileResult|undefined
export function createTradeVolumeProfiles(options:{resolve:(symbol:string)=>Promise<ChartSymbol>;request:(query:FootprintRequest,signal:AbortSignal)=>Promise<ChartFootprints>;active?:()=>boolean;changed?:()=>void;now?:()=>number}):{
  read:(id:string,target:TradeProfileQuery|undefined)=>TradeProfileResult|undefined
  state:(id:string)=>TradeProfileState
  drop:(id:string)=>void
  pause:()=>void
  resume:()=>void
  dispose:()=>void
}
