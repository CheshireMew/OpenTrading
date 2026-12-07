<template>
  <div class="strategy-analysis">
    <nav><button v-for="key in ['statistics','monthlyReturns','tradeDistribution','entryTiming']" :key="key" :class="{active:view===key}" @click="view=key">{{ cw(key) }}</button><span>{{ analysis.currency }} · {{ analysis.time_zone }}</span></nav>
    <div class="analysis-scroll" v-if="view==='statistics'"><table><thead><tr><th></th><th>{{ cw('allTrades') }}</th><th>{{ cw('long') }}</th><th>{{ cw('short') }}</th></tr></thead><tbody><tr v-for="metric in statistics" :key="metric.key"><th>{{ cw(metric.label) }}</th><td v-for="side in sides" :key="side" :class="tone(analysis[side][metric.key],metric.key)">{{ value(analysis[side][metric.key],metric.unit) }}</td></tr></tbody></table></div>
    <div class="analysis-scroll" v-else-if="view==='monthlyReturns'"><table><thead><tr><th>{{ cw('month') }}</th><th>{{ cw('equityReturn') }}</th><th>{{ cw('endingEquity') }}</th><th>{{ cw('closedTradeProfit') }}</th><th :title="cw('closeDrawdownHint')">{{ cw('closeEquityDrawdown') }}</th><th>{{ cw('trades') }}</th></tr></thead><tbody><tr v-for="month in analysis.monthly" :key="month.month"><th>{{ month.month }}</th><td :class="tone(month.return_percent,'net_profit')">{{ value(month.return_percent,'percent') }}</td><td>{{ value(month.end_equity) }}</td><td :class="tone(month.net_profit,'net_profit')">{{ value(month.net_profit) }}</td><td>{{ value(month.drawdown_percent,'percent') }}</td><td>{{ month.trades }}</td></tr></tbody></table></div>
    <div v-else-if="view==='tradeDistribution'" class="profit-distribution"><p v-if="!analysis.distribution.length">{{ cw('noClosedTrades') }}</p><div v-for="(bucket,index) in analysis.distribution" :key="index" class="distribution-row"><span>{{ value(bucket.from) }}{{ bucket.from===bucket.to?'':` – ${value(bucket.to)}` }}</span><div><i :style="{width:`${bucket.count/maximum*100}%`}" :class="bucket.to<=0?'negative':'positive'"></i></div><strong>{{ bucket.count }}</strong></div></div>
    <div v-else class="analysis-scroll timing"><table><thead><tr><th>{{ cw('entryHour') }}</th><th>{{ cw('trades') }}</th><th>{{ cw('winRate') }}</th><th>{{ cw('closedTradeProfit') }}</th></tr></thead><tbody><tr v-for="row in analysis.entry_hours.filter(row=>row.trades)" :key="row.hour"><th>{{ String(row.hour).padStart(2,'0') }}:00</th><td>{{ row.trades }}</td><td>{{ value(row.win_rate,'percent') }}</td><td :class="tone(row.net_profit,'net_profit')">{{ value(row.net_profit) }}</td></tr></tbody></table><table><thead><tr><th>{{ cw('entryWeekday') }}</th><th>{{ cw('trades') }}</th><th>{{ cw('winRate') }}</th><th>{{ cw('closedTradeProfit') }}</th></tr></thead><tbody><tr v-for="row in weekdays" :key="row.weekday"><th>{{ cw(`weekday${row.weekday}`) }}</th><td>{{ row.trades }}</td><td>{{ value(row.win_rate,'percent') }}</td><td :class="tone(row.net_profit,'net_profit')">{{ value(row.net_profit) }}</td></tr></tbody></table></div>
  </div>
</template>
<script setup lang="ts">
import {computed,ref} from 'vue'
import { rememberPreferences } from '@/composables/rememberPreferences'
import {cw,formatNumber} from '@/modules/chartWorkspace/locale'
import type {StrategyAnalysis,TradeStatistics} from '@/modules/chartWorkspace/strategyAnalysis.mjs'
const props=defineProps<{analysis:StrategyAnalysis}>()
const view=ref('statistics'),sides=['all','long','short'] as const
rememberPreferences('strategy-analysis', { view }, { view: value => ['statistics', 'monthlyReturns', 'tradeDistribution', 'entryTiming'].includes(value) })
const statistics:{key:keyof TradeStatistics;label:string;unit?:string}[]=[
  {key:'net_profit',label:'closedTradeProfit'},{key:'gross_profit',label:'grossProfit'},{key:'gross_loss',label:'grossLoss'},{key:'commission',label:'commission'},
  {key:'trades',label:'closedTrades'},{key:'wins',label:'winningTrades'},{key:'losses',label:'losingTrades'},{key:'even',label:'evenTrades'},
  {key:'win_rate',label:'winRate',unit:'percent'},{key:'profit_factor',label:'profitFactor'},{key:'payoff_ratio',label:'payoffRatio'},
  {key:'average_trade',label:'averageTrade'},{key:'average_win',label:'averageWin'},{key:'average_loss',label:'averageLoss'},
  {key:'largest_win',label:'largestWin'},{key:'largest_loss',label:'largestLoss'},{key:'max_win_streak',label:'maxWinStreak'},{key:'max_loss_streak',label:'maxLossStreak'},
  {key:'average_bars',label:'averageBars'},{key:'average_duration_ms',label:'averageDuration',unit:'duration'},
]
const maximum=computed(()=>Math.max(1,...props.analysis.distribution.map(bucket=>bucket.count)))
const weekdays=computed(()=>[...props.analysis.entry_weekdays.slice(1),props.analysis.entry_weekdays[0]!])
function value(n:unknown,unit?:string){if(typeof n!=='number'||!Number.isFinite(n))return '—';return unit==='duration'?cw('durationHours',{count:formatNumber(n/3600000)}):`${formatNumber(n)}${unit==='percent'?'%':''}`}
function tone(n:unknown,key:string){return key==='net_profit'&&typeof n==='number'?(n>0?'positive':n<0?'negative':''):''}
</script>
<style scoped>
.strategy-analysis{padding:0 12px 12px}nav{display:flex;gap:16px;align-items:center;border-bottom:1px solid var(--cw-border);padding:8px 0}nav span{margin-left:auto;color:var(--cw-muted)}.active{color:var(--cw-accent)!important}.analysis-scroll{overflow:auto;max-height:360px}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{padding:7px 12px;border-bottom:1px solid var(--cw-border);white-space:nowrap;text-align: left}th:first-child{text-align:left;font-weight:400}thead th{color:var(--cw-muted);font-weight:400;position:sticky;top:0;background:var(--cw-panel)}.positive{color:#22ab94}.negative{color:#f23645}.profit-distribution{padding:12px 0}.distribution-row{display:grid;grid-template-columns:minmax(130px,220px) 1fr 36px;gap:12px;align-items:center;margin:7px 0}.distribution-row>span{text-align: left;font-variant-numeric:tabular-nums}.distribution-row i{display:block;min-width:0;height:12px;background:#22ab94}.distribution-row i.negative{background:#f23645}.distribution-row strong{font-weight:400}.timing{display:flex;align-items:flex-start;gap:24px}.timing table{flex:1}@media(max-width:700px){.timing{display:block}nav{flex-wrap:wrap}nav span{margin-left:0}.distribution-row{grid-template-columns:130px 1fr 30px}}
</style>
