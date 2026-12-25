"""The guards around a real run."""
import datetime as dt

import pytest

from src047f import run


def test_split_follows_the_rule():
    s = run.split()
    assert s["dev_end"] == dt.date(2021, 6, 18) and s["holdout_start"] == dt.date(2021, 6, 21)


def test_changed_data_stops_the_run(tmp_path):
    (tmp_path / "a").write_text("x")
    (tmp_path / "list").write_text(run.file_hash(tmp_path / "a") + "  a\n")
    run.check_data(tmp_path, tmp_path / "list")
    (tmp_path / "a").write_text("y")
    with pytest.raises(AssertionError):
        run.check_data(tmp_path, tmp_path / "list")


def test_no_run_without_the_words_or_twice(tmp_path):
    with pytest.raises(PermissionError):
        run.main(["dev", "x", str(tmp_path), "--sha", "0", "--approval", "go"])
    with pytest.raises(PermissionError):
        run.main(["holdout", "x", str(tmp_path), "--sha", "0", "--approval", run.DEV_WORDS])
    (tmp_path / "report.json").write_text("{}")
    with pytest.raises(FileExistsError):
        run.main(["dev", "x", str(tmp_path), "--sha", "0", "--approval", run.DEV_WORDS])


def test_wrong_code_stops_the_run():
    with pytest.raises(AssertionError):
        run.clean_commit("0" * 40)
