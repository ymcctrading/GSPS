"""Reading vendor files, on files made up here."""
import csv
import datetime as dt
import io
import json

import numpy as np
import pytest

from src047f import load

zstandard = pytest.importorskip("zstandard")


def utc(*a):
    return int(dt.datetime(*a, tzinfo=dt.timezone.utc).timestamp())


def write(path, rows):
    f = io.StringIO()
    w = csv.DictWriter(f, list(rows[0]))
    w.writeheader()
    w.writerows(rows)
    path.write_bytes(zstandard.ZstdCompressor().compress(f.getvalue().encode()))


def bar(t, o, h, l, c, v, s, pub=1):
    p = lambda x: round(x * 1e9)
    return dict(ts_event=t * 10 ** 9, publisher_id=pub, open=p(o), high=p(h), low=p(l), close=p(c), volume=v, symbol=s)


def stat(day, pub, price, s, kind=3):
    return dict(ts_event=pub * 10 ** 9, ts_ref=utc(*day) * 10 ** 9, price=round(price * 1e9), stat_type=kind, symbol=s)


@pytest.fixture
def folder(tmp_path):
    (tmp_path / "raw").mkdir()
    (tmp_path / "pull").mkdir()
    plan = [dict(id=0, schema="ohlcv-1h", start="2019-10-01", end="2020-04-01"),
            dict(id=1, schema="statistics", start="2019-10-01", end="2020-04-01"),
            dict(id=2, schema="ohlcv-1d", start="2019-10-01", end="2020-04-01"),
            dict(id=3, schema="ohlcv-1h", start="2019-12-01", end="2020-03-01")]
    (tmp_path / "pull" / "plan.json").write_text(json.dumps(plan))
    # Monday 6 Jan (from Sunday evening), Tuesday 7 Jan, a holiday-evening hour that only settles on the 8th
    write(tmp_path / "raw" / "0000.csv.zst", [
        bar(utc(2020, 1, 5, 23), 60, 62, 59, 61, 5, "CLH0"), bar(utc(2020, 1, 6, 15), 61, 61.5, 60, 60.5, 5, "CLH0"),
        bar(utc(2020, 1, 7, 15), 60.5, 63, 60, 62, 9, "CLH0"), bar(utc(2020, 1, 8, 15), 62, 64, 62, 63, 9, "CLH0"),
        bar(utc(2020, 1, 9, 15), 64, 65, 64, 65, 2, "CLJ0")])
    write(tmp_path / "raw" / "0001.csv.zst", [
        stat((2020, 1, 6), utc(2020, 1, 6, 20), 60.4, "CLH0"), stat((2020, 1, 6), utc(2020, 1, 6, 22), 60.6, "CLH0"),
        stat((2020, 1, 6), utc(2020, 1, 20, 1), 99.0, "CLH0"), stat((2020, 1, 6), utc(2020, 1, 6, 23), 5.0, "CLH0", 9),
        stat((2020, 1, 8), utc(2020, 1, 8, 20), 62.9, "CLH0"),
        stat((2020, 1, 9), utc(2020, 1, 9, 20), 63.3, "CLH0"),
        stat((2020, 1, 10), utc(2020, 1, 10, 20), 63.3, "CLH0")])
    write(tmp_path / "raw" / "0002.csv.zst", [
        bar(utc(2020, 1, 6), 110, 115, 109, 112, 50, "KC  FMH0020!"), bar(utc(2020, 1, 7), 112, 118, 111, 117, 60, "KC  FMH0020!"),
        bar(utc(2020, 1, 7), 112, 118, 0, 0, 900, "KC  FMH0020!", 98), bar(utc(2020, 1, 8), 117, 119, 0, 116, 7, "KC  FMH0020!", 97),
        bar(utc(2020, 1, 9), 2 ** 63 / 1e9, 2 ** 63 / 1e9, 2 ** 63 / 1e9, 2 ** 63 / 1e9, 3, "KC  FMH0020!", 97)])
    write(tmp_path / "raw" / "0003.csv.zst", [
        bar(utc(2020, 1, 7, 10), 112, 113, 111, 112, 20, "KC  FMH0020!"), bar(utc(2020, 1, 7, 11), 112, 118, 112, 117, 40, "KC  FMH0020!")])
    with open(tmp_path / "pull" / "definitions.csv", "w") as f:
        w = csv.writer(f)
        w.writerow(["ts_recv", "symbol", "min_price_increment", "expiration"])
        w.writerow([utc(2020, 1, 10) * 10 ** 9, "CLH0", 10 ** 7, utc(2020, 2, 20, 19) * 10 ** 9])
        w.writerow([utc(2020, 1, 10) * 10 ** 9, "CLJ0", 10 ** 7, utc(2020, 3, 20, 19) * 10 ** 9])
        w.writerow([utc(2020, 1, 10) * 10 ** 9, "KC  FMH0020!", 5 * 10 ** 7, utc(2020, 3, 18, 17) * 10 ** 9])
    return tmp_path


def by_name(markets):
    return {c.name: c for m in markets for c in m.contracts}


def test_sessions_settlements_and_softs(folder):
    ms, notes = load.load_markets(str(folder), dt.date(2020, 1, 31), dt.date(2020, 1, 31))
    c = by_name(ms)
    cl, kc = c["CLH2020"], c["KCH2020"]
    assert cl.dates == [dt.date(2020, 1, 6), dt.date(2020, 1, 8), dt.date(2020, 1, 9)]  # the 7th never settled: joins the 8th
    assert list(cl.close) == [60.6, 62.9, 63.3]                                     # last one published in time
    assert (cl.open[0], cl.high[0], cl.low[0], cl.high[1]) == (60, 62, 59, 64)
    assert (cl.low[2], cl.high[2], cl.volume[2], cl.bars[2]) == (63.3, 63.3, 0, None)   # settled, no trade: flat bar
    assert cl.last_trade == dt.date(2020, 2, 20) and cl.first_notice is None and cl.tick == 0.01
    assert kc.bars[0] is None and len(kc.bars[1]) == 2 and list(kc.close) == [112, 117, 116]
    assert kc.volume[1] == 60 and list(kc.low) == [109, 111, 116]                 # off-market row out, missing low mended
    assert kc.tick == 0.05 and notes["soft_sessions_daily_bar_only"] == 2


def test_nothing_after_the_end_is_kept(folder):
    ms, _ = load.load_markets(str(folder), dt.date(2020, 1, 6), dt.date(2020, 1, 6))
    c = by_name(ms)
    assert c["CLH2020"].dates == [dt.date(2020, 1, 6)] and c["CLH2020"].high[0] == 62
    assert c["KCH2020"].dates == [dt.date(2020, 1, 6)]


def test_the_holdout_needs_the_written_go(folder):
    with pytest.raises(PermissionError):
        load.load_markets(str(folder), dt.date(2020, 1, 8), dt.date(2020, 1, 6))
    with pytest.raises(PermissionError):
        load.load_markets(str(folder), dt.date(2020, 1, 8), dt.date(2020, 1, 6), approval="yes")
    load.load_markets(str(folder), dt.date(2020, 1, 8), dt.date(2020, 1, 6), approval="read the futures holdout")


@pytest.mark.parametrize("s,end,want", [
    ("CLZ0", (2011, 1, 1), ("CL", 2010, 12)), ("CLZ0", (2021, 1, 1), ("CL", 2020, 12)),
    ("ZBH1", (2021, 4, 1), ("ZB", 2021, 3)), ("CLF0", (2020, 2, 1), ("CL", 2020, 1)),
    ("6EZ9", (2020, 1, 1), ("6E", 2019, 12)), ("SB  FMV0024!", (2024, 11, 1), ("SB", 2024, 10))])
def test_contract_names(s, end, want):
    assert load.contract_key(s, dt.date(*end)) == want


def test_first_notice_days():
    days = [d for d in (dt.date(2019, 1, 1) + dt.timedelta(k) for k in range(500)) if d.weekday() < 5]
    f = lambda r: load.first_notice(r, 2020, 3, days)                              # first business day: Mon 2 March
    assert f("GC") == dt.date(2020, 2, 28) and f("KC") == dt.date(2020, 2, 20)
    assert f("CT") == dt.date(2020, 2, 24) and f("CC") == dt.date(2020, 2, 24)      # ten before Mon 9 March
    assert f("CL") is None and f("SB") is None
    assert load.first_notice("GC", 2030, 3, days) == dt.date(2030, 2, 28)


def test_a_day_with_trades_but_no_settlement_is_a_session_when_another_market_settled(folder):
    p = folder / "raw" / "0003.csv.zst"
    rows = [bar(utc(2020, 1, 7, 15), 1500, 1510, 1490, 1505, 5, "GCG0")]
    write(p, rows)
    st = list(load._read(folder / "raw" / "0001.csv.zst")) + [stat((2020, 1, 7), utc(2020, 1, 7, 20), 1504, "GCG0")]
    write(folder / "raw" / "0001.csv.zst", st)
    ms, notes = load.load_markets(str(folder), dt.date(2020, 1, 31), dt.date(2020, 1, 31))
    cl = by_name(ms)["CLH2020"]
    assert cl.dates[:3] == [dt.date(2020, 1, 6), dt.date(2020, 1, 7), dt.date(2020, 1, 8)]
    assert cl.close[1] == 62 and notes["sessions_without_any_settlement"] == 1
