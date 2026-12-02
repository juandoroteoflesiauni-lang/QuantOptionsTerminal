"""F3-4 Offline Statistical Validation Pipeline connecting DR-1 Volatility/Log-HAR-RV Engine to DR-7 Harness.

Connects ``volatility_vrp.engine`` to ``validation_harness`` (without modifying ``validation_harness``):
1. Verifies & registers 20-field ``ExperimentManifest`` (``owner_engine == 'DR-1'``) in ``ExperimentRegistry``.
2. Enforces sealed-holdout barrier, ``validate_pit_invariants``, Kahn ``verify_feature_dag``,
   and ``causal_replay_and_truncation_test`` (deterministically blocking any ``+1``-bar leak).
3. Generates chronological folds via ``generate_nested_walkforward_splits`` using exact ``resolve_dates``
   (``t + H``) and ``effective_embargo_periods >= H`` (zero label overlap).
4. Evaluates ``qlike_loss`` and ``variance_mse`` (Patton 2011) of ``Log-HAR-RV`` against the causal
   Random Walk baseline (``rwBaselineDailyVariance``) and restricted nested constant-variance null using
   ``clark_west_nested_test``, ``newey_west_se``, ``romano_wolf_stepdown_pvals``, ``hansen_spa_test``,
   ``model_confidence_set``, and ``prospective_power_and_mde``.
5. Emits a reproducible decision via ``propose_reproducible_decision`` sealed with ``report_sha256``
   (``allow_nan=False``) and records the trial in ``ExperimentRegistry``.
"""

from __future__ import annotations

from dataclasses import dataclass
import datetime as dt
import math
from pathlib import Path
import sys
from typing import Any, Callable, Literal, Mapping, Sequence

import numpy as np

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    CausalTruncationResult,
    ClarkWestResult,
    DagVerificationResult,
    ExperimentManifest,
    ExperimentRegistry,
    FeatureRegistry,
    FeatureSpec,
    HansenSpaResult,
    ManifestValidationError,
    ModelConfidenceSetResult,
    NestedWalkForwardFold,
    NeweyWestResult,
    PitValidationReport,
    ProspectivePowerResult,
    ReproducibleDecision,
    RomanoWolfStepdownResult,
    TrialRecord,
    causal_replay_and_truncation_test,
    clark_west_nested_test,
    compute_report_sha256,
    enforce_holdout_barrier,
    generate_nested_walkforward_splits,
    hansen_spa_test,
    model_confidence_set,
    newey_west_se,
    propose_reproducible_decision,
    prospective_power_and_mde,
    qlike_loss,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    validate_pit_invariants,
    variance_mse,
    verify_feature_dag,
)

from volatility_vrp.engine import (
    VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
    VOLATILITY_HORIZONS,
    HarForecastResultPy,
    VolatilityUniverse,
    compute_daily_ohlc_variance_series,
    evaluate_causal_har_forecast_series,
)

PipelineResolution = Literal[
    "PROMOTE_TO_PAPER",
    "KEEP_BASELINE",
    "INSUFFICIENT_EVIDENCE",
    "BLOCKED_GOVERNANCE",
]


@dataclass(frozen=True)
class VolatilityAssetSeries:
    """Single-asset PIT daily bar series for offline DR-1 volatility validation."""

    symbol: str
    bars: tuple[Mapping[str, Any], ...]


@dataclass(frozen=True)
class VolatilityValidationDataset:
    """Offline panel dataset & split hyperparameters for DR-1 Log-HAR-RV validation."""

    assets: tuple[VolatilityAssetSeries, ...]
    universe: VolatilityUniverse = "US_FULL"
    train_window: int = 252
    expanding_window: bool = False
    min_fit_observations: int = 60
    ridge_lambda: float = 1e-4
    eps: float = 1e-10
    rw_window: int = 20
    byma_lite_gate_status: str | None = None
    train_size: int = 120
    val_size: int = 0
    test_size: int = 45
    step_size: int | None = None
    embargo_periods: int | None = None
    embargo_pct: float = 0.02
    n_boot: int = 400
    recorded_at_utc: str = "2026-02-01T00:00:00+00:00"
    custom_forecast_evaluator: Callable[[Sequence[Mapping[str, Any]], str], Sequence[HarForecastResultPy]] | None = (
        None
    )


@dataclass(frozen=True)
class VolatilityValidationReport:
    """Immutable validation report returned by ``run_volatility_validation_experiment``."""

    owner_engine: Literal["DR-1"]
    experiment_id: str
    manifest_sha256: str
    trial_id: str
    resolution: PipelineResolution
    reproducible_decision: ReproducibleDecision
    trial_record: TrialRecord
    pit_report: PitValidationReport
    dag_report: DagVerificationResult
    truncation_reports: dict[str, CausalTruncationResult]
    truncation_max_abs_diff: float
    zero_label_overlap: bool
    effective_embargo_periods: int
    n_folds: int
    n_oos_observations: int
    n_oos_dates: int
    candidate_qlike: float
    baseline_qlike: float
    const_null_qlike: float
    candidate_mse: float
    baseline_mse: float
    const_null_mse: float
    mean_qlike_gain_vs_rw: float
    mean_qlike_gain_vs_const: float
    oos_positive_fold_ratio: float
    newey_west_result: NeweyWestResult | None
    clark_west_result: ClarkWestResult | None
    clark_west_nested_const_result: ClarkWestResult | None
    romano_wolf_result: RomanoWolfStepdownResult | None
    hansen_spa_result: HansenSpaResult | None
    mcs_result: ModelConfidenceSetResult | None
    power_result: ProspectivePowerResult | None
    fwer_p_value: float | None
    governance: dict[str, Any]
    report_sha256: str

    def to_strict_json_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "owner_engine": self.owner_engine,
            "experiment_id": self.experiment_id,
            "manifest_sha256": self.manifest_sha256,
            "trial_id": self.trial_id,
            "resolution": self.resolution,
            "decision": self.reproducible_decision.decision,
            "implement_authorized": self.reproducible_decision.implement_authorized,
            "decision_reasons": list(self.reproducible_decision.reasons),
            "decision_sha256": self.reproducible_decision.decision_sha256,
            "pit_valid": self.pit_report.valid,
            "dag_valid": self.dag_report.valid,
            "truncation_passed": all(r.passed for r in self.truncation_reports.values()),
            "truncation_max_abs_diff": self.truncation_max_abs_diff,
            "zero_label_overlap": self.zero_label_overlap,
            "effective_embargo_periods": self.effective_embargo_periods,
            "n_folds": self.n_folds,
            "n_oos_observations": self.n_oos_observations,
            "n_oos_dates": self.n_oos_dates,
            "candidate_qlike": self.candidate_qlike,
            "baseline_qlike": self.baseline_qlike,
            "const_null_qlike": self.const_null_qlike,
            "candidate_mse": self.candidate_mse,
            "baseline_mse": self.baseline_mse,
            "const_null_mse": self.const_null_mse,
            "mean_qlike_gain_vs_rw": self.mean_qlike_gain_vs_rw,
            "mean_qlike_gain_vs_const": self.mean_qlike_gain_vs_const,
            "oos_positive_fold_ratio": self.oos_positive_fold_ratio,
            "newey_west_t_stat": None if self.newey_west_result is None else self.newey_west_result.t_stat,
            "clark_west_p_value": None if self.clark_west_result is None else self.clark_west_result.p_value_one_sided,
            "clark_west_nested_const_p_value": (
                None
                if self.clark_west_nested_const_result is None
                else self.clark_west_nested_const_result.p_value_one_sided
            ),
            "hansen_spa_p_value": None if self.hansen_spa_result is None else self.hansen_spa_result.p_value,
            "mcs_included_names": None if self.mcs_result is None else list(self.mcs_result.included_names),
            "underpowered_block": None if self.power_result is None else self.power_result.underpowered_block,
            "power_at_mre": None if self.power_result is None else self.power_result.power_at_mre,
            "fwer_p_value": self.fwer_p_value,
            "governance": dict(self.governance),
            "report_sha256": self.report_sha256,
        }
        return sanitize_strict_json(payload)


def _utc_sec_to_iso_date(ts_sec: int) -> str:
    return dt.datetime.fromtimestamp(int(ts_sec), tz=dt.timezone.utc).date().isoformat()


def _map_decision_to_resolution(verdict: str) -> PipelineResolution:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PROMOTE_TO_PAPER"
    if verdict in ("BLOCKED_UNDERPOWERED", "INCONCLUSIVE"):
        return "INSUFFICIENT_EVIDENCE"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "KEEP_BASELINE"
    return "BLOCKED_GOVERNANCE"


def _map_decision_to_trial_status(verdict: str) -> Literal["PASSED", "FAILED", "INCONCLUSIVE", "BLOCKED"]:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PASSED"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "FAILED"
    if verdict == "INCONCLUSIVE":
        return "INCONCLUSIVE"
    return "BLOCKED"


def build_dr1_experiment_manifest(
    *,
    experiment_id: str,
    hypothesis: str,
    universe_id: str,
    horizon_bars: int,
    train_window: tuple[str, str],
    validation_window: tuple[str, str],
    sealed_holdout: tuple[str, str],
    decision_thresholds: Mapping[str, float],
    phase: Literal["EXPLORATORY", "CONFIRMATORY", "HOLD_OUT_EVALUATION"] = "CONFIRMATORY",
    random_seed: int = 20260401,
    created_at_utc: str = "2026-02-01T00:00:00Z",
    version: str = "1.0.0",
) -> ExperimentManifest:
    """Construct a compliant 20-field DR-7 ExperimentManifest owned by engine ``DR-1``."""
    return ExperimentManifest(
        experiment_id=experiment_id,
        version=version,
        created_at_utc=created_at_utc,
        author="DR-1_VOLATILITY_VRP_ENGINE",
        hypothesis=hypothesis,
        phase=phase,
        universe_id=universe_id,
        universe_selection_mode="POINT_IN_TIME_RULE",
        feature_ids=(
            "f4a_parkinson_rv20",
            "f4a_garman_klass_overnight_rv",
            "f4a_causal_vol_cones",
            "f4b_iv30_term_slope",
            "dm_log_har_rv_vrp_dr1",
        ),
        target_definition="CAUSAL_FORWARD_REALIZED_DAILY_VARIANCE",
        horizon_bars=horizon_bars,
        train_window=train_window,
        validation_window=validation_window,
        sealed_holdout=sealed_holdout,
        split_scheme="NESTED_PURGED_WALK_FORWARD",
        primary_metric="qlike_loss",
        secondary_metrics=("variance_mse", "clark_west_t_stat", "hansen_spa_p_value", "mcs_inclusion"),
        multiple_testing_control="ROMANO_WOLF_STEPDOWN_AND_HANSEN_SPA_AND_MCS",
        decision_thresholds=decision_thresholds,
        random_seed=random_seed,
    )


def _verify_dr1_feature_dag() -> DagVerificationResult:
    reg = FeatureRegistry.canonical_qot_registry()
    reg.register(
        FeatureSpec(
            feature_id="f4a_garman_klass_overnight_rv",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=(),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="f4a_causal_vol_cones",
            version="1.0.0",
            family="F4A_REALIZED_VOLATILITY",
            upstream_feature_ids=("f4a_parkinson_rv20",),
            regime_tag="CONTEXT_ONLY",
            execution_authorized=False,
        )
    )
    reg.register(
        FeatureSpec(
            feature_id="dm_log_har_rv_vrp_dr1",
            version="1.0.0",
            family="DOWNSTREAM_MODEL",
            upstream_feature_ids=(
                "f4a_parkinson_rv20",
                "f4a_garman_klass_overnight_rv",
                "f4a_causal_vol_cones",
                "f4b_iv30_term_slope",
            ),
            regime_tag="EXPERIMENT_ONLY",
            execution_authorized=False,
        )
    )
    return verify_feature_dag(reg)


def _perturb_future_bars(bars: Sequence[Mapping[str, Any]], cut: int) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for idx, b in enumerate(bars):
        row = dict(b)
        if idx >= cut:
            row["open"] = float(row["open"]) * 3.25
            row["high"] = float(row["high"]) * 3.85
            row["low"] = float(row["low"]) * 2.55
            row["close"] = float(row["close"]) * 3.40
            row["volume"] = float(row["volume"]) * 9.0 + 25_000.0
        out.append(row)
    return out


def _pointwise_qlike(rv: np.ndarray, fv: np.ndarray) -> np.ndarray:
    ratio = rv / fv
    return ratio - np.log(ratio) - 1.0


def run_volatility_validation_experiment(
    dataset: VolatilityValidationDataset,
    manifest: ExperimentManifest | Mapping[str, Any],
    registry: ExperimentRegistry,
    *,
    owner_engine: str = "DR-1",
    trial_id: str | None = None,
) -> VolatilityValidationReport:
    """Execute end-to-end offline DR-1 volatility validation over ``validation_harness``."""
    if owner_engine != "DR-1":
        raise ManifestValidationError(f"Invalid owner_engine={owner_engine!r}; expected 'DR-1'")

    if isinstance(manifest, Mapping):
        raw_m = dict(manifest)
        decl_owner = raw_m.pop("owner_engine", "DR-1")
        if decl_owner != "DR-1":
            raise ManifestValidationError(f"Manifest owner_engine must be 'DR-1', got {decl_owner!r}")
        manifest_obj = ExperimentManifest.from_dict(raw_m)
    else:
        manifest_obj = ExperimentManifest.from_dict(manifest.to_envelope_dict())

    if manifest_obj.horizon_bars not in VOLATILITY_HORIZONS:
        raise ManifestValidationError(
            f"DR-1 horizon_bars must be one of {VOLATILITY_HORIZONS}, got {manifest_obj.horizon_bars!r}"
        )
    if dataset.embargo_periods is not None and dataset.embargo_periods < manifest_obj.horizon_bars:
        raise ManifestValidationError(
            f"embargo_periods ({dataset.embargo_periods}) must be >= horizon_bars ({manifest_obj.horizon_bars})"
        )
    if len(dataset.assets) == 0:
        raise ValueError("dataset.assets must contain at least one VolatilityAssetSeries")

    manifest_sha = registry.register_manifest(manifest_obj)
    trial_num = registry.total_trials_count(experiment_id=manifest_obj.experiment_id) + 1
    eff_trial_id = trial_id or f"{manifest_obj.experiment_id}:trial:{trial_num:04d}"
    allow_holdout = manifest_obj.phase == "HOLD_OUT_EVALUATION"
    h_bars = manifest_obj.horizon_bars

    # 1. Holdout barrier & PIT validation across all assets
    trimmed_assets: list[tuple[str, list[dict[str, Any]], list[str]]] = []
    pit_rows: list[dict[str, Any]] = []

    for asset in dataset.assets:
        all_dates = [_utc_sec_to_iso_date(int(b["timestampUtcSec"])) for b in asset.bars]
        hb = enforce_holdout_barrier(
            all_dates,
            manifest_obj.sealed_holdout[0],
            phase=manifest_obj.phase,
            allow_holdout=allow_holdout,
        )
        active_indices = hb.holdout_indices if allow_holdout else hb.pre_holdout_indices
        sub_bars: list[dict[str, Any]] = []
        sub_dates: list[str] = []
        for i in active_indices:
            b_dict = dict(asset.bars[i])
            ts = int(b_dict["timestampUtcSec"])
            b_dict.setdefault("bar_closed", True)
            b_dict.setdefault("effective_avail_utc", ts)
            b_dict.setdefault("emit_utc", ts)
            sub_bars.append(b_dict)
            sub_dates.append(all_dates[i])
            pit_rows.append(b_dict)
        trimmed_assets.append((asset.symbol, sub_bars, sub_dates))

    pit_report = validate_pit_invariants(pit_rows, strict_ohlc_envelope=True)
    dag_report = _verify_dr1_feature_dag()

    # 2. Causal replay & truncation test per asset (deterministically blocks any +1-bar leak)
    truncation_reports: dict[str, CausalTruncationResult] = {}
    max_trunc_diff = 0.0

    def _eval_forecasts(bars_seq: Sequence[Mapping[str, Any]], sym: str) -> Sequence[HarForecastResultPy]:
        if dataset.custom_forecast_evaluator is not None:
            return dataset.custom_forecast_evaluator(bars_seq, sym)
        return evaluate_causal_har_forecast_series(
            bars_seq,
            universe=dataset.universe,
            horizon_bars=h_bars,
            train_window=dataset.train_window,
            expanding_window=dataset.expanding_window,
            min_fit_observations=dataset.min_fit_observations,
            ridge_lambda=dataset.ridge_lambda,
            eps=dataset.eps,
            rw_window=dataset.rw_window,
            byma_lite_gate_status=dataset.byma_lite_gate_status,
        )

    for sym, sub_bars, _ in trimmed_assets:
        n_b = len(sub_bars)
        first_active = 22 + h_bars + dataset.min_fit_observations
        raw_cuts = sorted(
            {
                min(max(1, 25), n_b - 1),
                min(max(1, first_active), n_b - 1),
                min(max(1, (first_active + n_b) // 2), n_b - 1),
                min(max(1, n_b - h_bars - 1), n_b - 1),
            }
        )

        def _forecast_var_vec(prefix_bars: Sequence[Mapping[str, Any]], _sym: str = sym) -> np.ndarray:
            f_seq = _eval_forecasts(prefix_bars, _sym)
            return np.asarray([f.forecast_daily_variance for f in f_seq], dtype=np.float64)

        t_res = causal_replay_and_truncation_test(
            _forecast_var_vec,
            sub_bars,
            raw_cuts,
            tol=1e-12,
            perturb_future_fn=_perturb_future_bars,
        )
        truncation_reports[sym] = t_res
        max_trunc_diff = max(max_trunc_diff, t_res.max_abs_diff)

    all_trunc_ok = all(r.passed for r in truncation_reports.values())

    alpha = float(manifest_obj.decision_thresholds.get("alpha", 0.05))
    min_qlike_gain = float(manifest_obj.decision_thresholds.get("min_qlike_gain", 0.0))
    min_wf_ratio = float(manifest_obj.decision_thresholds.get("min_oos_positive_fold_ratio", 0.60))

    # Immediate block if PIT, DAG, or causal truncation failed
    if not (pit_report.valid and dag_report.valid and all_trunc_ok):
        rep_decision = propose_reproducible_decision(
            manifest=manifest_obj,
            fwer_p_value=None,
            effect_size=None,
            alpha=alpha,
            min_effect_size=min_qlike_gain,
            power_result=None,
            pit_valid=pit_report.valid,
            dag_valid=dag_report.valid,
            truncation_passed=all_trunc_ok,
        )
        resolution = _map_decision_to_resolution(rep_decision.decision)
        blocked_payload = {
            "owner_engine": "DR-1",
            "experiment_id": manifest_obj.experiment_id,
            "manifest_sha256": manifest_sha,
            "trial_id": eff_trial_id,
            "resolution": resolution,
            "decision": rep_decision.decision,
            "decision_sha256": rep_decision.decision_sha256,
            "pit_valid": pit_report.valid,
            "dag_valid": dag_report.valid,
            "truncation_passed": all_trunc_ok,
            "truncation_max_abs_diff": max_trunc_diff,
            "governance": VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
        }
        rep_sha = compute_report_sha256(blocked_payload)
        t_rec = registry.record_trial(
            manifest_obj,
            trial_id=eff_trial_id,
            status="BLOCKED",
            metrics=blocked_payload,
            used_sealed_holdout=allow_holdout,
            error_message=";".join(rep_decision.reasons),
            recorded_at_utc=dataset.recorded_at_utc,
        )
        return VolatilityValidationReport(
            owner_engine="DR-1",
            experiment_id=manifest_obj.experiment_id,
            manifest_sha256=manifest_sha,
            trial_id=eff_trial_id,
            resolution=resolution,
            reproducible_decision=rep_decision,
            trial_record=t_rec,
            pit_report=pit_report,
            dag_report=dag_report,
            truncation_reports=truncation_reports,
            truncation_max_abs_diff=max_trunc_diff,
            zero_label_overlap=False,
            effective_embargo_periods=0,
            n_folds=0,
            n_oos_observations=0,
            n_oos_dates=0,
            candidate_qlike=math.nan,
            baseline_qlike=math.nan,
            const_null_qlike=math.nan,
            candidate_mse=math.nan,
            baseline_mse=math.nan,
            const_null_mse=math.nan,
            mean_qlike_gain_vs_rw=math.nan,
            mean_qlike_gain_vs_const=math.nan,
            oos_positive_fold_ratio=math.nan,
            newey_west_result=None,
            clark_west_result=None,
            clark_west_nested_const_result=None,
            romano_wolf_result=None,
            hansen_spa_result=None,
            mcs_result=None,
            power_result=None,
            fwer_p_value=None,
            governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
            report_sha256=rep_sha,
        )

    # 3. Build causal forecast + realized forward variance observations (exact resolve_date = t + H)
    panel_obs: list[dict[str, Any]] = []
    for sym, sub_bars, sub_dates in trimmed_assets:
        forecasts = _eval_forecasts(sub_bars, sym)
        daily_pts = compute_daily_ohlc_variance_series(sub_bars)
        n_b = len(sub_bars)
        for t in range(n_b - h_bars):
            fc = forecasts[t]
            if fc.status not in ("VALID", "DEGRADED"):
                continue
            if not (math.isfinite(fc.forecast_daily_variance) and math.isfinite(fc.rw_baseline_daily_variance)):
                continue
            fut_cc = [daily_pts[u].cc_squared_return for u in range(t + 1, t + h_bars + 1)]
            if not all(math.isfinite(v) and v >= 0.0 for v in fut_cc):
                continue

            rv_daily = max(dataset.eps, sum(fut_cc) / float(h_bars))
            cand_var = max(dataset.eps, fc.forecast_daily_variance)
            rw_var = max(dataset.eps, fc.rw_baseline_daily_variance)
            const_var = max(
                dataset.eps,
                fc.const_null_daily_variance if math.isfinite(fc.const_null_daily_variance) else rw_var,
            )
            panel_obs.append(
                {
                    "symbol": sym,
                    "entry_index": t,
                    "resolve_index": t + h_bars,
                    "signal_date": sub_dates[t],
                    "resolve_date": sub_dates[t + h_bars],
                    "realized_var": rv_daily,
                    "cand_var": cand_var,
                    "rw_var": rw_var,
                    "const_var": const_var,
                }
            )

    panel_obs.sort(key=lambda r: (r["signal_date"], r["symbol"]))
    signal_dates = [r["signal_date"] for r in panel_obs]
    resolve_dates = [r["resolve_date"] for r in panel_obs]
    n_unique_dates = len(set(signal_dates))

    eff_embargo = (
        int(dataset.embargo_periods)
        if dataset.embargo_periods is not None
        else max(h_bars, int(math.ceil(dataset.embargo_pct * float(max(1, n_unique_dates)))))
    )

    folds: tuple[NestedWalkForwardFold, ...] = generate_nested_walkforward_splits(
        signal_dates,
        resolve_dates,
        train_size=dataset.train_size,
        val_size=dataset.val_size,
        test_size=dataset.test_size,
        step_size=dataset.step_size,
        embargo_periods=eff_embargo,
        expanding=True,
    )
    if len(folds) == 0:
        raise ValueError("Walk-forward split configuration produced 0 folds on panel observations")

    # Verify strict dynamic purging & embargo >= H across all folds
    zero_overlap = True
    for f in folds:
        if f.effective_embargo_periods < h_bars:
            zero_overlap = False
        boundary = f.val_start if f.val_start is not None else f.test_start
        for tr_i in f.train_indices:
            if resolve_dates[tr_i] >= boundary:
                zero_overlap = False
                break
        if f.val_start is not None:
            for va_i in f.val_indices:
                if resolve_dates[va_i] >= f.test_start:
                    zero_overlap = False
                    break

    # 4. Out-of-sample QLIKE & MSE + dependence-aware DR-7 statistical tests
    oos_indices: list[int] = []
    fold_wins = 0
    active_folds = 0
    for f in folds:
        if len(f.test_indices) == 0:
            continue
        active_folds += 1
        f_rv = [panel_obs[i]["realized_var"] for i in f.test_indices]
        f_cand = [panel_obs[i]["cand_var"] for i in f.test_indices]
        f_rw = [panel_obs[i]["rw_var"] for i in f.test_indices]
        f_const = [panel_obs[i]["const_var"] for i in f.test_indices]
        q_c = qlike_loss(f_rv, f_cand)
        q_rw = qlike_loss(f_rv, f_rw)
        q_cn = qlike_loss(f_rv, f_const)
        if q_c < min(q_rw, q_cn):
            fold_wins += 1
        oos_indices.extend(f.test_indices)

    oos_pos_fold_ratio = float(fold_wins) / float(active_folds) if active_folds > 0 else math.nan

    rv_arr = np.asarray([panel_obs[i]["realized_var"] for i in oos_indices], dtype=np.float64)
    cand_arr = np.asarray([panel_obs[i]["cand_var"] for i in oos_indices], dtype=np.float64)
    rw_arr = np.asarray([panel_obs[i]["rw_var"] for i in oos_indices], dtype=np.float64)
    const_arr = np.asarray([panel_obs[i]["const_var"] for i in oos_indices], dtype=np.float64)

    cand_qlike = qlike_loss(rv_arr, cand_arr)
    base_qlike = qlike_loss(rv_arr, rw_arr)
    const_qlike = qlike_loss(rv_arr, const_arr)

    cand_mse = variance_mse(rv_arr, cand_arr)
    base_mse = variance_mse(rv_arr, rw_arr)
    const_mse = variance_mse(rv_arr, const_arr)

    pw_l_cand = _pointwise_qlike(rv_arr, cand_arr)
    pw_l_rw = _pointwise_qlike(rv_arr, rw_arr)
    pw_l_const = _pointwise_qlike(rv_arr, const_arr)

    date_l_cand: dict[str, list[float]] = {}
    date_l_rw: dict[str, list[float]] = {}
    date_l_const: dict[str, list[float]] = {}
    for pos, idx in enumerate(oos_indices):
        sd = str(panel_obs[idx]["signal_date"])
        date_l_cand.setdefault(sd, []).append(float(pw_l_cand[pos]))
        date_l_rw.setdefault(sd, []).append(float(pw_l_rw[pos]))
        date_l_const.setdefault(sd, []).append(float(pw_l_const[pos]))

    ordered_oos_dates = sorted(date_l_cand.keys())
    n_oos_dates = len(ordered_oos_dates)

    loss_har_date = np.asarray([float(np.mean(date_l_cand[d])) for d in ordered_oos_dates], dtype=np.float64)
    loss_rw_date = np.asarray([float(np.mean(date_l_rw[d])) for d in ordered_oos_dates], dtype=np.float64)
    loss_const_date = np.asarray([float(np.mean(date_l_const[d])) for d in ordered_oos_dates], dtype=np.float64)

    d_vs_rw_date = loss_rw_date - loss_har_date
    d_vs_const_date = loss_const_date - loss_har_date

    mean_gain_rw = float(np.mean(d_vs_rw_date)) if n_oos_dates > 0 else math.nan
    mean_gain_const = float(np.mean(d_vs_const_date)) if n_oos_dates > 0 else math.nan
    net_qlike_skill = min(mean_gain_rw, mean_gain_const)

    # Newey-West HAC standard error on QLIKE loss differential vs RW
    nw_res = newey_west_se(d_vs_rw_date, max_lag=h_bars)

    # Clark-West MSPE-adjusted test in log-variance space (against RW and nested constant-variance null)
    y_log = np.log(rv_arr + dataset.eps)
    p_cand_log = np.log(cand_arr + dataset.eps)
    p_rw_log = np.log(rw_arr + dataset.eps)
    p_const_log = np.log(const_arr + dataset.eps)

    cw_vs_rw = clark_west_nested_test(
        y_log - p_rw_log,
        y_log - p_cand_log,
        p_rw_log,
        p_cand_log,
        max_lag=h_bars,
    )
    cw_nested_const = clark_west_nested_test(
        y_log - p_const_log,
        y_log - p_cand_log,
        p_const_log,
        p_cand_log,
        max_lag=h_bars,
    )

    # Romano-Wolf stepdown FWER across both benchmark contrasts
    rw_step_res = romano_wolf_stepdown_pvals(
        np.column_stack([d_vs_rw_date, d_vs_const_date]),
        n_boot=dataset.n_boot,
        horizon_floor=h_bars,
        seed=manifest_obj.random_seed,
        names=("HAR_VS_RW_QLIKE", "HAR_VS_CONST_QLIKE"),
    )

    # Hansen SPA against Random Walk (and nested constant variance)
    nw_const = newey_west_se(d_vs_const_date, max_lag=h_bars)
    if math.isfinite(nw_res.long_run_variance) and nw_res.long_run_variance > 1e-20 and n_oos_dates >= 4:
        spa_res: HansenSpaResult | None = hansen_spa_test(
            d_vs_rw_date[:, None],
            n_boot=dataset.n_boot,
            horizon_floor=h_bars,
            seed=manifest_obj.random_seed,
            center_mode="consistent",
        )
        spa_rw_p = spa_res.p_value
    else:
        spa_res = None
        spa_rw_p = 1.0

    if math.isfinite(nw_const.long_run_variance) and nw_const.long_run_variance > 1e-20 and n_oos_dates >= 4:
        spa_const_res = hansen_spa_test(
            d_vs_const_date[:, None],
            n_boot=dataset.n_boot,
            horizon_floor=h_bars,
            seed=manifest_obj.random_seed,
            center_mode="consistent",
        )
        spa_const_p = spa_const_res.p_value
    else:
        spa_const_p = 1.0

    # Model Confidence Set over (LOG_HAR_RV, RW_BASELINE, CONST_VAR_NULL)
    mcs_res = model_confidence_set(
        np.column_stack([loss_har_date, loss_rw_date, loss_const_date]),
        alpha=0.10,
        n_boot=dataset.n_boot,
        horizon_floor=h_bars,
        seed=manifest_obj.random_seed,
        model_names=("LOG_HAR_RV", "RW_BASELINE", "CONST_VAR_NULL"),
    )

    # 5. Prospective statistical power (strictly ex-ante from fold 0 train or pre-registered threshold)
    if "ex_ante_sigma_qlike" in manifest_obj.decision_thresholds:
        ex_ante_sigma = float(manifest_obj.decision_thresholds["ex_ante_sigma_qlike"])
    else:
        tr0_idx = folds[0].train_indices
        if len(tr0_idx) >= 4:
            tr0_rv = np.asarray([panel_obs[i]["realized_var"] for i in tr0_idx], dtype=np.float64)
            tr0_rw = np.asarray([panel_obs[i]["rw_var"] for i in tr0_idx], dtype=np.float64)
            tr0_cand = np.asarray([panel_obs[i]["cand_var"] for i in tr0_idx], dtype=np.float64)
            tr0_diff = _pointwise_qlike(tr0_rv, tr0_rw) - _pointwise_qlike(tr0_rv, tr0_cand)
            ex_ante_sigma = max(0.02, float(np.std(tr0_diff, ddof=1)))
        else:
            ex_ante_sigma = 0.25

    mre_qlike = float(manifest_obj.decision_thresholds.get("mre_qlike", 0.05))
    target_power = float(manifest_obj.decision_thresholds.get("target_power", 0.80))
    min_power_gate = float(manifest_obj.decision_thresholds.get("min_power_gate", 0.60))

    power_res = prospective_power_and_mde(
        n_obs=max(2, n_oos_dates),
        sigma=ex_ante_sigma,
        mre=mre_qlike,
        alpha=alpha,
        target_power=target_power,
        min_power_gate=min_power_gate,
        effective_n_multiplier=float(h_bars),
    )

    cand_pvals = [
        p
        for p in (
            rw_step_res.adjusted_p_values.get("HAR_VS_RW_QLIKE"),
            rw_step_res.adjusted_p_values.get("HAR_VS_CONST_QLIKE"),
            spa_rw_p,
            spa_const_p,
            cw_vs_rw.p_value_one_sided,
            cw_nested_const.p_value_one_sided,
        )
        if p is not None and math.isfinite(p)
    ]
    fwer_p = max(cand_pvals) if cand_pvals else 1.0

    # 6. Reproducible promotion gate & persistent trial ledger entry
    rep_decision = propose_reproducible_decision(
        manifest=manifest_obj,
        fwer_p_value=fwer_p,
        effect_size=net_qlike_skill,
        alpha=alpha,
        min_effect_size=min_qlike_gain,
        power_result=power_res,
        pit_valid=pit_report.valid and zero_overlap,
        dag_valid=dag_report.valid,
        truncation_passed=all_trunc_ok,
        oos_positive_fold_ratio=oos_pos_fold_ratio,
        min_oos_positive_fold_ratio=min_wf_ratio,
    )
    resolution = _map_decision_to_resolution(rep_decision.decision)
    trial_status = _map_decision_to_trial_status(rep_decision.decision)

    core_metrics = {
        "owner_engine": "DR-1",
        "experiment_id": manifest_obj.experiment_id,
        "manifest_sha256": manifest_sha,
        "trial_id": eff_trial_id,
        "resolution": resolution,
        "decision": rep_decision.decision,
        "implement_authorized": rep_decision.implement_authorized,
        "decision_sha256": rep_decision.decision_sha256,
        "pit_valid": pit_report.valid,
        "dag_valid": dag_report.valid,
        "truncation_passed": all_trunc_ok,
        "truncation_max_abs_diff": max_trunc_diff,
        "zero_label_overlap": zero_overlap,
        "effective_embargo_periods": eff_embargo,
        "n_folds": len(folds),
        "n_oos_observations": len(oos_indices),
        "n_oos_dates": n_oos_dates,
        "candidate_qlike": cand_qlike,
        "baseline_qlike": base_qlike,
        "const_null_qlike": const_qlike,
        "candidate_mse": cand_mse,
        "baseline_mse": base_mse,
        "const_null_mse": const_mse,
        "mean_qlike_gain_vs_rw": mean_gain_rw,
        "mean_qlike_gain_vs_const": mean_gain_const,
        "oos_positive_fold_ratio": oos_pos_fold_ratio,
        "clark_west_p_value": cw_vs_rw.p_value_one_sided,
        "clark_west_nested_const_p_value": cw_nested_const.p_value_one_sided,
        "hansen_spa_p_value": spa_rw_p,
        "mcs_included_names": list(mcs_res.included_names),
        "fwer_p_value": fwer_p,
        "governance": VOLATILITY_EXPERIMENTAL_GOVERNANCE_META,
    }
    report_sha = compute_report_sha256(core_metrics)
    t_rec = registry.record_trial(
        manifest_obj,
        trial_id=eff_trial_id,
        status=trial_status,
        metrics=core_metrics,
        used_sealed_holdout=allow_holdout,
        recorded_at_utc=dataset.recorded_at_utc,
    )

    return VolatilityValidationReport(
        owner_engine="DR-1",
        experiment_id=manifest_obj.experiment_id,
        manifest_sha256=manifest_sha,
        trial_id=eff_trial_id,
        resolution=resolution,
        reproducible_decision=rep_decision,
        trial_record=t_rec,
        pit_report=pit_report,
        dag_report=dag_report,
        truncation_reports=truncation_reports,
        truncation_max_abs_diff=max_trunc_diff,
        zero_label_overlap=zero_overlap,
        effective_embargo_periods=eff_embargo,
        n_folds=len(folds),
        n_oos_observations=len(oos_indices),
        n_oos_dates=n_oos_dates,
        candidate_qlike=cand_qlike,
        baseline_qlike=base_qlike,
        const_null_qlike=const_qlike,
        candidate_mse=cand_mse,
        baseline_mse=base_mse,
        const_null_mse=const_mse,
        mean_qlike_gain_vs_rw=mean_gain_rw,
        mean_qlike_gain_vs_const=mean_gain_const,
        oos_positive_fold_ratio=oos_pos_fold_ratio,
        newey_west_result=nw_res,
        clark_west_result=cw_vs_rw,
        clark_west_nested_const_result=cw_nested_const,
        romano_wolf_result=rw_step_res,
        hansen_spa_result=spa_res,
        mcs_result=mcs_res,
        power_result=power_res,
        fwer_p_value=fwer_p,
        governance=dict(VOLATILITY_EXPERIMENTAL_GOVERNANCE_META),
        report_sha256=report_sha,
    )
