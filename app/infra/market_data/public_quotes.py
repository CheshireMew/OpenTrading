"""One-minute USD bid quotes, kept separate from exchange trades and cash indices."""
from __future__ import annotations

import csv
from datetime import datetime, timezone
import io
import lzma
import re
import struct
from urllib.parse import urljoin, urlsplit
import zipfile

from app.infra.market_data.exchange import MarketDataError
from app.infra.market_data.public_history import DAY, MINUTE, candle, select_rows

INSTRUMENTS = {"XAUUSD": "XAUUSD", "NSXUSD": "USATECHIDXUSD"}
# The existing HistData series uses fixed EST, including in summer.
EST = 5 * 60 * MINUTE
RECORD = struct.Struct(">5If")


def _archive(client, symbol, year, month):
    url = f"https://www.histdata.com/download-free-forex-data/?/ascii/1-minute-bar-quotes/{symbol.lower()}/{year}"
    if month:
        url += f"/{month}"
    page = client.request("histdata", url)
    form = re.search(r"""<form\b(?=[^>]*\bid=["']file_down["'])[^>]*>.*?</form>""", page.text, re.S)
    if not form:
        raise MarketDataError("HistData 未提供该时段的公开下载表单")
    params = {}
    for tag in re.findall(r"<input\b[^>]+>", form.group()):
        attrs = dict(re.findall(r"""(\w+)=["']([^"']*)["']""", tag))
        if "name" in attrs and "value" in attrs:
            params[attrs["name"]] = attrs["value"]
    action = re.search(r"""\baction=["']([^"']+)""", form.group())
    if not action or params.get("fxpair") != symbol or params.get("timeframe") != "M1":
        raise MarketDataError("HistData 品种或周期不匹配")
    target = urljoin(url, action[1])
    if urlsplit(target).netloc != "www.histdata.com" or not target.startswith("https://"):
        raise MarketDataError("HistData 下载地址异常")
    return client.request("histdata", target, data=params, headers={"Referer": url}).content


def histdata(client, symbol, start, end):
    """Request only the selected period. Conflicting duplicate quotes remain gaps."""
    period = datetime.fromtimestamp((start - EST)/1000, timezone.utc)
    month = period.month if period.year == datetime.now(timezone.utc).year else None
    # Historical files contain a full year. Reuse the same bytes across monthly database batches.
    key = symbol, period.year, month
    if client.histdata_archive is None or client.histdata_archive[0] != key:
        client.histdata_archive = key, _archive(client, *key)
    payload = client.histdata_archive[1]
    first = datetime.fromtimestamp((start-EST)/1000, timezone.utc).strftime("%Y%m%d %H%M%S")
    last = datetime.fromtimestamp((end-EST)/1000, timezone.utc).strftime("%Y%m%d %H%M%S")
    seen = {}
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        entries = [i for i in archive.infolist() if i.filename.lower().endswith(".csv")]
        if not entries or sum(i.file_size for i in entries) > 256 * 1024**2:
            raise MarketDataError("HistData 压缩档案无效")
        for item in entries:
            if f"_{symbol}_M1_{period.year}" not in item.filename.upper():
                raise MarketDataError("HistData 文件名与请求不符")
            with archive.open(item) as file:
                for stamp, o, h, low, c, _ in csv.reader(io.TextIOWrapper(file, encoding="ascii"), delimiter=";"):
                    if first <= stamp < last:
                        dt = datetime.strptime(stamp, "%Y%m%d %H%M%S").replace(tzinfo=timezone.utc)
                        t = int(dt.timestamp()*1000) + EST
                        row = candle(t, o, h, low, c, 0)
                        seen[t] = row if seen.get(t, row) == row else None
    return select_rows((r for r in seen.values() if r), start, end, MINUTE)


def dukascopy(client, symbol, midnight):
    date = datetime.fromtimestamp(midnight/1000, timezone.utc)
    url = (f"http://datafeed.dukascopy.com/datafeed/{INSTRUMENTS[symbol]}/"
           f"{date.year}/{date.month-1:02d}/{date.day:02d}/BID_candles_min_1.bi5")
    payload = client.request("dukascopy", url).content
    if not payload:
        return []
    decoder = lzma.LZMADecompressor()
    raw = decoder.decompress(payload, max_length=1440*RECORD.size+1)
    if not decoder.eof or not raw or len(raw) % RECORD.size or len(raw) > 1440*RECORD.size:
        raise MarketDataError("Dukascopy 分钟档案长度异常")
    rows = []
    for seconds, o, c, low, h, activity in RECORD.iter_unpack(raw):
        if seconds >= 86400 or seconds % 60:
            raise MarketDataError("Dukascopy 日内时间戳无效")
        if activity > 0:
            rows.append(candle(midnight+seconds*1000, o/1000, h/1000, low/1000, c/1000, 0))
    return select_rows(rows, midnight, midnight+DAY, MINUTE)
