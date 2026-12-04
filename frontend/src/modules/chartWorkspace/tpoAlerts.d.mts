import type {TpoSettings} from './tpo.mjs'
export type TpoAlertLevel='Poc'|'Vah'|'Val'|'PoorHigh'|'PoorLow'|'SinglePrints'
export type TpoExtension='none'|'untilTouch'|'forever'
export type TechnicalTpo={origin:'chart'|'periodic'|'session';level:TpoAlertLevel;timezone:string;periodCount:number;periodUnit:'d'|'w'|'M';blockSize:string;ticksPerRow:number;valueAreaPct:number;ibBlocks:number;session:TpoSettings['session'];sessions:{start:number;end:number}[];extendPoc:TpoExtension;extendVah:TpoExtension;extendVal:TpoExtension;extendPoorHigh:TpoExtension;extendPoorLow:TpoExtension;extendSinglePrints:TpoExtension;splits:number[];merges:number[]}
export type TpoCheckpoint={version:1;symbol:string;signature:string;through:number;profileThrough:number;pendingFrom:number;levels:{id:string;price:number;upper?:number;start:number}[]}
export const tpoAlertLevels:TpoAlertLevel[]
export function normalizeTpoAlertSettings(value:unknown):TechnicalTpo
export function tpoAlertSettings(value:TechnicalTpo):TpoSettings
export function captureTpoAlertSettings(value:Partial<TpoSettings>,timezone:string,ticksPerRow:number,origin?:TechnicalTpo['origin']):TechnicalTpo|undefined
export function validateTpoCheckpoint(value:unknown,expected?:{symbol?:string;signature?:string;through?:number}):TpoCheckpoint
