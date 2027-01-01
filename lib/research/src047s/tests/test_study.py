"""The test harness on made-up prices: chance runs, measures, the four pass rules and the run guards. ref: SRC-047-S."""
import datetime as dt
import json
import math

import numpy as np
import pytest

from src047p import engine as control
from src047p.market import Market
from src047p.tests.synthetic import contract, flat, random_universe, spec
from src047s import run, study


@pytest.fixture(scope="module")
def got():
    ms = random_universe(11, n=420)
    ds = sorted({d for m in ms for c in m.contracts for d in c.dates})
    s1, sw = study.accounts(ms, ds[0], ds[-1])
    uni = study.RandomUniverse(ms)
    cals = study.tradable(uni, ds[0], ds[-1])
    return dict(ms=ms, a=ds[0], b=ds[-1], s1=s1, sw=sw, uni=uni, cals=cals, held=study.held_for(study.positions(sw), cals))


def test_schedule_keeps_every_trade_its_side_and_its_length(got):
    for seed in range(5):
        sch = study.random_schedule(got["held"], got["cals"], seed)
        for sym, rows in got["held"].items():
            cal, busy = got["cals"][sym], -1
            assert len(sch[sym]) >= 0.95 * len(rows)
            made = []
            for d, (side, due) in sorted(sch[sym].items()):
                i = cal.index(d)
                assert i > busy or i == busy                                             # never two at once
                j = i if due is None else cal.index(due) if due <= cal[-1] else len(cal)
                made.append((side, j - i))
                busy = max(j, i + 1)
            if all(due != dt.date.max for _, due in sch[sym].values()) and len(made) == len(rows):
                assert sorted(made) == sorted(rows)
    a, b = (study.random_schedule(got["held"], got["cals"], s) for s in (1, 2))
    assert a != b and a == study.random_schedule(got["held"], got["cals"], 1)


def one(rows, schedule, slippage=True):
    m = Market(spec(), [contract("A", rows)])
    u = study.RandomUniverse([m], slippage)
    e = study.RandomEngine(u, control.Config(system="S2", slippage=slippage), {})
    e.schedule = {"CL": {e.cal[k]: (s, None if j is None else e.cal[j]) for k, (s, j) in schedule.items()}}
    return e.run()


def test_a_random_trade_pays_one_tick_in_and_out_and_leaves_on_time():
    rows = flat(80, 50.0, 2.0)
    for side, sg in ((0, 1), (1, -1)):
        t = one(rows, {70: (side, 75)}).trades
        assert len(t) == 1 and t[0]["reason"] == "time" and (t[0]["exit_date"] - t[0]["entry_date"]).days == 7
        assert t[0]["entry"] == pytest.approx(49 + sg * .01) and t[0]["exit"] == pytest.approx(49 - sg * .01)
        assert t[0]["pnl"] == pytest.approx(-t[0]["contracts"] * (0.02 * 1000 + 6))
    t = one(rows, {70: (0, None)}).trades
    assert t[0]["exit_date"] == t[0]["entry_date"]
    t = one(rows, {70: (0, 72), 72: (1, 74)}).trades                                      # out and in on one day
    assert [(x["dir"], x["reason"]) for x in t] == [(1, "time"), (-1, "time")]


def test_a_random_trade_keeps_the_2n_stop():
    t = one(flat(72, 50.0, 2.0) + [(49, 49.5, 44, 45)] + flat(5, 46, 2.0), {70: (0, 76)}).trades
    assert [x["reason"] for x in t] == ["stop"] and t[0]["exit"] == pytest.approx(49.01 - 4 - .01)


def test_random_runs_make_nearly_all_the_trades_and_repeat_exactly(got):
    v = [study.random_value(got["uni"], got["held"], got["cals"], got["a"], got["b"], s) for s in (1, 2, 1)]
    assert v[0] == v[2] != v[1]
    n = len(study.positions(got["sw"]))
    assert all(0.75 * n < x[1] <= n for x in v)


def test_rolling_one_market_leaves_the_others_alone(got):
    e = study.RandomEngine(got["uni"], control.Config(system="S2"), study.random_schedule(got["held"], got["cals"], 3)).run()
    assert any(x["taken"] for x in e.rolls) and not e.pos
    assert e.closed == pytest.approx(1_000_000 + sum(t["pnl"] for t in e.trades))


def test_random_trades_roll_on_both_sides(got):
    for side in (0, 1):
        held = {s: [(side, h) for _, h in rows] for s, rows in got["held"].items()}
        runs = [study.RandomEngine(got["uni"], control.Config(system="S2"), study.random_schedule(held, got["cals"], q)).run()
                for q in range(3)]
        assert {t["dir"] for e in runs for t in e.trades} == {1 - 2 * side}
        assert any(x["taken"] for e in runs for x in e.rolls)


def test_holding_time_starts_the_session_after_entry():
    c = [dt.date(2020, 1, k) for k in (6, 7, 8, 9)]
    rows = [{"symbol": "A", "side": 0, "entry": c[0], "exit": c[2]}, {"symbol": "A", "side": 1, "entry": c[3], "exit": c[3]}]
    assert study.held_for(rows, {"A": c}) == {"A": [(0, 2), (1, 0)]}


def test_measures():
    ds = [dt.date(2020, 1, 1), dt.date(2021, 1, 1)]
    assert study.romdd(ds, np.array([100.0, 0.0])) == -math.inf
    assert study.drawdown(np.array([100.0, 120, 60, 130])) == -0.5
    assert study.threshold(range(1, 10_001)) == 9917


def test_positions_add_up_and_r_is_net_of_costs(got):
    for e in (got["s1"], got["sw"]):
        p = study.positions(e)
        assert sum(x["pnl"] for x in p) == pytest.approx(e.closed - 1_000_000) and sum(x["units"] for x in p) == len(e.trades)
        assert all((x["pnl"] > 0) == (x["r"] > 0) for x in p if x["units"] == 1)
        s = study.summary(e)
        assert s["net_profit"] == pytest.approx(sum(x["pnl"] for x in p))
        assert sum(v["trades"] for v in s["markets"].values()) == s["trades"] == sum(v["trades"] for v in s["sides"].values())
        assert s["mean_week"] * s["weeks"] == pytest.approx(s["net_profit"])


def test_weekly_difference_finds_a_real_gap_and_is_wrong_about_five_times_in_a_hundred():
    def make(rng, mean, n=300):
        return [{"entry": dt.date(2015, 1, 5) + dt.timedelta(days=int(k)), "r": float(rng.normal(mean, 1))} for k in range(n)]
    wrong = 0
    for seed in range(300):
        rng = np.random.default_rng(seed)
        d = study.weekly_difference(make(rng, 0.0), make(rng, 0.0), 200)
        wrong += d["low"] > 0 or d["high"] < 0
    assert 3 <= wrong <= 33                                                              # 15 expected; a range this wide rarely fails
    rng = np.random.default_rng(1)
    assert study.weekly_difference(make(rng, 0.5), make(rng, 0.0), 500)["low"] > 0


@pytest.mark.parametrize("change,label", [({}, "suggestive"), ({"return_over_maxdd": 9917}, "no edge shown"), ({"net_profit": 0}, "no edge shown"),
                                          ({"low": 0}, "no edge shown"), ({"quarters": 29}, "no edge shown"),
                                          ({"return_over_maxdd": float("nan")}, "no edge shown")])
def test_every_pass_rule_is_strict(change, label):
    x = {"return_over_maxdd": 9918, "net_profit": 1, "quarters": 30, "low": 0.01, **change}
    assert study.verdict(x, range(1, 10_001), x)["label"] == label


def test_bars_after_the_window_are_refused(got):
    with pytest.raises(AssertionError):
        study.accounts(got["ms"], got["a"], got["b"] - dt.timedelta(days=3))


def test_the_run_needs_the_words_resumes_and_runs_once(tmp_path, monkeypatch, capsys):
    ms = random_universe(4, n=300, syms=("CL", "GC", "ZB"))
    monkeypatch.setattr(run, "START", dt.date(2010, 1, 1))
    monkeypatch.setattr(run, "CHUNK", 4)
    plan = tmp_path / "plan.md"
    plan.write_text("plan")
    args = lambda words, minutes="9": ["x", str(tmp_path / "out"), "--sha", "s", "--plan", str(plan), "--approval", words, "--minutes", minutes]
    with pytest.raises(PermissionError):
        run.main(args("go"), ms, 8)
    assert run.main(args(run.WORDS, "0"), ms, 8) is False
    assert run.main(args(run.WORDS), ms, 8) is True
    r = json.loads((tmp_path / "out" / "report.json").read_text())
    assert r["accounts"]["Swing"]["random"]["runs"] == 8 and r["verdict"]["label"] in ("suggestive", "no edge shown")
    said = capsys.readouterr().out
    assert "profit" not in said and "label" not in said
    with pytest.raises(FileExistsError):
        run.main(args(run.WORDS), ms, 8)
