"""P4a numerical, PIT, and blind-publication contract checks."""

from __future__ import annotations

import hashlib
import json
import math
import os
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256

from volatility_vrp.v2_1 import intraday_features as p2
from volatility_vrp.v2_1 import panel_hexp as panel
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit


ROOT = Path(__file__).resolve().parents[4]
REF = json.loads((ROOT / "fixtures/v2_1_panel_hexp_reference.json").read_text(encoding="utf-8"))
P3A_PREFIX_SHA = "79fa2724ad35298809b8c1d29b82dfb3a29d6a0bfad48dd8c65fb7fddbf1eade"
CUTS = (date(2021, 5, 3), date(2021, 6, 4), date(2021, 7, 19), date(2021, 9, 8), date(2021, 12, 1))


def readonly(values, dtype=float):
    result = np.asarray(values, dtype=dtype)
    result.setflags(write=False)
    return result


def parity(actual, expected):
    actual, expected = np.asarray(actual, dtype=float), np.asarray(expected, dtype=float)
    assert actual.shape == expected.shape
    np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
    finite = np.isfinite(expected)
    error = np.abs(actual[finite] - expected[finite])
    assert np.all(error <= 1e-9)
    nonzero = expected[finite] != 0.0
    assert np.all(error[nonzero] <= np.abs(expected[finite][nonzero]) * 1e-9)


def reference_series(inputs=None):
    inputs = REF["inputs"] if inputs is None else inputs
    dates = tuple(date.fromisoformat(day) for day in REF["inputs"]["dates"][:len(inputs["total"])])
    rs_pos, rs_neg, intraday, overnight, total = (
        readonly(inputs[key]) for key in ("pos", "neg", "intraday", "overnight", "total")
    )
    c_c = readonly(np.column_stack((np.full((len(dates), 7), np.nan), inputs["leverage"])).astype(float))
    unused = readonly(np.full(len(dates), np.nan))
    return p2.IntradayFeatures(
        dates, (), readonly(np.isfinite(total), bool), rs_pos, rs_neg, intraday, overnight, total,
        unused, unused, unused, c_c, unused, unused, {},
    )


@pytest.mark.parametrize("key", ("total", "intraday", "pos", "neg", "overnight"))
def test_hexp_smoother_independent_weighted_sum(key):
    parity(panel.hexp_smooth(readonly(REF["inputs"][key])), REF["smooth"][key])


def test_hexp_features_nesting_gaps_zero_and_readonly_inputs():
    series = reference_series()
    full = panel.build_hexp_features(series, series.rv_total)
    for cols in (3, 5, 9):
        parity(full[:, :cols], np.asarray(REF["hexp_c"], dtype=float)[:, :cols])
    assert full[29, 3] == 1.0
    assert full[29, 5] == 0.0
    assert math.isnan(full[77, 0]) and np.isfinite(full[77, 1:3]).all()
    assert np.isnan(full[40, :7]).all()
    assert np.all(np.abs(full[np.isfinite(full[:, 3]), 3]) <= 1)

    case = REF["joint_support"]
    partial = reference_series(case["inputs"])
    against_reference = panel.build_hexp_features(partial, partial.rv_total)
    expected = readonly(case["expected"])
    parity(against_reference[:, :3], expected[:, :3])
    np.testing.assert_array_equal(against_reference[:, 3:], expected[:, 3:])
    assert np.isnan(against_reference[[24, 28], 3:5]).all()
    assert np.isnan(against_reference[[26, 29], 5:7]).all()
    assert against_reference[25, 4] == against_reference[30, 4] == 1.0
    assert against_reference[27, 6] == against_reference[30, 6] == 0.25


def test_hexp_finite_zero_from_p2_counts_but_missing_catalog_total_does_not(monkeypatch):
    source = reference_series()
    p2_series = replace(source, rv_total=readonly(np.where(source.rv_total > 0.0, source.rv_total, np.nan)))
    monkeypatch.setattr(panel.intraday, "build_intraday_features", lambda rows, admission: p2_series)
    raw = [SimpleNamespace(trade_date=day, rv=SimpleNamespace(total=value))
           for day, value in zip(source.dates, source.rv_total)]
    missing = list(raw)
    missing[77] = SimpleNamespace(trade_date=source.dates[77], rv=SimpleNamespace(total=math.nan))
    rescaled_catalog = [SimpleNamespace(trade_date=row.trade_date, rv=SimpleNamespace(total=2 * row.rv.total))
                        for row in raw]
    result = panel._symbol_series({"ZERO": raw, "MISSING": missing, "CATALOG_SCALE": rescaled_catalog}, "primary")
    assert result["CATALOG_SCALE"].log_level == panel.training_log_level(source.dates, p2_series.rv_total)
    np.testing.assert_array_equal(result["ZERO"].features["Pool_HExp_C"],
                                  panel.build_hexp_features(source, source.rv_total))
    assert np.isfinite(result["ZERO"].features["Pool_HExp_A"][77, 1])
    assert math.isnan(result["MISSING"].features["Pool_HExp_A"][77, 1])


def test_exact_prefixes_on_five_real_pilot_calendar_dates():
    series = reference_series()
    full = panel.build_hexp_features(series, series.rv_total)
    indices = [27, 33, 46, 68, 81]
    for n in indices:
        prefix = replace(
            series, dates=series.dates[:n], c_c=series.c_c[:n],
            rv_intraday=series.rv_intraday[:n], rv_total=series.rv_total[:n],
            rs_pos=series.rs_pos[:n], rs_neg=series.rs_neg[:n], overnight_sq=series.overnight_sq[:n],
        )
        np.testing.assert_array_equal(panel.build_hexp_features(prefix, prefix.rv_total), full[:n])


def test_exact_real_spy_prefixes_when_pilot_catalog_is_supplied():
    path = os.environ.get("QOT_V2_1_P4A_TEST_CATALOG")
    if not path:
        pytest.skip("Supply QOT_V2_1_P4A_TEST_CATALOG for the pilot-only real SPY prefix test")
    data = panel.load_pilot(path, ("SPY",))
    for mode in panel.ADMISSIONS:
        full = panel._symbol_series(data, mode)["SPY"]
        for cut in CUTS:
            prefix_rows = tuple(row for row in data["SPY"] if row.trade_date <= cut)
            prefix = panel._symbol_series({"SPY": prefix_rows}, mode)["SPY"]
            dates = prefix.series.dates
            assert dates[-1] == cut and dates == full.series.dates[:len(dates)]
            for model in panel.CANDIDATES[3:]:
                np.testing.assert_array_equal(prefix.features[model], full.features[model][:len(dates)])


def test_pooled_log_level_normalization_and_duan_independent_ols():
    cases = REF["pool"]
    dates = reference_series().dates
    levels, xs, ys = [], [], []
    for i in range(2):
        history = readonly(cases["histories"][i])
        level = panel.training_log_level(dates, history)
        parity(level, cases["levels"][i])
        future = np.asarray([day >= panel.PILOT_SPLIT for day in dates])
        assert panel.training_log_level(dates, readonly(np.where(future, 999999.0, history))) == level
        raw, y = readonly(cases["raw_design"][i]), readonly(cases["raw_target"][i])
        train = readonly(cases["purged"][i], bool)
        x_norm, y_norm = panel.normalize_pool_training(raw, y, train, level)
        parity(x_norm, cases["expected_x"][i])
        parity(y_norm, cases["expected_y"][i])
        levels.append(level)
        xs.append(x_norm)
        ys.append(y_norm)
        bounded = readonly(np.tile([0.4, -0.9, 0.03, 0.87, -1.5, -0.1], (len(raw), 1)))
        wide_x = readonly(np.column_stack((raw, bounded)))
        wide_norm, _ = panel.normalize_pool_training(wide_x, y, train, level)
        np.testing.assert_array_equal(wide_norm[:, 3:], bounded[train])
        train_nine = readonly(np.arange(len(raw)) < 9, bool)
        assert not len(panel.normalize_pool_training(raw, y, train_nine, level)[1])
        assert not len(panel.normalize_pool_training(raw, y, train, math.nan)[1])
    x_eval = readonly(np.concatenate(cases["eval_x"]))
    row_levels = readonly(np.repeat(levels, 2))
    pred = panel.forecast_pooled_duan(readonly(np.concatenate(xs)), readonly(np.concatenate(ys)), x_eval, row_levels)
    parity(pred.reshape(2, 2), cases["predictions"])
    assert math.isnan(panel.training_log_level(dates, readonly([np.nan] * len(dates))))
    assert math.isnan(panel.training_log_level(dates[:21], readonly(np.ones(21))))
    assert panel.training_log_level(dates[:22], readonly(np.ones(22))) == 0.0


def test_pool_eligibility_does_not_depend_on_evaluation_presence():
    series = reference_series()
    raw = readonly(REF["pool"]["raw_design"][0])
    y = readonly(REF["pool"]["raw_target"][0])
    none = readonly([], int)
    ten = readonly(np.arange(len(raw)) < 10, bool)
    nine = readonly(np.arange(len(raw)) < 9, bool)
    level = REF["pool"]["levels"][0]
    alive_in_train = panel._Symbol(series, level, {"Pool_C_A": raw})
    born_after_split = replace(alive_in_train, log_level=math.nan)
    samples = {
        "NO_EVAL": panel._Sample(alive_in_train, y, ten, none, none),
        "TOO_SHORT": panel._Sample(alive_in_train, y, nine, none, none),
        "LATE": panel._Sample(born_after_split, y, ten, none, none),
    }
    eligible, x, target = panel._pool_training(samples, tuple(samples), "Pool_C_A")
    assert tuple(eligible) == ("NO_EVAL",) and x.shape == (10, 3) and target.shape == (10,)


def test_prediction_keeps_every_prefix_when_last_exponential_overflows():
    fit = QlikeExpRidgeFit(readonly([0.0, 1.0, 0.0, 0.0]), readonly([0.0, 0.0, 0.0]),
                           readonly([1.0, 1.0, 1.0]), 0)
    level = math.log(0.01)
    raw = readonly([[level + x, level, level] for x in (0.1, -0.2, 1.5, -0.6, 0.9, 2.0, 1000.0)])
    predictions = panel.predict_pool_rows(fit, raw, level)
    for cut in range(1, len(raw)):
        np.testing.assert_array_equal(panel.predict_pool_rows(fit, raw[:cut], level), predictions[:cut])
    parity(predictions[:-1], [0.01 * math.exp(x) for x in (0.1, -0.2, 1.5, -0.6, 0.9, 2.0)])
    assert math.isnan(predictions[-1])


@pytest.mark.parametrize("case", REF["hac"], ids=lambda case: f"lag={case['lag']}")
def test_zero_padded_bartlett_hac_and_all_mde_bounds(case):
    base, candidate = readonly(case["base"]), readonly(case["candidate"])
    args = dict(projected=case["projected"], max_lag=case["lag"], mre=0.035)
    got = panel.blind_hac_power(base, candidate, **args)
    for key, expected in case["expected"].items():
        parity(got[key], expected)
    assert got["le_mre"] == {label: got[f"mde_rel_{label}"] <= 0.035 for label in panel.FAMILY_SIZES}
    if case["lag"] == 2:
        assert panel.blind_hac_power(base, candidate, **(args | {"max_lag": None})) == got
    if case["lag"] == 1:
        cell = panel._paired_cell(base[:, None], candidate[:, None], horizon=2, projected=1070, mre=0.035)
        assert cell["hac"] == got and cell["n_eval_dates"] == 10
        assert cell["n_paired_dates"] == 7 and cell["n_empty_dates"] == 3
        bounds = [got[f"mde_rel_{key}"] for key in panel.FAMILY_SIZES]
        for mre, verdict in zip(
            (bounds[0] / 2, *bounds, None),
            ("UNDERPOWERED", "NOMINAL_ONLY", "POWERED_B2", "POWERED_B4", "POWERED_B8", "DESCRIPTIVE"),
        ):
            assert panel.blind_hac_power(base, candidate, **(args | {"mre": mre}))["verdict"] == verdict


def test_paired_cell_uses_common_symbols_within_each_date():
    base = readonly([[0.2, 0.8], [0.31, math.nan], [0.4, math.nan], [0.25, 0.80]])
    candidate = readonly([[0.5, math.nan], [math.nan, 0.25], [0.5, 0.6], [0.43, 0.9]])
    cell = panel._paired_cell(base, candidate, horizon=2, projected=1070, mre=0.035)
    assert cell["active_symbols"] == dict(min=1, mean=4 / 3, max=2)
    assert cell["n_empty_dates"] == 1
    parity(cell["mean_L_base"], (0.2 + 0.4 + (0.25 + 0.80) / 2) / 3)


def test_ulp_jitter_and_one_paired_date_are_invalid():
    base, candidate = readonly([0.3, 0.4, 0.5]), readonly([0.2, 0.3, 0.4])
    got = panel.blind_hac_power(base, candidate, projected=1070, max_lag=1, mre=0.05)
    assert got["verdict"] == "INVALID" and got["reason_code"] == "DEGENERATE_HAC_VARIANCE"
    assert 0.0 < got["gamma_0"] <= 1e-24 and math.isnan(got["mde_rel_bonf8"])
    got = panel.blind_hac_power(base, readonly([0.2, np.nan, np.nan]), projected=1070, max_lag=1, mre=0.05)
    assert got["verdict"] == "INVALID" and got["reason_code"] == "INSUFFICIENT_PAIRED_DATES"
    got = panel.blind_hac_power(readonly([1e-315] * 3), readonly([1.0, 2.0, 3.0]),
                                projected=1070, max_lag=1, mre=0.05)
    assert got["verdict"] == "INVALID" and got["reason_code"] == "NONFINITE_RELATIVE_MDE"
    assert all(math.isnan(got[f"mde_rel_{key}"]) and got["le_mre"][key] is None for key in panel.FAMILY_SIZES)


@pytest.mark.parametrize(("day", "message"), [(date(2022, 1, 14), "pilot"), (date(2026, 5, 28), "sealed")])
def test_double_post_load_barrier_and_fixed_p2_sql_argument(monkeypatch, day, message):
    def injected_rows(catalog, *, symbols, through):
        assert catalog == "unused" and symbols == ("SPY",) and through == date(2022, 1, 13)
        return {"SPY": (p2.Observation(day, None, None),)}

    monkeypatch.setattr(p2, "load_intraday_observations", injected_rows)
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        panel.load_pilot("unused", ("SPY",))
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        panel.training_log_level((day,), readonly([0.01]))
    with pytest.raises(HoldoutBarrierBreachError, match=message):
        panel._symbol_series({"SPY": (p2.Observation(day, None, None),)}, "primary")


@pytest.mark.parametrize("horizon", (2, 5))
def test_strict_pilot_purge_and_frozen_oos_projection(horizon):
    dates = panel._nyse_dates(panel.PILOT_SPLIT - timedelta(days=14), panel.PILOT_SPLIT + timedelta(days=14))
    end = readonly(np.arange(len(dates)) + horizon, int)
    target = p2.Targets(readonly(np.ones(len(dates))), readonly(np.ones(len(dates)), bool), end, ())
    train, evaluate = panel.pilot_masks(dates, target)
    split = dates.index(date(2021, 7, 19))
    np.testing.assert_array_equal(np.flatnonzero(train), np.arange(split - horizon))
    np.testing.assert_array_equal(np.flatnonzero(evaluate), np.arange(split, len(dates) - horizon))
    assert not train[split - horizon] and end[split - horizon] == split
    projection = panel.project_oos()
    assert projection["T_oos_proj"] == {"2": 1070, "5": 1067}
    assert projection["oos_start_date"] == "2022-02-16" and projection["embargo_sessions"] == 22


def test_report_is_blind_strict_json_and_ledger_prefix_is_intact():
    def reject_constant(value):
        raise ValueError(f"Unexpected non-JSON constant: {value}")

    def check_keys(items):
        keys = dict(items)
        assert not {"mean_delta", "mean_L_cand"} & keys.keys()
        return keys

    def parse(raw):
        return json.loads(raw, parse_constant=reject_constant, object_pairs_hook=check_keys)

    report = parse(panel.REPORT_PATH.read_bytes())
    json.dumps(report, allow_nan=False)
    digest = report.pop("report_sha256")
    assert compute_report_sha256(report) == digest
    assert report["phase"] == panel.PHASE and report["oos_access"] is report["holdout_access"] is False
    assert report["code_sha"] == panel._code_sha()
    assert len(report["cells"]) == 1620
    assert len({(c["admission"], c["horizon"], c["ridge_lambda"], c["universe"], c["model"], c["baseline"])
                for c in report["cells"]}) == 1620
    lines = panel.LEDGER_PATH.read_bytes().splitlines(keepends=True)
    prefix = b"".join(lines[:542]).replace(b"\r\n", b"\n")
    assert hashlib.sha256(prefix).hexdigest() == P3A_PREFIX_SHA
    events = [parse(line) for line in lines[542:3784]]
    assert len(events) == 3242
    assert all(e["phase"] == panel.PHASE and e["oos_access"] is e["holdout_access"] is False for e in events)
    runs = [e for e in events if e["family_id"] == "P4A_RUN" and e["event"] == "END"
            and e["results_sha256"] == digest]
    assert len(runs) >= 1
    run_id = runs[-1]["trial_id"]
    children = [e for e in events if e["parent_trial_id"] == run_id]
    starts = {e["trial_id"] for e in children if e["event"] == "START"}
    ends = {e["trial_id"]: e for e in children if e["event"] == "END"}
    assert starts == ends.keys() and len(ends) == len(report["cells"])
    assert {e["results_sha256"] for e in ends.values()} == {compute_report_sha256(c) for c in report["cells"]}
