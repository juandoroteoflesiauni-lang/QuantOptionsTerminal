"""Synthetic and frozen-reference checks for the shared evaluation primitives."""

from datetime import date, datetime
import json
import math
from pathlib import Path

import numpy as np
import pytest

from research.common_eval.pit_guard import (
    MAX_TRADE_DATE,
    MAX_UTC_S,
    HoldoutBarrierBreachError,
    assert_pit_date_bounds,
    assert_pit_utc_bounds,
    sha256_lf_bytes,
    verify_frozen_hashes,
    write_strict_json_lf,
    write_strict_jsonl_lf,
)
from research.common_eval.stats_hardened import (
    holm_adjust,
    select_ridge,
    slice_metrics_by_regime,
    vol_targeting_backtest,
)


@pytest.fixture(scope="module")
def p3_reference():
    root = Path(__file__).resolve().parents[3]
    return json.loads((root / "fixtures/v2_2_oos_validation_reference.json").read_bytes())


def test_holm_preserves_fixed_family_monotonicity_and_missing_values(p3_reference):
    for case in p3_reference["holm"]:
        inputs = np.asarray([{
            "+inf": math.inf, "-inf": -math.inf, None: math.nan,
        }.get(p, p) for p in case["input"]], dtype=float)
        inputs.setflags(write=False)
        expected = case["expected"]
        if isinstance(expected, dict):
            with pytest.raises(ValueError, match="Holm"):
                holm_adjust(inputs)
        else:
            np.testing.assert_allclose(holm_adjust(inputs), np.asarray(expected, dtype=float), atol=1e-12, rtol=0)

    # Four hypotheses include one missing value. The candidate products in
    # sorted order are 0, 0.9 and 0.62. The last adjustment must stay at 0.9.
    np.testing.assert_allclose(holm_adjust([0.31, math.nan, 0.30, 0.0]), [0.90, math.nan, 0.90, 0.0],
                               atol=1e-12, rtol=0)
    assert holm_adjust([]).size == 0
    np.testing.assert_array_equal(holm_adjust([1.0, math.nan, 1.0]), [1.0, math.nan, 1.0])


@pytest.mark.parametrize("bad", [[[-0.1]], [-0.1], [1.1], [math.inf], [-math.inf]])
def test_holm_rejects_invalid_pvalues(bad):
    with pytest.raises(ValueError):
        holm_adjust(bad)


def test_ridge_uses_lowest_finite_score_then_largest_lambda(p3_reference):
    for case in p3_reference["ridge"]:
        scores = np.asarray(case["scores"], dtype=float)
        scores.setflags(write=False)
        selected = select_ridge(case["ridges"], scores)
        if case["expected"] is None:
            assert math.isnan(selected)
        else:
            assert selected == case["expected"]
    assert select_ridge([0.1, 1.0, 0.01], [math.inf, -math.inf, 0.5]) == 0.01
    assert select_ridge(np.array([0, 1], dtype=np.uint64), [0.01, 0.01]) == 1.0
    assert math.isnan(select_ridge([], []))
    with pytest.raises(ValueError):
        select_ridge([0.0], [0.0, 1.0])
    with pytest.raises(ValueError):
        select_ridge([math.inf], [0.0])


def test_zero_buffer_matches_p3_paths_and_paired_turnover(p3_reference):
    case = p3_reference["vol_targeting"]
    returns = np.asarray(case["next_log_returns"], dtype=float)
    returns.setflags(write=False)
    paths = []
    for index, (variances, cost) in enumerate(zip(case["forecasts"], case["cost_bps"], strict=True)):
        forecast = np.asarray(variances, dtype=float)
        forecast.setflags(write=False)
        default = vol_targeting_backtest(forecast, returns, cost)
        explicit = vol_targeting_backtest(forecast, returns, cost, no_trade_buffer=0.0)
        for key in ("weight", "turnover", "net", "abstained"):
            np.testing.assert_array_equal(default[key], explicit[key])
            np.testing.assert_allclose(default[key], np.asarray(case["expected"][index][key], dtype=float),
                                       atol=1e-12, rtol=0)
        assert default["mean_turnover"] == explicit["mean_turnover"]
        assert default["mean_turnover"] == pytest.approx(case["standalone_turnover"][index], abs=1e-12, rel=0)
        paths.append(default)
    for i, (forecast, cost) in enumerate(zip(case["forecasts"], case["cost_bps"], strict=True)):
        paired = vol_targeting_backtest(forecast, returns, cost, comparator_net=paths[1 - i]["net"])
        assert paired["mean_turnover"] == pytest.approx(case["paired_turnover"][i], abs=1e-12, rel=0)
        np.testing.assert_array_equal(paired["net"], paths[i]["net"])


def test_buffer_is_per_symbol_prefix_causal_and_uses_finite_net_support():
    targets = np.array([[0.5, 0.8], [0.55, 0.65], [0.7, 0.72], [math.nan, 0.88], [0.71, 0.94]])
    forecast = (0.1 / math.sqrt(252) / targets) ** 2
    returns = np.array([[0, 0.01], [math.nan, 0], [0.02, math.inf], [math.nan, -0.01], [0.01, 0.02]])
    forecast.setflags(write=False)
    returns.setflags(write=False)
    result = vol_targeting_backtest(forecast, returns, 4.0, no_trade_buffer=0.1)
    np.testing.assert_allclose(result["weight"], [[0.5, 0.8], [0.5, 0.65], [0.7, 0.65], [0, 0.88], [0.71, 0.88]],
                               atol=1e-12, rtol=0)
    np.testing.assert_allclose(result["turnover"], [[0.5, 0.8], [0, 0.15], [0.2, 0], [0.7, 0.23], [0.71, 0]],
                               atol=1e-12, rtol=0)
    assert result["net"][3, 0] == pytest.approx(-0.7 * 4 / 10_000, abs=1e-12, rel=0)
    assert math.isnan(result["net"][1, 0]) and math.isnan(result["net"][2, 1])
    assert result["mean_turnover"] == pytest.approx(math.fsum([0.5, 0.8, 0.15, 0.2, 0.7, 0.23, 0.71, 0]) / 8,
                                                   abs=1e-12, rel=0)
    comparator = np.zeros_like(forecast)
    comparator[0, 1] = math.nan
    comparator[4, 0] = math.inf
    comparator.setflags(write=False)
    paired = vol_targeting_backtest(forecast, returns, 4.0, no_trade_buffer=0.1, comparator_net=comparator)
    assert paired["mean_turnover"] == pytest.approx(math.fsum([0.5, 0.15, 0.2, 0.7, 0.23, 0]) / 6,
                                                   abs=1e-12, rel=0)
    for cut in range(1, len(forecast) + 1):
        prefix = vol_targeting_backtest(forecast[:cut], returns[:cut], 4.0, no_trade_buffer=0.1)
        for key in ("weight", "turnover", "net", "abstained"):
            np.testing.assert_array_equal(prefix[key], result[key][:cut])


def test_exact_no_trade_threshold_and_empty_turnover_support():
    assert vol_targeting_backtest([1e-10], [0.1], 2.0, no_trade_buffer=2.0)["weight"][0] == 0.0
    assert vol_targeting_backtest([1e-10], [0.1], 2.0, no_trade_buffer=math.nextafter(2.0, 0.0))["weight"][0] == 2.0
    assert math.isnan(vol_targeting_backtest([], [], 0.0)["mean_turnover"])
    assert math.isnan(vol_targeting_backtest([1e-5], [math.nan], 0.0)["mean_turnover"])
    assert math.isnan(vol_targeting_backtest([1e-5], [0.0], 0.0, comparator_net=[math.nan])["mean_turnover"])


@pytest.mark.parametrize("setting", [-1.0, math.inf, -math.inf, math.nan])
def test_backtest_rejects_invalid_cost_and_buffer(setting):
    with pytest.raises(ValueError, match="cost_bps"):
        vol_targeting_backtest([], [], setting)
    with pytest.raises(ValueError, match="no_trade_buffer"):
        vol_targeting_backtest([], [], 0.0, no_trade_buffer=setting)


def test_backtest_requires_aligned_returns_and_comparator():
    with pytest.raises(ValueError, match="aligned forecast"):
        vol_targeting_backtest([0.0], [[0.0]], 0.0)
    with pytest.raises(ValueError, match="Comparator"):
        vol_targeting_backtest([0.0], [0.0], 0.0, comparator_net=[[0.0]])


def test_regime_metrics_use_unique_dates_and_finite_values_per_regime():
    days = np.array(["2025-02-03", "2025-02-03", "2025-02-04", "NaT"], dtype="datetime64[D]")
    values = np.array([[1.0, 7.0], [3.0, math.inf], [5.0, -math.inf], [99.0, 99.0]])
    labels = np.array([["calm", "stress"], ["calm", "stress"], ["calm", "missing"], ["calm", "stress"]])
    for arr in (days, values, labels):
        arr.setflags(write=False)
    metrics = slice_metrics_by_regime(days, values, labels)
    assert metrics["calm"] == {"n_dates": 2, "n_values": 3, "mean": 3.0}
    assert metrics["stress"] == {"n_dates": 1, "n_values": 1, "mean": 7.0}
    assert metrics["missing"]["n_dates"] == metrics["missing"]["n_values"] == 0
    assert math.isnan(metrics["missing"]["mean"])
    np.testing.assert_array_equal(values[0], [1.0, 7.0])
    assert slice_metrics_by_regime([1, math.nan, math.inf, 4], [2, 99, 99, 3], ["A", "A", "A", None]) == {
        "A": {"n_dates": 1, "n_values": 1, "mean": 2.0},
    }
    with pytest.raises(ValueError, match="align"):
        slice_metrics_by_regime([1, 2], [0.0], ["A"])


def test_pit_bounds_accept_exact_cutoffs_and_integral_utc():
    assert_pit_date_bounds(MAX_TRADE_DATE)
    assert_pit_date_bounds([date(2026, 5, 27), "2026-05-26"])
    assert_pit_utc_bounds(MAX_UTC_S)
    assert_pit_utc_bounds(np.array([1779911999, 1779912000], dtype=np.int64))
    assert_pit_date_bounds([])
    assert_pit_utc_bounds([])


@pytest.mark.parametrize("value", ["2026-05-28", "20260527", "2026-02-31", datetime(2026, 5, 27), None])
def test_pit_date_rejects_holdout_and_malformed_dates(value):
    with pytest.raises(HoldoutBarrierBreachError, match="PIT date"):
        assert_pit_date_bounds(value)


@pytest.mark.parametrize("value", [1779912001, 1779912000000, math.nan, math.inf, -math.inf, True, "1779912000"])
def test_pit_utc_rejects_post_cutoff_and_invalid_timestamp_units(value):
    with pytest.raises(HoldoutBarrierBreachError, match="PIT UTC second"):
        assert_pit_utc_bounds(value)


def test_strict_json_and_jsonl_are_reproducible_and_frozen(tmp_path):
    document, ledger = tmp_path / "doc.json", tmp_path / "ledger.jsonl"
    write_strict_json_lf(document, {"z": 1, "a": None})
    assert document.read_bytes() == b'{\n  "a": null,\n  "z": 1\n}\n'
    write_strict_json_lf(document, {"a": None, "z": 1})
    assert document.read_bytes() == b'{\n  "a": null,\n  "z": 1\n}\n'
    write_strict_jsonl_lf(ledger, iter([{"event": "first"}, {"event": None}]))
    assert ledger.read_bytes() == b'{"event": "first"}\n{"event": null}\n'
    # Known SHA-256 of the exact three bytes "{}\n".
    digest = "ca3d163bab055381827226140568f3bef7eaac187cebd76878e0b63e9e442356"
    write_strict_json_lf(document, {})
    assert sha256_lf_bytes(document) == digest
    verify_frozen_hashes({document: digest.upper()})
    write_strict_json_lf(document, {"changed": True})
    with pytest.raises(ValueError, match="mismatch"):
        verify_frozen_hashes({document: digest})
    with pytest.raises(ValueError, match="Invalid frozen SHA-256"):
        verify_frozen_hashes({document: "invalid"})
    ledger.write_bytes(b"{}\r\n")
    with pytest.raises(ValueError, match="LF bytes"):
        sha256_lf_bytes(ledger)


@pytest.mark.parametrize("bad", [math.nan, math.inf, -math.inf])
def test_strict_writers_reject_nonfinite_values_without_partial_writes(tmp_path, bad):
    path = tmp_path / "artifact"
    path.write_bytes(b"existing\n")
    with pytest.raises(ValueError):
        write_strict_json_lf(path, {"nested": [bad]})
    assert path.read_bytes() == b"existing\n"
    with pytest.raises(ValueError):
        write_strict_jsonl_lf(path, [{"valid": True}, {"bad": bad}])
    assert path.read_bytes() == b"existing\n"
