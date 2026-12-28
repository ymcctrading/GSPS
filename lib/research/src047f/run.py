"""The one command for a real run: python3 -m src047f.run dev FOLDER OUT [--approval WORDS].
Stops unless the code is a clean commit equal to --sha and every data file matches DATA-HASHES.sha256. Nothing about
performance is printed; the report is written to OUT/report.json when all arms are done. A stopped run resumes from
its finished random-entry chunks."""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import subprocess

from .data import split_date
from .load import APPROVAL, load_markets
from .study import run_window

HERE = os.path.dirname(os.path.abspath(__file__))
DEV_WORDS = "run futures dev"


def file_hash(path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def check_data(folder, listing) -> str:
    """Every listed file must match; returns the hash of the list itself."""
    with open(listing) as f:
        rows = [line.split() for line in f if line.strip()]
    bad = [name for want, name in rows if file_hash(os.path.join(folder, name)) != want]
    if bad:
        raise AssertionError(f"{len(bad)} data files differ from the locked list: {bad[:5]}")
    return file_hash(listing)


def split() -> dict:
    with open(os.path.join(HERE, "split.json")) as f:
        s = {k: dt.date.fromisoformat(v) for k, v in json.load(f).items()}
    if s["dev_end"] != split_date(s["first"], s["last"]) or s["holdout_start"] <= s["dev_end"]:
        raise AssertionError("split.json does not follow the split rule")
    return s


def clean_commit(want) -> str:
    git = lambda *a: subprocess.check_output(["git", "-C", HERE, *a], text=True).strip()
    sha = git("rev-parse", "HEAD")
    if sha != want:
        raise AssertionError(f"code is at {sha}, not the frozen {want}")
    if git("status", "--porcelain", "--untracked-files=no") or git("status", "--porcelain", "--", HERE, HERE + "/../src047",
                                                                         HERE + "/../src047g"):
        raise AssertionError("the working tree is not clean")
    return sha


def main(argv=None, arms=None, lab=None):
    p = argparse.ArgumentParser()
    p.add_argument("window", choices=("dev", "holdout"))
    p.add_argument("folder")
    p.add_argument("out")
    p.add_argument("--sha", required=True)
    p.add_argument("--approval", required=True, help="the owner's written words")
    p.add_argument("--workers", type=int, default=os.cpu_count())
    a = p.parse_args(argv)
    if a.approval != (DEV_WORDS if a.window == "dev" else APPROVAL):
        raise PermissionError("the owner's written go is missing")
    report = os.path.join(a.out, "report.json")
    if os.path.exists(report):
        raise FileExistsError("this window has been run; there are no re-runs")
    s = split()
    stamp = {"code": clean_commit(a.sha), "data": check_data(a.folder, os.path.join(HERE, "DATA-HASHES.sha256"))}
    start, end = (s["first"], s["dev_end"]) if a.window == "dev" else (s["holdout_start"], s["last"])
    markets, notes = load_markets(a.folder, end, s["dev_end"], a.approval)
    chunks = os.path.join(a.out, "chunks")
    os.makedirs(chunks, exist_ok=True)
    res = run_window(markets, start, end, stamp, chunk_dir=chunks, workers=a.workers, holdout=a.window == "holdout",
                     arms=arms, lab=lab)
    res["data_notes"] = notes
    with open(report + ".tmp", "w") as f:
        json.dump(res, f, indent=1, default=str)
    os.replace(report + ".tmp", report)
    print("done", report, file_hash(report))


if __name__ == "__main__":
    main()
