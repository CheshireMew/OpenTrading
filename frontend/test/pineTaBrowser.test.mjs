import test,{after} from 'node:test'
import assert from 'node:assert/strict'
import {browserSession} from './helpers/browserSession.mjs'

let session
after(async()=>{await session?.close()})
const options={timeout:45000,skip:!process.env.OPENTRADING_TEST_BROWSER||process.env.OPENTRADING_TEST_COLLECT==='1'}

test('chart workers use the corrected EMA family in Pine v5 and v6, including named arguments',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const scenario=async()=>{
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts')
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m'],metadata:{mintick:.01,pointvalue:1}}
      const bars=[10,20,30,40].map((close,index)=>({time:Date.UTC(2025,0,1)+index*60000,open:close,high:close+1,low:close-1,close,volume:1}))
      const engine=new OpenTradingPineEngine(()=>[symbol]),results=[]
      try{
        for(const version of [5,6]){
          const source='//@version='+version+'\nindicator("TA worker")\nplot(ta.ema(source=close,length=3),"EMA")\n[m,s,h]=ta.macd(source=close,fastlen=3,slowlen=5,siglen=2)\nplot(m,"MACD")\nplot(ta.kcw(series=close,length=3,mult=2,useTrueRange=false),"KCW")\nplot(ta.tsi(source=close,short_length=2,long_length=3),"TSI")\nplot(ta.sma(source=close*2,length=2),"SMA")\nplot(ta.crossover(close*2,45)?1:0,"Crossing")\n[v,u,l]=ta.vwap(stdev_mult=2,anchor=bar_index==1,source=close)\nplot(v,"VWAP")\nplot(ta.variance(biased=false,length=2,source=close),"Variance")\nplot(ta.highestbars(length=2),"Highest bars")'
          const prepared=await engine.prepare(source+'\nplot(ta.rci(source=close,length=3),"RCI")\npivots=ta.pivot_point_levels(type="Traditional",anchor=bar_index%2==0)\nplot(array.get(pivots,0),"Pivot")','ta-worker-'+version)
          let execution,timer
          try{
            const model=await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(Error('Chart TA worker timed out')),8000);execution=engine.execute({prepared,bars,market:{symbol:'OPENTRADING:'+symbol.id,timeframe:'1',symbolInfo:{...symbol.metadata,currency:'USDT',timezone:'Etc/UTC',session:'24x7'}},mode:'static'},{onModel:resolve,onError:reject})})
            const values=title=>model.series.find(series=>series.title===title).points.map(point=>point.value)
            results.push({version,ema:values('EMA'),macd:values('MACD'),width:values('KCW'),tsi:values('TSI'),sma:values('SMA'),crossing:values('Crossing'),vwap:values('VWAP'),variance:values('Variance'),highest:values('Highest bars'),rci:values('RCI'),pivot:values('Pivot')})
          }finally{clearTimeout(timer);execution?.stop()}
        }
      }finally{engine.terminate()}
      return results
    }
    const results=await page.evaluate('return ('+scenario.toString()+')()')
    for(const result of results){
      assert.deepEqual(result.ema,[10,15,22.5,31.25]);assert.equal(result.macd[0],0)
      assert.ok(Math.abs(result.macd[1]-5/3)<1e-8);assert.equal(result.width[0],.8);assert.equal(result.tsi[1],1)
      assert.deepEqual(result.sma,[null,30,50,70]);assert.deepEqual(result.crossing,[0,0,1,0]);assert.deepEqual(result.vwap,[null,20,25,30]);assert.deepEqual(result.variance,[null,50,50,50]);assert.deepEqual(result.highest,[null,0,0,0])
      assert.deepEqual(result.rci,[null,null,100,100]);assert.equal(result.pivot[0],null);assert.equal(result.pivot[1],null);assert.ok(Math.abs(result.pivot[2]-50/3)<1e-8);assert.equal(result.pivot[2],result.pivot[3])
    }
    assert.deepEqual(results.map(result=>result.version),[5,6])
  }finally{await page.close()}
})

test('real chart workers run capped strategies with trade queries, count history and string length in Pine v5/v6',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const scenario=async()=>{
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts')
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['1m'],metadata:{mintick:.01,mincontract:1,pointvalue:1}}
      const bars=[10,20,30,40].map((close,index)=>({time:Date.UTC(2025,0,1)+index*60000,open:close,high:close+1,low:close-1,close,volume:1}))
      const engine=new OpenTradingPineEngine(()=>[symbol]),results=[]
      try{
        for(const version of [5,6]){
          const prepared=await engine.prepare('//@version='+version+'\nstrategy("Trade worker",initial_capital=10000,commission_type=strategy.commission.cash_per_contract,commission_value=0.5)\nstrategy.risk.max_position_size(contracts=2)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=5)\nif bar_index==2\n    strategy.close("L")\nplot(strategy.position_size,"Size")\nplot(strategy.closedtrades,"Closed")\nplot(strategy.opentrades[1],"Previous open")\nplot(strategy.closedtrades.profit(trade_num=strategy.closedtrades-1),"Profit")\nplot(strategy.closedtrades.commission(0),"Commission")\nplot(strategy.opentrades.entry_price(trade_num=0),"Entry")\nplot(str.length("ABC"),"Length")','trade-worker-'+version)
          let execution,timer
          try{
            const model=await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(Error('Chart strategy worker timed out')),8000);execution=engine.execute({prepared,bars,market:{symbol:'OPENTRADING:'+symbol.id,timeframe:'1',symbolInfo:{...symbol.metadata,currency:'USDT',timezone:'Etc/UTC',session:'24x7'}},mode:'static'},{onModel:resolve,onError:reject})})
            results.push({version,plots:Object.fromEntries(model.series.map(series=>[series.title,series.points.map(point=>point.value)]))})
          }finally{clearTimeout(timer);execution?.stop()}
        }
      }finally{engine.terminate()}
      return results
    }
    const results=await page.evaluate('return ('+scenario.toString()+')()')
    assert.deepEqual(results.map(result=>result.version),[5,6])
    for(const {plots} of results){
      assert.deepEqual(plots.Size,[0,2,2,0]);assert.deepEqual(plots.Closed,[0,0,0,1]);assert.deepEqual(plots['Previous open'],[null,0,1,1])
      assert.deepEqual(plots.Profit,[null,null,null,38]);assert.deepEqual(plots.Commission,[null,null,null,2])
      assert.deepEqual(plots.Entry,[null,20,20,null]);assert.deepEqual(plots.Length,[3,3,3,3])
    }
  }finally{await page.close()}
})

test('real chart workers enforce all four managed risk rules and retain parent bars in Pine v5/v6',options,async()=>{
  session??=await browserSession()
  const page=await session.page(await session.context())
  try{
    const scenario=async()=>{
      const {OpenTradingPineEngine}=await import('/src/modules/chartWorkspace/pineEngine.ts')
      const symbol={id:'binance:spot:TESTUSDT',symbol:'TESTUSDT',name:'TEST',exchange:'binance',market:'spot',currency:'USDT',timezone:'Etc/UTC',session:'24x7',timeframes:['5m'],metadata:{mintick:.01,mincontract:1,pointvalue:1}}
      const start=Date.UTC(2026,10,2,10)
      const cases=[
        {name:'Count',days:[0,0,0,1,1,1],rule:'cap=input.int(1,"Count")\nif false\n    strategy.risk.max_intraday_filled_orders(count=cap)',orders:'strategy.order("L",strategy.long,qty=1)'},
        {name:'Loss',days:[0,0,0,1,1,1],rule:'strategy.risk.max_intraday_loss(value=10,type=strategy.cash)',orders:'strategy.order("L",strategy.long,qty=1)'},
        {name:'Days',days:[0,0,0,0,1,1,2,2],rule:'configure(simple int count=2)=>\n    strategy.risk.max_cons_loss_days(count)\nif false\n    configure()',orders:'if bar_index%2==0\n    strategy.entry("L",strategy.long,qty=1)\n    strategy.exit("X","L",stop=99)'},
        {name:'Drawdown',days:[0,0,1,1],rule:'strategy.risk.max_drawdown(5,strategy.cash)',orders:'strategy.order("L",strategy.long,qty=1)'},
      ]
      const engine=new OpenTradingPineEngine(()=>[symbol]),results=[]
      try{
        for(const version of [5,6])for(const item of cases){
          const bars=item.days.map((day,i)=>({time:start+day*86400000+i*300000,open:100,high:item.name==='Drawdown'&&i===1?110:100,low:item.name==='Loss'&&i%3===1?80:item.name==='Days'?99:100,close:100,volume:1}))
          const source='//@version='+version+'\nstrategy("Risk '+item.name+'",initial_capital=1000)\n'+item.rule+'\n'+item.orders+'\nplot(strategy.position_size,"Size")\nplot(strategy.closedtrades,"Closed")\nplot(strategy.netprofit,"Net")\nplot(close,"Original close")\nvar int evaluations=0\nevaluations+=1\nplot(evaluations,"Evaluations")'
          const prepared=await engine.prepare(source,'risk-'+version+'-'+item.name)
          let execution,timer
          try{
            const model=await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(Error('Chart risk worker timed out')),8000);execution=engine.execute({prepared,bars,market:{symbol:'OPENTRADING:'+symbol.id,timeframe:'5',symbolInfo:{...symbol.metadata,currency:'USDT',timezone:'Etc/UTC',session:'24x7'}},mode:'static'},{onModel:resolve,onError:reject})})
            results.push({version,name:item.name,plots:Object.fromEntries(model.series.map(series=>[series.title,series.points.map(point=>point.value)]))})
          }finally{clearTimeout(timer);execution?.stop()}
        }
      }finally{engine.terminate()}
      return results
    }
    const results=await page.evaluate('return ('+scenario.toString()+')()')
    assert.equal(results.length,8)
    for(const {name,plots} of results){
      const count=plots.Net.length
      assert.deepEqual(plots['Original close'],Array(count).fill(100))
      assert.deepEqual(plots.Evaluations,Array.from({length:count},(_,i)=>i+1))
      assert.equal(plots.Size.at(-1),0)
      const expected={Count:[0,1,1,1,2,2],Loss:[0,1,1,1,2,2],Days:[0,1,1,2,2,3,3,3],Drawdown:[0,1,1,1]}
      assert.deepEqual(plots.Closed,expected[name])
      assert.equal(plots.Net.at(-1),{Count:0,Loss:-20,Days:-3,Drawdown:5}[name])
    }
  }finally{await page.close()}
})
