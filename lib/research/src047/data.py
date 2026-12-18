"""Yahoo daily data for the ETF-proxy study: fetch, log, label, split into dev and a locked holdout file.

Every response is logged (time in ET, URL, HTTP status, bytes, sha256 of the body). Rows with null prices are
labelled "null_ohlc" and dropped; sessions on the reference calendar (SPY's dates) that an ETF lacks are labelled
"missing_vs_reference". Rows dated after DEV_END go only to the holdout directory, written read-only; the dev
loader never opens it. Yahoo's chart OHLC is split-adjusted and not dividend-adjusted; dividends come from its
"div" events.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import stat
import subprocess
from zoneinfo import ZoneInfo

import numpy as np

from .engine import DEV_END, HOLDOUT_START, Series

NY = ZoneInfo("America/New_York")
URL = ("https://query1.finance.yahoo.com/v8/finance/chart/{sym}?period1={p1}&period2={p2}"
       "&interval=1d&events=div%7Csplit&includeAdjustedClose=true")


def _now_et():
    return dt.datetime.now(NY).strftime("%Y-%m-%d %I:%M:%S %p ET")


def fetch(sym: str, start: dt.date, end: dt.date, log_path: str) -> bytes:
    p1 = int(dt.datetime(start.year, start.month, start.day, tzinfo=dt.timezone.utc).timestamp())
    p2 = int(dt.datetime(end.year, end.month, end.day, tzinfo=dt.timezone.utc).timestamp())
    url = URL.format(sym=sym.replace("^", "%5E"), p1=p1, p2=p2)
    r = subprocess.run(["curl", "-s", "-A", "Mozilla/5.0", "-w", "\n%{http_code}", url], capture_output=True)
    body, _, code = r.stdout.rpartition(b"\n")
    rec = {"time_et": _now_et(), "symbol": sym, "url": url, "http": code.decode(), "bytes": len(body),
           "sha256": hashlib.sha256(body).hexdigest()}
    with open(log_path, "a") as f:
        f.write(json.dumps(rec) + "\n")
    if code != b"200":
        raise RuntimeError(f"{sym}: HTTP {code.decode()}")
    return body


def parse(body: bytes) -> dict:
    j = json.loads(body)["chart"]
    if j.get("error"):
        raise RuntimeError(str(j["error"]))
    r = j["result"][0]
    q = r["indicators"]["quote"][0]
    dates = [dt.datetime.fromtimestamp(t, NY).date() for t in r["timestamp"]]
    divs = {}
    for ev in (r.get("events") or {}).get("dividends", {}).values():
        divs[dt.datetime.fromtimestamp(ev["date"], NY).date()] = float(ev["amount"])
    splits = [{"date": str(dt.datetime.fromtimestamp(ev["date"], NY).date()), "ratio": ev.get("splitRatio")}
              for ev in (r.get("events") or {}).get("splits", {}).values()]
    rows, nulls = [], []
    for k, d in enumerate(dates):
        vals = [q["open"][k], q["high"][k], q["low"][k], q["close"][k]]
        if any(v is None for v in vals):
            nulls.append(str(d))
            continue
        rows.append({"date": str(d), "open": vals[0], "high": vals[1], "low": vals[2], "close": vals[3],
                     "div": divs.get(d, 0.0)})
    return {"meta": {"exchange": r["meta"].get("fullExchangeName"), "currency": r["meta"].get("currency")},
            "rows": rows, "null_ohlc": nulls, "splits": splits,
            "dividends_unmatched": [str(d) for d in divs if str(d) not in {x["date"] for x in rows}]}


def _write(path, obj, lock=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
    data = json.dumps(obj, indent=0, sort_keys=True).encode()
    with open(path, "wb") as f:
        f.write(data)
    if lock:
        os.chmod(path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
    return hashlib.sha256(data).hexdigest()


def build(symbols, start, end, out_dir, reference="SPY"):
    """Fetch every symbol, label missing days against the reference calendar, split dev / holdout."""
    log = os.path.join(out_dir, "FETCH-LOG.jsonl")
    parsed, raw_hash = {}, {}
    for sym in symbols:
        body = fetch(sym, start, end, log)
        raw_hash[sym] = hashlib.sha256(body).hexdigest()
        hold_raw = os.path.join(out_dir, "holdout-LOCKED", "raw", f"{sym.replace('^', '_')}.json")
        os.makedirs(os.path.dirname(hold_raw), exist_ok=True)
        if os.path.exists(hold_raw):
            os.chmod(hold_raw, stat.S_IRUSR | stat.S_IWUSR)
        with open(hold_raw, "wb") as f:      # raw bodies contain holdout rows: kept in the locked directory
            f.write(body)
        os.chmod(hold_raw, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
        parsed[sym] = parse(body)
    ref_dates = {r["date"] for r in parsed[reference]["rows"]}
    summary = []
    for sym, p in parsed.items():
        have = {r["date"] for r in p["rows"]}
        first = min(have) if have else None
        missing = sorted(d for d in ref_dates if first and d >= first and d not in have)
        extra = sorted(d for d in have if d not in ref_dates)
        dev = [r for r in p["rows"] if r["date"] <= str(DEV_END)]
        hold = [r for r in p["rows"] if r["date"] >= str(HOLDOUT_START)]
        lab = lambda xs, f: [x for x in xs if f(x)]
        isdev = lambda x: x <= str(DEV_END)
        ishold = lambda x: x >= str(HOLDOUT_START)
        name = sym.replace("^", "_")
        h_dev = _write(os.path.join(out_dir, "dev", f"{name}.json"), {
            "symbol": sym, "meta": p["meta"], "splits": [s for s in p["splits"] if isdev(s["date"])],
            "rows": dev, "labels": {"null_ohlc": lab(p["null_ohlc"], isdev),
                                     "missing_vs_reference": lab(missing, isdev),
                                     "extra_vs_reference": lab(extra, isdev)}})
        h_hold = _write(os.path.join(out_dir, "holdout-LOCKED", f"{name}.json"), {
            "symbol": sym, "splits": [s for s in p["splits"] if ishold(s["date"])], "rows": hold,
            "labels": {"null_ohlc": lab(p["null_ohlc"], ishold), "missing_vs_reference": lab(missing, ishold),
                       "extra_vs_reference": lab(extra, ishold)}}, lock=True)
        summary.append({"symbol": sym, "exchange": p["meta"]["exchange"], "raw_sha256": raw_hash[sym],
                        "first": first, "dev_rows": len(dev), "dev_last": dev[-1]["date"] if dev else None,
                        "dev_null_ohlc": len(lab(p["null_ohlc"], isdev)),
                        "dev_missing_vs_reference": len(lab(missing, isdev)),
                        "dev_extra_vs_reference": len(lab(extra, isdev)),
                        "dev_dividends": sum(1 for r in dev if r["div"] > 0),
                        "dev_splits": [s for s in p["splits"] if isdev(s["date"])],
                        "dev_sha256": h_dev, "holdout_rows": len(hold), "holdout_sha256": h_hold})
    with open(log, "a") as f:
        f.write(json.dumps({"time_et": _now_et(), "event": "split-written", "summary": summary}) + "\n")
    return summary


def load_dev(out_dir, symbols) -> dict:
    """Read only the dev files. Refuses rows after DEV_END."""
    data = {}
    for sym in symbols:
        with open(os.path.join(out_dir, "dev", f"{sym.replace('^', '_')}.json")) as f:
            j = json.load(f)
        rows = j["rows"]
        dates = [dt.date.fromisoformat(r["date"]) for r in rows]
        if dates and max(dates) > DEV_END:
            raise AssertionError(f"{sym}: dev file holds a row after {DEV_END}")
        arr = lambda k: np.array([r[k] for r in rows], float)
        data[sym] = Series(dates=dates, open=arr("open"), high=arr("high"), low=arr("low"), close=arr("close"),
                           div=arr("div"))
    return data


def load_holdout(out_dir, symbols, hash_file, approval: str) -> dict:
    """Holdout read (PREREG v1 section 8). Refuses unless `approval` quotes Chuck's written go, and every locked
    file matches the committed hash list. Returns dev + holdout rows joined, so indicators warm up on dev bars."""
    import hashlib as _h
    if not approval or "read the holdout" not in approval.lower():
        raise PermissionError("holdout read needs Chuck's written go, quoted (\"read the holdout\")")
    want = {}
    for line in open(hash_file):
        if line.strip() and not line.startswith("#"):
            h, path = line.split()
            want[path] = h
    for path, h in want.items():
        got = _h.sha256(open(os.path.join(out_dir, path), "rb").read()).hexdigest()
        if got != h:
            raise AssertionError(f"{path}: hash {got} does not match the committed list")
    dev = load_dev(out_dir, symbols)
    out = {}
    for sym in symbols:
        with open(os.path.join(out_dir, "holdout-LOCKED", f"{sym.replace('^', '_')}.json")) as f:
            rows = json.load(f)["rows"]
        d = dev[sym]
        hd = [dt.date.fromisoformat(r["date"]) for r in rows]
        arr = lambda k, base: np.concatenate([base, np.array([r[k] for r in rows], float)])
        out[sym] = Series(dates=list(d.dates) + hd, open=arr("open", d.open), high=arr("high", d.high),
                          low=arr("low", d.low), close=arr("close", d.close), div=arr("div", d.div))
    return out
