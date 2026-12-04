import type {ReplayAccount} from './replayModel'
import {validCosts,validExecutionFill} from './executionCosts'
import {validMargin} from './paperMargin'

export type ReplayCheckpoint={version:1;symbol:string;timeframe:string;cellId:string;time:number;sessionId:string;synchronized:boolean;stepInterval?:string;speed:number;amount:number;account:ReturnType<ReplayAccount['snapshot']>;journalRecordId?:string}
const finite=(n:unknown):n is number=>typeof n==='number'&&Number.isFinite(n)
const positive=(n:unknown)=>finite(n)&&n>0
const stamp=(n:unknown)=>finite(n)&&Math.abs(n)<=8.64e15
const object=(n:any)=>n&&typeof n==='object'&&!Array.isArray(n)
const exits=(items:any)=>Array.isArray(items)&&items.every(row=>object(row)&&/^exit:\d+$/.test(row.target)&&['tp','sl'].includes(row.kind)&&positive(row.price)&&stamp(row.since)&&(row.quantity===undefined||positive(row.quantity)))

export function readReplayCheckpoint(value:unknown):ReplayCheckpoint|undefined {
  const v=value as ReplayCheckpoint
  if(!object(v)||v.version!==1||![v.symbol,v.timeframe,v.cellId,v.sessionId].every(s=>typeof s==='string'&&s.length>0)||!stamp(v.time)||!positive(v.speed)||!positive(v.amount)||typeof v.synchronized!=='boolean')return
  if(v.stepInterval!==undefined&&v.stepInterval!=='source'&&!/^[1-9]\d*[smhdwM]$/.test(v.stepInterval))return
  const a=v.account
  if(!object(a)||!positive(a.initialBalance)||!positive(a.price)||!validCosts(a.costs)||a.costs.mode==='book'||!Array.isArray(a.pendingOrders)||!Array.isArray(a.trades)||!Array.isArray(a.entries)||!Array.isArray(a.entryLedger)||!Array.isArray(a.funding))return
  if(a.margin!==undefined&&!validMargin(a.margin))return
  if(a.pointValue!==undefined&&!positive(a.pointValue))return
  const pointValue=a.pointValue??1
  const position=(row:any)=>object(row)&&[1,-1].includes(row.side)&&positive(row.price)&&positive(row.quantity)&&exits(row.exits)&&(row.costs===undefined||validCosts(row.costs))&&validExecutionFill(row.entryExecution,row.quantity,row.side,row.price,pointValue)&&(row.margin===undefined||validMargin(row.margin)&&(!('collateral' in row.margin)||positive(row.margin.collateral)&&finite(row.margin.funding)))
  if(a.position&&(!position(a.position)||!stamp(a.position.enteredAt)))return
  if(a.pendingOrders.some(row=>!position(row)||!['market','limit','stop'].includes(row.kind)||!stamp(row.createdAt)))return
  if(a.trades.some(row=>!object(row)||![1,-1].includes(row.side)||!positive(row.quantity)||!positive(row.entry)||!positive(row.exit)||!stamp(row.enteredAt)||!stamp(row.exitedAt)||!finite(row.profit)||!validExecutionFill(row.entryExecution,row.quantity,row.side,row.entry,pointValue)||!validExecutionFill(row.exitExecution,row.quantity,-row.side as 1|-1,row.exit,pointValue)))return
  if([...a.entries,...a.entryLedger].some(row=>!object(row)||![1,-1].includes(row.side)||!positive(row.price)||!positive(row.quantity)||!stamp(row.time)||typeof row.orderId!=='string'||!validExecutionFill(row.execution,row.quantity,row.side,row.price,pointValue)))return
  if(a.funding.some(row=>!object(row)||!stamp(row.time)||!finite(row.payment)||!finite(row.rate)||!positive(row.markPrice)||!positive(row.quantity)||typeof row.id!=='string'))return
  return JSON.parse(JSON.stringify(v))
}
