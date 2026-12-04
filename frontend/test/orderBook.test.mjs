import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateBook, parseBook, connectOrderBook } from '../src/modules/chartWorkspace/orderBook.mjs'

const symbol='binance:spot:BTCUSDT'
const snapshot=(sequence='1')=>({type:'snapshot',symbol,sequence,received_at:100,levels:20,bids:[['0.00000029','2'],['0.00000028','3']],asks:[['0.00000031','1'],['0.00000032','4']]})

test('book grouping uses exact decimal tick boundaries, real amount and independent cumulative sides',()=>{
  const book=parseBook(snapshot(),symbol),grouped=aggregateBook(book,1e-8,5)
  assert.deepEqual(grouped.bids.map(row=>[row.price,row.quantity,row.total]),[['0.00000025',5,5]])
  assert.deepEqual(grouped.asks.map(row=>[row.price,row.quantity,row.total]),[['0.00000035',5,5]])
  const quote=aggregateBook(book,1e-8,5,true)
  assert.ok(Math.abs(quote.asks[0].total-1.59e-6)<1e-16)
  assert.ok(Math.abs(grouped.spread-2e-8)<1e-16)
  assert.equal(aggregateBook(book,1e-8).bids.length,2)
  assert.throws(()=>parseBook({...snapshot(),asks:[['0.00000028','1']]},symbol))
  assert.throws(()=>parseBook({...snapshot(),symbol:'other'},symbol))
})

test('book connection clears old levels on disconnect, ignores old frames, resets upstream sequence and cancels retries on release',()=>{
  const sockets=[],timers=new Map(),updates=[];let next=0
  const socket=()=>{const value={readyState:0,close(){this.readyState=3;this.onclose?.()}};sockets.push(value);return value}
  const stop=connectOrderBook({url:'ws://test',symbol,publish:value=>updates.push(value),socket,now:()=>1000,schedule:(fn,ms)=>{timers.set(++next,{fn,ms});return next},cancel:key=>timers.delete(key)})
  const send=(frame,stream=sockets.at(-1))=>stream.onmessage({data:JSON.stringify(frame)})
  sockets[0].readyState=1;sockets[0].onopen();send(snapshot('9007199254740993'))
  assert.equal(updates.at(-1).status,'live')
  send(snapshot('9007199254740992'));assert.equal(updates.at(-1).book.sequence,'9007199254740993')
  const before=updates.length;send(snapshot('9007199254740993'));assert.equal(updates.length,before)
  send({...snapshot('9007199254740993'),received_at:200});assert.equal(updates.at(-1).book.receivedAt,200)
  send({type:'status',symbol,status:'reconnecting'});assert.equal(updates.at(-1).book,undefined)
  send(snapshot('1'));assert.equal(updates.at(-1).book.sequence,'1')
  sockets[0].close();assert.equal(updates.at(-1).status,'reconnecting');assert.equal(updates.at(-1).book,undefined)
  const retry=[...timers.values()].find(x=>x.ms===1000);retry.fn()
  const count=updates.length;send(snapshot('999'),sockets[0]);assert.equal(updates.length,count)
  stop();assert.equal(sockets[1].readyState,3)
  assert.equal([...timers.values()].filter(x=>x.ms===12000).length,0)
})
