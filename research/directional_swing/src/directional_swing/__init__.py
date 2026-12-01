"""F3-1 Causal Swing Directional Engine (DR-3) & Offline Validation Pipeline."""

from __future__ import annotations

from typing import Any

from directional_swing.dataset_loader import (
    ALL_DR3_UNIVERSES,
    DatasetAuditSummary,
    LoadedEmpiricalDataset,
    QuarantinedRowRecord,
    SymbolMetadataRecord,
    align_benchmark_causally,
    assert_bars_respect_holdout_barrier,
    compute_data_snapshot_sha256,
    default_oracle_data_root,
    load_pit_empirical_dataset,
)
from directional_swing.engine import (
    MIN_APPLICABLE_COVERAGE,
    MIN_SWING_SIGNAL_BARS,
    SWING_COMPONENT_WEIGHTS,
    SWING_GOVERNANCE_META,
    VALID_HORIZONS,
    CausalHorizonLabelPy,
    DirectionalEntryMode,
    DirectionalHorizon,
    DirectionalSide,
    DirectionalStatus,
    DirectionalUniverse,
    SwingDirectionalSignalPy,
    compute_causal_daily_volatility,
    compute_causal_ema_series,
    compute_causal_horizon_labels,
    evaluate_swing_directional_series,
)
from directional_swing.pipeline import (
    DirectionalAssetSeries,
    DirectionalValidationDataset,
    DirectionalValidationReport,
    PipelineResolution,
    build_dr3_experiment_manifest,
    run_directional_validation_experiment,
)


def __getattr__(name: str) -> Any:
    if name in ("LoadedDr3Preregistration", "load_dr3_empirical_manifest", "run_empirical_validation"):
        from directional_swing import run_empirical_validation as _rev

        return getattr(_rev, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

__all__ = [
    "ALL_DR3_UNIVERSES",
    "MIN_APPLICABLE_COVERAGE",
    "MIN_SWING_SIGNAL_BARS",
    "SWING_COMPONENT_WEIGHTS",
    "SWING_GOVERNANCE_META",
    "VALID_HORIZONS",
    "CausalHorizonLabelPy",
    "DatasetAuditSummary",
    "DirectionalAssetSeries",
    "DirectionalEntryMode",
    "DirectionalHorizon",
    "DirectionalSide",
    "DirectionalStatus",
    "DirectionalUniverse",
    "DirectionalValidationDataset",
    "DirectionalValidationReport",
    "LoadedDr3Preregistration",
    "LoadedEmpiricalDataset",
    "PipelineResolution",
    "QuarantinedRowRecord",
    "SwingDirectionalSignalPy",
    "SymbolMetadataRecord",
    "align_benchmark_causally",
    "assert_bars_respect_holdout_barrier",
    "build_dr3_experiment_manifest",
    "compute_causal_daily_volatility",
    "compute_causal_ema_series",
    "compute_causal_horizon_labels",
    "compute_data_snapshot_sha256",
    "default_oracle_data_root",
    "evaluate_swing_directional_series",
    "load_dr3_empirical_manifest",
    "load_pit_empirical_dataset",
    "run_directional_validation_experiment",
    "run_empirical_validation",
]
