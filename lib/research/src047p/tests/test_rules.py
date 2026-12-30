"""The approved rule table on made-up data: the document's printed examples, all 44 acceptance tests (AT) and every row
that changed (R, D and A numbers are the table's). ref: SRC-047."""
import datetime as dt

import numpy as np
import pytest

from src047p.engine import Config, Engine, Universe, system_sides
from src047p.market import (SPECS, Contract, Market, Ready, ReadyMarket, Spec, days_left, n_series, true_range,
                            unit_contracts)
from src047p.position import Position, real_price
from .synthetic import contract, engine, flat, random_universe, spec, until, walk, weekdays

N0 = 70                                 # flat days before anything happens (55-day channel plus room)
CRUDE = flat(N0, 28.29, 1.20)           # 20- and 55-day breakout at 28.30, N = 1.20
UP_ALL = (28.0, 30.15, 27.95, 30.1)     # fills 28.30, 28.90, 29.50 and 30.10
# a losing 20-day breakout long before the test day, so System 1 has a finished breakout on record: AFTER_LOSS ends flat
# at 28.29 with N back to 1.20 and nothing but the 28.29 / 27.09 range inside the last 55 days
LOSS = flat(30, 28.29, 1.20) + [(28.2, 28.4, 25.0, 27.7)]
AFTER_LOSS = LOSS + flat(400, 28.29, 1.20)


def crude(extra, bars=None, sp=None, base=CRUDE, **kw):
    b = None if bars is None else {len(base) + k: v for k, v in bars.items()}
    return Market(sp or spec(), [contract("CLA", base + extra, bars=b, **kw)])


def s2(extra, **kw):
    return walk(engine([crude(extra, **kw)], system="S2"), N0 + len(extra) - 1)


def fills(p):
    return [round(u.fill, 6) for u in p.units]


def stops(p):
    return [round(u.stop, 6) for u in p.units]


def reasons(e):
    return [(x["symbol"], x["kind"], x["reason"]) for x in e.skips]


# ---- N, size (AT-01 to AT-05, AT-15) -------------------------------------------------------------------------
HO = """.7220 .7124 .7124 .0096 .0134|.7170 .7073 .7073 .0097 .0132|.7099 .6923 .6923 .0176 .0134
.6930 .6800 .6838 .0130 .0134|.6960 .6736 .6736 .0224 .0139|.6820 .6706 .6706 .0114 .0137
.6820 .6710 .6710 .0114 .0136|.6795 .6720 .6744 .0085 .0134|.6760 .6550 .6616 .0210 .0138
.6650 .6585 .6627 .0065 .0134|.6701 .6620 .6701 .0081 .0131|.6965 .6750 .6965 .0264 .0138
.7065 .6944 .6944 .0121 .0137|.7115 .6944 .7087 .0171 .0139|.7168 .7100 .7124 .0081 .0136
.7265 .7120 .7265 .0145 .0136|.7265 .7098 .7098 .0167 .0138|.7184 .7110 .7184 .0086 .0135
.7280 .7200 .7228 .0096 .0133|.7375 .7227 .7359 .0148 .0134|.7447 .7310 .7389 .0137 .0134
.7420 .7140 .7162 .0280 .0141"""


def test_at01_to_at05_heating_oil_table_and_unit():
    t = np.array([[float(x) for x in r.split()] for r in HO.replace("\n", "|").split("|")])
    assert len(t) == 22
    tr = true_range(t[:, 0], t[:, 1], t[:, 2])
    assert np.allclose(tr, t[:, 3], atol=1e-9)
    # The first printed N (0.0134) is itself rounded, so its true value lies in 0.01335 to 0.01345. Some start in that
    # range must reproduce all 21 later printed values to four decimals.
    def table(start):
        return n_series(np.concatenate([np.full(20, start), tr[1:]]))[19:]
    assert any(np.abs(table(x) - t[:, 4]).max() <= 0.0000500001 for x in np.linspace(0.01335, 0.01345, 101))
    assert 0.01 * 1_000_000 / (0.0141 * SPECS["HO"].point) == pytest.approx(16.886, abs=1e-3)
    assert unit_contracts(1_000_000, 0.0141, SPECS["HO"].point) == 16
    assert unit_contracts(100_000, 0.0141, SPECS["HO"].point) == 1


def test_at15_size_comes_from_n_never_from_the_stop():
    """The size function takes no stop at all, and a unit whose stop is moved keeps its size."""
    e = s2([UP_ALL])
    assert {u.size for u in e.pos["CL"].units} == {unit_contracts(1_000_000, 1.2, 1000.0)} == {8}


def test_r09_monday_n():
    r = Ready(contract("A", flat(25, 28.0, 1.0) + flat(10, 29.0, 3.0)), spec())
    for i, d in enumerate(r.dates):
        if i >= 25:
            assert r.week_n[i] == r.n[i - d.weekday() - 1]


# ---- entries, adds, stops (AT-06 to AT-10, AT-13, AT-17, AT-18) -----------------------------------------------
@pytest.mark.parametrize("top,want_f,want_s", [
    (28.30, [28.30], [25.90]),
    (28.90, [28.30, 28.90], [26.50] * 2),
    (29.50, [28.30, 28.90, 29.50], [27.10] * 3),
    (30.10, [28.30, 28.90, 29.50, 30.10], [27.70] * 4),
])
def test_at07_at09_crude_entries_and_stops(top, want_f, want_s):
    p = s2([(28.0, top, 27.95, top)]).pos["CL"]
    assert fills(p) == want_f and stops(p) == want_s


def test_at06_gold_entries():
    """The printed levels, on a tick that can quote them. Gold's own 0.10 can't quote 311.25: see the next test."""
    m = Market(spec("GC", 100.0, 0.05), [contract("GCA", flat(N0, 309.95, 2.50) + [(309, 314, 308.8, 314)])])
    assert fills(walk(engine([m], system="S2"), N0).pos["GC"]) == [310.0, 311.25, 312.50, 313.75]


# ---- stops and add levels at a real price (section 8, 2026-12-30) ----------------------------------------------
def test_levels_round_to_the_first_real_price_at_or_past_them():
    """Buys up, sells down. Gold in 0.10: adds at 311.25, 312.55 and 313.85 become 311.30, 312.60 and 313.90."""
    m = Market(spec("GC", 100.0, 0.10), [contract("GCA", flat(N0, 309.90, 2.50) + [(309, 314, 309, 314)])])
    p = walk(engine([m], system="S2"), N0).pos["GC"]
    assert fills(p) == [310.0, 311.3, 312.6, 313.9]
    assert stops(p) == [308.75, 308.8, 308.85, 308.9]                                           # kept exact
    assert [p.stop_price(u) for u in p.units] == [308.7, 308.8, 308.8, 308.9]
    q = Position(side=1, n=2.5, tick=0.10)                              # a short sells its adds and buys its stops
    q.add(-310.0, 1)
    assert -q.add_trigger() == 308.7 and -q.stop_price(q.units[0]) == 315.0
    q.units[0].stop = -314.75
    assert -q.stop_price(q.units[0]) == 314.8


@pytest.mark.parametrize("sym", sorted(SPECS))
def test_rounding_changes_no_trigger(sym):
    """A quote reaches the rounded level exactly when it reaches the exact one, and a level on a tick stays there."""
    t = SPECS[sym].tick
    quote = lambda j: round(j * t, 10)
    for k in range(3000, 3200):
        assert real_price(quote(k), t, True) == real_price(quote(k), t, False) == quote(k)
        for part in (0.01, 0.37, 0.5, 0.99):
            level = (k + part) * t
            up, down = real_price(level, t, True), real_price(level, t, False)
            assert (up, down) == (quote(k + 1), quote(k))
            for j in (k - 1, k, k + 1, k + 2):
                assert (quote(j) >= up) == (quote(j) >= level) and (quote(j) <= down) == (quote(j) <= level)


def test_a_skipped_add_counts_from_the_exact_level():
    p = Position(side=0, n=1.23, tick=0.01)
    p.add(28.30, 1)
    assert p.add_trigger() == 28.92                                                             # 28.915
    p.skip()
    assert p.last_fill == pytest.approx(28.915) and p.add_trigger() == 29.53


def test_at08_slipped_fill_moves_the_next_add_and_the_stop():
    p = s2([(28.90, 29.49, 28.85, 29.4)]).pos["CL"]       # opens 1/2 N past the breakout: next add a full N past it
    assert fills(p) == [28.90] and round(p.add_trigger(), 6) == 29.50 and stops(p) == [26.50]
    p = walk(engine([crude([(28.0, 28.92, 27.95, 28.9)])], system="S2", slippage=True), N0).pos["CL"]
    assert fills(p) == [28.31, 28.92] and stops(p) == [26.51, 26.52]           # one tick is part of the actual fill


def test_at10_gap_fill_keeps_its_own_stop():
    p = s2([(28.0, 29.6, 27.95, 29.55), (30.80, 30.85, 30.70, 30.80)]).pos["CL"]
    assert fills(p) == [28.30, 28.90, 29.50, 30.80] and stops(p) == [27.70, 27.70, 27.70, 28.40]


def test_at13_full_position_risks_5_n():
    p = s2([UP_ALL]).pos["CL"]
    assert sum(u.fill - u.stop for u in p.units) / p.n == pytest.approx(5.0)


def test_at17_short_mirror():
    p = Position(side=1, n=1.2)
    for x in (28.30, 27.70, 27.10, 26.50):
        p.add(-x, 1)
    assert [-s for s in stops(p)] == [28.90] * 4
    p = s2([(27.5, 27.55, 26.40, 26.5)]).pos["CL"]
    assert p.side == 1 and fills(p) == [-27.08, -26.48] and stops(p) == [-28.88, -28.88]


def test_at18_gap_entry_fills_at_the_open():
    assert fills(s2([(28.50, 28.55, 28.40, 28.5)]).pos["CL"]) == [28.50]


def test_r17_one_tick_beyond_is_needed():
    assert not s2([(28.0, 28.29, 27.95, 28.2)]).pos


@pytest.mark.parametrize("sym", sorted(SPECS))
def test_r17_exactly_one_tick_beyond_is_enough_at_every_price(sym):
    """Every pair of neighbouring prices: a quote one tick above the high reaches the buy level, one tick below the low
    reaches the sell and exit levels."""
    t = SPECS[sym].tick
    base = {"ZB": 118, "ZN": 110, "SR3": 96, "ES": 6800, "GC": 2600, "SI": 30, "HG": 4, "CL": 60, "HO": 2, "RB": 2, "KC": 300,
            "CC": 7000, "SB": 18, "CT": 65, "6J": 0.0065, "6B": 1.3, "6C": 0.7, "6E": 1.1, "6S": 1.2}[sym]
    k0 = round(base / t)
    for k in range(k0, k0 + 400):
        px = lambda j: round(j * t, 10)
        r = Ready(contract("A", [(px(k),) * 4] * 57), SPECS[sym])
        assert r.e20[0][56] == r.e55[0][56] == px(k + 1) and r.x10[0][56] == r.x20[0][56] == px(k - 1)


@pytest.mark.parametrize("kind", ["Whipsaw", "Mix"])
def test_at11_at14_versions_left_out_cannot_be_switched_on(kind):
    """AT-11 and AT-14 describe the Whipsaw, which D-02 leaves out of the build."""
    with pytest.raises((TypeError, ValueError)):
        Config(system=kind)
    with pytest.raises(TypeError):
        Config(system="S2", **{kind.lower(): True})


# ---- D-06, A3: Monday's N for every new action ---------------------------------------------------------------
def test_d06_adds_and_stop_moves_use_mondays_n():
    calm = [(28.3, 28.6, 28.25, 28.5)] * 8
    e = s2([(28.0, 28.35, 27.95, 28.3)] + calm)
    p, r = e.pos["CL"], e.held["CL"]
    n = r.week_n[N0 + 8]
    assert n < 1.1 and p.n == n and fills(p) == [28.30] and stops(p) == [25.90]    # a quieter week moves no stop
    assert p.add_trigger() == real_price(28.30 + 0.5 * n, 0.01, True)
    e = s2([(28.0, 28.35, 27.95, 28.3)] + calm + [(28.5, 28.95, 28.4, 28.9)])
    p, n = e.pos["CL"], e.held["CL"].week_n[N0 + 9]
    second = real_price(28.30 + 0.5 * n, 0.01, True)
    assert p.units[1].fill == pytest.approx(second)
    assert p.units[0].stop == pytest.approx(25.90 + 0.5 * n) and p.units[1].stop == pytest.approx(second - 2 * n)
    assert p.units[0].size == 8 and p.units[1].size == unit_contracts(1_000_000, n, 1000.0) > 8     # none resized


# ---- D-12, A4: refused adds and entries ----------------------------------------------------------------------
def test_d12_a_blocked_add_is_gone_and_moves_no_stop():
    """A takes 4 units, so B (same group) stops at 2. B's third add, at 29.50, is refused; A leaves; B's price is then
    31.10, past 30.10, the level 1/2 N beyond the missed one: that one fills, the missed one never does."""
    sp = [spec(s, close="x") for s in "AB"]
    a = contract("A", CRUDE + [UP_ALL] + [(30.2, 30.3, 30.1, 30.2), (30.2, 30.2, 27.0, 27.1), (27.1, 27.2, 27.05, 27.1)])
    day0 = {N0: [(28, 28.05, 27.95), (28.0, 29.6, 27.96)]}
    b = contract("B", CRUDE + [(28, 29.6, 27.95, 29.6)] + [(29.6, 29.7, 29.5, 29.6)] * 2 + [(31.1, 31.2, 31.0, 31.1)], bars=day0)
    ms = [Market(sp[0], [a]), Market(sp[1], [b])]
    e = walk(engine(ms, system="S2"), N0 + 2)
    p = e.pos["B"]
    assert reasons(e) == [("B", "add", "cap_close")]                            # refused once, never retried
    assert fills(p) == [28.30, 28.90] and stops(p) == [26.50, 26.50]
    assert p.add_trigger() == pytest.approx(29.50 + 0.5 * p.n) and "A" not in e.pos
    e = walk(engine(ms, system="S2"), N0 + 3)
    assert fills(e.pos["B"]) == [28.30, 28.90, 31.10] and e.pos["B"].skipped == 1 and not e.pos["B"].can_add()


def test_d12_a_refused_entry_needs_a_fresh_extreme():
    ms = many([("A", "x", "x"), ("B", "x", "x"), ("C", "x", "x")])                 # A 4 and B 2 fill the group's 6
    for m, row in zip(ms, ([(30.2, 30.2, 27.0, 27.1)], [(30.2, 30.3, 30.1, 30.2)], [(30.1, 30.2, 30.0, 30.1)])):
        c = m.contracts[0]
        rows = [tuple(x) for x in zip(c.open, c.high, c.low, c.close)]
        tail = row + [(row[0][3], row[0][3] + .05, row[0][3] - .05, row[0][3])]
        m.contracts[0] = contract(c.name, rows + tail + [(30.1, 30.5, 30.0, 30.4)])
    e = walk(engine(ms, system="S2"), N0 + 2)
    assert "A" not in e.pos and "C" not in e.pos and ("C", "entry", "cap_close") in reasons(e)
    e = walk(engine(ms, system="S2"), N0 + 3)                                   # room, and a new 55-day high at 30.21
    assert fills(e.pos["C"])[0] == 30.21


# ---- the skip rule (AT-21, 22, 23, 25, 26, 27, 29; D-16; A7, A8, A10) -----------------------------------------
def _winner_then_break():
    """A 20-day breakout that leaves at a profit, then a smaller one that beats only the 20-day high."""
    up = [(28.2, 28.6, 28.1, 28.5)] + [(28.5 + k, 29.3 + k, 28.4 + k, 29.2 + k) for k in range(12)]
    top = up[-1][1]
    down = [(up[-1][3], up[-1][3], 30.0, 33.2)]                         # through the 10-day low, still well in profit
    return up + down + [(33.2, 33.6, 32.9, 33.3)] * 25, top


def s1(extra, upto=None, base=AFTER_LOSS, bars=None):
    return walk(engine([crude(extra, bars=bars, base=base)], system="S1"), len(base) + len(extra) - 1 if upto is None else upto)


def test_base_series_has_one_finished_losing_breakout():
    e = s1([])
    assert e.u.m["CL"].last_breakout(e.cal[-1], 10 ** 9) == (0, False) and not e.trades and not e.pos
    assert e.u.m["CL"].contracts[0].week_n[-1] == pytest.approx(1.20, abs=1e-6)


def test_at21_skip_after_a_winner_then_the_55_day_failsafe():
    seq, top = _winner_then_break()
    e = s1(seq + [(33.3, 33.7, 33.2, 33.65)])
    assert sum(t["pnl"] for t in e.trades) > 0
    assert not e.pos and e.skips[-1]["reason"] == "last_breakout_won"
    hours = {len(seq): [(33.3, 33.7, 33.2), (33.7, top - 1, 33.65), (top - 1, top + 0.02, top - 1.1)]}
    e = s1(seq + [(33.3, top + 0.02, 33.2, top)], bars=hours)
    p = e.pos["CL"]
    assert p.entry_date == e.cal[-1] and fills(p) == [pytest.approx(top + 0.01)]


def test_at22_a_losing_short_lets_the_next_long_in():
    """The short leaves at a loss; the long 20-day breakout that follows is taken, whichever way the loser pointed."""
    seq = [(27.5, 27.55, 27.05, 27.1), (27.2, 28.2, 27.15, 28.1), (28.1, 28.35, 28.05, 28.3)]
    e = s1(seq)
    assert [t["dir"] for t in e.trades] == [-1] and e.trades[0]["pnl"] < 0
    assert e.u.m["CL"].last_breakout(e.cal[-1], 10 ** 9) == (1, False)
    assert e.pos["CL"].side == 0 and e.pos["CL"].entry_date == e.cal[-1] and fills(e.pos["CL"]) == [28.30]


def test_at23_system_2_takes_the_breakout_after_a_winner():
    seq, top = _winner_then_break()
    e = s2(seq + [(33.3, 33.4, 29.0, 29.2)] + [(29.2, 29.6, 29.0, 29.3)] * 60 + [(29.3, 30.0, 29.2, 29.9)])
    assert sum(t["pnl"] for t in e.trades) > 0 and e.pos["CL"].entry_date == e.cal[-1] and not e.skips


def test_at25_only_20_day_breakouts_feed_the_filter():
    """A skipped breakout wins while the 55-day trade taken instead loses: the next 20-day breakout is skipped."""
    seq, top = _winner_then_break()
    rise = [(33.3 + .7 * k, 33.7 + .7 * k, 33.2 + .7 * k, 33.65 + .7 * k) for k in range(13)]
    last = rise[-1][3]
    fall = [(last, last, 36.0, 36.1)] + [(36.1, 36.3, 35.9, 36.1)] * 22
    e = s1(seq + rise + fall + [(36.1, 36.5, 36.0, 36.4)])
    late = [t for t in e.trades if t["entry"] > top]
    assert late and sum(t["pnl"] for t in late) < 0
    assert e.u.m["CL"].last_breakout(e.cal[-1], 10 ** 9) == (0, True)
    assert not e.pos and e.skips[-1]["date"] == e.cal[-1] and e.skips[-1]["reason"] == "last_breakout_won"


def test_at26_a10_the_breakout_is_judged_as_one_unit():
    """Four units leave at the raised stop, 27.70. The first unit never moved 2N against (25.90) or through the 10-day
    low (27.08), so the breakout is undecided and the last finished one, a loser, still lets the next one in."""
    e = s1([UP_ALL, (30.1, 30.1, 27.6, 27.8)])
    assert len(e.trades) == 4 and not e.pos
    rm = e.u.m["CL"]
    assert rm.breaks[-1] == [(float("-inf"), (0, False))] and rm.breaks[-2] == [(float("-inf"), (0, False))]
    e = s1([UP_ALL, (30.1, 30.1, 27.6, 27.8), (28.0, 30.4, 27.9, 30.2)])
    assert fills(e.pos["CL"])[0] == 30.16


def test_at27_repeated_new_highs_are_one_breakout():
    rows = [(28 + .1 * k, 28.4 + .1 * k, 27.95 + .1 * k, 28.3 + .1 * k) for k in range(5)]
    fall = [(28.7, 28.7, 25.0, 25.1)]
    r = crude(rows + fall).contracts[0]
    rm = ReadyMarket(Market(spec(), [r]))
    assert [b for x in rm.breaks[N0:N0 + 5] for _, b in x if b] == []            # one open breakout, nothing finished
    assert [b for _, b in rm.breaks[N0 + 5]][:2] == [None, (0, False)]           # and it finishes once


def test_at29_failsafe_entry_leaves_by_the_ten_day_exit():
    seq, top = _winner_then_break()
    after = [(top, top + 1, top - .5, top + .9)] + [(top + 1 + k, top + 2 + k, top + .5 + k, top + 1.9 + k) for k in range(14)]
    e = s1(seq + after + [(top + 14, top + 14, top, top + .5)])
    entered = e.cal[len(AFTER_LOSS) + len(seq)]
    mine = [t for t in e.trades if t["pos_entry_date"] == entered]
    r, day = e.u.m["CL"].contracts[0], len(e.cal) - 1
    assert mine and {t["exit_date"] for t in mine} == {e.cal[day]}
    assert r.x10[0][day] > r.x20[0][day] and mine[0]["exit"] == pytest.approx(r.x10[0][day])


def test_d16_a7_system_1_waits_for_a_finished_breakout():
    e = s1([(28.0, 28.35, 27.95, 28.3)], base=CRUDE)
    assert not e.pos and reasons(e) == [("CL", "entry", "no_finished_breakout")]
    e = s1([(28.0, 28.35, 27.95, 28.3)])                                        # the warm-up history has a loser in it
    assert fills(e.pos["CL"]) == [28.30]
    e = s2([(28.0, 28.35, 27.95, 28.3)])                                        # System 2 has no skip rule
    assert fills(e.pos["CL"]) == [28.30]


def test_d16_history_before_the_account_starts_counts():
    m = crude([(28.0, 28.35, 27.95, 28.3)], base=AFTER_LOSS)
    e = engine([m], system="S1", start=weekdays(len(AFTER_LOSS))[-1])
    assert len(e.cal) == 2 and fills(walk(e, 1).pos["CL"]) == [28.30]


def test_a8_the_pretend_trade_enters_at_the_open_on_a_gap():
    """Opens at 32.00, far past 28.30. The 10-day exit at 29.99 is above the level but below the open: a loser."""
    rows = [(32.0, 32.3, 31.9, 32.2)] + [(32.2, 32.5, 30.0, 32.2)] * 12 + [(32.0, 32.0, 29.9, 30.0)]
    r = crude(rows)
    rm = ReadyMarket(r)
    n = rm.contracts[0].week_n
    assert 32.0 - 2 * n[N0] < 29.99                                              # so the 10-day exit decides it
    assert rm.breaks[-1][-1][1] == (0, False) and rm.contracts[0].last_won(N0 + 13, 0) is False


def test_a8_the_pretend_trade_uses_mondays_n():
    wild = [(27.7, 28.29, 24.0, 27.7)] * 2                                       # lifts daily N, not Monday's, mid-week
    base = CRUDE + wild                                                          # N0 is a Monday: these are Mon and Tue
    m = Market(spec(), [contract("A", base + [(28.0, 28.35, 27.95, 28.3), (28.2, 28.2, 25.85, 26.0)])])
    rm = ReadyMarket(m)
    r = rm.contracts[0]
    assert r.dates[N0].weekday() == 0 and r.week_n[N0 + 2] == pytest.approx(1.2) and r.n[N0 + 1] > 1.4
    assert rm.breaks[-1][-1][1] == (0, False)                                    # 28.30 - 2.40 = 25.90 is the stop


def _two_months(first, second, last_trade_day):
    """Month A trades alone until month B, listed from the start, takes over the volume at A's expiry."""
    ds = weekdays(len(second) + 30)
    a = contract("A", first, last_trade=ds[last_trade_day], volume=1000.0)
    b = contract("B", second, volume=[10.0] * last_trade_day + [2000.0] * (len(second) - last_trade_day))
    return ReadyMarket(Market(spec(), [a, b]))


def test_r18_one_record_for_the_market_across_months():
    seq, _ = _winner_then_break()
    n = N0 + len(seq)
    rm = _two_months(CRUDE + seq, flat(n + 30, 28.29, 1.20), n + 5)
    b = next(r for r in rm.contracts if r.name == "B")
    d = rm.dates[n + 20]
    assert rm.last_breakout(d, 10 ** 9) == (0, True) and b.last_won(b.idx[d], 0) is None


def test_r18_an_open_breakout_follows_the_roll_by_the_price_gap():
    up = [(28.0 + k, 28.4 + k, 27.9 + k, 28.35 + k) for k in range(25)]
    n = N0 + len(up)
    lift = lambda rows, g: [tuple(x + g for x in r) for r in rows]
    fall = [(52.0, 52.1, 30.0, 30.2)] + [(30.2, 30.3, 30.1, 30.2)] * 5
    rm = _two_months(CRUDE + up, lift(CRUDE + up + fall, 10.0), n + 3)
    assert rm.last_breakout(rm.dates[n - 1], 10 ** 9) is None                    # still open, on month B by now
    assert (0, True) in [b for _, b in rm.breaks[n]]                              # B's 10-day exit, above the entry


# ---- exits and the order inside a day (AT-24, AT-28, D-11, A5) -------------------------------------------------
@pytest.mark.parametrize("system,days", [("S1", 10), ("S2", 20)])
def test_at24_exit_channel_length(system, days):
    up = [(28.0, 28.35, 27.95, 28.3)] + [(29.0, 29.0 + .001 * k, 28.5 + .001 * k, 28.8) for k in range(30)]
    m = crude(up + [(28.6, 28.6, 27.0, 27.2)], base=AFTER_LOSS)
    e = walk(engine([m], system=system), len(AFTER_LOSS) + len(up))
    t = [x for x in e.trades if x["dir"] > 0]
    assert t and {x["reason"] for x in t} == {"channel"} and not [p for p in e.pos.values() if p.side == 0]
    assert t[0]["exit"] == pytest.approx(min(r[2] for r in up[-days:]) - 0.01)


def test_d11_order_inside_the_day_comes_from_the_bars():
    day = [(28.0, 28.4, 25.8, 28.3)]                                    # low through the stop, high through the entry
    e = s2(day, bars={0: [(28.0, 28.4, 28.0), (28.2, 28.3, 25.8)]})
    assert (e.trades[0]["reason"], e.trades[0]["exit"]) == ("channel", 27.08)   # 20-day low sits above the 2N stop
    e = s2(day)                                                         # one bar only: the exit is taken as hit
    assert [t["reason"] for t in e.trades] == ["channel_same_bar"]
    e = s2(day, bars={0: [(28.0, 28.1, 25.8), (27.0, 28.4, 27.0)]})     # the low breaks the 55-day low: short first
    assert e.trades[0]["dir"] == -1


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_a5_the_system_exit_counts_in_the_hour_of_entry(system):
    base = AFTER_LOSS + [(28.0, 28.1, 27.9, 28.0)] * 21                  # both exits at 27.89, the 2N stop near 26.5
    e = walk(engine([crude([(28.0, 28.4, 27.5, 28.3)], base=base)], system=system), len(base))
    assert [(t["reason"], round(t["exit"], 6)) for t in e.trades] == [("channel_same_bar", 27.89)] and not e.pos
    if system == "S1":                                                  # the pretend trade is judged the same way
        assert e.u.m["CL"].breaks[-1][-1] == (e.u.m["CL"].contracts[0].bars(len(base), 0)[0][0] + 1, (0, False))


def test_d11_a_raised_stop_inside_the_same_bar_counts():
    e = s2([(28.0, 30.15, 27.65, 30.1)])                                # four units lift the stop to 27.70
    assert [t["reason"] for t in e.trades] == ["stop_same_bar"] * 4


def test_at28_outside_day_takes_both_breakouts():
    hours = {0: [(28.0, 28.4, 28.0), (28.2, 28.25, 27.0), (27.0, 27.1, 26.95)]}
    e = s1([(28.0, 28.4, 26.9, 27.0)], bars=hours)
    assert [(t["dir"], t["exit"]) for t in e.trades] == [(1, 27.08)]
    assert e.pos["CL"].side == 1 and fills(e.pos["CL"]) == [-27.08]     # sold in the very hour the long left


def test_at28_an_hour_that_opens_at_the_old_buy_level_still_sees_the_sale():
    """The sale is taken, and that hour's own high is through its 10-day exit, so it leaves in the same hour (A5)."""
    hours = {0: [(28.0, 28.4, 28.0), (28.3, 28.3, 27.0)]}
    e = s1([(28.0, 28.4, 26.9, 27.0)], bars=hours)
    assert [(t["dir"], t["reason"]) for t in e.trades] == [(1, "channel"), (-1, "channel_same_bar")]


# ---- a locked market (R-25, D-17, A6) --------------------------------------------------------------------------
def test_a6_no_entry_or_add_in_a_locked_hour():
    assert not s2([(29.0, 29.0, 29.0, 29.0)]).pos
    e = s2([(28.0, 29.3, 28.0, 29.2)], bars={0: [(29.0, 29.0, 29.0), (29.1, 29.3, 29.05)]})
    assert fills(e.pos["CL"]) == [29.10]                                # the next hour that trades, at its open
    e = s2([(28.0, 28.35, 27.95, 28.3), (29.0, 29.0, 29.0, 29.0)])
    assert fills(e.pos["CL"]) == [28.30]
    e = s2([(28.0, 28.35, 27.95, 28.3), (29.0, 29.0, 29.0, 29.0), (28.5, 28.6, 28.4, 28.5)])
    assert fills(e.pos["CL"]) == [28.30]                                # traded off the limit, below the add: no fill


def test_a6_no_exit_in_a_locked_hour():
    e = s2([(28.0, 28.35, 27.95, 28.3), (25.0, 25.0, 25.0, 25.0)])
    assert "CL" in e.pos and not e.trades
    e = s2([(28.0, 28.35, 27.95, 28.3), (25.0, 25.0, 25.0, 25.0), (24.0, 24.5, 23.8, 24.1)])
    assert e.trades[0]["exit"] == 24.0


# ---- unit limits and ranking (AT-19, AT-20, R-32, A11) ---------------------------------------------------------
def many(groups, last=(28.0, 30.2, 27.95, 30.2)):
    return [Market(spec(s, close=c, loose=l), [contract(s + "A", CRUDE + [last])]) for s, c, l in groups]


def units(e):
    return {k: len(p.units) for k, p in e.pos.items()}


@pytest.mark.parametrize("groups,want,why", [
    ([("A", "x", "x"), ("B", "x", "x"), ("C", "x", "x")], 6, "cap_close"),
    ([("A", "a", "m"), ("B", "b", "m"), ("C", "c", "m")], 10, "cap_loose"),
    ([(x, x, x) for x in "ABCD"], 12, "cap_direction")])
def test_at19_unit_limits(groups, want, why):
    e = walk(engine(many(groups), system="S2"), N0)
    assert sum(units(e).values()) == want and max(units(e).values()) == 4 and {s["reason"] for s in e.skips} == {why}


def test_at20_long_and_short_limits_are_separate():
    shorts = [Market(spec(s), [contract(s + "A", CRUDE + [(27.4, 27.45, 25.0, 25.1)])]) for s in "WXYZ"]
    e = walk(engine(many([(x, x, x) for x in "ABCD"]) + shorts, system="S2"), N0)
    assert [sum(len(p.units) for p in e.pos.values() if p.side == s) for s in (0, 1)] == [12, 12]


def ranked(groups, last):
    """Market B is one dollar cheaper three months ago, so it is the stronger one; both signal in the same hour."""
    ms = many(groups, last)
    ms[1].contracts[0] = contract("BA", [tuple(v - 1 for v in x) for x in CRUDE[:14]] + CRUDE[14:] + [last])
    return ms


def test_a11_strongest_first_then_the_next_until_the_limit():
    e = walk(engine(ranked([("A", "x", "x"), ("B", "x", "x")], (28.0, 30.2, 27.95, 30.2)), system="S2"), N0)
    assert units(e) == {"B": 4, "A": 2}
    e = walk(engine(ranked([("A", "x", "x"), ("B", "x", "x")], (27.4, 27.45, 25.0, 25.1)), system="S2"), N0)
    assert units(e) == {"A": 4, "B": 2} and {p.side for p in e.pos.values()} == {1}


@pytest.mark.parametrize("first", ["A", "B"])
def test_a11_adds_in_the_same_hour_also_go_strongest_first(first):
    """In a loose group of 10, C holds 4, D 3, A and B one each. One place is left, and A and B both add in the same hour.
    B is stronger, so it gets the place whichever is listed first."""
    one, add = (28.0, 28.35, 27.95, 28.3), (28.3, 28.95, 28.25, 28.9)
    weak, strong = CRUDE, [tuple(v - 1 for v in x) for x in CRUDE[:14]] + CRUDE[14:]
    quiet = (30.1, 30.2, 30.0, 30.1)
    three = (28.0, 29.55, 27.95, 29.5)
    rows = {"A": weak + [one, add], "B": strong + [one, add], "C": weak + [UP_ALL, quiet],
            "D": weak + [three, (29.5, 29.6, 29.4, 29.5)]}
    order = [first, "AB".replace(first, ""), "C", "D"]
    ms = [Market(spec(s, loose="m"), [contract(s, rows[s])]) for s in order]
    e = walk(engine(ms, system="S2"), N0 + 1)
    assert units(e) == {"A": 1, "B": 2, "C": 4, "D": 3} and reasons(e) == [("A", "add", "cap_loose")]


def test_r31_an_earlier_hour_comes_first():
    day = (28.0, 30.2, 27.95, 30.2)
    late = {N0: [(28.0, 28.1, 27.95), (28.1, 30.2, 28.0)]}
    early = {N0: [(28.0, 30.2, 27.95), (30.2, 30.2, 30.1)]}
    ms = [Market(spec(s, close="x"), [contract(s, CRUDE + [day], bars=b)]) for s, b in (("A", late), ("B", early))]
    assert units(walk(engine(ms, system="S2"), N0)) == {"B": 4, "A": 2}


def test_r08_a_unit_too_small_is_refused_and_logged():
    e = walk(engine([crude([(28.0, 28.4, 27.95, 28.3)])], system="S2", start_equity=100_000.0), N0)
    assert not e.pos and reasons(e) == [("CL", "entry", "zero_contracts")]


# ---- the account (AT-12, AT-16, D-09, D-10, A1, A2, A9) --------------------------------------------------------
def test_at12_at16_stepdown_on_closed_equity():
    e = engine([crude([])], system="S2")
    e._new_year(dt.date(2010, 1, 4))
    seen = []
    for eq in (900_001, 900_000, 820_001, 820_000, 756_000, 704_800, 990_000, 1_000_000):
        e.closed = eq
        e._stepdown(None)
        seen.append(round(e.notional))
    assert seen == [1_000_000, 800_000, 800_000, 640_000, 512_000, 409_600, 409_600, 1_000_000]
    e.closed = 820_000
    e._stepdown(None)
    assert round(e.notional) == 640_000                               # two cuts at once


def test_d10_an_open_loss_cuts_nothing():
    e = s2([UP_ALL, (30.1, 30.1, 27.75, 27.8)], sp=spec())
    assert e.pos and e.equity < e.closed and e.notional == 1_000_000
    e.closed, e.equity = 1_000_000.0, 890_000.0
    e._stepdown(None)
    assert e.notional == 1_000_000


def test_a2_january_resets_to_closed_equity():
    e = engine([crude([])], system="S2")
    e._new_year(dt.date(2010, 1, 4))
    e.closed, e.equity = 1_050_000.0, 1_200_000.0
    e._new_year(dt.date(2010, 12, 31))
    assert e.notional == 1_000_000                                    # never raised within the year
    e._new_year(dt.date(2011, 1, 3))
    e._stepdown(None)
    assert e.notional == e.year_start == 1_050_000 and not e.stepdowns


def test_a9_a_cut_shrinks_new_units_in_the_same_hour():
    """A leaves at a loss in the hour that B breaks out: B is already sized from the smaller account."""
    a = contract("A", CRUDE + [UP_ALL, (27.5, 27.55, 27.2, 27.3)])
    b = contract("B", CRUDE + [(28.0, 28.1, 27.9, 28.0), (28.0, 28.35, 27.95, 28.3)])
    ms = [Market(spec("A"), [a]), Market(spec("B"), [b])]
    e = walk(engine(ms, system="S2", risk=0.02), N0 + 1)
    r = e.held["B"]
    assert e.notional == 800_000 and e.cal[N0 + 1].weekday() != 0
    assert e.pos["B"].units[0].size == unit_contracts(800_000, r.week_n[N0 + 1], 1000.0, 0.02)


def test_a1_two_accounts_never_share_money_or_limits():
    uni = Universe([crude([UP_ALL], base=AFTER_LOSS)], False)
    accounts = [Engine(uni, Config(system=s, slippage=False)) for s in ("S1", "S2")]
    for e in accounts:
        walk(e, len(AFTER_LOSS))
        assert units(e) == {"CL": 4} and e.cfg.start_equity == 1_000_000
    accounts[0].closed -= 500_000
    assert accounts[1].closed == 1_000_000 - 4 * 3 * accounts[1].pos["CL"].units[0].size


# ---- contract month and roll (AT-30, R-33, R-34, A12) ------------------------------------------------------------
def test_at30_a_roll_moves_the_stop_and_the_add_level_by_the_gap():
    p = Position(side=1, n=1.0)
    p.add(-78.0, 1)
    before = p.add_trigger()
    p.shift(-76.0 - -74.0)                                             # short June at 74, July at 76
    assert -p.units[0].stop == 82.0 and p.add_trigger() - before == -2.0


def two_months(new_rows, old_rows, left):
    """Old month's last trade is `left` weekdays after the final day; the new month is much later."""
    ds = weekdays(len(old_rows) + 60)
    old = contract("OLD", old_rows, last_trade=ds[len(old_rows) - 1 + left], volume=1000.0)
    new = contract("NEW", new_rows, last_trade=ds[-1] + dt.timedelta(days=200), volume=900.0)
    return Market(spec(), [old, new])


HELD = [(28.0, 28.4, 27.95, 28.3)] + [(28.3, 28.5, 28.0, 28.4)] * 5


def lifted(rows, gap=2.0):
    return [tuple(x + gap for x in r) for r in rows]


def test_r34_roll_when_the_new_month_would_hold_the_same_side():
    rows = CRUDE + HELD
    e = walk(engine([two_months(lifted(rows), rows, 10)], system="S2", slippage=True), len(rows) - 1)
    p = e.pos["CL"]
    assert e.held["CL"].name == "NEW" and sum(r["taken"] for r in e.rolls) == 1 and len(p.units) == 1
    assert stops(p) == [pytest.approx(28.31 - 2.4 + 2.0)]
    assert p.add_trigger() == real_price(28.31 + 2.0 + 0.5 * p.n, 0.01, True)
    size = p.units[0].size
    want = ((28.4 - 28.30) - 0.03) * 1000 * size - 3 * 3.0 * size       # no roll jump: three ticks, three commissions
    assert e.equity - 1_000_000 == pytest.approx(want)


def test_r34_no_roll_when_the_new_month_would_not_hold_it():
    new, rows = flat(len(CRUDE + HELD), 30.29, 1.20), CRUDE + HELD       # never broke out
    e = walk(engine([two_months(new, rows, 5)], system="S2"), len(rows) - 1)
    assert e.held["CL"].name == "OLD" and not any(r["taken"] for r in e.rolls)
    e = walk(engine([two_months(new, rows, 3)], system="S2"), len(rows) - 1)
    assert not e.pos and e.trades[-1]["reason"] == "expiry_not_rolled" and e.trades[-1]["exit"] == 28.4


def test_a6_a_locked_month_is_not_rolled_or_closed_until_the_deadline():
    rows = CRUDE + HELD[:2] + [(28.4, 28.4, 28.4, 28.4)] * 4
    new = flat(len(rows), 30.29, 1.20)
    for left, held in ((3, True), (1, True), (0, False)):
        e = walk(engine([two_months(new, rows, left)], system="S2"), len(rows) - 1)
        assert bool(e.pos) is held, left
    e = walk(engine([two_months(lifted(rows), rows, 15)], system="S2"), len(rows) - 1)
    assert e.held["CL"].name == "OLD"


def test_a12_nothing_is_checked_before_the_window():
    rows = CRUDE + HELD
    e = walk(engine([two_months(lifted(rows), rows, 16)], system="S2"), len(rows) - 1)
    assert not e.rolls and e.held["CL"].name == "OLD"


def test_a12_first_notice_comes_before_last_trade():
    c = contract("A", CRUDE, last_trade=dt.date(2011, 1, 20), first_notice=dt.date(2010, 12, 31))
    assert c.deadline == dt.date(2010, 12, 31) and days_left(dt.date(2010, 12, 24), c.deadline) == 5


def months(vol_far, last=(28.0, 28.4, 27.95, 28.3)):
    """The far month rose more over three months, so it is the stronger; the near month trades 1,000 a day."""
    far = [tuple(v - 1 for v in x) for x in CRUDE[:14]] + CRUDE[14:]
    return Market(spec(), [contract("NEAR", CRUDE + [last], volume=1000.0, last_trade=dt.date(2010, 9, 1)),
                           contract("FAR", far + [last], volume=vol_far, last_trade=dt.date(2010, 12, 1))])


def test_a12_a_new_trade_uses_the_strongest_month_with_enough_volume():
    held = lambda v, **k: walk(engine([months(v, **k)], system="S2"), N0).held["CL"].name
    assert held(500.0) == "FAR" and held(499.0) == "NEAR"
    assert held(500.0, last=(27.4, 27.45, 26.9, 27.0)) == "NEAR"                    # a sale uses the weakest


def test_a12_a_new_trade_needs_four_weekdays_left():
    row = [(28.0, 28.4, 27.95, 28.3)]
    ds = weekdays(N0 + 20)
    for left, taken in ((4, True), (3, False)):
        m = Market(spec(), [contract("A", CRUDE + row, last_trade=ds[N0 + left])])
        e = engine([m], system="S2")
        e._walk_day(e.cal[N0])
        assert bool(e.pos) is taken, left


def test_a7_the_roll_test_also_waits_for_a_finished_breakout():
    """System 1 run alone on a month with no finished breakout holds nothing, so a position is not rolled into it."""
    r = Ready(crude([(28.0, 28.4, 27.95, 28.3)]).contracts[0], spec())
    assert r.last_won(N0, 0) is None and system_sides(r, "S1", 0.0)[-1] is None and system_sides(r, "S2", 0.0)[-1] == 0
    r = Ready(crude([(28.0, 28.4, 27.95, 28.3)], base=AFTER_LOSS).contracts[0], spec())
    assert system_sides(r, "S1", 0.0)[-1] == 0


def test_a12_volume_is_read_up_to_the_day_before():
    n = 80
    va, vb = np.full(n, 1000.0), np.full(n, 10.0)
    vb[75:] = 9000.0
    rm = ReadyMarket(Market(spec(), [contract("A", flat(n, 28, 1), dt.date(2010, 12, 1), va),
                                     contract("B", flat(n, 28, 1), dt.date(2011, 3, 1), vb)]))
    assert rm.active[75].name == "A" and rm.active[76].name == "B"
    assert rm.active[63] is None and rm.active[64].name == "A"


# ---- markets (R-02, D-07, D-08) ----------------------------------------------------------------------------------
def test_d08_the_nineteen_markets():
    assert set(SPECS) == {"ZB", "ZN", "SR3", "6E", "6S", "6B", "6J", "6C", "ES", "GC", "SI", "HG", "CL", "HO", "RB",
                          "KC", "CC", "SB", "CT"}
    assert SPECS["SR3"].point == 2500.0 and "GE" not in SPECS


def test_ticks_are_the_exchange_records():
    assert {k: v.tick for k, v in SPECS.items()} == {
        "ZB": 1 / 32, "ZN": 1 / 64, "SR3": 0.005, "6E": 0.00005, "6S": 0.00005, "6B": 0.0001, "6J": 0.0000005, "6C": 0.00005,
        "ES": 0.25, "GC": 0.1, "SI": 0.005, "HG": 0.0005, "CL": 0.01, "HO": 0.0001, "RB": 0.0001, "KC": 0.05, "CC": 1.0,
        "SB": 0.01, "CT": 0.01}


def test_d07_related_markets():
    def together(f):
        out = {}
        for s in SPECS.values():
            out.setdefault(getattr(s, f), set()).add(s.symbol)
        return sorted(sorted(g) for g in out.values() if len(g) > 1)
    assert together("close_group") == [["6E", "6S"], ["CL", "HO", "RB"], ["GC", "SI"], ["ZB", "ZN"]]
    assert together("loose_group") == [["GC", "HG", "SI"]]


# ---- whole-account checks on random made-up markets --------------------------------------------------------------
@pytest.fixture(scope="module", params=[1, 2, 3])
def uni(request):
    return Universe(random_universe(request.param))


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_money_adds_up_and_limits_hold(uni, system):
    e = Engine(uni, Config(system=system))
    pay, worst = e._pay, {"dir": 0, "close_group": 0, "loose_group": 0, "mkt": 0}

    def spy(u, size):
        for s in (0, 1):
            ps = [(k, len(p.units)) for k, p in e.pos.items() if p.side == s]
            worst["dir"] = max(worst["dir"], sum(n for _, n in ps))
            worst["mkt"] = max([worst["mkt"]] + [n for _, n in ps])
            for f in ("close_group", "loose_group"):
                tot = {}
                for sym, n in ps:
                    g = getattr(uni.m[sym].spec, f)
                    tot[g] = tot.get(g, 0) + n
                worst[f] = max([worst[f]] + list(tot.values()))
        pay(u, size)

    e._pay = spy
    e.run()
    assert len(e.trades) > 40 and any(r["taken"] for r in e.rolls)
    assert e.closed == pytest.approx(e.equity) and not e.pos and not e.held
    assert e.closed - 1_000_000 == pytest.approx(sum(t["pnl"] for t in e.trades), abs=1e-3)
    assert worst["mkt"] <= 4 and worst["close_group"] <= 6 and worst["loose_group"] <= 10 and worst["dir"] <= 12


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_no_look_ahead(system):
    """Cutting the data at a date changes nothing before that date."""
    ms = random_universe(5)
    full = Engine(Universe(ms), Config(system=system)).run()
    cut = full.cal[450]
    part = walk(Engine(Universe(until(ms, cut)), Config(system=system)), 450)
    assert part.daily == full.daily[:451] and part.trades == [t for t in full.trades if t["exit_date"] <= cut]


def _drop(c, gone):
    """The contract with some sessions missing."""
    keep = [i for i in range(len(c.dates)) if i not in gone]
    pick = lambda x: np.asarray(x)[keep]
    return Contract(c.name, [c.dates[i] for i in keep], pick(c.open), pick(c.high), pick(c.low), pick(c.close),
                    pick(c.volume), c.last_trade, c.first_notice, None if c.bars is None else [c.bars[i] for i in keep], c.tick)


def test_no_look_ahead_in_the_breakout_record_when_sessions_are_missing():
    """The month of an open breakout misses two sessions that another month has. Nothing is judged from that."""
    rows = CRUDE + [(28.0, 28.4, 27.95, 28.3)] + [(28.3, 28.5, 28.0, 28.4)] * 5
    a, b = _drop(contract("A", rows, volume=1000.0), {N0 + 2, N0 + 3}), contract("B", flat(len(rows), 28.2, 1.0), volume=1.0)
    m = Market(spec(), [a, b])
    full = ReadyMarket(m).breaks
    assert full[N0 + 3] == [(float("-inf"), None)]
    for k in range(N0, len(rows)):
        assert ReadyMarket(until([m], b.dates[k])[0]).breaks == full[:k + 1], k


def test_no_look_ahead_in_the_breakout_record_near_expiry():
    """Inside the roll window with no month to move to, the last day in the data is not treated as the month's last."""
    rows = CRUDE + [(28.0, 28.4, 27.95, 28.3)] + [(28.3, 28.5, 28.0, 28.4)] * 5
    c = contract("A", rows, last_trade=weekdays(len(rows) + 8)[-1])
    m = Market(spec(), [c])
    full = ReadyMarket(m).breaks
    for k in range(N0, len(rows)):
        assert ReadyMarket(until([m], c.dates[k])[0]).breaks == full[:k + 1], k
    assert full[-1] == [(float("-inf"), None)]


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_no_look_ahead_with_random_missing_sessions(system):
    ms = random_universe(8, n=420, syms=("CL", "HO"))
    rng = np.random.default_rng(8)
    for m in ms:
        m.contracts = [_drop(c, {int(j) + x for j in rng.integers(1, len(c.dates) - 3, 12) for x in (0, 1)}) for c in m.contracts]
    full = Universe(ms)
    e = Engine(full, Config(system=system)).run()
    for cut in range(200, 419, 11):
        u = Universe(until(ms, full.dates[cut]))
        for s, rm in u.m.items():
            n = len(rm.dates)
            assert rm.breaks == full.m[s].breaks[:n], (s, cut)
        assert walk(Engine(u, Config(system=system)), cut).daily == e.daily[:cut + 1], cut


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_mirror_image_gives_the_same_result(system):
    """Negated prices swap long and short and must give the same money (ties in ranking aside)."""
    ms = random_universe(6, syms=("ZB",))
    neg = [Market(m.spec, [Contract(c.name, c.dates, -c.open, -c.low, -c.high, -c.close, c.volume, c.last_trade, None,
                                    [np.column_stack([b[:, 0], -b[:, 1], -b[:, 3], -b[:, 2]]) for b in c.bars])
                           for c in m.contracts]) for m in ms]
    a, b = (Engine(Universe(x), Config(system=system)).run() for x in (ms, neg))
    assert len(a.trades) > 5 and [r["equity"] for r in a.daily] == pytest.approx([r["equity"] for r in b.daily])
    assert [t["dir"] for t in a.trades] == [-t["dir"] for t in b.trades]


@pytest.mark.parametrize("system", ["S1", "S2"])
def test_a_system_alone_matches_the_account_on_one_contract(system):
    """The roll check's "run alone" side agrees with a one-contract account that no limit touches."""
    for seed in range(4):
        m = random_universe(20 + seed, n=300, syms=("ZB",), every=400)[0]
        m.contracts[0].last_trade = dt.date(2030, 1, 1)
        u = Universe([m])
        e = Engine(u, Config(system=system, start_equity=1e9))
        side = system_sides(u.m["ZB"].contracts[0], system, 0.01)
        for i, d in enumerate(e.cal):
            e.day(d)
            if i >= 100:
                p = e.pos.get("ZB")
                assert (p.side if p else None) == side[i], (seed, i)


def test_a_contract_can_have_its_own_tick():
    m = crude([(28.0, 28.5, 27.95, 28.4)])
    m.contracts[0].tick = 0.05                                          # breakout one 0.05 tick above 28.29, plus a tick
    assert fills(walk(engine([m], system="S2", slippage=True), N0).pos["CL"]) == [28.39]
