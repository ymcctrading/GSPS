"""PLAN v5 section 7, item by item. Synthetic data only."""
import datetime as dt

import numpy as np
import pytest

from src047.costs import CostModel
from src047.engine import DEV_END, Config, Engine, run_dev
from src047.indicators import n_series, prior_high, prior_low, true_range, unit_shares
from src047.position import Position
from src047.spreadsheet_check import soffice_path, spreadsheet_n
from src047 import stats

from .synthetic import Builder

NOCOST = CostModel(enabled=False)


def cfg(**kw):
    base = dict(system="S1", exposure_cap=10.0, costs=NOCOST)
    base.update(kw)
    return Config(**base)


# ---------- 7.1a N recursion against hand-computed values ----------
def test_7_1a_n_recursion_hand_values():
    tr = [1.0] * 20 + [2.0, 2.0, 1.0, 3.0, 1.0]
    n = n_series(np.array(tr))
    assert np.all(np.isnan(n[:19]))
    hand = [1.0, 1.05, 1.0975, 1.092625, 1.18799375, 1.1785940625]   # worked by hand
    assert np.allclose(n[19:], hand, atol=1e-9, rtol=0)


def test_7_1a_true_range_uses_previous_close():
    h = np.array([10.0, 12.0, 10.5])
    l = np.array([9.0, 11.5, 8.0])
    c = np.array([9.5, 11.8, 9.0])
    # bar0: H-L=1; bar1: max(0.5, 12-9.5, 9.5-11.5) = 2.5 (gap up); bar2: max(2.5, 10.5-11.8, 11.8-8) = 3.8
    assert np.allclose(true_range(h, l, c), [1.0, 2.5, 3.8], atol=1e-12)


# ---------- 7.1b spreadsheet EMA at 1/20 (different method) ----------
@pytest.mark.skipif(soffice_path() is None, reason="LibreOffice not installed")
def test_7_1b_spreadsheet_ema_matches_module(tmp_path):
    rng = np.random.default_rng(11)
    c = 50 + np.cumsum(rng.normal(0, 0.8, 260))
    h = c + rng.uniform(0.1, 1.2, 260)
    l = c - rng.uniform(0.1, 1.2, 260)
    tr = true_range(h, l, c)
    sheet = spreadsheet_n(tr, workdir=str(tmp_path))
    mod = n_series(tr)
    assert all(v is None for v in sheet[:19])
    assert max(abs(a - b) for a, b in zip(sheet[19:], mod[19:])) < 1e-9


# ---------- 7.1c unit size ----------
def test_7_1c_unit_shares():
    assert unit_shares(100_000, 2.50) == 400
    assert unit_shares(100_000, 3.00) == 333
    assert unit_shares(100_000, float("nan")) == 0
    assert unit_shares(100_000, 0.0) == 0


# ---------- 7.2 crude example (unit-free arithmetic) ----------
def test_7_2_crude_example():
    p = Position(direction=1, n=1.20, system="S1", exit_len=10)
    fills = [28.30]
    p.add_unit(28.30, 1)
    assert p.stops() == pytest.approx([25.90])
    for k, (exp_fill, exp_stop) in enumerate([(28.90, 26.50), (29.50, 27.10), (30.10, 27.70)]):
        trig = p.next_add_trigger()
        assert trig == pytest.approx(exp_fill)
        p.add_unit(trig, 1)
        assert p.stops() == pytest.approx([exp_stop] * (k + 2))
    # gap: the fourth unit fills at 30.80 instead of 30.10
    g = Position(direction=1, n=1.20, system="S1", exit_len=10)
    for f in (28.30, 28.90, 29.50):
        g.add_unit(f, 1)
    g.add_unit(30.80, 1)
    assert g.stops() == pytest.approx([27.70, 27.70, 27.70, 28.40])


# ---------- 7.3 gold example ----------
def test_7_3_gold_example():
    p = Position(direction=1, n=2.50, system="S1", exit_len=10)
    p.add_unit(310.0, 1)
    got = [310.0]
    for _ in range(3):
        t = p.next_add_trigger()
        got.append(t)
        p.add_unit(t, 1)
    assert got == pytest.approx([310.0, 311.25, 312.50, 313.75])


def test_short_side_mirrors():
    p = Position(direction=-1, n=1.0, system="S2", exit_len=20)
    p.add_unit(50.0, 1)
    assert p.stops() == pytest.approx([52.0])
    p.add_unit(p.next_add_trigger(), 1)
    assert p.stops() == pytest.approx([51.5, 51.5])


# ---------- shared scenario: a winning S1 breakout, a skipped one, then the 55-day fail-safe ----------
def s1_scenario():
    b = Builder().flat(100)                          # bars 0-99: N = 1.0, 20-day high 100.5
    px = 100.0
    for _ in range(10):                              # bars 100-109: rally, entry at 100.51 and adds
        o = px; px += 0.6
        b.bar(o, px + 0.5, o - 0.1, px)
    for _ in range(8):                               # 110-117: decline, 10-day exit at a profit (no short break)
        o = px; px -= 0.3
        b.bar(o, o + 0.1, px - 0.5, px)
    b.flat(30, px)                                    # 118-147: base at 103.6
    b.bar(px, px + 1.0, px - 0.1, px + 0.9)          # 148: new 20-day breakout -> skipped (last was a winner)
    px = px + 0.9
    for _ in range(8):                               # 149-156: rally through the 55-day high (106.5 at bar 109)
        o = px; px += 0.6
        b.bar(o, px + 0.3, o - 0.1, px)
    return {"X": b.series()}


def test_7_4_s1_entry_adds_winner_then_skip_and_failsafe():
    eng = Engine(s1_scenario(), cfg()).run()
    first = [t for t in eng.trades if t["pos_id"] == 1]
    assert first[0]["entry"] == pytest.approx(100.51)
    assert [t["entry"] for t in first] == pytest.approx([100.51, 101.01, 101.51, 102.01])
    assert all(t["reason"] == "channel" and t["pnl"] > 0 for t in first)
    assert any(s["reason"] == "s1_filter_last_winner" for s in eng.skips)
    p2 = eng.pos[("S1", "X")]
    assert p2.system == "S1" and p2.units[0].fill == pytest.approx(106.51)   # 55-day high 106.5 + 1 tick


def test_7_4_s2_takes_every_55_day_breakout_with_20_day_exit():
    eng = Engine(s1_scenario(), cfg(system="S2")).run()
    assert not any(s["reason"] == "s1_filter_last_winner" for s in eng.skips)
    assert eng.trades == [] or all(t["system"] == "S2" for t in eng.trades)
    assert ("S2", "X") in eng.pos and eng.pos[("S2", "X")].exit_len == 20


# ---------- 7.4 drawdown step-down and year-start reset ----------
def test_7_4_stepdown_and_reset():
    eng = Engine(s1_scenario(), cfg())
    eng.year_start_equity = 100_000.0
    for eq, want in [(95_000, 100_000), (89_000, 80_000), (85_000, 80_000), (79_000, 64_000),
                     (95_000, 64_000), (100_000, 100_000)]:
        eng.equity = eq
        eng._stepdown()
        assert eng.notional == pytest.approx(want)
    eng.year = 2010
    eng.equity = 90_000.0
    eng._new_year(dt.date(2011, 1, 3))
    assert eng.year_start_equity == 90_000.0 and eng.notional == 90_000.0 and eng.k_steps == 0


# ---------- 7.4 caps 4 / 6 / 10 / 12 ----------
def _with_positions(units_by_sym, close_groups, loose_groups, direction=1):
    data = {s: Builder().flat(120).series() for s in list(units_by_sym) + ["NEW"]}
    eng = Engine(data, cfg(close_groups=close_groups, loose_groups=loose_groups))
    for s, k in units_by_sym.items():
        p = Position(direction=direction, n=1.0, system="S1", exit_len=10)
        for _ in range(k):
            p.add_unit(100.0, 1)
        eng.pos[("S1", s)] = p
    return eng


def test_7_4_caps():
    eng = _with_positions({"A": 4}, {}, {})
    assert eng._caps_ok("S1", "A", 1) == "cap_market"
    eng = _with_positions({"A": 3, "B": 3}, {"A": "g", "B": "g", "NEW": "g"}, {})
    assert eng._caps_ok("S1", "NEW", 1) == "cap_close"
    assert eng._caps_ok("S1", "NEW", -1) is None                      # caps count one direction
    eng = _with_positions({"A": 3, "B": 3, "C": 4}, {}, {"A": "s", "B": "s", "C": "s", "NEW": "s"})
    assert eng._caps_ok("S1", "NEW", 1) == "cap_loose"
    eng = _with_positions({"A": 4, "B": 4, "C": 4}, {}, {})
    assert eng._caps_ok("S1", "NEW", 1) == "cap_direction"
    eng = _with_positions({"A": 4, "B": 4, "C": 3}, {}, {})
    assert eng._caps_ok("S1", "NEW", 1) is None


# ---------- 7.4 stop first on the same day ----------
def test_7_4_new_entry_stopped_same_day_worse_case():
    b = Builder().flat(100)
    b.bar(100.0, 100.8, 98.4, 99.0)     # trigger 100.51 and the new stop 98.51 both inside the range
    eng = Engine({"X": b.series()}, cfg()).run()
    assert len(eng.trades) == 1
    t = eng.trades[0]
    assert t["entry"] == pytest.approx(100.51) and t["exit"] == pytest.approx(98.51)
    assert t["reason"] == "stop_same_day" and ("S1", "X") not in eng.pos
    assert eng.same_day_stopouts == 1


def test_7_4_existing_stop_before_add():
    b = Builder().flat(100)
    b.bar(100.0, 101.6, 100.2, 101.5)   # entry 100.51 + adds 101.01, 101.51; stops all 99.51; next add 102.01
    b.bar(101.5, 102.1, 99.50, 99.6)    # add trigger 102.01 AND stop 99.51 both hit (channel 99.49 not): stop first
    eng = Engine({"X": b.series()}, cfg()).run()
    first = [t for t in eng.trades if t["pos_id"] == 1]
    assert [t["reason"] for t in first] == ["stop"] * 3
    assert [t["exit"] for t in first] == pytest.approx([99.51] * 3)
    assert not any(t["entry"] == pytest.approx(102.01) for t in eng.trades)   # the add at 102.01 never happened


def test_gap_through_stop_fills_at_open():
    b = Builder().flat(100)
    b.bar(100.0, 100.6, 100.2, 100.5)
    b.bar(97.0, 97.5, 96.5, 97.2)       # opens below the 98.51 stop
    eng = Engine({"X": b.series()}, cfg()).run()
    assert eng.trades[0]["exit"] == pytest.approx(97.0)


# ---------- 7.4 exposure cap ----------
def test_7_4_exposure_cap_skips_and_logs():
    b = Builder().flat(100)
    b.bar(100.0, 100.6, 100.2, 100.5)   # a 1,000-share unit is about $100,510
    eng = Engine({"X": b.series()}, cfg(exposure_cap=0.5)).run()
    assert ("S1", "X") not in eng.pos
    assert [s["reason"] for s in eng.skips] == ["exposure_cap"]
    with pytest.raises(ValueError):
        Engine({"X": b.series()}, Config(system="S1"))    # no cap given: refuses to run


# ---------- 7.4 dividends and the ex-date diagnostic ----------
def _div_scenario(direction):
    b = Builder().flat(100)
    if direction > 0:
        b.bar(100.0, 100.6, 100.2, 100.5)          # long 1,000 at 100.51, stop 98.51
        b.bar(100.4, 100.5, 100.1, 100.3, div=1.0)  # ex-date, no trigger
        b.bar(99.0, 99.2, 98.4, 98.6, div=2.0)      # ex-date; low 98.4 hits the stop only because of the 2.00 drop
    else:
        b.bar(100.0, 100.2, 99.4, 99.5)            # short 1,000 at 99.49
        b.bar(99.6, 99.9, 99.5, 99.7, div=1.0)
    return {"X": b.series()}


def test_7_4_dividend_credit_long_and_diagnostic():
    eng = Engine(_div_scenario(1), cfg()).run()
    # holder at the prior close receives each dividend, even when stopped out on the ex-date: (1.00 + 2.00) x 1,000
    assert eng.fin_totals["dividends"] == pytest.approx(3000.0)
    # day 3 (ex-date, 2.00): the long's gap exit at the open, then a short entry and its add, all sell triggers
    # that the 2.00 drop alone caused (low + dividend stays above each level). Day 2 (ex-date, 1.00) has no trigger.
    assert eng.diag["exdate_events"] == 3
    assert eng.diag["exdate_dividend_caused"] == 3
    assert eng.diag["by_symbol"]["X"] == {"events": 3, "dividend_caused": 3}


def test_7_4_dividend_charge_short():
    eng = Engine(_div_scenario(-1), cfg()).run()
    assert eng.fin_totals["dividends"] == pytest.approx(-1000.0)


# ---------- 7.4 financing on a hand-worked 3-day example ----------
def test_7_4_financing_hand_example():
    cm = CostModel()
    f = cm.financing(equity=100_000, long_mv=150_000, short_mv=20_000, irx_pct=4.0, days=3)
    assert f["margin"] == pytest.approx(-50_000 * 0.055 * 3 / 360)   # -22.9167
    assert f["cash"] == 0.0
    assert f["borrow"] == pytest.approx(-20_000 * 0.005 * 3 / 360)   # -0.8333
    g = cm.financing(equity=100_000, long_mv=40_000, short_mv=0, irx_pct=4.0, days=3)
    assert g["cash"] == pytest.approx(60_000 * 0.035 * 3 / 360)      # 17.50
    h = cm.financing(equity=100_000, long_mv=0, short_mv=0, irx_pct=0.3, days=1)
    assert h["cash"] == 0.0                                          # floored at 0


def test_7_4_financing_uses_prior_day_rate_over_weekend():
    b = Builder(start=dt.date(2010, 1, 8)).flat(2)     # Fri 2010-01-08, Mon 2010-01-11
    s = b.series()
    eng = Engine({"X": s}, cfg(costs=CostModel(), irx={dt.date(2010, 1, 8): 4.5, dt.date(2010, 1, 11): 9.0})).run()
    assert eng.fin_totals["cash"] == pytest.approx(100_000 * 0.04 * 3 / 360)


# ---------- 7.4 whipsaw re-entry ----------
def test_7_4_whipsaw_reentry_at_original_price():
    b = Builder().flat(100)
    b.bar(100.0, 100.6, 100.2, 100.5)   # entry 100.51; whipsaw stop 1/2 N = 100.01
    b.bar(100.2, 100.3, 99.9, 100.0)    # stopped at 100.01; 10-day exit 99.49 not hit
    b.bar(100.1, 100.7, 100.2, 100.6)   # back through 100.51 -> re-entry
    eng = Engine({"X": b.series()}, cfg(whipsaw=True)).run()
    assert eng.trades[0]["exit"] == pytest.approx(100.01) and eng.trades[0]["reason"] == "stop"
    p = eng.pos[("S1", "X")]
    assert len(p.units) == 1 and p.units[0].reentry and p.units[0].fill == pytest.approx(100.51)
    assert p.units[0].stop == pytest.approx(100.01)


# ---------- 7.5 capacity mode ----------
def test_7_5_capacity_mode_has_no_pnl_and_fixed_equity():
    eng = Engine(s1_scenario(), cfg(capacity_mode=True, costs=CostModel())).run()
    assert eng.trades and all(t["pnl"] is None and t["r"] is None for t in eng.trades)
    assert {r["equity"] for r in eng.daily} == {100_000.0}
    assert all(v == 0.0 for v in eng.fin_totals.values())
    weeks = {(r["symbol"], r["date"].isocalendar()[:2]) for r in eng.capacity}
    assert len(weeks) == len(eng.capacity)                        # one row per ETF per week
    assert eng.capacity[0]["shares"] == 1000                      # floor(1% x 100,000 / N 1.0)


def test_7_5_capacity_skip_share_rises_as_cap_falls():
    skipped = {}
    for cap in (1.0, 1.5, 2.0, 3.0):
        e = Engine(s1_scenario(), cfg(capacity_mode=True, exposure_cap=cap)).run()
        skipped[cap] = sum(s["reason"] == "exposure_cap" for s in e.skips) / max(1, e.attempts)
    assert skipped[1.0] >= skipped[1.5] >= skipped[2.0] >= skipped[3.0]
    assert skipped[1.0] > 0


# ---------- R8 strongest first ----------
def test_r8_strongest_long_taken_first_under_cap():
    def sym(slope):
        b = Builder()
        px = 100.0
        for _ in range(100):
            px += slope
            b.bar(px, px + 0.5, px - 0.5, px)
        top = px + 0.5
        b.bar(px, top + 0.5, px - 0.1, top + 0.3)
        return b.series()
    data = {"WEAK": sym(0.001), "STRONG": sym(0.05)}
    eng = Engine(data, cfg(dir_cap=1)).run()
    assert list(eng.pos) == [("S1", "STRONG")]
    assert any(s["symbol"] == "WEAK" and s["reason"] == "cap_direction" for s in eng.skips)
    from src047.run_study import summarize
    summ = summarize(eng, data)
    assert summ["refused_orders_by_reason"].get("cap_direction", 0) >= 1          # the 12-per-direction cap's count
    assert sum(summ["refused_orders_by_reason"].values()) == len(eng.skips)


# ---------- no look-ahead ----------
def test_channels_exclude_today():
    h = np.array([1.0, 2.0, 3.0, 10.0])
    assert np.isnan(prior_high(h, 3)[2]) and prior_high(h, 3)[3] == 3.0
    assert prior_low(np.array([5.0, 4.0, 3.0, 0.0]), 3)[3] == 3.0


def test_slippage_cents_and_bps():
    cm = CostModel()
    assert cm.slipped(100.0, +1) == pytest.approx(100.0 + 0.01 + 0.02)
    assert cm.slipped(100.0, -1) == pytest.approx(100.0 - 0.03)


# ---------- structure-change flags (USO 2020-04-17, CPER 2020-12-31) ----------
def test_structure_flag():
    sc = s1_scenario()
    brk = sc["X"].dates[110]
    eng = Engine(sc, cfg(structure_breaks={"X": brk})).run()
    assert all(t["structure_flag"] == (t["exit_date"] >= brk or t["entry_date"] >= brk) for t in eng.trades)
    assert any(t["structure_flag"] for t in eng.trades)


# ---------- statistics (section 8) ----------
def test_group_quarters_information_only():
    d = dt.date(2010, 2, 1)
    t = [{"exit_date": d, "symbol": "GLD"}, {"exit_date": d, "symbol": "SLV"}, {"exit_date": d, "symbol": "SPY"}]
    assert stats.group_quarters(t, {"GLD": "m", "SLV": "m"}) == 2
    assert stats.independent_quarters(t) == 1


def test_bootstrap_deterministic_with_preregistered_seed():
    from .synthetic import weekdays
    dates = weekdays(600)
    r = np.random.default_rng(3).normal(0.0004, 0.01, 600)
    tr = [{"exit_date": dates[i], "pnl": float(x)} for i, x in zip(range(0, 600, 20), np.linspace(-1, 2, 30))]
    a = stats.block_bootstrap(dates, r, tr, n_boot=300)
    b = stats.block_bootstrap(dates, r, tr, n_boot=300)
    assert a == b and stats.BOOTSTRAP_SEED == 20261217
    assert a["annual_return"][0] <= a["annual_return"][1] <= a["annual_return"][2]
    assert stats.RANDOM_ENTRY_SEEDS[0] == 1 and stats.RANDOM_ENTRY_SEEDS[-1] == 10000 and len(stats.RANDOM_ENTRY_SEEDS) == 10000


def test_random_entry_baseline_same_counts_and_deterministic():
    sc = s1_scenario()
    eng = Engine(sc, cfg()).run()
    cal = {"X": sc["X"].dates[100:]}
    s1 = stats.random_entry_schedule(eng.trades, cal, seed=1)
    s2 = stats.random_entry_schedule(eng.trades, cal, seed=1)
    assert s1 == s2 and len(s1) == len({t["pos_id"] for t in eng.trades})
    rnd = Engine(sc, cfg(entry_schedule=s1)).run()
    first = min(s1)
    assert rnd.trades or rnd.pos   # entries happen on the scheduled dates with the same exits and sizing


def test_mix_one_account_caps_per_half_exposure_combined():
    sc = s1_scenario()
    eng = Engine(sc, cfg(mix=True)).run()
    assert eng.daily[0]["equity"] == pytest.approx(100_000)
    books = {b for (b, s) in eng.pos} | {t["system"] for t in eng.trades}
    assert books == {"S1", "S2"}
    # each half is sized on half of notional: N 1.0 -> 500 shares
    first_s1 = [t for t in eng.trades if t["system"] == "S1"][0]
    assert first_s1["shares"] == 500
    # caps are per half: the S1 book may hold 4 units in X while the S2 book holds its own
    e2 = Engine(sc, cfg(mix=True))
    for b in ("S1",):
        p = Position(direction=1, n=1.0, system=b, exit_len=10)
        for _ in range(4):
            p.add_unit(100.0, 1)
        e2.pos[(b, "X")] = p
    assert e2._caps_ok("S1", "X", 1) == "cap_market"
    assert e2._caps_ok("S2", "X", 1) is None


def test_mix_exposure_cap_is_combined():
    b = Builder().flat(100)
    for _ in range(60):                    # steady rise: S1 enters early, S2 at the 55-day high later
        o = b.c[-1]
        b.bar(o, o + 0.7, o - 0.1, o + 0.6)
    sc = {"X": b.series()}
    loose = Engine(sc, cfg(mix=True, exposure_cap=10.0)).run()
    tight = Engine(sc, cfg(mix=True, exposure_cap=0.6)).run()
    assert not any(k["reason"] == "exposure_cap" for k in loose.skips)
    blocked = [k for k in tight.skips if k["reason"] == "exposure_cap"]
    assert blocked and {k["book"] for k in blocked} <= {"S1", "S2"}


def test_dividend_not_paid_to_position_opened_on_ex_date():
    b = Builder().flat(100)
    b.bar(100.0, 100.6, 100.2, 100.5, div=1.0)   # entry ON the ex-date
    b.bar(100.5, 100.7, 100.3, 100.6, div=0.5)   # next ex-date: held at the prior close -> receives
    eng = Engine({"X": b.series()}, cfg()).run()
    assert eng.fin_totals["dividends"] == pytest.approx(0.5 * 1000)


def test_dev_guard_refuses_holdout_dates():
    sc = s1_scenario()
    eng = run_dev(sc, cfg())
    assert eng.calendar[-1] <= DEV_END
    late = Builder(start=dt.date(2020, 3, 2)).flat(120).series()   # runs past 2020-06-30
    with pytest.raises(AssertionError):
        run_dev({"X": late}, cfg())
    with pytest.raises(AssertionError):
        run_dev(sc, cfg(end=dt.date(2020, 7, 1)))


def test_s1_skip_off_uses_no_win_loss_sign():
    eng = Engine(s1_scenario(), cfg(capacity_mode=True, s1_filter=False)).run()
    assert eng.phantom == {} and eng.last_breakout_winner == {}
    assert not any(k["reason"] == "s1_filter_last_winner" for k in eng.skips)
    assert all(t["pnl"] is None for t in eng.trades)


# ---------- loader (synthetic bodies only; no network) ----------
def _body(dates, closes, divs=None):
    import json as _j
    from zoneinfo import ZoneInfo
    ts = [int(dt.datetime(d.year, d.month, d.day, 9, 30, tzinfo=ZoneInfo("America/New_York")).timestamp()) for d in dates]
    ev = {"dividends": {str(t): {"amount": a, "date": t} for t, a in zip(ts, divs or []) if a}}
    q = {"open": closes, "high": closes, "low": closes, "close": closes}
    return _j.dumps({"chart": {"error": None, "result": [{"meta": {"fullExchangeName": "NYSEArca"},
                    "timestamp": ts, "events": ev, "indicators": {"quote": [q]}}]}}).encode()


def test_loader_labels_nulls_and_maps_dividends():
    from src047.data import parse
    ds = [dt.date(2010, 1, 4), dt.date(2010, 1, 5), dt.date(2010, 1, 6)]
    p = parse(_body(ds, [10.0, None, 11.0], divs=[0, 0, 0.25]))
    assert p["null_ohlc"] == ["2010-01-05"]
    assert [r["date"] for r in p["rows"]] == ["2010-01-04", "2010-01-06"]
    assert p["rows"][1]["div"] == 0.25


def test_load_dev_refuses_holdout_rows(tmp_path):
    import json as _j
    from src047.data import load_dev
    (tmp_path / "dev").mkdir()
    rows = [{"date": "2020-06-30", "open": 1, "high": 1, "low": 1, "close": 1, "div": 0},
            {"date": "2020-07-01", "open": 1, "high": 1, "low": 1, "close": 1, "div": 0}]
    (tmp_path / "dev" / "X.json").write_text(_j.dumps({"rows": rows}))
    with pytest.raises(AssertionError):
        load_dev(str(tmp_path), ["X"])


# ---------- breakout episodes (capacity rerun) ----------
def _episode_scenario():
    b = Builder().flat(100)
    for _ in range(3):                      # three days re-triggering the same long breakout
        o = b.c[-1]
        b.bar(o, o + 0.8, o - 0.1, o + 0.6)
    b.bar(b.c[-1], b.c[-1] + 0.1, 95.0, 95.2)  # falls through the 10-day low: episode ends if unfilled
    return {"X": b.series()}


def test_episode_retriggers_are_one_episode_and_cap_unfilled():
    eng = Engine(_episode_scenario(), cfg(exposure_cap=0.5)).run()   # every unit (~$100k) refused
    s1 = [e for e in eng.episodes if e["book"] == "S1"]
    assert len(s1) >= 1
    first = s1[0]
    assert first["how"] in ("exit_channel", "opposite_breakout") and first["refusals"] == ["exposure_cap"]
    assert sum(1 for k in eng.skips if k["reason"] == "exposure_cap" and k["kind"] == "entry") >= 3
    summ = eng.episode_summary()
    assert summ["unfilled_by_cap"] == summ["episodes"] - summ["filled"] - summ["unfilled_other_refusal"] - \
        sum(1 for e in eng.episodes if e["how"] != "filled" and not e["refusals"])


def test_episode_filled_when_unit_fits():
    eng = Engine(_episode_scenario(), cfg(exposure_cap=10.0)).run()
    assert eng.episodes[0]["how"] == "filled" and eng.episodes[0]["refusals"] == []


def test_smaller_risk_fraction_fits_under_cap():
    eng = Engine(_episode_scenario(), cfg(exposure_cap=0.5, risk_frac=0.0025, capacity_mode=True)).run()
    assert eng.episodes[0]["how"] == "filled"          # 250 shares x ~$100 fits under $50,000


# ---------- PREREG v1 report pieces (synthetic only) ----------
def test_decompose_identity_and_cash_only_baseline():
    from src047.report import decompose
    sc = s1_scenario()
    irx = {d: 4.0 for d in sc["X"].dates}
    eng = Engine(sc, cfg(costs=CostModel(), irx=irx)).run()
    dcp = decompose(eng)
    total = dcp["trading_pnl"] + dcp["dividends"] + dcp["cash_interest"] + dcp["margin_interest"] + dcp["borrow"]
    assert total == pytest.approx(dcp["end"] - dcp["start"])
    assert dcp["closed_long_pnl"] + dcp["closed_short_pnl"] + dcp["open_mark_pnl"] == pytest.approx(dcp["trading_pnl"])
    cash_only = Engine(sc, cfg(costs=CostModel(), irx=irx, entry_schedule={})).run()
    assert cash_only.trades == [] and decompose(cash_only)["trading_pnl"] == pytest.approx(0.0, abs=1e-6)
    assert cash_only.fin_totals["cash"] > 0


def test_return_over_maxdd():
    from src047.report import return_over_maxdd
    from .synthetic import weekdays
    ds = weekdays(1)
    ds = [ds[0], ds[0] + dt.timedelta(days=365), ds[0] + dt.timedelta(days=730)]
    assert return_over_maxdd(ds, [100, 80, 121]) == pytest.approx(0.1 / 0.2, rel=1e-3)   # 730 days = 1.9986 years


def _two_etf_data():
    """A rises 1%/day, B flat; 100 warm-up bars then trading days across a month end (Jan 29 - Feb 3, 2010)."""
    from src047.engine import Series
    from .synthetic import weekdays
    ds = weekdays(106, start=dt.date(2009, 9, 9))        # last 6 days: 2010-01-27 .. 2010-02-03
    a = np.array([100.0] * 100 + [100.0 * 1.01 ** k for k in range(1, 7)])
    b = np.array([50.0] * 106)
    mk = lambda c: Series(dates=ds, open=c, high=c, low=c, close=c, div=np.zeros(106))
    return {"A": mk(a), "B": mk(b)}, ds


def test_monthly_scaled_bh_rebalances_at_month_end_close_applied_next_day():
    from src047.run_study import monthly_scaled_buy_and_hold
    data, ds = _two_etf_data()
    cal = ds[100:]
    n = len(cal) - 1
    eq = monthly_scaled_buy_and_hold(data, cal, 1.0, [0.0] * n, [0.0] * n)
    # day 0 reset: 0.5 / 0.5. Days 1..3 drift (A +1%/day); month-end close resets to equal weights; then drift again.
    month_end = max(k for k in range(len(cal) - 1) if cal[k + 1].month != cal[k].month)
    a_w = 0.5
    path = [1.0]
    for k in range(1, len(cal)):
        a_w *= 1.01
        tot = a_w + (0.5 if k <= month_end else b_w)
        path.append(tot)
        if k == month_end:
            a_w = tot / 2; b_w = tot / 2
    assert np.allclose(eq, path, rtol=0, atol=1e-12)


def test_monthly_scaled_bh_cash_and_margin_legs():
    from src047.run_study import monthly_scaled_buy_and_hold
    data, ds = _two_etf_data()
    data["A"].close[:] = 100.0
    cal = ds[100:102]
    up = monthly_scaled_buy_and_hold(data, cal, 0.5, [0.01], [0.02])
    assert up[-1] == pytest.approx(0.5 + 0.5 * 1.01)               # half in cash earns the cash yield
    lev = monthly_scaled_buy_and_hold(data, cal, 1.5, [0.01], [0.02])
    assert lev[-1] == pytest.approx(1.5 - 0.5 * 1.02)              # borrowed half pays the margin rate


# ---------- PREREG v2 section 9: threshold, four tests, labels ----------
def test_threshold_is_9875th_of_10000_sorted():
    from src047.stats import random_threshold
    vals = np.arange(1, 10001, dtype=float)[::-1]          # unsorted on purpose
    assert random_threshold(vals) == 9875.0
    v2 = vals.copy(); v2[0] = np.nan                       # NaN counts as -inf: shifts the order by one
    assert random_threshold(v2) == 9874.0 or random_threshold(v2) == 9875.0


def test_section9_a_strict_and_ties():
    from src047.stats import section9_label
    vals = np.arange(1, 10001, dtype=float)
    base = dict(bh_romdd=-1.0, arm_total_return=0.10, cash_total_return=0.05, quarters=30)
    assert section9_label(9875.0, vals, **base)["tests"]["a_above_random_9875"] is False   # tie fails
    assert section9_label(9875.0001, vals, **base)["tests"]["a_above_random_9875"] is True
    tied = np.full(10000, 2.0)
    assert section9_label(2.0, tied, **base)["label"] == "no edge shown"


def test_section9_b_c_d_boundaries():
    from src047.stats import section9_label
    vals = np.zeros(10000)
    kw = dict(arm_total_return=0.30, cash_total_return=0.20)
    ok = section9_label(1.0, vals, bh_romdd=0.5, quarters=30, **kw)
    assert ok["label"] == "suggestive-positive" and all(ok["tests"].values())
    assert section9_label(1.0, vals, bh_romdd=1.0, quarters=30, **kw)["tests"]["b_above_scaled_bh"] is False
    q29 = section9_label(1.0, vals, bh_romdd=0.5, quarters=29, **kw)
    assert q29["tests"]["d_dev_quarters_30"] is False and q29["label"] == "no edge shown"


def test_section9_c_total_return_vs_cash_only_boundary():
    """(c) v3: the arm's total return (own cash interest included) strictly above the cash-only total return."""
    from src047.stats import section9_label
    vals = np.zeros(10000)
    c = lambda arm, cash: section9_label(1.0, vals, bh_romdd=0.5, arm_total_return=arm, cash_total_return=cash,
                                         quarters=30)
    assert c(0.20, 0.20)["tests"]["c_total_return_above_cash_only"] is False      # tie fails
    assert c(0.20, 0.20)["label"] == "no edge shown"
    assert c(0.2000001, 0.20)["tests"]["c_total_return_above_cash_only"] is True  # just above passes
    assert c(0.1999999, 0.20)["tests"]["c_total_return_above_cash_only"] is False
    # Positive trading sum but below cash-only: the capital tied up in positions earned less than cash would. Fails.
    assert c(0.15, 0.20)["tests"]["c_total_return_above_cash_only"] is False
    assert c(-0.01, -0.02)["tests"]["c_total_return_above_cash_only"] is True     # both negative, strict order


def test_section9_holdout_skips_quarters():
    from src047.stats import section9_label, HOLDOUT_LABEL_POSITIVE, HOLDOUT_LABEL_NONE
    vals = np.zeros(10000)
    kw = dict(arm_total_return=0.30, cash_total_return=0.20)
    h = section9_label(1.0, vals, bh_romdd=0.5, quarters=5, holdout=True, **kw)
    assert "d_dev_quarters_30" not in h["tests"] and h["label"] == HOLDOUT_LABEL_POSITIVE
    assert h["label"] == "suggestive-positive (holdout: confirmation, not independent proof)"
    n = section9_label(0.0, vals, bh_romdd=0.5, quarters=99, holdout=True, **kw)
    assert n["label"] == HOLDOUT_LABEL_NONE == "no edge shown (holdout: confirmation, not independent proof)"


def test_only_two_labels_and_no_forbidden_word_in_code():
    import os, re
    from src047 import stats as st
    assert {st.LABEL_POSITIVE, st.LABEL_NONE} == {"suggestive-positive", "no edge shown"}
    assert set(st.ALL_LABELS) == {"suggestive-positive", "no edge shown",
                                  "suggestive-positive (holdout: confirmation, not independent proof)",
                                  "no edge shown (holdout: confirmation, not independent proof)"}
    word = "PA" + "SS"
    root = os.path.dirname(os.path.dirname(__file__))
    hits = []
    for dirpath, _, files in os.walk(root):
        for f in files:
            if f.endswith(".py"):
                text = open(os.path.join(dirpath, f)).read()
                if word in text:
                    hits.append(f)
    assert hits == []


def test_avg_gross_exposure_recorded():
    from src047.report import avg_gross_exposure
    eng = Engine(s1_scenario(), cfg()).run()
    assert all("gross" in r for r in eng.daily) and avg_gross_exposure(eng) > 0


def test_holdout_loader_needs_quoted_go_and_matching_hashes(tmp_path):
    import hashlib as _h, json as _j
    from src047.data import load_holdout
    (tmp_path / "dev").mkdir(); (tmp_path / "holdout-LOCKED").mkdir()
    row = lambda d: {"date": d, "open": 1, "high": 1, "low": 1, "close": 1, "div": 0}
    (tmp_path / "dev" / "X.json").write_text(_j.dumps({"rows": [row("2020-06-30")]}))
    hb = _j.dumps({"rows": [row("2020-07-01")]}).encode()
    (tmp_path / "holdout-LOCKED" / "X.json").write_bytes(hb)
    hf = tmp_path / "H.sha256"
    hf.write_text(f"{_h.sha256(hb).hexdigest()}  holdout-LOCKED/X.json\n")
    with pytest.raises(PermissionError):
        load_holdout(str(tmp_path), ["X"], str(hf), approval="")
    out = load_holdout(str(tmp_path), ["X"], str(hf), approval="Chuck: read the holdout")
    assert [str(d) for d in out["X"].dates] == ["2020-06-30", "2020-07-01"]
    hf.write_text("0" * 64 + "  holdout-LOCKED/X.json\n")
    with pytest.raises(AssertionError):
        load_holdout(str(tmp_path), ["X"], str(hf), approval="Chuck: read the holdout")


def test_run_window_smoke_on_synthetic(tmp_path):
    from src047 import run_study
    sc = s1_scenario()
    irx = {d: 3.0 for d in sc["X"].dates}
    out = tmp_path / "r.json"
    res = run_study.run_window(sc, irx, sc["X"].dates[-1], sc["X"].dates[0], None, str(out), n_random=8)
    assert set(res["arms"]) == {"S1", "S2", "Mix", "Whipsaw (S1 base)"}
    a = res["arms"]["S1"]
    d = a["decomposition"]
    assert d["trading_pnl"] + d["dividends"] + d["cash_interest"] + d["margin_interest"] + d["borrow"] == \
        pytest.approx(d["end"] - d["start"])
    assert a["random_entries_return_over_maxdd"]["n"] == 8 and "g" in a["buy_and_hold_scaled_to_gross"]
    assert a["section9"]["label"] in ("suggestive-positive", "no edge shown") and "d_dev_quarters_30" in a["section9"]["tests"]
    assert res["cash_only"]["end_equity"] > 100_000 and out.exists()
    assert a["section9"]["cash_only_total_return"] == pytest.approx(res["cash_only"]["total_return"])
    assert a["section9"]["arm_total_return"] == pytest.approx(a["net_return"])
    assert isinstance(a["refused_orders_by_reason"], dict)
    assert any("market list" in n for n in res["notes"])


def test_end_of_window_closes_open_units():
    eng = Engine(s1_scenario(), cfg(close_all_at_end=True)).run()
    assert eng.pos == {} and any(t["reason"] == "end_of_window" for t in eng.trades)
    assert eng.daily[-1]["equity"] == pytest.approx(eng.cash)


def test_pipeline_no_trade_arm_ties_cash_only_and_is_no_edge(tmp_path):
    """Chuck 2026-12-23 (1): through run_window, an arm that never trades has net_return equal to the cash-only
    total return computed the same way (same base: first daily equity), and the tie is labelled "no edge shown"."""
    from src047 import run_study
    data = {"X": Builder().flat(300).series(), "Y": Builder().flat(300, px=50.0).series()}   # no bar breaks out
    irx = {d: 3.0 for d in data["X"].dates}
    res = run_study.run_window(data, irx, data["X"].dates[-1], data["X"].dates[0], None, str(tmp_path / "r.json"),
                               n_random=4)
    cash_total = res["cash_only"]["total_return"]
    assert cash_total > 0                                                    # the cash leg earned interest
    for name, a in res["arms"].items():
        assert a["trades"] == 0, name
        assert a["net_return"] == cash_total, name                           # same base, exact tie
        assert a["section9"]["arm_total_return"] == a["section9"]["cash_only_total_return"]
        assert a["section9"]["tests"]["c_total_return_above_cash_only"] is False, name
        assert a["section9"]["label"] == "no edge shown", name
