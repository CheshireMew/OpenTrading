"""Transport for signed, read-only account requests."""
from __future__ import annotations

import hashlib
import hmac
import json
import time
import urllib.error
import urllib.parse
import urllib.request


class AccountReadError(RuntimeError):
    def __init__(self, code=None):
        super().__init__("Binance account read failed")
        self.code = code


def account_get(url: str, params: dict, credentials: dict | None, clock_offset: int):
    query, headers = dict(params), {"Accept": "application/json", "User-Agent": "OpenTrading/2"}
    if credentials is not None:
        query.update(timestamp=int(time.time()*1000)+clock_offset, recvWindow=10000)
        headers["X-MBX-APIKEY"] = credentials["apiKey"]
    encoded = urllib.parse.urlencode(query)
    if credentials is not None:
        encoded += "&signature=" + hmac.new(credentials["apiSecret"].encode(), encoded.encode(), hashlib.sha256).hexdigest()
    request = urllib.request.Request(url + ("?" + encoded if encoded else ""), headers=headers, method="GET")
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            result = json.loads(response.read())
    except urllib.error.HTTPError as error:
        try:
            code = json.loads(error.read(131072)).get("code")
        except (OSError, ValueError, AttributeError):
            code = None
        raise AccountReadError(code) from None
    except (OSError, ValueError):
        # Never forward URLs, headers or error bodies from the signed request.
        raise AccountReadError() from None
    if isinstance(result, dict) and isinstance(result.get("code"), int) and result["code"] < 0:
        raise AccountReadError(result["code"])
    return result
