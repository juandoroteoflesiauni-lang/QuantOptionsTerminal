"""F3-1 Offline Statistical Validation Pipeline connecting DR-3 Swing Directional Engine to DR-7 Harness.

Connects ``directional_swing.engine`` to ``validation_harness`` (without modifying ``validation_harness``):
1. Verifies & registers 20-field ``ExperimentManifest`` (with ``owner_engine == 'DR-3'``) in ``ExperimentRegistry``.
2. Enforces sealed-holdout barrier, ``validate_pit_invariants``, Kahn ``verify_feature_dag``,
   and ``causal_replay_and_truncation_test`` (deterministically blocking any ``+1``-bar leak).
3. Generates chronological folds via ``generate_nested_walkforward_splits`` using exact ``resolve_dates``
   from causal horizon / triple-barrier labels (strict dynamic purging, zero label overlap).
4. Evaluates proper scoring rules (``log_loss``, ``brier_score``, ``murphy_brier_decomposition``,
   ``selective_prediction_metrics``) and statistical contrast against the no-signal baseline via
   ``synchronized_circular_shift_null``, ``romano_wolf_stepdown_pvals``, ``hansen_spa_test``, and
   ``prospective_power_and_mde``.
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
    CircularShiftNullResult,
    DagVerificationResult,
    ExperimentManifest,
    ExperimentRegistry,
    FeatureRegistry,
    FeatureSpec,
    HansenSpaResult,
    ManifestValidationError,
    MurphyBrierDecomposition,
    NestedWalkForwardFold,
    PitValidationReport,
    ProspectivePowerResult,
    ReproducibleDecision,
    RomanoWolfStepdownResult,
    SelectivePredictionMetrics,
    TrialRecord,
    brier_score,
    canonical_json_dumps,
    causal_replay_and_truncation_test,
    compute_report_sha256,
    enforce_holdout_barrier,
    generate_nested_walkforward_splits,
    hansen_spa_test,
    log_loss,
    murphy_brier_decomposition,
    newey_west_se,
    propose_reproducible_decision,
    prospective_power_and_mde,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    selective_prediction_metrics,
    synchronized_circular_shift_null,
    validate_pit_invariants,
    verify_feature_dag,
)

from directional_swing.engine import (
    SWING_GOVERNANCE_META,
    VALID_HORIZONS,
    DirectionalEntryMode,
    DirectionalUniverse,
    SwingDirectionalSignalPy,
    compute_causal_horizon_labels,
    evaluate_swing_directional_series,
)

PipelineResolution = Literal[
    "PROMOTE_TO_PAPER",
    "KEEP_BASELINE",
    "INSUFFICIENT_EVIDENCE",
    "BLOCKED_GOVERNANCE",
]


@dataclass(frozen=True)
class DirectionalAssetSeries:
    """Single-asset PIT daily bar series for offline swing validation."""

    symbol: str
    bars: tuple[Mapping[str, Any], ...]
    external_context_by_bar: tuple[Mapping[str, Any], ...] | None = None


@dataclass(frozen=True)
class DirectionalValidationDataset:
    """Offline panel dataset & split hyperparameters for DR-3 validation."""

    assets: tuple[DirectionalAssetSeries, ...]
    universe: DirectionalUniverse
    round_trip_cost_bps: float
    byma_lite_gate_status: str | None = None
    ccl_log_basis_bps: float | None = None
    ccl_target_is_outlier: bool = False
    entry_mode: DirectionalEntryMode = "CLOSE_TO_CLOSE"
    enable_triple_barrier: bool = True
    upper_barrier_mult: float = 1.5
    lower_barrier_mult: float = 1.5
    train_size: int = 80
    val_size: int = 0
    test_size: int = 30
    step_size: int | None = None
    embargo_periods: int | None = None
    embargo_pct: float = 0.01
    n_boot: int = 400
    recorded_at_utc: str = "2026-01-15T00:00:00+00:00"
    custom_signal_evaluator: Callable[[Sequence[Mapping[str, Any]], str], Sequence[SwingDirectionalSignalPy]] | None = None


@dataclass(frozen=True)
class DirectionalValidationReport:
    """Immutable validation report returned by ``run_directional_validation_experiment``."""

    owner_engine: Literal["DR-3"]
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
    n_folds: int
    n_oos_observations: int
    n_oos_dates: int
    candidate_log_loss: float
    baseline_log_loss: float
    candidate_brier_score: float
    baseline_brier_score: float
    murphy_decomposition: MurphyBrierDecomposition
    selective_metrics: SelectivePredictionMetrics
    mean_oos_net_edge_bps: float
    oos_positive_fold_ratio: float
    power_result: ProspectivePowerResult | None
    circular_shift_result: CircularShiftNullResult | None
    romano_wolf_result: RomanoWolfStepdownResult | None
    hansen_spa_result: HansenSpaResult | None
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
            "n_folds": self.n_folds,
            "n_oos_observations": self.n_oos_observations,
            "n_oos_dates": self.n_oos_dates,
            "candidate_log_loss": self.candidate_log_loss,
            "baseline_log_loss": self.baseline_log_loss,
            "candidate_brier_score": self.candidate_brier_score,
            "baseline_brier_score": self.baseline_brier_score,
            "brier_skill_score": self.murphy_decomposition.brier_skill_score,
            "murphy_identity_residual": self.murphy_decomposition.identity_residual,
            "selective_aurc": self.selective_metrics.aurc,
            "selective_e_aurc": self.selective_metrics.e_aurc,
            "selective_coverage": self.selective_metrics.coverage,
            "selective_total_utility": self.selective_metrics.total_utility,
            "mean_oos_net_edge_bps": self.mean_oos_net_edge_bps,
            "oos_positive_fold_ratio": self.oos_positive_fold_ratio,
            "underpowered_block": None if self.power_result is None else self.power_result.underpowered_block,
            "power_at_mre": None if self.power_result is None else self.power_result.power_at_mre,
            "mde_at_target_power": None if self.power_result is None else self.power_result.mde_at_target_power,
            "circular_shift_p_value": None if self.circular_shift_result is None else self.circular_shift_result.p_value,
            "romano_wolf_p_value": (
                None
                if self.romano_wolf_result is None
                else self.romano_wolf_result.adjusted_p_values.get("DR3_SWING_NET_EDGE")
            ),
            "hansen_spa_p_value": None if self.hansen_spa_result is None else self.hansen_spa_result.p_value,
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


def build_dr3_experiment_manifest(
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
    random_seed: int = 20260301,
    created_at_utc: str = "2026-01-10T00:00:00Z",
    version: str = "1.0.0",
) -> ExperimentManifest:
    """Construct a compliant 20-field DR-7 ExperimentManifest owned by engine ``DR-3``."""
    return ExperimentManifest(
        experiment_id=experiment_id,
        version=version,
        created_at_utc=created_at_utc,
        author="DR-3_SWING_ENGINE",
        hypothesis=hypothesis,
        phase=phase,
        universe_id=universe_id,
        universe_selection_mode="POINT_IN_TIME_RULE",
        feature_ids=(
            "f1_ema_slope_20",
            "f2_bucket_rvol_z",
            "f4a_parkinson_rv20",
            "f6_ccl_loo_log_basis_bps",
            "dm_swing_directional_dr3",
        ),
        target_definition="CAUSAL_TRIPLE_BARRIER_SWING_LOG_RETURN",
        horizon_bars=horizon_bars,
        train_window=train_window,
        validation_window=validation_window,
        sealed_holdout=sealed_holdout,
        split_scheme="NESTED_PURGED_WALK_FORWARD",
        primary_metric="mean_oos_net_edge_bps",
        secondary_metrics=("log_loss", "brier_score", "murphy_resolution", "selective_e_aurc"),
        multiple_testing_control="ROMANO_WOLF_STEPDOWN_AND_HANSEN_SPA",
        decision_thresholds=decision_thresholds,
        random_seed=random_seed,
    )


def _verify_dr3_feature_dag() -> DagVerificationResult:
    reg = FeatureRegistry.canonical_qot_registry()
    reg.register(
        FeatureSpec(
            feature_id="dm_swing_directional_dr3",
            version="1.0.0",
            family="DOWNSTREAM_MODEL",
            upstream_feature_ids=(
                "f1_ema_slope_20",
                "f2_bucket_rvol_z",
                "f4a_parkinson_rv20",
                "f6_ccl_loo_log_basis_bps",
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
            row["open"] = float(row["open"]) * 2.75
            row["high"] = float(row["high"]) * 3.10
            row["low"] = float(row["low"]) * 2.40
            row["close"] = float(row["close"]) * 2.90
            row["volume"] = float(row["volume"]) * 8.0 + 10_000.0
        out.append(row)
    return out


def _empty_murphy() -> MurphyBrierDecomposition:
    return MurphyBrierDecomposition(
        brier_score=math.nan,
        reliability=math.nan,
        resolution=math.nan,
        uncertainty=math.nan,
        identity_residual=math.nan,
        brier_skill_score=math.nan,
        base_rate=math.nan,
        n_obs=0,
        n_groups=0,
    )


def _empty_selective() -> SelectivePredictionMetrics:
    return SelectivePredictionMetrics(
        aurc=math.nan,
        optimal_aurc=math.nan,
        e_aurc=math.nan,
        full_coverage_risk=math.nan,
        coverage=math.nan,
        abstention_rate=math.nan,
        conditional_utility=math.nan,
        total_utility=math.nan,
        coverage_curve=(),
        risk_curve=(),
        n_obs=0,
        n_selected=0,
    )


def run_directional_validation_experiment(
    dataset: DirectionalValidationDataset,
    manifest: ExperimentManifest | Mapping[str, Any],
    registry: ExperimentRegistry,
    *,
    owner_engine: str = "DR-3",
    trial_id: str | None = None,
) -> DirectionalValidationReport:
    """Execute end-to-end offline DR-3 statistical validation over ``validation_harness``."""
    if owner_engine != "DR-3":
        raise ManifestValidationError(f"Invalid owner_engine={owner_engine!r}; expected 'DR-3'")

    if isinstance(manifest, Mapping):
        raw_m = dict(manifest)
        decl_owner = raw_m.pop("owner_engine", "DR-3")
        if decl_owner != "DR-3":
            raise ManifestValidationError(f"Manifest owner_engine must be 'DR-3', got {decl_owner!r}")
        manifest_obj = ExperimentManifest.from_dict(raw_m)
    else:
        manifest_obj = ExperimentManifest.from_dict(manifest.to_envelope_dict())

    if manifest_obj.horizon_bars not in VALID_HORIZONS:
        raise ManifestValidationError(
            f"DR-3 horizon_bars must be one of {VALID_HORIZONS}, got {manifest_obj.horizon_bars!r}"
        )
    if len(dataset.assets) == 0:
        raise ValueError("dataset.assets must contain at least one DirectionalAssetSeries")

    manifest_sha = registry.register_manifest(manifest_obj)
    trial_num = registry.total_trials_count(experiment_id=manifest_obj.experiment_id) + 1
    eff_trial_id = trial_id or f"{manifest_obj.experiment_id}:trial:{trial_num:04d}"
    allow_holdout = manifest_obj.phase == "HOLD_OUT_EVALUATION"

    # 1. Holdout barrier & PIT validation across all assets
    trimmed_assets: list[tuple[str, list[dict[str, Any]], list[str], Sequence[Mapping[str, Any]] | None]] = []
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
        sub_ctx = (
            [asset.external_context_by_bar[i] for i in active_indices]
            if asset.external_context_by_bar is not None
            else None
        )
        for i in active_indices:
            b_dict = dict(asset.bars[i])
            ts = int(b_dict["timestampUtcSec"])
            b_dict.setdefault("bar_closed", True)
            b_dict.setdefault("effective_avail_utc", ts)
            b_dict.setdefault("emit_utc", ts)
            sub_bars.append(b_dict)
            sub_dates.append(all_dates[i])
            pit_rows.append(b_dict)
        trimmed_assets.append((asset.symbol, sub_bars, sub_dates, sub_ctx))

    pit_report = validate_pit_invariants(pit_rows, strict_ohlc_envelope=True)
    dag_report = _verify_dr3_feature_dag()

    # 2. Causal replay & truncation test per asset (fails deterministically on any +1 bar leak)
    truncation_reports: dict[str, CausalTruncationResult] = {}
    max_trunc_diff = 0.0

    def _eval_signals(
        bars_seq: Sequence[Mapping[str, Any]],
        sym: str,
        ctx_seq: Sequence[Mapping[str, Any]] | None,
    ) -> Sequence[SwingDirectionalSignalPy]:
        if dataset.custom_signal_evaluator is not None:
            return dataset.custom_signal_evaluator(bars_seq, sym)
        return evaluate_swing_directional_series(
            bars_seq,
            symbol=sym,
            universe=dataset.universe,
            horizon_bars=manifest_obj.horizon_bars,
            round_trip_cost_bps=dataset.round_trip_cost_bps,
            byma_lite_gate_status=dataset.byma_lite_gate_status,
            ccl_log_basis_bps=dataset.ccl_log_basis_bps,
            ccl_target_is_outlier=dataset.ccl_target_is_outlier,
            external_context_by_bar=ctx_seq,
        )

    for sym, sub_bars, _, sub_ctx in trimmed_assets:
        n_b = len(sub_bars)
        raw_cuts = sorted(
            {
                min(max(1, 20), n_b - 1),
                min(max(1, 31), n_b - 1),
                min(max(1, n_b // 2), n_b - 1),
                min(max(1, n_b - manifest_obj.horizon_bars - 1), n_b - 1),
            }
        )

        def _score_vec(
            prefix_bars: Sequence[Mapping[str, Any]],
            _sym: str = sym,
            _ctx: Sequence[Mapping[str, Any]] | None = sub_ctx,
        ) -> np.ndarray:
            ctx_slice = _ctx[: len(prefix_bars)] if _ctx is not None else None
            sigs = _eval_signals(prefix_bars, _sym, ctx_slice)
            return np.asarray([s.raw_composite_score for s in sigs], dtype=np.float64)

        t_res = causal_replay_and_truncation_test(
            _score_vec,
            sub_bars,
            raw_cuts,
            tol=1e-12,
            perturb_future_fn=_perturb_future_bars,
        )
        truncation_reports[sym] = t_res
        max_trunc_diff = max(max_trunc_diff, t_res.max_abs_diff)

    all_trunc_ok = all(r.passed for r in truncation_reports.values())

    alpha = float(manifest_obj.decision_thresholds.get("alpha", 0.05))
    min_eff_bps = float(manifest_obj.decision_thresholds.get("min_net_edge_bps", 0.0))
    min_wf_ratio = float(manifest_obj.decision_thresholds.get("min_oos_positive_fold_ratio", 0.60))
    min_tot_util = manifest_obj.decision_thresholds.get("min_total_utility")

    # Immediate block if PIT, DAG, or causal truncation failed
    if not (pit_report.valid and dag_report.valid and all_trunc_ok):
        rep_decision = propose_reproducible_decision(
            manifest=manifest_obj,
            fwer_p_value=None,
            effect_size=None,
            alpha=alpha,
            min_effect_size=min_eff_bps,
            power_result=None,
            pit_valid=pit_report.valid,
            dag_valid=dag_report.valid,
            truncation_passed=all_trunc_ok,
        )
        resolution = _map_decision_to_resolution(rep_decision.decision)
        core_payload = {
            "owner_engine": "DR-3",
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
            "governance": SWING_GOVERNANCE_META,
        }
        rep_sha = compute_report_sha256(core_payload)
        t_rec = registry.record_trial(
            manifest_obj,
            trial_id=eff_trial_id,
            status="BLOCKED",
            metrics=core_payload,
            used_sealed_holdout=allow_holdout,
            error_message=";".join(rep_decision.reasons),
            recorded_at_utc=dataset.recorded_at_utc,
        )
        return DirectionalValidationReport(
            owner_engine="DR-3",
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
            n_folds=0,
            n_oos_observations=0,
            n_oos_dates=0,
            candidate_log_loss=math.nan,
            baseline_log_loss=math.nan,
            candidate_brier_score=math.nan,
            baseline_brier_score=math.nan,
            murphy_decomposition=_empty_murphy(),
            selective_metrics=_empty_selective(),
            mean_oos_net_edge_bps=math.nan,
            oos_positive_fold_ratio=math.nan,
            power_result=None,
            circular_shift_result=None,
            romano_wolf_result=None,
            hansen_spa_result=None,
            fwer_p_value=None,
            governance=dict(SWING_GOVERNANCE_META),
            report_sha256=rep_sha,
        )

    # 3. Compute causal signals & triple-barrier labels with exact resolve_dates across panel
    panel_obs: list[dict[str, Any]] = []
    for sym, sub_bars, sub_dates, sub_ctx in trimmed_assets:
        sigs = _eval_signals(sub_bars, sym, sub_ctx)
        lbls = compute_causal_horizon_labels(
            sub_bars,
            manifest_obj.horizon_bars,
            universe=dataset.universe,
            entry_mode=dataset.entry_mode,
            round_trip_cost_bps=dataset.round_trip_cost_bps,
            upper_barrier_mult=dataset.upper_barrier_mult,
            lower_barrier_mult=dataset.lower_barrier_mult,
            enable_triple_barrier=dataset.enable_triple_barrier,
        )
        for lbl in lbls:
            if not math.isfinite(lbl.gross_log_return) or not math.isfinite(lbl.gross_simple_return_bps):
                continue
            sig = sigs[lbl.entry_index]
            # Include observations once post-warmup signal evaluation window starts (entry_index >= 30)
            if lbl.entry_index < 30:
                continue
            panel_obs.append(
                {
                    "symbol": sym,
                    "entry_index": lbl.entry_index,
                    "resolve_index": lbl.resolve_index,
                    "signal_date": sub_dates[lbl.entry_index],
                    "resolve_date": sub_dates[lbl.resolve_index],
                    "signal": sig,
                    "label": lbl,
                }
            )

    panel_obs.sort(key=lambda r: (r["signal_date"], r["symbol"]))
    signal_dates = [r["signal_date"] for r in panel_obs]
    resolve_dates = [r["resolve_date"] for r in panel_obs]

    folds: tuple[NestedWalkForwardFold, ...] = generate_nested_walkforward_splits(
        signal_dates,
        resolve_dates,
        train_size=dataset.train_size,
        val_size=dataset.val_size,
        test_size=dataset.test_size,
        step_size=dataset.step_size,
        embargo_periods=dataset.embargo_periods,
        embargo_pct=dataset.embargo_pct,
        expanding=True,
    )
    if len(folds) == 0:
        raise ValueError("Walk-forward split configuration produced 0 folds on panel observations")

    # Verify strict dynamic purging: zero label overlap across all folds
    zero_overlap = True
    for f in folds:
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

    # 4. Collect chronological Out-of-Sample predictions and outcomes
    oos_indices: list[int] = []
    fold_means: list[float] = []
    for f in folds:
        if len(f.test_indices) == 0:
            continue
        f_nets: list[float] = []
        for idx in f.test_indices:
            oos_indices.append(idx)
            rec = panel_obs[idx]
            sig_o: SwingDirectionalSignalPy = rec["signal"]
            lbl_o = rec["label"]
            net_r = (
                float(sig_o.side) * lbl_o.gross_simple_return_bps - dataset.round_trip_cost_bps
                if sig_o.side != 0
                else 0.0
            )
            f_nets.append(net_r)
        fold_means.append(float(np.mean(f_nets)))

    oos_pos_fold_ratio = (
        float(sum(1 for m in fold_means if m > 0.0)) / float(len(fold_means))
        if fold_means
        else math.nan
    )

    y_true_list: list[float] = []
    p_cand_list: list[float] = []
    conf_list: list[float] = []
    abstain_list: list[bool] = []
    net_ret_list: list[float] = []
    date_net_buckets: dict[str, list[float]] = {}
    date_brier_diff_buckets: dict[str, list[float]] = {}
    asset_date_sig: dict[str, dict[str, float]] = {a.symbol: {} for a in dataset.assets}
    asset_date_ret: dict[str, dict[str, float]] = {a.symbol: {} for a in dataset.assets}

    for idx in oos_indices:
        rec = panel_obs[idx]
        sd = str(rec["signal_date"])
        sym = str(rec["symbol"])
        sig_o = rec["signal"]
        lbl_o = rec["label"]

        y_bin = 1.0 if lbl_o.gross_log_return > 0.0 else 0.0
        p_c = sig_o.probability_up if math.isfinite(sig_o.probability_up) else 0.5
        conf_c = sig_o.confidence01 if math.isfinite(sig_o.confidence01) else 0.0
        is_abst = (sig_o.status == "ABSTAIN") or (sig_o.side == 0)
        net_r = (
            float(sig_o.side) * lbl_o.gross_simple_return_bps - dataset.round_trip_cost_bps
            if sig_o.side != 0
            else 0.0
        )

        y_true_list.append(y_bin)
        p_cand_list.append(p_c)
        conf_list.append(conf_c)
        abstain_list.append(is_abst)
        net_ret_list.append(net_r)

        brier_c = (p_c - y_bin) ** 2
        brier_b = (0.5 - y_bin) ** 2

        date_net_buckets.setdefault(sd, []).append(net_r)
        date_brier_diff_buckets.setdefault(sd, []).append(brier_b - brier_c)
        asset_date_sig[sym][sd] = float(sig_o.side)
        asset_date_ret[sym][sd] = float(lbl_o.gross_simple_return_bps)

    y_true_arr = np.asarray(y_true_list, dtype=np.float64)
    p_cand_arr = np.asarray(p_cand_list, dtype=np.float64)
    p_base_arr = np.full_like(p_cand_arr, 0.5)
    brier_loss_arr = (p_cand_arr - y_true_arr) ** 2
    conf_arr = np.asarray(conf_list, dtype=np.float64)
    abstain_arr = np.asarray(abstain_list, dtype=bool)
    net_ret_arr = np.asarray(net_ret_list, dtype=np.float64)

    cand_ll = log_loss(y_true_arr, p_cand_arr)
    base_ll = log_loss(y_true_arr, p_base_arr)
    cand_bs = brier_score(y_true_arr, p_cand_arr)
    base_bs = brier_score(y_true_arr, p_base_arr)
    murphy = murphy_brier_decomposition(y_true_arr, p_cand_arr)
    selective = selective_prediction_metrics(
        brier_loss_arr,
        conf_arr,
        utilities=net_ret_arr,
        abstention_mask=abstain_arr,
    )

    ordered_oos_dates = sorted(date_net_buckets.keys())
    n_oos_dates = len(ordered_oos_dates)
    d_ret_date = np.asarray([float(np.mean(date_net_buckets[d])) for d in ordered_oos_dates], dtype=np.float64)
    d_brier_date = np.asarray(
        [float(np.mean(date_brier_diff_buckets[d])) for d in ordered_oos_dates],
        dtype=np.float64,
    )
    mean_oos_net_edge = float(np.mean(d_ret_date)) if n_oos_dates > 0 else math.nan

    # 5. Prospective statistical power (ex-ante sigma & MRE only, never post-hoc OOS effect)
    if "ex_ante_sigma_bps" in manifest_obj.decision_thresholds:
        ex_ante_sigma = float(manifest_obj.decision_thresholds["ex_ante_sigma_bps"])
    else:
        tr0 = [panel_obs[i]["label"].gross_simple_return_bps for i in folds[0].train_indices]
        ex_ante_sigma = float(np.std(tr0, ddof=1)) if len(tr0) >= 2 else 150.0

    mre_bps = float(manifest_obj.decision_thresholds.get("mre_net_bps", 25.0))
    target_power = float(manifest_obj.decision_thresholds.get("target_power", 0.80))
    min_power_gate = float(manifest_obj.decision_thresholds.get("min_power_gate", 0.60))

    power_res = prospective_power_and_mde(
        n_obs=max(2, n_oos_dates),
        sigma=ex_ante_sigma,
        mre=mre_bps,
        alpha=alpha,
        target_power=target_power,
        min_power_gate=min_power_gate,
        effective_n_multiplier=float(manifest_obj.horizon_bars),
    )

    # 6. Multiplicity-controlled inference vs no-signal baseline
    rw_res = romano_wolf_stepdown_pvals(
        d_ret_date[:, None],
        n_boot=dataset.n_boot,
        horizon_floor=manifest_obj.horizon_bars,
        seed=manifest_obj.random_seed,
        names=("DR3_SWING_NET_EDGE",),
    )
    rw_p = rw_res.adjusted_p_values["DR3_SWING_NET_EDGE"]

    nw_ret = newey_west_se(d_ret_date)
    spa_series = (
        d_ret_date[:, None]
        if (math.isfinite(nw_ret.long_run_variance) and nw_ret.long_run_variance > 1e-18)
        else d_brier_date[:, None]
    )
    nw_spa = newey_west_se(spa_series[:, 0])
    if math.isfinite(nw_spa.long_run_variance) and nw_spa.long_run_variance > 1e-18 and n_oos_dates >= 4:
        spa_res: HansenSpaResult | None = hansen_spa_test(
            spa_series,
            n_boot=dataset.n_boot,
            horizon_floor=manifest_obj.horizon_bars,
            seed=manifest_obj.random_seed,
            center_mode="consistent",
        )
        spa_p = spa_res.p_value
    else:
        spa_res = None
        spa_p = 1.0

    min_shift = max(5, manifest_obj.horizon_bars)
    aligned_sigs: dict[str, np.ndarray] = {}
    aligned_rets: dict[str, np.ndarray] = {}
    for sym in sorted(asset_date_sig.keys()):
        aligned_sigs[sym] = np.asarray([asset_date_sig[sym].get(d, 0.0) for d in ordered_oos_dates], dtype=np.float64)
        aligned_rets[sym] = np.asarray([asset_date_ret[sym].get(d, 0.0) for d in ordered_oos_dates], dtype=np.float64)

    cost_for_shift = dataset.round_trip_cost_bps

    def _net_edge_stat(sig_mat: np.ndarray, ret_mat: np.ndarray) -> float:
        active = sig_mat != 0.0
        pnl = np.where(active, sig_mat * ret_mat - cost_for_shift, 0.0)
        return float(np.mean(np.mean(pnl, axis=1)))

    if n_oos_dates >= 2 * min_shift:
        shift_res: CircularShiftNullResult | None = synchronized_circular_shift_null(
            aligned_sigs,
            aligned_rets,
            _net_edge_stat,
            n_shifts=dataset.n_boot,
            min_shift=min_shift,
            seed=manifest_obj.random_seed,
            alternative="greater",
        )
        shift_p = shift_res.p_value
    else:
        shift_res = None
        shift_p = 1.0

    cand_pvals = [p for p in (rw_p, spa_p, shift_p) if p is not None and math.isfinite(p)]
    fwer_p = max(cand_pvals) if cand_pvals else 1.0

    # 7. Deterministic promotion gate & audit record
    rep_decision = propose_reproducible_decision(
        manifest=manifest_obj,
        fwer_p_value=fwer_p,
        effect_size=mean_oos_net_edge,
        alpha=alpha,
        min_effect_size=min_eff_bps,
        power_result=power_res,
        pit_valid=pit_report.valid and zero_overlap,
        dag_valid=dag_report.valid,
        truncation_passed=all_trunc_ok,
        oos_positive_fold_ratio=oos_pos_fold_ratio,
        min_oos_positive_fold_ratio=min_wf_ratio,
        total_utility=selective.total_utility,
        min_total_utility=float(min_tot_util) if min_tot_util is not None else None,
    )
    resolution = _map_decision_to_resolution(rep_decision.decision)
    trial_status = _map_decision_to_trial_status(rep_decision.decision)

    metrics_payload: dict[str, Any] = {
        "owner_engine": "DR-3",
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
        "zero_label_overlap": zero_overlap,
        "n_folds": len(folds),
        "n_oos_observations": len(oos_indices),
        "n_oos_dates": n_oos_dates,
        "candidate_log_loss": cand_ll,
        "baseline_log_loss": base_ll,
        "candidate_brier_score": cand_bs,
        "baseline_brier_score": base_bs,
        "brier_skill_score": murphy.brier_skill_score,
        "murphy_identity_residual": murphy.identity_residual,
        "selective_aurc": selective.aurc,
        "selective_e_aurc": selective.e_aurc,
        "selective_coverage": selective.coverage,
        "selective_total_utility": selective.total_utility,
        "mean_oos_net_edge_bps": mean_oos_net_edge,
        "oos_positive_fold_ratio": oos_pos_fold_ratio,
        "underpowered_block": power_res.underpowered_block,
        "power_at_mre": power_res.power_at_mre,
        "mde_at_target_power": power_res.mde_at_target_power,
        "circular_shift_p_value": None if shift_res is None else shift_res.p_value,
        "romano_wolf_p_value": rw_p,
        "hansen_spa_p_value": spa_p,
        "fwer_p_value": fwer_p,
        "governance": dict(SWING_GOVERNANCE_META),
    }

    # Verify strict RFC 8259 serialization (allow_nan=False)
    _ = canonical_json_dumps(metrics_payload)
    report_sha = compute_report_sha256(metrics_payload)

    t_rec = registry.record_trial(
        manifest_obj,
        trial_id=eff_trial_id,
        status=trial_status,
        metrics=metrics_payload,
        used_sealed_holdout=allow_holdout,
        recorded_at_utc=dataset.recorded_at_utc,
    )

    return DirectionalValidationReport(
        owner_engine="DR-3",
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
        n_folds=len(folds),
        n_oos_observations=len(oos_indices),
        n_oos_dates=n_oos_dates,
        candidate_log_loss=cand_ll,
        baseline_log_loss=base_ll,
        candidate_brier_score=cand_bs,
        baseline_brier_score=base_bs,
        murphy_decomposition=murphy,
        selective_metrics=selective,
        mean_oos_net_edge_bps=mean_oos_net_edge,
        oos_positive_fold_ratio=oos_pos_fold_ratio,
        power_result=power_res,
        circular_shift_result=shift_res,
        romano_wolf_result=rw_res,
        hansen_spa_result=spa_res,
        fwer_p_value=fwer_p,
        governance=dict(SWING_GOVERNANCE_META),
        report_sha256=report_sha,
    )
