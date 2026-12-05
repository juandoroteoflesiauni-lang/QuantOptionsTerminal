"""Reference parity and fail-closed checks for the P3a-only runner."""

from __future__ import annotations

import json
import math
from collections import Counter
from datetime import date
from pathlib import Path

import duckdb
import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1 import power_gate as gate
from volatility_vrp.v2_1.ledger import PilotLedger


FIXTURE = Path(__file__).resolve().parents[4] / "fixtures/v2_1_power_gate_reference.json"
REFERENCE = json.loads(FIXTURE.read_text(encoding="utf-8"))


def _read_only(*arrays):
    originals = tuple(np.array(a, dtype=float) for a in arrays)
    for a in originals:
        a.setflags(write=False)
    return originals


def _compare(actual, expected, *, relative=False):
    a, b = np.asarray(actual, dtype=float), np.asarray(expected, dtype=float)
    np.testing.assert_array_equal(np.isnan(a), np.isnan(b))
    np.testing.assert_allclose(a, b, rtol=0, atol=1e-9, equal_nan=True)
    if relative:
        positive = b > 0
        np.testing.assert_allclose(a[positive], b[positive], rtol=1e-9, atol=0)


def test_atr14_reference_positivity_and_immutability():
    case = REFERENCE["atr14"]
    x, y, evaluation = _read_only(case["train_x"], case["train_y"], case["eval_x"])
    copies = x.copy(), y.copy(), evaluation.copy()
    scale = gate.calibrate_atr14(x, y)
    _compare(scale, case["scale"], relative=True)
    forecasts = gate.forecast_atr14(scale, evaluation)
    _compare(forecasts, case["forecast"], relative=True)
    assert np.all(forecasts[np.isfinite(forecasts)] > 0)
    assert math.isnan(gate.calibrate_atr14(np.array([0.0]), np.array([1.0])))
    assert np.isnan(gate.forecast_atr14(math.nan, evaluation)).all()
    for source, original in zip((x, y, evaluation), copies):
        np.testing.assert_array_equal(source, original)


def test_log_har_duan_reference_positivity_and_immutability():
    case = REFERENCE["log_har_duan"]
    x, y, evaluation = _read_only(case["train_x"], case["train_y"], case["eval_x"])
    copies = x.copy(), y.copy(), evaluation.copy()
    forecast = gate.forecast_log_har_duan(x, y, evaluation)
    _compare(forecast, case["forecast"], relative=True)
    assert np.all(np.isfinite(forecast) & (forecast > 0))
    for source, original in zip((x, y, evaluation), copies):
        np.testing.assert_array_equal(source, original)


def test_log_har_duan_constant_columns_rank_and_tiny_targets():
    y = np.array([1e-220, 2e-220, 3e-220])
    fixed = np.full((3, 3), 0.1)
    out = gate.forecast_log_har_duan(fixed, y, np.array([[1.0, 2.0, -3.0], [1.0, math.nan, 3.0]]))
    _compare(out, [float(y.mean()), None], relative=True)
    collinear = np.column_stack((np.arange(3), -np.arange(3), np.ones(3)))
    assert np.isnan(gate.forecast_log_har_duan(collinear, y, fixed)).all()
    assert np.isnan(gate.forecast_log_har_duan(fixed, np.array([0.0, 1.0, 2.0]), fixed)).all()


def test_unbalanced_point_losses_and_paired_daily_average():
    case = REFERENCE["panel"]
    y, base, candidate = _read_only(case["target"], case["baseline"], case["candidate"])
    b = gate.point_losses(y.ravel(), base.ravel()).reshape(y.shape)
    c = gate.point_losses(y.ravel(), candidate.ravel()).reshape(y.shape)
    _compare(b, case["point_base"])
    _compare(c, case["point_candidate"])
    paired = gate.paired_dates(b, c)
    _compare(paired.base, case["daily_base"])
    _compare(paired.candidate, case["daily_candidate"])
    np.testing.assert_array_equal(paired.active_symbols, case["active_symbols"])
    assert paired.n_empty_dates == case["n_empty_dates"]


@pytest.mark.parametrize("case", REFERENCE["hac"], ids=lambda case: f"lag{case['lag']}")
def test_bartlett_mde_neff_and_verdict_reference(case):
    ref = REFERENCE["panel"]
    b, c = _read_only(ref["daily_base"], ref["daily_candidate"])
    pairs = gate.PairedDates(b, c, np.asarray(ref["active_symbols"]), ref["n_empty_dates"])
    for verdict_case in case["cases"]:
        actual = gate.hac_power(pairs, projected=case["projected"], max_lag=case["lag"], mre=verdict_case["mre"])
        assert actual["lag"] == case["lag"]
        assert actual["verdict"] == verdict_case["verdict"]
        for key in ("gamma_0", "omega", "n_eff", "mde_abs_nom", "mde_abs_bonf8", "mde_rel_nom", "mde_rel_bonf8"):
            _compare(actual[key], case[key], relative=True)


def test_invalid_hac_and_descriptive_mre():
    for b, c, reason in (([1], [2], "INSUFFICIENT_PAIRED_DATES"),
                         ([0, 0], [1, 2], "NONPOSITIVE_BASELINE_LOSS"),
                         ([1, 2], [2, 3], "NONPOSITIVE_HAC_VARIANCE"),
                         ([.2, .2, .2], [.1, .1, .1], "NONPOSITIVE_HAC_VARIANCE")):
        pairs = gate.PairedDates(np.array(b), np.array(c), np.ones(len(b)), 0)
        result = gate.hac_power(pairs, projected=1070, max_lag=1, mre=0.05)
        assert result["verdict"] == "INVALID" and result["reason_code"] == reason
        assert math.isnan(result["mde_rel_nom"])
        if reason == "NONPOSITIVE_HAC_VARIANCE":
            assert result["omega"] == result["gamma_0"] == 0.0
    pairs = gate.PairedDates(np.array([1., 2., 3.]), np.array([1., 2.5, 2.5]), np.ones(3), 0)
    result = gate.hac_power(pairs, projected=1070, max_lag=None, mre=None)
    assert result["verdict"] == "DESCRIPTIVE" and np.isfinite(result["mde_rel_bonf8"])


def test_projection_is_calendar_only(monkeypatch):
    def prohibited(*args, **kwargs):
        raise AssertionError("Projection must not query a catalog")

    monkeypatch.setattr(duckdb, "connect", prohibited)
    monkeypatch.setattr(intraday, "load_intraday_observations", prohibited)
    assert gate.project_oos() == {
        "source": "nyse_calendar.py", "end_date": "2026-05-27", "sessions_after_pilot": 1094,
        "embargo_sessions": 22, "sessions_after_embargo": 1072, "oos_start_date": "2022-02-16",
        "T_oos_proj": {"2": 1070, "5": 1067},
    }


def test_pilot_sql_pushes_down_cutoff(tmp_path, monkeypatch):
    path = tmp_path / "synthetic.duckdb"
    raw_dates = "(VALUES (DATE '2022-01-13'), (DATE '2022-01-14'), (DATE '2026-05-28')) t(trade_date)"
    with duckdb.connect(str(path)) as db:
        db.execute(f"""CREATE TABLE rth_5m AS SELECT 'SPY' AS symbol, trade_date,
            trade_date AS available_trade_date, trade_date AS source_trade_date, trade_date AS effective_trade_date,
            1::BIGINT AS effective_at_utc_s, 0 AS bucket_id,
            100.0 AS open, 102.0 AS high, 99.0 AS low, 101.0 AS close, 20.0 AS volume,
            5 AS n_source_minutes, true AS pit_eligible, 'NO_SPLIT' AS split_status,
            1.0 AS price_split_factor, 1.0 AS split_ratio_on_trade_date FROM {raw_dates}""")
        db.execute(f"""CREATE TABLE daily_rv_intraday AS SELECT 'SPY' AS symbol, trade_date,
            trade_date AS available_trade_date, trade_date AS source_trade_date, trade_date AS effective_trade_date,
            1::BIGINT AS effective_at_utc_s, true AS pit_eligible, false AS is_quality_eligible,
            false AS is_full_rth_session, false AS is_early_close, false AS is_overnight_eligible,
            NULL::DOUBLE AS rv_5m_intraday, NULL::DOUBLE AS r_overnight_sq,
            NULL::DOUBLE AS rv_5m_total FROM {raw_dates}""")
    seen = []
    guard = intraday.assert_pit_columns

    def spy(columns, **kwargs):
        seen.extend(columns["trade_date"].astype("datetime64[D]").astype(date).tolist())
        guard(columns, **kwargs)

    monkeypatch.setattr(intraday, "assert_pit_columns", spy)
    observed = gate.load_pilot(path, ("SPY",))
    assert seen == [gate.PILOT_END, gate.PILOT_END]
    assert [row.trade_date for row in observed["SPY"]] == [gate.PILOT_END]


@pytest.mark.parametrize(("day", "message"), [
    (date(2022, 1, 14), "pilot cutoff"), (date(2026, 5, 28), "sealed cutoff"),
])
def test_post_query_pilot_guards(day, message, monkeypatch):
    def mocked_load(path, *, symbols, through):
        assert symbols == ("SPY",) and through == gate.PILOT_END
        return {"SPY": (intraday.Observation(day, None, None),)}

    monkeypatch.setattr(intraday, "load_intraday_observations", mocked_load)
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        gate.load_pilot("unused", ("SPY",))
    target = intraday.Targets(np.ones(1), np.ones(1, dtype=bool), np.array([2]), (None,))
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        gate.pilot_masks((day,), target)


@pytest.mark.parametrize("horizon", (2, 5))
def test_exact_label_purge(horizon):
    dates = gate._nyse_dates(gate.PILOT_START, gate.PILOT_END)
    n = len(dates)
    ends = np.arange(n) + horizon
    target = intraday.Targets(np.ones(n), ends < n, ends, (None,) * n)
    train, evaluate = gate.pilot_masks(dates, target)
    boundary = dates.index(date(2021, 7, 19))
    assert n == 252 and boundary == 126
    np.testing.assert_array_equal(np.flatnonzero(train), np.arange(boundary - horizon))
    np.testing.assert_array_equal(np.flatnonzero(evaluate), np.arange(boundary, n - horizon))
    assert np.all(target.label_end_idx[train] < boundary)
    assert not train[boundary - horizon]


def _synthetic_observations():
    rows, close = [], 100.0
    for i, day in enumerate(gate._nyse_dates(gate.PILOT_START, gate.PILOT_END)):
        prior = close
        opening = prior * (1.0 + 0.003 * math.cos(i * 0.57))
        close = opening * (1.0 + 0.005 * math.sin(i * 0.29))
        rth_var = (8e-5 + 5e-5 * math.cos(i * 0.23)) * (1 + 0.1 * math.sin(i * 0.71))
        on = math.log(opening / prior) ** 2 if i else math.nan
        share = 0.45 + 0.2 * math.sin(i * 0.41)
        ohlcv = (opening, max(opening, close) * 1.001, min(opening, close) * 0.999, close, 200.0)
        early = intraday.get_session_bounds(day).is_early_close
        n = 42 if early else 78
        bar = intraday.DailyRollup(ohlcv, ohlcv, n, 5 * n, True, True, 1.0, 1.0,
                                   share * rth_var, (1 - share) * rth_var)
        rv = intraday.DailyRV(True, True, True, early, bool(i), rth_var, on, rth_var + on)
        rows.append(intraday.Observation(day, bar, rv))
    return tuple(rows)


def _strict_load(text):
    def reject(constant):
        raise ValueError(f"Nonstandard JSON constant {constant}")

    return json.loads(text, parse_constant=reject)


def test_report_is_byte_reproducible_and_ledger_appends(tmp_path, monkeypatch):
    symbols = ("SPY", "QQQ", "STOCK", "ADR")
    universes = {"SPY": ("SPY",), "QQQ": ("QQQ",), "US_INDEX": ("SPY", "QQQ"),
                 "US_FULL": symbols[:3], "ADR_DUAL": ("ADR",), "BYMA_LITE": ()}
    rows = _synthetic_observations()
    monkeypatch.setattr(intraday, "load_universes", lambda: universes)
    monkeypatch.setattr(gate, "load_pilot", lambda catalog, requested: {symbol: rows for symbol in requested})
    report_path, ledger_path = tmp_path / "report.json", tmp_path / "trial.jsonl"
    report = gate.run_pilot("synthetic", report_path=report_path, ledger_path=ledger_path)
    first_report, first_ledger = report_path.read_bytes(), ledger_path.read_bytes()
    repeat = gate.run_pilot("synthetic", report_path=report_path, ledger_path=ledger_path)
    assert repeat == report and report_path.read_bytes() == first_report
    assert ledger_path.read_bytes().startswith(first_ledger)
    assert _strict_load(first_report) == report
    assert len(report["primary_cells"]) == 8 and len(report["secondary_cells"]) == 262
    assert all(cell["model"] == "C_C" and cell["admission"] == "primary"
               and cell["baseline"] == gate.CHAMPIONS[cell["universe"]] for cell in report["primary_cells"])
    assert any(cell["hac"]["verdict"] != "INVALID" for cell in report["primary_cells"])
    events = [_strict_load(line) for line in ledger_path.read_text(encoding="utf-8").splitlines()]
    assert Counter(event["event"] for event in events) == {"START": 542, "END": 542}
    by_trial = {}
    for event in events:
        assert event["phase"] == "PILOT_POWER_GATE" and event["oos_access"] is event["holdout_access"] is False
        assert event["manifest_sha256"] == report["manifest_sha256"]
        by_trial.setdefault(event["trial_id"], []).append(event)
    assert all([event["event"] for event in records] == ["START", "END"] for records in by_trial.values())
    run_ends = [event for event in events if event["family_id"] == "P3A_RUN" and event["event"] == "END"]
    assert {event["results_sha256"] for event in run_ends} == {report["report_sha256"]}
    assert all(event["parent_trial_id"] in by_trial for event in events if event["family_id"] != "P3A_RUN")


def test_ledger_records_failed_attempt(tmp_path):
    path = tmp_path / "failure.jsonl"
    ledger = PilotLedger(path, manifest_sha256="m", code_sha="c", data_sha256="d")
    with pytest.raises(ValueError, match="fault"):
        with ledger.trial(family_id="P3A_RUN", config_id="invalid"):
            raise ValueError("fault")
    start, end = [_strict_load(line) for line in path.read_bytes().splitlines()]
    assert start["trial_id"] == end["trial_id"]
    assert end["status"] == "ERROR" and end["reason_code"] == "ValueError"


def test_generated_artifacts_strict_json_and_linked_digests():
    if not gate.REPORT_PATH.exists() and not gate.LEDGER_PATH.exists():
        pytest.skip("Run the bounded pilot to generate its report and ledger")
    report = _strict_load(gate.REPORT_PATH.read_bytes())
    assert report["pilot_session_count"] == 252
    assert report["config"]["pilot"]["end"] == "2022-01-13"
    declared = report.pop("report_sha256")
    assert compute_report_sha256(report) == declared
    assert len(report["primary_cells"]) == 8 and len(report["secondary_cells"]) == 262
    events = [_strict_load(line) for line in gate.LEDGER_PATH.read_bytes().splitlines()]
    matching_runs = [event for event in events if event["event"] == "END" and event["results_sha256"] == declared]
    assert matching_runs
    cells = [*report["primary_cells"], *report["secondary_cells"]]
    expected = {compute_report_sha256(cell) for cell in cells}
    actual = {event["results_sha256"] for event in events
              if event["parent_trial_id"] == matching_runs[-1]["trial_id"] and event["event"] == "END"}
    assert actual == expected
