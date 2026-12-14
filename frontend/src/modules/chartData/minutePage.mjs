export function minuteBars(page, symbol, start, end) {
  if (page?.symbol?.id !== symbol || !Array.isArray(page.rows)) throw Error('分钟行情品种或格式不匹配')
  let previous = start - 60000
  return page.rows.map(row => {
    if (!Array.isArray(row) || row.length !== 6 || !row.every(Number.isFinite))
      throw Error('分钟行情数据无效')
    const [time, open, high, low, close, volume] = row
    if (time % 60000 || time <= previous || time >= end || low <= 0 || low > Math.min(open, close)
        || high < Math.max(open, close) || volume < 0) throw Error('分钟行情时间或价格无效')
    previous = time
    return {time, open, high, low, close, volume, closeTime: time + 60000, closed: true}
  })
}
