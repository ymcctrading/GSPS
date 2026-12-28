"""One or more tests per rule id of the 20-rule list, on made-up data only."""
import numpy as np
import pytest

from src047f.market import EPOCH, Contract, Market
from src047f.tests.synthetic import contract, flat, random_universe, spec
from src047g.engine import Config, Engine, Universe, pivots, stop_level

N0 = 70
BASE = flat(N0, 28.29, 1.20)                                # 20- and 55-day breakout 28.30 / 27.08, ATR 1.20
TWO = flat(30, 29.29, 1.20) + flat(40, 28.29, 1.20)         # 20-day breakout 28.30, 55-day 29.30
UP = (28.0, 28.4, 27.9, 28.35)                              # buys at 28.30 and is not stopped that day


def neg(rows):
    return [(-o + 100, -l + 100, -h + 100, -c + 100) for o, h, l, c in rows]


def eng(rows, bars=None, short=False, scope="market", slippage=False, **kw):
    """short=True mirrors the prices, so every rule can be checked on the other side with the same numbers."""
    b = None if bars is None else {N0 + k: v for k, v in bars.items()}
    if short:
        rows = neg(rows)
        b = b and {k: [(100 - o, 100 - l, 100 - h) for o, h, l in v] for k, v in b.items()}
    m = Market(spec(), [contract("CLA", rows, bars=b)])
    return Engine(Universe([m], slippage), Config(scope=scope, slippage=slippage, commission=0.0, **kw))


def walk(e, a, b=None):
    for d in e.cal[a:None if b is None else b + 1]:
        e._walk_day(d)
        e._roll_all(d)
        e._mark(d)
    return e


def unit(e, k=0, sym="CL"):
    return e.open[sym].units[k]


def level(e, day, k=0):
    t, r = e.open["CL"], e.held["CL"]
    return stop_level(t.units[k], r, t.side, day, e.cal[day])


def px(x, short):
    """Signed price of the mirrored case."""
    return x - 100 if short else x


both = pytest.mark.parametrize("short", [False, True])


# ---- entries -------------------------------------------------------------------------------------------------
@both
def test_e1_buys_one_tick_beyond_the_prior_20_days(short):
    e = walk(eng(BASE + [UP], short=short), 0)
    assert e.open["CL"].side == int(short) and unit(e).base == pytest.approx(px(28.30, short))
    assert not walk(eng(BASE + [(28.0, 28.29, 27.9, 28.2)], short=short), 0).open


def test_e1_gap_fills_at_the_open():
    assert unit(walk(eng(BASE + [(28.7, 28.9, 28.6, 28.8)]), 0)).base == 28.7


@both
@pytest.mark.parametrize("last,ok", [(None, True), ("other_loss", True), ("other_win", False), ("other_even", False),
                                     ("same_win", True), ("same_loss", True)])
def test_e2_e5_reversing_needs_a_prior_loss(last, ok, short):
    e = walk(eng(TWO + [UP], short=short), 0, N0 - 1)
    if last:
        who, how = last.split("_")
        s = int(short)
        e.last["CL"] = (s if who == "same" else 1 - s, {"win": 500.0, "loss": -500.0, "even": 0.0}[how])
    walk(e, N0)
    assert ("CL" in e.open) is ok
    assert [x["reason"] for x in e.skips] == ([] if ok else ["no_losing_trade_before_reversal"])


@both
def test_e3_always_enters_on_a_55_bar_breakout(short):
    e = walk(eng(TWO + [(28.0, 29.5, 27.9, 29.4)], bars={0: [(28.0, 28.9, 28.0), (28.9, 29.5, 28.9)]}, short=short),
             0, N0 - 1)
    e.last["CL"] = (1 - int(short), 500.0)
    e.ban[("CL", int(short))] = 10 ** 6
    walk(e, N0)
    assert unit(e).base == pytest.approx(px(29.30, short))


# ---- stops ---------------------------------------------------------------------------------------------------
DAY1 = [(28.0, 28.5, 28.0), (28.2, 28.2, 27.6), (27.7, 28.45, 27.7), (28.4, 28.6, 28.35)]


@both
def test_s1_half_atr_stop_and_reentry_on_a_new_intraday_high(short):
    e = walk(eng(BASE + [(28.0, 28.6, 27.6, 28.5)], bars={0: DAY1}, short=short), 0)
    u = unit(e)
    assert u.realized == pytest.approx(-0.60) and u.base == pytest.approx(px(28.51, short))
    assert len(e.open["CL"].units) == 1 and e.trades == []


def test_s1_no_reentry_without_a_new_high_and_none_the_next_day():
    e = walk(eng(BASE + [(28.0, 28.5, 27.6, 28.4), (28.0, 28.2, 27.9, 28.1)], bars={0: DAY1[:3]}), 0)
    assert not e.open and [t["reason"] for t in e.trades] == ["stop_day_one"]
    assert e.trades[0]["pnl"] == pytest.approx(-0.60 * 1000 * 4)


def test_s1_can_reenter_more_than_once_a_day():
    more = DAY1 + [(28.5, 28.5, 27.8), (28.1, 28.7, 28.1)]
    u = unit(walk(eng(BASE + [(28.0, 28.7, 27.6, 28.65)], bars={0: more}), 0))
    assert u.base == pytest.approx(28.61) and u.realized == pytest.approx(-1.20)


def test_s1_stop_inside_the_entry_hour_counts():
    e = walk(eng(BASE + [(28.0, 28.4, 27.5, 28.3)]), 0)
    assert not e.open and e.trades[0]["exit"] == pytest.approx(27.70)


@both
def test_s2_ten_day_trailing_stop_from_the_next_day(short):
    e = walk(eng(BASE + [UP, (28.3, 28.5, 27.09, 28.2), (28.2, 28.3, 27.0, 27.2)], short=short), 0, N0 + 1)
    assert level(e, N0 + 1) == pytest.approx(px(27.08, short))
    walk(e, N0 + 2)
    assert abs(e.trades[0]["exit"]) == pytest.approx(72.92 if short else 27.08)


@both
def test_s3_two_atr_stop_when_nearer_than_the_trail(short):
    rows = list(BASE)
    rows[65] = (27.7, 28.29, 23.0, 27.7)
    e = walk(eng(rows + [UP, UP], short=short), 0, N0)
    u = unit(e)
    assert level(e, N0) == pytest.approx(u.base - 0.5 * u.n)
    assert level(e, N0 + 1) == pytest.approx(u.base - 2 * u.n)


@both
def test_s4_breakeven_at_two_and_a_half_atr(short):
    def run(high):
        return walk(eng(BASE + [UP, (28.4, high, 28.35, 28.5), UP], short=short), 0, N0 + 1)
    assert level(run(31.29), N0 + 2) == pytest.approx(px(27.08, short))
    assert level(run(31.30), N0 + 2) == pytest.approx(px(28.30, short))


def test_s4_the_same_hours_high_does_not_move_that_hours_stop():
    e = walk(eng(BASE + [UP, (28.4, 31.5, 28.2, 28.5), (28.5, 28.6, 28.25, 28.4)]), 0, N0 + 1)
    assert e.open and unit(e).stage == 1
    walk(e, N0 + 2)
    assert e.trades[0]["exit"] == pytest.approx(28.30)


@both
def test_s5_twenty_bar_trail_replaces_the_ten_bar(short):
    rows = BASE + [UP] + [(31.0, 32.0, 30.0, 31.0)] * 12 + [(33.0, 34.0, 32.5, 33.0)] * 11
    e = walk(eng(rows, short=short), 0, len(rows) - 2)
    day, r = len(rows) - 1, e.held["CL"]
    s = int(short)
    assert unit(e).stage == 1 and r.x20[s][day] < r.x10[s][day] - 1
    assert level(e, day) == pytest.approx(r.x20[s][day]) == pytest.approx(px(29.99, short))


def test_s6_three_bar_pivot():
    p = pivots(np.array([5, 4, 3, 4, 5, 4.5, 6, 6, 6]))
    assert p[3] == float("-inf") and p[4] == 3 and p[6] == 3 and p[7] == 4.5      # known only after the third day


@both
def test_s6_pivot_and_twenty_bar_trail_at_ten_atr(short):
    rows = BASE + [UP, (30, 41, 30, 40), (40, 42, 39, 41), (41, 42, 38, 41), (41, 43, 39.5, 42), (42, 43, 41, 42)]
    e = walk(eng(rows, short=short), 0, len(rows) - 2)
    assert unit(e).stage == 2
    assert level(e, len(rows) - 1) == pytest.approx(px(37.99, short))


# ---- additional ----------------------------------------------------------------------------------------------
@both
def test_a1_one_add_at_a_55_day_breakout_after_breakeven(short):
    rows = BASE + [UP, (28.4, 29.0, 28.3, 28.9), (28.9, 31.4, 28.8, 31.3), (31.3, 32.0, 31.2, 31.9), (31.9, 33, 31.8, 33)]
    e = walk(eng(rows, short=short), 0, N0 + 2)
    assert len(e.open["CL"].units) == 1                      # breakouts before breakeven add nothing
    walk(e, N0 + 3, N0 + 3)
    assert len(e.open["CL"].units) == 2 and unit(e, 1).base == pytest.approx(px(31.41, short))
    u = unit(e, 1)
    assert level(e, N0 + 3, 1) == pytest.approx(u.base - 0.5 * u.n)               # its own S1 stop
    walk(e, N0 + 4)
    assert len(e.open["CL"].units) == 2                      # one add only


@both
def test_a2_no_opposite_20_bar_trade_for_45_bars(short):
    rows = BASE + [UP, (30, 41, 30, 40), (40, 42, 39, 41), (41, 42, 38, 41), (41, 43, 39.5, 42), (42, 43, 41, 42),
                   (42, 42, 37, 37.5)] + flat(50, 38.0, 1.0)
    e = walk(eng(rows, short=short), 0, N0 + 6)
    first = [t for t in e.trades if t["entry_date"] == e.cal[N0]][0]
    end, s = N0 + 6, int(short)
    assert first["r"] < 10                                   # 9.69 / 1.2 = 8.1 ATR: no ban
    assert not e.ban
    e.ban[("CL", 1 - s)] = end + 45
    e.last["CL"] = (s, -1.0)
    assert e._twenty_ok("CL", 1 - s, e.cal[end + 45]) == "within_45_bars_of_10_atr_win"
    assert e._twenty_ok("CL", 1 - s, e.cal[end + 46]) is None
    assert e._twenty_ok("CL", s, e.cal[end + 1]) is None


@both
def test_a2_starts_after_a_ten_atr_winner(short):
    rows = BASE + [UP, (30, 45, 30, 44), (44, 46, 43, 45), (45, 46, 42, 45), (45, 47, 43.5, 46), (46, 47, 45, 46),
                   (46, 46, 40, 40.5)]
    e = walk(eng(rows, short=short), 0)
    assert max(t["r"] for t in e.trades) >= 10
    assert e.ban == {("CL", 1 - int(short)): N0 + 6 + 45}


# ---- money ---------------------------------------------------------------------------------------------------
def test_m1_one_percent_at_two_atr_rounded_down():
    assert unit(walk(eng(BASE + [UP]), 0)).size == 4         # 10,000 / (2 x 1.20 x 1,000) = 4.17


def test_m1_no_trade_when_one_contract_risks_too_much():
    e = walk(eng(BASE + [UP], start_equity=200_000.0), 0)
    assert not e.open and e.skips[0]["reason"] == "zero_contracts"


def many(names, scope, groups=None, day2=UP):
    ms = [Market(spec(s, close=(groups or {}).get(s)), [contract(s + "A", BASE + [UP, day2, UP])]) for s in names]
    return Engine(Universe(ms, False), Config(scope=scope, slippage=False, commission=0.0))


@pytest.mark.parametrize("scope,held", [("market", ["A", "B", "C"]), ("complex", ["A", "C"]), ("account", ["A"])])
def test_m4_scope_decides_who_waits(scope, held):
    e = walk(many("ABC", scope, {"A": "g", "B": "g"}), 0, N0)
    assert sorted(e.open) == held
    assert {x["reason"] for x in e.skips} <= {"first_trade_not_at_breakeven"}


def test_m4_new_trade_allowed_once_the_first_is_at_breakeven():
    a = BASE + [UP, (28.4, 31.4, 28.35, 31.3), (31.3, 31.35, 31.2, 31.3)]
    b = BASE + [BASE[0], BASE[0], UP]
    e = Engine(Universe([Market(spec("A"), [contract("AA", a)]), Market(spec("B"), [contract("BA", b)])], False),
               Config(scope="account", slippage=False, commission=0.0))
    walk(e, 0)
    assert sorted(e.open) == ["A", "B"]


def test_m2_refuses_a_unit_that_would_pass_two_atr():
    e = walk(many("AB", "account"), 0, N0)
    i, r = N0 + 1, e.u.m["B"].contracts[0]
    d = e.cal[i]
    assert e._exposure("B", e.cal[N0]) == 2.0                # entry day counts as the 2 ATR of the next day
    assert e._exposure("B", d) == pytest.approx((28.30 - 27.08) / 1.20)
    assert e._permit("B", 0, d, "add", r, i) == 0 and e.skips[-1]["reason"] == "exposure_over_2_atr"


def test_m5_buys_only_the_strongest_and_shorts_only_the_weakest():
    def rows(slope, last):
        out = [(28 + slope * k, 28.6 + slope * k, 27.4 + slope * k, 28 + slope * k) for k in range(N0)]
        c = out[-1][3]
        return out + [(c, c + 3, c - .1, c + 2.9) if last > 0 else (c, c + .1, c - 3, c - 2.9)]
    for last, slopes, want in ((1, (.01, .02), "B"), (-1, (-.01, -.02), "B")):
        ms = [Market(spec(s, close="g"), [contract(s + "A", rows(k, last))]) for s, k in zip("AB", slopes)]
        e = Engine(Universe(ms, False), Config(scope="market", slippage=False, commission=0.0))
        walk(e, 0)
        got = set(e.open) | {t["symbol"] for t in e.trades}
        assert got == {want}
        assert ("A", "not_strongest_in_complex") in {(x["symbol"], x["reason"]) for x in e.skips}


def test_scope_must_be_chosen():
    with pytest.raises(TypeError):
        Config()
    with pytest.raises(ValueError):
        Config(scope="whole")


# ---- the whole engine ----------------------------------------------------------------------------------------
@pytest.mark.parametrize("scope", ["market", "complex", "account"])
@pytest.mark.parametrize("seed", [1, 2, 3])
def test_books_balance_and_limits_hold(seed, scope):
    e = Engine(Universe(random_universe(seed)), Config(scope=scope))
    seen = 0
    for d in e.cal:
        e._walk_day(d)
        e._roll_all(d)
        e._mark(d)
        for s in e.open:
            assert e._exposure(s, d) <= 2.0 + 1e-6
            seen += 1
            in_scope = [e.open[x] for x in e._in_scope(s)]
            assert sum(t.units[0].stage == 0 for t in in_scope) <= 1
            assert len(e.open[s].units) <= 2
    e = Engine(e.u, Config(scope=scope)).run()
    assert seen and e.trades and not e.open
    assert sum(t["pnl"] for t in e.trades) == pytest.approx(e.equity - 1_000_000.0, abs=.01)


def test_rolls_keep_the_books_balanced():
    e = Engine(Universe(random_universe(5, life=150, every=40)), Config(scope="market")).run()
    assert any(x["taken"] for x in e.rolls)
    assert sum(t["pnl"] for t in e.trades) == pytest.approx(e.equity - 1_000_000.0, abs=.01)


def test_no_look_ahead():
    ms = random_universe(4)
    cut = Universe(ms).dates[400]
    short = []
    for m in ms:
        cs = []
        for c in m.contracts:
            k = sum(d <= cut for d in c.dates)
            if k:
                cs.append(Contract(c.name, c.dates[:k], c.open[:k], c.high[:k], c.low[:k], c.close[:k], c.volume[:k],
                                   c.last_trade, c.first_notice, c.bars[:k]))
        short.append(Market(m.spec, cs))
    a = Engine(Universe(ms), Config(scope="market", end=cut)).run(close=False)
    b = Engine(Universe(short), Config(scope="market", end=cut)).run(close=False)
    assert len(a.trades) > 20 and a.trades == b.trades and a.daily == b.daily


def test_random_entries_use_the_same_exits():
    u = Universe(random_universe(6))
    d = u.m["CL"].dates[200]
    e = Engine(u, Config(scope="market", schedule={("ALL", "CL", d): 1})).run()
    assert {t["pos_entry_date"] for t in e.trades} == {d} and {t["dir"] for t in e.trades} == {-1}
