import i18n from '@/i18n'

const zh = {
  title:'合约数据', close:'关闭', refresh:'刷新', view:'查看', validDate:'请选择有效的截至时间', loading:'正在读取与补齐历史…', retry:'重试', failed:'数据加载失败，请重试',
  window:'观察窗口', hour:'1 小时', fourHours:'4 小时', day:'24 小时', week:'7 天', asOf:'截至时间', live:'最新',
  sources:'来源与数据库覆盖', source:'数据', status:'状态', requested:'本次记录', stored:'数据库起止时间',
  saved:'已入库', partial:'有缺失', unavailable:'暂无数据', collecting:'持续保存', pending:'等待后台采集',
  collectionFailed:'后台采集失败', lastSaved:'最近采集', unsupported:'当前品种暂不提供这些 Binance 合约数据',
  replay:'历史回放期间不读取当前合约数据', baseline:'历史分位', samples:'样本数', change:'窗口变化',
  perp_price:'合约价格', spot_price:'现货价格', oi:'未平仓量', oi_notional:'未平仓名义金额',
  spot_volume:'现货成交额', perp_volume:'合约成交额', spot_delta:'现货主动买卖差额', perp_delta:'合约主动买卖差额',
  spot_buy:'现货主动买入', spot_sell:'现货主动卖出', perp_buy:'合约主动买入', perp_sell:'合约主动卖出',
  premium_pct:'永续溢价指数', basis_pct:'永续／现货价差', index_basis_pct:'永续／指数价差', official_basis_pct:'官方基差',
  funding_pct:'最近结算资金费率', global_ratio:'账户多空比', top_accounts:'大户账户多空比',
  top_positions:'大户持仓多空比', taker_ratio:'合约主动买卖量比（官方）', perp_taker_ratio:'合约主动买卖量比（计算）', spot_cvd:'现货 CVD', perp_cvd:'合约 CVD',
  prices:'价格', volumes:'成交额', delta:'主动买卖差额', cvd:'CVD · 窗口起点归零', funding:'结算资金费率',
  ratios:'多空比', taker:'主动买卖量比', oiPercentile:'OI 增幅分位（近 29 天）', hourly:'1 小时数据',
  spot:'现货 K 线', perp:'合约 K 线', premium:'溢价指数 K 线', index:'指数 K 线', basis:'官方基差',
  archive:'Binance 官方 REST / 历史归档', localTime:'本地时间', empty:'所选时段暂无数据',
} as const
const en: Record<keyof typeof zh,string> = {
  title:'Derivatives', close:'Close', refresh:'Refresh', view:'View', validDate:'Choose a valid date and time', loading:'Loading and recovering history…', retry:'Retry', failed:'Data could not be loaded. Please retry.',
  window:'Window', hour:'1 hour', fourHours:'4 hours', day:'24 hours', week:'7 days', asOf:'As of', live:'Latest',
  sources:'Sources and database coverage', source:'Data', status:'Status', requested:'Loaded records', stored:'Database time range',
  saved:'Saved', partial:'Gaps', unavailable:'Unavailable', collecting:'Saving continuously', pending:'Awaiting collector',
  collectionFailed:'Collection failed', lastSaved:'Last collection', unsupported:'This instrument has no matching Binance derivatives data',
  replay:'Current derivatives data is disabled during replay', baseline:'Historical percentile', samples:'Samples', change:'Window change',
  perp_price:'Perpetual price', spot_price:'Spot price', oi:'Open interest', oi_notional:'Open interest notional',
  spot_volume:'Spot volume', perp_volume:'Perpetual volume', spot_delta:'Spot taker delta', perp_delta:'Perpetual taker delta',
  spot_buy:'Spot taker buy', spot_sell:'Spot taker sell', perp_buy:'Perpetual taker buy', perp_sell:'Perpetual taker sell',
  premium_pct:'Perpetual premium index', basis_pct:'Perpetual / spot spread', index_basis_pct:'Perpetual / index spread', official_basis_pct:'Reported basis',
  funding_pct:'Last settled funding', global_ratio:'Account long/short ratio', top_accounts:'Top account long/short ratio',
  top_positions:'Top position long/short ratio', taker_ratio:'Reported taker ratio', perp_taker_ratio:'Calculated taker ratio', spot_cvd:'Spot CVD', perp_cvd:'Perpetual CVD',
  prices:'Prices', volumes:'Volume', delta:'Taker delta', cvd:'CVD · zero at window start', funding:'Settled funding rates',
  ratios:'Long/short ratios', taker:'Taker buy/sell ratio', oiPercentile:'OI growth percentile (29 days)', hourly:'Hourly data',
  spot:'Spot candles', perp:'Perpetual candles', premium:'Premium index candles', index:'Index candles', basis:'Reported basis',
  archive:'Binance public REST / historical archives', localTime:'Local time', empty:'No data in this window',
}
export type DerivativesTextKey = keyof typeof zh
export function dt(key: string) { return (i18n.global.locale.value.startsWith('zh') ? zh : en)[key as DerivativesTextKey] ?? key }
