import test from 'node:test'
import assert from 'node:assert/strict'
import { aggregateBook, parseBook, connectOrderBook, createBookDisplay } from '../src/modules/chartWorkspace/orderBook.mjs'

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

test('book display batches the latest snapshot every second and clears queued frames immediately on disconnect or release',()=>{
  let clock=0,serial=0
  const timers=new Map(),published=[]
  const display=createBookDisplay({publish:value=>published.push(value),now:()=>clock,
    schedule:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:clock+delay});return id},cancel:id=>timers.delete(id)})
  const advance=to=>{
    for(;;){
      const next=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0]
      if(!next||next[1].at>to)break
      timers.delete(next[0]);clock=next[1].at;next[1].fn()
    }
    clock=to
  }
  const live=sequence=>({status:'live',book:parseBook(snapshot(sequence),symbol),observedAt:clock})
  display.push(live('1'));assert.equal(published.at(-1).book.sequence,'1')
  advance(100);display.push(live('2'));advance(200);display.push(live('3'))
  advance(999);assert.equal(published.length,1)
  advance(1000);assert.equal(published.length,2);assert.equal(published.at(-1).book.sequence,'3')
  advance(1100);display.push(live('4'));advance(1150);display.push({status:'reconnecting',observedAt:clock})
  assert.equal(published.at(-1).status,'reconnecting');assert.equal(timers.size,0)
  advance(1500);assert.equal(published.length,3)
  display.push(live('5'));assert.equal(published.at(-1).book.sequence,'5')
  advance(1600);display.push(live('6'));display.clear();advance(3000)
  assert.equal(published.length,4);assert.equal(published.at(-1).book.sequence,'5');assert.equal(timers.size,0)
})

test('background display buffers the newest book without painting and resumes immediately, including a reconnect before the first fresh snapshot',()=>{
  let clock=0,serial=0
  const timers=new Map(),published=[]
  const display=createBookDisplay({publish:value=>published.push(value),now:()=>clock,
    schedule:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:clock+delay});return id},cancel:id=>timers.delete(id)})
  const live=sequence=>({status:'live',book:parseBook(snapshot(sequence),symbol),observedAt:clock})
  display.push(live('1'));clock=100;display.push(live('2'));assert.equal(timers.size,1)
  display.setPaused(true);assert.equal(timers.size,0)
  clock=200;display.push(live('3'));clock=10000;display.push(live('4'))
  assert.equal(published.length,1);assert.equal(timers.size,0)
  display.setPaused(false);assert.equal(published.at(-1).book.sequence,'4');assert.equal(published.length,2)
  display.setPaused(true);display.push({status:'reconnecting',observedAt:clock})
  display.setPaused(false);assert.equal(published.at(-1).status,'reconnecting')
  display.push(live('5'));assert.equal(published.at(-1).book.sequence,'5','the first fresh book must not wait another display interval')
  display.setPaused(true);display.push(live('6'));display.clear();display.setPaused(false)
  assert.equal(published.at(-1).book.sequence,'5');assert.equal(timers.size,0)
})

test('changing the display interval reschedules pending data without reconnecting or publishing an old queued frame',()=>{
  let clock=0,serial=0
  const timers=new Map(),published=[]
  const display=createBookDisplay({publish:value=>published.push(value),now:()=>clock,
    schedule:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:clock+delay});return id},cancel:id=>timers.delete(id)})
  const live=sequence=>({status:'live',book:parseBook(snapshot(sequence),symbol),observedAt:clock})
  display.push(live('1'));clock=100;display.push(live('2'))
  assert.equal([...timers.values()][0].at,1000)
  display.setInterval(2000);assert.equal(timers.size,1);assert.equal([...timers.values()][0].at,2000)
  clock=1000;assert.equal(published.length,1)
  clock=1500;display.setInterval(500)
  assert.equal(published.at(-1).book.sequence,'2');assert.equal(timers.size,0)
  clock=1600;display.push(live('3'));assert.equal([...timers.values()][0].at,2000)
  display.setPaused(true);display.push(live('4'));clock=5000;display.setInterval(1000)
  assert.equal(timers.size,0);assert.equal(published.length,2)
  display.setPaused(false);assert.equal(published.at(-1).book.sequence,'4')
  for(const value of [0,-1,NaN,Infinity])assert.throws(()=>display.setInterval(value))
  display.clear();assert.equal(timers.size,0)
})
