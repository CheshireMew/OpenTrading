import test from 'node:test'
import assert from 'node:assert/strict'
import { PineEngine } from '@luxalgo/vela-pinets'
import { installPineRuntimeCompat } from '../src/modules/chartWorkspace/pineRuntimeCompat.mjs'
import {PINE_TA_SIGNATURES} from '../src/modules/chartWorkspace/pineTaSignatures.mjs'
installPineRuntimeCompat()

const start=Date.UTC(2025,0,1),step=60000
const bars=[10,20,30,40,50,60,70,80].map((close,index)=>({time:start+index*step,open:close,high:close+1,low:close-1,close,volume:1}))
const symbolInfo={mintick:.01,timezone:'Etc/UTC',session:'24x7',currency:'USD'}
const engine=new PineEngine()
const ema=(values,length)=>{let previous=NaN;return values.map(value=>{if(Number.isFinite(value))previous=Number.isFinite(previous)?previous+(value-previous)*2/(length+1):value;return previous})}
const values=(model,title)=>model.series.find(series=>series.title===title).points.map(point=>point.value==null?NaN:point.value)
function near(actual,expected){assert.equal(actual.length,expected.length);for(let i=0;i<expected.length;i++)assert.ok(Number.isNaN(expected[i])?Number.isNaN(actual[i]):Math.abs(actual[i]-expected[i])<1e-8,`${i}: ${actual[i]} != ${expected[i]}`)}
async function run(source,data=bars){
  const prepared=await engine.prepare('//@version=6\nindicator("TA conformance")\n'+source,'ta-conformance')
  let session,timer
  try{return await new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(Error('Pine computation timed out')),6000);session=engine.execute({prepared,bars:data,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'static'},{onModel:resolve,onError:reject})})}
  finally{clearTimeout(timer);session?.stop()}
}

test('RCI follows Spearman ranks, averages ties, preserves direction and refuses a changing simple length',async()=>{
  const data=[10,12,15,12,14,11,16,13].map((close,index)=>({...bars[index],open:close,high:close+1,low:close-1,close}))
  const model=await run('plot(ta.rci(source=close,length=4),"Ties")\nplot(ta.rci(-close,4),"Reverse")\nplot(ta.rci(bar_index,4),"Increasing")\nplot(ta.rci(-bar_index,4),"Decreasing")\nplot(ta.rci(1,4),"Flat")\nplot(ta.rci(bar_index==3?na:close,4),"Gap")',data)
  near(values(model,'Increasing'),[NaN,NaN,NaN,100,100,100,100,100]);near(values(model,'Decreasing'),[NaN,NaN,NaN,-100,-100,-100,-100,-100])
  assert.ok(Math.abs(values(model,'Ties')[3]-100*3/Math.sqrt(22.5))<1e-8)
  near(values(model,'Reverse'),values(model,'Ties').map(value=>-value));assert.ok(values(model,'Flat').every(Number.isNaN))
  assert.ok(values(model,'Gap').slice(0,7).every(Number.isNaN));assert.ok(Number.isFinite(values(model,'Gap')[7]))
  await assert.rejects(run('plot(ta.rci(close,bar_index<2?3:4))'),/simple integer/)
})

const pivotData=[
  {open:10,high:12,low:8,close:11},{open:11,high:18,low:8,close:15},
  {open:20,high:21,low:19,close:20},{open:20,high:25,low:18,close:22},{open:30,high:32,low:29,close:31},
].map((bar,index)=>({...bars[index],...bar}))
test('all six pivot families match their public formulas, hold a completed window and expose exactly 11 slots',async()=>{
  const p=41/3,expected={
    Traditional:[p,2*p-8,2*p-18,p+10,p-10,2*p+2,2*p-28,35,-5,4*p-14,4*p-64],
    Fibonacci:[p,p+3.82,p-3.82,p+6.18,p-6.18,p+10,p-10,NaN,NaN,NaN,NaN],
    Woodie:[16.5,25,15,26.5,6.5,35,5,45,-5,NaN,NaN],
    Classic:[p,2*p-8,2*p-18,p+10,p-10,p+20,p-20,p+30,p-30,NaN,NaN],
    DM:[14.75,21.5,11.5,NaN,NaN,NaN,NaN,NaN,NaN,NaN,NaN],
    Camarilla:[p,15+11/12,15-11/12,15+11/6,15-11/6,17.75,12.25,20.5,9.5,33.75,-3.75],
  }
  for(const [type,levels] of Object.entries(expected)){
    const model=await run('p=ta.pivot_point_levels(type="'+type+'",anchor=bar_index%2==0)\nplot(array.size(p),"Size")\n'+levels.map((_,index)=>'plot(array.get(p,'+index+'),"L'+index+'")').join('\n'),pivotData)
    near(values(model,'Size'),Array(pivotData.length).fill(11))
    for(let index=0;index<11;index++){
      const result=values(model,'L'+index);assert.ok(Number.isNaN(result[0])&&Number.isNaN(result[1]),type+' started before a complete period')
      try{near(result.slice(2,4),[levels[index],levels[index]])}catch(error){throw Error(type+' level '+index+': '+error.message,{cause:error})}
    }
  }
  for(const [close,expected] of [[9,[10.75,13.5,3.5]],[10,[11.5,15,5]]]){
    const data=pivotData.map((bar,index)=>index===1?{...bar,close}:bar)
    const model=await run('p=ta.pivot_point_levels("DM",bar_index%2==0)\nplot(array.get(p,0),"P")\nplot(array.get(p,1),"R")\nplot(array.get(p,2),"S")',data)
    near(['P','R','S'].map(title=>values(model,title)[2]),expected)
  }
})

test('developing pivots reset at the observed anchor and returned arrays retain independent mutable history',async()=>{
  const model=await run('frozen=ta.pivot_point_levels("Traditional",bar_index==2)\ndeveloping=ta.pivot_point_levels(developing=true,anchor=bar_index==2,type="Traditional")\nplot(array.get(frozen,0),"Frozen")\nplot(array.get(developing,0),"Developing")\nif bar_index==2\n    array.set(frozen,0,999)\nfloat previous=na\nif bar_index>0\n    previous:=array.get(frozen[1],0)\nplot(previous,"Previous array")',pivotData)
  near(values(model,'Frozen'),[NaN,NaN,41/3,41/3,41/3])
  near(values(model,'Developing'),[31/3,41/3,20,65/3,81/3])
  near(values(model,'Previous array'),[NaN,NaN,NaN,999,41/3])
  await assert.rejects(run('p=ta.pivot_point_levels("Woodie",true,true)\nplot(array.get(p,0))'),/Woodie does not support/)
  await assert.rejects(run('p=ta.pivot_point_levels("Unknown",true)\nplot(array.get(p,0))'),/invalid pivot type/)
})

test('EMA starts at the first valid sample, ignores na and isolates repeated scoped calls',async()=>{
  const model=await run('src = bar_index == 1 or bar_index == 4 ? na : close\nf(float value) => ta.ema(value, 3)\nplot(ta.ema(close, 3),"EMA")\nplot(f(src),"Gaps")\nplot(f(src*2),"Independent")\nplot(ta.ema(source=bar_index<2?na:close,length=3),"Leading na")\nplot(ta.ema(close,1),"One")\nplot(ta.rma(close,3),"RMA")')
  near(values(model,'EMA'),[10,15,22.5,31.25,40.625,50.3125,60.15625,70.078125])
  const gaps=bars.map((bar,i)=>i===1||i===4?NaN:bar.close)
  near(values(model,'Gaps'),ema(gaps,3));near(values(model,'Independent'),ema(gaps.map(value=>value*2),3))
  near(values(model,'Leading na'),ema(bars.map((bar,i)=>i<2?NaN:bar.close),3))
  near(values(model,'One'),bars.map(bar=>bar.close));assert.ok(Number.isNaN(values(model,'RMA')[0]));assert.equal(values(model,'RMA')[2],20)
})

test('MACD and signal EMA follow their independent equations from the first bar',async()=>{
  const model=await run('[m,s,h]=ta.macd(source=close,fastlen=3,slowlen=5,siglen=2)\nplot(m,"MACD")\nplot(s,"Signal")\nplot(h,"Histogram")')
  const source=bars.map(bar=>bar.close),fast=ema(source,3),slow=ema(source,5),macd=fast.map((value,i)=>value-slow[i]),signal=ema(macd,2)
  near(values(model,'MACD'),macd);near(values(model,'Signal'),signal);near(values(model,'Histogram'),macd.map((value,i)=>value-signal[i]))
})

test('Keltner basis, both range choices and channel width use the same first-sample EMA',async()=>{
  const model=await run('[b,u,l]=ta.kc(close,3,2)\n[hb,hu,hl]=ta.kc(series=close,length=3,mult=2,useTrueRange=false)\nplot(b,"Basis")\nplot(u,"Upper")\nplot(l,"Lower")\nplot(hu,"HL upper")\nplot(hl,"HL lower")\nplot(ta.kcw(close,3,2),"Width")\nplot(ta.kcw(close,3,2,false),"HL width")')
  const basis=ema(bars.map(bar=>bar.close),3),range=ema(bars.map((bar,i)=>i?Math.max(bar.high-bar.low,Math.abs(bar.high-bars[i-1].close),Math.abs(bar.low-bars[i-1].close)):NaN),3)
  near(values(model,'Basis'),basis);near(values(model,'Upper'),basis.map((value,i)=>value+range[i]*2));near(values(model,'Lower'),basis.map((value,i)=>value-range[i]*2))
  near(values(model,'HL upper'),basis.map(value=>value+4));near(values(model,'HL lower'),basis.map(value=>value-4))
  near(values(model,'Width'),basis.map((value,i)=>range[i]*4/value));near(values(model,'HL width'),basis.map(value=>8/value))
})

test('TSI uses two independent stages of EMA with its original ratio scale',async()=>{
  const source=[10,13,11,18,14,15,11,16],data=source.map((close,index)=>({...bars[index],close,open:close,high:close+1,low:close-1}))
  const model=await run('plot(ta.tsi(source=close,short_length=2,long_length=3),"TSI")',data)
  const change=source.map((value,i)=>i?value-source[i-1]:NaN),numerator=ema(ema(change,3),2),denominator=ema(ema(change.map(Math.abs),3),2)
  near(values(model,'TSI'),numerator.map((value,i)=>value/denominator[i]))
})

test('Bollinger width keeps the official percentage scale and SMA warm-up',async()=>{
  const model=await run('plot(ta.bbw(close,3,2),"BBW")'),expected=bars.map((bar,i)=>{
    if(i<2)return NaN
    const samples=bars.slice(i-2,i+1).map(bar=>bar.close),mean=samples.reduce((a,b)=>a+b,0)/3
    return 400*Math.sqrt(samples.reduce((sum,value)=>sum+(value-mean)**2,0)/3)/mean
  })
  near(values(model,'BBW'),expected)
})

test('TA calls can mix positional and canonical named arguments without losing their scoped IDs',async()=>{
  const model=await run('plot(ta.ema(close,length=3),"Mixed EMA")\n[m,s,h]=ta.macd(close,fastlen=3,slowlen=5,siglen=2)\nplot(m,"Mixed MACD")\nplot(ta.kcw(close,3,mult=2,useTrueRange=false),"Mixed width")')
  const source=bars.map(bar=>bar.close),basis=ema(source,3),slow=ema(source,5)
  near(values(model,'Mixed EMA'),basis);near(values(model,'Mixed MACD'),basis.map((value,i)=>value-slow[i]));near(values(model,'Mixed width'),basis.map(value=>8/value))
})

test('every supported TA function agrees for positional, reordered named and mixed expression arguments',async()=>{
  const source='close*2',length='3',condition='bar_index%3==1'
  const cases=[
    ['alma',{series:source,length,offset:'.85',sigma:'6',floor:'true'}],['atr',{length}],['barssince',{condition}],
    ['bb',{series:source,length,mult:'2'},3],['bbw',{series:source,length,mult:'2'}],['cci',{source,length}],
    ['change',{source,length}],['cmo',{series:source,length}],['cog',{source,length}],
    ['correlation',{source1:source,source2:'high-low+bar_index',length}],
    ...['cross','crossover','crossunder'].map(name=>[name,{source1:source,source2:'28'},0,true]),
    ['cum',{source}],['dev',{source,length}],['dmi',{diLength:length,adxSmoothing:'2'},3],['ema',{source,length}],
    ['falling',{source,length},0,true],...['highest','highestbars','hma','lowest','lowestbars'].map(name=>[name,{source,length}]),
    ['kc',{series:source,length,mult:'2',useTrueRange:'false'},3],['kcw',{series:source,length,mult:'2',useTrueRange:'false'}],
    ['linreg',{source,length,offset:'1'}],['macd',{source,fastlen:'2',slowlen:'4',siglen:'2'},3],
    ['max',{source}],['median',{source,length}],['mfi',{series:source,length}],['min',{source}],['mode',{source,length}],['mom',{source,length}],
    ['percentile_linear_interpolation',{source,length,percentage:'35'}],['percentile_nearest_rank',{source,length,percentage:'35'}],['percentrank',{source,length}],
    ...['pivothigh','pivotlow'].map(name=>[name,{source,leftbars:'1',rightbars:'1'}]),
    ['range',{source,length}],['rising',{source,length},0,true],['rma',{source,length}],['roc',{source,length}],['rsi',{source,length}],
    ['rci',{source,length}],['pivot_point_levels',{type:'"Traditional"',anchor:condition,developing:'false'},-11],
    ['sar',{start:'.02',inc:'.02',max:'.2'}],['sma',{source,length}],['stdev',{source,length,biased:'false'}],
    ['stoch',{source:'close',high:'high',low:'low',length}],['supertrend',{factor:'2',atrPeriod:length},2],['swma',{source}],
    ['tr',{handle_na:'false'}],['tsi',{source,short_length:'2',long_length:'4'}],
    ['valuewhen',{condition,source,occurrence:'1'}],['variance',{source,length,biased:'false'}],
    ['vwap',{source,anchor:condition,stdev_mult:'2'},3],['vwma',{source,length}],['wma',{source,length}],['wpr',{length}],
  ]
  assert.deepEqual(cases.map(item=>'ta.'+item[0]).sort(),Object.keys(PINE_TA_SIGNATURES).sort())
  const data=[10,13,11,18,14,15,11,16,13,18,12,15].map((close,index)=>({...bars[0],time:start+index*step,open:close-.5,high:close+1,low:close-2,close,volume:1+index%4}))
  for(const [name,args,tuple,bool] of cases){
    const fields=Object.entries(args),calls=[fields.map(([,v])=>v),[...fields].reverse().map(([k,v])=>k+'='+v),fields.map(([k,v],i)=>i?k+'='+v:v)]
    const lines=calls.flatMap((parameters,index)=>{
      const call='ta.'+name+'('+parameters.join(',')+')'
      if(tuple<0)return ['v'+index+'='+call,...Array.from({length:-tuple},(_,column)=>'plot(array.get(v'+index+','+column+'),"'+index+':'+column+'")')]
      if(tuple){const variables=Array.from({length:tuple},(_,column)=>'v'+index+'_'+column);return ['['+variables.join(',')+']='+call,...variables.map((variable,column)=>'plot('+variable+',"'+index+':'+column+'")')]}
      return ['plot('+(bool?'('+call+'?1:0)':call)+',"'+index+':0")']
    })
    const model=await run(lines.join('\n'),data)
    for(let column=0;column<Math.abs(tuple||1);column++){
      const expected=values(model,'0:'+column)
      assert.ok(expected.some(Number.isFinite),name+': no finite result in positional reference')
      try{near(values(model,'1:'+column),expected);near(values(model,'2:'+column),expected)}catch(error){throw Error(name+': '+error.message,{cause:error})}
    }
  }
})

test('optional and implicit-source overloads keep their documented defaults and independent histories',async()=>{
  const calls=[
    ['highest','3','length=3','ta.highest(high,3)'],['lowest','3','length=3','ta.lowest(low,3)'],
    ['highestbars','3','length=3','ta.highestbars(high,3)'],['lowestbars','3','length=3','ta.lowestbars(low,3)'],
    ['pivothigh','1,1','rightbars=1,leftbars=1','ta.pivothigh(high,1,1)'],['pivotlow','1,1','rightbars=1,leftbars=1','ta.pivotlow(low,1,1)'],
    ['change','close*2','source=close*2','ta.change(close*2,1)'],['alma','close*2,3,.85,6','sigma=6,offset=.85,length=3,series=close*2','ta.alma(close*2,3,.85,6,false)'],
    ['stdev','close*2,3','length=3,source=close*2','ta.stdev(close*2,3,true)'],['variance','close*2,3','length=3,source=close*2','ta.variance(close*2,3,true)'],
    ['vwap','close*2','source=close*2','ta.vwap(close*2)'],['vwap','close*2,bar_index%3==0','anchor=bar_index%3==0,source=close*2','ta.vwap(close*2,bar_index%3==0)'],
  ]
  const data=[10,13,11,18,14,15,11,16].map((close,index)=>({...bars[index],open:close,high:close+1,low:close-1,close}))
  for(const [name,positional,named,expected] of calls){
    const model=await run('plot(ta.'+name+'('+positional+'),"P")\nplot(ta.'+name+'('+named+'),"N")\nplot('+expected+',"E")',data)
    try{near(values(model,'P'),values(model,'E'));near(values(model,'N'),values(model,'E'))}catch(error){throw Error(name+': '+error.message,{cause:error})}
  }
})

test('anchored VWAP waits for its first anchor, applies volume weights, resets and returns deviation bands',async()=>{
  const data=[10,20,30,40,50].map((close,index)=>({...bars[index],open:close,high:close+2,low:close-1,close,volume:[1,1,3,1,2][index]}))
  const model=await run('anchor=bar_index==1 or bar_index==4\n[v,u,l]=ta.vwap(stdev_mult=2,anchor=anchor,source=close)\nplot(v,"Basis")\nplot(u,"Upper")\nplot(l,"Lower")\nplot(ta.vwap,"Daily")\nplot(ta.tr,"Bare TR")\nplot(ta.tr(handle_na=true),"Handled TR")',data)
  const mean=[NaN,20,27.5,30,50],deviation=[NaN,0,Math.sqrt(18.75),Math.sqrt(40),0]
  near(values(model,'Basis'),mean);near(values(model,'Upper'),mean.map((value,i)=>value+deviation[i]*2));near(values(model,'Lower'),mean.map((value,i)=>value-deviation[i]*2))
  near(values(model,'Daily'),[10+1/3,15+1/3,24+1/3,27,197/6])
  near(values(model,'Bare TR'),[NaN,12,12,12,12]);near(values(model,'Handled TR'),[3,12,12,12,12])
})

test('ALMA floor and unbiased variance have numerical effect; variance and deviation skip na samples',async()=>{
  const model=await run('src=bar_index==1 or bar_index==4?na:close\nplot(ta.variance(source=src,length=3,biased=false),"Variance")\nplot(ta.stdev(source=src,length=3,biased=false),"Deviation")\nplot(ta.alma(series=close,length=3,offset=.85,sigma=6,floor=true),"Floored")\nplot(ta.alma(close,3,.85,6),"Continuous")')
  const expected=[NaN,NaN,NaN,700/3,700/3,700/3,700/3,100]
  near(values(model,'Variance'),expected);near(values(model,'Deviation'),expected.map(Math.sqrt))
  near(values(model,'Floored'),bars.map((bar,index)=>index<2?NaN:bar.close-10))
  assert.ok(Math.abs(values(model,'Continuous').at(-1)-values(model,'Floored').at(-1))>1)
})

test('history-dependent TA expressions work inside conditions and invalid keywords fail clearly',async()=>{
  const data=[10,13,11,18,14,15,11,16].map((close,index)=>({...bars[index],close,high:close+1,low:close-1}))
  const model=await run('plot(ta.crossover(close*2,28)?1:0,"Above")\nplot(ta.crossunder(source1=close*2,source2=28)?1:0,"Below")\nplot(ta.correlation(source1=close*2,source2=close*-3,length=3),"Correlation")',data)
  near(values(model,'Above'),[0,0,0,1,0,1,0,1]);near(values(model,'Below'),[0,0,0,0,0,0,1,0])
  near(values(model,'Correlation'),[NaN,NaN,-1,-1,-1,-1,-1,-1])
  for(const call of ['ta.sma(source=close)','ta.sma(close,source=high,length=3)','ta.sma(source=close,period=3)'])await assert.rejects(run('plot('+call+')'),/invalid, missing or duplicate arguments/)
})

test('named expression histories remain independent across repeated user-function calls',async()=>{
  const model=await run('f(float value)=>ta.sma(source=value*2,length=2)\nplot(f(close),"First")\nplot(f(close*10),"Second")')
  const expected=bars.map((bar,index)=>index?bar.close+bars[index-1].close:NaN)
  near(values(model,'First'),expected);near(values(model,'Second'),expected.map(value=>value*10))
})

test('bare TA variables can be used as historical sources in other TA calls',async()=>{
  const model=await run('plot(ta.sma(ta.tr,2),"Range")\nplot(ta.sma(source=ta.tr,length=2),"Named range")\nplot(ta.sma(ta.vwap,2),"VWAP average")')
  near(values(model,'Range'),[NaN,NaN,11,11,11,11,11,11]);near(values(model,'Named range'),values(model,'Range'))
  near(values(model,'VWAP average'),[NaN,12.5,17.5,22.5,27.5,32.5,37.5,42.5])
})

test('live EMA and derived values replace the current bar rather than compound successive ticks',async t=>{
  const minute=Math.floor(Date.now()/step)*step;let clock=minute+30000
  t.mock.method(Date,'now',()=>clock)
  const data=bars.slice(0,3).map((bar,index)=>({...bar,time:minute-(2-index)*step}))
  const liveExtra='\nfixedLevels=ta.pivot_point_levels("Traditional",bar_index%2==0)\ndevelopingLevels=ta.pivot_point_levels("Traditional",bar_index%2==0,true)\nplot(array.get(fixedLevels,0),"Fixed pivot")\nplot(array.get(developingLevels,0),"Developing pivot")'
  const prepared=await engine.prepare('//@version=6\nindicator("Live TA")\nplot(ta.ema(close,3),"EMA")\n[m,s,h]=ta.macd(close,3,5,2)\nplot(m,"MACD")\nplot(ta.sma(source=close*2,length=2),"Named SMA")\nplot(ta.crossover(source1=close*2,source2=70)?1:0,"Crossing")\n[v,u,l]=ta.vwap(source=close,anchor=bar_index==1,stdev_mult=2)\nplot(v,"VWAP")\nplot(ta.variance(source=close*2,length=2,biased=false),"Variance")\nfloat conditional=na\nif close>45\n    conditional:=ta.crossover(source1=close*2,source2=70)?1:0\nplot(conditional,"Conditional crossing")' + liveExtra,'live-ta')
  let session,deliver,fail,timer
  const next=()=>new Promise((resolve,reject)=>{deliver=resolve;fail=reject;timer=setTimeout(()=>reject(Error('Live TA did not update')),6000)})
  const receive=async pending=>{try{return await pending}finally{clearTimeout(timer)}}
  let pending=next()
  try{
    session=engine.execute({prepared,bars:data,getBars:()=>data,market:{symbol:'TEST',timeframe:'1',symbolInfo},mode:'live'},{onModel:model=>deliver(model),onError:error=>fail(error)})
    let model=await receive(pending);assert.equal(values(model,'EMA').at(-1),22.5)
    for(const close of [50,40]){
      await new Promise(resolve=>setTimeout(resolve,10));pending=next();data[2]={...data[2],close,high:close+1,low:close-1};session.notifyBars();model=await receive(pending)
      near(values(model,'EMA'),ema(data.map(bar=>bar.close),3))
      const fast=ema(data.map(bar=>bar.close),3),slow=ema(data.map(bar=>bar.close),5);near(values(model,'MACD'),fast.map((value,i)=>value-slow[i]))
      near(values(model,'Named SMA'),[NaN,30,20+close]);near(values(model,'Crossing'),[0,0,1]);near(values(model,'VWAP'),[NaN,20,(20+close)/2]);near(values(model,'Variance'),[NaN,200,2*(close-20)**2])
      near(values(model,'Conditional crossing'),[NaN,NaN,close>45?0:NaN])
      near(values(model,'Fixed pivot'),[NaN,NaN,50/3]);near(values(model,'Developing pivot'),[10,50/3,close])
    }
    await new Promise(resolve=>setTimeout(resolve,10));clock+=step;pending=next();data.push({...data[2],time:minute+step,close:60,high:61,low:59});session.notifyBars();model=await receive(pending)
    assert.equal(values(model,'EMA').at(-1),43.75)
    assert.equal(values(model,'Named SMA').at(-1),100);assert.equal(values(model,'Crossing').at(-1),0);assert.equal(values(model,'VWAP').at(-1),40);assert.equal(values(model,'Variance').at(-1),800)
    assert.equal(values(model,'Conditional crossing').at(-1),0)
    assert.ok(Math.abs(values(model,'Fixed pivot').at(-1)-50/3)<1e-8);assert.ok(Math.abs(values(model,'Developing pivot').at(-1)-160/3)<1e-8)
  }finally{clearTimeout(timer);session?.stop()}
})
