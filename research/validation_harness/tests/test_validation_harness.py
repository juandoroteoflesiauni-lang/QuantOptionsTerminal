"""Comprehensive offline test suite for DR-7 Master Statistical Validation Harness (Block B)."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from validation_harness.causal import (
    HoldoutBarrierBreachError,
    causal_replay_and_truncation_test,
    enforce_holdout_barrier,
    validate_pit_invariants,
)
from validation_harness.dag import (
    ECONOMIC_FAMILIES,
    FeatureRegistry,
    FeatureSpec,
    compute_effective_rank_diagnostics,
    compute_effective_rank_from_correlation,
    verify_feature_dag,
)
from validation_harness.inference import (
    bh_fdr_adjust,
    by_fdr_adjust,
    clark_west_nested_test,
    cusum_drift_monitor,
    hansen_spa_test,
    model_confidence_set,
    newey_west_se,
    prospective_power_and_mde,
    romano_wolf_stepdown_pvals,
    whole_date_stationary_bootstrap,
)
from validation_harness.manifest import (
    REQUIRED_MANIFEST_FIELDS,
    ExperimentManifest,
    ExperimentRegistry,
    HoldoutViolationError,
    ManifestValidationError,
    SealedHoldoutAlreadyConsumedError,
    compute_report_sha256,
)
from validation_harness.metrics import (
    brier_score,
    log_loss,
    murphy_brier_decomposition,
    propose_reproducible_decision,
    qlike_loss,
    selective_prediction_metrics,
    variance_mse,
)
from validation_harness.placebos import (
    SpatialZone,
    compute_union_spatial_coverage,
    generate_matched_zone_placebos,
    synchronized_circular_shift_null,
)
from validation_harness.splits import (
    generate_cpcv_diagnostic_splits,
    generate_nested_walkforward_splits,
    pbo_cscv,
)


def _sample_manifest(
    *,
    experiment_id: str = "exp_dr7_confirmatory_001",
    phase: Any = "CONFIRMATORY",
    sealed_holdout: tuple[str, str] = ("2026-01-02", "2026-11-24"),
) -> ExperimentManifest:
    return ExperimentManifest(
        experiment_id=experiment_id,
        version="1.0.0",
        created_at_utc="2026-11-29T12:00:00Z",
        author="quant_research",
        hypothesis="AVWAP institutional anchors exhibit positive H5 AER lift vs gap-matched controls.",
        phase=phase,
        universe_id="US_FULL_56",
        universe_selection_mode="RETROSPECTIVE_QUOTA",
        feature_ids=("f1_ema_slope_20", "f3_avwap_anchor_distance", "f4a_realized_atr14"),
        target_definition="MEAN_ANCHOR_AER_H5",
        horizon_bars=5,
        train_window=("2021-01-15", "2024-12-31"),
        validation_window=("2025-01-02", "2025-12-31"),
        sealed_holdout=sealed_holdout,
        split_scheme="NESTED_WALKFORWARD_PURGED_EMBARGOED",
        primary_metric="MEAN_ANCHOR_AER_H5",
        secondary_metrics=("WIN_RATE_2_1_H5", "NET_RETURN_20BPS_H5"),
        multiple_testing_control="ROMANO_WOLF_STEPDOWN",
        decision_thresholds={"alpha": 0.05, "mre": 0.10, "min_power": 0.60, "dsr_min": 0.95},
        random_seed=42,
    )


def test_manifest_20_fields_sha_tamper_and_registry_single_shot_holdout(tmp_path: Path) -> None:
    assert len(REQUIRED_MANIFEST_FIELDS) == 20
    m_conf = _sample_manifest()
    m_path = tmp_path / "manifest.json"
    sha = m_conf.save_json(m_path)
    loaded = ExperimentManifest.from_json_file(m_path)
    assert loaded.canonical_sha256() == sha

    # Tampered manifest file on disk must fail SHA verification
    tampered = json.loads(m_path.read_text(encoding="utf-8"))
    tampered["random_seed"] = 999
    tampered_path = tmp_path / "tampered.json"
    tampered_path.write_text(json.dumps(tampered, allow_nan=False), encoding="utf-8")
    with pytest.raises(ManifestValidationError, match="MANIFEST_SHA256_MISMATCH"):
        ExperimentManifest.from_json_file(tampered_path)

    # Holdout overlapping validation window rejected
    with pytest.raises(ManifestValidationError):
        _sample_manifest(sealed_holdout=("2025-06-01", "2026-11-24"))

    # Persistent registry counts FAILED trials, emits deterministic allow_nan=False SHA,
    # and strictly blocks a second shot on the same sealed_holdout
    db_file = tmp_path / "registry.duckdb"
    with ExperimentRegistry(db_file) as reg:
        rec_fail = reg.record_trial(
            m_conf,
            trial_id="trial_dev_failed_1",
            status="FAILED",
            metrics={"aer_h5": math.nan, "p_rw": 0.42},
            used_sealed_holdout=False,
            error_message="Failed dev check",
            recorded_at_utc="2026-11-29T12:05:00Z",
        )
        assert reg.total_trials_count() == 1
        assert reg.total_trials_count(include_failed=False) == 0
        # Deterministic SHA check (NaN translated to None strictly at serialization boundary)
        expected_sha = compute_report_sha256(
            {
                "trial_id": "trial_dev_failed_1",
                "experiment_id": m_conf.experiment_id,
                "manifest_sha256": sha,
                "phase": m_conf.phase,
                "holdout_key": m_conf.holdout_key,
                "used_sealed_holdout": False,
                "status": "FAILED",
                "metrics": {"aer_h5": None, "p_rw": 0.42},
                "error_message": "Failed dev check",
            }
        )
        assert rec_fail.report_sha256 == expected_sha

        # Exploratory manifest cannot touch sealed holdout
        m_exp = _sample_manifest(experiment_id="exp_exploratory_002", phase="EXPLORATORY")
        with pytest.raises(HoldoutViolationError):
            reg.record_trial(m_exp, trial_id="trial_exp_ho", status="PASSED", used_sealed_holdout=True)

        # First confirmatory shot on sealed_holdout succeeds and locks holdout
        rec_ho1 = reg.record_trial(
            m_conf,
            trial_id="trial_holdout_shot_1",
            status="PASSED",
            metrics={"aer_h5": 0.18},
            used_sealed_holdout=True,
            recorded_at_utc="2026-11-29T12:10:00Z",
        )
        assert rec_ho1.used_sealed_holdout is True
        assert reg.is_holdout_consumed(m_conf.holdout_key) is True
        assert reg.total_trials_count() == 2

        # Second shot on the SAME sealed_holdout MUST BE BLOCKED even from a different experiment_id!
        m_conf2 = _sample_manifest(experiment_id="exp_dr7_second_attempt", phase="HOLD_OUT_EVALUATION")
        with pytest.raises(SealedHoldoutAlreadyConsumedError):
            reg.record_trial(
                m_conf2,
                trial_id="trial_holdout_shot_2",
                status="PASSED",
                metrics={"aer_h5": 0.25},
                used_sealed_holdout=True,
            )

    # Persistence check across reopen
    with ExperimentRegistry(db_file) as reg_reopen:
        assert reg_reopen.total_trials_count() == 2
        assert reg_reopen.is_holdout_consumed(m_conf.holdout_key) is True


def test_kahn_feature_dag_8_families_and_effective_rank_diagnostics() -> None:
    assert len(ECONOMIC_FAMILIES) == 8
    assert "F4A_REALIZED_VOLATILITY" in ECONOMIC_FAMILIES
    assert "F4B_DERIVATIVES_POSITIONING" in ECONOMIC_FAMILIES

    reg = FeatureRegistry.canonical_qot_registry()
    assert reg.families_covered() == frozenset(ECONOMIC_FAMILIES)
    res_ok = reg.verify_dag()
    assert res_ok.valid is True
    assert len(res_ok.topological_order) == len(reg.all_specs())
    assert res_ok.cycle_nodes == ()

    # Missing upstream ancestor rejected
    bad_missing = verify_feature_dag(
        [FeatureSpec("f_child", "1.0.0", "F1_PRICE_TREND", ("nonexistent_parent",))]
    )
    assert bad_missing.valid is False
    assert any(e.code == "UNKNOWN_UPSTREAM_FEATURE" for e in bad_missing.errors)

    # Cycle rejected (2-node cycle)
    bad_cycle = verify_feature_dag(
        [
            FeatureSpec("a", "1.0.0", "F1_PRICE_TREND", ("b",)),
            FeatureSpec("b", "1.0.0", "F2_VOLUME_PARTICIPATION", ("a",)),
        ]
    )
    assert bad_cycle.valid is False
    assert set(bad_cycle.cycle_nodes) == {"a", "b"}
    assert any(e.code == "CYCLE_DETECTED" for e in bad_cycle.errors)

    # Direct AND transitive dependency of primary family F1..F7 on DOWNSTREAM_MODEL rejected (DR-6)
    bad_ds = verify_feature_dag(
        [
            FeatureSpec("f1_base", "1.0.0", "F1_PRICE_TREND", ()),
            FeatureSpec("dm_model", "1.0.0", "DOWNSTREAM_MODEL", ("f1_base",)),
            FeatureSpec("f3_direct_leak", "1.0.0", "F3_STRUCTURE_COST_BASIS", ("dm_model",)),
            FeatureSpec("f6_transitive_leak", "1.0.0", "F6_CROSS_SECTIONAL_CONTEXT", ("f3_direct_leak",)),
        ]
    )
    assert bad_ds.valid is False
    ds_errs = [e for e in bad_ds.errors if e.code == "DOWNSTREAM_TO_PRIMARY_FORBIDDEN"]
    assert {e.feature_id for e in ds_errs} == {"f3_direct_leak", "f6_transitive_leak"}

    # Effective rank diagnostics: T < 60 -> None, 60 <= T < 252 -> warning, T >= 252 -> VALID
    rng = np.random.default_rng(np.random.PCG64(7))
    small = compute_effective_rank_diagnostics(rng.normal(size=(59, 4)))
    assert small.status == "INSUFFICIENT_SAMPLE"
    assert small.n_eff_participation_ratio is None
    assert small.n_entropy_effective_rank is None

    mid = compute_effective_rank_diagnostics(rng.normal(size=(120, 4)))
    assert mid.status == "LOW_SAMPLE_WARNING"
    assert "LOW_SAMPLE_LT_252" in mid.warnings
    assert mid.n_eff_participation_ratio is not None and 1.0 <= mid.n_eff_participation_ratio <= 4.0

    large = compute_effective_rank_diagnostics(rng.normal(size=(300, 4)))
    assert large.status == "VALID"
    assert large.warnings == ()
    assert large.n_eff_participation_ratio is not None and large.n_eff_participation_ratio > 3.0

    # Higham PSD projection on indefinite correlation matrix
    indef = np.array(
        [
            [1.0, 0.9, 0.9],
            [0.9, 1.0, -0.9],
            [0.9, -0.9, 1.0],
        ],
        dtype=np.float64,
    )
    psd_diag = compute_effective_rank_from_correlation(indef, sample_size_t=300, shrinkage_alpha=0.0)
    assert psd_diag.higham_projected is True
    assert "HIGHAM_PSD_PROJECTED" in psd_diag.reason_codes
    assert all(lam >= 0.0 for lam in psd_diag.eigenvalues)


def test_pit_invariants_holdout_barrier_and_causal_truncation_replay() -> None:
    good_rows = [
        {"open": 100.0, "high": 102.0, "low": 99.0, "close": 101.0, "volume": 1000.0, "bar_closed": True, "effective_avail_utc": 1000, "emit_utc": 1000},
        {"open": 101.0, "high": 103.0, "low": 100.5, "close": 102.0, "volume": 0.0, "bar_closed": True, "effective_avail_utc": 2000, "emit_utc": 2060},
    ]
    assert validate_pit_invariants(good_rows).valid is True

    bad_rows = [
        {"open": 100.0, "high": 98.0, "low": 99.0, "close": 98.5, "volume": -5.0, "bar_closed": False, "effective_avail_utc": 3000, "emit_utc": 2000},
    ]
    bad_rep = validate_pit_invariants(bad_rows)
    assert bad_rep.valid is False
    assert {"HIGH_LT_LOW", "NEGATIVE_OR_INVALID_VOLUME", "BAR_NOT_CLOSED", "FUTURE_LEAK_AVAIL_GT_EMIT"}.issubset(
        set(bad_rep.violation_counts.keys())
    )

    dates = [f"2025-12-{d:02d}" for d in range(1, 20)] + ["2026-01-05"]
    with pytest.raises(HoldoutBarrierBreachError):
        enforce_holdout_barrier(dates, "2026-01-02", phase="EXPLORATORY", allow_holdout=True)
    with pytest.raises(HoldoutBarrierBreachError):
        enforce_holdout_barrier(dates, "2026-01-02", phase="CONFIRMATORY", allow_holdout=False)
    res_ho = enforce_holdout_barrier(dates, "2026-01-02", phase="HOLD_OUT_EVALUATION", allow_holdout=True)
    assert len(res_ho.holdout_indices) == 1 and len(res_ho.pre_holdout_indices) == 19

    # Causal indicator (rolling 5-bar mean with leading NaNs) PASSES truncation test
    rng = np.random.default_rng(np.random.PCG64(11))
    prices = 100.0 + np.cumsum(rng.normal(0.0, 1.0, size=80))

    def causal_sma5(x: np.ndarray) -> np.ndarray:
        out = np.full(len(x), math.nan, dtype=np.float64)
        for i in range(4, len(x)):
            out[i] = float(np.mean(x[i - 4 : i + 1]))
        return out

    def leaky_plus1_bar(x: np.ndarray) -> np.ndarray:
        out = np.full(len(x), math.nan, dtype=np.float64)
        for i in range(4, len(x)):
            hi = min(len(x), i + 2)  # +1 bar future leakage!
            out[i] = float(np.mean(x[i - 4 : hi]))
        return out

    pass_res = causal_replay_and_truncation_test(causal_sma5, prices, [20, 40, 60], tol=1e-12)
    assert pass_res.passed is True
    assert pass_res.nan_mask_identical is True
    assert pass_res.max_abs_diff <= 1e-12

    fail_res = causal_replay_and_truncation_test(leaky_plus1_bar, prices, [20, 40, 60], tol=1e-12)
    assert fail_res.passed is False
    assert fail_res.failed_cuts == (20, 40, 60)
    assert fail_res.max_abs_diff > 1e-6


def test_nested_walkforward_dynamic_purging_t_plus_25_cpcv_and_pbo() -> None:
    # 150 integer time indices; every observation resolves at t + 25 (dynamic, much wider than H=5!)
    n = 150
    sig_t = list(range(n))
    res_t = [t + 25 for t in sig_t]

    folds = generate_nested_walkforward_splits(
        sig_t,
        res_t,
        train_size=50,
        val_size=35,
        test_size=20,
        embargo_periods=3,
        expanding=True,
    )
    assert len(folds) >= 1
    f0 = folds[0]
    assert f0.is_chronological_simulation is True
    # train_end = 49, embargo = 50,51,52, val = [53..87], embargo = 88,89,90, test = [91..110]
    # Train obs with t + 25 >= 53 (t >= 28) purged; val obs with t + 25 >= 91 (t >= 66) purged!
    assert f0.val_start == 53
    assert f0.test_start == 91
    assert set(f0.purged_train_indices) == set(range(28, 50))
    assert set(f0.purged_val_indices) == set(range(66, 88))
    assert max(res_t[i] for i in f0.train_indices) < f0.val_start
    assert max(res_t[i] for i in f0.val_indices) < f0.test_start
    assert set(f0.embargoed_indices) == {50, 51, 52, 88, 89, 90}

    # CPCV diagnostic splits explicitly marked non-chronological & EXPERIMENT_ONLY_DIAGNOSTIC
    cpcv = generate_cpcv_diagnostic_splits(sig_t, res_t, n_groups=6, k_test_groups=2, embargo_periods=3)
    assert cpcv.n_splits == 15  # C(6, 2) = 15
    assert cpcv.is_chronological_simulation is False
    assert cpcv.regime_tag == "EXPERIMENT_ONLY_DIAGNOSTIC"
    assert cpcv.execution_authorized is False
    for sp in cpcv.splits:
        assert sp.is_chronological_simulation is False
        assert sp.regime_tag == "EXPERIMENT_ONLY_DIAGNOSTIC"
        assert set(sp.train_indices).isdisjoint(set(sp.test_indices))
        assert set(sp.train_indices).isdisjoint(set(sp.purged_indices))

    # PBO CSCV: genuine dominant strategy has low PBO; pure symmetric noise across many strategies has PBO ~ 0.5
    rng = np.random.default_rng(np.random.PCG64(42))
    noise_mat = rng.normal(0.0, 0.01, size=(160, 12))
    pbo_noise = pbo_cscv(noise_mat, n_submatrices=8)
    assert pbo_noise.is_chronological_simulation is False
    assert pbo_noise.regime_tag == "EXPERIMENT_ONLY_DIAGNOSTIC"
    assert 0.20 <= pbo_noise.pbo <= 0.80

    edge_mat = noise_mat.copy()
    edge_mat[:, 0] += 0.02  # Strong persistent positive drift in strategy 0
    pbo_edge = pbo_cscv(edge_mat, n_submatrices=8)
    assert pbo_edge.pbo < 0.05


def test_union_coverage_matched_zone_placebos_inconclusive_and_circular_shift() -> None:
    # Overlapping zones must use exact disjoint union width (not raw sum)
    zones_overlap = [
        SpatialZone("z1", 101.0, 103.0),
        SpatialZone("z2", 102.0, 104.0),
        SpatialZone("z3", 95.0, 96.0),
    ]
    ucov = compute_union_spatial_coverage(zones_overlap, price_range=(90.0, 110.0))
    assert ucov.union_intervals == ((95.0, 96.0), (101.0, 104.0))
    assert math.isclose(ucov.union_width, 4.0, abs_tol=1e-12)
    assert math.isclose(ucov.raw_width_sum, 5.0, abs_tol=1e-12)
    assert math.isclose(ucov.coverage_fraction, 4.0 / 20.0, abs_tol=1e-12)

    # Matched zone placebos maintain exact width, side, distance tolerance, and >= 0.25 ATR separation from active union
    res_ok = generate_matched_zone_placebos(
        [SpatialZone("a1", 104.0, 105.0), SpatialZone("b1", 94.0, 95.0)],
        spot=100.0,
        atr=2.0,
        min_separation_atr=0.25,
        distance_atr_tol=1.50,
        seed=42,
    )
    assert res_ok.inconclusive is False
    assert res_ok.verdict == "EVALUATED"
    assert res_ok.unmatched_rate == 0.0
    for pz in res_ok.placebos:
        assert pz.min_separation_from_active_union_atr >= 0.25 - 1e-12
        assert math.isclose(pz.width, 1.0, abs_tol=1e-12)

    # Saturated price lattice forces unmatched_rate > 0.15 -> INCONCLUSIVE without relaxing tolerances
    crowded = [SpatialZone(f"c{i}", 100.5 + i * 0.6, 101.0 + i * 0.6) for i in range(10)]
    res_crowded = generate_matched_zone_placebos(
        crowded,
        spot=100.0,
        atr=2.0,
        search_bounds=(90.0, 108.0),
        min_separation_atr=0.25,
        distance_atr_tol=0.35,
        max_unmatched_rate=0.15,
        seed=42,
    )
    assert res_crowded.unmatched_rate > 0.15
    assert res_crowded.inconclusive is True
    assert res_crowded.verdict == "INCONCLUSIVE"
    assert res_crowded.reason == "EXCESSIVE_UNMATCHED_PLACEBO_RATE"

    # Synchronized circular shift null: excludes |s| < min_shift and guarantees p_val >= 1 / (B + 1)
    rng = np.random.default_rng(np.random.PCG64(123))
    t_len = 120
    sig = rng.choice([-1.0, 1.0], size=(t_len, 3))
    out_strong = sig + rng.normal(0.0, 0.2, size=(t_len, 3))
    b_shifts = 199
    cs = synchronized_circular_shift_null(
        {"AAPL": sig[:, 0], "MSFT": sig[:, 1], "SPY": sig[:, 2]},
        {"AAPL": out_strong[:, 0], "MSFT": out_strong[:, 1], "SPY": out_strong[:, 2]},
        lambda s, o: float(np.mean(s * o)),
        n_shifts=b_shifts,
        min_shift=5,
        seed=7,
    )
    assert all(5 <= sh <= t_len - 5 for sh in cs.shifts_used)
    assert cs.p_value >= 1.0 / (b_shifts + 1)
    assert math.isclose(cs.p_value, 1.0 / (b_shifts + 1), abs_tol=1e-12)


def test_inference_romano_wolf_spa_mcs_clark_west_fdr_power_and_cusum() -> None:
    rng = np.random.default_rng(np.random.PCG64(2026))
    t_n = 200

    # Whole-date stationary bootstrap enforces horizon_floor
    boot = whole_date_stationary_bootstrap(t_n, n_boot=50, avg_block_len=2.0, horizon_floor=5, seed=1)
    assert boot.effective_block_len == 5.0
    assert boot.indices.shape == (50, t_n)

    # Newey-West HAC SE on positively autocorrelated series exceeds naive IID SE
    eps = rng.normal(0.0, 1.0, size=t_n)
    ar1 = np.zeros(t_n, dtype=np.float64)
    for t in range(1, t_n):
        ar1[t] = 0.7 * ar1[t - 1] + eps[t]
    nw = newey_west_se(ar1, max_lag=5)
    iid_se = float(np.std(ar1, ddof=1) / math.sqrt(t_n))
    assert nw.se > iid_se

    # Romano-Wolf stepdown monotonicity: t_i >= t_k => p_rw_i <= p_rw_k, and p_rw >= 1/(B+1)
    rets = np.column_stack(
        [
            rng.normal(0.35, 0.5, size=t_n),   # Strong
            rng.normal(0.18, 0.5, size=t_n),   # Moderate
            rng.normal(0.00, 0.5, size=t_n),   # Null
            rng.normal(-0.10, 0.5, size=t_n),  # Negative
        ]
    )
    rw = romano_wolf_stepdown_pvals(rets, n_boot=300, horizon_floor=5, seed=42, names=["S1", "S2", "S3", "S4"])
    ordered_ps = [rw.adjusted_p_values[nm] for nm in rw.ordered_names]
    assert all(ordered_ps[i] <= ordered_ps[i + 1] + 1e-15 for i in range(len(ordered_ps) - 1))
    assert all(p >= 1.0 / 301.0 - 1e-15 for p in ordered_ps)
    assert rw.adjusted_p_values["S1"] < 0.05
    assert rw.adjusted_p_values["S4"] > 0.20

    # Hansen SPA: p_lower <= p_consistent <= p_upper and detects superior model
    spa_sig = hansen_spa_test(rets, n_boot=300, horizon_floor=5, seed=42)
    assert spa_sig.p_lower <= spa_sig.p_consistent + 1e-15
    assert spa_sig.p_consistent <= spa_sig.p_upper + 1e-15
    assert spa_sig.p_consistent < 0.05

    null_diffs = rng.normal(0.0, 0.5, size=(t_n, 4))
    spa_null = hansen_spa_test(null_diffs, n_boot=300, horizon_floor=5, seed=42)
    assert spa_null.p_lower <= spa_null.p_consistent <= spa_null.p_upper
    assert spa_null.p_consistent > 0.05

    # Model Confidence Set: retains superior low-loss models and eliminates dominated high-loss model
    base_loss = rng.uniform(0.5, 1.5, size=(t_n, 1))
    losses = np.hstack(
        [
            base_loss + rng.normal(0.0, 0.05, size=(t_n, 1)),   # Best
            base_loss + rng.normal(0.01, 0.05, size=(t_n, 1)),  # Near-best
            base_loss + 0.8 + rng.normal(0.0, 0.05, size=(t_n, 1)),  # Clearly dominated
        ]
    )
    mcs = model_confidence_set(losses, alpha=0.05, n_boot=300, horizon_floor=5, seed=42, model_names=["M0", "M1", "M_BAD"])
    assert "M0" in mcs.included_names
    assert "M_BAD" not in mcs.included_names
    assert mcs.p_values["M_BAD"] < 0.05

    # Clark-West nested test detects genuine nested predictor
    x = rng.normal(0.0, 1.0, size=t_n)
    y = 0.5 * x + rng.normal(0.0, 0.8, size=t_n)
    y_hat_r = np.zeros(t_n)
    y_hat_u = 0.5 * x
    cw = clark_west_nested_test(y - y_hat_r, y - y_hat_u, y_hat_r, y_hat_u)
    assert cw.t_stat > 2.0 and cw.p_value_one_sided < 0.05

    # BH / BY FDR tagged EXPLORATORY_SCREENING_ONLY and q_BY >= q_BH
    p_vec = [0.005, 0.02, 0.04, 0.50, None]
    bh = bh_fdr_adjust(p_vec, alpha=0.05)
    by = by_fdr_adjust(p_vec, alpha=0.05)
    assert bh.regime_tag == "EXPLORATORY_SCREENING_ONLY" and bh.execution_authorized is False
    assert by.regime_tag == "EXPLORATORY_SCREENING_ONLY" and by.execution_authorized is False
    for qh, qy in zip(bh.q_values, by.q_values):
        if qh is not None and qy is not None:
            assert qy >= qh - 1e-15

    # Prospective power & MDE: underpowered_block < 0.60 and strict ban on retrospective power
    low_pw = prospective_power_and_mde(n_obs=30, sigma=1.0, mre=0.20, alpha=0.05, n_hypotheses=10)
    assert low_pw.power_at_mre < 0.60
    assert low_pw.underpowered_block is True

    hi_pw = prospective_power_and_mde(n_obs=500, sigma=1.0, mre=0.25, alpha=0.05, n_hypotheses=1)
    assert hi_pw.power_at_mre > 0.90
    assert hi_pw.underpowered_block is False

    with pytest.raises(ValueError, match="RETROSPECTIVE_POST_HOC_POWER_FORBIDDEN"):
        prospective_power_and_mde(n_obs=100, sigma=1.0, mre=0.2, observed_effect=0.3)

    # CUSUM drift monitor catches mean shift
    shifted = np.concatenate([rng.normal(0.0, 1.0, size=40), rng.normal(2.0, 1.0, size=40)])
    cm = cusum_drift_monitor(shifted, target_mean=0.0, sigma=1.0, allowance_k=0.5, threshold_h=5.0)
    assert cm.alarm_triggered is True and cm.alarm_direction == "POSITIVE"
    assert cm.first_alarm_index is not None and cm.first_alarm_index >= 40


def test_metrics_murphy_identity_qlike_selective_abstention_and_decision_gate() -> None:
    # Murphy exact identity <= 1e-12
    rng = np.random.default_rng(np.random.PCG64(55))
    probs = rng.choice([0.1, 0.25, 0.5, 0.75, 0.9], size=400)
    y = (rng.random(400) < probs).astype(np.float64)

    bs = brier_score(y, probs)
    ll = log_loss(y, probs)
    assert math.isfinite(bs) and math.isfinite(ll) and ll > 0.0

    murphy = murphy_brier_decomposition(y, probs)
    assert abs(murphy.brier_score - bs) <= 1e-15
    reconstructed = murphy.reliability - murphy.resolution + murphy.uncertainty
    assert abs(murphy.brier_score - reconstructed) <= 1e-12
    assert murphy.identity_residual <= 1e-12

    # QLIKE & Variance MSE
    rv = np.array([0.04, 0.09, 0.16, 0.25])
    assert math.isclose(qlike_loss(rv, rv), 0.0, abs_tol=1e-15)
    assert qlike_loss(rv, rv * 1.5) > 0.0
    assert math.isnan(qlike_loss(rv, np.array([0.04, -0.01, 0.16, 0.25])))
    assert math.isclose(variance_mse(rv, rv), 0.0, abs_tol=1e-15)

    # Selective prediction penalizes excessive abstention via total_utility = coverage * conditional_utility
    n = 100
    conf = np.linspace(0.01, 1.0, n)
    losses = 1.0 - conf
    utilities = np.where(conf >= 0.96, 1.0, 0.30)  # Top 5% has +1.0, remaining 95% has +0.30
    excessive_abst = selective_prediction_metrics(losses, conf, utilities=utilities, confidence_threshold=0.96)
    broad_cov = selective_prediction_metrics(losses, conf, utilities=utilities, confidence_threshold=0.20)
    assert excessive_abst.e_aurc >= 0.0
    assert excessive_abst.conditional_utility > broad_cov.conditional_utility
    # Excessive abstention (5% coverage) has FAR LOWER total_utility than 81% coverage!
    assert excessive_abst.total_utility < broad_cov.total_utility
    assert math.isclose(
        excessive_abst.total_utility,
        excessive_abst.coverage * excessive_abst.conditional_utility,
        abs_tol=1e-12,
    )

    # Reproducible decision gate blocks underpowered, exploratory, and excessive unmatched; authorizes confirmatory pass
    m_conf = _sample_manifest(phase="CONFIRMATORY")
    m_exp = _sample_manifest(phase="EXPLORATORY")
    pw_low = prospective_power_and_mde(n_obs=25, sigma=1.0, mre=0.20, alpha=0.05)
    pw_ok = prospective_power_and_mde(n_obs=400, sigma=1.0, mre=0.25, alpha=0.05)

    d_under = propose_reproducible_decision(manifest=m_conf, fwer_p_value=0.01, effect_size=0.30, power_result=pw_low)
    assert d_under.decision == "BLOCKED_UNDERPOWERED" and d_under.implement_authorized is False

    d_exp = propose_reproducible_decision(manifest=m_exp, fwer_p_value=0.01, effect_size=0.30, power_result=pw_ok)
    assert d_exp.decision == "BLOCKED_EXPLORATORY" and d_exp.implement_authorized is False

    d_unm = propose_reproducible_decision(
        manifest=m_conf, fwer_p_value=0.01, effect_size=0.30, power_result=pw_ok, placebo_unmatched_rate=0.22
    )
    assert d_unm.decision == "INCONCLUSIVE" and d_unm.implement_authorized is False

    d_ok = propose_reproducible_decision(
        manifest=m_conf,
        fwer_p_value=0.01,
        effect_size=0.30,
        power_result=pw_ok,
        placebo_unmatched_rate=0.05,
        oos_positive_fold_ratio=0.80,
        total_utility=0.20,
        min_total_utility=0.0,
    )
    assert d_ok.decision == "IMPLEMENT_CANDIDATE" and d_ok.implement_authorized is True
    assert len(d_ok.decision_sha256) == 64
