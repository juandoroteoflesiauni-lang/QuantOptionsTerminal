"""F3-3 Pre-Registered Confirmatory Empirical Validation Runner for DR-3 over Local Real Data.

CLI usage:
    python -m directional_swing.run_empirical_validation \\
        --manifest research/directional_swing/manifests/dr3_empirical_v1_manifest.json \\
        --report-dir research/directional_swing/reports

Strictly enforces:
- Immutable DR-7 20-field ``ExperimentManifest`` + DR-3 envelope SHA-256 verification.
- Zero network calls, zero synthetic series fabrication, zero post-hoc parameter tuning.
- Sealed-holdout barrier (``max(loaded_date) < sealed_holdout_start`` in ``CONFIRMATORY``).
- Exact prefix causality via ``causal_replay_and_truncation_test`` (``max_abs_diff == 0.0``).
- Dynamic ``resolve_dates`` purging + ``embargo_bars >= H`` across nested ``train / cal / test`` splits.
- Proper scoring (``log_loss``, ``brier_score``, ``murphy_brier_decomposition``), anti-gaming
  ``selective_prediction_metrics``, HAC ``newey_west_se``, ``whole_date_stationary_bootstrap``,
  ``synchronized_circular_shift_null``, ``prospective_power_and_mde``, spectral ``N_eff``,
  diagnostic-only CPCV/PBO, and joint family-wide multiplicity control via
  ``romano_wolf_stepdown_pvals``, ``hansen_spa_test`` (``SPA_l / SPA_c / SPA_u``), and 95% ``model_confidence_set``.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
import sys
from typing import Any, Literal, Mapping, Sequence

import numpy as np

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    DagVerificationResult,
    EffectiveRankDiagnostics,
    ExperimentManifest,
    ExperimentRegistry,
    FeatureRegistry,
    FeatureSpec,
    HansenSpaResult,
    HoldoutBarrierBreachError,
    ManifestValidationError,
    ModelConfidenceSetResult,
    ReproducibleDecision,
    brier_score,
    causal_replay_and_truncation_test,
    compute_effective_rank_diagnostics,
    compute_report_sha256,
    generate_cpcv_diagnostic_splits,
    generate_nested_walkforward_splits,
    hansen_spa_test,
    log_loss,
    model_confidence_set,
    murphy_brier_decomposition,
    newey_west_se,
    pbo_cscv,
    propose_reproducible_decision,
    prospective_power_and_mde,
    romano_wolf_stepdown_pvals,
    sanitize_strict_json,
    selective_prediction_metrics,
    synchronized_circular_shift_null,
    verify_feature_dag,
    whole_date_stationary_bootstrap,
)

from directional_swing.dataset_loader import (
    ALL_DR3_UNIVERSES,
    LoadedEmpiricalDataset,
    default_oracle_data_root,
    load_pit_empirical_dataset,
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
from directional_swing.pipeline import DirectionalAssetSeries, PipelineResolution

COMPONENT_KEYS_CAMEL: tuple[str, ...] = (
    "trendMomentumZ",
    "stretchReversionZ",
    "relativeStrengthZ",
    "volumeParticipationZ",
    "bimonetaryBasisPenaltyZ",
)

COMPONENT_KEYS_SNAKE: tuple[str, ...] = (
    "trend_momentum_z",
    "stretch_reversion_z",
    "relative_strength_z",
    "volume_participation_z",
    "bimonetary_basis_penalty_z",
)


@dataclass(frozen=True)
class LoadedDr3Preregistration:
    """Verified DR-3 empirical preregistration manifest + envelope metadata."""

    manifest: ExperimentManifest
    manifest_sha256: str
    envelope_sha256: str
    owner_engine: Literal["DR-3"]
    horizons: tuple[int, ...]
    universe_partitions: tuple[DirectionalUniverse, ...]
    hyperparameter_space_spec: Mapping[str, Any]
    minimum_relevant_effect: Mapping[str, Any]
    nominal_alpha: float
    target_power: float
    data_snapshot_version: str
    code_git_commit_sha: str
    envelope_dict: Mapping[str, Any]


def _reject_json_nan_constant(val: str) -> Any:
    raise ManifestValidationError(f"Forbidden non-finite JSON token in manifest/report: {val!r}")


def load_dr3_empirical_manifest(manifest_path: Path) -> LoadedDr3Preregistration:
    """Load and cryptographically verify ``dr3_empirical_v1_manifest.json``."""
    path = Path(manifest_path)
    if not path.is_file():
        raise FileNotFoundError(f"Preregistered manifest not found: {path}")

    raw_obj = json.loads(path.read_text(encoding="utf-8"), parse_constant=_reject_json_nan_constant)
    if not isinstance(raw_obj, Mapping):
        raise ManifestValidationError("Manifest file must contain a JSON object")

    env_copy = dict(raw_obj)
    declared_env_sha = env_copy.pop("envelope_sha256", None)
    computed_env_sha = compute_report_sha256(env_copy)
    if declared_env_sha is not None:
        if not isinstance(declared_env_sha, str) or declared_env_sha != computed_env_sha:
            raise ManifestValidationError(
                f"MANIFEST_SHA256_MISMATCH (envelope): declared={declared_env_sha!r} != computed={computed_env_sha!r}"
            )

    owner = env_copy.get("owner_engine")
    if owner != "DR-3":
        raise ManifestValidationError(f"Manifest owner_engine must be 'DR-3', got {owner!r}")

    core_dict: dict[str, Any] = {k: env_copy[k] for k in REQUIRED_MANIFEST_FIELDS if k in env_copy}
    if "manifest_sha256" in env_copy:
        core_dict["manifest_sha256"] = env_copy["manifest_sha256"]

    manifest_obj = ExperimentManifest.from_dict(core_dict)
    manifest_sha = manifest_obj.canonical_sha256()

    raw_horizons = env_copy.get("horizon_bars_family", list(VALID_HORIZONS))
    if not isinstance(raw_horizons, (list, tuple)) or len(raw_horizons) == 0:
        raise ManifestValidationError("horizon_bars_family must be a non-empty list of DR-3 horizons")
    horizons = tuple(int(h) for h in raw_horizons)
    for h in horizons:
        if h not in VALID_HORIZONS:
            raise ManifestValidationError(f"Unsupported DR-3 horizon in manifest: {h!r}")

    raw_unis = env_copy.get("universe_partitions", list(ALL_DR3_UNIVERSES))
    if not isinstance(raw_unis, (list, tuple)) or len(raw_unis) == 0:
        raise ManifestValidationError("universe_partitions must be a non-empty list of DR-3 universes")
    unis: list[DirectionalUniverse] = []
    for u in raw_unis:
        u_str = str(u)
        if u_str not in ALL_DR3_UNIVERSES:
            raise ManifestValidationError(f"Unsupported DR-3 universe in manifest: {u_str!r}")
        unis.append(u_str)  # type: ignore[arg-type]

    hp_spec = env_copy.get("hyperparameter_space_spec")
    if not isinstance(hp_spec, Mapping):
        raise ManifestValidationError("hyperparameter_space_spec must be a mapping")
    if int(hp_spec.get("search_budget_trials", 0)) != 1:
        raise ManifestValidationError(
            "Confirmatory DR-3 preregistration requires search_budget_trials == 1 (zero hyperparameter tuning)"
        )

    mre_spec = env_copy.get("minimum_relevant_effect")
    if not isinstance(mre_spec, Mapping):
        raise ManifestValidationError("minimum_relevant_effect must be a mapping")

    nominal_alpha = float(env_copy.get("nominal_alpha", manifest_obj.decision_thresholds.get("alpha", 0.05)))
    target_power = float(env_copy.get("target_power", manifest_obj.decision_thresholds.get("target_power", 0.80)))
    snap_ver = str(env_copy.get("data_snapshot_version", "")).strip()
    git_sha = str(env_copy.get("code_git_commit_sha", "")).strip()
    if not snap_ver or not git_sha:
        raise ManifestValidationError("data_snapshot_version and code_git_commit_sha must be non-empty")

    return LoadedDr3Preregistration(
        manifest=manifest_obj,
        manifest_sha256=manifest_sha,
        envelope_sha256=computed_env_sha,
        owner_engine="DR-3",
        horizons=horizons,
        universe_partitions=tuple(unis),
        hyperparameter_space_spec=dict(hp_spec),
        minimum_relevant_effect=dict(mre_spec),
        nominal_alpha=nominal_alpha,
        target_power=target_power,
        data_snapshot_version=snap_ver,
        code_git_commit_sha=git_sha,
        envelope_dict=dict(raw_obj),
    )


def _verify_dr3_empirical_dag() -> DagVerificationResult:
    reg = FeatureRegistry.canonical_qot_registry()
    reg.register(FeatureSpec("trend_momentum_z", "1.0.0", "F1_PRICE_TREND", ("f1_ema_slope_20", "f4a_parkinson_rv20"), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("stretch_reversion_z", "1.0.0", "F1_PRICE_TREND", ("f1_close_return_20d", "f4a_parkinson_rv20"), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("relative_strength_z", "1.0.0", "F6_CROSS_SECTIONAL_CONTEXT", ("f1_close_return_20d", "f4a_parkinson_rv20"), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("volume_participation_z", "1.0.0", "F2_VOLUME_PARTICIPATION", ("f2_bucket_rvol_z",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("bimonetary_basis_penalty_z", "1.0.0", "F6_CROSS_SECTIONAL_CONTEXT", ("f6_ccl_loo_log_basis_bps",), "EXPERIMENT_ONLY", False))
    reg.register(
        FeatureSpec(
            "dm_swing_directional_dr3",
            "1.0.0",
            "DOWNSTREAM_MODEL",
            COMPONENT_KEYS_SNAKE,
            "EXPERIMENT_ONLY",
            False,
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
            if row.get("benchmarkClose") is not None:
                row["benchmarkClose"] = float(row["benchmarkClose"]) * 1.85
        out.append(row)
    return out


def _select_representative_truncation_assets(
    dataset: LoadedEmpiricalDataset,
) -> list[tuple[DirectionalUniverse, DirectionalAssetSeries, bool]]:
    """Select SPY + top active US_FULL + active ADR_DUAL + >=1 delisted symbol."""
    selected: list[tuple[DirectionalUniverse, DirectionalAssetSeries, bool]] = []
    seen: set[str] = set()

    by_sym: dict[str, tuple[DirectionalUniverse, DirectionalAssetSeries]] = {}
    for uni, assets in dataset.assets_by_universe.items():
        for a in assets:
            by_sym[a.symbol] = (uni, a)

    priority = ("SPY", "AAPL", "NVDA", "MSFT", "META", "PLTR", "MELI", "GGAL", "TWTR", "SIVB", "ATVI")
    for sym in priority:
        if sym in by_sym and len(by_sym[sym][1].bars) >= 40:
            uni, asset = by_sym[sym]
            is_del = dataset.symbol_metadata[sym].is_delisted
            selected.append((uni, asset, is_del))
            seen.add(sym)

    # Ensure at least one active per available universe and at least one delisted if present in dataset
    for uni in dataset.audit_summary.universes_available:
        u_key: DirectionalUniverse = uni  # type: ignore[assignment]
        if not any(u == u_key and not d for u, _, d in selected):
            for a in dataset.assets_by_universe.get(u_key, ()):
                if a.symbol not in seen and len(a.bars) >= 40 and not dataset.symbol_metadata[a.symbol].is_delisted:
                    selected.append((u_key, a, False))
                    seen.add(a.symbol)
                    break

    if not any(d for _, _, d in selected):
        for sym in dataset.audit_summary.delisted_symbols:
            if sym in by_sym and sym not in seen and len(by_sym[sym][1].bars) >= 40:
                uni, asset = by_sym[sym]
                selected.append((uni, asset, True))
                seen.add(sym)
                break

    if not selected:
        for uni, assets in dataset.assets_by_universe.items():
            for a in assets[:3]:
                if len(a.bars) >= 35:
                    selected.append((uni, a, dataset.symbol_metadata[a.symbol].is_delisted))
    return selected


def _map_decision_to_resolution(verdict: str) -> PipelineResolution:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PROMOTE_TO_PAPER"
    if verdict in ("BLOCKED_UNDERPOWERED", "INCONCLUSIVE"):
        return "INSUFFICIENT_EVIDENCE"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "KEEP_BASELINE"
    return "BLOCKED_GOVERNANCE"


def _map_decision_to_trial_status(
    verdict: str,
) -> Literal["PASSED", "FAILED", "INCONCLUSIVE", "BLOCKED"]:
    if verdict == "IMPLEMENT_CANDIDATE":
        return "PASSED"
    if verdict in ("REJECT", "CONTEXT_ONLY"):
        return "FAILED"
    if verdict == "INCONCLUSIVE":
        return "INCONCLUSIVE"
    return "BLOCKED"


def _build_cell_manifest(
    base: ExperimentManifest,
    *,
    universe: str,
    horizon_bars: int,
) -> ExperimentManifest:
    return ExperimentManifest(
        experiment_id=f"{base.experiment_id}:{universe.lower()}:h{horizon_bars}",
        version=base.version,
        created_at_utc=base.created_at_utc,
        author=base.author,
        hypothesis=base.hypothesis,
        phase=base.phase,
        universe_id=universe,
        universe_selection_mode=base.universe_selection_mode,
        feature_ids=base.feature_ids,
        target_definition=base.target_definition,
        horizon_bars=horizon_bars,
        train_window=base.train_window,
        validation_window=base.validation_window,
        sealed_holdout=base.sealed_holdout,
        split_scheme=base.split_scheme,
        primary_metric=base.primary_metric,
        secondary_metrics=base.secondary_metrics,
        multiple_testing_control=base.multiple_testing_control,
        decision_thresholds=dict(base.decision_thresholds),
        random_seed=base.random_seed,
    )


def _format_effective_rank(diag: EffectiveRankDiagnostics) -> dict[str, Any]:
    return {
        "sample_size_t": diag.sample_size_t,
        "feature_count_f": diag.feature_count_f,
        "status": diag.status,
        "n_eff_participation_ratio": diag.n_eff_participation_ratio,
        "n_entropy_effective_rank": diag.n_entropy_effective_rank,
        "max_off_diag_abs_corr": diag.max_off_diag_abs_corr,
        "ledoit_wolf_shrinkage_alpha": diag.ledoit_wolf_shrinkage_alpha,
        "higham_projected": diag.higham_projected,
        "eigenvalues": list(diag.eigenvalues),
        "warnings": list(diag.warnings),
        "reason_codes": list(diag.reason_codes),
    }


def _safe_spa(
    series_2d: np.ndarray,
    *,
    n_boot: int,
    horizon_floor: int,
    seed: int,
) -> dict[str, Any]:
    t_n, k_n = series_2d.shape
    if t_n < 4 or k_n < 1 or not np.all(np.isfinite(series_2d)):
        return {
            "evaluated": False,
            "t_stat": 0.0,
            "p_consistent": 1.0,
            "p_lower": 1.0,
            "p_upper": 1.0,
            "best_model_idx": 0,
            "reason": "INSUFFICIENT_LENGTH_OR_NON_FINITE",
        }

    has_var = False
    for col_i in range(k_n):
        nw = newey_west_se(series_2d[:, col_i])
        if math.isfinite(nw.long_run_variance) and nw.long_run_variance > 1e-18:
            has_var = True
            break

    if not has_var:
        return {
            "evaluated": False,
            "t_stat": 0.0,
            "p_consistent": 1.0,
            "p_lower": 1.0,
            "p_upper": 1.0,
            "best_model_idx": 0,
            "reason": "DEGENERATE_ZERO_VARIANCE",
        }

    res: HansenSpaResult = hansen_spa_test(
        series_2d,
        n_boot=n_boot,
        horizon_floor=horizon_floor,
        seed=seed,
        center_mode="consistent",
    )
    return {
        "evaluated": True,
        "t_stat": res.t_stat,
        "p_consistent": res.p_consistent,
        "p_lower": res.p_lower,
        "p_upper": res.p_upper,
        "best_model_idx": res.best_model_idx,
        "effective_block_len": res.effective_block_len,
        "n_boot": res.n_boot,
    }


def _bootstrap_ci_95(
    daily_series: np.ndarray,
    boot_indices: np.ndarray,
) -> tuple[float, float, float]:
    """Compute whole-date stationary bootstrap SE and 95% percentile CI."""
    boot_means = np.mean(daily_series[boot_indices], axis=1)
    se_boot = float(np.std(boot_means, ddof=1)) if boot_means.size >= 2 else 0.0
    q_lo, q_hi = np.quantile(boot_means, [0.025, 0.975])
    return se_boot, float(q_lo), float(q_hi)


def _unavailable_cell_payload(
    *,
    universe: DirectionalUniverse,
    horizon_bars: int,
    cost_bps: float,
    mre_bps: float,
    cell_manifest: ExperimentManifest,
) -> dict[str, Any]:
    return {
        "universe": universe,
        "horizon_bars": horizon_bars,
        "candidate_model_id": f"dr3_swing_core_v1_h{horizon_bars}",
        "status": "DATA_UNAVAILABLE",
        "round_trip_cost_bps": cost_bps,
        "mre_net_bps": mre_bps,
        "resolution": "INSUFFICIENT_EVIDENCE",
        "decision": "INCONCLUSIVE",
        "implement_authorized": False,
        "decision_reasons": [
            "DATA_UNAVAILABLE_ON_LOCAL_DISK",
            "ZERO_SYNTHETIC_FABRICATION_POLICY",
        ],
        "decision_sha256": compute_report_sha256(
            {
                "experiment_id": cell_manifest.experiment_id,
                "universe": universe,
                "horizon_bars": horizon_bars,
                "status": "DATA_UNAVAILABLE",
                "resolution": "INSUFFICIENT_EVIDENCE",
            }
        ),
        "n_symbols": 0,
        "n_folds": 0,
        "n_oos_observations": 0,
        "n_oos_dates": 0,
        "zero_label_overlap": True,
    }


def _render_markdown_report(report: Mapping[str, Any]) -> str:
    audit = report["dataset_audit"]
    trunc = report["causal_truncation_audit"]
    joint = report["joint_multiplicity"]
    global_dec = report["global_decision"]

    lines: list[str] = [
        "# Informe Ejecutivo F3-3 — Validación Empírica Confirmatoria Prerregistrada de DR-3",
        "",
        "## 1. Identidad del Experimento, Sellos Criptográficos y Veredicto Global",
        "",
        f"- **Experiment ID:** `{report['experiment_id']}`",
        f"- **Owner Engine:** `{report['owner_engine']}`",
        f"- **Phase:** `{report['phase']}` (`used_sealed_holdout = {report['used_sealed_holdout']}`)",
        f"- **Manifest SHA-256 (20-field DR-7):** `{report['manifest_sha256']}`",
        f"- **Preregistration Envelope SHA-256:** `{report['envelope_sha256']}`",
        f"- **Data Snapshot SHA-256:** `{audit['data_snapshot_sha256']}`",
        f"- **Code Git Commit SHA:** `{report['code_git_commit_sha']}`",
        f"- **Report SHA-256 (`allow_nan=False`):** `{report['report_sha256']}`",
        f"- **Veredicto Reproducible Global:** **`{global_dec['decision']}`** → **`{global_dec['resolution']}`** (`implement_authorized = {global_dec['implement_authorized']}`)",
        f"- **Causales del Veredicto Global:** `{', '.join(global_dec['reasons'])}`",
        "",
        "## 2. Auditoría PIT de Datos Reales y Barrera de Holdout Sellado",
        "",
        f"- **Modo de selección de universo:** `{audit['selection_mode']}`",
        f"- **Archivos locales inventariados:** `{audit['inventoried_files_count']}`",
        f"- **Símbolos reales cargados:** `{audit['symbols_loaded']}` (`delisted_count = {audit['delisted_count']}`: `{', '.join(audit['delisted_symbols'])}`)",
        f"- **Benchmark causal:** `{audit['benchmark_symbol']}` (`present = {audit['benchmark_present']}`, `{audit['benchmark_bars_loaded']}` sesiones)",
        f"- **Rango efectivo `CONFIRMATORY` (`train + val`):** `{audit['date_min']} .. {audit['date_max']}`",
        f"- **Holdout sellado intacto:** `{report['sealed_holdout'][0]} .. {report['sealed_holdout'][1]}` (`holdout_rows_excluded = {audit['holdout_rows_excluded']}`, **0 barras leídas en métricas/inferencia**)",
        f"- **Filas totales / admitidas / en cuarentena:** `{audit['rows_total']}` / `{audit['rows_admitted']}` / `{audit['rows_quarantined']}` (`{json.dumps(audit['quarantine_reason_counts'], sort_keys=True)}`)",
        f"- **Universos disponibles en disco:** `{', '.join(audit['universes_available'])}`",
        f"- **Universos sin datos en disco (0 fabricación sintética):** `{', '.join(audit['universes_unavailable']) or 'Ninguno'}`",
        f"- **Invariantes PIT + DAG Kahn + Truncamiento Causal:** `pit_valid = {report['pit_valid']}`, `dag_valid = {report['dag_valid']}`, `truncation_passed = {trunc['all_passed']}` (`max_abs_diff = {trunc['max_abs_diff']:.1f}`, `symbols_checked = {len(trunc['symbols_checked'])}` incluyendo deslistados)",
        "",
        "## 3. Tabla Empírica Principal por Universo y Horizonte (`H ∈ {2, 5, 10, 15}`)",
        "",
        "| Universo | H | Estado | Costo (bps) | Cobertura | Edge Cond. (bps) | Utilidad Total Neta (bps) | Drift Base Neta (bps) | NW t-stat | p_RW (vs 0) | p_RW (vs Drift) | p_SPA_c (vs 0) | p_CircShift | Power@MRE | Veredicto |",
        "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ]

    for cell in report["cells"]:
        uni = cell["universe"]
        h = cell["horizon_bars"]
        if cell["status"] != "EVALUATED":
            lines.append(
                f"| `{uni}` | {h} | `{cell['status']}` | {cell['round_trip_cost_bps']:.1f} | — | — | — | — | — | — | — | — | — | — | `{cell['resolution']}` |"
            )
            continue

        sel = cell["selective_prediction"]
        inf = cell["inference"]
        pwr = cell["prospective_power"]
        cond_s = "—" if sel["conditional_net_edge_bps"] is None else f"{sel['conditional_net_edge_bps']:.2f}"
        nw_t = inf["newey_west_net_vs_zero"]["t_stat"]
        nw_s = "—" if nw_t is None else f"{nw_t:.2f}"
        lines.append(
            f"| `{uni}` | {h} | `EVALUATED` | {cell['round_trip_cost_bps']:.1f} "
            f"| {sel['coverage']:.3f} | {cond_s} | {sel['total_utility_bps']:.2f} "
            f"| {cell['baselines']['causal_drift']['mean_daily_net_utility_bps']:.2f} "
            f"| {nw_s} | {inf['p_romano_wolf_vs_zero']:.4f} | {inf['p_romano_wolf_vs_drift']:.4f} "
            f"| {inf['spa_vs_zero']['p_consistent']:.4f} | {inf['circular_shift_p_value']:.4f} "
            f"| {pwr['power_at_mre']:.3f} | `{cell['decision']}` (`{cell['resolution']}`) |"
        )

    lines.extend(
        [
            "",
            "## 4. Scoring Estrictamente Propio, Descomposición Exacta de Murphy, MCS (95 %) y AURC",
            "",
            "| Universo | H | LogLoss DR-3 | LogLoss Base0 | LogLoss Drift | Brier DR-3 | Brier Base0 | Brier Drift | Murphy Rel | Murphy Res | Murphy Unc | Residual Murphy | AURC | E-AURC | MCS 95 % (Brier) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
    )

    for cell in report["cells"]:
        if cell["status"] != "EVALUATED":
            continue
        ps = cell["proper_scoring"]
        mp = ps["murphy_decomposition"]
        sel = cell["selective_prediction"]
        mcs_b = ", ".join(cell["mcs_95"]["brier_loss"]["included_names"])
        lines.append(
            f"| `{cell['universe']}` | {cell['horizon_bars']} "
            f"| {ps['candidate_log_loss']:.5f} | {ps['zero_baseline_log_loss']:.5f} | {ps['drift_baseline_log_loss']:.5f} "
            f"| {ps['candidate_brier']:.5f} | {ps['zero_baseline_brier']:.5f} | {ps['drift_baseline_brier']:.5f} "
            f"| {mp['reliability']:.5f} | {mp['resolution']:.5f} | {mp['uncertainty']:.5f} "
            f"| {mp['identity_residual']:.2e} | {sel['aurc']:.5f} | {sel['e_aurc']:.5f} | `{mcs_b}` |"
        )

    lines.extend(
        [
            "",
            "## 5. Control Conjunto de Multiplicidad (Familia Simultánea de Horizontes y Universos)",
            "",
            f"- **Hipótesis evaluadas simultáneamente (`M`):** `{joint['n_hypotheses']}` (`{', '.join(joint['hypothesis_names'])}`)",
            f"- **Fechas OOS sincronizadas comunes (`T_oos`):** `{joint['n_common_oos_dates']}` (`B = {joint['n_boot']}`, `horizon_floor = {joint['horizon_floor']}`, `seed = {joint['seed']}`)",
            f"- **Hansen SPA Conjunto vs. Zero-Signal (Net Edge):** `SPA_l = {joint['spa_joint_net_vs_zero']['p_lower']:.4f}`, `SPA_c = {joint['spa_joint_net_vs_zero']['p_consistent']:.4f}`, `SPA_u = {joint['spa_joint_net_vs_zero']['p_upper']:.4f}`",
            f"- **Hansen SPA Conjunto vs. Unconditional Drift (Net Edge):** `SPA_l = {joint['spa_joint_net_vs_drift']['p_lower']:.4f}`, `SPA_c = {joint['spa_joint_net_vs_drift']['p_consistent']:.4f}`, `SPA_u = {joint['spa_joint_net_vs_drift']['p_upper']:.4f}`",
            f"- **Hansen SPA Conjunto vs. Zero-Signal (Brier Diff):** `SPA_l = {joint['spa_joint_brier_vs_zero']['p_lower']:.4f}`, `SPA_c = {joint['spa_joint_brier_vs_zero']['p_consistent']:.4f}`, `SPA_u = {joint['spa_joint_brier_vs_zero']['p_upper']:.4f}`",
            f"- **MCS Conjunto 95 % (Utilidad Neta Diaria Normalizada):** `{', '.join(joint['mcs_95_joint_daily_net']['included_names'])}`",
            "",
            "## 6. Redundancia Espectral de Componentes (`N_eff`) y Diagnósticos Auxiliares CPCV / PBO",
            "",
            "| Universo | Componentes Observados | Muestra `T` | `N_eff` (Participation Ratio) | `N_entropy` (Roy-Vetterli) | Max `|ρ_ij|` Off-Diag | Shrinkage LW α | CPCV Splits (`EXPERIMENT_ONLY`) | PBO CSCV (`EXPERIMENT_ONLY`) |",
            "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )

    for uni_name, u_diag in report["universe_diagnostics"].items():
        if u_diag["status"] != "EVALUATED":
            lines.append(f"| `{uni_name}` | `DATA_UNAVAILABLE` | 0 | — | — | — | — | — | — |")
            continue
        er = u_diag["component_effective_rank_observed_4"]
        cpcv = u_diag["cpcv_diagnostic"]
        pbo = u_diag["pbo_cscv_diagnostic"]
        neff_s = "—" if er["n_eff_participation_ratio"] is None else f"{er['n_eff_participation_ratio']:.3f}"
        nent_s = "—" if er["n_entropy_effective_rank"] is None else f"{er['n_entropy_effective_rank']:.3f}"
        mcorr_s = "—" if er["max_off_diag_abs_corr"] is None else f"{er['max_off_diag_abs_corr']:.3f}"
        lw_s = "—" if er["ledoit_wolf_shrinkage_alpha"] is None else f"{er['ledoit_wolf_shrinkage_alpha']:.4f}"
        pbo_s = "—" if pbo["pbo"] is None else f"{pbo['pbo']:.3f}"
        lines.append(
            f"| `{uni_name}` | `{er['feature_count_f']} / 5` (`basis_z` no obs.) | {er['sample_size_t']} "
            f"| {neff_s} | {nent_s} | {mcorr_s} | {lw_s} | {cpcv['n_splits']} | {pbo_s} |"
        )

    lines.extend(
        [
            "",
            "## 7. Gobernanza Científica y Declaración de Honestidad",
            "",
            "- **Cero *p-hacking* / cero re-ajuste post-hoc:** Pesos, escalas (`edge_scale_factor = 0.25`), multiplicadores de barrera (`1.5x`) y fricciones (`5 / 15 / 35 bps`) permanecieron congelados en su estado exacto de F3-1.",
            "- **Gobernanza Nivel 3 intacta:** `regimeTag = 'EXPERIMENT_ONLY'`, `executionAuthorized = False`, `validationStage = 'UNVALIDATED_CORE'`.",
            "- **Holdout sellado preservado:** El período `2026-05-28 .. 2026-11-24` (`126` ruedas) no fue consumido (`is_holdout_consumed = False`).",
            "",
        ]
    )
    return "\n".join(lines)


def run_empirical_validation(
    *,
    manifest_path: Path,
    report_dir: Path,
    data_root: Path | None = None,
    registry_path: Path | str = ":memory:",
    symbols_filter: Sequence[str] | None = None,
    verify_snapshot_sha: bool | None = None,
    allow_small_sample_test_splits: bool = False,
    authorize_final_holdout: bool = False,
    n_boot_override: int | None = None,
) -> dict[str, Any]:
    """Execute the full confirmatory DR-3 empirical validation and write JSON + Markdown reports."""
    prereg = load_dr3_empirical_manifest(manifest_path)
    manifest = prereg.manifest

    allow_holdout = bool(authorize_final_holdout) and manifest.phase == "HOLD_OUT_EVALUATION"
    if manifest.phase == "CONFIRMATORY" and authorize_final_holdout:
        raise HoldoutBarrierBreachError(
            "Cannot authorize final holdout while manifest.phase == 'CONFIRMATORY'"
        )
    if manifest.phase == "HOLD_OUT_EVALUATION" and not authorize_final_holdout:
        raise HoldoutBarrierBreachError(
            "HOLD_OUT_EVALUATION manifest requires explicit authorize_final_holdout=True"
        )

    eff_data_root = (data_root if data_root is not None else default_oracle_data_root()).resolve()
    dataset = load_pit_empirical_dataset(
        data_root=eff_data_root,
        phase=manifest.phase,
        sealed_holdout_start=manifest.sealed_holdout[0],
        allow_holdout=allow_holdout,
        symbols_filter=symbols_filter,
        universes_requested=prereg.universe_partitions,
    )

    check_sha = (
        (data_root is None and symbols_filter is None)
        if verify_snapshot_sha is None
        else bool(verify_snapshot_sha)
    )
    if check_sha and dataset.audit_summary.data_snapshot_sha256 != prereg.data_snapshot_version:
        raise ManifestValidationError(
            f"DATA_SNAPSHOT_SHA256_MISMATCH: disk={dataset.audit_summary.data_snapshot_sha256!r} "
            f"!= manifest={prereg.data_snapshot_version!r}"
        )

    dag_report = _verify_dr3_empirical_dag()
    all_pit_valid = all(r.valid for r in dataset.pit_reports_by_symbol.values())

    hp = prereg.hyperparameter_space_spec
    costs_map: Mapping[str, Any] = hp.get("round_trip_cost_bps", {})
    edge_scale = float(hp.get("edge_scale_factor", 0.25))
    deg_cost_mult = float(hp.get("degraded_cost_multiplier", 1.5))
    entry_mode: DirectionalEntryMode = str(hp.get("entry_mode", "CLOSE_TO_CLOSE"))  # type: ignore[assignment]
    enable_tb = bool(hp.get("enable_triple_barrier", True))
    up_mult = float(hp.get("upper_barrier_mult", 1.5))
    dn_mult = float(hp.get("lower_barrier_mult", 1.5))
    embargo_min = int(hp.get("embargo_bars_min", max(prereg.horizons)))

    wf_train_cfg = int(hp.get("walkforward_train_sessions", 504))
    wf_cal_cfg = int(hp.get("walkforward_cal_sessions", 126))
    wf_test_cfg = int(hp.get("walkforward_test_sessions", 126))
    wf_step_cfg = int(hp.get("walkforward_step_sessions", 126))

    n_boot = (
        int(n_boot_override)
        if n_boot_override is not None
        else int(manifest.decision_thresholds.get("n_bootstrap", 2000))
    )
    seed = int(manifest.random_seed)
    alpha = prereg.nominal_alpha
    target_power = prereg.target_power
    min_power_gate = float(manifest.decision_thresholds.get("min_power_gate", 0.60))
    min_wf_ratio = float(manifest.decision_thresholds.get("min_oos_positive_fold_ratio", 0.60))
    min_brier_diff = float(manifest.decision_thresholds.get("min_brier_diff", 0.0005))
    min_ll_diff = float(manifest.decision_thresholds.get("min_log_loss_diff", 0.001))

    mre_by_h_raw = prereg.minimum_relevant_effect.get("net_total_utility_bps_by_horizon", {})
    mre_by_h: dict[int, float] = {
        int(h): float(mre_by_h_raw.get(str(h), manifest.decision_thresholds.get(f"mre_net_bps_h{h}", 1.5 * h)))
        for h in prereg.horizons
    }

    # 1. Causal replay & truncation audit on representative real symbols
    trunc_candidates = _select_representative_truncation_assets(dataset)
    trunc_details: dict[str, dict[str, Any]] = {}
    max_trunc_diff = 0.0
    all_trunc_ok = True

    for uni_t, asset_t, is_delisted_t in trunc_candidates:
        bars_t = asset_t.bars
        n_b = len(bars_t)
        cuts = sorted(
            {
                min(max(1, 20), n_b - 1),
                min(max(1, 31), n_b - 1),
                min(max(1, n_b // 3), n_b - 1),
                min(max(1, n_b // 2), n_b - 1),
                min(max(1, n_b - max(prereg.horizons) - 1), n_b - 1),
            }
        )
        cost_t = float(costs_map.get(uni_t, 5.0))

        def _score_fn(
            prefix_bars: Sequence[Mapping[str, Any]],
            _sym: str = asset_t.symbol,
            _uni: DirectionalUniverse = uni_t,
            _cost: float = cost_t,
        ) -> np.ndarray:
            sigs = evaluate_swing_directional_series(
                prefix_bars,
                symbol=_sym,
                universe=_uni,
                horizon_bars=5,
                round_trip_cost_bps=_cost,
                edge_scale_factor=edge_scale,
                degraded_cost_multiplier=deg_cost_mult,
            )
            return np.asarray([s.raw_composite_score for s in sigs], dtype=np.float64)

        t_res = causal_replay_and_truncation_test(
            _score_fn,
            bars_t,
            cuts,
            tol=0.0,
            perturb_future_fn=_perturb_future_bars,
        )
        max_trunc_diff = max(max_trunc_diff, t_res.max_abs_diff)
        all_trunc_ok = all_trunc_ok and t_res.passed and t_res.nan_mask_identical
        trunc_details[asset_t.symbol] = {
            "universe": uni_t,
            "is_delisted": is_delisted_t,
            "bars_checked": n_b,
            "passed": t_res.passed,
            "nan_mask_identical": t_res.nan_mask_identical,
            "max_abs_diff": t_res.max_abs_diff,
            "cuts_tested": cuts,
        }

    # 2. Evaluate all available universes across H in {2, 5, 10, 15}
    raw_cells: list[dict[str, Any]] = []
    universe_diagnostics: dict[str, dict[str, Any]] = {}
    daily_series_store: dict[str, dict[str, Any]] = {}

    n_joint_hypotheses = max(
        1, len(dataset.audit_summary.universes_available) * len(prereg.horizons)
    )

    for uni in prereg.universe_partitions:
        cost_bps = float(costs_map.get(uni, 5.0))
        assets = dataset.assets_by_universe.get(uni, ())
        if len(assets) == 0:
            universe_diagnostics[uni] = {"status": "DATA_UNAVAILABLE"}
            for h in prereg.horizons:
                c_man = _build_cell_manifest(manifest, universe=uni, horizon_bars=h)
                raw_cells.append(
                    _unavailable_cell_payload(
                        universe=uni,
                        horizon_bars=h,
                        cost_bps=cost_bps,
                        mre_bps=mre_by_h[h],
                        cell_manifest=c_man,
                    )
                )
            continue

        # Precompute horizon-invariant component matrix & per-horizon signals/labels per asset
        comp_rows_5: list[list[float]] = []
        comp_rows_4: list[list[float]] = []
        sigs_by_h_sym: dict[int, dict[str, tuple[SwingDirectionalSignalPy, ...]]] = {
            h: {} for h in prereg.horizons
        }
        lbls_by_h_sym: dict[int, dict[str, tuple[Any, ...]]] = {h: {} for h in prereg.horizons}

        for asset in assets:
            for h_idx, h in enumerate(prereg.horizons):
                sigs_h = evaluate_swing_directional_series(
                    asset.bars,
                    symbol=asset.symbol,
                    universe=uni,
                    horizon_bars=h,
                    round_trip_cost_bps=cost_bps,
                    edge_scale_factor=edge_scale,
                    degraded_cost_multiplier=deg_cost_mult,
                )
                sigs_by_h_sym[h][asset.symbol] = sigs_h
                lbls_by_h_sym[h][asset.symbol] = compute_causal_horizon_labels(
                    asset.bars,
                    h,
                    universe=uni,
                    entry_mode=entry_mode,
                    round_trip_cost_bps=cost_bps,
                    upper_barrier_mult=up_mult,
                    lower_barrier_mult=dn_mult,
                    enable_triple_barrier=enable_tb,
                )
                if h_idx == 0:
                    for b_i, s_obj in enumerate(sigs_h):
                        if b_i < 30:
                            continue
                        c_map = s_obj.components
                        r5 = [float(c_map[k]) for k in COMPONENT_KEYS_CAMEL]
                        comp_rows_5.append(r5)
                        r4 = r5[:4]
                        if all(math.isfinite(x) for x in r4):
                            comp_rows_4.append(r4)

        mat_5 = np.asarray(comp_rows_5, dtype=np.float64) if comp_rows_5 else np.empty((0, 5), dtype=np.float64)
        mat_4 = np.asarray(comp_rows_4, dtype=np.float64) if comp_rows_4 else np.empty((0, 4), dtype=np.float64)
        er_full_5 = compute_effective_rank_diagnostics(mat_5)
        er_obs_4 = compute_effective_rank_diagnostics(mat_4)

        uni_horizon_daily_norm_net: dict[int, dict[str, float]] = {}
        cpcv_diag_summary: dict[str, Any] = {}

        for h in prereg.horizons:
            panel_obs: list[dict[str, Any]] = []
            for asset in assets:
                b_dates = [str(b["trade_date"]) for b in asset.bars]
                sigs_h = sigs_by_h_sym[h][asset.symbol]
                lbls_h = lbls_by_h_sym[h][asset.symbol]
                for lbl in lbls_h:
                    if lbl.entry_index < 30:
                        continue
                    if not (math.isfinite(lbl.gross_log_return) and math.isfinite(lbl.gross_simple_return_bps)):
                        continue
                    panel_obs.append(
                        {
                            "symbol": asset.symbol,
                            "entry_index": lbl.entry_index,
                            "resolve_index": lbl.resolve_index,
                            "signal_date": b_dates[lbl.entry_index],
                            "resolve_date": b_dates[lbl.resolve_index],
                            "resolve_utc_sec": lbl.resolve_utc_sec,
                            "signal": sigs_h[lbl.entry_index],
                            "label": lbl,
                        }
                    )

            panel_obs.sort(key=lambda r: (r["signal_date"], r["symbol"]))
            signal_dates = [r["signal_date"] for r in panel_obs]
            resolve_dates = [r["resolve_date"] for r in panel_obs]
            unique_sig_dates = sorted(set(signal_dates))
            n_u_dates = len(unique_sig_dates)

            embargo_bars = max(embargo_min, h)
            tr_sz, va_sz, te_sz, st_sz = wf_train_cfg, wf_cal_cfg, wf_test_cfg, wf_step_cfg
            if allow_small_sample_test_splits and (tr_sz + va_sz + te_sz + 2 * embargo_bars >= n_u_dates):
                embargo_bars = h
                tr_sz = max(30, int(0.45 * n_u_dates))
                va_sz = max(10, int(0.15 * n_u_dates))
                te_sz = max(15, int(0.18 * n_u_dates))
                st_sz = te_sz

            folds = generate_nested_walkforward_splits(
                signal_dates,
                resolve_dates,
                train_size=tr_sz,
                val_size=va_sz,
                test_size=te_sz,
                step_size=st_sz,
                embargo_periods=embargo_bars,
                expanding=True,
            )
            if len(folds) == 0:
                raise ValueError(
                    f"0 walk-forward folds produced for ({uni}, H={h}) across {n_u_dates} signal dates"
                )

            # Verify strict 0 causal overlap across train -> cal -> test and disjoint test folds
            zero_overlap = True
            seen_test_obs: set[int] = set()
            for f in folds:
                if f.effective_embargo_periods < h:
                    zero_overlap = False
                tr_bound = f.val_start if f.val_start is not None else f.test_start
                for tr_i in f.train_indices:
                    if resolve_dates[tr_i] >= tr_bound:
                        zero_overlap = False
                        break
                if f.val_start is not None:
                    for va_i in f.val_indices:
                        if resolve_dates[va_i] >= f.test_start:
                            zero_overlap = False
                            break
                for te_i in f.test_indices:
                    if te_i in seen_test_obs:
                        zero_overlap = False
                        break
                    seen_test_obs.add(te_i)
            assert zero_overlap, f"Causal label overlap detected in ({uni}, H={h}) walk-forward splits!"

            if h == 5 or not cpcv_diag_summary:
                cpcv_res = generate_cpcv_diagnostic_splits(
                    signal_dates,
                    resolve_dates,
                    n_groups=6,
                    k_test_groups=2,
                    embargo_periods=h,
                )
                cpcv_split_means: list[float] = []
                for sp in cpcv_res.splits:
                    sp_vals = [
                        (
                            float(panel_obs[idx]["signal"].side) * panel_obs[idx]["label"].gross_simple_return_bps
                            - cost_bps
                            if panel_obs[idx]["signal"].side != 0
                            else 0.0
                        )
                        for idx in sp.test_indices
                    ]
                    if sp_vals:
                        cpcv_split_means.append(float(np.mean(sp_vals)))
                cpcv_diag_summary = {
                    "horizon_bars": h,
                    "n_groups": cpcv_res.n_groups,
                    "k_test_groups": cpcv_res.k_test_groups,
                    "n_splits": cpcv_res.n_splits,
                    "mean_net_edge_bps_across_splits": (
                        float(np.mean(cpcv_split_means)) if cpcv_split_means else 0.0
                    ),
                    "positive_split_fraction": (
                        float(sum(1 for m in cpcv_split_means if m > 0.0)) / float(len(cpcv_split_means))
                        if cpcv_split_means
                        else 0.0
                    ),
                    "is_chronological_simulation": False,
                    "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                    "regime_tag": cpcv_res.regime_tag,
                }

            # Evaluate Fold-0 train ex-ante daily cross-sectional sigma (strictly prospective)
            tr0_by_date_net: dict[str, list[float]] = {}
            tr0_by_date_gross: dict[str, list[float]] = {}
            for tr_i in folds[0].train_indices:
                rec0 = panel_obs[tr_i]
                sd0 = str(rec0["signal_date"])
                sig0: SwingDirectionalSignalPy = rec0["signal"]
                lbl0 = rec0["label"]
                nr0 = (
                    float(sig0.side) * lbl0.gross_simple_return_bps - cost_bps
                    if (sig0.status != "ABSTAIN" and sig0.side != 0)
                    else 0.0
                )
                tr0_by_date_net.setdefault(sd0, []).append(nr0)
                tr0_by_date_gross.setdefault(sd0, []).append(float(lbl0.gross_simple_return_bps))

            tr0_daily_net = [float(np.mean(v)) for v in tr0_by_date_net.values()]
            tr0_daily_gross = [float(np.mean(v)) for v in tr0_by_date_gross.values()]
            ex_ante_sigma = float(np.std(tr0_daily_net, ddof=1)) if len(tr0_daily_net) >= 2 else 0.0
            if not (math.isfinite(ex_ante_sigma) and ex_ante_sigma > 1e-6):
                ex_ante_sigma = (
                    max(1.0, 0.5 * float(np.std(tr0_daily_gross, ddof=1)))
                    if len(tr0_daily_gross) >= 2
                    else 50.0
                )

            # Evaluate chronological OOS folds against Zero-Signal & Train-Only Causal Drift baselines
            y_true_list: list[float] = []
            p_cand_list: list[float] = []
            p_drift_list: list[float] = []
            conf_list: list[float] = []
            abstain_list: list[bool] = []
            net_dr3_list: list[float] = []
            net_drift_list: list[float] = []

            date_net_dr3: dict[str, list[float]] = {}
            date_net_drift: dict[str, list[float]] = {}
            date_brier_dr3: dict[str, list[float]] = {}
            date_brier_zero: dict[str, list[float]] = {}
            date_brier_drift: dict[str, list[float]] = {}
            date_ll_dr3: dict[str, list[float]] = {}
            date_ll_zero: dict[str, list[float]] = {}
            date_ll_drift: dict[str, list[float]] = {}

            asset_date_sig: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}
            asset_date_ret: dict[str, dict[str, float]] = {a.symbol: {} for a in assets}
            fold_Summaries: list[dict[str, Any]] = []

            eps_ll = 1e-15
            for f in folds:
                if len(f.test_indices) == 0:
                    continue
                # Strictly causal train-only base rate & drift action
                tr_y = [1.0 if panel_obs[i]["label"].gross_log_return > 0.0 else 0.0 for i in f.train_indices]
                tr_gross = [float(panel_obs[i]["label"].gross_simple_return_bps) for i in f.train_indices]
                p_tr_drift = float(np.clip(np.mean(tr_y) if tr_y else 0.5, 1e-6, 1.0 - 1e-6))
                mu_tr_bps = float(np.mean(tr_gross)) if tr_gross else 0.0
                side_drift_f = 1.0 if mu_tr_bps > cost_bps else (-1.0 if mu_tr_bps < -cost_bps else 0.0)

                f_date_nets: dict[str, list[float]] = {}
                for te_i in f.test_indices:
                    rec = panel_obs[te_i]
                    sd = str(rec["signal_date"])
                    sym = str(rec["symbol"])
                    sig_o: SwingDirectionalSignalPy = rec["signal"]
                    lbl_o = rec["label"]

                    y_bin = 1.0 if lbl_o.gross_log_return > 0.0 else 0.0
                    p_c = sig_o.probability_up if math.isfinite(sig_o.probability_up) else 0.5
                    p_c_clip = min(1.0 - eps_ll, max(eps_ll, p_c))
                    conf_c = sig_o.confidence01 if math.isfinite(sig_o.confidence01) else 0.0
                    is_abst = (sig_o.status == "ABSTAIN") or (sig_o.side == 0)

                    net_c = (
                        float(sig_o.side) * lbl_o.gross_simple_return_bps - cost_bps
                        if not is_abst
                        else 0.0
                    )
                    net_d = (
                        side_drift_f * lbl_o.gross_simple_return_bps - cost_bps
                        if side_drift_f != 0.0
                        else 0.0
                    )

                    bs_c = (p_c - y_bin) ** 2
                    bs_z = (0.5 - y_bin) ** 2
                    bs_d = (p_tr_drift - y_bin) ** 2

                    ll_c = -(y_bin * math.log(p_c_clip) + (1.0 - y_bin) * math.log(1.0 - p_c_clip))
                    ll_z = -math.log(0.5)
                    ll_d = -(y_bin * math.log(p_tr_drift) + (1.0 - y_bin) * math.log(1.0 - p_tr_drift))

                    y_true_list.append(y_bin)
                    p_cand_list.append(p_c)
                    p_drift_list.append(p_tr_drift)
                    conf_list.append(conf_c)
                    abstain_list.append(is_abst)
                    net_dr3_list.append(net_c)
                    net_drift_list.append(net_d)

                    f_date_nets.setdefault(sd, []).append(net_c)
                    date_net_dr3.setdefault(sd, []).append(net_c)
                    date_net_drift.setdefault(sd, []).append(net_d)
                    date_brier_dr3.setdefault(sd, []).append(bs_c)
                    date_brier_zero.setdefault(sd, []).append(bs_z)
                    date_brier_drift.setdefault(sd, []).append(bs_d)
                    date_ll_dr3.setdefault(sd, []).append(ll_c)
                    date_ll_zero.setdefault(sd, []).append(ll_z)
                    date_ll_drift.setdefault(sd, []).append(ll_d)

                    asset_date_sig[sym][sd] = 0.0 if is_abst else float(sig_o.side)
                    asset_date_ret[sym][sd] = float(lbl_o.gross_simple_return_bps)

                f_daily_means = [float(np.mean(v)) for v in f_date_nets.values()]
                f_mean = float(np.mean(f_daily_means)) if f_daily_means else 0.0
                fold_Summaries.append(
                    {
                        "fold_id": f.fold_id,
                        "train_window": [str(f.train_start), str(f.train_end)],
                        "cal_window": [str(f.val_start), str(f.val_end)] if f.val_start is not None else None,
                        "test_window": [str(f.test_start), str(f.test_end)],
                        "n_train": len(f.train_indices),
                        "n_purged_train": len(f.purged_train_indices),
                        "n_cal": len(f.val_indices),
                        "n_purged_cal": len(f.purged_val_indices),
                        "n_embargoed": len(f.embargoed_indices),
                        "n_test": len(f.test_indices),
                        "train_drift_prob_up": p_tr_drift,
                        "mean_daily_net_utility_bps": f_mean,
                    }
                )

            oos_pos_fold_ratio = (
                float(sum(1 for fs in fold_Summaries if fs["mean_daily_net_utility_bps"] > 0.0))
                / float(len(fold_Summaries))
                if fold_Summaries
                else 0.0
            )

            y_arr = np.asarray(y_true_list, dtype=np.float64)
            p_c_arr = np.asarray(p_cand_list, dtype=np.float64)
            p_z_arr = np.full_like(p_c_arr, 0.5)
            p_d_arr = np.asarray(p_drift_list, dtype=np.float64)
            conf_arr = np.asarray(conf_list, dtype=np.float64)
            abst_arr = np.asarray(abstain_list, dtype=bool)
            net_c_arr = np.asarray(net_dr3_list, dtype=np.float64)
            brier_loss_arr = (p_c_arr - y_arr) ** 2

            cand_ll = log_loss(y_arr, p_c_arr)
            zero_ll = log_loss(y_arr, p_z_arr)
            drift_ll = log_loss(y_arr, p_d_arr)
            cand_bs = brier_score(y_arr, p_c_arr)
            zero_bs = brier_score(y_arr, p_z_arr)
            drift_bs = brier_score(y_arr, p_d_arr)
            murphy = murphy_brier_decomposition(y_arr, p_c_arr, round_decimals=2)
            assert murphy.identity_residual <= 1e-12, (
                f"Murphy Brier identity residual {murphy.identity_residual} > 1e-12"
            )

            selective = selective_prediction_metrics(
                brier_loss_arr,
                conf_arr,
                utilities=net_c_arr,
                abstention_mask=abst_arr,
            )

            ordered_dates = sorted(date_net_dr3.keys())
            n_oos_dates = len(ordered_dates)
            d_net_c = np.asarray([float(np.mean(date_net_dr3[d])) for d in ordered_dates], dtype=np.float64)
            d_net_d = np.asarray([float(np.mean(date_net_drift[d])) for d in ordered_dates], dtype=np.float64)
            d_net_z = np.zeros_like(d_net_c)

            d_bs_c = np.asarray([float(np.mean(date_brier_dr3[d])) for d in ordered_dates], dtype=np.float64)
            d_bs_z = np.asarray([float(np.mean(date_brier_zero[d])) for d in ordered_dates], dtype=np.float64)
            d_bs_d = np.asarray([float(np.mean(date_brier_drift[d])) for d in ordered_dates], dtype=np.float64)

            d_ll_c = np.asarray([float(np.mean(date_ll_dr3[d])) for d in ordered_dates], dtype=np.float64)
            d_ll_z = np.asarray([float(np.mean(date_ll_zero[d])) for d in ordered_dates], dtype=np.float64)
            d_ll_d = np.asarray([float(np.mean(date_ll_drift[d])) for d in ordered_dates], dtype=np.float64)

            d_net_vs_zero = d_net_c - d_net_z
            d_net_vs_drift = d_net_c - d_net_d
            d_bs_vs_zero = d_bs_z - d_bs_c
            d_bs_vs_drift = d_bs_d - d_bs_c
            d_ll_vs_zero = d_ll_z - d_ll_c
            d_ll_vs_drift = d_ll_d - d_ll_c

            uni_horizon_daily_norm_net[h] = {
                d: float(val) / float(h) for d, val in zip(ordered_dates, d_net_c)
            }

            lag_h = max(h - 1, 1)
            nw_net_zero = newey_west_se(d_net_vs_zero, max_lag=lag_h)
            nw_net_drift = newey_west_se(d_net_vs_drift, max_lag=lag_h)
            nw_bs_zero = newey_west_se(d_bs_vs_zero, max_lag=lag_h)
            nw_bs_drift = newey_west_se(d_bs_vs_drift, max_lag=lag_h)
            nw_ll_zero = newey_west_se(d_ll_vs_zero, max_lag=lag_h)
            nw_ll_drift = newey_west_se(d_ll_vs_drift, max_lag=lag_h)

            nw_sharpe_ann = (
                (nw_net_zero.mean / math.sqrt(nw_net_zero.long_run_variance)) * math.sqrt(252.0 / float(h))
                if (math.isfinite(nw_net_zero.long_run_variance) and nw_net_zero.long_run_variance > 1e-24)
                else math.nan
            )

            boot_h = whole_date_stationary_bootstrap(
                n_oos_dates,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
            )
            se_b_net0, ci_lo_net0, ci_hi_net0 = _bootstrap_ci_95(d_net_vs_zero, boot_h.indices)
            se_b_netd, ci_lo_netd, ci_hi_netd = _bootstrap_ci_95(d_net_vs_drift, boot_h.indices)
            _, ci_lo_bs0, ci_hi_bs0 = _bootstrap_ci_95(d_bs_vs_zero, boot_h.indices)

            # Synchronized circular shift across all assets on whole OOS dates (min_shift = H, p >= 1/(B+1))
            aligned_sigs = {
                sym: np.asarray([asset_date_sig[sym].get(d, 0.0) for d in ordered_dates], dtype=np.float64)
                for sym in sorted(asset_date_sig.keys())
            }
            aligned_rets = {
                sym: np.asarray([asset_date_ret[sym].get(d, 0.0) for d in ordered_dates], dtype=np.float64)
                for sym in sorted(asset_date_ret.keys())
            }
            # Active observation mask per (date, asset) so non-traded dates (e.g. post-delisting) don't dilute denominator
            present_mask = np.column_stack(
                [
                    np.asarray([1.0 if d in asset_date_ret[sym] else 0.0 for d in ordered_dates], dtype=np.float64)
                    for sym in sorted(asset_date_ret.keys())
                ]
            )
            row_counts = np.maximum(1.0, np.sum(present_mask, axis=1))

            def _panel_net_edge_stat(
                sig_mat: np.ndarray,
                ret_mat: np.ndarray,
                _cost: float = cost_bps,
                _mask: np.ndarray = present_mask,
                _counts: np.ndarray = row_counts,
            ) -> float:
                eff_sig = sig_mat * _mask
                pnl = np.where(eff_sig != 0.0, eff_sig * ret_mat - _cost, 0.0)
                daily_means = np.sum(pnl, axis=1) / _counts
                return float(np.mean(daily_means))

            shift_res = synchronized_circular_shift_null(
                aligned_sigs,
                aligned_rets,
                _panel_net_edge_stat,
                n_shifts=n_boot,
                min_shift=h,
                seed=seed,
                alternative="greater",
            )
            assert shift_res.p_value >= 1.0 / float(n_boot + 1) - 1e-15

            power_res = prospective_power_and_mde(
                n_obs=max(2, n_oos_dates),
                sigma=ex_ante_sigma,
                mre=mre_by_h[h],
                alpha=alpha,
                target_power=target_power,
                min_power_gate=min_power_gate,
                n_hypotheses=n_joint_hypotheses,
                effective_n_multiplier=float(h),
            )

            spa_cell_zero = _safe_spa(d_net_vs_zero[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)
            spa_cell_drift = _safe_spa(d_net_vs_drift[:, None], n_boot=n_boot, horizon_floor=h, seed=seed)

            model_labels = ("DR3_CANDIDATE", "BASELINE_ZERO_SIGNAL", "BASELINE_CAUSAL_DRIFT")
            mcs_brier: ModelConfidenceSetResult = model_confidence_set(
                np.column_stack([d_bs_c, d_bs_z, d_bs_d]),
                alpha=alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=model_labels,
            )
            mcs_ll: ModelConfidenceSetResult = model_confidence_set(
                np.column_stack([d_ll_c, d_ll_z, d_ll_d]),
                alpha=alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=model_labels,
            )
            mcs_neg_net: ModelConfidenceSetResult = model_confidence_set(
                np.column_stack([-d_net_c, -d_net_z, -d_net_d]),
                alpha=alpha,
                n_boot=n_boot,
                horizon_floor=h,
                seed=seed,
                model_names=model_labels,
            )

            hyp_key = f"{uni}:H{h}"
            daily_series_store[hyp_key] = {
                "dates": ordered_dates,
                "net_vs_zero": {d: float(v) for d, v in zip(ordered_dates, d_net_vs_zero)},
                "net_vs_drift": {d: float(v) for d, v in zip(ordered_dates, d_net_vs_drift)},
                "brier_vs_zero": {d: float(v) for d, v in zip(ordered_dates, d_bs_vs_zero)},
                "norm_net_dr3": {d: float(v) / float(h) for d, v in zip(ordered_dates, d_net_c)},
                "norm_net_drift": {d: float(v) / float(h) for d, v in zip(ordered_dates, d_net_d)},
            }

            raw_cells.append(
                {
                    "hypothesis_key": hyp_key,
                    "universe": uni,
                    "horizon_bars": h,
                    "candidate_model_id": f"dr3_swing_core_v1_h{h}",
                    "status": "EVALUATED",
                    "round_trip_cost_bps": cost_bps,
                    "mre_net_bps": mre_by_h[h],
                    "n_symbols": len(assets),
                    "n_folds": len(fold_Summaries),
                    "n_oos_observations": int(y_arr.size),
                    "n_oos_dates": n_oos_dates,
                    "zero_label_overlap": zero_overlap,
                    "effective_embargo_bars": embargo_bars,
                    "oos_positive_fold_ratio": oos_pos_fold_ratio,
                    "mean_daily_net_utility_bps": float(np.mean(d_net_c)),
                    "proper_scoring": {
                        "candidate_log_loss": cand_ll,
                        "zero_baseline_log_loss": zero_ll,
                        "drift_baseline_log_loss": drift_ll,
                        "log_loss_diff_vs_zero": zero_ll - cand_ll,
                        "log_loss_diff_vs_drift": drift_ll - cand_ll,
                        "candidate_brier": cand_bs,
                        "zero_baseline_brier": zero_bs,
                        "drift_baseline_brier": drift_bs,
                        "brier_diff_vs_zero": zero_bs - cand_bs,
                        "brier_diff_vs_drift": drift_bs - cand_bs,
                        "brier_skill_score": murphy.brier_skill_score,
                        "murphy_decomposition": {
                            "reliability": murphy.reliability,
                            "resolution": murphy.resolution,
                            "uncertainty": murphy.uncertainty,
                            "identity_residual": murphy.identity_residual,
                            "base_rate": murphy.base_rate,
                            "n_groups": murphy.n_groups,
                        },
                    },
                    "selective_prediction": {
                        "coverage": selective.coverage,
                        "abstention_rate": selective.abstention_rate,
                        "conditional_net_edge_bps": selective.conditional_utility,
                        "total_utility_bps": selective.total_utility,
                        "aurc": selective.aurc,
                        "optimal_aurc": selective.optimal_aurc,
                        "e_aurc": selective.e_aurc,
                        "n_selected": selective.n_selected,
                    },
                    "baselines": {
                        "zero_signal": {
                            "mean_daily_net_utility_bps": 0.0,
                            "brier_score": zero_bs,
                            "log_loss": zero_ll,
                        },
                        "causal_drift": {
                            "mean_daily_net_utility_bps": float(np.mean(d_net_d)),
                            "brier_score": drift_bs,
                            "log_loss": drift_ll,
                        },
                    },
                    "inference": {
                        "newey_west_lag": lag_h,
                        "nw_annualized_sharpe": nw_sharpe_ann,
                        "newey_west_net_vs_zero": {
                            "mean": nw_net_zero.mean,
                            "se": nw_net_zero.se,
                            "t_stat": nw_net_zero.t_stat,
                            "p_value_greater": nw_net_zero.p_value_greater,
                        },
                        "newey_west_net_vs_drift": {
                            "mean": nw_net_drift.mean,
                            "se": nw_net_drift.se,
                            "t_stat": nw_net_drift.t_stat,
                            "p_value_greater": nw_net_drift.p_value_greater,
                        },
                        "newey_west_brier_vs_zero": {
                            "mean": nw_bs_zero.mean,
                            "se": nw_bs_zero.se,
                            "t_stat": nw_bs_zero.t_stat,
                            "p_value_greater": nw_bs_zero.p_value_greater,
                        },
                        "newey_west_brier_vs_drift": {
                            "mean": nw_bs_drift.mean,
                            "se": nw_bs_drift.se,
                            "t_stat": nw_bs_drift.t_stat,
                            "p_value_greater": nw_bs_drift.p_value_greater,
                        },
                        "newey_west_log_loss_vs_zero": {
                            "mean": nw_ll_zero.mean,
                            "t_stat": nw_ll_zero.t_stat,
                            "p_value_greater": nw_ll_zero.p_value_greater,
                        },
                        "newey_west_log_loss_vs_drift": {
                            "mean": nw_ll_drift.mean,
                            "t_stat": nw_ll_drift.t_stat,
                            "p_value_greater": nw_ll_drift.p_value_greater,
                        },
                        "stationary_bootstrap_95ci": {
                            "n_boot": n_boot,
                            "effective_block_len": boot_h.effective_block_len,
                            "net_vs_zero_se": se_b_net0,
                            "net_vs_zero_ci95": [ci_lo_net0, ci_hi_net0],
                            "net_vs_drift_se": se_b_netd,
                            "net_vs_drift_ci95": [ci_lo_netd, ci_hi_netd],
                            "brier_vs_zero_ci95": [ci_lo_bs0, ci_hi_bs0],
                        },
                        "circular_shift_p_value": shift_res.p_value,
                        "circular_shift_observed_stat": shift_res.observed_stat,
                        "circular_shift_null_mean": shift_res.null_mean,
                        "circular_shift_min_shift": shift_res.min_shift,
                        "spa_vs_zero": spa_cell_zero,
                        "spa_vs_drift": spa_cell_drift,
                    },
                    "prospective_power": {
                        "n_obs": power_res.n_obs,
                        "effective_n": power_res.effective_n,
                        "ex_ante_sigma_bps": power_res.sigma,
                        "mre_bps": power_res.mre,
                        "alpha_effective": power_res.alpha_effective,
                        "power_at_mre": power_res.power_at_mre,
                        "mde_at_target_power": power_res.mde_at_target_power,
                        "required_n_for_target_power": power_res.required_n_for_target_power,
                        "underpowered_block": power_res.underpowered_block,
                        "_raw_power_obj": power_res,
                    },
                    "mcs_95": {
                        "brier_loss": {
                            "included_names": list(mcs_brier.included_names),
                            "p_values": mcs_brier.p_values,
                        },
                        "log_loss": {
                            "included_names": list(mcs_ll.included_names),
                            "p_values": mcs_ll.p_values,
                        },
                        "neg_net_utility": {
                            "included_names": list(mcs_neg_net.included_names),
                            "p_values": mcs_neg_net.p_values,
                        },
                    },
                    "component_neff_observed_4": er_obs_4.n_eff_participation_ratio,
                    "folds": fold_Summaries,
                }
            )

        # Auxiliary CSCV PBO across the 4 horizons in this universe (EXPERIMENT_ONLY_DIAGNOSTIC)
        common_u_dates = sorted(
            set.intersection(*(set(m.keys()) for m in uni_horizon_daily_norm_net.values()))
        )
        pbo_payload: dict[str, Any]
        if len(prereg.horizons) >= 2 and len(common_u_dates) >= 20:
            n_sub = 10 if len(common_u_dates) >= 40 else 4
            pbo_mat = np.column_stack(
                [
                    np.asarray([uni_horizon_daily_norm_net[h][d] for d in common_u_dates], dtype=np.float64)
                    for h in prereg.horizons
                ]
            )
            pbo_res = pbo_cscv(pbo_mat, n_submatrices=n_sub, metric="sharpe")
            pbo_payload = {
                "evaluated": True,
                "pbo": pbo_res.pbo,
                "n_submatrices": pbo_res.n_submatrices,
                "n_combinations": pbo_res.n_combinations,
                "n_strategies": pbo_res.n_strategies,
                "is_oos_rank_correlation": pbo_res.is_oos_rank_correlation,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": pbo_res.regime_tag,
            }
        else:
            pbo_payload = {
                "evaluated": False,
                "pbo": None,
                "is_chronological_simulation": False,
                "usage": "EXPERIMENT_ONLY_DIAGNOSTIC",
                "regime_tag": "EXPERIMENT_ONLY_DIAGNOSTIC",
            }

        universe_diagnostics[uni] = {
            "status": "EVALUATED",
            "n_symbols": len(assets),
            "component_effective_rank_full_5": _format_effective_rank(er_full_5),
            "component_effective_rank_observed_4": _format_effective_rank(er_obs_4),
            "unobserved_components_reason": {
                "bimonetary_basis_penalty_z": "NO_LOCAL_BYMA_ARS_SERIES_ON_DISK",
            },
            "cpcv_diagnostic": cpcv_diag_summary,
            "pbo_cscv_diagnostic": pbo_payload,
        }

    # 3. Joint Multiplicity Control across ALL evaluated (universe, horizon) hypotheses simultaneously
    eval_keys = [c["hypothesis_key"] for c in raw_cells if c["status"] == "EVALUATED"]
    max_h = max(prereg.horizons)

    if eval_keys:
        common_dates = sorted(
            set.intersection(*(set(daily_series_store[k]["dates"]) for k in eval_keys))
        )
        mat_net_zero = np.column_stack(
            [
                np.asarray([daily_series_store[k]["net_vs_zero"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )
        mat_net_drift = np.column_stack(
            [
                np.asarray([daily_series_store[k]["net_vs_drift"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )
        mat_bs_zero = np.column_stack(
            [
                np.asarray([daily_series_store[k]["brier_vs_zero"][d] for d in common_dates], dtype=np.float64)
                for k in eval_keys
            ]
        )

        rw_net_zero = romano_wolf_stepdown_pvals(
            mat_net_zero, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )
        rw_net_drift = romano_wolf_stepdown_pvals(
            mat_net_drift, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )
        rw_bs_zero = romano_wolf_stepdown_pvals(
            mat_bs_zero, n_boot=n_boot, horizon_floor=max_h, seed=seed, names=eval_keys
        )

        spa_joint_net_zero = _safe_spa(mat_net_zero, n_boot=n_boot, horizon_floor=max_h, seed=seed)
        spa_joint_net_drift = _safe_spa(mat_net_drift, n_boot=n_boot, horizon_floor=max_h, seed=seed)
        spa_joint_bs_zero = _safe_spa(mat_bs_zero, n_boot=n_boot, horizon_floor=max_h, seed=seed)

        # Joint 95% MCS over daily-normalized negative net utility across all candidates + baselines
        mcs_cols = [
            -np.asarray([daily_series_store[k]["norm_net_dr3"][d] for d in common_dates], dtype=np.float64)
            for k in eval_keys
        ]
        mcs_names = list(eval_keys)
        mcs_cols.append(np.zeros(len(common_dates), dtype=np.float64))
        mcs_names.append("BASELINE_ZERO_SIGNAL")
        for u_avail in dataset.audit_summary.universes_available:
            first_k = f"{u_avail}:H{prereg.horizons[0]}"
            if first_k in daily_series_store:
                mcs_cols.append(
                    -np.asarray(
                        [daily_series_store[first_k]["norm_net_drift"][d] for d in common_dates],
                        dtype=np.float64,
                    )
                )
                mcs_names.append(f"BASELINE_CAUSAL_DRIFT:{u_avail}")

        mcs_joint = model_confidence_set(
            np.column_stack(mcs_cols),
            alpha=alpha,
            n_boot=n_boot,
            horizon_floor=max_h,
            seed=seed,
            model_names=mcs_names,
        )

        joint_summary: dict[str, Any] = {
            "n_hypotheses": len(eval_keys),
            "hypothesis_names": eval_keys,
            "n_common_oos_dates": len(common_dates),
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
            "romano_wolf_net_vs_zero": {
                "raw_p_values": {k: (1.0 if not math.isfinite(v) else v) for k, v in rw_net_zero.raw_p_values.items()},
                "adjusted_p_values": {
                    k: (1.0 if not math.isfinite(v) else v) for k, v in rw_net_zero.adjusted_p_values.items()
                },
                "observed_t_stats": rw_net_zero.observed_t_stats,
                "ordered_names": list(rw_net_zero.ordered_names),
            },
            "romano_wolf_net_vs_drift": {
                "raw_p_values": {
                    k: (1.0 if not math.isfinite(v) else v) for k, v in rw_net_drift.raw_p_values.items()
                },
                "adjusted_p_values": {
                    k: (1.0 if not math.isfinite(v) else v) for k, v in rw_net_drift.adjusted_p_values.items()
                },
                "observed_t_stats": rw_net_drift.observed_t_stats,
            },
            "romano_wolf_brier_vs_zero": {
                "adjusted_p_values": {
                    k: (1.0 if not math.isfinite(v) else v) for k, v in rw_bs_zero.adjusted_p_values.items()
                },
            },
            "spa_joint_net_vs_zero": spa_joint_net_zero,
            "spa_joint_net_vs_drift": spa_joint_net_drift,
            "spa_joint_brier_vs_zero": spa_joint_bs_zero,
            "mcs_95_joint_daily_net": {
                "alpha": mcs_joint.alpha,
                "included_names": list(mcs_joint.included_names),
                "p_values": mcs_joint.p_values,
            },
        }
    else:
        joint_summary = {
            "n_hypotheses": 0,
            "hypothesis_names": [],
            "n_common_oos_dates": 0,
            "n_boot": n_boot,
            "horizon_floor": max_h,
            "seed": seed,
        }

    # 4. Emit per-cell & global reproducible decisions and record all trials in ExperimentRegistry
    final_cells: list[dict[str, Any]] = []
    evaluated_decisions: list[ReproducibleDecision] = []

    with ExperimentRegistry(registry_path) as registry:
        registry.register_manifest(manifest)

        for cell in raw_cells:
            if cell["status"] != "EVALUATED":
                final_cells.append(cell)
                continue

            h_key = cell["hypothesis_key"]
            uni_c = cell["universe"]
            h_c = int(cell["horizon_bars"])
            cell_manifest = _build_cell_manifest(manifest, universe=uni_c, horizon_bars=h_c)
            pwr_obj = cell["prospective_power"].pop("_raw_power_obj")

            p_rw_0 = float(joint_summary["romano_wolf_net_vs_zero"]["adjusted_p_values"][h_key])
            p_rw_d = float(joint_summary["romano_wolf_net_vs_drift"]["adjusted_p_values"][h_key])
            p_rw_bs = float(joint_summary["romano_wolf_brier_vs_zero"]["adjusted_p_values"][h_key])
            p_spa_0 = float(cell["inference"]["spa_vs_zero"]["p_consistent"])
            p_spa_d = float(cell["inference"]["spa_vs_drift"]["p_consistent"])
            p_shift = float(cell["inference"]["circular_shift_p_value"])

            cell["inference"]["p_romano_wolf_vs_zero"] = p_rw_0
            cell["inference"]["p_romano_wolf_vs_drift"] = p_rw_d
            cell["inference"]["p_romano_wolf_brier_vs_zero"] = p_rw_bs

            ps = cell["proper_scoring"]
            proper_score_superior = (
                float(ps["brier_diff_vs_zero"]) >= min_brier_diff
                and float(ps["brier_diff_vs_drift"]) > 0.0
                and float(ps["log_loss_diff_vs_zero"]) >= min_ll_diff
                and float(ps["log_loss_diff_vs_drift"]) > 0.0
            )
            beats_drift_net = (
                float(cell["mean_daily_net_utility_bps"])
                > float(cell["baselines"]["causal_drift"]["mean_daily_net_utility_bps"])
            )

            joint_fwer_p = max(p_rw_0, p_rw_d, p_spa_0, p_spa_d, p_shift)
            if not (proper_score_superior and beats_drift_net):
                # Cannot promote if proper scoring or causal drift net benchmark is not beaten
                eff_fwer_for_gate = max(joint_fwer_p, 1.0)
            else:
                eff_fwer_for_gate = joint_fwer_p

            cell["inference"]["joint_fwer_p_value"] = joint_fwer_p
            cell["proper_scoring"]["proper_score_superior_to_baselines"] = proper_score_superior

            rep_dec = propose_reproducible_decision(
                manifest=cell_manifest,
                fwer_p_value=eff_fwer_for_gate,
                effect_size=float(cell["mean_daily_net_utility_bps"]),
                alpha=alpha,
                min_effect_size=float(cell["mre_net_bps"]),
                power_result=pwr_obj,
                pit_valid=all_pit_valid and bool(cell["zero_label_overlap"]),
                dag_valid=dag_report.valid,
                truncation_passed=all_trunc_ok,
                oos_positive_fold_ratio=float(cell["oos_positive_fold_ratio"]),
                min_oos_positive_fold_ratio=min_wf_ratio,
                total_utility=float(cell["selective_prediction"]["total_utility_bps"]),
                min_total_utility=float(cell["mre_net_bps"]),
            )
            evaluated_decisions.append(rep_dec)
            cell_res = _map_decision_to_resolution(rep_dec.decision)
            extra_reasons = list(rep_dec.reasons)
            if not proper_score_superior and "PROPER_SCORE_NOT_SUPERIOR_TO_BASELINES" not in extra_reasons:
                extra_reasons.append("PROPER_SCORE_NOT_SUPERIOR_TO_BASELINES")
            if not beats_drift_net and "NET_EDGE_BELOW_CAUSAL_DRIFT_BASELINE" not in extra_reasons:
                extra_reasons.append("NET_EDGE_BELOW_CAUSAL_DRIFT_BASELINE")

            cell["decision"] = rep_dec.decision
            cell["resolution"] = cell_res
            cell["implement_authorized"] = rep_dec.implement_authorized
            cell["decision_reasons"] = extra_reasons
            cell["decision_sha256"] = rep_dec.decision_sha256
            final_cells.append(cell)

        # Global experiment decision across the family
        if not (all_pit_valid and dag_report.valid and all_trunc_ok):
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=None,
                effect_size=None,
                alpha=alpha,
                pit_valid=all_pit_valid,
                dag_valid=dag_report.valid,
                truncation_passed=all_trunc_ok,
            )
        elif not evaluated_decisions:
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=None,
                effect_size=None,
                alpha=alpha,
            )
        elif any(d.implement_authorized for d in evaluated_decisions):
            best_cell = max(
                (c for c in final_cells if c.get("implement_authorized")),
                key=lambda c: float(c["mean_daily_net_utility_bps"]) / float(c["mre_net_bps"]),
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=float(best_cell["inference"]["joint_fwer_p_value"]),
                effect_size=float(best_cell["mean_daily_net_utility_bps"]),
                alpha=alpha,
                min_effect_size=float(best_cell["mre_net_bps"]),
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
                oos_positive_fold_ratio=float(best_cell["oos_positive_fold_ratio"]),
                min_oos_positive_fold_ratio=min_wf_ratio,
                total_utility=float(best_cell["selective_prediction"]["total_utility_bps"]),
                min_total_utility=float(best_cell["mre_net_bps"]),
            )
        elif all(d.decision == "BLOCKED_UNDERPOWERED" for d in evaluated_decisions):
            # Every evaluated horizon/universe was blocked prospectively for insufficient power
            ref_h5 = next((c for c in final_cells if c["status"] == "EVALUATED"), final_cells[0])
            pwr_stub = prospective_power_and_mde(
                n_obs=max(2, int(ref_h5["prospective_power"]["n_obs"])),
                sigma=float(ref_h5["prospective_power"]["ex_ante_sigma_bps"]),
                mre=float(ref_h5["prospective_power"]["mre_bps"]),
                alpha=alpha,
                target_power=target_power,
                min_power_gate=min_power_gate,
                n_hypotheses=n_joint_hypotheses,
                effective_n_multiplier=float(ref_h5["horizon_bars"]),
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=1.0,
                effect_size=float(ref_h5["mean_daily_net_utility_bps"]),
                alpha=alpha,
                min_effect_size=float(ref_h5["mre_net_bps"]),
                power_result=pwr_stub,
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
            )
        else:
            ref_eval = [c for c in final_cells if c["status"] == "EVALUATED" and not c["prospective_power"]["underpowered_block"]]
            best_eval = (
                min(ref_eval, key=lambda c: float(c["inference"]["joint_fwer_p_value"]))
                if ref_eval
                else next(c for c in final_cells if c["status"] == "EVALUATED")
            )
            global_rep = propose_reproducible_decision(
                manifest=manifest,
                fwer_p_value=1.0,
                effect_size=float(best_eval["mean_daily_net_utility_bps"]),
                alpha=alpha,
                min_effect_size=float(best_eval["mre_net_bps"]),
                pit_valid=True,
                dag_valid=True,
                truncation_passed=True,
            )

        global_resolution = _map_decision_to_resolution(global_rep.decision)
        trial_num = registry.total_trials_count(experiment_id=manifest.experiment_id) + 1
        master_trial_id = f"{manifest.experiment_id}:trial:{trial_num:04d}"

        trial_rec = registry.record_trial(
            manifest,
            trial_id=master_trial_id,
            status=_map_decision_to_trial_status(global_rep.decision),
            metrics={
                "global_decision": global_rep.decision,
                "global_resolution": global_resolution,
                "n_evaluated_cells": len(eval_keys),
                "data_snapshot_sha256": dataset.audit_summary.data_snapshot_sha256,
            },
            used_sealed_holdout=allow_holdout,
            error_message=None if global_rep.implement_authorized else ";".join(global_rep.reasons),
            recorded_at_utc=manifest.created_at_utc,
        )
        holdout_consumed_after = registry.is_holdout_consumed(manifest.holdout_key)

    core_report_payload: dict[str, Any] = sanitize_strict_json(
        {
            "schema_version": "dr3_empirical_v1",
            "owner_engine": prereg.owner_engine,
            "experiment_id": manifest.experiment_id,
            "phase": manifest.phase,
            "manifest_sha256": prereg.manifest_sha256,
            "envelope_sha256": prereg.envelope_sha256,
            "code_git_commit_sha": prereg.code_git_commit_sha,
            "trial_id": trial_rec.trial_id,
            "used_sealed_holdout": allow_holdout,
            "is_holdout_consumed": holdout_consumed_after,
            "train_window": list(manifest.train_window),
            "validation_window": list(manifest.validation_window),
            "sealed_holdout": list(manifest.sealed_holdout),
            "pit_valid": all_pit_valid,
            "dag_valid": dag_report.valid,
            "dataset_audit": dataset.audit_summary.to_strict_json_dict(),
            "causal_truncation_audit": {
                "all_passed": all_trunc_ok,
                "max_abs_diff": max_trunc_diff,
                "symbols_checked": trunc_details,
            },
            "cells": final_cells,
            "joint_multiplicity": joint_summary,
            "universe_diagnostics": universe_diagnostics,
            "global_decision": {
                "decision": global_rep.decision,
                "resolution": global_resolution,
                "implement_authorized": global_rep.implement_authorized,
                "reasons": list(global_rep.reasons),
                "decision_sha256": global_rep.decision_sha256,
            },
            "governance": dict(SWING_GOVERNANCE_META),
        }
    )

    report_sha = compute_report_sha256(core_report_payload)
    full_report: dict[str, Any] = dict(core_report_payload)
    full_report["report_sha256"] = report_sha

    out_dir = Path(report_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    json_path = out_dir / "dr3_empirical_v1_report.json"
    md_path = out_dir / "dr3_empirical_v1_report.md"

    json_text = json.dumps(full_report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    json_path.write_text(json_text, encoding="utf-8")
    md_path.write_text(_render_markdown_report(full_report), encoding="utf-8")

    return full_report


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run pre-registered confirmatory DR-3 empirical validation on local PIT data."
    )
    parser.add_argument(
        "--manifest",
        type=Path,
        required=True,
        help="Path to frozen dr3_empirical_v1_manifest.json",
    )
    parser.add_argument(
        "--report-dir",
        type=Path,
        required=True,
        help="Output directory for dr3_empirical_v1_report.json and .md",
    )
    parser.add_argument(
        "--data-root",
        type=Path,
        default=None,
        help="Optional override for local avwap_oracle data root",
    )
    parser.add_argument(
        "--registry-path",
        type=str,
        default=":memory:",
        help="ExperimentRegistry DuckDB/SQLite path (default ':memory:' to avoid dirtying repo)",
    )
    parser.add_argument(
        "--symbols",
        type=str,
        default=None,
        help="Optional comma-separated ticker subset for deterministic smoke checks",
    )
    args = parser.parse_args(argv)

    syms = [s.strip().upper() for s in args.symbols.split(",") if s.strip()] if args.symbols else None
    report = run_empirical_validation(
        manifest_path=args.manifest,
        report_dir=args.report_dir,
        data_root=args.data_root,
        registry_path=args.registry_path,
        symbols_filter=syms,
    )
    g = report["global_decision"]
    print(
        f"[DR-3 CONFIRMATORY] experiment={report['experiment_id']} "
        f"decision={g['decision']} resolution={g['resolution']} "
        f"implement_authorized={g['implement_authorized']} "
        f"report_sha256={report['report_sha256']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
