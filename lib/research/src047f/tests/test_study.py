"""Report, label, baselines, data building and split, on made-up data."""
import datetime as dt
import json

import numpy as np
import pytest

from src047f import data, study
from src047f.engine import Config, Engine, Universe
from .synthetic import random_universe


@pytest.fixture(scope="module")
def markets():
    return random_universe(11)


def window(ms):
    ds = sorted({d for m in ms for c in m.contracts for d in c.dates})
    return ds[0], ds[-1]


def test_every_listed_field_is_in_the_report(markets, tmp_path):
    a, b = window(markets)
    st = {"code": "x", "data": "y"}
    r = study.run_window(markets, a, b, st, n_random=6, n_boot=50, chunk_dir=str(tmp_path))
    assert list(r["arms"]) == ["S1", "S2", "Mix", "W-S2"]
    for arm in r["arms"].values():
        assert study.missing_fields(arm) == [] and arm["label"]["label"] in (study.stats.ALL_LABELS)
        assert arm["net_profit"] == pytest.approx(arm["long_pnl"] + arm["short_pnl"], abs=1e-3)
        assert sum(arm["by_year"].values()) == pytest.approx(sum(arm["by_market"].values()))
    text = json.dumps(r, default=str)
    assert "PASS" not in text
    # a second run reads the saved chunks and gives the same report; other code or data is refused
    r2 = study.run_window(markets, a, b, st, n_random=6, n_boot=50, chunk_dir=str(tmp_path))
    drop = lambda x: {k: v for k, v in x.items() if not k.endswith("_et")}
    assert json.dumps(drop(r), default=str) == json.dumps(drop(r2), default=str)
    with pytest.raises(AssertionError):
        study.run_window(markets, a, b, {"code": "z", "data": "y"}, n_random=6, n_boot=50, chunk_dir=str(tmp_path))


def test_setups_count_positions_not_units(markets):
    a, b = window(markets)
    e = Engine(Universe(markets), Config(system="S1", start=a, end=b)).run()
    got = study.setups(e)
    ids = {t["pos_id"] for t in e.trades}
    assert got["executable_entries"] == len(ids) < len(e.trades)
    assert sum(p["pnl"] for p in got["positions"]) == pytest.approx(sum(t["pnl"] for t in e.trades))
    assert sum(p["units"] for p in got["positions"]) == len(e.trades)
    assert got["profitable_setups"] == sum(p["pnl"] > 0 for p in got["positions"])
    assert got["refused_entry_signals"] == sum(s["kind"] == "entry" for s in e.skips)


def test_a_missing_field_is_caught():
    assert study.missing_fields({k: 0 for k in study.REQUIRED[1:]}) == [study.REQUIRED[0]]


def test_workers_do_not_change_the_values(markets):
    a, b = window(markets)
    uni = Universe(markets)
    e = Engine(uni, Config(system="S2", start=a, end=b)).run()
    st = {"arm": "S2"}
    one = study.random_values(uni, e, dict(system="S2"), a, b, 8, None, st, 1)
    two = study.random_values(uni, e, dict(system="S2"), a, b, 8, None, st, 2)
    assert one == two and len(set(one)) > 1


def test_run_refuses_bars_after_the_window(markets):
    a, b = window(markets)
    with pytest.raises(AssertionError):
        study.run_window(markets, a, b - dt.timedelta(days=5), {}, n_random=1)
    cut = data.until(markets, b - dt.timedelta(days=5))
    assert max(d for m in cut for c in m.contracts for d in c.dates) <= b - dt.timedelta(days=5)


@pytest.mark.parametrize("arm,rnd,lng,profit,q,want", [
    (1.0, 0.5, 0.5, 1.0, 30, "suggestive-positive"), (0.5, 0.5, 0.1, 1.0, 30, "no edge shown"),
    (1.0, 0.5, 1.0, 1.0, 30, "no edge shown"), (1.0, 0.5, 0.5, 0.0, 30, "no edge shown"),
    (1.0, 0.5, 0.5, 1.0, 29, "no edge shown"), (float("nan"), 0.5, 0.5, 1.0, 30, "no edge shown")])
def test_label_is_strict(arm, rnd, lng, profit, q, want):
    assert study.label(arm, [rnd] * 10_000, lng, profit, q)["label"] == want


def test_threshold_is_the_9875th_value():
    assert study.label(0, range(1, 10_001), 0, 0, 0)["random_threshold"] == 9875


def test_longest_drawdown():
    ds = [dt.date(2020, 1, 1) + dt.timedelta(days=k) for k in range(8)]
    assert study.longest_drawdown_days(ds, [10, 9, 8, 10, 11, 9, 9, 9]) == 3


def test_long_portfolio_resets_each_month():
    cal = [dt.date(2020, 1, 30), dt.date(2020, 1, 31), dt.date(2020, 2, 3)]
    r = {"A": {cal[0]: 0, cal[1]: .10, cal[2]: .10}, "B": {cal[0]: 0, cal[1]: 0.0, cal[2]: 0.0}}
    assert list(study.long_portfolio(r, cal, 2.0)) == pytest.approx([1.0, 1.1, 1.1 * 1.1])


def test_market_returns_have_no_roll_jump(markets):
    uni = Universe(markets)
    r = study.market_returns(uni, uni.dates)
    assert max(abs(x) for s in r.values() for x in s.values()) < 0.06


def test_sessions_run_from_six_pm_new_york():
    utc = lambda *a: int(dt.datetime(*a, tzinfo=dt.timezone.utc).timestamp())
    assert data.trade_date(utc(2020, 1, 6, 21)) == dt.date(2020, 1, 6)          # 4 PM ET Monday
    assert data.trade_date(utc(2020, 1, 6, 23)) == dt.date(2020, 1, 7)          # 6 PM ET Monday
    assert data.trade_date(utc(2020, 7, 6, 22)) == dt.date(2020, 7, 7)          # summer time
    assert data.trade_date(utc(2020, 1, 5, 23)) == dt.date(2020, 1, 6)          # Sunday evening


def test_build_contract():
    utc = lambda *a: int(dt.datetime(*a, tzinfo=dt.timezone.utc).timestamp())
    rows = [(utc(2020, 1, 6, 15), 10, 12, 9, 11, 5), (utc(2020, 1, 6, 16), 11, 11.5, 10, 10.5, 5),
            (utc(2020, 1, 6, 23), 10.5, 13, 10.5, 12, 7), (utc(2020, 1, 7, 18), 12, 14, 12, 13, 1),
            (utc(2020, 1, 8, 15), 13, 12, 11, 13, 1), (utc(2020, 1, 9, 15), 13, 13, 11, 13, 1)]
    s = {dt.date(2020, 1, 6): 10.4, dt.date(2020, 1, 8): 12.5}                   # the 7th had no settlement
    c, n = data.build_contract("A", rows, s, dt.date(2020, 3, 1))
    assert c.dates == [dt.date(2020, 1, 6), dt.date(2020, 1, 8)]
    assert (c.open[0], c.high[0], c.low[0], c.close[0], c.volume[0]) == (10, 12, 9, 10.4, 10)
    assert (c.high[1], c.volume[1], len(c.bars[1])) == (14, 8, 2)
    assert n["bad_hours"] == 1 and n["hours_after_last_settlement"] == 1


def test_split_leaves_the_last_third():
    assert data.split_date(dt.date(2010, 1, 1), dt.date(2010, 1, 31)) == dt.date(2010, 1, 21)
