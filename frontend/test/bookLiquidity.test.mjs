import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import * as intervals from '../src/modules/chartWorkspace/intervals.mjs'
import {createBookLiquidity} from '../src/modules/chartWorkspace/bookLiquidity.mjs'
const near=(a,b)=>assert.ok(Math.abs(a-b)<Math.max(1,Math.abs(b))*1e-9,`${a} != ${b}`)
function load(name){
  const exports={},source=fs.readFileSync(new URL('../src/modules/chartWorkspace/'+name+'.ts',import.meta.url),'utf8')
  const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
  new Function('require','exports',code)(id=>id==='./intervals.mjs'?intervals:load(id.slice(2)),exports);return exports
}
const {ReplayAccount}=load('replayModel'),{validExecutionFill,executionShare}=load('executionCosts'),{quantityForOrder}=load('replayQuantity')
const symbol='binance:spot:TESTUSDT',time=Date.UTC(2025,0,1)
const snapshot=(sequence='1',asks=[['101','1'],['102','2']],bids=[['99','1'],['98','2']],receivedAt=time)=>({status:'live',observedAt:receivedAt,book:{symbol,sequence,receivedAt,asks:asks.map(([price,quantity])=>({price,quantity})),bids:bids.map(([price,quantity])=>({price,quantity}))}})
function account(){
  const liquidity=createBookLiquidity(symbol,'0.01',()=>time),target=new ReplayAccount()
  target.costs={mode:'book',maker:.0002,taker:.001,funding:false};target.liquidity=liquidity;target.reset(100);liquidity.update(snapshot())
  return {target,liquidity}
}
test('visible book fills sweep actual levels, respect limits and quantity steps, and consume each sequence once',()=>{
  let clock=time;const book=createBookLiquidity(symbol,'0.01',()=>clock);book.update(snapshot())
  const plan=book.plan(1,2.5);near(plan.quantity,2.5);near(plan.execution.price,101.6);near(plan.execution.spreadCost,2.5);near(plan.execution.impactCost,1.5)
  assert.equal(validExecutionFill(plan.execution,2.5,1,101.6),true);assert.equal(validExecutionFill(executionShare(plan.execution,.4),1,1,101.6),true)
  const conflicting=book.plan(1,2);assert.equal(book.commit(plan),true);assert.equal(book.commit(plan),false);assert.equal(book.commit(conflicting),false)
  assert.equal(book.plan(1,2,101),undefined);near(book.plan(1,2).quantity,.5)
  book.update(snapshot('1',undefined,undefined,time+1000));near(book.plan(1,2).quantity,.5)
  book.update(snapshot('2'));near(book.plan(1,3.019).quantity,3)
  clock+=5001;assert.equal(book.quote(1),undefined);assert.equal(book.plan(1,1),undefined)
  book.update({status:'reconnecting',observedAt:clock});assert.equal(book.plan(-1,1),undefined)
})
test('market entries partially fill and cancel the remainder without synthetic liquidity or double costs',()=>{
  const {target,liquidity}=account(),events=[];target.onChange=event=>events.push(event)
  assert.equal(target.place(1,'market',100,5,time),true);near(target.position.quantity,3);near(target.position.price,305/3)
  assert.equal(target.pendingOrders.length,0);near(target.entries[0].fee,.305)
  assert.equal(events.find(event=>event.reason==='paperBookRemainderCancelled').order.quantity,2)
  assert.equal(target.place(1,'market',100,1,time+1),false);near(target.position.quantity,3)
  liquidity.update(snapshot('2'));assert.equal(target.close(time+2),true);assert.equal(target.position,undefined)
  near(target.trades[0].exit,295/3);near(target.trades[0].profit,-10-.305-.295)
  assert.equal(target.trades[0].exitExecution.book.sequence,'2')
})
test('limit remainders retain FIFO identity, reservations and attached protection over several fills',()=>{
  const {target,liquidity}=account();target.initialBalance=1000
  assert.equal(target.place(1,'limit',101,3,time,{stopLoss:90,takeProfit:120}),true)
  near(target.position.quantity,1);near(target.pending.quantity,2);near(target.reserved,202.202)
  const id=target.pending.id;near(target.available,1000-101-.101-202.202)
  liquidity.update(snapshot('2',[['100.5','1'],['102','2']]));target.quote(100,time+1)
  near(target.position.quantity,2);near(target.pending.quantity,1);assert.equal(target.pending.id,id);assert.equal(new Set(target.position.exits.map(exit=>exit.target)).size,2)
  const restored=new ReplayAccount();restored.restore(target.snapshot());restored.liquidity=liquidity
  liquidity.update(snapshot('3',[['100','2'],['102','1']]));restored.quote(100,time+2)
  assert.equal(restored.pending,undefined);near(restored.position.quantity,3);near(restored.position.price,100.5)
  assert.equal(restored.entries.length,3);assert.equal(restored.position.exits.length,2)
})
test('partial stops remain triggered through a price rebound and close only available quantity',()=>{
  const {target,liquidity}=account();assert.equal(target.place(1,'market',100,3,time,{stopLoss:95}),true)
  assert.equal(target.place(1,'limit',100,.5,time),true)
  liquidity.update(snapshot('2',[['95','5']],[['94','1'],['93','0.5']]));target.quote(94,time+1)
  near(target.position.quantity,1.5);assert.equal(target.position.exits[0].triggered,true)
  assert.equal(target.pendingOrders.length,0)
  liquidity.update(snapshot('3',[['100','5']],[['99','1'],['98','2']]));target.quote(100,time+2)
  assert.equal(target.position,undefined);near(target.trades.reduce((sum,trade)=>sum+trade.quantity,0),3)
})
test('missing or expired book never falls back to the chart quote, including manual close and pending orders',()=>{
  const {target,liquidity}=account();assert.equal(target.place(1,'market',100,1,time),true)
  liquidity.update({status:'reconnecting',observedAt:time});assert.equal(target.close(time+1),false);assert.equal(target.lastError,'paperBookUnavailable')
  target.quote(10,time+2);near(target.position.quantity,1)
  const empty=new ReplayAccount();empty.costs=target.costs;empty.reset(100)
  assert.equal(empty.place(1,'market',100,1,time),false);assert.equal(empty.position,undefined)
})
test('book entries enforce actual margin and available capital before committing liquidity',()=>{
  const {target,liquidity}=account();target.initialBalance=100
  assert.equal(target.place(1,'market',100,1,time),false);assert.equal(target.lastError,'paperInsufficientFunds');near(liquidity.plan(1,1).quantity,1)
  target.initialBalance=1000;target.margin={mode:'isolated',leverage:10,maintenance:.005}
  assert.equal(target.place(1,'market',100,2,time),true);near(target.position.margin.collateral,20.3)
  liquidity.update(snapshot('2',[['80','3']],[['79','1'],['78','1']]));target.quote(80,time+1)
  assert.equal(target.position,undefined);assert.ok(target.trades.every(trade=>trade.reason==='liquidation'))
})

test('short fills, covered quantities and cross budgets use the opposite side without exceeding the amount',()=>{
  const {target,liquidity}=account();target.initialBalance=1000;target.margin={mode:'cross',leverage:10,maintenance:.005}
  for(const side of [1,-1]){
    const quantity=quantityForOrder(50,side,'market',100,100,target.costs,target.margin,.01,liquidity),plan=liquidity.plan(side,quantity)
    const required=100*plan.quantity/10+Math.max(0,(plan.execution.price-100)*side)*plan.quantity+plan.execution.price*plan.quantity*.001
    assert.ok(required<=50+1e-9);assert.ok(quantity>0)
  }
  assert.equal(target.place(-1,'market',100,5,time,{stopLoss:110}),true);near(target.position.quantity,3);near(target.position.price,295/3)
  assert.equal(target.entries[0].execution.book.levels[0].price,99)
  liquidity.update(snapshot('2',[['101','1'],['102','1']],[['99','2'],['98','1']]));assert.equal(target.close(time+1),true);near(target.position.quantity,1)
  assert.equal(target.trades[0].exitExecution.book.levels[0].price,101)
  const restored=new ReplayAccount();restored.restore(target.snapshot());restored.liquidity=liquidity
  liquidity.update(snapshot('3'));assert.equal(restored.close(time+2),true);assert.equal(restored.position,undefined)
  near(restored.trades.reduce((sum,trade)=>sum+trade.quantity,0),3)
})
