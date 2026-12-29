"""Every rule in PLAN-FUTURES-v2 on made-up data, plus the source's own printed examples."""
import datetime as dt

import numpy as np
import pytest

from src047f.engine import Config, Engine, Universe, system_sides
from src047f.market import (Contract, Market, Ready, ReadyMarket, Spec, days_left, n_series, true_range,
                            unit_contracts)
from .synthetic import contract, engine, flat, random_universe, spec, walk, weekdays

N0 = 70                                 # flat days before anything happens (55-day channel plus room)
CRUDE = flat(N0, 28.29, 1.20)           # 20- and 55-day breakout at 28.30, N = 1.20


def crude(extra, bars=None, sp=None, **kw):
    b = None if bars is None else {N0 + k: v for k, v in bars.items()}
    return Market(sp or spec(), [contract("CLA", CRUDE + extra, bars=b, **kw)])


def fills(p):
    return [round(u.fill, 6) for u in p.units]


def stops(p):
    return [round(u.stop, 6) for u in p.units]


# ---- the source's printed examples ---------------------------------------------------------------------------
@pytest.mark.parametrize("top,want_f,want_s", [
    (28.30, [28.30], [25.90]),
    (28.90, [28.30, 28.90], [26.50] * 2),
    (29.50, [28.30, 28.90, 29.50], [27.10] * 3),
    (30.10, [28.30, 28.90, 29.50, 30.10], [27.70] * 4),
])
def test_crude_entries_and_stops(top, want_f, want_s):
    e = walk(engine([crude([(28.0, top, 27.95, top)])], system="S2"), N0)
    p = e.pos[("S2", "CL")]
    assert fills(p) == want_f and stops(p) == want_s


def test_crude_gap_fill_keeps_its_own_stop():
    e = walk(engine([crude([(28.0, 29.6, 27.95, 29.55), (30.80, 30.85, 30.70, 30.80)])], system="S2"), N0 + 1)
    p = e.pos[("S2", "CL")]
    assert fills(p) == [28.30, 28.90, 29.50, 30.80] and stops(p) == [27.70, 27.70, 27.70, 28.40]


def test_gold_entries():
    m = Market(spec("GC", 100.0, 0.10), [contract("GCA", flat(N0, 309.90, 2.50) + [(309, 314, 308.8, 314)])])
    p = walk(engine([m], system="S2"), N0).pos[("S2", "GC")]
    assert fills(p) == [310.0, 311.25, 312.50, 313.75]


def test_whipsaw_stops():
    e = walk(engine([crude([(28.2, 30.15, 28.1, 30.15)], bars={0: [
        (28.2, 28.35, 28.1), (28.35, 28.95, 28.35), (28.95, 29.55, 28.95), (29.55, 30.15, 29.55)]})], system="S2", whipsaw=True), N0)
    p = e.pos[("S2", "CL")]
    assert fills(p) == [28.30, 28.90, 29.50, 30.10] and stops(p) == [27.70, 28.30, 28.90, 29.50]


HO = """.7220 .7124 .7124 .0096 .0134|.7170 .7073 .7073 .0097 .0132|.7099 .6923 .6923 .0176 .0134
.6930 .6800 .6838 .0130 .0134|.6960 .6736 .6736 .0224 .0139|.6820 .6706 .6706 .0114 .0137
.6820 .6710 .6710 .0114 .0136|.6795 .6720 .6744 .0085 .0134|.6760 .6550 .6616 .0210 .0138
.6650 .6585 .6627 .0065 .0134|.6701 .6620 .6701 .0081 .0131|.6965 .6750 .6965 .0264 .0138
.7065 .6944 .6944 .0121 .0137|.7115 .6944 .7087 .0171 .0139|.7168 .7100 .7124 .0081 .0136
.7265 .7120 .7265 .0145 .0136|.7265 .7098 .7098 .0167 .0138|.7184 .7110 .7184 .0086 .0135
.7280 .7200 .7228 .0096 .0133|.7375 .7227 .7359 .0148 .0134|.7447 .7310 .7389 .0137 .0134
.7420 .7140 .7162 .0280 .0141"""


def test_heating_oil_table_and_unit():
    t = np.array([[float(x) for x in r.split()] for r in HO.replace("\n", "|").split("|")])
    assert len(t) == 22
    tr = true_range(t[:, 0], t[:, 1], t[:, 2])
    assert np.allclose(tr, t[:, 3], atol=1e-9)
    # The first printed N (0.0134) is itself rounded, so its true value lies in 0.01335 to 0.01345. Some start in that
    # range must reproduce all 21 later printed values to four decimals.
    def table(start):
        return n_series(np.concatenate([np.full(20, start), tr[1:]]))[19:]
    good = [x for x in np.linspace(0.01335, 0.01345, 101) if np.abs(table(x) - t[:, 4]).max() <= 0.0000500001]
    assert good
    assert unit_contracts(1_000_000, 0.0141, 42_000) == 16
    assert unit_contracts(100_000, 0.0141, 42_000) == 1


def test_stepdown_uses_the_reduced_size():
    e = engine([crude([])])
    e._new_year(dt.date(2010, 1, 4))
    seen = []
    for eq in (900_001, 900_000, 820_001, 820_000, 756_000, 704_800, 990_000, 1_000_000):
        e.equity = eq
        e._stepdown(None)
        seen.append(round(e.notional))
    assert seen == [1_000_000, 800_000, 800_000, 640_000, 512_000, 409_600, 409_600, 1_000_000]
    e.equity = 820_000
    e._stepdown(None)
    assert round(e.notional) == 640_000                               # two cuts in one day
    e.equity = 700_000
    e._new_year(dt.date(2011, 1, 3))
    assert e.notional == 700_000 and e.next_cut == 630_000


def test_slipped_fill_moves_the_next_add_and_the_stop():
    # opens 1/2 N (0.60) past the breakout: the next add is a full N past the breakout
    e = walk(engine([crude([(28.90, 29.49, 28.85, 29.4)])], system="S2"), N0)
    p = e.pos[("S2", "CL")]
    assert fills(p) == [28.90] and round(p.add_trigger(), 6) == 29.50 and stops(p) == [26.50]
    # one tick of slippage is part of the actual fill
    e = walk(engine([crude([(28.0, 28.92, 27.95, 28.9)])], system="S2", slippage=True), N0)
    p = e.pos[("S2", "CL")]
    assert fills(p) == [28.31, 28.92] and stops(p) == [26.51, 26.52]


# ---- entries, exits, filter ----------------------------------------------------------------------------------
def test_one_tick_beyond_is_needed():
    e = walk(engine([crude([(28.0, 28.29, 27.95, 28.2)])], system="S2"), N0)
    assert not e.pos


def test_short_mirrors_long():
    e = walk(engine([crude([(27.5, 27.55, 26.40, 26.5)])], system="S2"), N0)
    p = e.pos[("S2", "CL")]
    assert p.side == 1 and fills(p) == [-27.08, -26.48] and stops(p) == [-28.88, -28.88]


@pytest.mark.parametrize("system,days", [("S1", 10), ("S2", 20)])
def test_exit_channel_length(system, days):
    up = [(28.0, 28.35, 27.95, 28.3)] + [(29.0, 29.0 + .001 * k, 28.5 + .001 * k, 28.8) for k in range(30)]
    m = crude(up + [(28.6, 28.6, 27.0, 27.2)])
    e = walk(engine([m], system=system, max_units=1), N0 + len(up))
    t = [x for x in e.trades if x["dir"] > 0]
    lows = [r[2] for r in up][-days:]
    assert len(t) == 1 and t[0]["reason"] == "channel" and t[0]["exit"] == pytest.approx(min(lows) - 0.01)


def _winner_then_break():
    """A 20-day breakout that leaves at a profit, then a smaller one that beats only the 20-day high."""
    up = [(28.2, 28.6, 28.1, 28.5)] + [(28.5 + k, 29.3 + k, 28.4 + k, 29.2 + k) for k in range(12)]
    top = up[-1][1]
    down = [(up[-1][3], up[-1][3], 30.0, 33.2)]                         # through the 10-day low, still well in profit
    rest = [(33.2, 33.6, 32.9, 33.3)] * 25
    return up + down + rest, top


def test_s1_skips_after_a_winner_and_takes_the_55_day_failsafe():
    seq, top = _winner_then_break()
    day = N0 + len(seq)
    e = walk(engine([crude(seq + [(33.3, 33.7, 33.2, 33.65)])], system="S1"), day)
    assert [t["reason"] for t in e.trades] and sum(t["pnl"] for t in e.trades) > 0
    assert ("S1", "CL") not in e.pos and e.skips[-1]["reason"] == "s1_filter_last_winner"
    hours = {len(seq): [(33.3, 33.7, 33.2), (33.7, top - 1, 33.7), (top - 1, top + 0.02, top - 1)]}
    e = walk(engine([crude(seq + [(33.3, top + 0.02, 33.2, top)], bars=hours)], system="S1"), day)
    p = e.pos[("S1", "CL")]
    assert p.entry_date == e.cal[day] and fills(p)[0] == pytest.approx(top + 0.01)
    # System 2 has no filter
    e = walk(engine([crude(seq + [(33.3, 33.7, 33.2, 33.65)])], system="S2"), day)
    assert not [s for s in e.skips if s["reason"] == "s1_filter_last_winner"]


def test_s1_takes_the_next_breakout_after_a_loser_in_either_direction():
    base = CRUDE[:-10] + [(27.7, 28.29, 25.0, 27.7)] + CRUDE[-9:]        # an old low, so the loss is no short breakout
    lose = [(28.0, 28.35, 27.95, 28.3), (28.2, 28.2, 25.4, 25.8)]       # long breakout, then 2N against
    rest = [(25.8, 26.3, 25.75, 26.0)] * 22
    m = Market(spec(), [contract("CLA", base + lose + rest + [(26.0, 26.5, 25.95, 26.45)])])
    e = walk(engine([m], system="S1"), N0 + 24)
    assert len(e.trades) == 1 and e.trades[0]["pnl"] < 0
    assert e.pos[("S1", "CL")].side == 0 and e.pos[("S1", "CL")].entry_date == e.cal[N0 + 24]


def test_filter_counts_a_breakout_that_was_skipped():
    seq, top = _winner_then_break()
    r = Ready(crude(seq + [(33.3, 33.7, 33.2, 33.65), (33.6, 33.6, 29.0, 29.2)]).contracts[0], spec())
    i = N0 + len(seq)
    assert r.last_won(i, 0) is True                                     # skipped breakout starts here
    assert r.last_won(i + 1, 0) is False                                # it lost, so the filter opens


def _two_months(first, second, last_trade_day):
    """Month A trades alone until month B, listed from the start, takes over the volume at A's expiry."""
    ds = weekdays(len(second) + 30)
    a = contract("A", first, last_trade=ds[last_trade_day], volume=1000.0)
    b = contract("B", second, volume=[10.0] * last_trade_day + [2000.0] * (len(second) - last_trade_day))
    return ReadyMarket(Market(spec(), [a, b]))


def test_one_record_for_the_market_across_months():
    """Month A's breakout wins; month B, flat and quiet, never had one. The market's record is still a winner."""
    seq, _ = _winner_then_break()
    n = N0 + len(seq)
    rm = _two_months(CRUDE + seq, flat(n + 30, 28.29, 1.20), n + 5)
    b = next(r for r in rm.contracts if r.name == "B")
    d = rm.dates[n + 20]
    assert rm.last_breakout(d, 10 ** 9) == (0, True) and b.last_won(b.idx[d], 0) is False


def test_an_open_breakout_follows_the_roll_by_the_price_gap():
    up = [(28.0 + k, 28.4 + k, 27.9 + k, 28.35 + k) for k in range(25)]
    n = N0 + len(up)
    lift = lambda rows, g: [tuple(x + g for x in r) for r in rows]
    fall = [(52.0, 52.1, 30.0, 30.2)] + [(30.2, 30.3, 30.1, 30.2)] * 5
    rm = _two_months(CRUDE + up, lift(CRUDE + up + fall, 10.0), n + 3)
    assert rm.last_breakout(rm.dates[n - 1], 10 ** 9) is None                    # still open, on month B by now
    assert (0, True) in [b for _, b in rm.breaks[n]]                              # B's 10-day exit, above the entry


def test_failsafe_entry_leaves_by_the_ten_day_exit():
    seq, top = _winner_then_break()
    after = [(top, top + 1, top - .5, top + .9)] + [(top + 1 + k, top + 2 + k, top + .5 + k, top + 1.9 + k) for k in range(14)]
    day = N0 + len(seq) + len(after)
    drop = [(top + 14, top + 14, top, top + .5)]
    e = walk(engine([crude(seq + after + drop + drop)], system="S1"), day)
    mine = [t for t in e.trades if t["pos_entry_date"] == e.cal[N0 + len(seq)]]
    r = e.u.m["CL"].contracts[0]
    assert mine and {t["exit_date"] for t in mine} == {e.cal[day]}
    assert r.x10[0][day] > r.x20[0][day] and mine[0]["exit"] == pytest.approx(r.x10[0][day])


# ---- intraday order ------------------------------------------------------------------------------------------
def test_order_inside_the_day_comes_from_the_bars():
    day = [(28.0, 28.4, 25.8, 28.3)]                                    # low through the stop, high through the entry
    low_first = {0: [(28.0, 28.0, 25.8), (27.0, 28.4, 27.0)]}
    high_first = {0: [(28.0, 28.4, 28.0), (28.3, 28.3, 25.8)]}
    e = walk(engine([crude(day, bars=high_first)], system="S2"), N0)
    assert (e.trades[0]["reason"], e.trades[0]["exit"]) == ("channel", 27.08)   # 20-day low sits above the 2N stop
    e = walk(engine([crude(day)], system="S2"), N0)                     # one bar only: the stop is taken as hit
    assert "stop_same_bar" in [t["reason"] for t in e.trades]
    e = walk(engine([crude(day, bars=low_first)], system="S2"), N0)     # the low breaks the 55-day low: short first
    assert e.trades[0]["dir"] == -1


def test_whipsaw_reenters_at_the_original_price():
    bars = {0: [(28.0, 28.35, 28.0), (28.3, 28.3, 27.6), (27.6, 28.1, 27.6), (28.1, 28.4, 28.0)]}
    e = walk(engine([crude([(28.0, 28.4, 27.6, 28.3)], bars=bars)], system="S2", whipsaw=True, slippage=True), N0)
    p = e.pos[("S2", "CL")]
    assert [t["reason"] for t in e.trades] == ["stop"]
    assert p.units[0].reentry and p.units[0].origin == pytest.approx(28.31) and fills(p) == [28.32]


def test_whipsaw_waits_end_with_the_system_exit():
    seq = [(28.0, 28.35, 27.95, 28.3), (28.2, 28.2, 27.6, 27.7), (27.6, 27.6, 27.0, 27.1), (28.0, 28.36, 27.9, 28.3)]
    e = walk(engine([crude(seq)], system="S2", whipsaw=True), N0 + 2)
    assert not [p for p in e.pos.values() if p.side == 0]               # 20-day low 27.09 broken: no more waiting


# ---- caps and ranking ----------------------------------------------------------------------------------------
def many(groups, last=(28.0, 30.2, 27.95, 30.2)):
    return [Market(spec(s, close=c, loose=l), [contract(s + "A", CRUDE + [last])]) for s, c, l in groups]


def in_turn(groups):
    """The same day for every market, but each breaks out one hour after the one before it."""
    ms = many(groups)
    for j, m in enumerate(ms):
        c = m.contracts[0]
        quiet = [(28.0, 28.05, 27.95)] * j
        m.contracts[0] = contract(c.name, CRUDE + [(28.0, 30.2, 27.95, 30.2)],
                                  bars={N0: quiet + [(28.0, 30.2, 27.95)] + [(30.2, 30.2, 30.1)] * 3})
    return ms


def units(e):
    return {k[1]: len(p.units) for k, p in e.pos.items()}


def test_close_cap_six():
    e = walk(engine(in_turn([("A", "x", "x"), ("B", "x", "x")]), system="S2"), N0)
    assert sum(units(e).values()) == 6 and {s["reason"] for s in e.skips} == {"cap_close"}


def test_loose_cap_ten():
    e = walk(engine(in_turn([("A", "a", "m"), ("B", "b", "m"), ("C", "c", "m")]), system="S2"), N0)
    assert sum(units(e).values()) == 10 and {s["reason"] for s in e.skips} == {"cap_loose"}


def test_direction_cap_twelve_and_both_sides():
    longs = many([(x, x, x) for x in "ABCD"])
    shorts = [Market(spec(s), [contract(s + "A", CRUDE + [(27.4, 27.45, 25.0, 25.1)])]) for s in "WXYZ"]
    e = walk(engine(longs + shorts, system="S2"), N0)
    by = [sum(len(p.units) for p in e.pos.values() if p.side == s) for s in (0, 1)]
    assert by == [12, 12] and {s["reason"] for s in e.skips} == {"cap_direction"}


def ranked(groups, last):
    """Market B is one dollar cheaper three months ago, so it is the stronger one; both signal in the same hour."""
    ms = many(groups, last)
    early = [tuple(v - 1 for v in x) for x in CRUDE[:14]] + CRUDE[14:]
    ms[1].contracts[0] = contract("BA", early + [last])
    return ms


@pytest.mark.parametrize("groups", [[("A", "x", "A"), ("B", "x", "B")], [("A", "A", "m"), ("B", "B", "m")]])
def test_signals_together_take_only_the_strongest_of_a_group(groups):
    e = walk(engine(ranked(groups, (28.0, 30.2, 27.95, 30.2)), system="S2"), N0)
    assert units(e) == {"B": 4} and [(x["symbol"], x["reason"]) for x in e.skips] == [("A", "weaker_in_group")]


def test_signals_together_sell_only_the_weakest_of_a_group():
    e = walk(engine(ranked([("A", "x", "x"), ("B", "x", "x")], (27.4, 27.45, 25.0, 25.1)), system="S2"), N0)
    assert units(e) == {"A": 4} and {p.side for p in e.pos.values()} == {1}


def test_unrelated_markets_that_signal_together_are_both_taken():
    e = walk(engine(ranked([("A", "A", "A"), ("B", "B", "B")], (28.0, 30.2, 27.95, 30.2)), system="S2"), N0)
    assert units(e) == {"A": 4, "B": 4}


def test_the_next_strongest_goes_when_the_strongest_cannot():
    ms = ranked([("A", "x", "x"), ("B", "x", "x")], (28.0, 30.2, 27.95, 30.2))
    ms[1] = Market(spec("B", point=1e9, close="x", loose="x"), ms[1].contracts)          # one contract is too big
    e = walk(engine(ms, system="S2"), N0)
    assert units(e) == {"A": 4} and [x["reason"] for x in e.skips] == ["zero_contracts"]


def test_a_market_left_out_can_signal_again_on_a_later_day():
    ms = ranked([("A", "x", "x"), ("B", "x", "x")], (28.0, 28.4, 27.95, 28.3))
    for m, nxt in zip(ms, ((28.3, 28.9, 28.2, 28.8), (28.3, 28.35, 28.2, 28.3))):
        c = m.contracts[0]
        rows = [tuple(x) for x in zip(c.open, c.high, c.low, c.close)]
        m.contracts[0] = contract(c.name, rows + [nxt])
    e = engine(ms, system="S2")
    assert units(walk(e, N0)) == {"B": 1}
    e = walk(engine(ms, system="S2"), N0 + 1)
    assert set(units(e)) == {"A", "B"}


def test_signals_in_an_earlier_hour_come_first():
    day = (28.0, 30.2, 27.95, 30.2)
    late = {N0: [(28.0, 28.1, 27.95), (28.1, 30.2, 28.1)]}
    early = {N0: [(28.0, 30.2, 27.95), (30.2, 30.2, 30.1)]}
    ms = [Market(spec(s, close="x"), [contract(s, CRUDE + [day], bars=b)]) for s, b in (("A", late), ("B", early))]
    assert units(walk(engine(ms, system="S2"), N0)) == {"B": 4, "A": 2}


def test_mix_has_two_half_books():
    e = walk(engine([crude([(28.0, 30.2, 27.95, 30.2)])], mix=True), N0)
    assert set(e.pos) == {("S1", "CL"), ("S2", "CL")}
    full = walk(engine([crude([(28.0, 30.2, 27.95, 30.2)])], system="S2"), N0).pos[("S2", "CL")].units[0].size
    assert full == 8 and {u.size for p in e.pos.values() for u in p.units} == {4}      # 10,000/1,200 and 5,000/1,200


def test_zero_contract_units_are_counted():
    e = walk(engine([crude([(28.0, 28.4, 27.95, 28.3)])], system="S2", start_equity=100_000.0), N0)
    assert not e.pos and e.skips[0]["reason"] == "zero_contracts"
    e = walk(engine([crude([(28.0, 28.4, 27.95, 28.3)])], system="S2"), N0)
    assert e.unit_orders == e.zero_small == 1


def test_monday_unit_size():
    r = Ready(contract("A", flat(25, 28.0, 1.0) + flat(10, 29.0, 3.0)), spec())
    for i, d in enumerate(r.dates):
        if i >= 25:
            monday = i - d.weekday()
            assert r.week_n[i] == r.n[monday - 1]


# ---- contract month and roll ---------------------------------------------------------------------------------
def two_months(new_rows, old_rows, left):
    """Old month's last trade is `left` weekdays after the final day; the new month is much later."""
    ds = weekdays(len(old_rows) + 60)
    old = contract("OLD", old_rows, last_trade=ds[len(old_rows) - 1 + left], volume=1000.0)
    new = contract("NEW", new_rows, last_trade=ds[-1] + dt.timedelta(days=200), volume=900.0)
    return Market(spec(), [old, new])


HELD = [(28.0, 28.4, 27.95, 28.3)] + [(28.3, 28.5, 28.0, 28.4)] * 5


def test_roll_when_the_new_month_would_hold_the_same_side():
    gap = 2.0
    new = [tuple(x + gap for x in r) for r in CRUDE + HELD]
    e = walk(engine([two_months(new, CRUDE + HELD, 10)], system="S2", slippage=True), len(CRUDE + HELD) - 1)
    p = e.pos[("S2", "CL")]
    assert e.held[("S2", "CL")].name == "NEW" and sum(r["taken"] for r in e.rolls) == 1 and len(p.units) == 1
    assert stops(p) == [pytest.approx(28.31 - 2.4 + gap)]               # stop moved by the gap
    assert p.add_trigger() == pytest.approx(28.31 + 0.6 + gap)
    size = p.units[0].size
    # no roll jump: P&L is the move in one month, less three ticks (entry, sell old, buy new) and three commissions
    want = ((28.4 - 28.30) - 0.03) * 1000 * size - 3 * 3.0 * size
    assert e.equity - 1_000_000 == pytest.approx(want)


def test_no_roll_when_the_new_month_would_not_hold_it():
    new = flat(len(CRUDE + HELD), 30.29, 1.20)                          # never broke out
    rows = CRUDE + HELD
    e = walk(engine([two_months(new, rows, 5)], system="S2"), len(rows) - 1)
    assert e.held[("S2", "CL")].name == "OLD" and not any(r["taken"] for r in e.rolls)
    e = walk(engine([two_months(new, rows, 3)], system="S2"), len(rows) - 1)
    assert not e.pos and e.trades[-1]["reason"] == "expiry_not_rolled" and e.trades[-1]["exit"] == 28.4


def test_no_roll_check_before_the_window():
    new = [tuple(x + 2 for x in r) for r in CRUDE + HELD]
    e = walk(engine([two_months(new, CRUDE + HELD, 16)], system="S2"), len(CRUDE + HELD) - 1)
    assert not e.rolls and e.held[("S2", "CL")].name == "OLD"


def test_first_notice_comes_before_last_trade():
    c = contract("A", CRUDE, last_trade=dt.date(2011, 1, 20), first_notice=dt.date(2010, 12, 31))
    assert c.deadline == dt.date(2010, 12, 31) and days_left(dt.date(2010, 12, 24), c.deadline) == 5


def test_active_month_uses_volume_up_to_the_day_before():
    n = 80
    va, vb = np.full(n, 1000.0), np.full(n, 10.0)
    vb[75:] = 9000.0
    m = Market(spec(), [contract("A", flat(n, 28, 1), dt.date(2010, 12, 1), va),
                        contract("B", flat(n, 28, 1), dt.date(2011, 3, 1), vb)])
    rm = ReadyMarket(m)
    assert rm.active[75].name == "A" and rm.active[76].name == "B"      # day 75's own volume is not used on day 75
    assert rm.active[63] is None and rm.active[64].name == "A"


def months(vol_far, last=(28.0, 28.4, 27.95, 28.3)):
    """The far month rose more over three months, so it is the stronger; the near month trades 1,000 a day."""
    far = [tuple(v - 1 for v in x) for x in CRUDE[:14]] + CRUDE[14:]
    return Market(spec(), [contract("NEAR", CRUDE + [last], volume=1000.0, last_trade=dt.date(2010, 9, 1)),
                           contract("FAR", far + [last], volume=vol_far, last_trade=dt.date(2010, 12, 1))])


def test_a_new_trade_uses_the_strongest_month_with_enough_volume():
    held = lambda v, **k: walk(engine([months(v, **k)], system="S2"), N0).held[("S2", "CL")].name
    assert held(500.0) == "FAR" and held(499.0) == "NEAR"
    assert held(500.0, last=(27.4, 27.45, 26.9, 27.0)) == "NEAR"                    # a sale uses the weakest


def test_month_strength_is_read_at_the_close_before():
    rm = ReadyMarket(months(900.0))
    for i, d in enumerate(rm.dates):
        if rm.active[i] is None:
            assert rm.pick[0][i] is rm.pick[1][i] is None
            continue
        st = {r.name: r.strength[i - 1] for r in rm.contracts}
        assert rm.pick[0][i].name == max(st, key=st.get) or len(set(st.values())) == 1


def test_only_one_month_is_ever_held():
    e = walk(engine([months(900.0, last=(28.0, 30.2, 27.95, 30.2))], system="S2"), N0)
    assert len(e.pos) == 1 and units(e) == {"CL": 4}


# ---- whole-account checks on random made-up markets ----------------------------------------------------------
ARMS = [dict(system="S1"), dict(system="S2"), dict(mix=True), dict(system="S2", whipsaw=True)]


@pytest.fixture(scope="module", params=[1, 2, 3])
def uni(request):
    return Universe(random_universe(request.param))


@pytest.mark.parametrize("kw", ARMS)
def test_money_adds_up_and_caps_hold(uni, kw):
    e = Engine(uni, Config(**kw))
    worst = {"dir": 0, "close": 0, "loose": 0, "mkt": 0}
    enter = e._pay

    def spy(u, size):
        for b in e.cfg.books:
            for s in (0, 1):
                ps = [(k[1], len(p.units)) for k, p in e.pos.items() if k[0] == b and p.side == s]
                worst["dir"] = max(worst["dir"], sum(n for _, n in ps))
                worst["mkt"] = max([worst["mkt"]] + [n for _, n in ps])
                for f in ("close", "loose"):
                    tot = {}
                    for sym, n in ps:
                        g = getattr(uni.m[sym].spec, f + "_group")
                        tot[g] = tot.get(g, 0) + n
                    worst[f] = max([worst[f]] + list(tot.values()))
        enter(u, size)

    e._pay = spy
    e.run()
    assert len(e.trades) > 40 and any(r["taken"] for r in e.rolls)
    assert e.daily[-1]["equity"] - 1_000_000 == pytest.approx(sum(t["pnl"] for t in e.trades), abs=1e-3)
    assert worst["mkt"] <= 4 and worst["close"] <= 6 and worst["loose"] <= 10 and worst["dir"] <= 12
    assert not e.pos and not e.held


@pytest.mark.parametrize("kw", ARMS)
def test_no_look_ahead(kw):
    """Cutting the data at a date changes nothing before that date."""
    from src047f.data import until
    ms = random_universe(5)
    full = Engine(Universe(ms), Config(**kw)).run()
    cut = full.cal[450]
    part = walk(Engine(Universe(until(ms, cut)), Config(**kw)), 450)
    assert [r["equity"] for r in part.daily] == [r["equity"] for r in full.daily[:451]]
    assert part.trades == [t for t in full.trades if t["exit_date"] <= cut]


@pytest.mark.parametrize("kw", ARMS)
def test_mirror_image_gives_the_same_result(kw):
    """Negated prices swap long and short and must give the same money (ties in ranking aside)."""
    ms = random_universe(6, syms=("ZB",))
    neg = [Market(m.spec, [Contract(c.name, c.dates, -c.open, -c.low, -c.high, -c.close, c.volume, c.last_trade, None,
                                    [np.column_stack([b[:, 0], -b[:, 1], -b[:, 3], -b[:, 2]]) for b in c.bars])
                           for c in m.contracts]) for m in ms]
    a, b = Engine(Universe(ms), Config(**kw)).run(), Engine(Universe(neg), Config(**kw)).run()
    assert len(a.trades) > 5
    assert [r["equity"] for r in a.daily] == pytest.approx([r["equity"] for r in b.daily])
    assert [t["dir"] for t in a.trades] == [-t["dir"] for t in b.trades]


def test_system_alone_matches_the_account_on_one_contract():
    """The roll check's "run alone" side agrees with a one-contract account that no cap touches."""
    for seed in range(4):
        m = random_universe(20 + seed, n=300, syms=("ZB",), every=400)[0]
        m.contracts[0].last_trade = dt.date(2030, 1, 1)
        for kw in (dict(system="S1"), dict(system="S2"), dict(system="S2", whipsaw=True)):
            uni = Universe([m])
            e = Engine(uni, Config(**kw))
            side = system_sides(uni.m["ZB"].contracts[0], kw["system"], kw.get("whipsaw", False), 0.01)
            agree = tot = 0
            for i in range(len(e.cal)):
                d = e.cal[i]
                e._new_year(d); e._walk_day(d); e._mark(d)
                if i >= 100:
                    p = e.pos.get((kw["system"], "ZB"))
                    agree += (p.side if p else None) == side[i]
                    tot += 1
            assert agree / tot > 0.97, (seed, kw, agree, tot)


def test_a_contract_can_have_its_own_tick():
    m = Market(spec(), [contract("CLA", CRUDE + [(28.0, 28.5, 27.95, 28.4)])])
    m.contracts[0].tick = 0.05                                          # breakout one 0.05 tick above 28.29, plus a tick
    assert fills(walk(engine([m], system="S2", slippage=True), N0).pos[("S2", "CL")]) == [28.39]
