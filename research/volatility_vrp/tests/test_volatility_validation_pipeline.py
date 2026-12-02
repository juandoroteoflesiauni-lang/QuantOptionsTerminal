"""Offline controlled validation tests for F3-4 Causal Volatility, Log-HAR-RV & VRP Engine (DR-1).

Verifies all 4 mandatory offline scenarios over ``research/validation_harness``:
1. Homoskedastic / i.i.d. constant variance -> ``Log-HAR-RV`` does NOT beat baseline (``KEEP_BASELINE`` / ``REJECT``).
2. Planted GARCH(1,1) / persistent volatility clustering (``H = 5``) -> passes causal truncation
   (``max_abs_diff == 0.0``), dynamic purging with ``embargo_bars >= H``, improves ``QLIKE`` and ``MSE``
   with significant ``clark_west`` and ``hansen_spa``, includes ``LOG_HAR_RV`` in MCS, and seals ``report_sha256``.
3. Artificial ``+1``-bar future leak + invalid ``owner_engine`` + ``embargo < H`` -> deterministically blocked/rejected
   before emitting any OOS promotion decision.
4. Python mirror engine parity ``<= 1e-12`` against ``fixtures/dr1_volatility_vrp_reference.json``.
"""

from __future__ import annotations

from dataclasses import replace as dc_replace
import json
import math
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np
import pytest

from validation_harness import ExperimentRegistry, ManifestValidationError, sanitize_strict_json

from volatility_vrp import (
    HarForecastResultPy,
    VolatilityAssetSeries,
    VolatilityValidationDataset,
    build_dr1_experiment_manifest,
    compute_causal_volatility_cones,
    compute_daily_ohlc_variance_series,
    compute_rolling_window_volatilities,
    evaluate_causal_har_forecast,
    evaluate_causal_har_forecast_series,
    evaluate_vrp_alignment,
    run_volatility_validation_experiment,
)

BASE_EPOCH_2023_UTC_SEC = 1_672_617_600  # 2023-01-02T00:00:00Z
DAY_SEC = 86_400


def _simulate_intraday_ohlc_bar(
    rng: np.random.Generator,
    day_idx: int,
    prev_close: float,
    sigma_daily: float,
    *,
    n_intraday_steps: int = 24,
) -> tuple[dict[str, Any], float]:
    """Simulate a physically consistent PIT OHLC bar from an overnight jump + Brownian intraday path."""
    ts = BASE_EPOCH_2023_UTC_SEC + day_idx * DAY_SEC
    overnight_share = 0.20
    intraday_step_sigma = sigma_daily * math.sqrt((1.0 - overnight_share) / float(n_intraday_steps))
    overnight_sigma = sigma_daily * math.sqrt(overnight_share)

    r_on = float(rng.normal(0.0, overnight_sigma))
    open_px = max(5.0, prev_close * math.exp(r_on))

    log_p = math.log(open_px)
    max_log_p = log_p
    min_log_p = log_p
    steps = rng.normal(0.0, intraday_step_sigma, size=n_intraday_steps)
    for dr in steps:
        log_p += float(dr)
        if log_p > max_log_p:
            max_log_p = log_p
        if log_p < min_log_p:
            min_log_p = log_p

    close_px = max(5.0, math.exp(log_p))
    high_px = max(open_px, close_px, math.exp(max_log_p))
    low_px = min(open_px, close_px, math.exp(min_log_p))
    vol = round(float(1_200_000.0 * (1.0 + 25.0 * sigma_daily) * math.exp(rng.normal(0.0, 0.15))), 2)

    bar: dict[str, Any] = {
        "timestampUtcSec": ts,
        "open": round(open_px, 6),
        "high": round(high_px, 6),
        "low": round(low_px, 6),
        "close": round(close_px, 6),
        "volume": vol,
        "bar_closed": True,
        "effective_avail_utc": ts,
        "emit_utc": ts,
    }
    return bar, close_px


def _generate_homoskedastic_iid_panel(
    n_days: int = 620,
    seed: int = 4101,
) -> tuple[VolatilityAssetSeries, ...]:
    """Scenario 1 DGP: strictly constant daily volatility (sigma_daily = 0.015), zero clustering."""
    rng = np.random.default_rng(np.random.PCG64(seed))
    assets: list[VolatilityAssetSeries] = []
    for sym in ("US_IID_VOL_A", "US_IID_VOL_B"):
        px = 100.0
        bars: list[dict[str, Any]] = []
        for t in range(n_days):
            bar, px = _simulate_intraday_ohlc_bar(rng, t, px, sigma_daily=0.015)
            bars.append(bar)
        assets.append(VolatilityAssetSeries(symbol=sym, bars=tuple(bars)))
    return tuple(assets)


def _generate_garch_clustered_panel(
    n_days: int = 680,
    seed: int = 4202,
) -> tuple[VolatilityAssetSeries, ...]:
    """Scenario 2 DGP: GARCH(1,1) volatility clustering (alpha=0.44, beta=0.44) where causal HAR dominates RW."""
    rng = np.random.default_rng(np.random.PCG64(seed))
    assets: list[VolatilityAssetSeries] = []
    base_var = 0.014**2

    for s_idx, sym in enumerate(("US_GARCH_A", "US_GARCH_B", "US_GARCH_C")):
        px = 120.0 + 20.0 * s_idx
        sigma2 = base_var
        bars: list[dict[str, Any]] = []

        for t in range(n_days):
            prev_px = px
            z_vol = float(rng.normal(0.0, 1.0))
            sigma2 = min(
                0.045**2,
                max(0.007**2, 0.12 * base_var + 0.44 * sigma2 * (z_vol * z_vol) + 0.44 * sigma2),
            )
            bar, px = _simulate_intraday_ohlc_bar(rng, t, prev_px, sigma_daily=math.sqrt(sigma2))
            bars.append(bar)

        assets.append(VolatilityAssetSeries(symbol=sym, bars=tuple(bars)))
    return tuple(assets)


def test_scenario_1_homoskedastic_iid_keeps_baseline() -> None:
    """Escenario 1 (Varianza homocedástica / i.i.d.): Log-HAR-RV NO supera al baseline (KEEP_BASELINE / REJECT)."""
    assets = _generate_homoskedastic_iid_panel(n_days=620, seed=4101)
    dataset = VolatilityValidationDataset(
        assets=assets,
        universe="US_FULL",
        train_size=120,
        test_size=50,
        embargo_periods=5,
        n_boot=300,
    )
    manifest = build_dr1_experiment_manifest(
        experiment_id="exp_f34_s1_homoskedastic_iid_h5",
        hypothesis="Null check: under homoskedastic i.i.d. returns Log-HAR-RV must not beat constant/RW baselines.",
        universe_id="US_FULL",
        horizon_bars=5,
        train_window=("2023-01-02", "2023-09-30"),
        validation_window=("2023-10-01", "2024-10-15"),
        sealed_holdout=("2026-01-01", "2026-06-30"),
        decision_thresholds={
            "alpha": 0.05,
            "ex_ante_sigma_qlike": 0.12,
            "mre_qlike": 0.03,
            "min_qlike_gain": 0.005,
            "min_oos_positive_fold_ratio": 0.60,
            "min_power_gate": 0.60,
            "target_power": 0.80,
        },
        random_seed=4101,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_volatility_validation_experiment(dataset, manifest, registry)
        assert report.owner_engine == "DR-1"
        assert report.pit_report.valid is True
        assert report.dag_report.valid is True
        assert report.truncation_max_abs_diff == 0.0
        assert report.zero_label_overlap is True
        assert report.effective_embargo_periods >= 5
        assert report.power_result is not None
        assert report.power_result.underpowered_block is False

        assert report.reproducible_decision.implement_authorized is False
        assert report.reproducible_decision.decision in ("REJECT", "CONTEXT_ONLY")
        assert report.resolution == "KEEP_BASELINE"
        assert report.governance["regimeTag"] == "EXPERIMENT_ONLY"
        assert report.governance["executionAuthorized"] is False
        assert registry.total_trials_count(experiment_id=manifest.experiment_id) == 1


def test_scenario_2_garch_clustering_passes_causal_and_statistical_gates() -> None:
    """Escenario 2 (Clustering GARCH(1,1), H=5): pasa truncamiento (0.0), purging y mejora QLIKE/MSE con CW + SPA."""
    assets = _generate_garch_clustered_panel(n_days=680, seed=4202)
    dataset = VolatilityValidationDataset(
        assets=assets,
        universe="US_FULL",
        train_size=130,
        test_size=55,
        embargo_periods=6,
        n_boot=350,
    )
    manifest = build_dr1_experiment_manifest(
        experiment_id="exp_f34_s2_garch_clustering_h5",
        hypothesis="Log-HAR-RV over GK+overnight variance beats RW and constant baselines under GARCH clustering.",
        universe_id="US_FULL",
        horizon_bars=5,
        train_window=("2023-01-02", "2023-10-15"),
        validation_window=("2023-10-16", "2024-11-30"),
        sealed_holdout=("2026-01-01", "2026-06-30"),
        decision_thresholds={
            "alpha": 0.05,
            "ex_ante_sigma_qlike": 0.22,
            "mre_qlike": 0.055,
            "min_qlike_gain": 0.01,
            "min_oos_positive_fold_ratio": 0.60,
            "min_power_gate": 0.60,
            "target_power": 0.80,
        },
        random_seed=4202,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_volatility_validation_experiment(dataset, manifest, registry)
        assert report.owner_engine == "DR-1"
        assert report.pit_report.valid is True
        assert report.dag_report.valid is True
        assert report.truncation_max_abs_diff == 0.0
        assert report.zero_label_overlap is True
        assert report.effective_embargo_periods == 6

        assert report.candidate_qlike < report.baseline_qlike
        assert report.candidate_qlike < report.const_null_qlike
        assert report.candidate_mse < report.baseline_mse
        assert report.candidate_mse < report.const_null_mse

        assert report.clark_west_result is not None
        assert report.clark_west_result.p_value_one_sided < 0.05
        assert report.clark_west_nested_const_result is not None
        assert report.clark_west_nested_const_result.p_value_one_sided < 0.05
        assert report.hansen_spa_result is not None
        assert report.hansen_spa_result.p_value < 0.05
        assert report.mcs_result is not None
        assert "LOG_HAR_RV" in report.mcs_result.included_names

        assert report.reproducible_decision.decision == "IMPLEMENT_CANDIDATE"
        assert report.reproducible_decision.implement_authorized is True
        assert report.resolution == "PROMOTE_TO_PAPER"

        strict_json = json.dumps(report.to_strict_json_dict(), sort_keys=True, allow_nan=False)
        assert "NaN" not in strict_json and "Infinity" not in strict_json

    # Reproducibilidad determinista del SHA-256 en segunda corrida limpia
    with ExperimentRegistry(":memory:") as registry_2:
        report_2 = run_volatility_validation_experiment(dataset, manifest, registry_2)
        assert report_2.report_sha256 == report.report_sha256
        assert report_2.reproducible_decision.decision_sha256 == report.reproducible_decision.decision_sha256


def test_scenario_3_plus_one_bar_leak_and_wrong_owner_engine_blocked() -> None:
    """Escenario 3 (Fuga artificial +1 barra + owner_engine incorrecto + embargo < H): bloquea determinísticamente."""
    assets = _generate_homoskedastic_iid_panel(n_days=220, seed=4303)[:1]

    def _leaky_plus_one_har_evaluator(
        bars_seq: Sequence[Mapping[str, Any]],
        sym: str,
    ) -> Sequence[HarForecastResultPy]:
        del sym
        base = list(
            evaluate_causal_har_forecast_series(
                bars_seq,
                universe="US_FULL",
                horizon_bars=5,
            )
        )
        leaked: list[HarForecastResultPy] = []
        for idx, fc in enumerate(base):
            if idx + 1 < len(bars_seq) and math.isfinite(fc.forecast_daily_variance):
                fut_ret = math.log(float(bars_seq[idx + 1]["close"]) / float(bars_seq[idx]["close"]))
                contaminated_var = fc.forecast_daily_variance + 0.50 * (fut_ret * fut_ret) + 1e-5
                leaked.append(dc_replace(fc, forecast_daily_variance=contaminated_var))
            else:
                leaked.append(fc)
        return tuple(leaked)

    leaky_dataset = VolatilityValidationDataset(
        assets=assets,
        universe="US_FULL",
        train_size=40,
        test_size=25,
        embargo_periods=5,
        n_boot=100,
        custom_forecast_evaluator=_leaky_plus_one_har_evaluator,
    )
    manifest = build_dr1_experiment_manifest(
        experiment_id="exp_f34_s3_leak_trap_h5",
        hypothesis="Verify +1 bar look-ahead contamination is deterministically blocked prior to OOS.",
        universe_id="US_FULL",
        horizon_bars=5,
        train_window=("2023-01-02", "2023-05-01"),
        validation_window=("2023-05-02", "2023-09-01"),
        sealed_holdout=("2026-01-01", "2026-06-30"),
        decision_thresholds={"alpha": 0.05, "ex_ante_sigma_qlike": 0.15, "mre_qlike": 0.04},
        random_seed=4303,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_volatility_validation_experiment(leaky_dataset, manifest, registry)
        assert report.truncation_reports["US_IID_VOL_A"].passed is False
        assert report.truncation_max_abs_diff > 1e-6
        assert report.n_folds == 0
        assert report.reproducible_decision.decision == "BLOCKED_CAUSALITY_OR_PIT_FAILURE"
        assert report.resolution == "BLOCKED_GOVERNANCE"
        assert report.reproducible_decision.implement_authorized is False

        # Wrong owner_engine via kwarg and via manifest dict must fail before emitting any decision
        with pytest.raises(ManifestValidationError):
            run_volatility_validation_experiment(leaky_dataset, manifest, registry, owner_engine="DR-3")

        bad_manifest_dict = dict(manifest.to_envelope_dict())
        bad_manifest_dict["owner_engine"] = "DR-99"
        with pytest.raises(ManifestValidationError):
            run_volatility_validation_experiment(leaky_dataset, bad_manifest_dict, registry)

        # Embargo < H must fail deterministically
        bad_embargo_dataset = dc_replace(leaky_dataset, embargo_periods=2)
        with pytest.raises(ManifestValidationError):
            run_volatility_validation_experiment(bad_embargo_dataset, manifest, registry)


def _assert_close_or_none(actual: float, expected: float | None, label: str, tol: float = 1e-12) -> float:
    clean_act = sanitize_strict_json(actual)
    if expected is None:
        assert clean_act is None, f"{label}: expected None, got {clean_act!r}"
        return 0.0
    assert clean_act is not None, f"{label}: expected {expected!r}, got None"
    diff = abs(float(clean_act) - float(expected))
    assert diff <= tol, f"{label}: actual={clean_act} expected={expected} diff={diff}"
    return diff


def test_scenario_4_python_mirror_engine_parity_against_fixture() -> None:
    """Escenario 4 (Paridad del espejo Python): max_abs_diff <= 1e-12 contra fixtures/dr1_volatility_vrp_reference.json."""
    fixture_path = Path(__file__).resolve().parents[3] / "fixtures" / "dr1_volatility_vrp_reference.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))
    payload = fixture["payload"]
    max_diff = 0.0

    # 1. Estimators
    for case_name, entry in payload["estimatorCases"].items():
        daily = compute_daily_ohlc_variance_series(entry["bars"])
        rolling = compute_rolling_window_volatilities(entry["bars"], entry["rollingWindow"])
        assert len(daily) == len(entry["expectedDailyVariances"])
        assert len(rolling) == len(entry["expectedRollingVolatilities"])

        for i, (act_d, exp_d) in enumerate(zip(daily, entry["expectedDailyVariances"])):
            assert act_d.is_valid_ohlc is exp_d["isValidOhlc"]
            for f_py, f_js in (
                (act_d.timestamp_utc_sec, exp_d["timestampUtcSec"]),
                (act_d.cc_squared_return, exp_d["ccSquaredReturn"]),
                (act_d.overnight_squared_return, exp_d["overnightSquaredReturn"]),
                (act_d.parkinson_var, exp_d["parkinsonVar"]),
                (act_d.garman_klass_var, exp_d["garmanKlassVar"]),
                (act_d.rogers_satchell_var, exp_d["rogersSatchellVar"]),
                (act_d.gk_with_overnight_var, exp_d["gkWithOvernightVar"]),
            ):
                max_diff = max(max_diff, _assert_close_or_none(f_py, f_js, f"{case_name}.daily[{i}]"))

        for i, (act_r, exp_r) in enumerate(zip(rolling, entry["expectedRollingVolatilities"])):
            for f_py, f_js in (
                (act_r.timestamp_utc_sec, exp_r["timestampUtcSec"]),
                (act_r.cc_vol_ann, exp_r["ccVolAnn"]),
                (act_r.parkinson_vol_ann, exp_r["parkinsonVolAnn"]),
                (act_r.garman_klass_vol_ann, exp_r["garmanKlassVolAnn"]),
                (act_r.rogers_satchell_vol_ann, exp_r["rogersSatchellVolAnn"]),
                (act_r.yang_zhang_vol_ann, exp_r["yangZhangVolAnn"]),
                (act_r.time_scaled_vol_ann, exp_r["timeScaledVolAnn"]),
            ):
                max_diff = max(max_diff, _assert_close_or_none(f_py, f_js, f"{case_name}.rolling[{i}]"))

    # 2. Log-HAR-RV Forecasts + Series
    for case_name, entry in payload["harForecastCases"].items():
        cfg = entry["config"]
        res = evaluate_causal_har_forecast(
            entry["bars"],
            universe=cfg["universe"],
            horizon_bars=cfg["horizonBars"],
            byma_lite_gate_status=cfg.get("bymaLiteGateStatus"),
        )
        exp = entry["expected"]
        assert res.status == exp["status"], case_name
        assert res.estimator_mode == exp["estimatorMode"], case_name
        assert res.fit_sample_size == exp["fitSampleSize"], case_name
        assert list(res.reason_codes) == exp["reasonCodes"], case_name
        for f_py, f_js in (
            (res.as_of_utc_sec, exp["asOfUtcSec"]),
            (res.intercept, exp["intercept"]),
            (res.beta_daily, exp["betaDaily"]),
            (res.beta_weekly, exp["betaWeekly"]),
            (res.beta_monthly, exp["betaMonthly"]),
            (res.residual_variance, exp["residualVariance"]),
            (res.forecast_daily_variance, exp["forecastDailyVariance"]),
            (res.forecast_vol_ann, exp["forecastVolAnn"]),
            (res.rw_baseline_daily_variance, exp["rwBaselineDailyVariance"]),
            (res.rw_baseline_vol_ann, exp["rwBaselineVolAnn"]),
        ):
            max_diff = max(max_diff, _assert_close_or_none(f_py, f_js, f"har.{case_name}"))

    trunc = payload["harTruncationCase"]
    trunc_series = evaluate_causal_har_forecast_series(
        trunc["bars"],
        universe=trunc["config"]["universe"],
        horizon_bars=trunc["config"]["horizonBars"],
    )
    assert len(trunc_series) == len(trunc["expectedSeries"])
    for idx, (act_h, exp_h) in enumerate(zip(trunc_series, trunc["expectedSeries"])):
        assert act_h.status == exp_h["status"]
        max_diff = max(
            max_diff,
            _assert_close_or_none(act_h.forecast_daily_variance, exp_h["forecastDailyVariance"], f"trunc[{idx}]"),
        )

    # 3. Causal Volatility Cones
    for case_name, entry in payload["coneCases"].items():
        opts = entry["options"]
        snap = compute_causal_volatility_cones(
            entry["bars"],
            universe=opts.get("universe", "US_FULL"),
            byma_lite_gate_status=opts.get("bymaLiteGateStatus"),
        )
        exp_c = entry["expected"]
        max_diff = max(max_diff, _assert_close_or_none(snap.as_of_utc_sec, exp_c["asOfUtcSec"], f"cone.{case_name}.ts"))
        for act_hz, exp_hz in zip(snap.horizons, exp_c["horizons"]):
            assert act_hz.horizon_bars == exp_hz["horizonBars"]
            assert act_hz.sample_count == exp_hz["sampleCount"]
            assert act_hz.regime == exp_hz["regime"]
            assert act_hz.status == exp_hz["status"]
            for f_py, f_js in (
                (act_hz.current_vol_ann, exp_hz["currentVolAnn"]),
                (act_hz.p10_vol_ann, exp_hz["p10VolAnn"]),
                (act_hz.p25_vol_ann, exp_hz["p25VolAnn"]),
                (act_hz.p50_vol_ann, exp_hz["p50VolAnn"]),
                (act_hz.p75_vol_ann, exp_hz["p75VolAnn"]),
                (act_hz.p90_vol_ann, exp_hz["p90VolAnn"]),
                (act_hz.percentile_rank01, exp_hz["percentileRank01"]),
            ):
                max_diff = max(
                    max_diff,
                    _assert_close_or_none(f_py, f_js, f"cone.{case_name}.H{act_hz.horizon_bars}"),
                )

    # 4. VRP Alignment
    for case_name, entry in payload["vrpCases"].items():
        inp = entry["input"]
        res_v = evaluate_vrp_alignment(
            as_of_utc_sec=inp["asOfUtcSec"],
            universe=inp["universe"],
            horizon_bars=inp["horizonBars"],
            implied_vol_ann=inp["impliedVolAnn"],
            implied_tenor_trading_days=inp["impliedTenorTradingDays"],
            forecast_vol_ann=inp["forecastVolAnn"],
        )
        exp_v = entry["expected"]
        assert res_v.status == exp_v["status"], case_name
        assert list(res_v.reason_codes) == exp_v["reasonCodes"], case_name
        for f_py, f_js in (
            (res_v.vrp_vol_spread, exp_v["vrpVolSpread"]),
            (res_v.vrp_variance_spread, exp_v["vrpVarianceSpread"]),
            (res_v.vrp_ratio, exp_v["vrpRatio"]),
            (res_v.tenor_mismatch_trading_days, exp_v["tenorMismatchTradingDays"]),
        ):
            max_diff = max(max_diff, _assert_close_or_none(f_py, f_js, f"vrp.{case_name}"))

    assert max_diff <= 1e-12
