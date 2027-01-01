"""The approved swing table on made-up prices. GT numbers are the approved table's acceptance cases; W, T and A numbers are the
table's rows. ref: SRC-047-S."""
import datetime as dt
import math

import numpy as np
import pytest

from src047p.market import Contract, Market
from src047p.tests.synthetic import contract, flat, random_universe, spec, until, weekdays
from src047s.engine import Config, Engine, Universe
from src047s.swing import DOWN, UP, swing_days

G1 = [(20, 18), (21, 19), (22, 20)]
G3 = G1 + [(24, 21), (23, 20.5), (22.5, 20)]
G4 = G3 + [(21, 19.5), (22, 20.5), (23, 21)]
G7 = [(30, 28), (31, 29), (32, 30), (31, 29), (30, 28), (31, 28.5), (32, 29), (31.5, 28.2), (30, 27.5)]


def swings(rows):
    return swing_days([h for h, _ in rows], [l for _, l in rows])


def make(rows, lead=0, slippage=False, bars=None, sp=None, **kw):
    """high/low rows, opened and closed at the middle unless a row has four numbers (open, high, low, close)."""
    full = [r if len(r) == 4 else ((r[0] + r[1]) / 2, r[0], r[1], (r[0] + r[1]) / 2) for r in rows]
    b = None if bars is None else {lead + k: v for k, v in bars.items()}
    return Market(sp or spec(), [contract("A", full, bars=b, **kw)])


def account(markets, slippage=False, **kw):
    return Engine(Universe(markets, slippage), Config(slippage=slippage, **kw))


def ready(rows):
    return Universe([make(rows)], False).m["CL"].contracts[0]


# ---- swings (GT-01 to GT-04, GT-08 to GT-11) -------------------------------------------------------------------
def test_gt01_gt02_up_on_the_second_higher_high():
    assert [s[0] for s in swings(G1)] == [None, None, UP]
    assert swings(G1 + [(21.5, 19.5), (22.5, 20.5)])[-1][0] == UP


def test_gt03_gt04_peak_and_valley_are_fixed_when_the_swing_turns():
    a = swings(G4)
    assert a[4][0] == UP and a[5][:2] == (DOWN, 24)
    assert a[7][0] == DOWN and math.isnan(a[7][2]) and a[8] == (UP, 24, 19.5)


def test_gt08_inside_bar_restarts_the_count():
    a = swings([(20, 18), (21, 19), (20.5, 19.2), (21.5, 19.5), (22, 20)])
    assert [s[0] for s in a] == [None, None, None, None, UP]


def test_gt09_outside_bar_is_ignored_but_can_set_the_extreme():
    a = swings(G1 + [(23, 19.5), (22.5, 19)])
    assert a[-1][0] == UP
    assert swings(G1 + [(23, 19.5), (22.5, 19), (22, 18.5)])[-1][:2] == (DOWN, 23)


def test_w04_outside_bar_pauses_the_count():
    assert swings([(20, 18), (21, 19), (22, 18.5), (23, 20)])[-1][0] == UP


def test_gt10_gt11_lows_need_not_rise_and_two_bars_are_enough():
    assert swings([(20, 18), (21, 18), (22, 18)])[-1][0] == UP
    assert swings(G1 + [(23, 21)])[2][0] == UP


def test_w01_equal_highs_do_not_count():
    assert [s[0] for s in swings([(20, 18), (21, 19), (21, 19), (22, 20)])] == [None] * 4


def plain(rows):
    """The same rules written again from the table's words, day by day from scratch, as a second opinion."""
    out = []
    for n in range(1, len(rows) + 1):
        swing, peak, valley, run, start = None, math.nan, math.nan, "", 0
        for i in range(1, n):
            (h0, l0), (h, l) = rows[i - 1], rows[i]
            kind = "o" if h > h0 and l < l0 else "u" if h > h0 else "d" if l < l0 else "i"
            run = run if kind == "o" else "" if kind == "i" else (run + kind if run[-1:] in ("", kind) else kind)
            if run.startswith("uu") and swing != "up":
                if swing == "down":
                    lows = [x[1] for x in rows[start:i + 1]]
                    valley = min(lows)
                    start += lows.index(valley) + 1
                swing = "up"
            if run.startswith("dd") and swing != "down":
                if swing == "up":
                    highs = [x[0] for x in rows[start:i + 1]]
                    peak = max(highs)
                    start += highs.index(peak) + 1
                swing = "down"
        out.append((swing, peak, valley))
    return out


@pytest.mark.parametrize("seed", range(20))
def test_swings_match_a_second_writing_of_the_rules(seed):
    rng = np.random.default_rng(seed)
    mid = np.cumsum(rng.integers(-2, 3, 120))
    rows = [(int(m + a), int(m - b)) for m, a, b in zip(mid, rng.integers(0, 4, 120), rng.integers(0, 4, 120))]
    name = {None: None, UP: "up", DOWN: "down"}
    for (s, p, v), (s2, p2, v2) in zip(swings(rows), plain(rows)):
        assert name[s] == s2 and np.array_equal([p, v], [p2, v2], equal_nan=True)


def test_w06_a_leg_starts_the_day_after_the_level_before_it():
    rows = G1 + [(21.5, 19), (21, 18), (30, 10), (24, 12), (25, 13), (26, 14)]
    assert swings(rows)[-1][0] == UP and swings(rows)[-1][2] == 10
    assert swings(rows + [(25, 13), (24, 12)])[-1][:2] == (DOWN, 26)                   # not 30, the high of the valley's day


# ---- trend (GT-05 to GT-07) --------------------------------------------------------------------------------------
def test_gt05_gt06_trend_turns_one_tick_past_the_peak_not_at_it():
    assert ready(G4 + [(24.5, 22)]).trend[-1] == UP
    assert ready(G4 + [(24, 22)]).trend[-1] is None
    assert ready(G4 + [(24.01, 22)]).trend[-1] == UP


def test_gt07_trend_turns_down_below_the_valley():
    t = ready(G7).trend
    assert t[-2] is None and t[-1] == DOWN


def test_t04_no_trend_until_both_levels_are_fixed():
    assert ready(G3 + [(30, 20.5)]).trend[-1] is None


def test_w07_a_level_is_usable_from_the_day_after_it_is_fixed():
    r = ready(G4 + [(23, 21)])
    assert math.isnan(r.exit_level("SW", 0, 8)) and r.exit_level("SW", 0, 9) == 19.49 and r.e20[0][9] == 24.01


# ---- trades. LEAD gives N = 2 and leaves peak 24, valley 19.5 fixed, with no trend yet ------------------------------
LEAD = [(21, 19)] * 70 + [(20.9, 18.9), (21.9, 19.9), (22.9, 20.9), (24, 22), (23, 21), (21.5, 19.5), (22, 20), (23, 21)]
D0 = len(LEAD)


def run(extra, bars=None, upto=None, sp=None, **kw):
    m = make(LEAD + extra, bars=None if bars is None else {D0 + k: v for k, v in bars.items()}, sp=sp)
    e = account([m], **kw)
    for d in e.cal[:D0 + (len(extra) if upto is None else upto)]:
        e.day(d)
    return e


def test_a01_buy_one_tick_past_the_peak_with_a_2n_stop():
    p = run([(23.5, 24.05, 23.4, 24.0)]).pos["CL"]
    assert (p.side, round(p.units[0].fill, 6)) == (0, 24.01)
    assert p.units[0].stop == pytest.approx(24.01 - 2 * p.n) and 1.5 < p.n < 2.5
    assert run([(23.5, 24.0, 23.4, 24.0)]).pos == {}


def test_a01_a_gap_past_the_peak_fills_at_the_open():
    assert run([(24.5, 24.6, 24.3, 24.5)]).pos["CL"].units[0].fill == 24.5


def test_slippage_is_one_tick():
    assert round(run([(23.5, 24.05, 23.4, 24.0)], slippage=True).pos["CL"].units[0].fill, 6) == 24.02


# long at 24.01, then a pullback that fixes a higher valley at 23.2 and a peak at 25; then the break
CLIMB = [(23.5, 24.05, 23.4, 24.0), (24.0, 25.0, 23.9, 24.6), (24.5, 24.6, 23.5, 23.8), (23.8, 24.3, 23.2, 24.0),
         (24.0, 24.4, 23.4, 24.2), (24.2, 24.6, 23.6, 24.4)]


def test_a02_a03_a04_the_valley_break_closes_the_long_and_opens_the_short_at_one_price():
    e = run(CLIMB + [(23.9, 24.0, 23.1, 23.15)])
    t = e.trades[-1]
    assert (t["dir"], t["reason"]) == (1, "channel") and round(t["exit"], 6) == 23.19
    p = e.pos["CL"]
    assert p.side == 1 and round(-p.units[0].fill, 6) == 23.19 and p.entry_date == t["exit_date"]
    assert run(CLIMB + [(23.9, 24.0, 23.2, 23.3)]).pos["CL"].side == 0                # touching the valley isn't a break


def test_a09_an_hour_through_both_levels_only_exits():
    e = run(CLIMB + [(24.9, 25.1, 23.1, 24.0)], bars={6: [(24.9, 25.1, 23.1)]})
    assert e.pos == {} and {t["dir"] for t in e.trades} == {1}
    assert e.skips[-1]["reason"] == "both_levels_same_hour"
    e = run(CLIMB + [(24.9, 25.1, 23.1, 24.0)], bars={6: [(24.9, 25.1, 23.6), (23.6, 23.7, 23.1)]})
    assert e.pos["CL"].side == 1                                                        # two hours: the order is known


def test_reading_4_the_old_trend_is_over_after_an_hour_through_both_levels():
    both = CLIMB + [(24.9, 25.1, 23.1, 24.0)]
    r = run(both).u.m["CL"].contracts[0]
    assert r.trend[-2:] == [UP, DOWN]
    e = run(both + [(24.0, 25.2, 23.9, 25.1)])                                         # so passing the peak is a new trend change
    assert e.pos["CL"].side == 0 and round(e.pos["CL"].units[0].fill, 6) == 25.01


def test_reading_2_every_trend_change_is_tried_and_every_refusal_logged():
    hours = [(23.5, 24.1, 23.4), (24.0, 24.0, 19.4), (19.7, 24.1, 19.6)]
    e = run([(23.5, 24.1, 19.4, 24.0)], bars={0: hours}, start_equity=1000.0)
    assert [(x["dir"], x["reason"]) for x in e.skips] == [(1, "zero_contracts"), (-1, "zero_contracts"), (1, "zero_contracts")]


def test_a07_a_stopped_trade_waits_for_the_next_trend_change():
    fall = [(23.5, 24.05, 23.4, 24.0), (21.0, 21.1, 19.6, 20.8)]                      # through the stop, not the valley
    e = run(fall + [(23.0, 25.5, 22.9, 25.4)])
    assert [t["reason"] for t in e.trades] == ["stop"] and e.pos == {}
    e = run(fall + [(20.0, 20.1, 19.4, 19.45)])                                        # the valley breaks later: sell
    assert e.pos["CL"].side == 1 and round(-e.pos["CL"].units[0].fill, 6) == 19.49


def test_a06_adds_and_stops_are_the_controls():
    p = run([(23.5, 28.5, 23.4, 28.4)]).pos["CL"]
    f = [u.fill for u in p.units]
    want = [24.01]                                                                      # each add at the first real price past 1/2 N
    for _ in range(3):
        want.append(math.ceil(round((want[-1] + p.n / 2) * 100, 6)) / 100)
    assert np.allclose(f, want) and all(p.stop_price(u) == pytest.approx(math.floor(round(u.stop * 100, 6)) / 100) for u in p.units)
    assert p.units[-1].stop == pytest.approx(f[-1] - 2 * p.n)


def test_a08_no_skip_after_a_winner_and_a_config_of_its_own():
    with pytest.raises(ValueError):
        Config(system="S1")
    e = run([(23.5, 24.05, 23.4, 24.0)])
    assert not [s for s in e.skips if s["reason"] in ("last_breakout_won", "no_finished_breakout")]
    assert e.cfg.start_equity == 1_000_000


def test_a03_the_reversal_stays_on_the_month_that_was_held():
    """Two months break the same hour. The other one is more active and weaker, so the control would pick it for a new sale."""
    rows = [r if len(r) == 4 else ((r[0] + r[1]) / 2, r[0], r[1], (r[0] + r[1]) / 2)
            for r in LEAD + CLIMB + [(23.9, 24.0, 23.1, 23.15)]]
    n = len(rows)
    weak = [(o + 40 - i * .01, h + 40 - i * .01, l + 40 - i * .01, c + 40 - i * .01) for i, (o, h, l, c) in enumerate(rows)]
    late = dt.timedelta(days=500)
    m = Market(spec(), [contract("A", rows, volume=1000.0), contract("B", weak, weekdays(n)[-1] + late, volume=900.0)])
    e = account([m])
    for d in e.cal[:-1]:
        e.day(d)
    assert e.held["CL"].name == "A" and e.u.m["CL"].pick[1][n - 1].name == "B"
    e.day(e.cal[-1])
    b = e.u.m["CL"].contracts[1]
    assert e.pos["CL"].side == 1 and e.held["CL"].name == "A" and b.turns.get((e.cal[-1], b.bars(n - 1, 0)[0][0])) == DOWN


def test_nothing_opens_in_the_last_three_weekdays_of_a_month():
    last = weekdays(D0 + 10)[D0 + 6 + 3]
    m = make(LEAD + CLIMB + [(23.9, 24.0, 23.1, 23.15)], last_trade=last)
    e = account([m])
    for d in e.cal[:D0 + 6]:
        e.day(d)
    assert e.pos["CL"].side == 0
    e.day(e.cal[D0 + 6])
    assert e.pos == {} and e.skips[-1]["reason"] == "month_ending"


# ---- random markets ------------------------------------------------------------------------------------------------
KEYS = ("symbol", "dir", "entry_date", "exit_date", "entry", "exit", "contracts", "pnl", "reason")


def rows(e):
    return [tuple(t[k] for k in KEYS) for t in e.trades]


@pytest.mark.parametrize("seed", range(3))
def test_no_look_ahead(seed):
    ms = random_universe(seed, n=420)
    full = account(ms, True)
    full.run()
    end = full.cal[300]
    cut = account(until(ms, end), True)
    for d in cut.cal:
        cut.day(d)
    assert cut.daily == full.daily[:len(cut.daily)] and len(full.trades) > 50
    assert rows(cut) == rows(full)[:len(cut.trades)]


def mirror(ms, top=8000.0):
    out = []
    for m in ms:
        cs = [Contract(c.name, c.dates, top - c.open, top - c.low, top - c.high, top - c.close, c.volume, c.last_trade,
                       c.first_notice, [np.column_stack([b[:, 0], top - b[:, 1], top - b[:, 3], top - b[:, 2]])
                                        for b in c.bars]) for c in m.contracts]
        out.append(Market(m.spec, cs))
    return out


def test_a04_shorts_mirror_longs():
    ms = random_universe(5, n=420, syms=("CL", "ZB"))
    a, b = account(ms, True).run(), account(mirror(ms), True).run()
    assert len(a.trades) == len(b.trades) > 20
    for x, y in zip(a.trades, b.trades):
        assert x["dir"] == -y["dir"] and x["entry_date"] == y["entry_date"] and x["exit_date"] == y["exit_date"]
        assert x["entry"] == pytest.approx(8000 - y["entry"]) and x["pnl"] == pytest.approx(y["pnl"], abs=1e-3)


@pytest.mark.parametrize("seed", range(3))
def test_every_trade_starts_at_a_trend_change_and_rolls_agree_with_it(seed):
    u = Universe(random_universe(seed, n=420), True)
    e = Engine(u, Config()).run()
    turned = {(s, d, side) for s, rm in u.m.items() for r in rm.contracts for (d, _), side in r.turns.items()}
    assert all((t["symbol"], t["pos_entry_date"], 0 if t["dir"] == 1 else 1) in turned for t in e.trades)
    by = {(s, r.name): r for s, rm in u.m.items() for r in rm.contracts}
    taken = [x for x in e.rolls if x["taken"]]
    for x in taken:
        assert by[x["symbol"], x["to"]].trend[by[x["symbol"], x["to"]].idx[x["date"]]] is not None
    exits = {(t["symbol"], t["exit_date"], -t["dir"]) for t in e.trades if t["reason"] == "channel"}
    entries = {(t["symbol"], t["pos_entry_date"], t["dir"]) for t in e.trades}
    refused = {(x["symbol"], x["date"]) for x in e.skips}
    missed = [x for x in exits - entries if x[:2] not in refused]
    assert not missed and len(exits & entries) > 10                                    # a break reverses, or says why not
    assert e.closed == pytest.approx(1_000_000 + sum(t["pnl"] for t in e.trades))


def test_the_control_is_untouched():
    from src047p import engine as c
    ms = random_universe(1, n=300, syms=("CL", "GC"))
    a = c.Engine(c.Universe(ms), c.Config(system="S2")).run()
    account(ms, True).run()
    b = c.Engine(c.Universe(ms), c.Config(system="S2")).run()
    assert rows(a) == rows(b)
