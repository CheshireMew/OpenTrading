"""On-demand public Deribit data. No account or trading methods."""

from datetime import date
import math
import re

from .http import JsonTransport


API = "https://www.deribit.com/api/v2/public/"
RESOLUTIONS = {"1m": "60", "1h": "3600", "1d": "1D"}
_OPTION = re.compile(r"(BTC|ETH)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])")
_MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()


def _result(client: JsonTransport, method, **params):
    reply = client.get_json(API + method, params, {})
    if not isinstance(reply, dict) or reply.get("error") or "result" not in reply:
        error = reply.get("error") if isinstance(reply, dict) else None
        raise RuntimeError(f"Deribit {method} 查询失败，{error or '缺少 result'}")
    return reply["result"]


def dvol(client: JsonTransport, symbol: str, tf: str, start: int, stop: int, now: int):
    if symbol not in {"BTC", "ETH"} or tf not in RESOLUTIONS:
        raise ValueError("DVOL 支持 BTC、ETH，周期为 1m、1h 或 1d")
    step = {"1m": 60000, "1h": 3600000, "1d": 86400000}[tf]
    if start < 0 or stop <= start or stop - start > step * 100_000:
        raise ValueError("DVOL 需要有效的时间范围，每次最多 100000 根，请按时间分段查询")
    method = "get_volatility_index_data"
    cursor = stop - 1
    bars = {}
    while cursor >= start:
        page = _result(
            client,
            method,
            currency=symbol,
            resolution=RESOLUTIONS[tf],
            start_timestamp=str(start),
            end_timestamp=str(cursor),
        )
        if not isinstance(page, dict) or not isinstance(page.get("data"), list):
            raise RuntimeError("Deribit DVOL 返回格式异常")
        for row in page["data"]:
            if not isinstance(row, list) or len(row) != 5 or not isinstance(row[0], int):
                raise RuntimeError("Deribit DVOL 缺少时间或 OHLC")
            stamp, opening, high, low, close = row
            if not start <= stamp < stop:
                continue
            if (
                not all(math.isfinite(v) for v in row[1:])
                or not low <= min(opening, close) <= max(opening, close) <= high
            ):
                raise RuntimeError("Deribit DVOL 数值异常")
            bar = dict(time=stamp, open=opening, high=high, low=low, close=close, closed=stamp + step <= now)
            if stamp in bars and bars[stamp] != bar:
                raise RuntimeError("Deribit DVOL 分页数据冲突")
            bars[stamp] = bar
        # Deribit paginates backwards. Its continuation is the next inclusive end.
        following = page.get("continuation")
        if following is None:
            break
        if not isinstance(following, int) or following >= cursor or not page["data"]:
            raise RuntimeError("Deribit DVOL 分页未推进")
        cursor = following
    return API + method, {"timeframe": tf, "unit": "index_points"}, [bars[t] for t in sorted(bars)]


def _contract(name):
    match = _OPTION.fullmatch(name)
    if not match:
        raise ValueError("请输入 BTC、ETH 或 Deribit 完整期权合约代码")
    base, day, month, year, strike, side = match.groups()
    expiry = date(2000 + int(year), _MONTHS.index(month) + 1, int(day))
    return dict(underlying=base, expiry=expiry.isoformat(), strike=float(strike.replace("d", ".")), side=side)


def options(client: JsonTransport, symbol: str):
    chain = symbol in {"BTC", "ETH"}
    if chain:
        method = "get_book_summary_by_currency"
        quotes = _result(client, method, currency=symbol, kind="option")
    else:
        _contract(symbol)
        method = "ticker"
        quotes = [_result(client, method, instrument_name=symbol)]
    if not isinstance(quotes, list) or not quotes:
        raise RuntimeError("Deribit 未返回期权报价")
    rows = []
    for quote in quotes:
        name = quote["instrument_name"]
        info = _contract(name)
        if (info["underlying"] if chain else name) != symbol:
            raise RuntimeError("Deribit 期权合约与请求不符")
        rows.append({**quote, **info})
    rows.sort(key=lambda r: (r["expiry"], r["strike"], r["side"]))
    return API + method, dict(snapshot=True, ivUnit="percent", openInterestDelayHours=8), rows
