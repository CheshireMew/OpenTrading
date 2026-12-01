import asyncio
import json
import subprocess

import pytest

from app.contracts.chart_workspace import WorkspaceWrite, ChartSymbol, ChartBar, ChartBars, PineRunRequest
from app.services.chart_workspace_seed import seed_workspace
from app.infra.persistence.chart_workspace_repository import ChartWorkspaceStore, WorkspaceConflict
from config.settings import BASE_DIR as ROOT
from app.services.chart_workspace_market import close_boundary, ChartWorkspaceMarket
from app.services.chart_workspace_runs import ChartPineRuns
from app.main import create_app
from app.infra.node_runtime import resolve_node


def test_workspace_revisions_conflict_and_readonly(tmp_path):
    store=ChartWorkspaceStore(tmp_path)
    first=store.put('scripts','s',WorkspaceWrite(name='指标',data={'source':'first'}))
    second=store.put('scripts','s',WorkspaceWrite(name='指标',data={'source':'second'},expected_version=first.version))
    assert store.get('scripts','s',1).data['source']=='first'
    assert ChartWorkspaceStore(tmp_path).get('scripts','s').version==second.version
    with pytest.raises(WorkspaceConflict):
        store.put('scripts','s',WorkspaceWrite(name='指标',data={}))
    store.put('scripts','original',WorkspaceWrite(name='原版',data={}),readonly=True)
    with pytest.raises(WorkspaceConflict):
        store.archive('scripts','original')
    store.archive('scripts','s')
    assert [d.id for d in store.list('scripts')]==['original']
    assert store.get('scripts','s',1).data['source']=='first'


def test_market_identity_and_month_boundary():
    from datetime import datetime,timezone
    start=int(datetime(2024,2,1,tzinfo=timezone.utc).timestamp()*1000)
    end=int(datetime(2024,3,1,tzinfo=timezone.utc).timestamp()*1000)
    assert close_boundary(start,'1M')==end
    assert close_boundary(start,'1m')==start+60000


@pytest.mark.asyncio
async def test_okx_client_bounds_backward_pages_to_the_requested_forward_window():
    import httpx
    from app.infra.market_data.chart import ChartMarketClient

    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(200, json={"code": "0", "data": [
            [str(timestamp), "100", "103", "98", "101", "10", "10", "1000", "1"] for timestamp in (120000, 60000, 0)
        ]})

    client = ChartMarketClient(httpx.MockTransport(respond))
    try:
        rows = await client.okx_history("OKB-USDT", "1m", 3, 0, 9_999_999)
        assert [row[0] for row in rows] == [120000, 60000, 0]
        assert requests[0].url.params["after"] == "180000"
        assert requests[0].url.params["limit"] == "3"
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_okx_history_crosses_multiple_api_pages_with_exact_start_and_end_bounds():
    import httpx
    from app.infra.market_data.chart import ChartMarketClient

    requests = []
    times = [i * 60000 for i in range(250)]

    def respond(request):
        requests.append(request)
        before, limit = int(request.url.params['after']), int(request.url.params['limit'])
        selected = [stamp for stamp in reversed(times) if stamp < before][:limit]
        return httpx.Response(200, json={'code': '0', 'data': [
            [str(stamp), '100', '103', '99', '102', '10', '10', '1000', '1'] for stamp in selected
        ]})

    client = ChartMarketClient(httpx.MockTransport(respond))
    try:
        rows = await client.okx_history('OKB-USDT', '1m', 230, times[10], times[-1])
        assert sorted(row[0] for row in rows) == times[10:240]
        assert len({row[0] for row in rows}) == 230
        assert [int(request.url.params['after']) for request in requests] == [times[240], times[140], times[40]]
    finally:
        await client.aclose()


def test_retired_order_route_and_new_contracts():
    schema=create_app('api').openapi()
    assert '/api/v1/trade-setup' not in schema['paths']
    assert '/api/v1/chart-workspace/pine-runs' in schema['paths']
    assert not hasattr(__import__('app.services.market.insight_app_service',fromlist=['MarketInsightAppService']).MarketInsightAppService,'get_trade_setup')


@pytest.mark.asyncio
async def test_feed_shares_subscription_and_releases():
    market=ChartWorkspaceMarket(None,None)
    async def pump(*args):
        await asyncio.Event().wait()
    market._pump=pump
    a,b=asyncio.Queue(),asyncio.Queue()
    market.subscribe('binance:spot:BTCUSDT','1m',a)
    market.subscribe('binance:spot:BTCUSDT','1m',b)
    market.subscribe('binance:usdm:BTCUSDT','1m',b)
    assert len(market.channels)==2
    market.unsubscribe('binance:spot:BTCUSDT','1m',a)
    assert len(market.channels)==2
    market.unsubscribe('binance:spot:BTCUSDT','1m',b)
    assert len(market.channels)==1
    await market.close()


@pytest.mark.asyncio
async def test_usdm_stream_uses_transport_liveness_and_heals_on_transport_failure(monkeypatch):
    import app.services.chart_workspace_market as module
    market = ChartWorkspaceMarket(None, None)
    symbol = ChartSymbol(id='binance:usdm:BTCUSDT', symbol='BTCUSDT', name='BTC/USDT',
                         exchange='binance', market='usdm', currency='USDT', timeframes=['1m'])
    queue = asyncio.Queue()
    starts, urls, timeouts = [], [], []
    connections = 0

    async def resolve(_):
        return symbol

    async def bars(*args, **kwargs):
        starts.append(kwargs.get('start'))
        return ChartBars(symbol=symbol, timeframe='1m', bars=[], source='test')

    class Stream:
        calls = 0

        async def __aenter__(self):
            nonlocal connections
            connections += 1
            if connections == 2:
                raise asyncio.CancelledError()
            assert market.channel_status[(symbol.id, '1m')]['status'] == 'connecting'
            return self

        async def __aexit__(self, *args):
            pass

        async def recv(self):
            self.calls += 1
            if self.calls == 2:
                raise TimeoutError('No native kline received')
            return json.dumps({'E': 90000, 'k': {'t': 60000, 'T': 119999, 'o': '100', 'h': '102',
                                     'l': '99', 'c': '101', 'v': '5', 'x': False}})

    def connect(url, **kwargs):
        urls.append(url)
        return Stream()

    async def wait_for(task, timeout):
        timeouts.append(timeout)
        return await task

    async def sleep(_):
        pass

    monkeypatch.setattr(market, 'resolve', resolve)
    monkeypatch.setattr(market, 'bars', bars)
    monkeypatch.setattr(market.http, 'websocket', connect)
    monkeypatch.setattr(module.asyncio, 'wait_for', wait_for)
    monkeypatch.setattr(module.asyncio, 'sleep', sleep)
    try:
        with pytest.raises(asyncio.CancelledError):
            await market._pump(symbol.id, '1m', {queue})
        messages = []
        while not queue.empty():
            messages.append(queue.get_nowait())
        assert urls == ['wss://fstream.binance.com/market/ws/btcusdt@kline_1m'] * 2
        assert timeouts == []
        assert starts == [None, None, 60000]
        assert [m['status'] for m in messages if m['type'] == 'status'] == ['connecting', 'live', 'polling', 'connecting']
        assert [m['sequence'] for m in messages] == list(range(1, len(messages) + 1))
        assert next(m['bar'] for m in messages if m['type'] == 'bar')['closed'] is False
        assert next(m for m in messages if m['type'] == 'bar')['observed_at'] == 90000
    finally:
        await market.close()


def worker_input():
    start=1700000000000
    return {'source':'''//@version=6
strategy("Contract", overlay=true, initial_capital=10000, commission_type=strategy.commission.percent, commission_value=0.1)
if bar_index == 2
    strategy.entry("L", strategy.long, qty=2)
if bar_index == 6
    strategy.close("L")
''','request':{'script_id':'test','script_version':1,'symbol':'binance:spot:BTCUSDT','timeframe':'1m','start':start,'end':start+600000,'inputs':{},'props':{}},
        'symbol':{'id':'binance:spot:BTCUSDT','symbol':'BTCUSDT','name':'BTC/USDT','market':'spot','exchange':'binance','currency':'USDT','timeframes':['1m'],
            'timezone':'Etc/UTC','session':'24x7','close_only':False,'metadata':{'mintick':.01,'minmove':1,'pricescale':100,'mincontract':.00001,'pointvalue':1}},
        'bars':[{'time':start+i*60000,'closeTime':start+(i+1)*60000,'open':100+i,'high':102+i,'low':99+i,'close':101+i,'volume':100,'closed':True} for i in range(10)]}


def execute_worker(folder,payload):
    folder.mkdir(parents=True,exist_ok=True)
    (folder/'input.json').write_text(json.dumps(payload),encoding='utf-8')
    result=subprocess.run([resolve_node(),str(ROOT/'frontend/scripts/pine-workspace-worker.mjs'),str(folder)],
        capture_output=True,text=True,timeout=30)
    return result,json.loads((folder/('result.json' if result.returncode==0 else 'error.json')).read_text(encoding='utf-8'))


def test_pine_worker_raw_fills_and_costs(tmp_path):
    result,data=execute_worker(tmp_path,worker_input())
    assert result.returncode==0,data
    assert len(data['trades'])==1
    assert data['trades'][0]['entry_price']==103
    assert data['trades'][0]['exit_price']==107
    assert data['summary']['netprofit']==pytest.approx(7.58)
    assert data['summary']['commission']==pytest.approx(.42)
    assert [f['fill_bar'] for f in data['fills']]==[3,7]
    assert [f['qty'] for f in data['fills']]==[2,2]
    assert len(data['equity'])==10
    assert data['equity'][-1]['equity']==pytest.approx(10007.58)


def test_pine_worker_rejects_indicator_and_unsupported(tmp_path):
    payload=worker_input()
    payload['source']='//@version=6\nindicator("I")\nplot(close)'
    result,data=execute_worker(tmp_path/'indicator',payload)
    assert result.returncode==1 and 'strategy()' in data['error']
    payload['source']='//@version=6\nstrategy("S")\nstrategy.entry("L",strategy.long,oca_name="group")'
    result,data=execute_worker(tmp_path/'oca',payload)
    assert result.returncode==1 and 'OCA' in data['error']


def test_pine_worker_preserves_unclosed_position(tmp_path):
    payload=worker_input()
    payload['source']='//@version=5\nstrategy("Open", initial_capital=10000)\nif bar_index==2\n    strategy.entry("L", strategy.long, qty=1)'
    result,data=execute_worker(tmp_path,payload)
    assert result.returncode==0
    assert not data['trades'] and len(data['open_trades'])==1
    assert data['summary']['position_size']==1


@pytest.mark.asyncio
async def test_runs_complete_and_snapshot_rerun(tmp_path,monkeypatch):
    payload=worker_input()
    store=ChartWorkspaceStore(tmp_path)
    store.put('scripts','test',WorkspaceWrite(name='S',data={'source':payload['source']}))
    class Market:
        async def resolve(self,key):return ChartSymbol.model_validate(payload['symbol'])
        async def bars(self,*args,**kwargs):
            selected=[ChartBar.model_validate(b) for b in payload['bars'] if b['time'] >= kwargs.get('start',0)]
            return ChartBars(symbol=await self.resolve(''),timeframe='1m',bars=selected,source='fixture')
    runs=ChartPineRuns(store,Market())
    first=await runs.create(PineRunRequest.model_validate(payload['request']),'http://127.0.0.1:1')
    await runs.tasks[first.id]
    assert runs.get(first.id).status=='completed',runs.get(first.id).error
    assert len(runs.get(first.id).provenance['engine_snapshot'])==64
    def changed_installation(_):
        raise AssertionError('Rerun must not select the current installed runtime')
    monkeypatch.setattr('app.services.chart_workspace_runs.freeze_engine',changed_installation)
    second=await runs.create(first.request,'http://127.0.0.1:1',frozen_from=first.id)
    await runs.tasks[second.id]
    assert runs.get(second.id).status=='completed',runs.get(second.id).error
    assert runs.get(second.id).provenance==runs.get(first.id).provenance
    assert not (tmp_path/'research').exists()
    await runs.close()


@pytest.mark.asyncio
async def test_report_streams_results_without_json_or_engine_snapshots(tmp_path, monkeypatch):
    import sqlite3
    payload = worker_input()
    _, original = execute_worker(tmp_path / "reference", payload)
    store = ChartWorkspaceStore(tmp_path / "workspace")
    store.put("scripts", "test", WorkspaceWrite(name="S", data={"source": payload["source"]}))

    class Market:
        async def resolve(self, _):
            return ChartSymbol.model_validate(payload["symbol"])

        async def bars(self, *args, **kwargs):
            return ChartBars(symbol=await self.resolve(""), timeframe="1m", source="fixture", bars=[
                ChartBar.model_validate(row) for row in payload["bars"] if row["time"] >= kwargs.get("start", 0)])

    monkeypatch.setattr("app.services.chart_workspace_runs.freeze_engine", lambda _: pytest.fail("普通回测不复制引擎"))
    runs = ChartPineRuns(store, Market())
    first = await runs.create(PineRunRequest.model_validate(payload["request"]), "http://127.0.0.1:1", recording="report")
    try:
        await runs.tasks[first.id]
        saved = runs.get(first.id)
        assert saved.status == "completed", saved.error
        assert saved.summary == original["summary"]
        assert saved.recording == "report"
        for kind in ("trades", "equity", "open_trades", "warnings"):
            assert runs.records(first.id, kind, 0, 100)["items"] == original[kind]
        assert runs.records(first.id, "bars", 0, 100)["total"] == 0
        assert runs.records(first.id, "orders", 0, 100)["total"] == 0
        assert not (store.root / "engines").exists()
        for name in ("input.json", "result.json", "series.json", "metadata.json"):
            assert not (runs.folder(first.id) / name).exists()
        with sqlite3.connect(store.path) as db:
            assert db.execute("SELECT count(*) FROM revisions WHERE kind='runs'").fetchone()[0] == 0
            assert db.execute("SELECT count(*) FROM revisions WHERE kind='scripts'").fetchone()[0] == 1
        with pytest.raises(ValueError, match="仅保存回测报告"):
            await runs.create(first.request, "http://127.0.0.1:1", frozen_from=first.id)
    finally:
        await runs.close()


@pytest.mark.asyncio
async def test_browser_owned_script_runs_without_creating_a_server_script(tmp_path, monkeypatch):
    payload = worker_input()
    store = ChartWorkspaceStore(tmp_path)

    class Market:
        async def resolve(self, _):
            return ChartSymbol.model_validate(payload["symbol"])

        async def bars(self, *args, **kwargs):
            return ChartBars(symbol=await self.resolve(""), timeframe="1m", source="fixture", bars=[
                ChartBar.model_validate(row) for row in payload["bars"] if row["time"] >= kwargs.get("start", 0)])

    monkeypatch.setattr("app.services.chart_workspace_runs.freeze_engine", lambda _: pytest.fail("Report mode must not copy the engine"))
    request = PineRunRequest.model_validate({**payload["request"], "script_id": "browser-only-script", "script_version": 7,
        "script_source": payload["source"], "script_name": "Browser strategy"})
    runs = ChartPineRuns(store, Market())
    try:
        created = await runs.create(request, "http://127.0.0.1:1", recording="report")
        await runs.tasks[created.id]
        saved = runs.get(created.id)
        assert saved.status == "completed", saved.error
        assert saved.request.script_source == payload["source"]
        assert saved.request.script_version == 7
        assert runs.records(created.id, "trades", 0, 10)["total"] > 0
        assert store.list("scripts") == []
        assert store.get("runs", created.id).name == "Browser strategy"
    finally:
        await runs.close()


def test_report_sampling_keeps_equity_extremes_and_incomplete_stream_rolls_back(tmp_path):
    from io import BytesIO
    import sqlite3
    from app.infra.persistence.pine_record_repository import PineRecordStore

    rows = [{"time": i + 1, "equity": 1000 + i % 23} for i in range(5000)]
    rows[234]["equity"], rows[345]["equity"] = 0, 5000
    def frame(value):
        return b"OPENTRADING_REPORT\t" + json.dumps(value).encode() + b"\n"
    stream = frame({"kind": "equity", "items": rows})
    store = PineRecordStore(tmp_path)
    with pytest.raises(ValueError, match="完整报告"):
        store.consume_report(BytesIO(stream))
    with sqlite3.connect(store.path) as db:
        assert db.execute("SELECT count(*) FROM records").fetchone()[0] == 0
    store.consume_report(BytesIO(stream + frame({"kind": "summary", "summary": {}, "provenance": {}})))
    sampled = store.sampled_equity(1000)
    assert sampled["total"] == 5000 and len(sampled["items"]) <= 1000
    assert sampled["items"][0] == rows[0] and sampled["items"][-1] == rows[-1]
    assert min(row["equity"] for row in sampled["items"]) == 0
    assert max(row["equity"] for row in sampled["items"]) == 5000
    assert store.page("equity", 0, 10000)["items"] == rows


def test_engine_snapshot_detects_changed_files(tmp_path):
    from app.services.chart_workspace_engine import freeze_engine,engine_worker
    identity=freeze_engine(tmp_path)
    worker=engine_worker(tmp_path,identity)
    worker.write_text('// changed',encoding='utf-8')
    with pytest.raises(ValueError,match='已改变'):
        engine_worker(tmp_path,identity)


def test_ema_zigzag_seed_keeps_source_and_is_idempotent(tmp_path):
    store = ChartWorkspaceStore(tmp_path)
    seed_workspace(store)
    first = store.get("scripts", "ema-zigzag-glow")
    assert first.readonly
    assert "import DevLucem/ZigLib/1 as ZigZag" in first.data["source"]
    assert "plotarrow(direction" in first.data["source"]
    seed_workspace(store)
    assert store.get("scripts", "ema-zigzag-glow") == first


def test_engine_keeps_pre_library_snapshots_readable(tmp_path):
    import hashlib
    from app.services.chart_workspace_engine import FILES, BUNDLED_LIBRARIES, engine_worker

    names = [name for name in FILES if name not in BUNDLED_LIBRARIES]
    content = b"frozen previous runtime"
    manifest = {name: hashlib.sha256(content).hexdigest() for name in names}
    encoded = json.dumps(manifest, sort_keys=True).encode()
    identity = hashlib.sha256(encoded).hexdigest()
    root = tmp_path / "engines" / identity
    for name in names:
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    (root / "manifest.json").write_bytes(encoded)
    assert engine_worker(tmp_path, identity) == root / names[0]


def test_cancelled_order_in_same_bar_is_recorded(tmp_path):
    payload=worker_input()
    payload['source']='//@version=6\nstrategy("Cancel")\nif bar_index==2\n    strategy.entry("L", strategy.long, qty=1, limit=80)\n    strategy.cancel("L")'
    result,data=execute_worker(tmp_path,payload)
    assert result.returncode==0,data
    assert not data['fills'] and not data['trades']
    assert len(data['orders'])==1 and data['orders'][0]['status']=='cancelled'


def test_strategy_reverse_pyramid_and_partial_exit(tmp_path):
    payload=worker_input()
    payload['source']='''//@version=6
strategy("Orders", initial_capital=10000, pyramiding=3)
if bar_index==1
    strategy.entry("L",strategy.long,qty=2)
if bar_index==2
    strategy.entry("L2",strategy.long,qty=2)
if bar_index==3
    strategy.close("L",qty=1)
if bar_index==5
    strategy.entry("S",strategy.short,qty=3)
'''
    result,data=execute_worker(tmp_path,payload)
    assert result.returncode==0,data
    assert data['summary']['position_size']==-3
    assert sum(t['size'] for t in data['trades'])==4
    assert len(data['trades'])>=3
    assert len(data['open_trades'])==1


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", [0, 5, 9])
async def test_gap_inside_page_fails_without_results(tmp_path, missing):
    payload=worker_input()
    store=ChartWorkspaceStore(tmp_path)
    store.put('scripts','test',WorkspaceWrite(name='S',data={'source':payload['source']}))
    class Market:
        async def resolve(self,key):return ChartSymbol.model_validate(payload['symbol'])
        async def bars(self,*args,**kwargs):
            return ChartBars(symbol=await self.resolve(''),timeframe='1m',bars=[ChartBar.model_validate(b)
                for i,b in enumerate(payload['bars']) if i != missing and b['time'] >= kwargs.get('start', 0)],source='fixture')
    runs=ChartPineRuns(store,Market())
    item=await runs.create(PineRunRequest.model_validate(payload['request']),'http://127.0.0.1:1')
    await runs.tasks[item.id]
    assert runs.get(item.id).status=='failed'
    assert any(message in runs.get(item.id).error for message in ('缺口', '不完整'))
    assert not (runs.folder(item.id)/'result.json').exists()
    await runs.close()


@pytest.mark.parametrize("kind,exit_code,third,expected", [
    ("stop", 'strategy.exit("X","L",stop=98,limit=110)', (101,102,97,99), 97.98),
    ("target", 'strategy.exit("X","L",stop=95,limit=105)', (101,106,100,105), 105),
    ("trail", 'strategy.exit("X","L",trail_price=103,trail_offset=100)', (102,105,102,104), 103.98),
])
def test_strategy_exit_prices_and_slippage(tmp_path,kind,exit_code,third,expected):
    payload=worker_input()
    payload['source']='//@version=6\nstrategy("Exit",initial_capital=10000,slippage=2)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=1)\n'+exit_code
    for bar,prices in zip(payload['bars'],[(100,102,99,101),(101,102,100,101),third]):
        bar.update(zip(['open','high','low','close'],prices))
    result,data=execute_worker(tmp_path,payload)
    assert result.returncode==0,data
    trade=data['trades'][0]
    assert trade['entry_price']==pytest.approx(101.02)
    assert trade['exit_price']==pytest.approx(expected)
    assert data['fills'][1]['qty']==1


def test_limit_entry_does_not_receive_slippage(tmp_path):
    payload=worker_input()
    payload['source']='//@version=6\nstrategy("Limit",slippage=5)\nif bar_index==0\n    strategy.entry("L",strategy.long,qty=1,limit=100)'
    result,data=execute_worker(tmp_path,payload)
    assert result.returncode==0,data
    assert data['fills'][0]['fill_price']==100


@pytest.mark.asyncio
async def test_cancel_loading_and_recover_interrupted(tmp_path):
    payload=worker_input()
    store=ChartWorkspaceStore(tmp_path)
    store.put('scripts','test',WorkspaceWrite(name='S',data={'source':payload['source']}))
    started=asyncio.Event()
    class Market:
        async def resolve(self,key):
            started.set()
            await asyncio.Event().wait()
    runs=ChartPineRuns(store,Market())
    item=await runs.create(PineRunRequest.model_validate(payload['request']),'http://127.0.0.1:1')
    await started.wait()
    assert (await runs.cancel(item.id)).status=='cancelled'
    assert not runs.tasks and not runs.processes
    pending={**item.model_dump(),'id':'interrupted-test','status':'running'}
    store.put('runs','interrupted-test',WorkspaceWrite(name='S',data=pending))
    recovered=ChartPineRuns(store,Market())
    assert recovered.get('interrupted-test').status=='interrupted'
    await recovered.close()
