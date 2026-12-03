"""F3-8 DR-3 v2 Exploratory Market-Neutral & Causal Orthogonalized Swing Engine.

Implements pure, deterministic, non-mutating, 100% offline causal feature extraction,
shrinkage beta-hedging, train-only block Gram-Schmidt orthogonalization, nested
purged/embargoed walk-forward calibration (Raw, Platt, Isotonic PAVA, Temperature
Shrinkage), parsimonious market-neutral baselines, and selective abstention metrics.

Governance invariants:
- ``phase == 'EXPLORATORY'``, ``owner_engine == 'DR-3'``
- ``execution_authorized == False``, ``implement_authorized == False``
- ``is_holdout_consumed == False``, ``used_sealed_holdout == False``
- Zero OHLCV, SPY, split, or ORATS IV30 observations from ``2026-05-28 .. 2026-11-24``.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import math
from pathlib import Path
import sys
from types import MappingProxyType
from typing import Any, Callable, Literal, Mapping, Sequence

import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
import polars as pl
from scipy.optimize import isotonic_regression, minimize
from scipy.special import expit
from scipy.stats import rankdata

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    CausalTruncationResult,
    DagVerificationResult,
    EffectiveRankDiagnostics,
    ExperimentManifest,
    FeatureRegistry,
    FeatureSpec,
    HoldoutBarrierBreachError,
    HoldoutBarrierResult,
    ManifestValidationError,
    MurphyBrierDecomposition,
    PitValidationReport,
    SelectivePredictionMetrics,
    brier_score,
    causal_replay_and_truncation_test,
    compute_effective_rank_diagnostics,
    compute_effective_rank_from_correlation,
    compute_report_sha256,
    enforce_holdout_barrier,
    generate_nested_walkforward_splits,
    log_loss,
    murphy_brier_decomposition,
    sanitize_strict_json,
    selective_prediction_metrics,
    validate_pit_invariants,
    verify_feature_dag,
)

from directional_swing.dataset_loader import (
    KNOWN_TICKER_REUSE_MIN_DATE,
    LoadedEmpiricalDataset,
    _load_causal_splits_for_symbol,
    default_oracle_data_root,
    load_pit_empirical_dataset,
)
from directional_swing.engine import MAX_PLAUSIBLE_UTC_SEC, compute_causal_ema_series
from directional_swing.pipeline import DirectionalAssetSeries

V2Estimand = Literal["EXCESS_SIMPLE", "BETA_HEDGED"]
V2Universe = Literal["US_FULL_EX_SPY", "ADR_DUAL", "BYMA_LITE"]
V2Axis1Mode = Literal["train_robust_z", "cross_sectional_date_rank"]

V2_ESTIMANDS: tuple[V2Estimand, ...] = ("EXCESS_SIMPLE", "BETA_HEDGED")
V2_UNIVERSES_EVALUATED: tuple[V2Universe, ...] = ("US_FULL_EX_SPY", "ADR_DUAL")
V2_UNIVERSES_ALL: tuple[V2Universe, ...] = ("US_FULL_EX_SPY", "ADR_DUAL", "BYMA_LITE")
V2_HORIZONS: tuple[int, ...] = (2, 5, 10, 15)

V2_CANDIDATE_MODEL_IDS: tuple[str, ...] = (
    "v2a_ortho_raw",
    "v2b_ortho_platt",
    "v2c_ortho_isotonic_pava",
    "v2d_ortho_temp_shrink",
)
V2_BASELINE_MODEL_IDS: tuple[str, ...] = (
    "CONST_050",
    "CAUSAL_BASE_RATE",
    "SIMPLE_RS_SPY_1F",
)
V2_ALL_MODEL_IDS: tuple[str, ...] = (*V2_CANDIDATE_MODEL_IDS, *V2_BASELINE_MODEL_IDS)

V2_RAW_FEATURE_IDS: tuple[str, ...] = (
    "rs_spy_20d",
    "rs_spy_5d",
    "dist_ema20_atr",
    "excess_2d_rev",
    "vol_regime_z",
)
V2_FEATURE_IDS: tuple[str, ...] = (
    "axis1_rs_spy_20d_rank",
    "axis1_rs_spy_5d_rank",
    "axis2_avwap_ema20_ext_ortho",
    "axis2_short_rev_ortho",
    "axis3_vol_regime_ortho",
)

V2_ABSTENTION_TAUS: tuple[float, ...] = (0.00, 0.03, 0.05)
V2_ROUND_TRIP_COST_BPS: Mapping[str, float] = MappingProxyType(
    {
        "US_FULL_EX_SPY": 10.0,
        "ADR_DUAL": 20.0,
        "BYMA_LITE": 35.0,
    }
)
V2_TRUNCATION_REQUIRED_SYMBOLS: tuple[str, ...] = (
    "QQQ",
    "NVDA",
    "AAPL",
    "GGAL",
    "MELI",
    "SIVB",
    "TWTR",
    "ATVI",
    "XLF",
    "YPF",
)

IQR_TO_STD_NORMAL_SCALE: float = 1.3489795003921634
_TWO_LN2_MINUS_ONE: float = 2.0 * math.log(2.0) - 1.0
_CROSS_BLOCK_PAIRS: tuple[tuple[int, int], ...] = (
    (0, 2),
    (0, 3),
    (0, 4),
    (1, 2),
    (1, 3),
    (1, 4),
    (2, 4),
    (3, 4),
)

V2_GOVERNANCE_META: Mapping[str, Any] = MappingProxyType(
    {
        "regimeTag": "EXPERIMENT_ONLY",
        "executionAuthorized": False,
        "implementAuthorized": False,
        "isHoldoutConsumed": False,
        "usedSealedHoldout": False,
        "validationStage": "EXPLORATORY_V2",
    }
)


def _norm_zero(val: float) -> float:
    return 0.0 if val == 0.0 else float(val)


def _reject_json_nan_constant(val: str) -> Any:
    raise ManifestValidationError(f"Forbidden non-finite JSON token in manifest: {val!r}")


def _extract_bar_utc_sec(bar: Mapping[str, Any], idx: int) -> int:
    raw = bar.get("timestampUtcSec", bar.get("timestamp_utc_sec", bar.get("time")))
    if isinstance(raw, bool) or not isinstance(raw, int) or raw <= 0 or raw > MAX_PLAUSIBLE_UTC_SEC:
        raise ValueError(f"Invalid UTC seconds timestamp at bar index {idx}: {raw!r}")
    return int(raw)


def _is_valid_positive_ohlc(bar: Mapping[str, Any]) -> bool:
    if bar.get("isMissingBar") is True:
        return False
    for k in ("open", "high", "low", "close"):
        val = bar.get(k)
        if val is None or isinstance(val, bool) or not math.isfinite(float(val)) or float(val) <= 0.0:
            return False
    o_f, h_f, l_f, c_f = float(bar["open"]), float(bar["high"]), float(bar["low"]), float(bar["close"])
    if h_f < max(o_f, c_f) or l_f > min(o_f, c_f) or h_f < l_f:
        return False
    vol = bar.get("volume", 0.0)
    return vol is not None and not isinstance(vol, bool) and math.isfinite(float(vol)) and float(vol) >= 0.0


def _format_effective_rank_dict(diag: EffectiveRankDiagnostics) -> dict[str, Any]:
    return sanitize_strict_json(
        {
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
    )


# ---------------------------------------------------------------------------
# 1. Exploratory Manifest Loader & Cryptographic Verification
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LoadedDr3V2Manifest:
    """Verified DR-3 v2 exploratory manifest + DR-7 envelope metadata."""

    manifest: ExperimentManifest
    manifest_sha256: str
    envelope_sha256: str
    owner_engine: Literal["DR-3"]
    phase: Literal["EXPLORATORY"]
    candidate_model_ids: tuple[str, ...]
    baseline_model_ids: tuple[str, ...]
    estimands: tuple[V2Estimand, ...]
    horizons: tuple[int, ...]
    universe_partitions: tuple[V2Universe, ...]
    hyperparameter_space_spec: Mapping[str, Any]
    diagnostic_mde_spec: Mapping[str, Any]
    governance_flags: Mapping[str, bool]
    minimum_relevant_effect: float
    nominal_alpha: float
    target_power: float
    data_snapshot_version: str
    code_git_commit_sha: str
    envelope_dict: Mapping[str, Any]


def load_dr3_v2_exploratory_manifest(
    manifest_path: Path,
    *,
    require_seals: bool = True,
) -> LoadedDr3V2Manifest:
    """Load and verify ``dr3_v2_exploratory_manifest.json`` (20 DR-7 fields + dual SHA-256)."""
    path = Path(manifest_path)
    if not path.is_file():
        raise FileNotFoundError(f"DR-3 v2 exploratory manifest not found: {path}")

    try:
        raw_obj = json.loads(
            path.read_text(encoding="utf-8"),
            parse_constant=_reject_json_nan_constant,
        )
    except ManifestValidationError:
        raise
    except ValueError as exc:
        raise ManifestValidationError(f"Invalid JSON in manifest {path}: {exc}") from exc

    if not isinstance(raw_obj, Mapping):
        raise ManifestValidationError("Manifest file must contain a JSON object")

    env_copy = dict(raw_obj)
    declared_env_sha = env_copy.pop("envelope_sha256", None)
    if require_seals and not isinstance(declared_env_sha, str):
        raise ManifestValidationError("Missing required 'envelope_sha256' seal in exploratory manifest")

    try:
        computed_env_sha = compute_report_sha256(env_copy)
    except (TypeError, ValueError) as exc:
        raise ManifestValidationError(f"Manifest failed strict canonical JSON hashing: {exc}") from exc

    if declared_env_sha is not None:
        if not isinstance(declared_env_sha, str) or declared_env_sha != computed_env_sha:
            raise ManifestValidationError(
                f"MANIFEST_SHA256_MISMATCH (envelope): declared={declared_env_sha!r} != computed={computed_env_sha!r}"
            )

    owner = env_copy.get("owner_engine")
    if owner != "DR-3":
        raise ManifestValidationError(f"Manifest owner_engine must be 'DR-3', got {owner!r}")

    if require_seals and not isinstance(env_copy.get("manifest_sha256"), str):
        raise ManifestValidationError("Missing required 'manifest_sha256' seal in exploratory manifest")

    core_dict: dict[str, Any] = {k: env_copy[k] for k in REQUIRED_MANIFEST_FIELDS if k in env_copy}
    if "manifest_sha256" in env_copy:
        core_dict["manifest_sha256"] = env_copy["manifest_sha256"]

    manifest_obj = ExperimentManifest.from_dict(core_dict)
    if manifest_obj.phase != "EXPLORATORY":
        raise ManifestValidationError(
            f"DR-3 v2 exploratory manifest requires phase == 'EXPLORATORY', got {manifest_obj.phase!r}"
        )
    manifest_sha = manifest_obj.canonical_sha256()

    gov_raw = env_copy.get("governance_flags")
    if not isinstance(gov_raw, Mapping):
        raise ManifestValidationError("governance_flags must be a mapping")
    if gov_raw.get("implement_authorized") is not False:
        raise ManifestValidationError("Exploratory manifest requires implement_authorized == False")
    if gov_raw.get("is_holdout_consumed") is not False:
        raise ManifestValidationError("Exploratory manifest requires is_holdout_consumed == False")
    if gov_raw.get("exploratory_only") is not True:
        raise ManifestValidationError("Exploratory manifest requires exploratory_only == True")

    raw_cands = env_copy.get("candidate_model_ids")
    if not isinstance(raw_cands, (list, tuple)) or len(raw_cands) == 0:
        raise ManifestValidationError("candidate_model_ids must be a non-empty list")
    cand_ids = tuple(str(m) for m in raw_cands)

    raw_horizons = env_copy.get("horizon_bars_family", list(V2_HORIZONS))
    if not isinstance(raw_horizons, (list, tuple)) or len(raw_horizons) == 0:
        raise ManifestValidationError("horizon_bars_family must be a non-empty list")
    horizons = tuple(int(h) for h in raw_horizons)
    for h in horizons:
        if h not in V2_HORIZONS:
            raise ManifestValidationError(f"Unsupported DR-3 v2 horizon in manifest: {h!r}")

    raw_unis = env_copy.get("universe_partitions", list(V2_UNIVERSES_ALL))
    if not isinstance(raw_unis, (list, tuple)) or len(raw_unis) == 0:
        raise ManifestValidationError("universe_partitions must be a non-empty list")
    unis: list[V2Universe] = []
    for u in raw_unis:
        u_str = str(u)
        if u_str not in V2_UNIVERSES_ALL:
            raise ManifestValidationError(f"Unsupported DR-3 v2 universe partition: {u_str!r}")
        unis.append(u_str)  # type: ignore[arg-type]

    hp_spec = env_copy.get("hyperparameter_space_spec")
    if not isinstance(hp_spec, Mapping):
        raise ManifestValidationError("hyperparameter_space_spec must be a mapping")
    if int(hp_spec.get("search_budget_trials", 0)) != 8:
        raise ManifestValidationError(
            f"DR-3 v2 exploratory manifest requires search_budget_trials == 8, got {hp_spec.get('search_budget_trials')!r}"
        )

    raw_estimands = hp_spec.get("estimands", list(V2_ESTIMANDS))
    if not isinstance(raw_estimands, (list, tuple)) or len(raw_estimands) == 0:
        raise ManifestValidationError("hyperparameter_space_spec.estimands must be a non-empty list")
    estimands: list[V2Estimand] = []
    for est in raw_estimands:
        est_s = str(est)
        if est_s not in V2_ESTIMANDS:
            raise ManifestValidationError(f"Unsupported estimand in manifest: {est_s!r}")
        estimands.append(est_s)  # type: ignore[arg-type]

    raw_bases = hp_spec.get("baseline_model_ids", list(V2_BASELINE_MODEL_IDS))
    base_ids = tuple(str(b) for b in raw_bases)

    mre_raw = env_copy.get("minimum_relevant_effect")
    if isinstance(mre_raw, bool) or not isinstance(mre_raw, (int, float)) or not math.isfinite(float(mre_raw)) or float(mre_raw) <= 0.0:
        raise ManifestValidationError(
            f"minimum_relevant_effect must be a positive finite float, got {mre_raw!r}"
        )

    mde_spec = env_copy.get("diagnostic_mde_spec", {})
    if not isinstance(mde_spec, Mapping):
        raise ManifestValidationError("diagnostic_mde_spec must be a mapping")

    nominal_alpha = float(env_copy.get("nominal_alpha", manifest_obj.decision_thresholds.get("alpha", 0.05)))
    target_power = float(env_copy.get("target_power", manifest_obj.decision_thresholds.get("target_power", 0.80)))
    snap_ver = str(env_copy.get("data_snapshot_version", "")).strip()
    git_sha = str(env_copy.get("code_git_commit_sha", "")).strip()
    if not snap_ver or not git_sha:
        raise ManifestValidationError("data_snapshot_version and code_git_commit_sha must be non-empty")

    return LoadedDr3V2Manifest(
        manifest=manifest_obj,
        manifest_sha256=manifest_sha,
        envelope_sha256=computed_env_sha,
        owner_engine="DR-3",
        phase="EXPLORATORY",
        candidate_model_ids=cand_ids,
        baseline_model_ids=base_ids,
        estimands=tuple(estimands),
        horizons=horizons,
        universe_partitions=tuple(unis),
        hyperparameter_space_spec=MappingProxyType(dict(hp_spec)),
        diagnostic_mde_spec=MappingProxyType(dict(mde_spec)),
        governance_flags=MappingProxyType({str(k): bool(v) for k, v in gov_raw.items()}),
        minimum_relevant_effect=float(mre_raw),
        nominal_alpha=nominal_alpha,
        target_power=target_power,
        data_snapshot_version=snap_ver,
        code_git_commit_sha=git_sha,
        envelope_dict=MappingProxyType(dict(raw_obj)),
    )


# ---------------------------------------------------------------------------
# 2. Market-Neutral Dataset Wrapper & Sealed-Holdout Barrier Audit
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class V2HoldoutBarrierAudit:
    """Explicit proof that 0 sealed-holdout rows enter OHLCV, SPY, splits, or ORATS IV30."""

    phase: str
    sealed_holdout_start: str
    sealed_holdout_end: str
    holdout_authorized: bool
    ohlcv_holdout_bars_loaded: int
    spy_holdout_bars_loaded: int
    splits_holdout_events_loaded: int
    splits_holdout_events_excluded_on_disk: int
    orats_iv30_rows_loaded: int
    orats_iv30_holdout_rows_loaded: int
    ohlcv_holdout_rows_excluded_on_disk: int
    max_ohlcv_trade_date: str | None
    max_spy_trade_date: str | None
    holdout_barrier_result: HoldoutBarrierResult

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "phase": self.phase,
                "sealed_holdout_window": [self.sealed_holdout_start, self.sealed_holdout_end],
                "holdout_authorized": self.holdout_authorized,
                "ohlcv_holdout_bars_loaded": self.ohlcv_holdout_bars_loaded,
                "spy_holdout_bars_loaded": self.spy_holdout_bars_loaded,
                "splits_holdout_events_loaded": self.splits_holdout_events_loaded,
                "splits_holdout_events_excluded_on_disk": self.splits_holdout_events_excluded_on_disk,
                "orats_iv30_rows_loaded": self.orats_iv30_rows_loaded,
                "orats_iv30_holdout_rows_loaded": self.orats_iv30_holdout_rows_loaded,
                "ohlcv_holdout_rows_excluded_on_disk": self.ohlcv_holdout_rows_excluded_on_disk,
                "max_ohlcv_trade_date": self.max_ohlcv_trade_date,
                "max_spy_trade_date": self.max_spy_trade_date,
            }
        )


@dataclass(frozen=True)
class LoadedV2MarketNeutralDataset:
    """PIT-validated market-neutral dataset with SPY benchmark separated from target universes."""

    base_dataset: LoadedEmpiricalDataset
    spy_series: DirectionalAssetSeries
    assets_by_universe: Mapping[V2Universe, tuple[DirectionalAssetSeries, ...]]
    universe_status: Mapping[V2Universe, Literal["EVALUATED", "DATA_UNAVAILABLE"]]
    symbols_by_universe: Mapping[V2Universe, tuple[str, ...]]
    pit_valid: bool
    spy_pit_report: PitValidationReport
    holdout_audit: V2HoldoutBarrierAudit
    data_snapshot_sha256: str

    def to_audit_dict(self) -> dict[str, Any]:
        base_dict = self.base_dataset.audit_summary.to_strict_json_dict()
        base_dict["v2_universes_status"] = dict(self.universe_status)
        base_dict["v2_symbols_by_universe"] = {
            str(k): list(v) for k, v in self.symbols_by_universe.items()
        }
        base_dict["v2_counts_by_universe"] = {
            str(k): len(v) for k, v in self.assets_by_universe.items()
        }
        base_dict["spy_excluded_from_targets"] = all(
            "SPY" not in syms for syms in self.symbols_by_universe.values()
        )
        base_dict["spy_bars_loaded"] = len(self.spy_series.bars)
        base_dict["spy_date_min"] = (
            str(self.spy_series.bars[0]["trade_date"]) if self.spy_series.bars else None
        )
        base_dict["spy_date_max"] = (
            str(self.spy_series.bars[-1]["trade_date"]) if self.spy_series.bars else None
        )
        base_dict["holdout_barrier_audit"] = self.holdout_audit.to_strict_json_dict()
        return sanitize_strict_json(base_dict)


def audit_v2_holdout_barrier(
    bars_or_dates: Sequence[Any],
    *,
    sealed_holdout_start: str = "2026-05-28",
    phase: str = "EXPLORATORY",
    allow_holdout: bool = False,
) -> HoldoutBarrierResult:
    """Verify ``enforce_holdout_barrier`` on bars or ISO trade dates."""
    dates: list[str] = []
    for item in bars_or_dates:
        if isinstance(item, Mapping):
            dates.append(str(item["trade_date"]))
        else:
            dates.append(str(item))
    return enforce_holdout_barrier(
        dates,
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )


def _count_holdout_splits_on_disk(
    splits_dir: Path,
    symbols: Sequence[str],
    *,
    sealed_holdout_start: str,
    phase: str,
    allow_holdout: bool,
) -> tuple[int, int]:
    """Return ``(loaded_holdout_splits, excluded_holdout_splits_on_disk)`` and enforce barrier."""
    loaded_dates: list[str] = []
    excluded_on_disk = 0
    if not splits_dir.is_dir():
        return 0, 0

    for sym in sorted(set(symbols)):
        sp_path = splits_dir / f"{sym}_splits.parquet"
        if not sp_path.is_file():
            continue
        loaded_pairs = _load_causal_splits_for_symbol(
            sp_path,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=allow_holdout,
        )
        loaded_dates.extend(dt_s for dt_s, _ in loaded_pairs)

        df = pl.read_parquet(sp_path)
        if df.height > 0:
            for row in df.iter_rows(named=True):
                if not bool(row.get("safe_to_apply", False)):
                    continue
                eff_date = str(row.get("effective_date") or "")[:10]
                if eff_date and eff_date >= sealed_holdout_start:
                    excluded_on_disk += 1

    hb_splits = enforce_holdout_barrier(
        loaded_dates,
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )
    return len(hb_splits.holdout_indices), excluded_on_disk


def load_v2_market_neutral_dataset(
    *,
    data_root: Path | None = None,
    phase: str = "EXPLORATORY",
    sealed_holdout_start: str = "2026-05-28",
    sealed_holdout_end: str = "2026-11-24",
    allow_holdout: bool = False,
    symbols_filter: Sequence[str] | None = None,
    fail_on_holdout_rows_in_file: bool = False,
    ticker_reuse_min_date: Mapping[str, str] = KNOWN_TICKER_REUSE_MIN_DATE,
) -> LoadedV2MarketNeutralDataset:
    """Wrap ``load_pit_empirical_dataset`` for DR-3 v2 without touching sealed holdout or IV30."""
    if phase == "EXPLORATORY" and allow_holdout:
        raise HoldoutBarrierBreachError(
            "allow_holdout=True is strictly forbidden when phase == 'EXPLORATORY'"
        )

    root = (data_root if data_root is not None else default_oracle_data_root()).resolve()
    caller_filter_set: set[str] | None = None
    loader_filter: tuple[str, ...] | None = None
    if symbols_filter is not None:
        caller_filter_set = {s.strip().upper() for s in symbols_filter if s.strip()}
        loader_filter = tuple(sorted({*caller_filter_set, "SPY"}))

    base_ds = load_pit_empirical_dataset(
        data_root=root,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
        symbols_filter=loader_filter,
        benchmark_symbol="SPY",
        fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
        ticker_reuse_min_date=ticker_reuse_min_date,
    )

    us_full_all = base_ds.assets_by_universe.get("US_FULL", ())
    spy_matches = [a for a in us_full_all if a.symbol == "SPY"]
    if not spy_matches:
        raise ValueError("SPY benchmark series is missing from US_FULL; cannot build market-neutral dataset")
    spy_series = spy_matches[0]

    us_ex_spy = tuple(
        sorted(
            (
                a
                for a in us_full_all
                if a.symbol != "SPY" and (caller_filter_set is None or a.symbol in caller_filter_set)
            ),
            key=lambda item: item.symbol,
        )
    )
    adr_dual = tuple(
        sorted(
            (
                a
                for a in base_ds.assets_by_universe.get("ADR_DUAL", ())
                if caller_filter_set is None or a.symbol in caller_filter_set
            ),
            key=lambda item: item.symbol,
        )
    )
    byma_lite = tuple(
        sorted(
            (
                a
                for a in base_ds.assets_by_universe.get("BYMA_LITE", ())
                if caller_filter_set is None or a.symbol in caller_filter_set
            ),
            key=lambda item: item.symbol,
        )
    )

    assets_by_uni: dict[V2Universe, tuple[DirectionalAssetSeries, ...]] = {
        "US_FULL_EX_SPY": us_ex_spy,
        "ADR_DUAL": adr_dual,
        "BYMA_LITE": byma_lite,
    }
    syms_by_uni: dict[V2Universe, tuple[str, ...]] = {
        u: tuple(a.symbol for a in assets_by_uni[u]) for u in V2_UNIVERSES_ALL
    }
    uni_status: dict[V2Universe, Literal["EVALUATED", "DATA_UNAVAILABLE"]] = {
        u: ("EVALUATED" if len(assets_by_uni[u]) > 0 else "DATA_UNAVAILABLE")
        for u in V2_UNIVERSES_ALL
    }

    spy_pit = validate_pit_invariants(spy_series.bars, strict_ohlc_envelope=True)
    if not spy_pit.valid:
        raise RuntimeError(f"SPY failed PIT invariant validation: {spy_pit.violation_counts}")

    all_pit_valid = spy_pit.valid and all(
        rep.valid for rep in base_ds.pit_reports_by_symbol.values()
    )

    spy_dates = [str(b["trade_date"]) for b in spy_series.bars]
    hb_spy = enforce_holdout_barrier(
        spy_dates,
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )

    target_dates: list[str] = []
    all_checked_symbols: list[str] = ["SPY"]
    for u in V2_UNIVERSES_ALL:
        for asset in assets_by_uni[u]:
            all_checked_symbols.append(asset.symbol)
            target_dates.extend(str(b["trade_date"]) for b in asset.bars)

    hb_targets = enforce_holdout_barrier(
        target_dates,
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )
    hb_combined = enforce_holdout_barrier(
        [*spy_dates, *target_dates],
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )

    splits_dir = root / "data" / "events" / "corporate_actions"
    splits_loaded_ho, splits_excl_disk = _count_holdout_splits_on_disk(
        splits_dir,
        all_checked_symbols,
        sealed_holdout_start=sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )

    if not allow_holdout or phase == "EXPLORATORY":
        assert len(hb_spy.holdout_indices) == 0
        assert len(hb_targets.holdout_indices) == 0
        assert splits_loaded_ho == 0

    holdout_audit = V2HoldoutBarrierAudit(
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        sealed_holdout_end=sealed_holdout_end,
        holdout_authorized=hb_combined.holdout_authorized,
        ohlcv_holdout_bars_loaded=len(hb_targets.holdout_indices),
        spy_holdout_bars_loaded=len(hb_spy.holdout_indices),
        splits_holdout_events_loaded=splits_loaded_ho,
        splits_holdout_events_excluded_on_disk=splits_excl_disk,
        orats_iv30_rows_loaded=0,
        orats_iv30_holdout_rows_loaded=0,
        ohlcv_holdout_rows_excluded_on_disk=base_ds.audit_summary.holdout_rows_excluded,
        max_ohlcv_trade_date=max(target_dates) if target_dates else None,
        max_spy_trade_date=max(spy_dates) if spy_dates else None,
        holdout_barrier_result=hb_combined,
    )

    return LoadedV2MarketNeutralDataset(
        base_dataset=base_ds,
        spy_series=spy_series,
        assets_by_universe=MappingProxyType(assets_by_uni),
        universe_status=MappingProxyType(uni_status),
        symbols_by_universe=MappingProxyType(syms_by_uni),
        pit_valid=all_pit_valid,
        spy_pit_report=spy_pit,
        holdout_audit=holdout_audit,
        data_snapshot_sha256=base_ds.audit_summary.data_snapshot_sha256,
    )


# ---------------------------------------------------------------------------
# 3. Kahn DAG Verification for DR-3 v2 Features & Downstream Models
# ---------------------------------------------------------------------------


def verify_dr3_v2_feature_dag() -> DagVerificationResult:
    """Register DR-3 v2 raw + orthogonalized features and models in canonical QOT registry."""
    reg = FeatureRegistry.canonical_qot_registry()
    ver = "2.0.0-exploratory"

    # Raw causal features (<= t)
    reg.register(FeatureSpec("rs_spy_20d", ver, "F6_CROSS_SECTIONAL_CONTEXT", ("f1_close_return_20d",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("rs_spy_5d", ver, "F6_CROSS_SECTIONAL_CONTEXT", ("f1_close_return_20d",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("dist_ema20_atr", ver, "F3_STRUCTURE_COST_BASIS", ("f1_ema_slope_20", "f4a_realized_atr14"), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("excess_2d_rev", ver, "F1_PRICE_TREND", ("f1_close_return_20d",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("vol_regime_z", ver, "F4A_REALIZED_VOLATILITY", ("f4a_parkinson_rv20",), "EXPERIMENT_ONLY", False))

    # Train-only standardized & block-orthogonalized features
    reg.register(FeatureSpec("axis1_rs_spy_20d_rank", ver, "F6_CROSS_SECTIONAL_CONTEXT", ("rs_spy_20d",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("axis1_rs_spy_5d_rank", ver, "F6_CROSS_SECTIONAL_CONTEXT", ("rs_spy_5d",), "EXPERIMENT_ONLY", False))
    reg.register(
        FeatureSpec(
            "axis2_avwap_ema20_ext_ortho",
            ver,
            "F3_STRUCTURE_COST_BASIS",
            ("dist_ema20_atr", "axis1_rs_spy_20d_rank", "axis1_rs_spy_5d_rank"),
            "EXPERIMENT_ONLY",
            False,
        )
    )
    reg.register(
        FeatureSpec(
            "axis2_short_rev_ortho",
            ver,
            "F1_PRICE_TREND",
            ("excess_2d_rev", "axis1_rs_spy_20d_rank", "axis1_rs_spy_5d_rank"),
            "EXPERIMENT_ONLY",
            False,
        )
    )
    reg.register(
        FeatureSpec(
            "axis3_vol_regime_ortho",
            ver,
            "F4A_REALIZED_VOLATILITY",
            (
                "vol_regime_z",
                "axis1_rs_spy_20d_rank",
                "axis1_rs_spy_5d_rank",
                "axis2_avwap_ema20_ext_ortho",
                "axis2_short_rev_ortho",
            ),
            "EXPERIMENT_ONLY",
            False,
        )
    )

    # Downstream exploratory models (execution_authorized=False)
    reg.register(FeatureSpec("v2a_ortho_raw", ver, "DOWNSTREAM_MODEL", V2_FEATURE_IDS, "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("v2b_ortho_platt", ver, "DOWNSTREAM_MODEL", ("v2a_ortho_raw",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("v2c_ortho_isotonic_pava", ver, "DOWNSTREAM_MODEL", ("v2a_ortho_raw",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("v2d_ortho_temp_shrink", ver, "DOWNSTREAM_MODEL", ("v2a_ortho_raw",), "EXPERIMENT_ONLY", False))
    reg.register(FeatureSpec("SIMPLE_RS_SPY_1F", ver, "DOWNSTREAM_MODEL", ("axis1_rs_spy_20d_rank",), "EXPERIMENT_ONLY", False))

    return verify_feature_dag(reg)


# ---------------------------------------------------------------------------
# 4. Strictly Causal Symbol Features, Shrinkage Beta & Market-Neutral Targets
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SymbolHorizonTargets:
    """Market-neutral excess and shrinkage-beta-hedged targets for horizon ``H``."""

    horizon_bars: int
    resolve_dates: tuple[str | None, ...]
    r_asset_log: np.ndarray
    r_spy_log: np.ndarray
    r_excess_simple: np.ndarray
    y_excess_simple: np.ndarray
    exact_ties_excess_simple: int
    r_beta_hedged: np.ndarray
    y_beta_hedged: np.ndarray
    exact_ties_beta_hedged: int
    misaligned_resolve_excluded: int


@dataclass(frozen=True)
class SymbolCausalBundle:
    """Strictly causal (``<= t``) 5-feature matrix, ``beta_hat``, and multi-horizon targets."""

    symbol: str
    trade_dates: tuple[str, ...]
    timestamps_utc_sec: tuple[int, ...]
    raw_features: np.ndarray
    beta_ols: np.ndarray
    beta_hat: np.ndarray
    ema20: np.ndarray
    atr14: np.ndarray
    rv5: np.ndarray
    rv60: np.ndarray
    targets_by_horizon: Mapping[int, SymbolHorizonTargets]


def _compute_causal_atr14(
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    valid_ohlc: np.ndarray,
    period: int = 14,
) -> np.ndarray:
    """Wilder (1978) causal ATR14 seeded on the first ``period`` overnight-inclusive True Ranges."""
    n = len(closes)
    out = np.full(n, np.nan, dtype=np.float64)
    if n <= period:
        return out

    tr = np.full(n, np.nan, dtype=np.float64)
    for t in range(1, n):
        if valid_ohlc[t] and valid_ohlc[t - 1]:
            hl = highs[t] - lows[t]
            hc = abs(highs[t] - closes[t - 1])
            lc = abs(lows[t] - closes[t - 1])
            tr[t] = max(hl, hc, lc)

    seed_slice = tr[1 : period + 1]
    if np.all(np.isfinite(seed_slice)):
        prev_atr = float(np.mean(seed_slice))
        out[period] = _norm_zero(prev_atr)
    else:
        prev_atr = math.nan

    for t in range(period + 1, n):
        tr_t = tr[t]
        if math.isfinite(tr_t) and math.isfinite(prev_atr):
            prev_atr = ((float(period - 1) * prev_atr) + float(tr_t)) / float(period)
            out[t] = _norm_zero(prev_atr)
        else:
            prev_atr = math.nan
    return out


def _compute_causal_ohlc_rv_ratio(
    opens: np.ndarray,
    highs: np.ndarray,
    lows: np.ndarray,
    closes: np.ndarray,
    valid_ohlc: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Strictly causal OHLC Garman-Klass-with-overnight RV5, RV60, and ``ln(RV5 / RV60)``."""
    n = len(closes)
    rv5 = np.full(n, np.nan, dtype=np.float64)
    rv60 = np.full(n, np.nan, dtype=np.float64)
    vol_regime_z = np.full(n, np.nan, dtype=np.float64)
    if n < 2:
        return rv5, rv60, vol_regime_z

    gk_var = np.full(n, np.nan, dtype=np.float64)
    pair_ok = valid_ohlc[1:] & valid_ohlc[:-1]
    if np.any(pair_ok):
        idx_next = np.nonzero(pair_ok)[0] + 1
        log_oc_prev = np.log(opens[idx_next] / closes[idx_next - 1])
        log_hl = np.log(highs[idx_next] / lows[idx_next])
        log_co = np.log(closes[idx_next] / opens[idx_next])
        var_vals = (log_oc_prev * log_oc_prev) + 0.5 * (log_hl * log_hl) - _TWO_LN2_MINUS_ONE * (log_co * log_co)
        gk_var[idx_next] = np.maximum(0.0, var_vals)

    # Causal 5-session RV on gk_var[1:] (index t corresponds to window [t-4 .. t], valid for t >= 5)
    if n >= 6:
        win5 = sliding_window_view(gk_var[1:], 5)  # row k -> bars [k+1 .. k+5], ending at t = k+5
        fin5 = np.all(np.isfinite(win5), axis=1)
        mean5 = np.where(fin5, np.mean(win5, axis=1), np.nan)
        rv5[5:] = np.where(mean5 > 0.0, np.sqrt(mean5), np.nan)

    # Causal 60-session RV on gk_var[1:] (index t corresponds to window [t-59 .. t], valid for t >= 60)
    if n >= 61:
        win60 = sliding_window_view(gk_var[1:], 60)  # row k -> bars [k+1 .. k+60], ending at t = k+60
        fin60 = np.all(np.isfinite(win60), axis=1)
        mean60 = np.where(fin60, np.mean(win60, axis=1), np.nan)
        rv60[60:] = np.where(mean60 > 0.0, np.sqrt(mean60), np.nan)

    both_pos = np.isfinite(rv5) & np.isfinite(rv60) & (rv5 > 0.0) & (rv60 > 0.0)
    vol_regime_z[both_pos] = np.log(rv5[both_pos] / rv60[both_pos])
    vol_regime_z = np.where(vol_regime_z == 0.0, 0.0, vol_regime_z)
    return rv5, rv60, vol_regime_z


def compute_symbol_causal_features_and_targets(
    asset_bars: Sequence[Mapping[str, Any]],
    spy_bars: Sequence[Mapping[str, Any]],
    horizons: Sequence[int] = V2_HORIZONS,
    *,
    symbol: str = "ASSET",
    beta_window: int = 60,
    beta_min_obs: int = 40,
    beta_shrinkage: float = 0.70,
    beta_prior: float = 1.0,
    beta_clip: tuple[float, float] = (0.25, 2.50),
    sealed_holdout_start: str | None = "2026-05-28",
    phase: str = "EXPLORATORY",
    allow_holdout: bool = False,
) -> SymbolCausalBundle:
    """Compute strictly causal 5 features (``<= t``), shrinkage ``beta_hat``, and targets across ``H``."""
    if beta_window < 2 or beta_min_obs < 2 or beta_min_obs > beta_window:
        raise ValueError(f"Invalid beta_window={beta_window}, beta_min_obs={beta_min_obs}")
    if not (0.0 <= beta_shrinkage <= 1.0):
        raise ValueError(f"beta_shrinkage must be in [0, 1], got {beta_shrinkage}")
    clip_lo, clip_hi = float(beta_clip[0]), float(beta_clip[1])
    if not (math.isfinite(clip_lo) and math.isfinite(clip_hi) and 0.0 < clip_lo < clip_hi):
        raise ValueError(f"Invalid beta_clip={beta_clip!r}")

    n = len(asset_bars)
    n_spy = len(spy_bars)

    asset_dates: list[str] = []
    asset_ts: list[int] = []
    opens = np.full(n, np.nan, dtype=np.float64)
    highs = np.full(n, np.nan, dtype=np.float64)
    lows = np.full(n, np.nan, dtype=np.float64)
    closes = np.full(n, np.nan, dtype=np.float64)
    valid_ohlc = np.zeros(n, dtype=bool)

    for idx, b in enumerate(asset_bars):
        td = str(b["trade_date"])
        ts = _extract_bar_utc_sec(b, idx)
        if idx > 0 and ts <= asset_ts[-1]:
            raise ValueError(f"Non-monotonic timestamp for {symbol!r} at index {idx}")
        asset_dates.append(td)
        asset_ts.append(ts)
        if _is_valid_positive_ohlc(b):
            valid_ohlc[idx] = True
            opens[idx] = float(b["open"])
            highs[idx] = float(b["high"])
            lows[idx] = float(b["low"])
            closes[idx] = float(b["close"])

    spy_dates: list[str] = []
    spy_ts: list[int] = []
    spy_closes = np.full(n_spy, np.nan, dtype=np.float64)
    spy_valid = np.zeros(n_spy, dtype=bool)
    spy_idx_by_date: dict[str, int] = {}

    for idx, sb in enumerate(spy_bars):
        td = str(sb["trade_date"])
        ts = _extract_bar_utc_sec(sb, idx)
        if idx > 0 and ts <= spy_ts[-1]:
            raise ValueError(f"Non-monotonic SPY timestamp at index {idx}")
        spy_dates.append(td)
        spy_ts.append(ts)
        spy_idx_by_date[td] = idx
        if _is_valid_positive_ohlc(sb):
            spy_valid[idx] = True
            spy_closes[idx] = float(sb["close"])

    if sealed_holdout_start is not None:
        enforce_holdout_barrier(
            asset_dates,
            sealed_holdout_start,
            phase=phase,
            allow_holdout=allow_holdout,
        )
        enforce_holdout_barrier(
            spy_dates,
            sealed_holdout_start,
            phase=phase,
            allow_holdout=allow_holdout,
        )

    if n == 0:
        empty_targets = {
            int(h): SymbolHorizonTargets(
                horizon_bars=int(h),
                resolve_dates=(),
                r_asset_log=np.empty(0, dtype=np.float64),
                r_spy_log=np.empty(0, dtype=np.float64),
                r_excess_simple=np.empty(0, dtype=np.float64),
                y_excess_simple=np.empty(0, dtype=np.float64),
                exact_ties_excess_simple=0,
                r_beta_hedged=np.empty(0, dtype=np.float64),
                y_beta_hedged=np.empty(0, dtype=np.float64),
                exact_ties_beta_hedged=0,
                misaligned_resolve_excluded=0,
            )
            for h in horizons
        }
        return SymbolCausalBundle(
            symbol=symbol,
            trade_dates=(),
            timestamps_utc_sec=(),
            raw_features=np.empty((0, 5), dtype=np.float64),
            beta_ols=np.empty(0, dtype=np.float64),
            beta_hat=np.empty(0, dtype=np.float64),
            ema20=np.empty(0, dtype=np.float64),
            atr14=np.empty(0, dtype=np.float64),
            rv5=np.empty(0, dtype=np.float64),
            rv60=np.empty(0, dtype=np.float64),
            targets_by_horizon=MappingProxyType(empty_targets),
        )

    # Map each asset index t -> spy_idx on identical trade_date (-1 if SPY absent)
    spy_match_idx = np.array([spy_idx_by_date.get(td, -1) for td in asset_dates], dtype=np.int64)

    # Feature 1, 2, 4: exact-date aligned SPY excess log returns at lags 20, 5, 2
    def _lagged_excess_log_ret(lag: int) -> np.ndarray:
        out = np.full(n, np.nan, dtype=np.float64)
        if n <= lag or n_spy <= lag:
            return out
        for t in range(lag, n):
            s_t = int(spy_match_idx[t])
            if s_t < lag:
                continue
            s_prev = s_t - lag
            if spy_dates[s_prev] != asset_dates[t - lag]:
                continue
            if not (valid_ohlc[t] and valid_ohlc[t - lag] and spy_valid[s_t] and spy_valid[s_prev]):
                continue
            r_i = math.log(closes[t] / closes[t - lag])
            r_m = math.log(spy_closes[s_t] / spy_closes[s_prev])
            out[t] = _norm_zero(r_i - r_m)
        return out

    rs_spy_20d = _lagged_excess_log_ret(20)
    rs_spy_5d = _lagged_excess_log_ret(5)
    excess_2d = _lagged_excess_log_ret(2)
    excess_2d_rev = np.where(np.isfinite(excess_2d), -1.0 * excess_2d, np.nan)
    excess_2d_rev = np.where(excess_2d_rev == 0.0, 0.0, excess_2d_rev)

    # Feature 3: (C_{i,t} - EMA20_{i,t}) / ATR14_{i,t}
    ema20_list = compute_causal_ema_series(asset_bars, 20)
    ema20 = np.asarray(ema20_list, dtype=np.float64)
    atr14 = _compute_causal_atr14(highs, lows, closes, valid_ohlc, period=14)
    dist_ema20_atr = np.full(n, np.nan, dtype=np.float64)
    ok_f3 = valid_ohlc & np.isfinite(ema20) & np.isfinite(atr14) & (atr14 > 1e-12)
    dist_ema20_atr[ok_f3] = (closes[ok_f3] - ema20[ok_f3]) / atr14[ok_f3]
    dist_ema20_atr = np.where(dist_ema20_atr == 0.0, 0.0, dist_ema20_atr)

    # Feature 5: ln(RV5_{i,t} / RV60_{i,t}) strictly from OHLC (100% IV-free)
    rv5, rv60, vol_regime_z = _compute_causal_ohlc_rv_ratio(opens, highs, lows, closes, valid_ohlc)

    raw_features = np.column_stack(
        [rs_spy_20d, rs_spy_5d, dist_ema20_atr, excess_2d_rev, vol_regime_z]
    )

    # Simultaneous 1-day CC log-return pairs (r_i(s), r_spy(s)) for s >= 1
    r_i_1d = np.full(n, np.nan, dtype=np.float64)
    r_m_1d = np.full(n, np.nan, dtype=np.float64)
    for s in range(1, n):
        s_spy = int(spy_match_idx[s])
        if s_spy >= 1 and spy_dates[s_spy - 1] == asset_dates[s - 1]:
            if valid_ohlc[s] and valid_ohlc[s - 1] and spy_valid[s_spy] and spy_valid[s_spy - 1]:
                r_i_1d[s] = math.log(closes[s] / closes[s - 1])
                r_m_1d[s] = math.log(spy_closes[s_spy] / spy_closes[s_spy - 1])

    beta_ols = np.full(n, np.nan, dtype=np.float64)
    beta_hat = np.full(n, np.nan, dtype=np.float64)

    # Trailing window of up to `beta_window` return sessions ending at t (s in [max(1, t-beta_window+1) .. t])
    # First index with >= beta_min_obs daily returns is t = beta_min_obs
    if n > beta_min_obs:
        # Handle partial prefix [beta_min_obs .. min(n - 1, beta_window - 1)] and full sliding windows [beta_window .. n - 1]
        early_end = min(n, beta_window)
        for t in range(beta_min_obs, early_end):
            ri_sub = r_i_1d[1 : t + 1]
            rm_sub = r_m_1d[1 : t + 1]
            mask = np.isfinite(ri_sub) & np.isfinite(rm_sub)
            if int(np.sum(mask)) >= beta_min_obs:
                ri_v = ri_sub[mask]
                rm_v = rm_sub[mask]
                dm = rm_v - float(np.mean(rm_v))
                denom = float(np.dot(dm, dm))
                if denom > 1e-18:
                    di = ri_v - float(np.mean(ri_v))
                    b_raw = float(np.dot(di, dm)) / denom
                    beta_ols[t] = _norm_zero(b_raw)
                    b_shr = beta_shrinkage * b_raw + (1.0 - beta_shrinkage) * beta_prior
                    beta_hat[t] = _norm_zero(min(clip_hi, max(clip_lo, b_shr)))

        if n > beta_window:
            # Sliding windows of length `beta_window` over indices 1..n-1: row k covers [k+1 .. k+beta_window] -> t = k + beta_window
            win_ri = sliding_window_view(r_i_1d[1:], beta_window)
            win_rm = sliding_window_view(r_m_1d[1:], beta_window)
            fin_pair = np.isfinite(win_ri) & np.isfinite(win_rm)
            counts = np.sum(fin_pair, axis=1)

            ri_zero = np.where(fin_pair, win_ri, 0.0)
            rm_zero = np.where(fin_pair, win_rm, 0.0)
            safe_cnt = np.maximum(counts, 1).astype(np.float64)
            mean_ri = np.sum(ri_zero, axis=1) / safe_cnt
            mean_rm = np.sum(rm_zero, axis=1) / safe_cnt

            di = np.where(fin_pair, win_ri - mean_ri[:, None], 0.0)
            dm = np.where(fin_pair, win_rm - mean_rm[:, None], 0.0)
            denom = np.sum(dm * dm, axis=1)
            numer = np.sum(di * dm, axis=1)

            ok_beta = (counts >= beta_min_obs) & (denom > 1e-18)
            b_ols_vec = np.where(ok_beta, numer / np.where(ok_beta, denom, 1.0), np.nan)
            b_hat_vec = np.where(
                ok_beta,
                np.clip(beta_shrinkage * b_ols_vec + (1.0 - beta_shrinkage) * beta_prior, clip_lo, clip_hi),
                np.nan,
            )
            beta_ols[beta_window:] = np.where(b_ols_vec == 0.0, 0.0, b_ols_vec)
            beta_hat[beta_window:] = np.where(b_hat_vec == 0.0, 0.0, b_hat_vec)

    # Multi-horizon market-neutral targets aligned by exact trade_date at BOTH t and t+H
    targets_by_h: dict[int, SymbolHorizonTargets] = {}
    for h_raw in horizons:
        h = int(h_raw)
        if h < 1:
            raise ValueError(f"Horizon must be >= 1, got {h}")
        res_dates: list[str | None] = [None] * n
        r_asset_h = np.full(n, np.nan, dtype=np.float64)
        r_spy_h = np.full(n, np.nan, dtype=np.float64)
        r_exc_h = np.full(n, np.nan, dtype=np.float64)
        y_exc_h = np.full(n, np.nan, dtype=np.float64)
        r_beta_h = np.full(n, np.nan, dtype=np.float64)
        y_beta_h = np.full(n, np.nan, dtype=np.float64)
        ties_exc = 0
        ties_beta = 0
        misaligned = 0

        for t in range(max(0, n - h)):
            s_t = int(spy_match_idx[t])
            if s_t < 0 or (s_t + h) >= n_spy:
                continue
            td_res_asset = asset_dates[t + h]
            td_res_spy = spy_dates[s_t + h]
            if td_res_asset != td_res_spy:
                misaligned += 1
                continue
            if not (valid_ohlc[t] and valid_ohlc[t + h] and spy_valid[s_t] and spy_valid[s_t + h]):
                continue

            res_dates[t] = td_res_asset
            ri = _norm_zero(math.log(closes[t + h] / closes[t]))
            rm = _norm_zero(math.log(spy_closes[s_t + h] / spy_closes[s_t]))
            r_asset_h[t] = ri
            r_spy_h[t] = rm

            rexc = _norm_zero(ri - rm)
            r_exc_h[t] = rexc
            if rexc == 0.0:
                ties_exc += 1
            else:
                y_exc_h[t] = 1.0 if rexc > 0.0 else 0.0

            b_t = beta_hat[t]
            if math.isfinite(b_t):
                ralpha = _norm_zero(ri - float(b_t) * rm)
                r_beta_h[t] = ralpha
                if ralpha == 0.0:
                    ties_beta += 1
                else:
                    y_beta_h[t] = 1.0 if ralpha > 0.0 else 0.0

        targets_by_h[h] = SymbolHorizonTargets(
            horizon_bars=h,
            resolve_dates=tuple(res_dates),
            r_asset_log=r_asset_h,
            r_spy_log=r_spy_h,
            r_excess_simple=r_exc_h,
            y_excess_simple=y_exc_h,
            exact_ties_excess_simple=ties_exc,
            r_beta_hedged=r_beta_h,
            y_beta_hedged=y_beta_h,
            exact_ties_beta_hedged=ties_beta,
            misaligned_resolve_excluded=misaligned,
        )

    return SymbolCausalBundle(
        symbol=symbol,
        trade_dates=tuple(asset_dates),
        timestamps_utc_sec=tuple(asset_ts),
        raw_features=raw_features,
        beta_ols=beta_ols,
        beta_hat=beta_hat,
        ema20=ema20,
        atr14=atr14,
        rv5=rv5,
        rv60=rv60,
        targets_by_horizon=MappingProxyType(targets_by_h),
    )


def precompute_v2_symbol_bundles(
    dataset: LoadedV2MarketNeutralDataset,
    *,
    horizons: Sequence[int] = V2_HORIZONS,
    beta_window: int = 60,
    beta_min_obs: int = 40,
    beta_shrinkage: float = 0.70,
    beta_prior: float = 1.0,
    beta_clip: tuple[float, float] = (0.25, 2.50),
) -> Mapping[str, SymbolCausalBundle]:
    """Precompute immutable ``SymbolCausalBundle`` per target symbol across all horizons."""
    spy_bars = dataset.spy_series.bars
    ho_start = dataset.holdout_audit.sealed_holdout_start
    phase = dataset.holdout_audit.phase
    allow_ho = dataset.holdout_audit.holdout_authorized

    bundles: dict[str, SymbolCausalBundle] = {}
    for uni in V2_UNIVERSES_ALL:
        for asset in dataset.assets_by_universe.get(uni, ()):
            if asset.symbol not in bundles:
                bundles[asset.symbol] = compute_symbol_causal_features_and_targets(
                    asset.bars,
                    spy_bars,
                    horizons=horizons,
                    symbol=asset.symbol,
                    beta_window=beta_window,
                    beta_min_obs=beta_min_obs,
                    beta_shrinkage=beta_shrinkage,
                    beta_prior=beta_prior,
                    beta_clip=beta_clip,
                    sealed_holdout_start=ho_start,
                    phase=phase,
                    allow_holdout=allow_ho,
                )
    return MappingProxyType(bundles)


# ---------------------------------------------------------------------------
# 5. Joint Symbol + SPY Causal Truncation & Future Perturbation Audit
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class JointTruncationAuditReport:
    """Audit result proving ``max_abs_diff == 0.0`` under joint symbol + SPY future shocks."""

    all_passed: bool
    max_abs_diff: float
    tol: float
    symbols_checked: tuple[str, ...]
    delisted_symbols_checked: tuple[str, ...]
    required_symbols_present: tuple[str, ...]
    results_by_symbol: Mapping[str, CausalTruncationResult]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "all_passed": self.all_passed,
                "max_abs_diff": self.max_abs_diff,
                "tol": self.tol,
                "n_symbols_checked": len(self.symbols_checked),
                "symbols_checked": list(self.symbols_checked),
                "delisted_symbols_checked": list(self.delisted_symbols_checked),
                "required_symbols_present": list(self.required_symbols_present),
                "per_symbol": {
                    sym: {
                        "passed": res.passed,
                        "max_abs_diff": res.max_abs_diff,
                        "nan_mask_identical": res.nan_mask_identical,
                        "cuts_checked": [c.cut_index for c in res.checks],
                        "perturbed_future_checked": all(c.perturbed_future_checked for c in res.checks),
                    }
                    for sym, res in self.results_by_symbol.items()
                },
            }
        )


def _perturb_single_bar_ohlcv(bar: Mapping[str, Any], mult: float, vol_mult: float) -> dict[str, Any]:
    row = dict(bar)
    o_f = float(row["open"]) * mult
    c_f = float(row["close"]) * (mult * 1.04)
    h_f = max(float(row["high"]) * (mult * 1.12), o_f, c_f)
    l_f = min(float(row["low"]) * (mult * 0.88), o_f, c_f)
    row["open"] = o_f
    row["high"] = h_f
    row["low"] = l_f
    row["close"] = c_f
    row["volume"] = float(row["volume"]) * vol_mult + 25_000.0
    if row.get("benchmarkClose") is not None:
        row["benchmarkClose"] = float(row["benchmarkClose"]) * 11.5
    if row.get("vw") is not None:
        row["vw"] = float(row["vw"]) * mult
    return row


def perturb_joint_symbol_and_spy_future(
    joint_timeline: Sequence[Mapping[str, Any]],
    cut: int,
) -> list[dict[str, Any]]:
    """Brutally perturb ``bars[cut:]`` (``t+1..``) of BOTH target symbol and SPY simultaneously."""
    out: list[dict[str, Any]] = []
    for idx, entry in enumerate(joint_timeline):
        if idx < cut:
            out.append(
                {
                    "trade_date": str(entry["trade_date"]),
                    "spy_bar": dict(entry["spy_bar"]),
                    "asset_bar": None if entry["asset_bar"] is None else dict(entry["asset_bar"]),
                }
            )
        else:
            # Alternating 10x+ positive/collapse shocks across future sessions for both asset & SPY
            spy_mult = 11.5 if (idx % 2 == 0) else 0.14
            asset_mult = 9.25 if (idx % 3 != 0) else 0.18
            pert_spy = _perturb_single_bar_ohlcv(entry["spy_bar"], spy_mult, 8.5)
            pert_asset = (
                None
                if entry["asset_bar"] is None
                else _perturb_single_bar_ohlcv(entry["asset_bar"], asset_mult, 13.0)
            )
            out.append(
                {
                    "trade_date": str(entry["trade_date"]),
                    "spy_bar": pert_spy,
                    "asset_bar": pert_asset,
                }
            )
    return out


def run_single_symbol_joint_truncation_test(
    asset_bars: Sequence[Mapping[str, Any]],
    spy_bars: Sequence[Mapping[str, Any]],
    *,
    symbol: str = "ASSET",
    truncation_points: Sequence[int] | None = None,
    n_cuts: int = 4,
    tol: float = 0.0,
) -> CausalTruncationResult:
    """Verify ``max_abs_diff == 0.0`` across all 5 causal features + ``beta_hat`` under joint SPY/symbol perturbation."""
    if len(asset_bars) == 0 or len(spy_bars) == 0:
        raise ValueError("asset_bars and spy_bars must be non-empty for truncation test")

    asset_by_date: dict[str, Mapping[str, Any]] = {str(b["trade_date"]): b for b in asset_bars}
    max_asset_date = max(asset_by_date.keys())
    joint_timeline: list[dict[str, Any]] = []
    for sb in spy_bars:
        td = str(sb["trade_date"])
        if td > max_asset_date:
            break
        joint_timeline.append(
            {
                "trade_date": td,
                "spy_bar": dict(sb),
                "asset_bar": dict(asset_by_date[td]) if td in asset_by_date else None,
            }
        )

    n_total = len(joint_timeline)
    if n_total < 75:
        raise ValueError(f"Symbol {symbol!r} joint timeline length ({n_total}) < 75 required for causal warmup cuts")

    if truncation_points is None:
        lo_cut = min(65, n_total - 2)
        hi_cut = n_total - 1
        raw_cuts = np.linspace(lo_cut, hi_cut, num=max(2, int(n_cuts)), dtype=int)
        cuts = sorted({int(c) for c in raw_cuts if 1 <= int(c) < n_total})
    else:
        cuts = [int(c) for c in truncation_points]

    def _compute_6col_fn(sub_timeline: Sequence[Mapping[str, Any]]) -> np.ndarray:
        m_len = len(sub_timeline)
        out = np.full((m_len, 6), np.nan, dtype=np.float64)
        sub_spy = [entry["spy_bar"] for entry in sub_timeline]
        sub_asset: list[Mapping[str, Any]] = []
        timeline_pos_for_asset: list[int] = []
        for pos, entry in enumerate(sub_timeline):
            ab = entry["asset_bar"]
            if ab is not None:
                sub_asset.append(ab)
                timeline_pos_for_asset.append(pos)
        if not sub_asset:
            return out
        bundle = compute_symbol_causal_features_and_targets(
            sub_asset,
            sub_spy,
            horizons=(),
            symbol=symbol,
            sealed_holdout_start=None,
        )
        pos_arr = np.asarray(timeline_pos_for_asset, dtype=np.int64)
        out[pos_arr, :5] = bundle.raw_features
        out[pos_arr, 5] = bundle.beta_hat
        return out

    return causal_replay_and_truncation_test(
        _compute_6col_fn,
        joint_timeline,
        cuts,
        tol=tol,
        perturb_future_fn=perturb_joint_symbol_and_spy_future,
    )


def run_joint_symbol_spy_truncation_audit(
    dataset: LoadedV2MarketNeutralDataset,
    *,
    symbols: Sequence[str] | None = None,
    n_cuts_per_symbol: int = 4,
    tol: float = 0.0,
) -> JointTruncationAuditReport:
    """Run joint symbol + SPY truncation & future-perturbation audit on >=10 real symbols (or filtered subset)."""
    by_sym: dict[str, DirectionalAssetSeries] = {}
    for uni in V2_UNIVERSES_ALL:
        for asset in dataset.assets_by_universe.get(uni, ()):
            by_sym[asset.symbol] = asset

    if symbols is not None:
        chosen = [s.strip().upper() for s in symbols if s.strip().upper() in by_sym]
    else:
        chosen = [s for s in V2_TRUNCATION_REQUIRED_SYMBOLS if s in by_sym and len(by_sym[s].bars) >= 75]
        if len(chosen) < 10:
            for sym in sorted(by_sym.keys()):
                if sym not in chosen and len(by_sym[sym].bars) >= 75:
                    chosen.append(sym)
                if len(chosen) >= 10:
                    break

    if not chosen:
        raise ValueError("No eligible symbols with >= 75 bars found for joint truncation audit")

    spy_bars = dataset.spy_series.bars
    results: dict[str, CausalTruncationResult] = {}
    max_diff = 0.0
    all_ok = True
    delisted_checked: list[str] = []

    meta = dataset.base_dataset.symbol_metadata
    for sym in chosen:
        res = run_single_symbol_joint_truncation_test(
            by_sym[sym].bars,
            spy_bars,
            symbol=sym,
            n_cuts=n_cuts_per_symbol,
            tol=tol,
        )
        results[sym] = res
        all_ok = all_ok and res.passed
        max_diff = max(max_diff, res.max_abs_diff)
        if sym in meta and meta[sym].is_delisted:
            delisted_checked.append(sym)

    req_present = tuple(s for s in V2_TRUNCATION_REQUIRED_SYMBOLS if s in results)
    return JointTruncationAuditReport(
        all_passed=all_ok,
        max_abs_diff=max_diff,
        tol=tol,
        symbols_checked=tuple(chosen),
        delisted_symbols_checked=tuple(delisted_checked),
        required_symbols_present=req_present,
        results_by_symbol=MappingProxyType(results),
    )


# ---------------------------------------------------------------------------
# 6. Train-Only Robust Standardization & Block Gram-Schmidt Orthogonalizer
# ---------------------------------------------------------------------------


def _cross_sectional_rank_minus1_to_1(
    values: np.ndarray,
    dates: Sequence[str],
    fallback_median: float,
    fallback_scale: float,
    clip_bound: float,
) -> np.ndarray:
    """Rank values within each unique date into ``[-1, 1]`` without touching any other date."""
    n = len(values)
    out = np.full(n, np.nan, dtype=np.float64)
    by_date: dict[str, list[int]] = {}
    for idx, d in enumerate(dates):
        if math.isfinite(float(values[idx])):
            by_date.setdefault(str(d), []).append(idx)

    for idxs in by_date.values():
        k = len(idxs)
        idx_arr = np.asarray(idxs, dtype=np.int64)
        if k >= 2:
            rks = rankdata(values[idx_arr], method="average")
            scaled = 2.0 * (rks - 1.0) / float(k - 1) - 1.0
            out[idx_arr] = np.clip(scaled, -1.0, 1.0)
        else:
            z = (float(values[idx_arr[0]]) - fallback_median) / fallback_scale
            out[idx_arr[0]] = max(-clip_bound, min(clip_bound, z))
    return np.where(out == 0.0, 0.0, out)


def _safe_pearson_corr_5x5(mat: np.ndarray) -> np.ndarray:
    f = mat.shape[1]
    centered = mat - np.mean(mat, axis=0, keepdims=True)
    norms = np.sqrt(np.sum(centered * centered, axis=0))
    safe_norms = np.where(norms > 1e-15, norms, 1.0)
    unit = np.where(norms[None, :] > 1e-15, centered / safe_norms[None, :], 0.0)
    corr = unit.T @ unit
    corr = np.clip(0.5 * (corr + corr.T), -1.0, 1.0)
    np.fill_diagonal(corr, 1.0)
    return corr


@dataclass(frozen=True)
class OrthogonalizerTransform:
    """Frozen train-fitted robust standardizer + sequential block Gram-Schmidt orthogonalizer."""

    medians: tuple[float, ...]
    scales: tuple[float, ...]
    clip_bound: float
    axis1_mode: V2Axis1Mode
    beta_col2_on_axis1: tuple[float, ...]
    beta_col3_on_axis1: tuple[float, ...]
    beta_col4_on_axis12: tuple[float, ...]
    resid_scales: tuple[float, float, float]
    n_train: int
    pearson_corr_before: np.ndarray
    pearson_corr_after: np.ndarray
    pearson_rank_before: EffectiveRankDiagnostics
    pearson_rank_after: EffectiveRankDiagnostics
    spearman_rank_before: EffectiveRankDiagnostics
    spearman_rank_after: EffectiveRankDiagnostics
    effective_rank_gain_pearson: float
    effective_rank_gain_spearman: float | None
    max_cross_block_abs_corr_train: float

    def standardize_only(
        self,
        X: np.ndarray | Sequence[Sequence[float]],
        dates: Sequence[str] | None = None,
    ) -> np.ndarray:
        """Apply frozen ``train`` median/IQR standardization (and optional Axis-1 date rank) without mutating ``X``."""
        arr = np.asarray(X, dtype=np.float64)
        if arr.ndim != 2 or arr.shape[1] != 5:
            raise ValueError(f"Expected 2D feature array of shape (N, 5), got {arr.shape}")
        n = arr.shape[0]
        if n == 0:
            return np.empty((0, 5), dtype=np.float64)

        med = np.asarray(self.medians, dtype=np.float64)
        scl = np.asarray(self.scales, dtype=np.float64)
        x_std = np.clip((arr - med[None, :]) / scl[None, :], -self.clip_bound, self.clip_bound)

        if self.axis1_mode == "cross_sectional_date_rank":
            if dates is None or len(dates) != n:
                raise ValueError(
                    "dates of length N required when axis1_mode == 'cross_sectional_date_rank'"
                )
            x_std[:, 0] = _cross_sectional_rank_minus1_to_1(
                arr[:, 0], dates, self.medians[0], self.scales[0], self.clip_bound
            )
            x_std[:, 1] = _cross_sectional_rank_minus1_to_1(
                arr[:, 1], dates, self.medians[1], self.scales[1], self.clip_bound
            )

        non_fin_row = ~np.all(np.isfinite(arr), axis=1)
        if np.any(non_fin_row):
            x_std[non_fin_row, :] = np.nan
        return np.where(x_std == 0.0, 0.0, x_std)

    def transform(
        self,
        X: np.ndarray | Sequence[Sequence[float]],
        dates: Sequence[str] | None = None,
    ) -> np.ndarray:
        """Apply frozen ``train`` standardization + block Gram-Schmidt orthogonalization."""
        x_std = self.standardize_only(X, dates=dates)
        n = x_std.shape[0]
        if n == 0:
            return x_std

        x_ortho = np.empty_like(x_std)
        x_ortho[:, 0] = x_std[:, 0]
        x_ortho[:, 1] = x_std[:, 1]

        ones = np.ones(n, dtype=np.float64)
        b2 = np.asarray(self.beta_col2_on_axis1, dtype=np.float64)
        b3 = np.asarray(self.beta_col3_on_axis1, dtype=np.float64)
        b4 = np.asarray(self.beta_col4_on_axis12, dtype=np.float64)
        s2, s3, s4 = self.resid_scales

        a1 = np.column_stack([ones, x_ortho[:, 0], x_ortho[:, 1]])
        x_ortho[:, 2] = (x_std[:, 2] - (a1 @ b2)) / s2
        x_ortho[:, 3] = (x_std[:, 3] - (a1 @ b3)) / s3

        a12 = np.column_stack([ones, x_ortho[:, 0], x_ortho[:, 1], x_ortho[:, 2], x_ortho[:, 3]])
        x_ortho[:, 4] = (x_std[:, 4] - (a12 @ b4)) / s4

        non_fin_row = ~np.all(np.isfinite(x_std), axis=1)
        if np.any(non_fin_row):
            x_ortho[non_fin_row, :] = np.nan
        return np.where(x_ortho == 0.0, 0.0, x_ortho)

    def to_diagnostics_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "n_train": self.n_train,
                "axis1_mode": self.axis1_mode,
                "clip_bound": self.clip_bound,
                "medians": list(self.medians),
                "scales": list(self.scales),
                "beta_col2_on_axis1": list(self.beta_col2_on_axis1),
                "beta_col3_on_axis1": list(self.beta_col3_on_axis1),
                "beta_col4_on_axis12": list(self.beta_col4_on_axis12),
                "resid_scales": list(self.resid_scales),
                "max_cross_block_abs_corr_train": self.max_cross_block_abs_corr_train,
                "effective_rank_gain_pearson": self.effective_rank_gain_pearson,
                "effective_rank_gain_spearman": self.effective_rank_gain_spearman,
                "pearson_rank_before": _format_effective_rank_dict(self.pearson_rank_before),
                "pearson_rank_after": _format_effective_rank_dict(self.pearson_rank_after),
                "spearman_rank_before": _format_effective_rank_dict(self.spearman_rank_before),
                "spearman_rank_after": _format_effective_rank_dict(self.spearman_rank_after),
            }
        )


def fit_orthogonalizer_on_train(
    X_train: np.ndarray | Sequence[Sequence[float]],
    dates_train: Sequence[str] | None = None,
    *,
    axis1_mode: V2Axis1Mode = "train_robust_z",
    clip_bound: float = 5.0,
) -> OrthogonalizerTransform:
    """Fit robust standardization & sequential block Gram-Schmidt OLS strictly on ``train``."""
    arr = np.asarray(X_train, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[1] != 5 or arr.shape[0] < 10:
        raise ValueError(f"X_train must be finite 2D array of shape (N >= 10, 5), got {arr.shape}")
    if not np.all(np.isfinite(arr)):
        raise ValueError("X_train must contain strictly finite feature values")
    if axis1_mode not in ("train_robust_z", "cross_sectional_date_rank"):
        raise ValueError(f"Unsupported axis1_mode: {axis1_mode!r}")
    if not (math.isfinite(clip_bound) and clip_bound > 0.0):
        raise ValueError(f"clip_bound must be positive finite float, got {clip_bound!r}")

    n_tr = int(arr.shape[0])
    medians: list[float] = []
    scales: list[float] = []
    for j in range(5):
        col = arr[:, j]
        med_j = float(np.median(col))
        q25, q75 = np.quantile(col, [0.25, 0.75])
        iqr_j = float(q75 - q25)
        std_j = float(np.std(col, ddof=1)) if n_tr >= 2 else 0.0
        scale_j = max(iqr_j / IQR_TO_STD_NORMAL_SCALE, std_j, 1e-12)
        medians.append(_norm_zero(med_j))
        scales.append(_norm_zero(scale_j))

    med_arr = np.asarray(medians, dtype=np.float64)
    scl_arr = np.asarray(scales, dtype=np.float64)
    x_std = np.clip((arr - med_arr[None, :]) / scl_arr[None, :], -clip_bound, clip_bound)

    if axis1_mode == "cross_sectional_date_rank":
        if dates_train is None or len(dates_train) != n_tr:
            raise ValueError(
                "dates_train of length N_train required when axis1_mode == 'cross_sectional_date_rank'"
            )
        x_std[:, 0] = _cross_sectional_rank_minus1_to_1(
            arr[:, 0], dates_train, medians[0], scales[0], clip_bound
        )
        x_std[:, 1] = _cross_sectional_rank_minus1_to_1(
            arr[:, 1], dates_train, medians[1], scales[1], clip_bound
        )

    ones = np.ones(n_tr, dtype=np.float64)
    x_ortho = np.empty_like(x_std)
    x_ortho[:, 0] = x_std[:, 0]
    x_ortho[:, 1] = x_std[:, 1]

    # Block 2 (cols 2, 3) orthogonalized wrt [1, Axis 1 (cols 0, 1)] via exact OLS on train
    a1 = np.column_stack([ones, x_ortho[:, 0], x_ortho[:, 1]])
    b2, *_ = np.linalg.lstsq(a1, x_std[:, 2], rcond=None)
    res2 = x_std[:, 2] - (a1 @ b2)
    sd2 = float(np.std(res2, ddof=1))
    s2 = sd2 if (math.isfinite(sd2) and sd2 > 1e-12) else 1.0
    x_ortho[:, 2] = res2 / s2

    b3, *_ = np.linalg.lstsq(a1, x_std[:, 3], rcond=None)
    res3 = x_std[:, 3] - (a1 @ b3)
    sd3 = float(np.std(res3, ddof=1))
    s3 = sd3 if (math.isfinite(sd3) and sd3 > 1e-12) else 1.0
    x_ortho[:, 3] = res3 / s3

    # Block 3 (col 4) orthogonalized wrt [1, Axis 1, Axis 2_ortho] via exact OLS on train
    a12 = np.column_stack([ones, x_ortho[:, 0], x_ortho[:, 1], x_ortho[:, 2], x_ortho[:, 3]])
    b4, *_ = np.linalg.lstsq(a12, x_std[:, 4], rcond=None)
    res4 = x_std[:, 4] - (a12 @ b4)
    sd4 = float(np.std(res4, ddof=1))
    s4 = sd4 if (math.isfinite(sd4) and sd4 > 1e-12) else 1.0
    x_ortho[:, 4] = res4 / s4

    corr_before = _safe_pearson_corr_5x5(x_std)
    corr_after = _safe_pearson_corr_5x5(x_ortho)

    max_cross_corr = max(abs(float(corr_after[i, j])) for i, j in _CROSS_BLOCK_PAIRS)

    # Compute effective rank diagnostics BEFORE (x_std) vs AFTER (x_ortho) on train
    rank_t = max(n_tr, 60)
    p_before = compute_effective_rank_from_correlation(corr_before, rank_t, shrinkage_alpha=0.0)
    p_after = compute_effective_rank_from_correlation(corr_after, rank_t, shrinkage_alpha=0.0)
    sp_before = compute_effective_rank_diagnostics(x_std)
    sp_after = compute_effective_rank_diagnostics(x_ortho)

    gain_pearson = (
        float(p_after.n_eff_participation_ratio - p_before.n_eff_participation_ratio)
        if (p_after.n_eff_participation_ratio is not None and p_before.n_eff_participation_ratio is not None)
        else 0.0
    )
    gain_spearman = (
        float(sp_after.n_eff_participation_ratio - sp_before.n_eff_participation_ratio)
        if (sp_after.n_eff_participation_ratio is not None and sp_before.n_eff_participation_ratio is not None)
        else None
    )

    return OrthogonalizerTransform(
        medians=tuple(medians),
        scales=tuple(scales),
        clip_bound=float(clip_bound),
        axis1_mode=axis1_mode,
        beta_col2_on_axis1=tuple(_norm_zero(float(v)) for v in b2),
        beta_col3_on_axis1=tuple(_norm_zero(float(v)) for v in b3),
        beta_col4_on_axis12=tuple(_norm_zero(float(v)) for v in b4),
        resid_scales=(_norm_zero(s2), _norm_zero(s3), _norm_zero(s4)),
        n_train=n_tr,
        pearson_corr_before=corr_before,
        pearson_corr_after=corr_after,
        pearson_rank_before=p_before,
        pearson_rank_after=p_after,
        spearman_rank_before=sp_before,
        spearman_rank_after=sp_after,
        effective_rank_gain_pearson=_norm_zero(gain_pearson),
        effective_rank_gain_spearman=None if gain_spearman is None else _norm_zero(gain_spearman),
        max_cross_block_abs_corr_train=_norm_zero(max_cross_corr),
    )


# ---------------------------------------------------------------------------
# 7. Base L2 Logistic Classifier & Strictly Causal Calibrators (fit on cal)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class L2LogisticModel:
    """Deterministic L2-regularized logistic classifier with unpenalized intercept."""

    intercept: float
    weights: tuple[float, ...]
    l2_lambda: float
    n_train: int
    converged: bool

    def predict_logit(self, X: np.ndarray | Sequence[Sequence[float]]) -> np.ndarray:
        arr = np.asarray(X, dtype=np.float64)
        if arr.ndim == 1:
            arr = arr[:, None]
        w = np.asarray(self.weights, dtype=np.float64)
        if arr.shape[1] != w.size:
            raise ValueError(f"Feature width mismatch: expected {w.size}, got {arr.shape[1]}")
        z = float(self.intercept) + (arr @ w)
        return np.where(z == 0.0, 0.0, z)

    def predict_proba(self, X: np.ndarray | Sequence[Sequence[float]]) -> np.ndarray:
        return np.asarray(expit(self.predict_logit(X)), dtype=np.float64)


def fit_l2_logistic_regression(
    X_train: np.ndarray | Sequence[Sequence[float]],
    y_train: np.ndarray | Sequence[float],
    *,
    l2_lambda: float = 1.0,
) -> L2LogisticModel:
    """Fit ``min_{b, w} (1/N) [sum NLL(b + X w, y) + 0.5 * lambda * ||w||_2^2]`` via L-BFGS-B."""
    x_arr = np.asarray(X_train, dtype=np.float64)
    if x_arr.ndim == 1:
        x_arr = x_arr[:, None]
    y_arr = np.asarray(y_train, dtype=np.float64).ravel()
    n, p = x_arr.shape
    if n == 0 or y_arr.size != n:
        raise ValueError("X_train and y_train must be non-empty and share length N")
    if not (np.all(np.isfinite(x_arr)) and np.all(np.isfinite(y_arr))):
        raise ValueError("X_train and y_train must be strictly finite")
    if not (math.isfinite(l2_lambda) and l2_lambda >= 0.0):
        raise ValueError(f"l2_lambda must be finite >= 0, got {l2_lambda!r}")

    p_bar = float(np.clip(np.mean(y_arr), 1e-6, 1.0 - 1e-6))
    b_init = math.log(p_bar / (1.0 - p_bar))
    if np.all(y_arr == y_arr[0]):
        return L2LogisticModel(
            intercept=_norm_zero(b_init),
            weights=tuple(0.0 for _ in range(p)),
            l2_lambda=float(l2_lambda),
            n_train=n,
            converged=True,
        )

    inv_n = 1.0 / float(n)
    lam_over_n = float(l2_lambda) * inv_n
    theta0 = np.zeros(p + 1, dtype=np.float64)
    theta0[0] = b_init

    def _obj_and_grad(theta: np.ndarray) -> tuple[float, np.ndarray]:
        b = float(theta[0])
        w = theta[1:]
        z = b + (x_arr @ w)
        prob = expit(z)
        nll_mean = float(np.mean(np.logaddexp(0.0, z) - y_arr * z))
        pen = 0.5 * lam_over_n * float(np.dot(w, w))
        diff = (prob - y_arr) * inv_n
        grad = np.empty(p + 1, dtype=np.float64)
        grad[0] = float(np.sum(diff))
        grad[1:] = (x_arr.T @ diff) + lam_over_n * w
        return nll_mean + pen, grad

    opt = minimize(
        _obj_and_grad,
        theta0,
        method="L-BFGS-B",
        jac=True,
        options={"ftol": 1e-13, "gtol": 1e-10, "maxiter": 500},
    )
    theta_hat = np.asarray(opt.x, dtype=np.float64)
    return L2LogisticModel(
        intercept=_norm_zero(float(theta_hat[0])),
        weights=tuple(_norm_zero(float(v)) for v in theta_hat[1:]),
        l2_lambda=float(l2_lambda),
        n_train=n,
        converged=bool(opt.success),
    )


@dataclass(frozen=True)
class PlattCalibrator:
    """2-parameter Platt sigmoid calibrator ``expit(a * raw_logit + b)`` fit strictly on ``cal``."""

    slope_a: float
    intercept_b: float
    l2_lambda: float
    n_cal: int

    def predict_proba(self, raw_logit: np.ndarray | Sequence[float]) -> np.ndarray:
        x = np.asarray(raw_logit, dtype=np.float64).ravel()
        return np.asarray(expit(self.slope_a * x + self.intercept_b), dtype=np.float64)


def fit_platt_calibrator(
    raw_logit_cal: np.ndarray | Sequence[float],
    y_cal: np.ndarray | Sequence[float],
    *,
    l2_lambda: float = 1e-4,
) -> PlattCalibrator:
    """Fit Platt ``(a, b)`` on ``cal`` via L-BFGS-B MLE with L2 ``1e-4`` regularization on ``(a, b)``."""
    x = np.asarray(raw_logit_cal, dtype=np.float64).ravel()
    y = np.asarray(y_cal, dtype=np.float64).ravel()
    n = int(x.size)
    if n == 0 or y.size != n:
        raise ValueError("raw_logit_cal and y_cal must be non-empty and match in length")
    if not (np.all(np.isfinite(x)) and np.all(np.isfinite(y))):
        raise ValueError("raw_logit_cal and y_cal must be finite")

    lam = float(l2_lambda)
    inv_n = 1.0 / float(n)
    theta0 = np.array([1.0, 0.0], dtype=np.float64)

    def _obj_and_grad(theta: np.ndarray) -> tuple[float, np.ndarray]:
        a, b = float(theta[0]), float(theta[1])
        z = a * x + b
        p = expit(z)
        nll = float(np.mean(np.logaddexp(0.0, z) - y * z)) + 0.5 * lam * (a * a + b * b)
        diff = (p - y) * inv_n
        ga = float(np.dot(diff, x)) + lam * a
        gb = float(np.sum(diff)) + lam * b
        return nll, np.array([ga, gb], dtype=np.float64)

    opt = minimize(
        _obj_and_grad,
        theta0,
        method="L-BFGS-B",
        jac=True,
        options={"ftol": 1e-13, "gtol": 1e-10, "maxiter": 300},
    )
    a_hat, b_hat = float(opt.x[0]), float(opt.x[1])
    return PlattCalibrator(
        slope_a=_norm_zero(a_hat),
        intercept_b=_norm_zero(b_hat),
        l2_lambda=lam,
        n_cal=n,
    )


@dataclass(frozen=True)
class IsotonicPavaCalibrator:
    """Monotonic non-decreasing PAVA calibrator fit in ``cal``, interpolated & clipped to ``[0.01, 0.99]``."""

    x_knots: np.ndarray
    p_knots: np.ndarray
    clip_bounds: tuple[float, float]
    n_cal: int

    def predict_proba(self, raw_logit: np.ndarray | Sequence[float]) -> np.ndarray:
        x = np.asarray(raw_logit, dtype=np.float64).ravel()
        lo, hi = self.clip_bounds
        if self.x_knots.size == 1:
            return np.full(x.shape, float(np.clip(self.p_knots[0], lo, hi)), dtype=np.float64)
        interp_p = np.interp(x, self.x_knots, self.p_knots)
        return np.clip(interp_p, lo, hi)


def fit_isotonic_pava_calibrator(
    raw_logit_cal: np.ndarray | Sequence[float],
    y_cal: np.ndarray | Sequence[float],
    *,
    clip_bounds: tuple[float, float] = (0.01, 0.99),
) -> IsotonicPavaCalibrator:
    """Fit exact weighted Pool-Adjacent-Violators (PAVA) on unique sorted ``cal`` logits."""
    x = np.asarray(raw_logit_cal, dtype=np.float64).ravel()
    y = np.asarray(y_cal, dtype=np.float64).ravel()
    n = int(x.size)
    if n == 0 or y.size != n:
        raise ValueError("raw_logit_cal and y_cal must be non-empty and match in length")
    if not (np.all(np.isfinite(x)) and np.all(np.isfinite(y))):
        raise ValueError("raw_logit_cal and y_cal must be finite")

    lo, hi = float(clip_bounds[0]), float(clip_bounds[1])
    if not (0.0 < lo < hi < 1.0):
        raise ValueError(f"Invalid isotonic clip_bounds: {clip_bounds!r}")

    # Collapse exact ties first for strict order invariance and strictly increasing interpolation knots
    x_unique, inv, counts = np.unique(x, return_inverse=True, return_counts=True)
    y_sums = np.bincount(inv, weights=y, minlength=x_unique.size)
    w_u = counts.astype(np.float64)
    y_u = y_sums / w_u

    iso_res = isotonic_regression(y_u, weights=w_u, increasing=True)
    p_knots = np.clip(np.asarray(iso_res.x, dtype=np.float64), lo, hi)
    return IsotonicPavaCalibrator(
        x_knots=x_unique,
        p_knots=p_knots,
        clip_bounds=(lo, hi),
        n_cal=n,
    )


@dataclass(frozen=True)
class TemperatureShrinkCalibrator:
    """1-parameter shrinkage calibrator ``expit(raw_logit / T)`` with ``T >= 1.0`` fit in ``cal``."""

    temperature: float
    temp_bounds: tuple[float, float]
    n_cal: int

    def predict_proba(self, raw_logit: np.ndarray | Sequence[float]) -> np.ndarray:
        x = np.asarray(raw_logit, dtype=np.float64).ravel()
        return np.asarray(expit(x / self.temperature), dtype=np.float64)


def fit_temperature_shrink_calibrator(
    raw_logit_cal: np.ndarray | Sequence[float],
    y_cal: np.ndarray | Sequence[float],
    *,
    temp_bounds: tuple[float, float] = (1.0, 100.0),
) -> TemperatureShrinkCalibrator:
    """Fit ``T in [1.0, 100.0]`` minimizing NLL on ``cal`` (strictly shrinking noisy logits toward 0.50)."""
    x = np.asarray(raw_logit_cal, dtype=np.float64).ravel()
    y = np.asarray(y_cal, dtype=np.float64).ravel()
    n = int(x.size)
    if n == 0 or y.size != n:
        raise ValueError("raw_logit_cal and y_cal must be non-empty and match in length")
    if not (np.all(np.isfinite(x)) and np.all(np.isfinite(y))):
        raise ValueError("raw_logit_cal and y_cal must be finite")

    t_lo, t_hi = float(temp_bounds[0]), float(temp_bounds[1])
    if not (1.0 <= t_lo < t_hi):
        raise ValueError(f"temp_bounds must satisfy 1.0 <= lo < hi, got {temp_bounds!r}")

    def _nll_and_grad(t_arr: np.ndarray) -> tuple[float, np.ndarray]:
        temp = float(t_arr[0])
        u = x / temp
        p = expit(u)
        nll = float(np.mean(np.logaddexp(0.0, u) - y * u))
        grad_t = float(np.mean((p - y) * (-x / (temp * temp))))
        return nll, np.array([grad_t], dtype=np.float64)

    # Multi-grid warm start guarantees global optimum across [t_lo, t_hi]
    grid = [t for t in (t_lo, 1.25, 1.75, 2.5, 5.0, 12.0, 30.0, t_hi) if t_lo <= t <= t_hi]
    best_t0 = min(grid, key=lambda g: _nll_and_grad(np.array([g]))[0])

    opt = minimize(
        _nll_and_grad,
        np.array([best_t0], dtype=np.float64),
        method="L-BFGS-B",
        jac=True,
        bounds=[(t_lo, t_hi)],
        options={"ftol": 1e-13, "gtol": 1e-10, "maxiter": 200},
    )
    t_hat = min(t_hi, max(t_lo, float(opt.x[0])))
    return TemperatureShrinkCalibrator(
        temperature=_norm_zero(t_hat),
        temp_bounds=(t_lo, t_hi),
        n_cal=n,
    )


# ---------------------------------------------------------------------------
# 8. Selective Abstention & Nested Purged Walk-Forward Cell Evaluator
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class V2AbstentionThresholdMetrics:
    """Selective abstention proper-scoring and net excess return diagnostics at threshold ``tau``."""

    tau: float
    n_obs: int
    n_selected: int
    n_active_trades: int
    coverage: float
    abstention_rate: float
    active_trade_rate: float
    brier_selected: float
    bss_selective_vs_const050: float
    bss_selective_vs_uncertainty: float
    conditional_gross_excess_bps: float
    conditional_net_excess_bps: float
    portfolio_gross_excess_bps: float
    portfolio_net_excess_bps: float
    selective_harness_metrics: SelectivePredictionMetrics

    def to_strict_json_dict(self) -> dict[str, Any]:
        sm = self.selective_harness_metrics
        return sanitize_strict_json(
            {
                "tau": self.tau,
                "n_obs": self.n_obs,
                "n_selected": self.n_selected,
                "n_active_trades": self.n_active_trades,
                "coverage": self.coverage,
                "abstention_rate": self.abstention_rate,
                "active_trade_rate": self.active_trade_rate,
                "brier_selected": self.brier_selected,
                "bss_selective_vs_const050": self.bss_selective_vs_const050,
                "bss_selective_vs_uncertainty": self.bss_selective_vs_uncertainty,
                "conditional_gross_excess_bps": self.conditional_gross_excess_bps,
                "conditional_net_excess_bps": self.conditional_net_excess_bps,
                "portfolio_gross_excess_bps": self.portfolio_gross_excess_bps,
                "portfolio_net_excess_bps": self.portfolio_net_excess_bps,
                "aurc": sm.aurc,
                "optimal_aurc": sm.optimal_aurc,
                "e_aurc": sm.e_aurc,
                "full_coverage_risk": sm.full_coverage_risk,
                "harness_total_utility_bps": sm.total_utility,
            }
        )


def compute_v2_abstention_metrics(
    y_true: np.ndarray,
    probs: np.ndarray,
    r_target_bps: np.ndarray,
    *,
    cost_bps: float,
    taus: Sequence[float] = V2_ABSTENTION_TAUS,
) -> dict[float, V2AbstentionThresholdMetrics]:
    """Evaluate selective abstention across ``tau in {0.00, 0.03, 0.05}`` on synchronized OOS panel."""
    y = np.asarray(y_true, dtype=np.float64).ravel()
    p = np.asarray(probs, dtype=np.float64).ravel()
    r_bps = np.asarray(r_target_bps, dtype=np.float64).ravel()
    n = int(y.size)
    if n == 0 or p.size != n or r_bps.size != n:
        raise ValueError("y_true, probs, and r_target_bps must be non-empty and match in length")

    conf = np.abs(p - 0.50)
    brier_losses = (p - y) ** 2
    dir_sign = np.where(p > 0.50, 1.0, np.where(p < 0.50, -1.0, 0.0))
    obs_gross_bps = dir_sign * r_bps
    obs_net_bps = np.where(dir_sign != 0.0, obs_gross_bps - float(cost_bps), 0.0)

    out: dict[float, V2AbstentionThresholdMetrics] = {}
    for tau_raw in taus:
        tau = float(tau_raw)
        selected = conf >= tau
        n_sel = int(np.sum(selected))
        cov = float(n_sel) / float(n)
        active_mask = selected & (dir_sign != 0.0)
        n_act = int(np.sum(active_mask))
        act_rate = float(n_act) / float(n)

        sm = selective_prediction_metrics(
            brier_losses,
            conf,
            utilities=obs_net_bps,
            abstention_mask=~selected,
        )

        if n_sel > 0:
            bs_sel = float(np.mean(brier_losses[selected]))
            bss_050 = 1.0 - bs_sel / 0.25
            o_bar_sel = float(np.mean(y[selected]))
            unc_sel = o_bar_sel * (1.0 - o_bar_sel)
            bss_unc = (1.0 - bs_sel / unc_sel) if unc_sel > 0.0 else math.nan
            cond_gross = float(np.mean(obs_gross_bps[selected]))
            cond_net = float(np.mean(obs_net_bps[selected]))
            port_gross = float(cov * cond_gross)
            port_net = float(cov * cond_net)
        else:
            bs_sel = math.nan
            bss_050 = math.nan
            bss_unc = math.nan
            cond_gross = math.nan
            cond_net = math.nan
            port_gross = 0.0
            port_net = 0.0

        out[tau] = V2AbstentionThresholdMetrics(
            tau=tau,
            n_obs=n,
            n_selected=n_sel,
            n_active_trades=n_act,
            coverage=cov,
            abstention_rate=1.0 - cov,
            active_trade_rate=act_rate,
            brier_selected=bs_sel,
            bss_selective_vs_const050=bss_050,
            bss_selective_vs_uncertainty=bss_unc,
            conditional_gross_excess_bps=cond_gross,
            conditional_net_excess_bps=cond_net,
            portfolio_gross_excess_bps=port_gross,
            portfolio_net_excess_bps=port_net,
            selective_harness_metrics=sm,
        )
    return out


@dataclass(frozen=True)
class V2ModelCellSummary:
    """Aggregated OOS proper scoring, Murphy decomposition, and abstention metrics for one model."""

    model_id: str
    is_candidate: bool
    brier_score: float
    log_loss: float
    bss_vs_const050: float
    bss_vs_causal_base_rate: float
    bss_vs_simple_rs_1f: float
    log_loss_improvement_vs_const050: float
    log_loss_improvement_vs_causal_base_rate: float
    log_loss_improvement_vs_simple_rs_1f: float
    murphy: MurphyBrierDecomposition
    murphy_unrounded: MurphyBrierDecomposition
    oos_positive_fold_ratio_vs_const050: float
    abstention_by_tau: Mapping[float, V2AbstentionThresholdMetrics]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "model_id": self.model_id,
                "is_candidate": self.is_candidate,
                "brier_score": self.brier_score,
                "log_loss": self.log_loss,
                "bss_vs_const050": self.bss_vs_const050,
                "bss_vs_causal_base_rate": self.bss_vs_causal_base_rate,
                "bss_vs_simple_rs_1f": self.bss_vs_simple_rs_1f,
                "log_loss_improvement_vs_const050": self.log_loss_improvement_vs_const050,
                "log_loss_improvement_vs_causal_base_rate": self.log_loss_improvement_vs_causal_base_rate,
                "log_loss_improvement_vs_simple_rs_1f": self.log_loss_improvement_vs_simple_rs_1f,
                "oos_positive_fold_ratio_vs_const050": self.oos_positive_fold_ratio_vs_const050,
                "murphy_decomposition": {
                    "brier_score": self.murphy.brier_score,
                    "reliability": self.murphy.reliability,
                    "resolution": self.murphy.resolution,
                    "uncertainty": self.murphy.uncertainty,
                    "identity_residual": self.murphy.identity_residual,
                    "brier_skill_score_vs_uncertainty": self.murphy.brier_skill_score,
                    "base_rate": self.murphy.base_rate,
                    "n_obs": self.murphy.n_obs,
                    "n_groups": self.murphy.n_groups,
                },
                "murphy_unrounded": {
                    "brier_score": self.murphy_unrounded.brier_score,
                    "reliability": self.murphy_unrounded.reliability,
                    "resolution": self.murphy_unrounded.resolution,
                    "uncertainty": self.murphy_unrounded.uncertainty,
                    "identity_residual": self.murphy_unrounded.identity_residual,
                    "n_groups": self.murphy_unrounded.n_groups,
                },
                "abstention_by_tau": {
                    f"{tau:.2f}": m.to_strict_json_dict()
                    for tau, m in sorted(self.abstention_by_tau.items())
                },
            }
        )


@dataclass(frozen=True)
class V2FoldDiagnostics:
    """Complete audit diagnostics and frozen fitted models for a single ``train -> cal -> test`` fold."""

    fold_id: int
    train_window: tuple[str, str]
    cal_window: tuple[str, str]
    test_window: tuple[str, str]
    n_train: int
    n_purged_train: int
    n_cal: int
    n_purged_cal: int
    n_embargoed: int
    n_test: int
    effective_embargo_periods: int
    max_train_resolve_date: str
    min_cal_signal_date: str
    max_cal_resolve_date: str
    min_test_signal_date: str
    zero_label_overlap: bool
    train_base_rate: float
    cal_base_rate: float
    test_base_rate: float
    orthogonalizer: OrthogonalizerTransform
    base_logit_model: L2LogisticModel
    platt_calibrator: PlattCalibrator
    isotonic_calibrator: IsotonicPavaCalibrator
    temp_shrink_calibrator: TemperatureShrinkCalibrator
    simple_rs_1f_logit_model: L2LogisticModel
    simple_rs_1f_platt_calibrator: PlattCalibrator
    fold_brier_by_model: Mapping[str, float]
    fold_bss_vs_const050_by_model: Mapping[str, float]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "fold_id": self.fold_id,
                "train_window": list(self.train_window),
                "cal_window": list(self.cal_window),
                "test_window": list(self.test_window),
                "n_train": self.n_train,
                "n_purged_train": self.n_purged_train,
                "n_cal": self.n_cal,
                "n_purged_cal": self.n_purged_cal,
                "n_embargoed": self.n_embargoed,
                "n_test": self.n_test,
                "effective_embargo_periods": self.effective_embargo_periods,
                "max_train_resolve_date": self.max_train_resolve_date,
                "min_cal_signal_date": self.min_cal_signal_date,
                "max_cal_resolve_date": self.max_cal_resolve_date,
                "min_test_signal_date": self.min_test_signal_date,
                "zero_label_overlap": self.zero_label_overlap,
                "train_base_rate": self.train_base_rate,
                "cal_base_rate": self.cal_base_rate,
                "test_base_rate": self.test_base_rate,
                "orthogonalizer": self.orthogonalizer.to_diagnostics_dict(),
                "base_logit": {
                    "intercept": self.base_logit_model.intercept,
                    "weights": list(self.base_logit_model.weights),
                    "l2_lambda": self.base_logit_model.l2_lambda,
                    "converged": self.base_logit_model.converged,
                },
                "calibrators": {
                    "platt_slope_a": self.platt_calibrator.slope_a,
                    "platt_intercept_b": self.platt_calibrator.intercept_b,
                    "isotonic_n_knots": int(self.isotonic_calibrator.x_knots.size),
                    "isotonic_min_prob": float(np.min(self.isotonic_calibrator.p_knots)),
                    "isotonic_max_prob": float(np.max(self.isotonic_calibrator.p_knots)),
                    "temp_shrink_T": self.temp_shrink_calibrator.temperature,
                },
                "simple_rs_1f": {
                    "logit_intercept": self.simple_rs_1f_logit_model.intercept,
                    "logit_weight": self.simple_rs_1f_logit_model.weights[0],
                    "platt_slope_a": self.simple_rs_1f_platt_calibrator.slope_a,
                    "platt_intercept_b": self.simple_rs_1f_platt_calibrator.intercept_b,
                },
                "fold_brier_by_model": dict(self.fold_brier_by_model),
                "fold_bss_vs_const050_by_model": dict(self.fold_bss_vs_const050_by_model),
            }
        )


@dataclass(frozen=True)
class V2CellEvaluationResult:
    """Synchronized OOS evaluation bundle for a single ``(estimand, universe, H)`` cell."""

    estimand: V2Estimand
    universe: V2Universe
    horizon_bars: int
    status: Literal["EVALUATED", "DATA_UNAVAILABLE"]
    round_trip_cost_bps: float
    n_symbols: int
    symbols: tuple[str, ...]
    n_panel_rows_total: int
    exact_ties_excluded: int
    misaligned_resolve_excluded: int
    n_folds: int
    embargo_bars: int
    zero_label_overlap: bool
    folds: tuple[V2FoldDiagnostics, ...]
    n_oos_observations: int
    n_oos_dates: int
    oos_dates: tuple[str, ...]
    panel_dates: tuple[str, ...]
    panel_symbols: tuple[str, ...]
    panel_fold_ids: np.ndarray
    y_true: np.ndarray
    r_target_log: np.ndarray
    r_target_bps: np.ndarray
    probs_by_model: Mapping[str, np.ndarray]
    daily_brier_by_model: Mapping[str, np.ndarray]
    daily_log_loss_by_model: Mapping[str, np.ndarray]
    daily_net_bps_by_model: Mapping[str, np.ndarray]
    daily_obs_counts: np.ndarray
    probs_2d_by_model: Mapping[str, np.ndarray]
    y_true_2d: np.ndarray
    r_target_bps_2d: np.ndarray
    present_mask_2d: np.ndarray
    oos_base_rate: float
    mean_train_base_rate: float
    mean_effective_rank_pearson_before: float
    mean_effective_rank_pearson_after: float
    mean_effective_rank_gain_pearson: float
    mean_effective_rank_spearman_before: float | None
    mean_effective_rank_spearman_after: float | None
    mean_effective_rank_gain_spearman: float | None
    ex_ante_train0_daily_brier_sigma: float
    ex_ante_train0_daily_bss_sigma: float
    model_summaries: Mapping[str, V2ModelCellSummary]


def make_circular_shift_brier_stat_fn(
    present_mask_2d: np.ndarray,
    *,
    baseline_brier: float = 0.25,
) -> Callable[[np.ndarray, np.ndarray], float]:
    """Build exact whole-date mean Brier-gain statistic ``mean_t(mean_{i in I_t}(baseline - (p_{t,i} - y_{t,i})^2))``.

    Compatible with ``synchronized_circular_shift_null(probs_2d_by_model[m], y_true_2d, stat_fn, ...)``.
    """
    mask = np.asarray(present_mask_2d, dtype=bool)
    row_counts = np.maximum(1.0, np.sum(mask, axis=1).astype(np.float64))
    y_safe_fill = 0.0

    def _stat_fn(shifted_probs_2d: np.ndarray, outcomes_2d: np.ndarray) -> float:
        y_clean = np.where(mask, outcomes_2d, y_safe_fill)
        diff = shifted_probs_2d - y_clean
        gain_cell = np.where(mask, baseline_brier - (diff * diff), 0.0)
        daily_means = np.sum(gain_cell, axis=1) / row_counts
        return float(np.mean(daily_means))

    return _stat_fn


def _unavailable_v2_cell_result(
    *,
    estimand: V2Estimand,
    universe: V2Universe,
    horizon_bars: int,
    cost_bps: float,
) -> V2CellEvaluationResult:
    empty_1d = np.empty(0, dtype=np.float64)
    empty_2d = np.empty((0, 0), dtype=np.float64)
    return V2CellEvaluationResult(
        estimand=estimand,
        universe=universe,
        horizon_bars=horizon_bars,
        status="DATA_UNAVAILABLE",
        round_trip_cost_bps=cost_bps,
        n_symbols=0,
        symbols=(),
        n_panel_rows_total=0,
        exact_ties_excluded=0,
        misaligned_resolve_excluded=0,
        n_folds=0,
        embargo_bars=max(15, horizon_bars),
        zero_label_overlap=True,
        folds=(),
        n_oos_observations=0,
        n_oos_dates=0,
        oos_dates=(),
        panel_dates=(),
        panel_symbols=(),
        panel_fold_ids=np.empty(0, dtype=np.int64),
        y_true=empty_1d,
        r_target_log=empty_1d,
        r_target_bps=empty_1d,
        probs_by_model=MappingProxyType({m: empty_1d for m in V2_ALL_MODEL_IDS}),
        daily_brier_by_model=MappingProxyType({m: empty_1d for m in V2_ALL_MODEL_IDS}),
        daily_log_loss_by_model=MappingProxyType({m: empty_1d for m in V2_ALL_MODEL_IDS}),
        daily_net_bps_by_model=MappingProxyType({m: empty_1d for m in V2_ALL_MODEL_IDS}),
        daily_obs_counts=np.empty(0, dtype=np.int64),
        probs_2d_by_model=MappingProxyType({m: empty_2d for m in V2_ALL_MODEL_IDS}),
        y_true_2d=empty_2d,
        r_target_bps_2d=empty_2d,
        present_mask_2d=np.empty((0, 0), dtype=bool),
        oos_base_rate=math.nan,
        mean_train_base_rate=math.nan,
        mean_effective_rank_pearson_before=math.nan,
        mean_effective_rank_pearson_after=math.nan,
        mean_effective_rank_gain_pearson=math.nan,
        mean_effective_rank_spearman_before=None,
        mean_effective_rank_spearman_after=None,
        mean_effective_rank_gain_spearman=None,
        ex_ante_train0_daily_brier_sigma=math.nan,
        ex_ante_train0_daily_bss_sigma=math.nan,
        model_summaries=MappingProxyType({}),
    )


def evaluate_v2_cell(
    dataset: LoadedV2MarketNeutralDataset,
    estimand: V2Estimand,
    universe: V2Universe,
    horizon_bars: int,
    *,
    precomputed_bundles: Mapping[str, SymbolCausalBundle] | None = None,
    axis1_mode: V2Axis1Mode = "train_robust_z",
    standardization_clip: float = 5.0,
    logit_l2_lambda: float = 1.0,
    platt_l2_lambda: float = 1e-4,
    isotonic_clip: tuple[float, float] = (0.01, 0.99),
    temp_shrink_bounds: tuple[float, float] = (1.0, 100.0),
    abstention_taus: Sequence[float] = V2_ABSTENTION_TAUS,
    round_trip_cost_bps: float | None = None,
    walkforward_train_sessions: int = 504,
    walkforward_cal_sessions: int = 126,
    walkforward_test_sessions: int = 126,
    walkforward_step_sessions: int = 126,
    embargo_bars_min: int = 15,
    expanding: bool = True,
    allow_small_sample_test_splits: bool = False,
) -> V2CellEvaluationResult:
    """Evaluate all 4 v2 candidates + 3 baselines on nested purged walk-forward folds for ``(estimand, universe, H)``."""
    if estimand not in V2_ESTIMANDS:
        raise ValueError(f"Unsupported estimand: {estimand!r}")
    if universe not in V2_UNIVERSES_ALL:
        raise ValueError(f"Unsupported universe: {universe!r}")
    h = int(horizon_bars)
    if h not in V2_HORIZONS:
        raise ValueError(f"Unsupported horizon_bars: {h!r}")

    cost_bps = (
        float(round_trip_cost_bps)
        if round_trip_cost_bps is not None
        else float(V2_ROUND_TRIP_COST_BPS[universe])
    )
    assets = dataset.assets_by_universe.get(universe, ())
    if len(assets) == 0 or dataset.universe_status.get(universe) == "DATA_UNAVAILABLE":
        return _unavailable_v2_cell_result(
            estimand=estimand,
            universe=universe,
            horizon_bars=h,
            cost_bps=cost_bps,
        )

    spy_bars = dataset.spy_series.bars
    ho_start = dataset.holdout_audit.sealed_holdout_start
    phase = dataset.holdout_audit.phase
    allow_ho = dataset.holdout_audit.holdout_authorized

    symbols = tuple(sorted(a.symbol for a in assets))
    sym_to_col = {sym: idx for idx, sym in enumerate(symbols)}

    # Assemble causal panel sorted deterministically by (signal_date, symbol)
    panel_sig_dates: list[str] = []
    panel_res_dates: list[str] = []
    panel_syms: list[str] = []
    panel_x_rows: list[np.ndarray] = []
    panel_y_list: list[float] = []
    panel_r_list: list[float] = []
    ties_excluded = 0
    misaligned_excluded = 0

    raw_rows: list[tuple[str, str, str, np.ndarray, float, float]] = []
    for asset in assets:
        if precomputed_bundles is not None and asset.symbol in precomputed_bundles:
            bundle = precomputed_bundles[asset.symbol]
        else:
            bundle = compute_symbol_causal_features_and_targets(
                asset.bars,
                spy_bars,
                horizons=(h,),
                symbol=asset.symbol,
                sealed_holdout_start=ho_start,
                phase=phase,
                allow_holdout=allow_ho,
            )
        tgt = bundle.targets_by_horizon[h]
        ties_excluded += (
            tgt.exact_ties_excess_simple
            if estimand == "EXCESS_SIMPLE"
            else tgt.exact_ties_beta_hedged
        )
        misaligned_excluded += tgt.misaligned_resolve_excluded

        y_vec = tgt.y_excess_simple if estimand == "EXCESS_SIMPLE" else tgt.y_beta_hedged
        r_vec = tgt.r_excess_simple if estimand == "EXCESS_SIMPLE" else tgt.r_beta_hedged
        feat_ok = np.all(np.isfinite(bundle.raw_features), axis=1)
        lbl_ok = np.isfinite(y_vec) & np.isfinite(r_vec)
        valid_idx = np.nonzero(feat_ok & lbl_ok)[0]

        for t_i in valid_idx:
            rd = tgt.resolve_dates[int(t_i)]
            if rd is None:
                continue
            raw_rows.append(
                (
                    bundle.trade_dates[int(t_i)],
                    asset.symbol,
                    rd,
                    bundle.raw_features[int(t_i)],
                    float(y_vec[int(t_i)]),
                    float(r_vec[int(t_i)]),
                )
            )

    raw_rows.sort(key=lambda item: (item[0], item[1]))
    if not raw_rows:
        raise ValueError(f"Zero valid panel observations produced for ({estimand}, {universe}, H={h})")

    for sd, sym, rd, x_r, y_v, r_v in raw_rows:
        panel_sig_dates.append(sd)
        panel_syms.append(sym)
        panel_res_dates.append(rd)
        panel_x_rows.append(x_r)
        panel_y_list.append(y_v)
        panel_r_list.append(r_v)

    x_panel = np.vstack(panel_x_rows)
    y_panel = np.asarray(panel_y_list, dtype=np.float64)
    r_panel = np.asarray(panel_r_list, dtype=np.float64)

    unique_sig_dates = sorted(set(panel_sig_dates))
    n_u_dates = len(unique_sig_dates)

    embargo_bars = max(int(embargo_bars_min), h)
    tr_sz = int(walkforward_train_sessions)
    va_sz = int(walkforward_cal_sessions)
    te_sz = int(walkforward_test_sessions)
    st_sz = int(walkforward_step_sessions)

    if allow_small_sample_test_splits and (tr_sz + va_sz + te_sz + 2 * embargo_bars >= n_u_dates):
        if n_u_dates < 90:
            embargo_bars = h
        avail = max(30, n_u_dates - 2 * embargo_bars)
        te_sz = max(8, avail // 8)
        st_sz = te_sz
        va_sz = max(8, avail // 8)
        tr_sz = max(16, avail - va_sz - 4 * te_sz)

    wf_folds = generate_nested_walkforward_splits(
        panel_sig_dates,
        panel_res_dates,
        train_size=tr_sz,
        val_size=va_sz,
        test_size=te_sz,
        step_size=st_sz,
        embargo_periods=embargo_bars,
        expanding=expanding,
    )
    if len(wf_folds) == 0:
        raise ValueError(
            f"0 nested walk-forward folds produced for ({estimand}, {universe}, H={h}) across {n_u_dates} signal dates"
        )

    # Accumulators across disjoint chronological test folds
    fold_diagnostics: list[V2FoldDiagnostics] = []
    oos_obs_indices: list[int] = []
    oos_fold_ids: list[int] = []
    probs_chunks_by_model: dict[str, list[np.ndarray]] = {m: [] for m in V2_ALL_MODEL_IDS}
    seen_test_obs: set[int] = set()
    global_zero_overlap = True

    ex_ante_train0_brier_sigma = math.nan
    ex_ante_train0_bss_sigma = math.nan

    for f_idx, f in enumerate(wf_folds):
        tr_idx = np.asarray(f.train_indices, dtype=np.int64)
        ca_idx = np.asarray(f.val_indices, dtype=np.int64)
        te_idx = np.asarray(f.test_indices, dtype=np.int64)
        if tr_idx.size < 10 or ca_idx.size < 5 or te_idx.size == 0:
            raise ValueError(
                f"Insufficient split sample in fold {f.fold_id}: train={tr_idx.size}, cal={ca_idx.size}, test={te_idx.size}"
            )

        max_tr_res = max(panel_res_dates[int(i)] for i in tr_idx)
        min_ca_sig = min(panel_sig_dates[int(i)] for i in ca_idx)
        max_ca_res = max(panel_res_dates[int(i)] for i in ca_idx)
        min_te_sig = min(panel_sig_dates[int(i)] for i in te_idx)

        disjoint_test = all(int(i) not in seen_test_obs for i in te_idx)
        seen_test_obs.update(int(i) for i in te_idx)
        fold_no_overlap = (
            (max_tr_res < min_ca_sig)
            and (max_ca_res < min_te_sig)
            and (f.effective_embargo_periods >= h)
            and disjoint_test
        )
        if not fold_no_overlap:
            global_zero_overlap = False
            raise AssertionError(
                f"Label overlap violation in fold {f.fold_id} of ({estimand}, {universe}, H={h})"
            )

        x_tr_raw = x_panel[tr_idx]
        y_tr = y_panel[tr_idx]
        d_tr = [panel_sig_dates[int(i)] for i in tr_idx]

        x_ca_raw = x_panel[ca_idx]
        y_ca = y_panel[ca_idx]
        d_ca = [panel_sig_dates[int(i)] for i in ca_idx]

        x_te_raw = x_panel[te_idx]
        y_te = y_panel[te_idx]
        d_te = [panel_sig_dates[int(i)] for i in te_idx]

        # 1) Fit Orthogonalizer STRICTLY on train, transform train / cal / test
        ortho = fit_orthogonalizer_on_train(
            x_tr_raw,
            dates_train=d_tr,
            axis1_mode=axis1_mode,
            clip_bound=standardization_clip,
        )
        x_tr_ortho = ortho.transform(x_tr_raw, dates=d_tr)
        x_ca_ortho = ortho.transform(x_ca_raw, dates=d_ca)
        x_te_ortho = ortho.transform(x_te_raw, dates=d_te)

        # 2) Fit Base L2 Logistic Regression STRICTLY on train
        base_logit = fit_l2_logistic_regression(x_tr_ortho, y_tr, l2_lambda=logit_l2_lambda)
        logit_ca = base_logit.predict_logit(x_ca_ortho)
        logit_te = base_logit.predict_logit(x_te_ortho)

        # Prospective Fold-1 train daily cross-sectional Brier/BSS dispersion (zero OOS peek)
        if f_idx == 0:
            p_tr_in = expit(base_logit.predict_logit(x_tr_ortho))
            bs_tr_diff = 0.25 - (p_tr_in - y_tr) ** 2
            tr_by_d: dict[str, list[float]] = {}
            for d_s, v_s in zip(d_tr, bs_tr_diff):
                tr_by_d.setdefault(d_s, []).append(float(v_s))
            tr_daily_brier_gain = np.asarray([float(np.mean(v)) for v in tr_by_d.values()], dtype=np.float64)
            if tr_daily_brier_gain.size >= 2:
                ex_ante_train0_brier_sigma = float(np.std(tr_daily_brier_gain, ddof=1))
                ex_ante_train0_bss_sigma = 4.0 * ex_ante_train0_brier_sigma

        # 3) Fit 4 Calibrators STRICTLY on cal OOS logits and freeze for test
        platt_cal = fit_platt_calibrator(logit_ca, y_ca, l2_lambda=platt_l2_lambda)
        iso_cal = fit_isotonic_pava_calibrator(logit_ca, y_ca, clip_bounds=isotonic_clip)
        temp_cal = fit_temperature_shrink_calibrator(logit_ca, y_ca, temp_bounds=temp_shrink_bounds)

        p_v2a = np.asarray(expit(logit_te), dtype=np.float64)
        p_v2b = platt_cal.predict_proba(logit_te)
        p_v2c = iso_cal.predict_proba(logit_te)
        p_v2d = temp_cal.predict_proba(logit_te)

        # 4) Fit 3 Hard Baselines using ONLY train (+ cal for 1F Platt)
        tr_base_rate = float(np.mean(y_tr))
        p_const050 = np.full(te_idx.size, 0.50, dtype=np.float64)
        p_cbr = np.full(te_idx.size, tr_base_rate, dtype=np.float64)

        x_tr_std = ortho.standardize_only(x_tr_raw, dates=d_tr)
        x_ca_std = ortho.standardize_only(x_ca_raw, dates=d_ca)
        x_te_std = ortho.standardize_only(x_te_raw, dates=d_te)

        rs1f_logit = fit_l2_logistic_regression(x_tr_std[:, [0]], y_tr, l2_lambda=logit_l2_lambda)
        rs1f_ca_z = rs1f_logit.predict_logit(x_ca_std[:, [0]])
        rs1f_platt = fit_platt_calibrator(rs1f_ca_z, y_ca, l2_lambda=platt_l2_lambda)
        p_rs1f = rs1f_platt.predict_proba(rs1f_logit.predict_logit(x_te_std[:, [0]]))

        fold_probs: dict[str, np.ndarray] = {
            "v2a_ortho_raw": p_v2a,
            "v2b_ortho_platt": p_v2b,
            "v2c_ortho_isotonic_pava": p_v2c,
            "v2d_ortho_temp_shrink": p_v2d,
            "CONST_050": p_const050,
            "CAUSAL_BASE_RATE": p_cbr,
            "SIMPLE_RS_SPY_1F": p_rs1f,
        }

        fold_brier: dict[str, float] = {}
        fold_bss: dict[str, float] = {}
        for m_id, p_vec in fold_probs.items():
            bs_m = brier_score(y_te, p_vec)
            fold_brier[m_id] = bs_m
            fold_bss[m_id] = 1.0 - bs_m / 0.25
            probs_chunks_by_model[m_id].append(p_vec)

        oos_obs_indices.extend(int(i) for i in te_idx)
        oos_fold_ids.extend([f.fold_id] * int(te_idx.size))

        fold_diagnostics.append(
            V2FoldDiagnostics(
                fold_id=f.fold_id,
                train_window=(str(f.train_start), str(f.train_end)),
                cal_window=(str(f.val_start), str(f.val_end)),
                test_window=(str(f.test_start), str(f.test_end)),
                n_train=int(tr_idx.size),
                n_purged_train=len(f.purged_train_indices),
                n_cal=int(ca_idx.size),
                n_purged_cal=len(f.purged_val_indices),
                n_embargoed=len(f.embargoed_indices),
                n_test=int(te_idx.size),
                effective_embargo_periods=f.effective_embargo_periods,
                max_train_resolve_date=max_tr_res,
                min_cal_signal_date=min_ca_sig,
                max_cal_resolve_date=max_ca_res,
                min_test_signal_date=min_te_sig,
                zero_label_overlap=fold_no_overlap,
                train_base_rate=tr_base_rate,
                cal_base_rate=float(np.mean(y_ca)),
                test_base_rate=float(np.mean(y_te)),
                orthogonalizer=ortho,
                base_logit_model=base_logit,
                platt_calibrator=platt_cal,
                isotonic_calibrator=iso_cal,
                temp_shrink_calibrator=temp_cal,
                simple_rs_1f_logit_model=rs1f_logit,
                simple_rs_1f_platt_calibrator=rs1f_platt,
                fold_brier_by_model=MappingProxyType(fold_brier),
                fold_bss_vs_const050_by_model=MappingProxyType(fold_bss),
            )
        )

    oos_idx_arr = np.asarray(oos_obs_indices, dtype=np.int64)
    # Since panel is sorted by (signal_date, symbol) and folds are strictly chronological,
    # oos_idx_arr is already sorted; sort explicitly to guarantee deterministic ordering.
    sort_ord = np.argsort(oos_idx_arr, kind="mergesort")
    oos_idx_sorted = oos_idx_arr[sort_ord]
    fold_ids_sorted = np.asarray(oos_fold_ids, dtype=np.int64)[sort_ord]

    y_oos = y_panel[oos_idx_sorted]
    r_oos_log = r_panel[oos_idx_sorted]
    r_oos_bps = r_oos_log * 1e4
    p_dates = tuple(panel_sig_dates[int(i)] for i in oos_idx_sorted)
    p_syms = tuple(panel_syms[int(i)] for i in oos_idx_sorted)

    probs_by_model: dict[str, np.ndarray] = {}
    for m_id in V2_ALL_MODEL_IDS:
        cat = np.concatenate(probs_chunks_by_model[m_id])[sort_ord]
        probs_by_model[m_id] = np.where(cat == 0.0, 0.0, cat)

    # Build whole-date daily OOS loss vectors (T_oos,) and 2D (T_oos, N_assets) matrices
    oos_dates = tuple(sorted(set(p_dates)))
    t_oos = len(oos_dates)
    n_syms = len(symbols)
    date_to_row = {d: idx for idx, d in enumerate(oos_dates)}

    obs_row_idx = np.asarray([date_to_row[d] for d in p_dates], dtype=np.int64)
    obs_col_idx = np.asarray([sym_to_col[s] for s in p_syms], dtype=np.int64)

    daily_counts = np.bincount(obs_row_idx, minlength=t_oos).astype(np.int64)
    safe_daily_counts = np.maximum(daily_counts, 1).astype(np.float64)

    present_mask_2d = np.zeros((t_oos, n_syms), dtype=bool)
    y_true_2d = np.full((t_oos, n_syms), np.nan, dtype=np.float64)
    r_target_bps_2d = np.zeros((t_oos, n_syms), dtype=np.float64)

    present_mask_2d[obs_row_idx, obs_col_idx] = True
    y_true_2d[obs_row_idx, obs_col_idx] = y_oos
    r_target_bps_2d[obs_row_idx, obs_col_idx] = r_oos_bps

    daily_brier_by_model: dict[str, np.ndarray] = {}
    daily_ll_by_model: dict[str, np.ndarray] = {}
    daily_net_bps_by_model: dict[str, np.ndarray] = {}
    probs_2d_by_model: dict[str, np.ndarray] = {}

    eps_ll = 1e-15
    for m_id in V2_ALL_MODEL_IDS:
        p_vec = probs_by_model[m_id]
        bs_obs = (p_vec - y_oos) ** 2
        p_clip = np.clip(p_vec, eps_ll, 1.0 - eps_ll)
        ll_obs = -(y_oos * np.log(p_clip) + (1.0 - y_oos) * np.log(1.0 - p_clip))
        dir_s = np.where(p_vec > 0.50, 1.0, np.where(p_vec < 0.50, -1.0, 0.0))
        net_obs = np.where(dir_s != 0.0, dir_s * r_oos_bps - cost_bps, 0.0)

        daily_brier_by_model[m_id] = np.bincount(obs_row_idx, weights=bs_obs, minlength=t_oos) / safe_daily_counts
        daily_ll_by_model[m_id] = np.bincount(obs_row_idx, weights=ll_obs, minlength=t_oos) / safe_daily_counts
        daily_net_bps_by_model[m_id] = np.bincount(obs_row_idx, weights=net_obs, minlength=t_oos) / safe_daily_counts

        p_mat = np.full((t_oos, n_syms), 0.50, dtype=np.float64)
        p_mat[obs_row_idx, obs_col_idx] = p_vec
        probs_2d_by_model[m_id] = p_mat

    # Baseline pooled proper scores for relative BSS & log-loss improvements
    bs_const050 = brier_score(y_oos, probs_by_model["CONST_050"])
    bs_cbr = brier_score(y_oos, probs_by_model["CAUSAL_BASE_RATE"])
    bs_rs1f = brier_score(y_oos, probs_by_model["SIMPLE_RS_SPY_1F"])

    ll_const050 = log_loss(y_oos, probs_by_model["CONST_050"])
    ll_cbr = log_loss(y_oos, probs_by_model["CAUSAL_BASE_RATE"])
    ll_rs1f = log_loss(y_oos, probs_by_model["SIMPLE_RS_SPY_1F"])

    cand_set = frozenset(V2_CANDIDATE_MODEL_IDS)
    summaries: dict[str, V2ModelCellSummary] = {}
    n_f = len(fold_diagnostics)

    for m_id in V2_ALL_MODEL_IDS:
        p_vec = probs_by_model[m_id]
        bs_m = brier_score(y_oos, p_vec)
        ll_m = log_loss(y_oos, p_vec)
        murphy_bin = murphy_brier_decomposition(y_oos, p_vec, round_decimals=2)
        murphy_raw = murphy_brier_decomposition(y_oos, p_vec, round_decimals=None)
        assert murphy_bin.identity_residual <= 1e-12
        assert murphy_raw.identity_residual <= 1e-12

        pos_folds = sum(
            1 for fd in fold_diagnostics if fd.fold_bss_vs_const050_by_model[m_id] > 0.0
        )
        pos_fold_ratio = float(pos_folds) / float(n_f) if n_f > 0 else 0.0

        abst = compute_v2_abstention_metrics(
            y_oos,
            p_vec,
            r_oos_bps,
            cost_bps=cost_bps,
            taus=abstention_taus,
        )

        summaries[m_id] = V2ModelCellSummary(
            model_id=m_id,
            is_candidate=(m_id in cand_set),
            brier_score=bs_m,
            log_loss=ll_m,
            bss_vs_const050=(1.0 - bs_m / bs_const050) if bs_const050 > 0.0 else math.nan,
            bss_vs_causal_base_rate=(1.0 - bs_m / bs_cbr) if bs_cbr > 0.0 else math.nan,
            bss_vs_simple_rs_1f=(1.0 - bs_m / bs_rs1f) if bs_rs1f > 0.0 else math.nan,
            log_loss_improvement_vs_const050=ll_const050 - ll_m,
            log_loss_improvement_vs_causal_base_rate=ll_cbr - ll_m,
            log_loss_improvement_vs_simple_rs_1f=ll_rs1f - ll_m,
            murphy=murphy_bin,
            murphy_unrounded=murphy_raw,
            oos_positive_fold_ratio_vs_const050=pos_fold_ratio,
            abstention_by_tau=MappingProxyType(abst),
        )

    p_bef_vals = [
        fd.orthogonalizer.pearson_rank_before.n_eff_participation_ratio
        for fd in fold_diagnostics
        if fd.orthogonalizer.pearson_rank_before.n_eff_participation_ratio is not None
    ]
    p_aft_vals = [
        fd.orthogonalizer.pearson_rank_after.n_eff_participation_ratio
        for fd in fold_diagnostics
        if fd.orthogonalizer.pearson_rank_after.n_eff_participation_ratio is not None
    ]
    sp_bef_vals = [
        fd.orthogonalizer.spearman_rank_before.n_eff_participation_ratio
        for fd in fold_diagnostics
        if fd.orthogonalizer.spearman_rank_before.n_eff_participation_ratio is not None
    ]
    sp_aft_vals = [
        fd.orthogonalizer.spearman_rank_after.n_eff_participation_ratio
        for fd in fold_diagnostics
        if fd.orthogonalizer.spearman_rank_after.n_eff_participation_ratio is not None
    ]

    mean_p_bef = float(np.mean(p_bef_vals)) if p_bef_vals else math.nan
    mean_p_aft = float(np.mean(p_aft_vals)) if p_aft_vals else math.nan
    mean_sp_bef = float(np.mean(sp_bef_vals)) if sp_bef_vals else None
    mean_sp_aft = float(np.mean(sp_aft_vals)) if sp_aft_vals else None
    mean_sp_gain = (
        (mean_sp_aft - mean_sp_bef)
        if (mean_sp_bef is not None and mean_sp_aft is not None)
        else None
    )

    return V2CellEvaluationResult(
        estimand=estimand,
        universe=universe,
        horizon_bars=h,
        status="EVALUATED",
        round_trip_cost_bps=cost_bps,
        n_symbols=n_syms,
        symbols=symbols,
        n_panel_rows_total=int(y_panel.size),
        exact_ties_excluded=ties_excluded,
        misaligned_resolve_excluded=misaligned_excluded,
        n_folds=n_f,
        embargo_bars=embargo_bars,
        zero_label_overlap=global_zero_overlap,
        folds=tuple(fold_diagnostics),
        n_oos_observations=int(y_oos.size),
        n_oos_dates=t_oos,
        oos_dates=oos_dates,
        panel_dates=p_dates,
        panel_symbols=p_syms,
        panel_fold_ids=fold_ids_sorted,
        y_true=y_oos,
        r_target_log=r_oos_log,
        r_target_bps=r_oos_bps,
        probs_by_model=MappingProxyType(probs_by_model),
        daily_brier_by_model=MappingProxyType(daily_brier_by_model),
        daily_log_loss_by_model=MappingProxyType(daily_ll_by_model),
        daily_net_bps_by_model=MappingProxyType(daily_net_bps_by_model),
        daily_obs_counts=daily_counts,
        probs_2d_by_model=MappingProxyType(probs_2d_by_model),
        y_true_2d=y_true_2d,
        r_target_bps_2d=r_target_bps_2d,
        present_mask_2d=present_mask_2d,
        oos_base_rate=float(np.mean(y_oos)),
        mean_train_base_rate=float(np.mean([fd.train_base_rate for fd in fold_diagnostics])),
        mean_effective_rank_pearson_before=mean_p_bef,
        mean_effective_rank_pearson_after=mean_p_aft,
        mean_effective_rank_gain_pearson=mean_p_aft - mean_p_bef,
        mean_effective_rank_spearman_before=mean_sp_bef,
        mean_effective_rank_spearman_after=mean_sp_aft,
        mean_effective_rank_gain_spearman=mean_sp_gain,
        ex_ante_train0_daily_brier_sigma=ex_ante_train0_brier_sigma,
        ex_ante_train0_daily_bss_sigma=ex_ante_train0_bss_sigma,
        model_summaries=MappingProxyType(summaries),
    )
