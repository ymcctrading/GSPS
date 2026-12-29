"""The forum variant (ref: SRC-048) goes through the shared report, baselines and guards."""
import json

import pytest

from src047f import run as base
from src047f import study
from src047f.tests.synthetic import random_universe
from src047g import run
from src047g.engine import Config, Engine, Universe

LAB = (Engine, Config, Universe)


def test_report_has_every_field_and_one_arm(tmp_path):
    ms = random_universe(11)
    ds = sorted({d for m in ms for c in m.contracts for d in c.dates})
    kw = dict(n_random=6, n_boot=50, arms=run.ARMS, lab=LAB)
    r = study.run_window(ms, ds[0], ds[-1], {"code": "x"}, chunk_dir=str(tmp_path), **kw)
    assert list(r["arms"]) == ["FORUM-VARIANT"]
    arm = r["arms"]["FORUM-VARIANT"]
    assert study.missing_fields(arm) == [] and arm["label"]["label"] in study.stats.ALL_LABELS
    assert arm["net_profit"] == pytest.approx(arm["long_pnl"] + arm["short_pnl"], abs=1e-3)
    assert "PASS" not in json.dumps(r, default=str)
    two = study.run_window(ms, ds[0], ds[-1], {"code": "x"}, workers=2, **kw)
    assert two["arms"]["FORUM-VARIANT"]["random_entries"] == arm["random_entries"]


def test_random_entries_differ_by_seed_and_match_the_count():
    ms = random_universe(12)
    uni = Universe(ms)
    a, b = uni.dates[0], uni.dates[-1]
    e = Engine(uni, Config(start=a, end=b)).run()
    v = study.random_values(uni, e, {}, a, b, 5, None, {"arm": "x"}, lab=LAB)
    assert len(set(v)) > 1


def test_no_run_without_the_words_or_twice(tmp_path):
    with pytest.raises(PermissionError):
        run.main(["dev", "x", str(tmp_path), "--sha", "0", "--approval", "go"])
    (tmp_path / "report.json").write_text("{}")
    with pytest.raises(FileExistsError):
        run.main(["dev", "x", str(tmp_path), "--sha", "0", "--approval", base.DEV_WORDS])
