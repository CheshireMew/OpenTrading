"""Public market commands use fixed sources, independent of the API and database."""

import io
import json
import zipfile

import pytest

from app.infra.market_data import public_reports
from app.infra.market_data.http import UrllibJsonTransport
from scripts.ot import __main__ as cli
from scripts.ot.core import Failure


def query(args):
    return cli.execute(*cli.parse(["market", *args.split()]))


def test_dvol_paginates_backward_and_deduplicates_boundary(monkeypatch):
    calls = []

    def page(self, url, params, headers):
        calls.append(params["end_timestamp"])
        stamps, cursor = ([60000, 120000, 180000], 60000) if len(calls) == 1 else ([0, 60000], None)
        return {"result": {"data": [[t, 52, 54, 49, 50] for t in stamps], "continuation": cursor}}

    monkeypatch.setattr(UrllibJsonTransport, "get_json", page)
    data = query("dvol btc --tf 1m --from 0 --to 180000")
    assert calls == ["179999", "60000"]
    assert [r["time"] for r in data["rows"]] == [0, 60000, 120000]
    assert data["symbol"] == "BTC" and data["metadata"]["timeframe"] == "1m"


def test_option_chain_and_single_contract_are_current_only(monkeypatch):
    name = "ETH-7MAR25-2000-P"

    def fetch(self, url, params, headers):
        quote = {"instrument_name": name, "mark_iv": 52.7, "open_interest": 0}
        if url.endswith("/ticker"):
            assert params["instrument_name"] == name
            return {"result": {**quote, "greeks": {"delta": -0.45}}}
        assert params["currency"] in {"ETH", "BTC"} and params["kind"] == "option"
        return {"result": [quote]}

    monkeypatch.setattr(UrllibJsonTransport, "get_json", fetch)
    chain = query("options ETH")
    assert chain["metadata"]["snapshot"] and chain["rows"][0]["expiry"] == "2025-03-07"
    assert query("options " + name)["rows"][0]["greeks"]["delta"] == -0.45
    with pytest.raises(ValueError):
        query("options ETH --from 2025-03-01")
    with pytest.raises(Failure, match="不符"):
        query("options BTC")


def test_cftc_positions_retain_report_date(monkeypatch):
    def fetch(self, url, params, headers):
        assert params["cftc_contract_market_code"] == "133741"
        row = dict.fromkeys(params["$select"].split(","), "0")
        row.update(
            cftc_contract_market_code="133741",
            report_date_as_yyyy_mm_dd="2025-01-07T00:00:00.000",
            market_and_exchange_names="BTC - CME",
            lev_money_positions_short="12",
        )
        return [row]

    monkeypatch.setattr(UrllibJsonTransport, "get_json", fetch)
    data = query("cot BTC --from 2025-01-07 --to 2025-01-08")
    assert data["rows"][0]["leveragedMoney"] == {"long": 0, "short": 12}
    assert data["rows"][0]["reportDate"] == "2025-01-07"
    assert data["metadata"]["publicationDateIncluded"] is False


def test_finra_filters_out_firm_breakdown_and_handles_no_content(monkeypatch):
    def fetch(request, policy):
        query = json.loads(request.data)
        assert query["dateRangeFilters"][0]["endDate"] == "2025-01-31"
        fields = {f["fieldName"]: f["fieldValue"] for f in query["compareFilters"]}
        assert fields == {"issueSymbolIdentifier": "AAPL", "summaryTypeCode": "ATS_W_SMBL"}
        return b""

    monkeypatch.setattr(public_reports, "read_request", fetch)
    assert query("finra AAPL --dataset ats --from 2025-01-01 --to 2025-02-01")["rows"] == []


def test_monthly_factors_exclude_annual_table_and_preserve_percent(monkeypatch):
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as z:
        z.writestr("mom.csv", "Notes\n,Mom\n202501, 1.25\n202502,-99.99\n202503,0\n\nAnnual\n,Mom\n2025,6\n")
    monkeypatch.setattr(UrllibJsonTransport, "get_bytes", lambda *a, **kw: archive.getvalue())
    data = query("factors mom --tf 1M --to 2025-03-01")
    assert data["rows"] == [{"periodStart": "2025-01-01", "Mom": 1.25}, {"periodStart": "2025-02-01", "Mom": None}]
