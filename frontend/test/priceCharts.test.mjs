import test from 'node:test'
import assert from 'node:assert/strict'
import {buildPriceChart,PriceChartSeries,priceChartBox,priceChartSettings} from '../src/modules/chartWorkspace/priceCharts.mjs'

const start=Date.UTC(2025,0,1),minute=60000
const bars=prices=>prices.map((close,index)=>({time:start+index*minute,closeTime:start+(index+1)*minute,open:prices[Math.max(0,index-1)],high:Math.max(close,prices[Math.max(0,index-1)]),low:Math.min(close,prices[Math.max(0,index-1)]),close,volume:1,closed:true}))
const options=(type,extra={})=>({type,boxSize:1,tickSize:.01,...extra})
const bodies=result=>result.bars.map(bar=>[bar.open,bar.close])
const volume=result=>result.bars.reduce((sum,bar)=>sum+bar.volume,0)+result.pendingVolume
const near=(value,expected)=>assert.ok(Math.abs(value-expected)<1e-9,`${value} != ${expected}`)

test('Range accepts a continuous individual-trade source without merging equal milliseconds',()=>{
  const source=[100,102,105,101,98].map((price,index)=>({key:`tick:${start}:${index}:1`,time:start,closeTime:start,sessionStart:start,open:price,high:price,low:price,close:price,volume:1,closed:true,firstTradeId:String(index),lastTradeId:String(index),tradeCount:1}))
  const settings=options('range',{timeframe:'1T',tickSize:1,rangeTicks:2}),series=new PriceChartSeries(settings)
  for(let index=0;index<source.length;index++){series.update(source[index]);assert.deepEqual(series.value,buildPriceChart(source.slice(0,index+1),settings))}
  assert.equal(series.value.sourceCount,5);assert.equal(series.value.estimatedPath,false);near(volume(series.value),5)
  assert.equal(new Set(series.value.bars.map(bar=>bar.key)).size,series.value.bars.length)
  assert.ok(series.value.bars.every(bar=>bar.time===start))
  assert.throws(()=>buildPriceChart([source[0],source[2]],settings),/SourceOrder/)
  assert.throws(()=>buildPriceChart(source,options('renko',{timeframe:'1T'})),/tickChartTypeUnavailable/)
})

test('Renko preserves actual source timestamps and uses a two-box reversal without an overlapping brick',()=>{
  const source=bars([100,103,102.9,101,98,100,105]),result=buildPriceChart(source,options('renko'))
  assert.deepEqual(bodies(result),[[100,101],[101,102],[102,103],[102,101],[101,100],[100,99],[99,98],[99,100],[100,101],[101,102],[102,103],[103,104],[104,105]])
  assert.equal(new Set(result.bars.map(bar=>bar.key)).size,result.bars.length)
  assert.equal(result.bars[0].time,result.bars[1].time)
  assert.ok(result.bars.every(bar=>source.some(input=>input.time===bar.time)&&bar.closed&&!bar.projection))
  near(volume(result),source.length)
})

test('live Renko projections retract and volume updates replace the same source candle',()=>{
  const source=bars([100,103]),series=new PriceChartSeries(options('renko'))
  series.replace(source);const prior=structuredClone(series.value)
  const live={...bars([100,103,104]).at(-1),closed:false,volume:3}
  series.update(live);assert.deepEqual(bodies(series.value).at(-1),[103,104]);assert.equal(series.value.bars.at(-1).projection,true)
  series.update({...live,close:101,high:104,low:101,volume:5})
  assert.deepEqual(bodies(series.value).at(-1),[102,101]);near(volume(series.value),7)
  assert.deepEqual(series.value.bars.slice(0,3),prior.bars)
  series.update({...live,close:101,high:104,low:101,closed:true,volume:6})
  assert.equal(series.value.bars.at(-1).closed,true);near(volume(series.value),8)
  assert.deepEqual(series.value,buildPriceChart([...source,{...live,close:101,high:104,low:101,closed:true,volume:6}],options('renko')))
})

test('range bars close on a break outside their full range and keep an active incomplete tail',()=>{
  const source=bars([100,107,104]),result=buildPriceChart(source,options('range',{tickSize:1,rangeTicks:2}))
  assert.deepEqual(bodies(result),[[100,102],[102,104],[104,106],[106,105],[105,104]])
  assert.ok(result.bars.every(bar=>bar.high-bar.low<=2+1e-9))
  assert.deepEqual(result.bars.map(bar=>bar.closed),[true,true,true,true,false])
  near(volume(result),source.length)
})

test('range gaps can show explicit zero-volume phantom bars without claiming untraded prices as real fills',()=>{
  const source=[...bars([100]),{...bars([100,110])[1],open:110,high:110,low:110}]
  const plain=buildPriceChart(source,options('range',{tickSize:1,rangeTicks:2})),phantom=buildPriceChart(source,options('range',{tickSize:1,rangeTicks:2,phantom:true}))
  assert.deepEqual(bodies(plain),[[100,100],[110,110]])
  assert.deepEqual(bodies(phantom),[[100,102],[102,104],[104,106],[106,108],[108,110]])
  assert.ok(phantom.bars.filter(bar=>bar.phantom).length>0)
  assert.ok(phantom.bars.filter(bar=>bar.phantom).every(bar=>bar.volume===0))
  near(volume(plain),2);near(volume(phantom),2)
})

test('line break ignores equal or insufficient closes and reverses past the previous three bodies',()=>{
  const source=bars([100,110,115,118,116,111,100,99,97,104,120]),result=buildPriceChart(source,options('linebreak',{lines:3}))
  assert.deepEqual(bodies(result),[[100,110],[110,115],[115,118],[115,99],[99,97],[99,120]])
  near(volume(result),source.length)
})

test('Kagi extends columns, reverses by amount and splits Yang/Yin at prior shoulders and waists',()=>{
  const source=bars([100,110,105,111,104,108,112]),result=buildPriceChart(source,options('kagi',{boxSize:3}))
  assert.deepEqual(bodies(result),[[100,110],[110,105],[105,111],[111,104],[104,112]])
  assert.deepEqual(result.bars[3].segments,[{from:111,to:105,yang:true},{from:105,to:104,yang:false}])
  assert.deepEqual(result.bars[4].segments,[{from:104,to:111,yang:false},{from:111,to:112,yang:true}])
  assert.equal(result.bars.at(-1).closed,false);assert.equal(result.bars[0].closed,true)
  near(volume(result),source.length)
})

test('point and figure columns quantize direction, omit a box at reversal, and prioritize an HL extension',()=>{
  const source=bars([100,110,106,104,98,104,108]),result=buildPriceChart(source,options('pnf',{boxSize:2,reversal:3}))
  assert.deepEqual(result.bars.map(bar=>[bar.open,bar.close,bar.boxes]),[[100,110,6],[108,98,6],[100,108,5]])
  near(volume(result),source.length)
  const hl=[...bars([100]),{...bars([100,92])[1],open:100,high:110,low:90}]
  const direction=buildPriceChart(hl,options('pnf',{boxSize:2,reversal:3,source:'ohlc'}))
  assert.deepEqual(bodies(direction),[[100,110]])
})

test('ATR and LTP sizing use only confirmed source values and disclose history recalculation',()=>{
  const source=bars([100,102,104,106]).map(bar=>({...bar,high:bar.open+4,low:bar.open-2})),live={...source.at(-1),closed:false,close:105,volume:4}
  near(priceChartBox(source,options('renko',{method:'atr',atrLength:3,tickSize:1})),6)
  near(priceChartBox([...source.slice(0,-1),live],options('renko',{method:'percentage',percentage:1,tickSize:.01})),1.04)
  const series=new PriceChartSeries(options('renko',{method:'percentage',percentage:1}));series.replace(source.slice(0,-1));series.update(live)
  assert.equal(series.value.boxSize,1.04);assert.equal(series.value.repaints,true)
  series.update({...live,closed:true});assert.equal(series.value.boxSize,1.05)
})

test('streamed replacement and closed appends match full construction for every price type',()=>{
  const source=bars([100,102,105,101,98,104,108,99,95,106,110,107])
  for(const type of ['renko','range','linebreak','kagi','pnf']){
    const settings=options(type,{rangeTicks:200}),series=new PriceChartSeries(settings)
    for(const bar of source){
      series.update({...bar,closed:false,volume:bar.volume/2});series.update(bar)
      assert.deepEqual(series.value,buildPriceChart(source.filter(row=>row.time<=bar.time),settings),type)
    }
    const priorOutput=series.value,before=structuredClone(priorOutput),corrected={...source.at(-1),volume:3}
    series.update(corrected)
    near(volume(series.value),source.length+2);assert.deepEqual(priorOutput,before,`${type} preserves already returned output`)
    assert.deepEqual(series.value,buildPriceChart([...source.slice(0,-1),corrected],settings),`${type} corrects the whole source contribution`)
  }
})

test('source integrity, verified closures, close-only capabilities and allocation bounds fail explicitly',()=>{
  const source=bars([100,101,102]),gap=[source[0],source[2]]
  assert.throws(()=>buildPriceChart(gap,options('renko',{timeframe:'1m'})),/SourceGap/)
  assert.doesNotThrow(()=>buildPriceChart(gap,options('renko',{timeframe:'1m',nonTradingRanges:[{start:source[0].closeTime,end:source[2].time}]})))
  assert.throws(()=>buildPriceChart([{...source[0],closed:false},source[1]],options('renko')),/SourceOrder/)
  assert.throws(()=>buildPriceChart([{...source[0],closeTime:source[1].time+1},source[1]],options('renko')),/SourceOrder/)
  const closes=source.map(bar=>({...bar,closeOnly:true,open:bar.close,high:bar.close,low:bar.close}))
  assert.doesNotThrow(()=>buildPriceChart(closes,options('linebreak')))
  assert.throws(()=>buildPriceChart(closes,options('range')),/NeedsOhlc/)
  assert.throws(()=>buildPriceChart(closes,options('renko',{method:'atr',atrLength:2})),/NeedsOhlc/)
  const series=new PriceChartSeries(options('renko',{maxBars:3}));series.replace(bars([100,101]));const before=structuredClone(series.value)
  assert.throws(()=>series.update(bars([100,101,110])[2]),/TooManyBars/);assert.deepEqual(series.value,before)
  series.configure({boxSize:10});assert.equal(series.value.sourceCount,3)
  assert.throws(()=>priceChartSettings({boxSize:0}),/InvalidSettings/)
})
