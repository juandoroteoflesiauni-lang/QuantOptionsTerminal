from bisect import bisect_left
from datetime import date
import hashlib
import json
import math
import os
from pathlib import Path

import numpy as np
import pytest

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256
from volatility_vrp.v2_1.intraday_features import Observation
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit
from volatility_vrp.v2_2 import orats_oos_validation as p3
from volatility_vrp.v2_2.orats_features import CoreSnapshot, OratsSnapshots
from volatility_vrp.v2_2.orats_power_gate import predict_orats_pool_rows


_FIXTURE = p3.ROOT / "fixtures/v2_2_oos_validation_reference.json"


@pytest.fixture(scope="module")
def reference():
    return json.loads(_FIXTURE.read_bytes())


@pytest.fixture(scope="module")
def spec():
    return p3.read_manifest()[0]


def _readonly(values):
    arr = np.asarray(values, dtype=float)
    arr.setflags(write=False)
    return arr


def _close(actual, expected):
    if isinstance(expected, dict):
        assert actual.keys() == expected.keys()
        for key, value in expected.items():
            _close(actual[key], value)
    else:
        a, b = np.asarray(actual, dtype=float), np.asarray(expected, dtype=float)
        np.testing.assert_array_equal(np.isnan(a), np.isnan(b))
        nonzero = np.isfinite(b) & (b != 0)
        zero = b == 0
        np.testing.assert_allclose(a[nonzero], b[nonzero], rtol=1e-9, atol=0)
        np.testing.assert_allclose(a[zero], b[zero], rtol=0, atol=1e-9)


def _bit_equal(left, right):
    np.testing.assert_array_equal(np.isnan(left), np.isnan(right))
    mask = ~np.isnan(left)
    np.testing.assert_array_equal(left[mask].view(np.uint64), right[mask].view(np.uint64))


def test_holm_fixed_family_and_missing_values(reference):
    for row in reference["holm"]:
        if isinstance(row["expected"], dict):
            assert row["expected"]["error"] == "ValueError"
            with pytest.raises(ValueError):
                p3.holm_adjust(row["input"])
        else:
            _close(p3.holm_adjust(_readonly(row["input"])), row["expected"])
    for value in (np.inf, -np.inf, -0.001, 1.001):
        with pytest.raises(ValueError):
            p3.holm_adjust([0.01, np.nan, value])


def test_ridge_largest_tie_in_both_orders(reference):
    for row in reference["ridge"]:
        value = p3.largest_best_ridge(row["ridges"], _readonly(row["scores"]))
        _close(value, row["expected"])


def test_select_ridge_uses_largest_tie_and_selective_centering(monkeypatch):
    n = 144
    dates = p3._nyse_dates(date(2021, 1, 15), date(2021, 11, 1))[:n]
    variance = _readonly(np.full((n, 1), 0.002))
    x = _readonly(np.full((n, 1, 10), 1.2))
    ends = np.arange(n)[:, None] + 2
    panel = p3.Panel(dates, ("SPY",), {p3.PRIMARY: x}, variance, variance, variance, variance,
                     {2: variance}, {2: ends}, {}, np.zeros_like(variance, dtype=bool))

    def same_fit(features, y, *, ridge_lambda):
        expected = 1.2 - math.log(0.002)
        np.testing.assert_allclose(features[:, [0, 1, 2, 9]], expected, rtol=0, atol=1e-14)
        np.testing.assert_array_equal(features[:, 3:9], 1.2)
        return QlikeExpRidgeFit(np.r_[0.1, np.zeros(10)], np.zeros(10), np.ones(10), 0)

    monkeypatch.setattr(p3, "fit_qlike_exp_ridge", same_fit)
    assert p3.select_ridge(panel, p3.PRIMARY, [0], 2, n, (0.001, 0.01, 0.1, 1.0)) == 1.0
    assert p3.select_ridge(panel, p3.PRIMARY, [0], 2, n, (0.1, 1.0, 0.001, 0.01)) == 1.0


def test_vectorized_prediction_matches_p2_bitwise_and_isolates_overflow():
    rng = np.random.default_rng(28)
    x = rng.normal(size=(29, 6, 13))
    levels = rng.normal(size=6)
    beta = rng.normal(size=14)
    beta[10] = 0.7
    fit = QlikeExpRidgeFit(beta, rng.normal(size=13), rng.uniform(0.3, 1.2, size=13), 0)
    x[2, 1, 9] = 4000.0
    x[4, 1, 9] = -4000.0
    x[7, 0, 5] = np.nan
    x, levels = _readonly(x), _readonly(levels)
    cols = (0, 1, 2, 9)
    actual = p3.predict_orats_block(fit, x, levels, cols)
    expected = np.column_stack([predict_orats_pool_rows(fit, x[:, j], level, cols) for j, level in enumerate(levels)])
    _bit_equal(actual, expected)
    assert np.isnan(actual[2, 1]) and np.isnan(actual[4, 1]) and np.isfinite(actual[[1, 3, 5], 1]).all()


def test_chronological_turnover_and_pairwise_net_mask(reference):
    case = reference["vol_targeting"]
    returns = _readonly(case["next_log_returns"])
    rich = [p3.vol_targeting(_readonly(values), returns, cost)
            for values, cost in zip(case["forecasts"], case["cost_bps"], strict=True)]
    for i, (actual, expected) in enumerate(zip(rich, case["expected"], strict=True)):
        _close(actual, expected)
        _close(p3.mean_turnover(actual["turnover"], actual["net"]), case["standalone_turnover"][i])
        _close(p3.mean_turnover(actual["turnover"], actual["net"], rich[1 - i]["net"]), case["paired_turnover"][i])
    assert np.isnan(rich[0]["net"][1]) and rich[0]["turnover"][1] > 0


def test_paired_dm_delta_ci_and_wham_variance(reference):
    dm = reference["dm"]
    _close(p3.paired_dm(_readonly(dm["base"]), _readonly(dm["candidate"]), dm["horizon"]), dm["expected"])
    _close(p3.wham_daily_variance(_readonly(reference["wham"]["iv_252"])), reference["wham"]["expected"])


def test_promotion_boundary_truth_table(reference, spec):
    means = {**dict.fromkeys(spec["promotion"]["part_b"]["baselines"], 1.0), p3.PRIMARY: 0.9}
    for case in reference["promotion"]:
        changes = case["changes"]
        gates = {"rel_gain": 0.020, "p_rw": 0.05, "p_holm": 0.05, "p_spa": 0.05, "mcs_p": 0.10,
                 "pbo": 0.20, "in_mcs": True, "qlike": means.copy()}
        gates.update({key: changes[key] for key in gates.keys() & changes.keys()})
        if changes.get("tie_with_rw21"):
            gates["qlike"][p3.RW21] = gates["qlike"][p3.PRIMARY]
        primary = [{"universe": "US_FULL", "horizon": h, **gates} for h in (2, 5)]
        if changes.get("fail_second_horizon"):
            primary[1]["p_rw"] = 0.06
        guardrails = []
        for i, (name, h) in enumerate((name, h) for name in ("SPY", "QQQ") for h in (2, 5)):
            mcs = i < changes.get("guard_mcs", 4)
            # Two ATR wins suffice even when every guardrail ties the other baselines.
            atr = 1.0 if i < changes.get("guard_wins", 2) else 0.9
            guardrails.append({"universe": name, "horizon": h, "in_mcs": mcs, "mcs_p": 0.10 if mcs else 0.09,
                               "qlike": {**dict.fromkeys(means, 0.9), p3.ATR14: atr}})
        verdict, _ = p3.promotion_verdict(primary, guardrails, spec)
        assert verdict == case["expected"], case


def test_tampered_seals_stop_before_loading(tmp_path, monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("A catalog was opened despite the invalid seal")

    monkeypatch.setattr(p3, "_load_sealed_inputs", forbidden)
    bad = tmp_path / "bad.yaml"
    bad.write_bytes(p3.MANIFEST.read_bytes() + b"\n")
    with pytest.raises(ValueError, match="pre-registration SHA-256"):
        p3.run_oos("unused", "unused", manifest_path=bad, report_path=tmp_path / "report", ledger_path=tmp_path / "ledger")
    pilot = json.loads(p3.PILOT_REPORT.read_bytes())
    pilot["oos_access"] = True
    bad_pilot = tmp_path / "pilot.json"
    bad_pilot.write_bytes((json.dumps(pilot) + "\n").encode())
    with pytest.raises(ValueError, match="P2 report seal"):
        p3.read_manifest(pilot_report=bad_pilot)
    bad_pilot.write_bytes(p3.PILOT_REPORT.read_bytes().replace(b": null", b": NaN", 1))
    with pytest.raises(ValueError, match="Non-JSON numeric constant"):
        p3.read_manifest(pilot_report=bad_pilot)
    bad_pilot.write_bytes(p3.PILOT_REPORT.read_bytes().replace(b"{", b'{"cells": [],', 1))
    with pytest.raises(ValueError, match="Duplicate JSON field"):
        p3.read_manifest(pilot_report=bad_pilot)
    bad_ledger = tmp_path / "pilot.jsonl"
    bad_ledger.write_bytes(p3.PILOT_LEDGER.read_bytes() + b"{}\n")
    with pytest.raises(ValueError, match="P2 ledger seal"):
        p3.read_manifest(pilot_ledger=bad_ledger)
    with pytest.raises(HoldoutBarrierBreachError, match="beyond P3 cutoff"):
        p3.load_observations("unused", "unused", ("SPY",), through=date(2026, 5, 28))


def test_runtime_guards_both_catalogs_before_panel():
    late = date(2026, 5, 28)
    valid = OratsSnapshots({}, {}, {})
    bad = OratsSnapshots({("SPY", late): CoreSnapshot(p3.CUTOFF, 0.2, 0.3, 0.4, 0.3)}, {}, {})
    with pytest.raises(HoldoutBarrierBreachError, match="Observation"):
        p3.build_panel({"SPY": (Observation(late, None, None),)}, valid, p3.CUTOFF, "primary")
    with pytest.raises(HoldoutBarrierBreachError, match="ORATS vintage"):
        p3.build_panel({}, bad, p3.CUTOFF, "primary")


def test_synthetic_zoo_and_wham_use_common_support(spec):
    symbols = ("SPY", "QQQ", "IWM", "GGAL")
    members = {"US_FULL": symbols[:3], "US_INDEX": symbols[:3], "SPY": symbols[:1], "QQQ": symbols[1:2],
               "ADR_DUAL": symbols[3:]}
    dates = p3._nyse_dates(date(2022, 2, 14), date(2023, 4, 28))
    start = bisect_left(dates, p3.OOS_START)
    n, k = len(dates), len(symbols)
    v = 0.0001 + np.arange(n * k).reshape(n, k) * 5e-8
    orats = dict.fromkeys(p3._ORATS_FIELDS, np.full(v.shape, 0.2))
    orats["log_vrp_5d_wham_exmacro"] = orats["log_vrp_5d_wham_raw"] = np.full(v.shape, -0.5)
    orats["wham_implied_vs_hv_d5"] = np.full(v.shape, 0.19)
    orats["wham_contango10d"] = np.full(v.shape, -0.2)
    panel = p3.Panel(dates, symbols, {}, v, np.log1p(v), v, v, {5: v}, {}, orats, np.ones(v.shape, dtype=bool))
    models = {m: v[start:] * (1.1 + 0.02 * j + 0.08 * np.sin(np.arange(n - start)[:, None] + j))
              for j, m in enumerate(p3.ZOO)}
    models[p3.ATR14][-3:, 0] = np.nan
    small = spec | {"bootstrap_reps": 19}
    wham = p3._wham_diagnostics(panel, models, start, {s: j for j, s in enumerate(symbols)}, small)
    assert wham["SPY"]["calibration"]["n_dates"] == wham["SPY"]["n_wham_effective"] - 3
    assert wham["SPY"]["log_vrp"]["WHAM_EXMACRO"]["by_contango"]["wham_contango10d"]["regimes"]["STRESS_INVERTED"]["rate"] == 1.0
    assert wham["SPY"]["log_vrp"]["WHAM_EXMACRO"]["by_contango"]["summaries_contango"]["regimes"]["STRESS_INVERTED"]["rate"] == 0.0
    qlike = {name: p3._pointwise_loss(v[start:], f) for name, f in models.items()}
    zoo = p3._zoo_cell(qlike, list(range(len(members["US_FULL"]))), 5, small)
    assert zoo["n_oos_dates"] == n - start
    assert len(zoo["mcs"]["p_values"]) == 16 and len(zoo["exact_pairs"]) == 3
    assert len(zoo["spa"]["vs_pool_c_c"]["models"]) == 8
    assert len(zoo["romano_wolf"]) == 3


@pytest.fixture(scope="module")
def catalogs():
    root = Path("C:/dev/QuantOptionsTerminal/research/options_pit_pipeline/out")
    paths = (Path(os.environ.get("V2_1_INTRADAY_CATALOG", str(root / "intraday_flow/pit_intraday_flow_catalog.duckdb"))),
             Path(os.environ.get("V2_1_DAILY_CATALOG", str(root / "pit_catalog.duckdb"))))
    for path in paths:
        if not path.is_file():
            pytest.skip(f"PIT catalog unavailable: {path.name}")
    return paths


def test_real_oos_prefix_predictions_cv_and_regimes(catalogs):
    symbols = ("SPY", "QQQ", "NVDA", "GGAL")
    members = {"US_FULL": symbols[:-1], "ADR_DUAL": symbols[-1:]}
    cuts = (date(2023, 6, 30), date(2024, 6, 28))
    short, long = [p3.build_panel(*p3.load_observations(*catalogs, symbols, through=day), day, "primary") for day in cuts]
    assert len(short.dates) < len(long.dates) and short.dates == long.dates[:len(short.dates)]
    start = bisect_left(short.dates, p3.OOS_START)
    for horizon in (2, 5):
        a, audit_a = p3.walk_forward(short, members, horizon, primary=True)
        b, audit_b = p3.walk_forward(long, members, horizon, primary=True)
        length = len(short.dates) - start
        assert len(a) == len(b) == 40
        for model in a:
            _bit_equal(a[model], b[model][:length])
        for first, second in zip(audit_a, audit_b[:len(audit_a)], strict=True):
            assert first["refit_date"] == second["refit_date"]
            assert first["cv_ridge"].keys() == second["cv_ridge"].keys()
            _bit_equal(np.array(list(first["cv_ridge"].values())), np.array(list(second["cv_ridge"].values())))
        assert any(any(math.isfinite(v) for v in row["cv_ridge"].values()) for row in audit_a)
        for model in (p3.PRIMARY, p3.PRIMARY_BASE):
            vrp_a = p3.compute_forecast_log_vrp(short.orats["or_iv_xern_20d_dec"][start:], a[model])
            vrp_b = p3.compute_forecast_log_vrp(long.orats["or_iv_xern_20d_dec"][start:], b[model])
            labels_a = p3.vrp_regimes(vrp_a, short.orats["contango"][start:])
            labels_b = p3.vrp_regimes(vrp_b, long.orats["contango"][start:])
            assert np.any(labels_a != "UNAVAILABLE")
            np.testing.assert_array_equal(labels_a, labels_b[:length])
    labels_a = p3.vrp_regimes(short.orats["log_vrp_20d"], short.orats["contango"])
    labels_b = p3.vrp_regimes(long.orats["log_vrp_20d"], long.orats["contango"])
    assert np.any(labels_a[start:] != "UNAVAILABLE")
    np.testing.assert_array_equal(labels_a, labels_b[:len(short.dates)])


def test_real_oos_artifacts_are_sealed_and_exclusive(spec):
    def strict(raw):
        def reject(constant):
            raise ValueError(constant)
        return json.loads(raw, parse_constant=reject)

    for path in (p3.MANIFEST, p3.REPORT, p3.LEDGER, _FIXTURE):
        assert p3._lf_bytes(path).endswith(b"\n")
    pilot_ledger = p3.PILOT_LEDGER.read_bytes()
    assert pilot_ledger.count(b"\n") == 1981
    assert hashlib.sha256(pilot_ledger).hexdigest() == p3.PILOT_LEDGER_SHA256
    assert hashlib.sha256(p3.MANIFEST.read_bytes()).hexdigest() == p3.MANIFEST_SHA256
    report = strict(p3.REPORT.read_bytes())
    digest = report.pop("report_sha256")
    assert digest == compute_report_sha256(report)
    assert report["code_sha"] == p3._code_sha()
    assert report["data_sha256"] == compute_report_sha256(report["pit_data_sha256"])
    assert set(report["pit_data_sha256"]) == {"intraday", "orats"}
    assert all(len(x) == 64 for x in report["pit_data_sha256"].values())
    assert report["config"] == spec
    assert report["manifest_sha256"] == p3.MANIFEST_SHA256
    assert report["pilot_report_sha256"] == p3.PILOT_REPORT_SHA256
    assert report["pilot_ledger_sha256"] == p3.PILOT_LEDGER_SHA256
    assert report["holdout_access"] is False and report["oos_access"] is True
    for key in ("max_loaded_trade_date", "max_orats_effective_date", "forecast_last_date"):
        assert date.fromisoformat(report[key]) <= p3.CUTOFF
    assert report["forecast_first_date"] == p3.OOS_START.isoformat()
    assert len(report["primary"]) == 2 and len(report["zoo"]) == 10 and len(report["admission_sensitivity"]) == 20
    assert all(len(row["qlike"]) == 16 for row in report["zoo"])
    assert all(len(row["qlike"]) == 12 for row in report["admission_sensitivity"])
    assert set(report["pbo"]) == {"US_FULL", "ADR_DUAL"}
    for horizons in report["pbo"].values():
        assert set(horizons) == {"2", "5"}
        assert all(row["n_configs"] == 32 and len(row["partitions"]) == 252 for row in horizons.values())
    assert set(report["vrp_diagnostics"]["wham_5d"]) == {"SPY", "QQQ", "IWM", "WHAM_3ETF"}
    events = [strict(line) for line in p3.LEDGER.read_bytes().splitlines()]
    run, *children = events
    assert run["event"] == "P3_RUN" and run["results_sha256"] == digest and run["verdict"] == report["verdict"]
    assert len(children) == 402 and len({event["trial_id"] for event in events}) == len(events)
    assert all(event["parent_trial_id"] == run["trial_id"] for event in children)
    event_hashes = {(event["family_id"], event["admission"], event["universe"], event["horizon"], event["model"]):
                    event["results_sha256"] for event in children}
    assert len(event_hashes) == len(children)
    for kind in ("primary", "zoo", "admission_sensitivity"):
        for row in report[kind]:
            items = [(row["candidate"], row)] if kind == "primary" else [
                (name, {"mean_qlike": value, "n_dates": row["n_oos_dates"]}) for name, value in row["qlike"].items()]
            for name, payload in items:
                assert event_hashes[kind, row["admission"], row["universe"], row["horizon"], name] == compute_report_sha256(payload)
    for event in events:
        assert event["holdout_access"] is False and event["oos_access"] is True
        assert all(event[key] == report[key] for key in ("manifest_sha256", "pilot_report_sha256", "pilot_ledger_sha256",
                                                         "code_sha", "data_sha256"))
    with pytest.raises(FileExistsError, match="already exist"):
        p3.run_oos("unused", "unused")
