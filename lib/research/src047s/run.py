"""The one real run: python3 -m src047s.run FOLDER OUT --sha SHA --plan PLAN --approval WORDS [--minutes M]
Development years only: there is no way to ask for the locked ones. Call it again until it says done; it resumes from its
finished parts. Nothing about performance is printed. Needs src047f (the file reader of the first futures run) on the path."""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import multiprocessing as mp
import os
import pickle
import subprocess
import time
from zoneinfo import ZoneInfo

import numpy as np

from src047p.market import Contract, Market, Spec

from . import study

HERE = os.path.dirname(os.path.abspath(__file__))
WORDS = "Run it as planned"
START, END = dt.date(2010, 6, 6), dt.date(2021, 6, 18)
DATA_LIST = "df97f5a25a2dedc46651c87367d69a50d4ce7a9fc14c0a7af1774ad2aa9cf800"          # sha256 of the locked file list
READER = {"load.py": "3efaafc9c0866d440f35108600e70b13a114523163f20d3c768f1be037f3a924", "data.py": "e1e249a73e0abf4cb325918a88bd21c5c0cd6fb8b4f6e6737bfe1577503661a6", "market.py": "8bb4d621334cfac00baeaf2773cad4d7a8356b0a8a6e66ea5b2472482f9ae9e3"}
CHUNK = 100
_S: dict = {}


def file_hash(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def clean_commit(want):
    git = lambda *a: subprocess.check_output(["git", "-C", HERE, *a], text=True).strip()
    if git("rev-parse", "HEAD") != want or git("status", "--porcelain", "--", HERE, os.path.join(HERE, "..", "src047p")):
        raise AssertionError("the code is not the frozen commit")
    return want


def convert(markets) -> list:
    """The reader's markets as the approved engine's own types."""
    return [Market(Spec(m.spec.symbol, m.spec.point, m.spec.tick, m.spec.close_group, m.spec.loose_group),
                   [Contract(c.name, c.dates, c.open, c.high, c.low, c.close, c.volume, c.last_trade, c.first_notice, c.bars, c.tick)
                    for c in m.contracts]) for m in markets]


def load(folder, out):
    import src047f
    from src047f.load import load_markets
    where = os.path.dirname(os.path.abspath(src047f.__file__))
    if {k: file_hash(os.path.join(where, k)) for k in READER} != READER:
        raise AssertionError("the file reader is not the one that was checked")
    listing = os.path.join(folder, "DATA-HASHES.sha256")
    if file_hash(listing) != DATA_LIST:
        raise AssertionError("the list of data files has changed")
    with open(listing) as f:
        rows = [x.split() for x in f if x.strip()]
    with mp.Pool(8) as pool:
        got = pool.map(file_hash, [os.path.join(folder, n) for _, n in rows])
    if got != [w for w, _ in rows]:
        raise AssertionError("a data file has changed")
    markets, notes = load_markets(folder, END, END)
    return convert(markets), notes


def save(path, obj, how="json"):
    with open(path + ".tmp", "wb" if how == "pickle" else "w") as f:
        pickle.dump(obj, f) if how == "pickle" else json.dump(obj, f, indent=1, default=str)
    os.replace(path + ".tmp", path)


def _one(seed):
    return study.random_value(_S["uni"], _S["held"], _S["cals"], START, END, seed)


def main(argv=None, markets=None, runs=study.RANDOM_RUNS):
    p = argparse.ArgumentParser()
    p.add_argument("folder")
    p.add_argument("out")
    p.add_argument("--sha", required=True)
    p.add_argument("--plan", required=True)
    p.add_argument("--approval", required=True, help="the owner's written words")
    p.add_argument("--minutes", type=float, default=9.0)
    a = p.parse_args(argv)
    t0, now = time.time(), lambda: dt.datetime.now(ZoneInfo("America/New_York")).strftime("%Y-%m-%d %I:%M:%S %p ET")
    if a.approval != WORDS:
        raise PermissionError("the owner's written go is missing")
    report = os.path.join(a.out, "report.json")
    if os.path.exists(report):
        raise FileExistsError("this test has been run; there are no re-runs")
    stamp = {"code": a.sha if markets is not None else clean_commit(a.sha), "plan": file_hash(a.plan), "data": DATA_LIST}
    os.makedirs(a.out, exist_ok=True)
    first = os.path.join(a.out, "accounts.pickle")
    if not os.path.exists(first):
        notes = {}
        if markets is None:
            markets, notes = load(a.folder, a.out)
        s1, sw = study.accounts(markets, START, END)
        uni = study.RandomUniverse(markets)
        cals = study.tradable(uni, START, END)
        pos = {"System 1": study.positions(s1), "Swing": study.positions(sw)}
        save(first, {"stamp": stamp, "started": now(), "notes": notes, "markets": markets, "pos": pos, "cals": cals,
                     "held": {k: study.held_for(v, cals) for k, v in pos.items()},
                     "summary": {"System 1": study.summary(s1), "Swing": study.summary(sw)},
                     "refused": {"System 1": s1.skips, "Swing": sw.skips}, "daily": {"System 1": s1.daily, "Swing": sw.daily}}, "pickle")
        print("accounts done", now())
    with open(first, "rb") as f:
        got = pickle.load(f)
    if got["stamp"] != stamp:
        raise AssertionError("the saved part was made by other code, data or plan")
    values = {}
    _S.update(uni=study.RandomUniverse(got["markets"]), cals=got["cals"])
    for name in ("Swing", "System 1"):
        _S["held"], values[name] = got["held"][name], []
        with mp.get_context("fork").Pool(os.cpu_count()) as pool:
            for x in range(0, runs, CHUNK):
                path = os.path.join(a.out, f"random-{name.replace(' ', '')}-{x:05d}.json")
                if os.path.exists(path):
                    with open(path) as f:
                        part = json.load(f)
                    if part["stamp"] != stamp:
                        raise AssertionError(f"{path}: made by other code, data or plan")
                else:
                    if time.time() - t0 > a.minutes * 60:
                        print("not finished:", name, x, "of", runs, now())
                        return False
                    part = {"stamp": stamp, "values": pool.map(_one, range(x + 1, min(runs, x + CHUNK) + 1), chunksize=5)}
                    save(path, part)
                values[name] += part["values"]
    diff = study.weekly_difference(got["pos"]["Swing"], got["pos"]["System 1"])
    res = {"started": got["started"], "finished": now(), "stamp": stamp, "window": [START, END], "data_notes": got["notes"],
           "difference_per_trade_in_N": diff, "accounts": {}}
    for name, s in got["summary"].items():
        v = np.array([x[0] for x in values[name]])
        res["accounts"][name] = {**s, "random": {"runs": len(v), "threshold": study.threshold(v), "median": float(np.median(v)),
                                                 "share_as_good_or_better": float((v >= s["return_over_maxdd"]).mean()),
                                                 "mean_trades": float(np.mean([x[1] for x in values[name]]))}}
    res["verdict"] = study.verdict(got["summary"]["Swing"], [x[0] for x in values["Swing"]], diff)
    save(os.path.join(a.out, "positions.json"), {"positions": got["pos"], "refused": got["refused"]})
    save(report, res)
    print("done", report, file_hash(report))
    return True


if __name__ == "__main__":
    main()
