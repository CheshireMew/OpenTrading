export interface TradeStatistics {
  trades:number;wins:number;losses:number;even:number;net_profit:number;gross_profit:number;gross_loss:number;commission:number
  largest_win:number|null;largest_loss:number|null;average_trade:number|null;average_win:number|null;average_loss:number|null
  profit_factor:number|null;payoff_ratio:number|null;win_rate:number|null;average_bars:number|null;average_duration_ms:number|null
  max_win_streak:number;max_loss_streak:number
}
export interface StrategyAnalysis {
  version:1;currency:string;time_zone:string;all:TradeStatistics;long:TradeStatistics;short:TradeStatistics
  monthly:{month:string;trades:number;net_profit:number;start_equity:number|null;end_equity:number|null;return_percent:number|null;buy_hold_equity:number|null;drawdown_percent:number|null}[]
  distribution:{from:number;to:number;count:number}[]
  entry_hours:({hour:number}&TradeStatistics)[];entry_weekdays:({weekday:number}&TradeStatistics)[]
  equity_drawdown:{amount:number;percent:number;time:number|null;longest_underwater_ms:number;open:boolean};risk_months:number
}
export function createStrategyAnalysis(options?:{initialCapital?:number;currency?:string;timeZone?:string}):{addTrade:(trade:Record<string,any>)=>void;addEquity:(row:Record<string,any>)=>void;finish:()=>StrategyAnalysis}
export function analyzeStrategy(options?:{initialCapital?:number;currency?:string;timeZone?:string;trades?:Record<string,any>[];equity?:Record<string,any>[]}):StrategyAnalysis
export function isStrategyAnalysis(value:unknown):value is StrategyAnalysis
