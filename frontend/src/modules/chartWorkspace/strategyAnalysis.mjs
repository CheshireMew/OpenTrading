// Derived from the persisted broker ledger and close-of-bar equity, never fills
// reconstructed from chart prices. Trade.profit already includes commission.
export function createStrategyAnalysis({initialCapital, currency = '', timeZone = 'Etc/UTC'} = {}) {
  let clock
  try { clock = new Intl.DateTimeFormat('en-CA', {timeZone,year:'numeric',month:'2-digit',weekday:'short',hour:'2-digit',hourCycle:'h23'}) }
  catch { timeZone='Etc/UTC';clock=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',weekday:'short',hour:'2-digit',hourCycle:'h23'}) }
  const parts=time=>Object.fromEntries(clock.formatToParts(new Date(time)).map(p=>[p.type,p.value]))
  const finite=value=>typeof value==='number'&&Number.isFinite(value)
  const empty=()=>({trades:0,wins:0,losses:0,even:0,net_profit:0,gross_profit:0,gross_loss:0,commission:0,largest_win:null,largest_loss:null,
    average_trade:null,average_win:null,average_loss:null,profit_factor:null,payoff_ratio:null,win_rate:null,average_bars:null,average_duration_ms:null,
    max_win_streak:0,max_loss_streak:0,holding_bars:0,holding_samples:0,duration_ms:0,duration_samples:0,win_streak:0,loss_streak:0})
  const all=empty(),long=empty(),short=empty(),months=new Map(),riskMonths=new Set(),hours=Array.from({length:24},empty),weekdays=Array.from({length:7},empty),profits=[]
  let peak=finite(initialCapital)?initialCapital:null,previous=peak,maxDrawdown=0,maxDrawdownPercent=0,worstTime=null,underwaterStart=null,longestUnderwater=0,lastTime=null
  const monthOf=time=>{const p=parts(time),key=`${p.year}-${p.month}`;if(!months.has(key))months.set(key,{month:key,trades:0,net_profit:0,start_equity:previous,end_equity:null,return_percent:null,buy_hold_equity:null,drawdown_percent:null});return months.get(key)}
  function addTo(stats,trade) {
    const profit=trade.profit
    stats.trades++;stats.net_profit+=profit;stats.commission+=finite(trade.commission)?trade.commission:0
    if(profit>0){stats.wins++;stats.gross_profit+=profit;stats.largest_win=Math.max(stats.largest_win??profit,profit);stats.win_streak++;stats.loss_streak=0}
    else if(profit<0){stats.losses++;stats.gross_loss+=profit;stats.largest_loss=Math.min(stats.largest_loss??profit,profit);stats.loss_streak++;stats.win_streak=0}
    else{stats.even++;stats.win_streak=0;stats.loss_streak=0}
    stats.max_win_streak=Math.max(stats.max_win_streak,stats.win_streak);stats.max_loss_streak=Math.max(stats.max_loss_streak,stats.loss_streak)
    if(finite(trade.entry_bar_index)&&finite(trade.exit_bar_index)&&trade.exit_bar_index>=trade.entry_bar_index){stats.holding_bars+=trade.exit_bar_index-trade.entry_bar_index;stats.holding_samples++}
    if(finite(trade.entry_time)&&finite(trade.exit_time)&&trade.exit_time>=trade.entry_time){stats.duration_ms+=trade.exit_time-trade.entry_time;stats.duration_samples++}
  }
  function addTrade(trade) {
    if(!finite(trade.profit))return
    addTo(all,trade);if(trade.size>0)addTo(long,trade);else if(trade.size<0)addTo(short,trade)
    profits.push(trade.profit)
    if(finite(trade.exit_time)){const month=monthOf(trade.exit_time);month.trades++;month.net_profit+=trade.profit}
    if(finite(trade.entry_time)){const p=parts(trade.entry_time),hour=Number(p.hour),day=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday);if(hours[hour])addTo(hours[hour],trade);if(weekdays[day])addTo(weekdays[day],trade)}
  }
  function addEquity(row) {
    if(!finite(row.time)||!finite(row.equity))return
    riskMonths.add(new Date(row.time).toISOString().slice(0,7))
    const month=monthOf(row.time)
    if(month.end_equity===null)month.start_equity=previous
    month.end_equity=row.equity
    if(finite(row.buy_hold_equity))month.buy_hold_equity=row.buy_hold_equity
    peak=peak===null?row.equity:Math.max(peak,row.equity)
    const amount=Math.max(0,peak-row.equity),percent=peak>0?amount/peak*100:null
    if(amount>maxDrawdown){maxDrawdown=amount;worstTime=row.time}
    if(percent!==null)maxDrawdownPercent=Math.max(maxDrawdownPercent,percent)
    month.drawdown_percent=percent===null?month.drawdown_percent:Math.max(month.drawdown_percent??0,percent)
    if(amount>0){underwaterStart??=lastTime??row.time;longestUnderwater=Math.max(longestUnderwater,row.time-underwaterStart)}else underwaterStart=null
    previous=row.equity;lastTime=row.time
  }
  const finishStats=stats=>{
    const {holding_bars,holding_samples,duration_ms,duration_samples,win_streak,loss_streak,...result}=stats
    return {...result,average_trade:stats.trades?stats.net_profit/stats.trades:null,average_win:stats.wins?stats.gross_profit/stats.wins:null,
      average_loss:stats.losses?stats.gross_loss/stats.losses:null,profit_factor:stats.gross_loss<0?stats.gross_profit/-stats.gross_loss:null,
      payoff_ratio:stats.wins&&stats.losses?(stats.gross_profit/stats.wins)/(-stats.gross_loss/stats.losses):null,
      win_rate:stats.trades?stats.wins/stats.trades*100:null,average_bars:holding_samples?holding_bars/holding_samples:null,average_duration_ms:duration_samples?duration_ms/duration_samples:null}
  }
  function finish() {
    let distribution=[]
    if(profits.length){
      let min=Infinity,max=-Infinity;for(const p of profits){min=Math.min(min,p);max=Math.max(max,p)}
      const count=min===max?1:Math.min(20,Math.max(2,Math.ceil(Math.sqrt(profits.length)))),width=(max-min)/count
      distribution=Array.from({length:count},(_,i)=>({from:min+i*width,to:i===count-1?max:min+(i+1)*width,count:0}))
      for(const profit of profits)distribution[width?Math.min(count-1,Math.floor((profit-min)/width)):0].count++
    }
    const monthly=[...months.values()].sort((a,b)=>a.month.localeCompare(b.month))
    for(const month of monthly)month.return_percent=month.start_equity>0&&month.end_equity!==null?(month.end_equity/month.start_equity-1)*100:null
    return {version:1,currency,time_zone:timeZone,all:finishStats(all),long:finishStats(long),short:finishStats(short),monthly,distribution,
      entry_hours:hours.map((s,hour)=>({hour,...finishStats(s)})),entry_weekdays:weekdays.map((s,weekday)=>({weekday,...finishStats(s)})),
      equity_drawdown:{amount:maxDrawdown,percent:maxDrawdownPercent,time:worstTime,longest_underwater_ms:longestUnderwater,open:underwaterStart!==null},
      risk_months:riskMonths.size}
  }
  return {addTrade,addEquity,finish}
}

export function analyzeStrategy({trades=[],equity=[],...options}={}) {
  const analysis=createStrategyAnalysis(options)
  for(const row of equity)analysis.addEquity(row)
  for(const trade of trades)analysis.addTrade(trade)
  return analysis.finish()
}

export function isStrategyAnalysis(value) {
  return !!value&&value.version===1&&typeof value.currency==='string'&&typeof value.time_zone==='string'&&
    ['all','long','short'].every(key=>typeof value[key]?.trades==='number')&&
    ['monthly','distribution','entry_hours','entry_weekdays'].every(key=>Array.isArray(value[key]))&&
    value.entry_weekdays.length===7&&!!value.equity_drawdown
}
