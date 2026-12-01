"""Offline controlled validation tests for F3-1 Causal Swing Directional Engine (DR-3).

Verifies all 3 mandatory offline scenarios over ``research/validation_harness``:
1. Pure noise / null hypothesis -> ``REJECT`` / ``KEEP_BASELINE`` (no false promotion).
2. Planted causal swing signal in ``US_FULL`` (``H = 5``) -> ``truncation_max_abs_diff == 0.0``,
   strict dynamic ``resolve_dates`` purging without overlap, and passing Romano-Wolf / SPA /
   circular-shift inference + reproducible ``report_sha256`` (``allow_nan=False``).
3. ``BYMA_LITE`` (``H = 15``, reduced underpowered sample with 30% zero-volume days) ->
   ``underpowered_block == True`` and ``INSUFFICIENT_EVIDENCE`` without false positives.
Plus deterministic detection of a ``+1``-bar future leak via ``causal_replay_and_truncation_test``.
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

from directional_swing import (
    DirectionalAssetSeries,
    DirectionalValidationDataset,
    SwingDirectionalSignalPy,
    build_dr3_experiment_manifest,
    compute_causal_horizon_labels,
    evaluate_swing_directional_series,
    run_directional_validation_experiment,
)

BASE_EPOCH_2024_UTC_SEC = 1_704_153_600  # 2024-01-02T00:00:00Z
DAY_SEC = 86_400


def _build_pit_bar(
    day_idx: int,
    prev_close: float,
    close_px: float,
    volume: float,
    *,
    bench_close: float | None = None,
    spread_pct: float = 0.009,
    notional_ars: float | None = None,
) -> dict[str, Any]:
    ts = BASE_EPOCH_2024_UTC_SEC + day_idx * DAY_SEC
    c_val = round(float(close_px), 6)
    p_val = round(float(prev_close), 6)
    if volume == 0.0 and c_val == p_val:
        o_val = c_val
        h_val = c_val
        l_val = c_val
    else:
        o_val = round(0.5 * (p_val + c_val), 6)
        hi_b = max(o_val, c_val)
        lo_b = min(o_val, c_val)
        h_val = round(hi_b * (1.0 + spread_pct), 6)
        l_val = round(lo_b * (1.0 - spread_pct), 6)

    row: dict[str, Any] = {
        "timestampUtcSec": ts,
        "open": o_val,
        "high": h_val,
        "low": l_val,
        "close": c_val,
        "volume": float(volume),
        "bar_closed": True,
        "effective_avail_utc": ts,
        "emit_utc": ts,
    }
    if bench_close is not None:
        row["benchmarkClose"] = round(float(bench_close), 6)
    if notional_ars is not None:
        row["notionalVolumeArs"] = round(float(notional_ars), 2)
    return row


def _generate_null_noise_panel(n_days: int = 560, seed: int = 1001) -> tuple[DirectionalAssetSeries, ...]:
    rng = np.random.default_rng(np.random.PCG64(seed))
    assets: list[DirectionalAssetSeries] = []
    for sym in ("US_NOISE_A", "US_NOISE_B"):
        px = 100.0
        bench = 450.0
        bars: list[dict[str, Any]] = []
        for t in range(n_days):
            prev_px = px
            r_asset = float(rng.normal(0.0, 0.015))
            r_bench = float(rng.normal(0.0, 0.010))
            px = max(5.0, px * math.exp(r_asset))
            bench = max(20.0, bench * math.exp(r_bench))
            vol = round(float(1_000_000.0 * math.exp(rng.normal(0.0, 0.20))), 2)
            bars.append(_build_pit_bar(t, prev_px, px, vol, bench_close=bench))
        assets.append(DirectionalAssetSeries(symbol=sym, bars=tuple(bars)))
    return tuple(assets)


def _generate_planted_causal_us_panel(n_days: int = 580, seed: int = 2026) -> tuple[DirectionalAssetSeries, ...]:
    """Generate aperiodic Markov regime-switching drift where past 20-30d momentum/RS/volume causally predicts H=5."""
    rng = np.random.default_rng(np.random.PCG64(seed))
    assets: list[DirectionalAssetSeries] = []
    for s_idx, sym in enumerate(("US_TREND_A", "US_TREND_B", "US_TREND_C")):
        px = 120.0 + 15.0 * s_idx
        bench = 500.0
        bars: list[dict[str, Any]] = []
        regime = 1.0 if (s_idx % 2 == 0) else -1.0
        days_in_regime = 0
        for t in range(n_days):
            prev_px = px
            days_in_regime += 1
            # Aperiodic causal Markov switching (min dwell 28d, hazard 1/22 afterwards)
            if days_in_regime >= 28 and float(rng.random()) < (1.0 / 22.0):
                regime = -regime
                days_in_regime = 0
            noise = float(rng.normal(0.0, 0.0075))
            r_asset = 0.0052 * regime + noise
            r_bench = 0.0004 + float(rng.normal(0.0, 0.0055))
            px = max(5.0, px * math.exp(r_asset))
            bench = max(20.0, bench * math.exp(r_bench))
            aligned = (r_asset * regime) > 0.0
            base_vol = 1_500_000.0 * (1.55 if aligned else 0.85)
            vol = round(float(base_vol * math.exp(rng.normal(0.0, 0.12))), 2)
            bars.append(_build_pit_bar(t, prev_px, px, vol, bench_close=bench, spread_pct=0.008))
        assets.append(DirectionalAssetSeries(symbol=sym, bars=tuple(bars)))
    return tuple(assets)


def _generate_underpowered_byma_lite_panel(n_days: int = 128, seed: int = 3030) -> tuple[DirectionalAssetSeries, ...]:
    """Reduced BYMA_LITE sample (H=15) with ~30% zero-volume days, deliberately planted with positive drift
    to verify the prospective power gate blocks false-positive promotion."""
    rng = np.random.default_rng(np.random.PCG64(seed))
    px = 1_800.0
    bench = 1_500_000.0
    bars: list[dict[str, Any]] = []
    for t in range(n_days):
        prev_px = px
        bench = bench * math.exp(0.0010 + float(rng.normal(0.0, 0.008)))
        is_zero_vol = (t % 10 in (2, 5, 8)) and (t != n_days - 1)
        if is_zero_vol:
            bars.append(_build_pit_bar(t, prev_px, prev_px, 0.0, bench_close=bench, notional_ars=0.0))
        else:
            regime = 1.0 if ((t // 35) % 2 == 0) else -1.0
            r = 0.0065 * regime + float(rng.normal(0.0, 0.018))
            px = max(50.0, px * math.exp(r))
            vol = round(float(65_000.0 * math.exp(rng.normal(0.0, 0.25))), 2)
            bars.append(_build_pit_bar(t, prev_px, px, vol, bench_close=bench, notional_ars=vol * px))
    return (DirectionalAssetSeries(symbol="BYMA_SMALL_CAP", bars=tuple(bars)),)


def test_scenario_1_pure_noise_rejects_candidate() -> None:
    """Scenario 1 (Pure noise / null hypothesis): does not approve candidate (REJECT / KEEP_BASELINE)."""
    assets = _generate_null_noise_panel(n_days=560, seed=1001)
    dataset = DirectionalValidationDataset(
        assets=assets,
        universe="US_FULL",
        round_trip_cost_bps=10.0,
        train_size=80,
        test_size=40,
        embargo_periods=5,
        n_boot=300,
    )
    manifest = build_dr3_experiment_manifest(
        experiment_id="exp_f31_s1_null_noise_us_h5",
        hypothesis="Null check: pure i.i.d. noise must not pass confirmatory DR-3 swing validation.",
        universe_id="US_FULL",
        horizon_bars=5,
        train_window=("2024-01-02", "2024-06-30"),
        validation_window=("2024-07-01", "2025-08-01"),
        sealed_holdout=("2026-06-01", "2026-12-31"),
        decision_thresholds={
            "alpha": 0.05,
            "ex_ante_sigma_bps": 110.0,
            "mre_net_bps": 28.0,
            "min_net_edge_bps": 5.0,
            "min_oos_positive_fold_ratio": 0.60,
            "min_power_gate": 0.60,
            "target_power": 0.80,
        },
        random_seed=1001,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_directional_validation_experiment(dataset, manifest, registry)
        assert report.owner_engine == "DR-3"
        assert report.pit_report.valid is True
        assert report.dag_report.valid is True
        assert report.truncation_max_abs_diff == 0.0
        assert report.zero_label_overlap is True
        assert report.power_result is not None
        assert report.power_result.underpowered_block is False

        assert report.reproducible_decision.implement_authorized is False
        assert report.reproducible_decision.decision in ("REJECT", "CONTEXT_ONLY")
        assert report.resolution == "KEEP_BASELINE"
        assert report.governance["regimeTag"] == "EXPERIMENT_ONLY"
        assert report.governance["executionAuthorized"] is False
        assert registry.total_trials_count(experiment_id=manifest.experiment_id) == 1


def test_scenario_2_planted_causal_signal_us_full_h5_passes_truncation_purging_and_inference() -> None:
    """Scenario 2 (Planted causal signal in US_FULL, H=5): diff == 0.0, strict dynamic purging,
    and passing inference with deterministic SHA-256."""
    assets = _generate_planted_causal_us_panel(n_days=580, seed=2026)
    dataset = DirectionalValidationDataset(
        assets=assets,
        universe="US_FULL",
        round_trip_cost_bps=8.0,
        train_size=75,
        test_size=45,
        embargo_periods=5,
        n_boot=400,
    )
    manifest_dict = {
        "owner_engine": "DR-3",
        **build_dr3_experiment_manifest(
            experiment_id="exp_f31_s2_planted_causal_us_h5",
            hypothesis="Persistent multi-week drift with volume confirmation yields net swing edge > 8 bps at H=5.",
            universe_id="US_FULL",
            horizon_bars=5,
            train_window=("2024-01-02", "2024-06-30"),
            validation_window=("2024-07-01", "2025-09-01"),
            sealed_holdout=("2026-06-01", "2026-12-31"),
            decision_thresholds={
                "alpha": 0.05,
                "ex_ante_sigma_bps": 115.0,
                "mre_net_bps": 28.0,
                "min_net_edge_bps": 10.0,
                "min_oos_positive_fold_ratio": 0.60,
                "min_power_gate": 0.60,
                "target_power": 0.80,
                "min_total_utility": 5.0,
            },
            random_seed=2026,
        ).to_canonical_dict(),
    }

    with ExperimentRegistry(":memory:") as reg1, ExperimentRegistry(":memory:") as reg2:
        report1 = run_directional_validation_experiment(dataset, manifest_dict, reg1)
        report2 = run_directional_validation_experiment(dataset, manifest_dict, reg2)

    assert report1.report_sha256 == report2.report_sha256
    assert len(report1.report_sha256) == 64

    # Strict causal truncation & PIT invariants
    assert report1.pit_report.valid is True
    assert report1.dag_report.valid is True
    assert report1.truncation_max_abs_diff == 0.0
    for trunc_res in report1.truncation_reports.values():
        assert trunc_res.passed is True
        assert trunc_res.nan_mask_identical is True
        assert trunc_res.max_abs_diff == 0.0

    # Dynamic resolve_dates purging without label overlap
    assert report1.zero_label_overlap is True
    assert report1.n_folds >= 4

    # Proper scoring & Murphy exact decomposition
    assert math.isfinite(report1.candidate_log_loss)
    assert math.isfinite(report1.candidate_brier_score)
    assert report1.murphy_decomposition.identity_residual <= 1e-12
    assert math.isfinite(report1.selective_metrics.aurc)
    assert report1.selective_metrics.total_utility > 5.0

    # Inference & multiplicity control
    assert report1.power_result is not None
    assert report1.power_result.underpowered_block is False
    assert report1.romano_wolf_result is not None
    assert report1.hansen_spa_result is not None
    assert report1.circular_shift_result is not None
    assert report1.romano_wolf_result.adjusted_p_values["DR3_SWING_NET_EDGE"] <= 0.05
    assert report1.hansen_spa_result.p_value <= 0.05
    assert report1.circular_shift_result.p_value <= 0.05
    assert report1.fwer_p_value is not None and report1.fwer_p_value <= 0.05
    assert report1.mean_oos_net_edge_bps > 10.0

    assert report1.reproducible_decision.decision == "IMPLEMENT_CANDIDATE"
    assert report1.resolution == "PROMOTE_TO_PAPER"

    # Strict JSON serialization check (allow_nan=False) and Level-3 engine governance
    strict_json = json.dumps(report1.to_strict_json_dict(), allow_nan=False, sort_keys=True)
    assert "NaN" not in strict_json and "Infinity" not in strict_json
    assert report1.governance == {
        "regimeTag": "EXPERIMENT_ONLY",
        "executionAuthorized": False,
        "validationStage": "UNVALIDATED_CORE",
    }


def test_scenario_3_byma_lite_h15_underpowered_blocks_false_positive() -> None:
    """Scenario 3 (BYMA_LITE, H=15, reduced underpowered sample): triggers underpowered_block == True
    and resolves INSUFFICIENT_EVIDENCE without false positives."""
    assets = _generate_underpowered_byma_lite_panel(n_days=128, seed=3030)
    dataset = DirectionalValidationDataset(
        assets=assets,
        universe="BYMA_LITE",
        byma_lite_gate_status="DEGRADED",
        round_trip_cost_bps=35.0,
        train_size=42,
        test_size=36,
        embargo_periods=4,
        n_boot=250,
    )
    manifest = build_dr3_experiment_manifest(
        experiment_id="exp_f31_s3_byma_lite_underpowered_h15",
        hypothesis="Small-sample BYMA_LITE H=15 swing test must be blocked when prospective power < 0.60.",
        universe_id="BYMA_LITE",
        horizon_bars=15,
        train_window=("2024-01-02", "2024-03-01"),
        validation_window=("2024-03-02", "2024-05-20"),
        sealed_holdout=("2026-01-01", "2026-06-30"),
        decision_thresholds={
            "alpha": 0.05,
            "ex_ante_sigma_bps": 340.0,
            "mre_net_bps": 45.0,
            "min_net_edge_bps": 10.0,
            "min_oos_positive_fold_ratio": 0.60,
            "min_power_gate": 0.60,
            "target_power": 0.80,
        },
        random_seed=3030,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_directional_validation_experiment(dataset, manifest, registry)
        assert report.pit_report.valid is True
        assert report.truncation_max_abs_diff == 0.0
        assert report.zero_label_overlap is True

        assert report.power_result is not None
        assert report.power_result.underpowered_block is True
        assert report.power_result.power_at_mre < 0.60

        assert report.reproducible_decision.decision == "BLOCKED_UNDERPOWERED"
        assert report.reproducible_decision.implement_authorized is False
        assert report.resolution == "INSUFFICIENT_EVIDENCE"
        assert "PROSPECTIVE_POWER_BELOW_GATE" in report.reproducible_decision.reasons


def test_plus_one_bar_leak_and_wrong_owner_engine_fail_deterministically() -> None:
    """Any +1 bar future leak in signal computation fails causal_replay_and_truncation_test
    and blocks promotion deterministically."""
    assets = _generate_null_noise_panel(n_days=120, seed=77)[:1]

    def _leaky_plus_one_evaluator(
        bars_seq: Sequence[Mapping[str, Any]],
        sym: str,
    ) -> Sequence[SwingDirectionalSignalPy]:
        base = list(
            evaluate_swing_directional_series(
                bars_seq,
                symbol=sym,
                universe="US_FULL",
                horizon_bars=5,
                round_trip_cost_bps=8.0,
            )
        )
        leaked: list[SwingDirectionalSignalPy] = []
        for idx, sig in enumerate(base):
            if idx >= 30 and idx + 1 < len(bars_seq) and math.isfinite(sig.raw_composite_score):
                # Deliberate +1 bar look-ahead contamination
                fut_ret = math.log(float(bars_seq[idx + 1]["close"]) / float(bars_seq[idx]["close"]))
                leaked.append(dc_replace(sig, raw_composite_score=sig.raw_composite_score + 5.0 * fut_ret))
            else:
                leaked.append(sig)
        return tuple(leaked)

    leaky_dataset = DirectionalValidationDataset(
        assets=assets,
        universe="US_FULL",
        round_trip_cost_bps=8.0,
        train_size=40,
        test_size=25,
        n_boot=100,
        custom_signal_evaluator=_leaky_plus_one_evaluator,
    )
    manifest = build_dr3_experiment_manifest(
        experiment_id="exp_f31_leak_trap",
        hypothesis="Verify +1 bar leak is deterministically blocked.",
        universe_id="US_FULL",
        horizon_bars=5,
        train_window=("2024-01-02", "2024-03-01"),
        validation_window=("2024-03-02", "2024-05-15"),
        sealed_holdout=("2026-01-01", "2026-06-30"),
        decision_thresholds={"alpha": 0.05, "ex_ante_sigma_bps": 120.0, "mre_net_bps": 25.0},
        random_seed=77,
    )

    with ExperimentRegistry(":memory:") as registry:
        report = run_directional_validation_experiment(leaky_dataset, manifest, registry)
        assert report.truncation_reports["US_NOISE_A"].passed is False
        assert report.truncation_max_abs_diff > 1e-6
        assert report.reproducible_decision.decision == "BLOCKED_CAUSALITY_OR_PIT_FAILURE"
        assert report.resolution == "BLOCKED_GOVERNANCE"
        assert report.reproducible_decision.implement_authorized is False

        with pytest.raises(ManifestValidationError):
            run_directional_validation_experiment(leaky_dataset, manifest, registry, owner_engine="DR-99")


def test_python_mirror_engine_matches_reference_fixture() -> None:
    """Verify directional_swing.engine maintains <= 1e-12 parity with fixtures/directional_swing_reference.json."""
    fixture_path = Path(__file__).resolve().parents[3] / "fixtures" / "directional_swing_reference.json"
    fixture = json.loads(fixture_path.read_text(encoding="utf-8"))

    for case_name, entry in fixture["payload"]["signalCases"].items():
        cfg = entry["config"]
        ctx = cfg["externalContext"]
        sig = evaluate_swing_directional_series(
            entry["bars"],
            symbol=cfg["symbol"],
            universe=cfg["universe"],
            horizon_bars=cfg["horizonBars"],
            round_trip_cost_bps=ctx["roundTripCostBps"],
            byma_lite_gate_status=ctx.get("bymaLiteGateStatus"),
            ccl_log_basis_bps=ctx.get("cclLogBasisBps"),
            ccl_target_is_outlier=bool(ctx.get("cclTargetIsOutlier", False)),
        )[-1]
        exp = entry["expected"]
        assert sig.status == exp["status"], case_name
        assert sig.side == exp["side"], case_name
        assert list(sig.reason_codes) == exp["reasonCodes"], case_name
        for py_val, exp_val in (
            (sig.raw_composite_score, exp["rawCompositeScore"]),
            (sig.probability_up, exp["probabilityUp"]),
            (sig.expected_gross_edge_bps, exp["expectedGrossEdgeBps"]),
            (sig.expected_net_edge_bps, exp["expectedNetEdgeBps"]),
            (sig.confidence01, exp["confidence01"]),
            (sig.vol_daily_entry, exp["volDailyEntry"]),
        ):
            clean_py = sanitize_strict_json(py_val)
            if exp_val is None:
                assert clean_py is None, case_name
            else:
                assert clean_py is not None and abs(float(clean_py) - float(exp_val)) <= 1e-12, case_name

    for case_name, entry in fixture["payload"]["labelCases"].items():
        opts = entry["options"]
        lbls = compute_causal_horizon_labels(
            entry["bars"],
            entry["horizonBars"],
            universe=opts["universe"],
            entry_mode=opts["entryMode"],
            round_trip_cost_bps=opts["roundTripCostBps"],
            upper_barrier_mult=opts["upperBarrierMult"],
            lower_barrier_mult=opts["lowerBarrierMult"],
            enable_triple_barrier=opts["enableTripleBarrier"],
        )
        assert len(lbls) == len(entry["expected"]), case_name
        for act_l, exp_l in zip(lbls, entry["expected"]):
            assert act_l.resolve_index == exp_l["resolveIndex"], case_name
            assert act_l.triple_barrier_outcome == exp_l["tripleBarrierOutcome"], case_name
            clean_ret = sanitize_strict_json(act_l.gross_log_return)
            if exp_l["grossLogReturn"] is None:
                assert clean_ret is None, case_name
            else:
                assert clean_ret is not None and abs(float(clean_ret) - float(exp_l["grossLogReturn"])) <= 1e-12, case_name

