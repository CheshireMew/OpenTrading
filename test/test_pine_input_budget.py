from types import SimpleNamespace
import pytest
from app.services.pine_input import PineInputSpool, check_range
from config import settings


def test_spool_limits_count_and_bytes_before_appending(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, 'PINE_RUN_MAX_BARS', 2)
    monkeypatch.setattr(settings, 'PINE_RUN_MAX_INPUT_BYTES', 1024)
    bar = SimpleNamespace(model_dump=lambda:{'time':1,'closeTime':2,'close':100})
    spool = PineInputSpool(tmp_path)
    spool.append([bar,bar])
    original = spool.path.read_bytes()
    with pytest.raises(ValueError, match='超过'):
        spool.append([bar])
    assert spool.count == 2 and spool.path.read_bytes() == original
    monkeypatch.setattr(settings, 'PINE_RUN_MAX_BARS', 10)
    monkeypatch.setattr(settings, 'PINE_RUN_MAX_INPUT_BYTES', spool.size)
    with pytest.raises(ValueError, match='预算'):
        spool.append([bar])
    assert spool.count == 2 and spool.path.read_bytes() == original


def test_continuous_long_input_is_rejected_before_fetch_and_session_markets_use_actual_pages(monkeypatch):
    monkeypatch.setattr(settings, 'PINE_RUN_MAX_BARS', 250000)
    request=SimpleNamespace(start=1700000040000,end=1700000040000+5*365*86400000,timeframe='1m')
    with pytest.raises(ValueError, match='250,000'):
        check_range(request)
    check_range(request, continuous=False)
