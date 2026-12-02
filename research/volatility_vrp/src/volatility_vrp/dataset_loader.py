"""F3-5 Strictly Causal Point-in-Time (PIT) Offline Dataset Loader for DR-1 Volatility/VRP.

Reads local canonical RTH daily Parquet artifacts, reconciled split events, and ORATS
IV30 summaries without network calls and without mutating any file on disk:
1. Auto-resolves ``data_root`` from an explicit path, local ``research/avwap_oracle``,
   or the git worktree common checkout when ``data/`` is gitignored in a worktree.
2. Computes deterministic ``data_snapshot_sha256`` over all inventoried input files
   (169 files: ``pilot_universe.json`` + 56 ``rth_1D`` + 56 ``*_splits`` + 56 ``orats_summaries``).
3. Enforces the sealed-holdout barrier (``max(loaded_date) < sealed_holdout_start``
   under ``phase == 'CONFIRMATORY'`` via ``enforce_holdout_barrier``).
4. Applies strictly prefix-causal forward share-equivalent stock-split adjustments
   using exclusively reconciled splits with ``safe_to_apply == True`` and
   ``effective_date <= trade_date`` (excluding holdout splits in confirmatory runs).
5. Quarantines corrupt or ticker-reuse pre-rename rows (e.g., ``META`` pre-``2022-06-09``:
   148 OHLCV rows and 227 ORATS rows) with explicit audit records and verifies
   ``validate_pit_invariants(..., strict_ohlc_envelope=True)``.
6. Aligns real ORATS ``iv_30d_summary_dec`` causally by ``(symbol, iv_date <= bar_date)``
   and ``updated_at_utc <= bar_close_utc`` with zero back-fill and
   ``max_iv_staleness_sessions = 5``.
7. Partitions instruments into ``US_FULL`` (44), ``US_INDEX`` (6 ETFs subset of ``US_FULL``),
   ``ADR_DUAL`` (12), and ``BYMA_LITE`` (0 -> ``DATA_UNAVAILABLE``) without double-counting
   physical rows or symbols in ``VolatilityDatasetAuditSummary``.
8. Validates and loads dual-sealed DR-1 pre-registration manifests via
   ``load_dr1_empirical_manifest`` (exact 20-field ``ExperimentManifest.from_dict()``,
   ``manifest_sha256``, ``envelope_sha256``, and ``owner_engine == 'DR-1'``).
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass
import datetime as dt
import hashlib
import json
import math
from pathlib import Path
import sys
from typing import Any, Literal, Mapping, Sequence

import polars as pl

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    REQUIRED_MANIFEST_FIELDS,
    ExperimentManifest,
    HoldoutBarrierBreachError,
    HoldoutBarrierResult,
    ManifestValidationError,
    PitValidationReport,
    compute_report_sha256,
    enforce_holdout_barrier,
    sanitize_strict_json,
    validate_pit_invariants,
)

from volatility_vrp.engine import (
    MAX_VOLATILITY_UTC_SEC_EXCLUSIVE,
    VOLATILITY_HORIZONS,
    VolatilityUniverse,
)
from volatility_vrp.pipeline import VolatilityAssetSeries

REGULAR_RTH_DURATION_SEC = 390 * 60  # 09:30 -> 16:00 ET (23,400s)
EARLY_RTH_DURATION_SEC = 210 * 60    # 09:30 -> 13:00 ET (12,600s)

# Canonical NYSE early-close dates (2020-2028) matching src/core/usHistorical.ts
NYSE_EARLY_CLOSE_DATES: frozenset[str] = frozenset(
    {
        "2020-11-27",
        "2020-12-24",
        "2021-11-26",
        "2022-11-25",
        "2023-07-03",
        "2023-11-24",
        "2024-07-03",
        "2024-11-29",
        "2024-12-24",
        "2025-07-03",
        "2025-11-28",
        "2025-12-24",
        "2026-11-27",
        "2026-12-24",
        "2027-11-26",
        "2028-07-03",
        "2028-11-24",
    }
)

# Verified CUSIP/ticker-reuse pre-rename cutoffs in the frozen 56-symbol pilot universe:
# Roundhill Ball Metaverse ETF traded under ticker "META" before Meta Platforms Inc.
# (MEGA_CAP US_EQUITY) adopted ticker "META" on 2022-06-09.
KNOWN_TICKER_REUSE_MIN_DATE: Mapping[str, str] = {
    "META": "2022-06-09",
}

ALL_DR1_UNIVERSES: tuple[VolatilityUniverse, ...] = (
    "US_FULL",
    "US_INDEX",
    "ADR_DUAL",
    "BYMA_LITE",
)

DEFAULT_MAX_IV_STALENESS_SESSIONS = 5
ORATS_IV30_TENOR_TRADING_DAYS = 21.0
ORATS_IV30_SOURCE_SPEC = "derivatives/orats_summaries/*.parquet:iv_30d_summary_dec"


@dataclass(frozen=True)
class QuarantinedRowRecord:
    """Traceable audit record for any excluded/quarantined raw bar or ORATS row."""

    symbol: str
    trade_date: str
    reason_code: str
    source: Literal["OHLCV", "ORATS_IV30"] = "OHLCV"


@dataclass(frozen=True)
class OratsIv30Observation:
    """Validated single-session ORATS IV30 summary observation (decimal annualized vol)."""

    trade_date: str
    iv30_dec: float
    updated_at_utc_sec: int | None
    updated_at_raw: str | None


@dataclass(frozen=True)
class UniverseIv30CoverageRecord:
    """Per-universe causal ORATS IV30 alignment coverage statistics."""

    universe: VolatilityUniverse
    admitted_sessions: int
    iv30_valid_sessions: int
    iv30_exact_date_sessions: int
    iv30_carried_sessions: int
    iv30_missing_sessions: int
    iv30_stale_dropped_sessions: int
    coverage_ratio: float | None
    status: Literal["AVAILABLE", "VRP_DATA_UNAVAILABLE", "DATA_UNAVAILABLE"]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "universe": self.universe,
                "admitted_sessions": self.admitted_sessions,
                "iv30_valid_sessions": self.iv30_valid_sessions,
                "iv30_exact_date_sessions": self.iv30_exact_date_sessions,
                "iv30_carried_sessions": self.iv30_carried_sessions,
                "iv30_missing_sessions": self.iv30_missing_sessions,
                "iv30_stale_dropped_sessions": self.iv30_stale_dropped_sessions,
                "coverage_ratio": self.coverage_ratio,
                "status": self.status,
            }
        )


@dataclass(frozen=True)
class SymbolMetadataRecord:
    """Survivorship, universe membership, and IV30 coverage metadata for an instrument."""

    symbol: str
    primary_universe: VolatilityUniverse
    universes: tuple[VolatilityUniverse, ...]
    asset_class: str
    stratum: str
    is_delisted: bool
    delisted_date: str | None
    bars_admitted: int
    date_min: str | None
    date_max: str | None
    iv30_valid_sessions: int = 0
    iv30_coverage_ratio: float | None = None

    @property
    def universe(self) -> VolatilityUniverse:
        """Backward-compatible primary universe accessor."""
        return self.primary_universe


@dataclass(frozen=True)
class VolatilityDatasetAuditSummary:
    """Mandatory F3-5 Phase 2.1 PIT ingestion, survivorship & ORATS IV30 audit summary."""

    data_snapshot_sha256: str
    data_root_resolved: str
    selection_mode: str
    symbols_loaded: int
    delisted_count: int
    date_min: str | None
    date_max: str | None
    rows_total: int
    rows_admitted: int
    rows_quarantined: int
    holdout_rows_excluded: int
    universes_available: tuple[str, ...]
    universes_unavailable: tuple[str, ...]
    inventoried_files_count: int = 0
    symbols_by_universe: Mapping[str, tuple[str, ...]] = ()  # type: ignore[assignment]
    delisted_symbols: tuple[str, ...] = ()
    quarantine_reason_counts: Mapping[str, int] = ()  # type: ignore[assignment]
    splits_total_rows: int = 0
    splits_pre_holdout_safe_count: int = 0
    splits_applied_in_window_count: int = 0
    splits_holdout_excluded_count: int = 0
    splits_unsafe_skipped_count: int = 0
    iv30_available: bool = False
    iv30_status: Literal["AVAILABLE", "VRP_DATA_UNAVAILABLE"] = "VRP_DATA_UNAVAILABLE"
    iv30_source: str = ORATS_IV30_SOURCE_SPEC
    max_iv_staleness_sessions: int = DEFAULT_MAX_IV_STALENESS_SESSIONS
    orats_rows_total: int = 0
    orats_rows_admitted: int = 0
    orats_rows_quarantined: int = 0
    orats_holdout_rows_excluded: int = 0
    orats_quarantine_reason_counts: Mapping[str, int] = ()  # type: ignore[assignment]
    orats_post_close_breaches: int = 0
    iv30_valid_sessions_total: int = 0
    iv30_exact_date_sessions_total: int = 0
    iv30_carried_sessions_total: int = 0
    iv30_missing_sessions_total: int = 0
    iv30_stale_dropped_sessions_total: int = 0
    iv30_coverage_ratio_total: float | None = None
    iv30_coverage_by_universe: Mapping[str, UniverseIv30CoverageRecord] = ()  # type: ignore[assignment]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "data_snapshot_sha256": self.data_snapshot_sha256,
                "data_root_resolved": self.data_root_resolved,
                "selection_mode": self.selection_mode,
                "symbols_loaded": self.symbols_loaded,
                "delisted_count": self.delisted_count,
                "date_min": self.date_min,
                "date_max": self.date_max,
                "rows_total": self.rows_total,
                "rows_admitted": self.rows_admitted,
                "rows_quarantined": self.rows_quarantined,
                "holdout_rows_excluded": self.holdout_rows_excluded,
                "universes_available": list(self.universes_available),
                "universes_unavailable": list(self.universes_unavailable),
                "inventoried_files_count": self.inventoried_files_count,
                "symbols_by_universe": {
                    str(k): list(v) for k, v in dict(self.symbols_by_universe).items()
                },
                "delisted_symbols": list(self.delisted_symbols),
                "quarantine_reason_counts": dict(self.quarantine_reason_counts),
                "splits_total_rows": self.splits_total_rows,
                "splits_pre_holdout_safe_count": self.splits_pre_holdout_safe_count,
                "splits_applied_in_window_count": self.splits_applied_in_window_count,
                "splits_holdout_excluded_count": self.splits_holdout_excluded_count,
                "splits_unsafe_skipped_count": self.splits_unsafe_skipped_count,
                "iv30_available": self.iv30_available,
                "iv30_status": self.iv30_status,
                "iv30_source": self.iv30_source,
                "max_iv_staleness_sessions": self.max_iv_staleness_sessions,
                "orats_rows_total": self.orats_rows_total,
                "orats_rows_admitted": self.orats_rows_admitted,
                "orats_rows_quarantined": self.orats_rows_quarantined,
                "orats_holdout_rows_excluded": self.orats_holdout_rows_excluded,
                "orats_quarantine_reason_counts": dict(self.orats_quarantine_reason_counts),
                "orats_post_close_breaches": self.orats_post_close_breaches,
                "iv30_valid_sessions_total": self.iv30_valid_sessions_total,
                "iv30_exact_date_sessions_total": self.iv30_exact_date_sessions_total,
                "iv30_carried_sessions_total": self.iv30_carried_sessions_total,
                "iv30_missing_sessions_total": self.iv30_missing_sessions_total,
                "iv30_stale_dropped_sessions_total": self.iv30_stale_dropped_sessions_total,
                "iv30_coverage_ratio_total": self.iv30_coverage_ratio_total,
                "iv30_coverage_by_universe": {
                    str(k): v.to_strict_json_dict()
                    for k, v in dict(self.iv30_coverage_by_universe).items()
                },
            }
        )


DatasetAuditSummary = VolatilityDatasetAuditSummary


@dataclass(frozen=True)
class LoadedVolatilityDataset:
    """Complete PIT-validated offline dataset partitioned by DR-1 universe."""

    audit_summary: VolatilityDatasetAuditSummary
    assets_by_universe: Mapping[VolatilityUniverse, tuple[VolatilityAssetSeries, ...]]
    symbol_metadata: Mapping[str, SymbolMetadataRecord]
    pit_reports_by_symbol: Mapping[str, PitValidationReport]
    quarantined_records: tuple[QuarantinedRowRecord, ...]
    orats_quarantined_records: tuple[QuarantinedRowRecord, ...]
    holdout_barrier_result: HoldoutBarrierResult
    orats_holdout_barrier_result: HoldoutBarrierResult


@dataclass(frozen=True)
class LoadedDr1Preregistration:
    """Cryptographically verified DR-1 empirical pre-registration manifest & envelope."""

    manifest: ExperimentManifest
    manifest_sha256: str
    envelope_sha256: str
    owner_engine: Literal["DR-1"]
    horizons: tuple[int, ...]
    universe_partitions: tuple[VolatilityUniverse, ...]
    hyperparameter_space_spec: Mapping[str, Any]
    minimum_relevant_effect: float
    minimum_relevant_effect_rationale: str
    nominal_alpha: float
    target_power: float
    multiplicity_procedure: str
    data_snapshot_version: str
    code_git_commit_sha: str
    baseline_model_id: str
    candidate_model_ids: tuple[str, ...]
    estimand: str
    label_spec_version: str
    null_hypothesis: str
    alternative_hypothesis: str
    date_range_train_val: tuple[str, str]
    date_range_sealed_holdout: tuple[str, str]
    survivorship_metadata: Mapping[str, Any]
    iv30_source: str
    envelope_dict: Mapping[str, Any]


def _resolve_git_common_repo_root(repo_root: Path) -> Path | None:
    """Resolve the main repository root when running inside a git worktree."""
    dot_git = repo_root / ".git"
    if not dot_git.is_file():
        return None
    try:
        content = dot_git.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    if not content.lower().startswith("gitdir:"):
        return None
    raw_gitdir = content.split(":", 1)[1].strip()
    gitdir = Path(raw_gitdir)
    if not gitdir.is_absolute():
        gitdir = (repo_root / gitdir).resolve()
    else:
        gitdir = gitdir.resolve()
    commondir_file = gitdir / "commondir"
    if not commondir_file.is_file():
        return None
    try:
        raw_common = commondir_file.read_text(encoding="utf-8").strip()
    except OSError:
        return None
    common_git_dir = Path(raw_common)
    if not common_git_dir.is_absolute():
        common_git_dir = (gitdir / common_git_dir).resolve()
    else:
        common_git_dir = common_git_dir.resolve()
    return common_git_dir.parent


def default_oracle_data_root() -> Path:
    """Resolve the default read-only ``research/avwap_oracle`` root (with worktree fallback)."""
    pkg_research_dir = Path(__file__).resolve().parents[3]
    local_root = (pkg_research_dir / "avwap_oracle").resolve()
    if (local_root / "data" / "canonical" / "rth_1D").is_dir():
        return local_root

    repo_root = pkg_research_dir.parent
    common_repo_root = _resolve_git_common_repo_root(repo_root)
    if common_repo_root is not None:
        common_oracle = (common_repo_root / "research" / "avwap_oracle").resolve()
        if (common_oracle / "data" / "canonical" / "rth_1D").is_dir():
            return common_oracle

    return local_root


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


def compute_data_snapshot_sha256(data_root: Path) -> tuple[str, int, dict[str, str]]:
    """Compute deterministic RFC-8259 SHA-256 over all inventoried DR-1 local data files."""
    root = Path(data_root).resolve()
    rel_paths: list[str] = []

    uni_cfg = root / "config" / "pilot_universe.json"
    if uni_cfg.is_file():
        rel_paths.append(uni_cfg.relative_to(root).as_posix())

    rth_1d_dir = root / "data" / "canonical" / "rth_1D"
    if rth_1d_dir.is_dir():
        for p in sorted(rth_1d_dir.glob("*.parquet")):
            rel_paths.append(p.relative_to(root).as_posix())

    splits_dir = root / "data" / "events" / "corporate_actions"
    if splits_dir.is_dir():
        for p in sorted(splits_dir.glob("*_splits.parquet")):
            rel_paths.append(p.relative_to(root).as_posix())

    orats_dir = root / "data" / "derivatives" / "orats_summaries"
    if orats_dir.is_dir():
        for p in sorted(orats_dir.glob("*.parquet")):
            rel_paths.append(p.relative_to(root).as_posix())

    byma_1d_dir = root / "data" / "canonical" / "byma_rth_1D"
    if byma_1d_dir.is_dir():
        for p in sorted(byma_1d_dir.glob("*.parquet")):
            rel_paths.append(p.relative_to(root).as_posix())

    file_hashes: dict[str, str] = {}
    for rel in sorted(set(rel_paths)):
        file_hashes[rel] = _sha256_file(root / rel)

    canonical_bytes = json.dumps(
        file_hashes, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")
    return hashlib.sha256(canonical_bytes).hexdigest(), len(file_hashes), file_hashes


def _map_instrument_to_dr1_universes(
    inst: Mapping[str, Any],
) -> tuple[VolatilityUniverse, tuple[VolatilityUniverse, ...]]:
    """Map a ``pilot_universe.json`` instrument to primary universe and all DR-1 partitions."""
    asset_class = str(inst.get("asset_class", "")).strip().upper()
    stratum = str(inst.get("stratum", "")).strip().upper()
    if asset_class == "BYMA_LITE" or stratum == "BYMA_LITE":
        return "BYMA_LITE", ("BYMA_LITE",)
    if asset_class == "US_ADR" or stratum == "US_ADR":
        return "ADR_DUAL", ("ADR_DUAL",)
    if asset_class == "US_ETF" or stratum == "US_ETF":
        return "US_FULL", ("US_FULL", "US_INDEX")
    return "US_FULL", ("US_FULL",)


def _load_causal_splits_for_symbol(
    splits_path: Path,
    *,
    sealed_holdout_start: str,
    allow_holdout: bool,
) -> tuple[list[tuple[str, float]], dict[str, int]]:
    """Load verified ``(effective_date, split_to / split_from)`` pairs without future leakage."""
    stats = {
        "total_rows": 0,
        "pre_holdout_safe": 0,
        "holdout_excluded": 0,
        "unsafe_skipped": 0,
    }
    if not splits_path.is_file():
        return [], stats
    df = pl.read_parquet(splits_path)
    stats["total_rows"] = df.height
    if df.height == 0:
        return [], stats

    events_by_date: dict[str, float] = {}
    for row in df.iter_rows(named=True):
        if not bool(row.get("safe_to_apply", False)):
            stats["unsafe_skipped"] += 1
            continue
        eff_date = str(row.get("effective_date") or "")[:10]
        if not eff_date:
            stats["unsafe_skipped"] += 1
            continue
        if not allow_holdout and eff_date >= sealed_holdout_start:
            stats["holdout_excluded"] += 1
            continue
        sf_raw = row.get("split_from_canonical")
        st_raw = row.get("split_to_canonical")
        if sf_raw is None or st_raw is None:
            stats["unsafe_skipped"] += 1
            continue
        sf = float(sf_raw)
        st = float(st_raw)
        if not (math.isfinite(sf) and math.isfinite(st) and sf > 0.0 and st > 0.0):
            stats["unsafe_skipped"] += 1
            continue
        stats["pre_holdout_safe"] += 1
        events_by_date[eff_date] = st / sf

    return sorted(events_by_date.items(), key=lambda item: item[0]), stats


def _parse_iso_utc_timestamp(raw_val: Any) -> int | None:
    if raw_val is None or isinstance(raw_val, bool):
        return None
    if isinstance(raw_val, (int, float)) and math.isfinite(float(raw_val)):
        iv = int(raw_val)
        return iv if 0 < iv < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE else None
    text = str(raw_val).strip()
    if not text:
        return None
    try:
        parsed = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    ts_sec = int(parsed.timestamp())
    return ts_sec if 0 < ts_sec < MAX_VOLATILITY_UTC_SEC_EXCLUSIVE else None


def assert_bars_respect_holdout_barrier(
    bars_or_dates: Sequence[Any],
    *,
    phase: str,
    sealed_holdout_start: str,
    allow_holdout: bool = False,
) -> HoldoutBarrierResult:
    """Enforce ``validation_harness.enforce_holdout_barrier`` and confirmatory date bound."""
    extracted_dates: list[str] = []
    for item in bars_or_dates:
        if isinstance(item, Mapping):
            extracted_dates.append(str(item["trade_date"]))
        else:
            extracted_dates.append(str(item))

    hb = enforce_holdout_barrier(
        extracted_dates,
        sealed_holdout_start,
        phase=phase,
        allow_holdout=allow_holdout,
    )
    if phase == "CONFIRMATORY" or not allow_holdout:
        assert len(hb.holdout_indices) == 0, (
            f"Holdout indices non-empty ({len(hb.holdout_indices)}) under phase={phase!r}"
        )
        if extracted_dates:
            max_loaded_date = max(extracted_dates)
            assert max_loaded_date < sealed_holdout_start, (
                f"Confirmatory holdout barrier violated: max(loaded_date)={max_loaded_date!r} "
                f">= sealed_holdout_start={sealed_holdout_start!r}"
            )
    return hb


def _ingest_single_symbol_parquet(
    *,
    symbol: str,
    parquet_path: Path,
    splits_path: Path,
    phase: str,
    sealed_holdout_start: str,
    allow_holdout: bool,
    fail_on_holdout_rows_in_file: bool,
    ticker_reuse_min_date: Mapping[str, str],
) -> tuple[list[dict[str, Any]], int, int, list[QuarantinedRowRecord], dict[str, int]]:
    """Read, partition holdout, quarantine corrupt/pre-rename rows, and causally adjust splits."""
    df = pl.read_parquet(parquet_path)
    if "ts_open_utc_s" in df.columns:
        df = df.sort("ts_open_utc_s")
    raw_rows = df.to_dicts()
    rows_total = len(raw_rows)

    if fail_on_holdout_rows_in_file:
        assert_bars_respect_holdout_barrier(
            [str(r.get("trade_date", "")) for r in raw_rows],
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=allow_holdout,
        )

    pre_holdout_raw: list[dict[str, Any]] = []
    holdout_excluded = 0
    for r in raw_rows:
        td = str(r.get("trade_date") or "")[:10]
        if not allow_holdout and td >= sealed_holdout_start:
            holdout_excluded += 1
            continue
        if allow_holdout and phase == "HOLD_OUT_EVALUATION" and td < sealed_holdout_start:
            continue
        pre_holdout_raw.append(r)

    min_entity_date = ticker_reuse_min_date.get(symbol)
    quarantined: list[QuarantinedRowRecord] = []
    candidate_rows: list[dict[str, Any]] = []

    for r in pre_holdout_raw:
        td = str(r.get("trade_date") or "")[:10]
        if not td or len(td) != 10:
            quarantined.append(
                QuarantinedRowRecord(symbol, td or "<missing>", "INVALID_TRADE_DATE", "OHLCV")
            )
            continue
        if min_entity_date is not None and td < min_entity_date:
            quarantined.append(
                QuarantinedRowRecord(
                    symbol,
                    td,
                    f"TICKER_REUSE_ENTITY_MISMATCH_PRE_{min_entity_date.replace('-', '_')}",
                    "OHLCV",
                )
            )
            continue

        ts_open_raw = r.get("ts_open_utc_s", r.get("timestamp_utc_sec", r.get("timestampUtcSec")))
        if isinstance(ts_open_raw, bool) or not isinstance(ts_open_raw, int):
            quarantined.append(QuarantinedRowRecord(symbol, td, "INVALID_UTC_SECONDS_TYPE", "OHLCV"))
            continue
        if ts_open_raw <= 0 or ts_open_raw >= MAX_VOLATILITY_UTC_SEC_EXCLUSIVE:
            quarantined.append(
                QuarantinedRowRecord(symbol, td, "INVALID_OR_MILLISECOND_TIMESTAMP", "OHLCV")
            )
            continue

        rth_dur = EARLY_RTH_DURATION_SEC if td in NYSE_EARLY_CLOSE_DATES else REGULAR_RTH_DURATION_SEC
        ts_close = int(ts_open_raw) + rth_dur if "ts_open_utc_s" in r else int(ts_open_raw)
        if ts_close <= 0 or ts_close >= MAX_VOLATILITY_UTC_SEC_EXCLUSIVE:
            quarantined.append(QuarantinedRowRecord(symbol, td, "INVALID_CLOSE_UTC_SECONDS", "OHLCV"))
            continue

        o_raw = r.get("o", r.get("open"))
        h_raw = r.get("h", r.get("high"))
        l_raw = r.get("l", r.get("low"))
        c_raw = r.get("c", r.get("close"))
        w_raw = r.get("W", r.get("volume"))
        mu_raw = r.get("mu", r.get("vw"))

        vals_ok = True
        for px in (o_raw, h_raw, l_raw, c_raw):
            if px is None or isinstance(px, bool) or not math.isfinite(float(px)) or float(px) <= 0.0:
                vals_ok = False
                break
        if not vals_ok:
            quarantined.append(QuarantinedRowRecord(symbol, td, "NON_POSITIVE_OR_NAN_OHLC", "OHLCV"))
            continue

        if w_raw is None or isinstance(w_raw, bool) or not math.isfinite(float(w_raw)) or float(w_raw) < 0.0:
            quarantined.append(QuarantinedRowRecord(symbol, td, "NEGATIVE_OR_NAN_VOLUME", "OHLCV"))
            continue

        o_f, h_f, l_f, c_f, w_f = float(o_raw), float(h_raw), float(l_raw), float(c_raw), float(w_raw)
        if h_f < l_f or h_f < max(o_f, c_f) or l_f > min(o_f, c_f):
            quarantined.append(QuarantinedRowRecord(symbol, td, "OHLC_ENVELOPE_VIOLATION", "OHLCV"))
            continue

        if candidate_rows and ts_close <= int(candidate_rows[-1]["timestamp_utc_sec"]):
            quarantined.append(QuarantinedRowRecord(symbol, td, "NON_MONOTONIC_TIMESTAMP", "OHLCV"))
            continue

        candidate_rows.append(
            {
                "trade_date": td,
                "timestamp_utc_sec": ts_close,
                "open_raw": o_f,
                "high_raw": h_f,
                "low_raw": l_f,
                "close_raw": c_f,
                "volume_raw": w_f,
                "vw_raw": (
                    float(mu_raw)
                    if (
                        mu_raw is not None
                        and not isinstance(mu_raw, bool)
                        and math.isfinite(float(mu_raw))
                        and float(mu_raw) > 0.0
                    )
                    else None
                ),
            }
        )

    # Apply strictly causal forward share-equivalent split multiplier (depends ONLY on splits <= td)
    splits, split_stats = _load_causal_splits_for_symbol(
        splits_path,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )
    sp_ptr = 0
    cum_mult = 1.0
    applied_in_window = 0
    first_td = candidate_rows[0]["trade_date"] if candidate_rows else ""

    normalized_bars: list[dict[str, Any]] = []
    for idx, row in enumerate(candidate_rows):
        td = str(row["trade_date"])
        if idx == 0:
            while sp_ptr < len(splits) and splits[sp_ptr][0] <= first_td:
                sp_ptr += 1
        else:
            while sp_ptr < len(splits) and splits[sp_ptr][0] <= td:
                cum_mult *= splits[sp_ptr][1]
                applied_in_window += 1
                sp_ptr += 1

        ts_sec = int(row["timestamp_utc_sec"])
        bar_dict: dict[str, Any] = {
            "trade_date": td,
            "timestamp_utc_sec": ts_sec,
            "timestampUtcSec": ts_sec,
            "open": float(row["open_raw"]) * cum_mult,
            "high": float(row["high_raw"]) * cum_mult,
            "low": float(row["low_raw"]) * cum_mult,
            "close": float(row["close_raw"]) * cum_mult,
            "volume": float(row["volume_raw"]) / cum_mult,
            "bar_closed": True,
            "effective_avail_utc": ts_sec,
            "emit_utc": ts_sec,
            "iv30": None,
            "iv30_trade_date": None,
            "iv30_staleness_sessions": None,
            "iv30_tenor_trading_days": None,
        }
        if row["vw_raw"] is not None:
            bar_dict["vw"] = float(row["vw_raw"]) * cum_mult
        normalized_bars.append(bar_dict)

    split_stats["applied_in_window"] = applied_in_window
    assert_bars_respect_holdout_barrier(
        normalized_bars,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )
    return normalized_bars, rows_total, holdout_excluded, quarantined, split_stats


def _ingest_single_symbol_orats_iv30(
    *,
    symbol: str,
    orats_path: Path,
    phase: str,
    sealed_holdout_start: str,
    allow_holdout: bool,
    fail_on_holdout_rows_in_file: bool,
    ticker_reuse_min_date: Mapping[str, str],
) -> tuple[list[OratsIv30Observation], int, int, list[QuarantinedRowRecord]]:
    """Read, partition holdout, and PIT-quarantine ORATS ``iv_30d_summary_dec`` observations."""
    if not orats_path.is_file():
        return [], 0, 0, []

    df = pl.read_parquet(orats_path)
    if "trade_date" in df.columns:
        df = df.sort("trade_date")
    raw_rows = df.to_dicts()
    rows_total = len(raw_rows)

    if fail_on_holdout_rows_in_file:
        assert_bars_respect_holdout_barrier(
            [str(r.get("trade_date", "")) for r in raw_rows],
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=allow_holdout,
        )

    min_entity_date = ticker_reuse_min_date.get(symbol)
    holdout_excluded = 0
    quarantined: list[QuarantinedRowRecord] = []
    admitted_by_date: dict[str, OratsIv30Observation] = {}

    for r in raw_rows:
        td = str(r.get("trade_date") or "")[:10]
        if not allow_holdout and td >= sealed_holdout_start:
            holdout_excluded += 1
            continue
        if allow_holdout and phase == "HOLD_OUT_EVALUATION" and td < sealed_holdout_start:
            continue

        if not td or len(td) != 10:
            quarantined.append(
                QuarantinedRowRecord(symbol, td or "<missing>", "INVALID_TRADE_DATE", "ORATS_IV30")
            )
            continue
        if min_entity_date is not None and td < min_entity_date:
            quarantined.append(
                QuarantinedRowRecord(
                    symbol,
                    td,
                    f"TICKER_REUSE_ENTITY_MISMATCH_PRE_{min_entity_date.replace('-', '_')}",
                    "ORATS_IV30",
                )
            )
            continue

        iv_raw = r.get("iv_30d_summary_dec", r.get("iv_30d_dec", r.get("iv30")))
        if iv_raw is None or isinstance(iv_raw, bool) or not math.isfinite(float(iv_raw)) or float(iv_raw) <= 0.0:
            quarantined.append(
                QuarantinedRowRecord(symbol, td, "NON_POSITIVE_OR_NAN_IV30", "ORATS_IV30")
            )
            continue

        upd_raw = r.get("updated_at_raw")
        upd_ts = _parse_iso_utc_timestamp(upd_raw) if upd_raw is not None else None
        if upd_raw is not None and str(upd_raw).strip() and upd_ts is None:
            quarantined.append(
                QuarantinedRowRecord(symbol, td, "INVALID_ORATS_UPDATED_AT", "ORATS_IV30")
            )
            continue

        if td in admitted_by_date:
            quarantined.append(
                QuarantinedRowRecord(symbol, td, "DUPLICATE_ORATS_TRADE_DATE", "ORATS_IV30")
            )
            continue

        admitted_by_date[td] = OratsIv30Observation(
            trade_date=td,
            iv30_dec=float(iv_raw),
            updated_at_utc_sec=upd_ts,
            updated_at_raw=str(upd_raw) if upd_raw is not None else None,
        )

    observations = [admitted_by_date[d] for d in sorted(admitted_by_date.keys())]
    assert_bars_respect_holdout_barrier(
        [obs.trade_date for obs in observations],
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )
    return observations, rows_total, holdout_excluded, quarantined


def align_orats_iv30_causally(
    bars: Sequence[Mapping[str, Any]],
    orats_observations: Sequence[OratsIv30Observation],
    *,
    max_iv_staleness_sessions: int = DEFAULT_MAX_IV_STALENESS_SESSIONS,
    tenor_trading_days: float = ORATS_IV30_TENOR_TRADING_DAYS,
) -> tuple[tuple[dict[str, Any], ...], dict[str, int]]:
    """Attach ORATS ``iv30`` causally by ``iv_date <= bar_date`` with zero back-fill.

    Never mutates ``bars``. Enforces:
    - ``iv_date <= bar_date`` (zero look-ahead)
    - ``updated_at_utc_sec <= bar_close_utc_sec`` whenever ``updated_at_utc_sec`` is present
    - ``staleness_sessions <= max_iv_staleness_sessions`` (else sets ``iv30 = None``)
    """
    if max_iv_staleness_sessions < 0:
        raise ValueError(f"max_iv_staleness_sessions must be >= 0, got {max_iv_staleness_sessions!r}")

    sorted_obs = sorted(orats_observations, key=lambda o: o.trade_date)
    obs_dates = [o.trade_date for o in sorted_obs]
    bar_dates = [str(b["trade_date"]) for b in bars]
    bar_date_to_idx = {d: i for i, d in enumerate(bar_dates)}

    stats = {
        "valid_sessions": 0,
        "exact_date_sessions": 0,
        "carried_sessions": 0,
        "missing_sessions": 0,
        "stale_dropped_sessions": 0,
        "post_close_breaches": 0,
    }

    aligned: list[dict[str, Any]] = []
    for idx, bar in enumerate(bars):
        row = dict(bar)
        bd = bar_dates[idx]
        bar_close_utc = int(row["timestampUtcSec"])

        pos = bisect_right(obs_dates, bd) - 1
        # Enforce strict intra-session causality if updated_at_utc_sec is present
        while pos >= 0:
            cand = sorted_obs[pos]
            if cand.updated_at_utc_sec is not None and cand.updated_at_utc_sec > bar_close_utc:
                if cand.trade_date == bd:
                    stats["post_close_breaches"] += 1
                pos -= 1
                continue
            break

        if pos < 0:
            row["iv30"] = None
            row["iv30_trade_date"] = None
            row["iv30_staleness_sessions"] = None
            row["iv30_tenor_trading_days"] = None
            stats["missing_sessions"] += 1
            aligned.append(row)
            continue

        chosen = sorted_obs[pos]
        if chosen.trade_date == bd:
            staleness = 0
        elif chosen.trade_date in bar_date_to_idx:
            staleness = idx - bar_date_to_idx[chosen.trade_date]
        else:
            prev_bar_idx = bisect_right(bar_dates, chosen.trade_date) - 1
            if prev_bar_idx >= 0:
                staleness = idx - prev_bar_idx
            else:
                # Observation preceded the symbol's first admitted bar
                day_gap = (
                    dt.date.fromisoformat(bar_dates[0]) - dt.date.fromisoformat(chosen.trade_date)
                ).days
                staleness = idx + max(1, day_gap)

        if staleness > max_iv_staleness_sessions or not (
            math.isfinite(chosen.iv30_dec) and chosen.iv30_dec > 0.0
        ):
            row["iv30"] = None
            row["iv30_trade_date"] = None
            row["iv30_staleness_sessions"] = None
            row["iv30_tenor_trading_days"] = None
            stats["missing_sessions"] += 1
            if staleness > max_iv_staleness_sessions:
                stats["stale_dropped_sessions"] += 1
        else:
            row["iv30"] = float(chosen.iv30_dec)
            row["iv30_trade_date"] = chosen.trade_date
            row["iv30_staleness_sessions"] = int(staleness)
            row["iv30_tenor_trading_days"] = float(tenor_trading_days)
            stats["valid_sessions"] += 1
            if staleness == 0:
                stats["exact_date_sessions"] += 1
            else:
                stats["carried_sessions"] += 1

        aligned.append(row)

    return tuple(aligned), stats


def _compute_universe_iv30_coverage(
    universe: VolatilityUniverse,
    assets: Sequence[VolatilityAssetSeries],
    stale_dropped_by_symbol: Mapping[str, int],
) -> UniverseIv30CoverageRecord:
    admitted = 0
    valid = 0
    exact = 0
    carried = 0
    missing = 0
    stale_dropped = 0
    for asset in assets:
        stale_dropped += int(stale_dropped_by_symbol.get(asset.symbol, 0))
        for bar in asset.bars:
            admitted += 1
            iv = bar.get("iv30")
            if iv is not None and not isinstance(iv, bool) and math.isfinite(float(iv)) and float(iv) > 0.0:
                valid += 1
                if bar.get("iv30_staleness_sessions") == 0:
                    exact += 1
                else:
                    carried += 1
            else:
                missing += 1

    if admitted == 0:
        return UniverseIv30CoverageRecord(
            universe=universe,
            admitted_sessions=0,
            iv30_valid_sessions=0,
            iv30_exact_date_sessions=0,
            iv30_carried_sessions=0,
            iv30_missing_sessions=0,
            iv30_stale_dropped_sessions=0,
            coverage_ratio=None,
            status="DATA_UNAVAILABLE",
        )

    return UniverseIv30CoverageRecord(
        universe=universe,
        admitted_sessions=admitted,
        iv30_valid_sessions=valid,
        iv30_exact_date_sessions=exact,
        iv30_carried_sessions=carried,
        iv30_missing_sessions=missing,
        iv30_stale_dropped_sessions=stale_dropped,
        coverage_ratio=float(valid) / float(admitted),
        status="AVAILABLE" if valid > 0 else "VRP_DATA_UNAVAILABLE",
    )


def load_pit_volatility_dataset(
    *,
    data_root: Path | None = None,
    phase: str = "CONFIRMATORY",
    sealed_holdout_start: str = "2026-05-28",
    allow_holdout: bool | None = None,
    symbols_filter: Sequence[str] | None = None,
    universes_requested: Sequence[VolatilityUniverse] = ALL_DR1_UNIVERSES,
    fail_on_holdout_rows_in_file: bool = False,
    ticker_reuse_min_date: Mapping[str, str] = KNOWN_TICKER_REUSE_MIN_DATE,
    max_iv_staleness_sessions: int = DEFAULT_MAX_IV_STALENESS_SESSIONS,
) -> LoadedVolatilityDataset:
    """Load real daily OHLCV + causal splits + ORATS IV30 series with strict PIT guarantees."""
    if allow_holdout is None:
        effective_allow_holdout = phase == "HOLD_OUT_EVALUATION"
    else:
        effective_allow_holdout = bool(allow_holdout)

    if effective_allow_holdout and phase != "HOLD_OUT_EVALUATION":
        raise HoldoutBarrierBreachError(
            f"allow_holdout=True is strictly forbidden when phase={phase!r}"
        )

    root = (Path(data_root) if data_root is not None else default_oracle_data_root()).resolve()
    uni_path = root / "config" / "pilot_universe.json"
    if not uni_path.is_file():
        raise FileNotFoundError(f"Universe configuration file not found: {uni_path}")

    snap_sha, inv_count, _ = compute_data_snapshot_sha256(root)
    uni_cfg = json.loads(uni_path.read_text(encoding="utf-8"))
    selection_mode = str(uni_cfg.get("selection_mode", "RETROSPECTIVE_QUOTA"))
    instruments: list[Mapping[str, Any]] = list(uni_cfg.get("instruments", []))

    filter_set = (
        {s.strip().upper() for s in symbols_filter if s.strip()}
        if symbols_filter is not None
        else None
    )
    requested_unis = tuple(universes_requested)
    requested_set = set(requested_unis)

    rth_1d_dir = root / "data" / "canonical" / "rth_1D"
    byma_1d_dir = root / "data" / "canonical" / "byma_rth_1D"
    splits_dir = root / "data" / "events" / "corporate_actions"
    orats_dir = root / "data" / "derivatives" / "orats_summaries"

    raw_by_universe: dict[VolatilityUniverse, list[VolatilityAssetSeries]] = {
        u: [] for u in requested_unis
    }
    symbol_meta: dict[str, SymbolMetadataRecord] = {}
    pit_reports: dict[str, PitValidationReport] = {}
    all_quarantined: list[QuarantinedRowRecord] = []
    all_orats_quarantined: list[QuarantinedRowRecord] = []
    all_loaded_dates: list[str] = []
    all_orats_loaded_dates: list[str] = []
    stale_dropped_by_symbol: dict[str, int] = {}

    rows_total = 0
    rows_admitted = 0
    holdout_excluded_total = 0

    splits_total_rows = 0
    splits_pre_holdout_safe = 0
    splits_applied_in_window = 0
    splits_holdout_excluded = 0
    splits_unsafe_skipped = 0

    orats_rows_total = 0
    orats_rows_admitted = 0
    orats_holdout_excluded = 0
    orats_post_close_breaches = 0
    iv30_valid_total = 0
    iv30_exact_total = 0
    iv30_carried_total = 0
    iv30_missing_total = 0
    iv30_stale_dropped_total = 0

    def _ingest_physical_symbol(
        sym: str,
        pq_path: Path,
        primary_uni: VolatilityUniverse,
        member_unis: tuple[VolatilityUniverse, ...],
        asset_class: str,
        stratum: str,
        is_delisted: bool,
        delisted_date: str | None,
    ) -> None:
        nonlocal rows_total, rows_admitted, holdout_excluded_total
        nonlocal splits_total_rows, splits_pre_holdout_safe, splits_applied_in_window
        nonlocal splits_holdout_excluded, splits_unsafe_skipped
        nonlocal orats_rows_total, orats_rows_admitted, orats_holdout_excluded
        nonlocal orats_post_close_breaches, iv30_valid_total, iv30_exact_total
        nonlocal iv30_carried_total, iv30_missing_total, iv30_stale_dropped_total

        sym_bars, sym_total, sym_ho_excl, sym_quar, sp_stats = _ingest_single_symbol_parquet(
            symbol=sym,
            parquet_path=pq_path,
            splits_path=splits_dir / f"{sym}_splits.parquet",
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=effective_allow_holdout,
            fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
            ticker_reuse_min_date=ticker_reuse_min_date,
        )
        rows_total += sym_total
        holdout_excluded_total += sym_ho_excl
        all_quarantined.extend(sym_quar)

        splits_total_rows += sp_stats["total_rows"]
        splits_pre_holdout_safe += sp_stats["pre_holdout_safe"]
        splits_applied_in_window += sp_stats["applied_in_window"]
        splits_holdout_excluded += sp_stats["holdout_excluded"]
        splits_unsafe_skipped += sp_stats["unsafe_skipped"]

        orats_obs, o_total, o_ho_excl, o_quar = _ingest_single_symbol_orats_iv30(
            symbol=sym,
            orats_path=orats_dir / f"{sym}.parquet",
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=effective_allow_holdout,
            fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
            ticker_reuse_min_date=ticker_reuse_min_date,
        )
        orats_rows_total += o_total
        orats_rows_admitted += len(orats_obs)
        orats_holdout_excluded += o_ho_excl
        all_orats_quarantined.extend(o_quar)
        all_orats_loaded_dates.extend(o.trade_date for o in orats_obs)

        if not sym_bars:
            return

        aligned_bars, iv_stats = align_orats_iv30_causally(
            sym_bars,
            orats_obs,
            max_iv_staleness_sessions=max_iv_staleness_sessions,
            tenor_trading_days=ORATS_IV30_TENOR_TRADING_DAYS,
        )

        pit_rep = validate_pit_invariants(aligned_bars, strict_ohlc_envelope=True)
        if not pit_rep.valid:
            raise RuntimeError(
                f"PIT validation failed after quarantine for symbol {sym!r}: {pit_rep.violation_counts}"
            )

        pit_reports[sym] = pit_rep
        rows_admitted += len(aligned_bars)
        sym_dates = [str(b["trade_date"]) for b in aligned_bars]
        all_loaded_dates.extend(sym_dates)

        orats_post_close_breaches += iv_stats["post_close_breaches"]
        iv30_valid_total += iv_stats["valid_sessions"]
        iv30_exact_total += iv_stats["exact_date_sessions"]
        iv30_carried_total += iv_stats["carried_sessions"]
        iv30_missing_total += iv_stats["missing_sessions"]
        iv30_stale_dropped_total += iv_stats["stale_dropped_sessions"]
        stale_dropped_by_symbol[sym] = iv_stats["stale_dropped_sessions"]

        asset_series = VolatilityAssetSeries(symbol=sym, bars=aligned_bars)
        assigned_unis: list[VolatilityUniverse] = []
        for u in member_unis:
            if u in raw_by_universe:
                raw_by_universe[u].append(asset_series)
                assigned_unis.append(u)

        symbol_meta[sym] = SymbolMetadataRecord(
            symbol=sym,
            primary_universe=primary_uni,
            universes=tuple(assigned_unis),
            asset_class=asset_class,
            stratum=stratum,
            is_delisted=is_delisted,
            delisted_date=delisted_date,
            bars_admitted=len(aligned_bars),
            date_min=min(sym_dates),
            date_max=max(sym_dates),
            iv30_valid_sessions=iv_stats["valid_sessions"],
            iv30_coverage_ratio=(
                float(iv_stats["valid_sessions"]) / float(len(aligned_bars))
                if len(aligned_bars) > 0
                else None
            ),
        )

    # 1. Ingest each physical instrument from pilot_universe.json exactly ONCE
    for inst in instruments:
        sym = str(inst["ticker"]).strip().upper()
        if filter_set is not None and sym not in filter_set:
            continue
        primary_uni, member_unis = _map_instrument_to_dr1_universes(inst)
        if not any(u in requested_set for u in member_unis):
            continue

        base_dir = byma_1d_dir if primary_uni == "BYMA_LITE" else rth_1d_dir
        pq_path = base_dir / f"{sym}.parquet"
        if not pq_path.is_file():
            continue

        _ingest_physical_symbol(
            sym=sym,
            pq_path=pq_path,
            primary_uni=primary_uni,
            member_unis=member_unis,
            asset_class=str(inst.get("asset_class", "")),
            stratum=str(inst.get("stratum", "")),
            is_delisted=bool(inst.get("is_delisted", False)),
            delisted_date=str(inst["delisted_date"]) if inst.get("delisted_date") else None,
        )

    # 2. Check standalone BYMA_LITE directory (0 files on disk -> DATA_UNAVAILABLE; zero fabrication)
    if (
        "BYMA_LITE" in raw_by_universe
        and len(raw_by_universe["BYMA_LITE"]) == 0
        and byma_1d_dir.is_dir()
    ):
        for pq_path in sorted(byma_1d_dir.glob("*.parquet")):
            sym = pq_path.stem.upper()
            if filter_set is not None and sym not in filter_set:
                continue
            if sym in symbol_meta:
                continue
            _ingest_physical_symbol(
                sym=sym,
                pq_path=pq_path,
                primary_uni="BYMA_LITE",
                member_unis=("BYMA_LITE",),
                asset_class="BYMA_LITE",
                stratum="BYMA_LITE",
                is_delisted=False,
                delisted_date=None,
            )

    # 3. Global holdout barrier verification across EVERY admitted OHLCV & ORATS observation
    global_hb = assert_bars_respect_holdout_barrier(
        all_loaded_dates,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=effective_allow_holdout,
    )
    orats_hb = assert_bars_respect_holdout_barrier(
        all_orats_loaded_dates,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=effective_allow_holdout,
    )

    # Exact physical row conservation invariant (zero double-counting across US_FULL / US_INDEX)
    if not (effective_allow_holdout and phase == "HOLD_OUT_EVALUATION"):
        assert rows_admitted + len(all_quarantined) + holdout_excluded_total == rows_total, (
            f"OHLCV row conservation violated: {rows_admitted} + {len(all_quarantined)} + "
            f"{holdout_excluded_total} != {rows_total}"
        )
        assert (
            orats_rows_admitted + len(all_orats_quarantined) + orats_holdout_excluded
            == orats_rows_total
        ), (
            f"ORATS row conservation violated: {orats_rows_admitted} + {len(all_orats_quarantined)} + "
            f"{orats_holdout_excluded} != {orats_rows_total}"
        )

    assets_by_uni: dict[VolatilityUniverse, tuple[VolatilityAssetSeries, ...]] = {}
    avail_unis: list[str] = []
    unavail_unis: list[str] = []
    syms_by_uni: dict[str, tuple[str, ...]] = {}
    iv30_cov_by_uni: dict[str, UniverseIv30CoverageRecord] = {}

    for uni in requested_unis:
        ordered_assets = tuple(sorted(raw_by_universe[uni], key=lambda a: a.symbol))
        assets_by_uni[uni] = ordered_assets
        syms_by_uni[uni] = tuple(a.symbol for a in ordered_assets)
        if len(ordered_assets) > 0:
            avail_unis.append(uni)
        else:
            unavail_unis.append(uni)
        iv30_cov_by_uni[uni] = _compute_universe_iv30_coverage(
            uni, ordered_assets, stale_dropped_by_symbol
        )

    delisted_syms = tuple(sorted(s for s, m in symbol_meta.items() if m.is_delisted))
    quar_counts: dict[str, int] = {}
    for q in all_quarantined:
        quar_counts[q.reason_code] = quar_counts.get(q.reason_code, 0) + 1
    orats_quar_counts: dict[str, int] = {}
    for q in all_orats_quarantined:
        orats_quar_counts[q.reason_code] = orats_quar_counts.get(q.reason_code, 0) + 1

    iv30_available = iv30_valid_total > 0
    summary = VolatilityDatasetAuditSummary(
        data_snapshot_sha256=snap_sha,
        data_root_resolved=str(root),
        selection_mode=selection_mode,
        symbols_loaded=len(symbol_meta),
        delisted_count=len(delisted_syms),
        date_min=min(all_loaded_dates) if all_loaded_dates else None,
        date_max=max(all_loaded_dates) if all_loaded_dates else None,
        rows_total=rows_total,
        rows_admitted=rows_admitted,
        rows_quarantined=len(all_quarantined),
        holdout_rows_excluded=holdout_excluded_total,
        universes_available=tuple(avail_unis),
        universes_unavailable=tuple(unavail_unis),
        inventoried_files_count=inv_count,
        symbols_by_universe=syms_by_uni,
        delisted_symbols=delisted_syms,
        quarantine_reason_counts=dict(sorted(quar_counts.items())),
        splits_total_rows=splits_total_rows,
        splits_pre_holdout_safe_count=splits_pre_holdout_safe,
        splits_applied_in_window_count=splits_applied_in_window,
        splits_holdout_excluded_count=splits_holdout_excluded,
        splits_unsafe_skipped_count=splits_unsafe_skipped,
        iv30_available=iv30_available,
        iv30_status="AVAILABLE" if iv30_available else "VRP_DATA_UNAVAILABLE",
        iv30_source=ORATS_IV30_SOURCE_SPEC,
        max_iv_staleness_sessions=max_iv_staleness_sessions,
        orats_rows_total=orats_rows_total,
        orats_rows_admitted=orats_rows_admitted,
        orats_rows_quarantined=len(all_orats_quarantined),
        orats_holdout_rows_excluded=orats_holdout_excluded,
        orats_quarantine_reason_counts=dict(sorted(orats_quar_counts.items())),
        orats_post_close_breaches=orats_post_close_breaches,
        iv30_valid_sessions_total=iv30_valid_total,
        iv30_exact_date_sessions_total=iv30_exact_total,
        iv30_carried_sessions_total=iv30_carried_total,
        iv30_missing_sessions_total=iv30_missing_total,
        iv30_stale_dropped_sessions_total=iv30_stale_dropped_total,
        iv30_coverage_ratio_total=(
            float(iv30_valid_total) / float(rows_admitted) if rows_admitted > 0 else None
        ),
        iv30_coverage_by_universe=iv30_cov_by_uni,
    )

    return LoadedVolatilityDataset(
        audit_summary=summary,
        assets_by_universe=assets_by_uni,
        symbol_metadata=symbol_meta,
        pit_reports_by_symbol=pit_reports,
        quarantined_records=tuple(all_quarantined),
        orats_quarantined_records=tuple(all_orats_quarantined),
        holdout_barrier_result=global_hb,
        orats_holdout_barrier_result=orats_hb,
    )


def _reject_json_nan_constant(val: str) -> Any:
    raise ManifestValidationError(f"Forbidden non-finite JSON token in manifest: {val!r}")


def seal_dr1_manifest_envelope(
    manifest: ExperimentManifest,
    extended_fields: Mapping[str, Any],
) -> dict[str, Any]:
    """Build a dual-sealed DR-1 manifest envelope dict (``manifest_sha256`` + ``envelope_sha256``)."""
    overlap = set(REQUIRED_MANIFEST_FIELDS) & set(extended_fields.keys())
    if overlap:
        raise ManifestValidationError(
            f"Extended envelope fields must not collide with core 20 fields: {sorted(overlap)}"
        )
    if "manifest_sha256" in extended_fields or "envelope_sha256" in extended_fields:
        raise ManifestValidationError(
            "Do not pre-populate manifest_sha256 or envelope_sha256 in extended_fields"
        )
    envelope = manifest.to_envelope_dict()
    for k, v in extended_fields.items():
        envelope[str(k)] = sanitize_strict_json(v)
    envelope["envelope_sha256"] = compute_report_sha256(envelope)
    return envelope


def load_dr1_empirical_manifest(
    manifest_path: Path,
    *,
    require_seals: bool = True,
) -> LoadedDr1Preregistration:
    """Load and cryptographically verify ``dr1_empirical_v1_manifest.json``."""
    path = Path(manifest_path)
    if not path.is_file():
        raise FileNotFoundError(f"Preregistered DR-1 manifest not found: {path}")

    raw_obj = json.loads(path.read_text(encoding="utf-8"), parse_constant=_reject_json_nan_constant)
    if not isinstance(raw_obj, Mapping):
        raise ManifestValidationError("Manifest file must contain a JSON object")

    env_copy = dict(raw_obj)
    declared_env_sha = env_copy.pop("envelope_sha256", None)
    computed_env_sha = compute_report_sha256(env_copy)
    if declared_env_sha is None:
        if require_seals:
            raise ManifestValidationError("Missing mandatory envelope_sha256 seal in manifest")
    else:
        if not isinstance(declared_env_sha, str) or declared_env_sha != computed_env_sha:
            raise ManifestValidationError(
                f"MANIFEST_SHA256_MISMATCH (envelope): declared={declared_env_sha!r} != computed={computed_env_sha!r}"
            )

    owner = env_copy.get("owner_engine")
    if owner != "DR-1":
        raise ManifestValidationError(f"Manifest owner_engine must be 'DR-1', got {owner!r}")

    core_dict: dict[str, Any] = {k: env_copy[k] for k in REQUIRED_MANIFEST_FIELDS if k in env_copy}
    declared_manifest_sha = env_copy.get("manifest_sha256")
    if declared_manifest_sha is None and require_seals:
        raise ManifestValidationError("Missing mandatory manifest_sha256 seal in manifest")
    if declared_manifest_sha is not None:
        core_dict["manifest_sha256"] = declared_manifest_sha

    manifest_obj = ExperimentManifest.from_dict(core_dict)
    manifest_sha = manifest_obj.canonical_sha256()

    if manifest_obj.horizon_bars not in VOLATILITY_HORIZONS:
        raise ManifestValidationError(
            f"DR-1 core horizon_bars must be in {VOLATILITY_HORIZONS}, got {manifest_obj.horizon_bars!r}"
        )

    raw_horizons = env_copy.get("horizon_bars_family", list(VOLATILITY_HORIZONS))
    if not isinstance(raw_horizons, (list, tuple)) or len(raw_horizons) == 0:
        raise ManifestValidationError("horizon_bars_family must be a non-empty list of DR-1 horizons")
    horizons = tuple(int(h) for h in raw_horizons)
    for h in horizons:
        if h not in VOLATILITY_HORIZONS:
            raise ManifestValidationError(f"Unsupported DR-1 horizon in manifest: {h!r}")

    raw_unis = env_copy.get("universe_partitions", list(ALL_DR1_UNIVERSES))
    if not isinstance(raw_unis, (list, tuple)) or len(raw_unis) == 0:
        raise ManifestValidationError("universe_partitions must be a non-empty list of DR-1 universes")
    unis: list[VolatilityUniverse] = []
    for u in raw_unis:
        u_str = str(u)
        if u_str not in ALL_DR1_UNIVERSES:
            raise ManifestValidationError(f"Unsupported DR-1 universe in manifest: {u_str!r}")
        unis.append(u_str)  # type: ignore[arg-type]

    hp_spec = env_copy.get("hyperparameter_space_spec")
    if not isinstance(hp_spec, Mapping):
        raise ManifestValidationError("hyperparameter_space_spec must be a mapping")
    if manifest_obj.phase == "CONFIRMATORY" and int(hp_spec.get("search_budget_trials", 0)) != 1:
        raise ManifestValidationError(
            "Confirmatory DR-1 preregistration requires search_budget_trials == 1 (zero hyperparameter tuning)"
        )

    mre_raw = env_copy.get(
        "minimum_relevant_effect",
        manifest_obj.decision_thresholds.get("minimum_relevant_effect"),
    )
    if (
        mre_raw is None
        or isinstance(mre_raw, bool)
        or not isinstance(mre_raw, (int, float))
        or not math.isfinite(float(mre_raw))
        or float(mre_raw) <= 0.0
    ):
        raise ManifestValidationError(f"minimum_relevant_effect must be finite > 0, got {mre_raw!r}")
    mre_val = float(mre_raw)
    mre_rationale = str(env_copy.get("minimum_relevant_effect_rationale", "")).strip()
    if not mre_rationale:
        raise ManifestValidationError("minimum_relevant_effect_rationale must be a non-empty string")

    nominal_alpha = float(
        env_copy.get(
            "nominal_alpha",
            manifest_obj.decision_thresholds.get("nominal_alpha", 0.05),
        )
    )
    target_power = float(
        env_copy.get(
            "target_power",
            manifest_obj.decision_thresholds.get("target_power", 0.80),
        )
    )
    if not (0.0 < nominal_alpha < 1.0):
        raise ManifestValidationError(f"nominal_alpha must be in (0, 1), got {nominal_alpha!r}")
    if not (0.0 < target_power < 1.0):
        raise ManifestValidationError(f"target_power must be in (0, 1), got {target_power!r}")

    snap_ver = str(env_copy.get("data_snapshot_version", "")).strip()
    git_sha = str(env_copy.get("code_git_commit_sha", "")).strip()
    if not snap_ver or not git_sha:
        raise ManifestValidationError("data_snapshot_version and code_git_commit_sha must be non-empty")

    raw_tv = env_copy.get("date_range_train_val")
    raw_ho = env_copy.get("date_range_sealed_holdout")
    if not isinstance(raw_tv, (list, tuple)) or len(raw_tv) != 2:
        raise ManifestValidationError(f"date_range_train_val must be a 2-date list, got {raw_tv!r}")
    if not isinstance(raw_ho, (list, tuple)) or len(raw_ho) != 2:
        raise ManifestValidationError(
            f"date_range_sealed_holdout must be a 2-date list, got {raw_ho!r}"
        )
    tv_window = (str(raw_tv[0]), str(raw_tv[1]))
    ho_window = (str(raw_ho[0]), str(raw_ho[1]))
    if tv_window != (manifest_obj.train_window[0], manifest_obj.validation_window[1]):
        raise ManifestValidationError(
            f"date_range_train_val {tv_window} must span train_window[0]..validation_window[1] "
            f"{(manifest_obj.train_window[0], manifest_obj.validation_window[1])}"
        )
    if ho_window != manifest_obj.sealed_holdout:
        raise ManifestValidationError(
            f"date_range_sealed_holdout {ho_window} must equal sealed_holdout {manifest_obj.sealed_holdout}"
        )

    baseline_model_id = str(env_copy.get("baseline_model_id", "")).strip()
    raw_cands = env_copy.get("candidate_model_ids")
    if not baseline_model_id:
        raise ManifestValidationError("baseline_model_id must be non-empty")
    if not isinstance(raw_cands, (list, tuple)) or len(raw_cands) == 0:
        raise ManifestValidationError("candidate_model_ids must be a non-empty list")
    candidate_model_ids = tuple(str(c).strip() for c in raw_cands if str(c).strip())
    if len(candidate_model_ids) != len(raw_cands):
        raise ManifestValidationError("candidate_model_ids must contain non-empty strings")

    estimand = str(env_copy.get("estimand", "")).strip()
    label_spec_version = str(env_copy.get("label_spec_version", "")).strip()
    null_hyp = str(env_copy.get("null_hypothesis", "")).strip()
    alt_hyp = str(env_copy.get("alternative_hypothesis", "")).strip()
    mult_proc = str(env_copy.get("multiplicity_procedure", manifest_obj.multiple_testing_control)).strip()
    iv30_source = str(env_copy.get("iv30_source", "")).strip()
    surv_meta = env_copy.get("survivorship_metadata")
    if not isinstance(surv_meta, Mapping):
        raise ManifestValidationError("survivorship_metadata must be a mapping")
    for field_name, field_val in (
        ("estimand", estimand),
        ("label_spec_version", label_spec_version),
        ("null_hypothesis", null_hyp),
        ("alternative_hypothesis", alt_hyp),
        ("multiplicity_procedure", mult_proc),
        ("iv30_source", iv30_source),
    ):
        if not field_val:
            raise ManifestValidationError(f"{field_name} must be a non-empty string")

    return LoadedDr1Preregistration(
        manifest=manifest_obj,
        manifest_sha256=manifest_sha,
        envelope_sha256=computed_env_sha,
        owner_engine="DR-1",
        horizons=horizons,
        universe_partitions=tuple(unis),
        hyperparameter_space_spec=dict(hp_spec),
        minimum_relevant_effect=mre_val,
        minimum_relevant_effect_rationale=mre_rationale,
        nominal_alpha=nominal_alpha,
        target_power=target_power,
        multiplicity_procedure=mult_proc,
        data_snapshot_version=snap_ver,
        code_git_commit_sha=git_sha,
        baseline_model_id=baseline_model_id,
        candidate_model_ids=candidate_model_ids,
        estimand=estimand,
        label_spec_version=label_spec_version,
        null_hypothesis=null_hyp,
        alternative_hypothesis=alt_hyp,
        date_range_train_val=tv_window,
        date_range_sealed_holdout=ho_window,
        survivorship_metadata=dict(surv_meta),
        iv30_source=iv30_source,
        envelope_dict=dict(raw_obj),
    )
