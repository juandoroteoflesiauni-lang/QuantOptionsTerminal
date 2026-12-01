"""F3-3 Strictly Causal Point-in-Time (PIT) Offline Dataset Loader from Local Disk.

Reads local canonical RTH daily Parquet artifacts without network calls and without
mutating any file on disk:
1. Computes deterministic ``data_snapshot_sha256`` over inventoried input files.
2. Enforces the sealed-holdout barrier (``max(loaded_date) < sealed_holdout_start``
   under ``phase == 'CONFIRMATORY'`` via ``enforce_holdout_barrier``).
3. Applies strictly prefix-causal forward share-equivalent stock-split adjustments
   using exclusively reconciled splits with ``effective_date <= trade_date``.
4. Quarantines corrupt or ticker-reuse pre-rename rows with explicit audit records
   (never imputing or backfilling prices) and verifies ``validate_pit_invariants``.
5. Aligns ``SPY`` as ``benchmarkClose`` strictly causally by ``timestamp_utc_sec <= t``
   (passing ``None`` whenever ``SPY`` is unavailable at or before ``t``).
6. Never fabricates missing universes (e.g. ``BYMA_LITE`` -> ``DATA_UNAVAILABLE``).
"""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass
import hashlib
import json
import math
from pathlib import Path
import sys
from typing import Any, Mapping, Sequence

import polars as pl

try:
    import validation_harness as _vh  # noqa: F401
except ImportError:  # pragma: no cover - fallback when invoked outside pytest pythonpath
    _harness_src = Path(__file__).resolve().parents[3] / "validation_harness" / "src"
    if _harness_src.is_dir() and str(_harness_src) not in sys.path:
        sys.path.insert(0, str(_harness_src))

from validation_harness import (
    HoldoutBarrierBreachError,
    HoldoutBarrierResult,
    PitValidationReport,
    enforce_holdout_barrier,
     sanitize_strict_json,
    validate_pit_invariants,
)

from directional_swing.engine import DirectionalUniverse, MAX_PLAUSIBLE_UTC_SEC
from directional_swing.pipeline import DirectionalAssetSeries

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
# Roundhill Ball Metaverse ETF traded under ticker "META" through 2022-01-28 before
# Meta Platforms Inc. (MEGA_CAP US_EQUITY) adopted ticker "META" on 2022-06-09.
KNOWN_TICKER_REUSE_MIN_DATE: Mapping[str, str] = {
    "META": "2022-06-09",
}

ALL_DR3_UNIVERSES: tuple[DirectionalUniverse, ...] = ("US_FULL", "ADR_DUAL", "BYMA_LITE")


@dataclass(frozen=True)
class QuarantinedRowRecord:
    """Traceable audit record for any excluded/quarantined raw bar."""

    symbol: str
    trade_date: str
    reason_code: str


@dataclass(frozen=True)
class SymbolMetadataRecord:
    """Survivorship and stratum metadata for a loaded instrument."""

    symbol: str
    universe: DirectionalUniverse
    asset_class: str
    stratum: str
    is_delisted: bool
    delisted_date: str | None
    bars_admitted: int
    date_min: str | None
    date_max: str | None


@dataclass(frozen=True)
class DatasetAuditSummary:
    """Mandatory F3-3 Phase 2.1 PIT ingestion & survivorship audit summary."""

    data_snapshot_sha256: str
    selection_mode: str
    symbols_loaded: int
    delisted_count: int
    date_min: str | None
    date_max: str | None
    rows_total: int
    rows_quarantined: int
    holdout_rows_excluded: int
    universes_available: tuple[str, ...]
    universes_unavailable: tuple[str, ...]
    rows_admitted: int = 0
    inventoried_files_count: int = 0
    benchmark_symbol: str = "SPY"
    benchmark_present: bool = False
    benchmark_bars_loaded: int = 0
    symbols_by_universe: Mapping[str, tuple[str, ...]] = ()  # type: ignore[assignment]
    delisted_symbols: tuple[str, ...] = ()
    quarantine_reason_counts: Mapping[str, int] = ()  # type: ignore[assignment]

    def to_strict_json_dict(self) -> dict[str, Any]:
        return sanitize_strict_json(
            {
                "data_snapshot_sha256": self.data_snapshot_sha256,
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
                "benchmark_symbol": self.benchmark_symbol,
                "benchmark_present": self.benchmark_present,
                "benchmark_bars_loaded": self.benchmark_bars_loaded,
                "symbols_by_universe": {
                    str(k): list(v) for k, v in dict(self.symbols_by_universe).items()
                },
                "delisted_symbols": list(self.delisted_symbols),
                "quarantine_reason_counts": dict(self.quarantine_reason_counts),
            }
        )


@dataclass(frozen=True)
class LoadedEmpiricalDataset:
    """Complete PIT-validated offline dataset partitioned by DR-3 universe."""

    audit_summary: DatasetAuditSummary
    assets_by_universe: Mapping[DirectionalUniverse, tuple[DirectionalAssetSeries, ...]]
    symbol_metadata: Mapping[str, SymbolMetadataRecord]
    pit_reports_by_symbol: Mapping[str, PitValidationReport]
    quarantined_records: tuple[QuarantinedRowRecord, ...]
    holdout_barrier_result: HoldoutBarrierResult


def default_oracle_data_root() -> Path:
    """Resolve the default local read-only ``research/avwap_oracle`` root."""
    return Path(__file__).resolve().parents[3] / "avwap_oracle"


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(65536):
            digest.update(chunk)
    return digest.hexdigest()


def compute_data_snapshot_sha256(data_root: Path) -> tuple[str, int, dict[str, str]]:
    """Compute deterministic RFC-8259 SHA-256 over all inventoried local data files."""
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


def _map_instrument_to_dr3_universe(inst: Mapping[str, Any]) -> DirectionalUniverse:
    asset_class = str(inst.get("asset_class", "")).upper()
    stratum = str(inst.get("stratum", "")).upper()
    if asset_class == "BYMA_LITE" or stratum == "BYMA_LITE":
        return "BYMA_LITE"
    if asset_class == "US_ADR" or stratum == "US_ADR":
        return "ADR_DUAL"
    return "US_FULL"


def _load_causal_splits_for_symbol(
    splits_path: Path,
    *,
    sealed_holdout_start: str,
    allow_holdout: bool,
) -> list[tuple[str, float]]:
    """Load verified ``(effective_date, split_to / split_from)`` pairs without future leakage."""
    if not splits_path.is_file():
        return []
    df = pl.read_parquet(splits_path)
    if df.height == 0:
        return []

    events_by_date: dict[str, float] = {}
    for row in df.iter_rows(named=True):
        if not bool(row.get("safe_to_apply", False)):
            continue
        eff_date = str(row.get("effective_date") or "")[:10]
        if not eff_date:
            continue
        if not allow_holdout and eff_date >= sealed_holdout_start:
            continue
        sf_raw = row.get("split_from_canonical")
        st_raw = row.get("split_to_canonical")
        if sf_raw is None or st_raw is None:
            continue
        sf = float(sf_raw)
        st = float(st_raw)
        if not (math.isfinite(sf) and math.isfinite(st) and sf > 0.0 and st > 0.0):
            continue
        events_by_date[eff_date] = st / sf

    return sorted(events_by_date.items(), key=lambda item: item[0])


def assert_bars_respect_holdout_barrier(
    bars_or_dates: Sequence[Any],
    *,
    phase: str,
    sealed_holdout_start: str,
    allow_holdout: bool = False,
) -> HoldoutBarrierResult:
    """Enforce ``validation_harness.enforce_holdout_barrier`` and explicit confirmatory date assertion."""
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
) -> tuple[list[dict[str, Any]], int, int, list[QuarantinedRowRecord]]:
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
            quarantined.append(QuarantinedRowRecord(symbol, td or "<missing>", "INVALID_TRADE_DATE"))
            continue
        if min_entity_date is not None and td < min_entity_date:
            quarantined.append(
                QuarantinedRowRecord(
                    symbol,
                    td,
                    f"TICKER_REUSE_ENTITY_MISMATCH_PRE_{min_entity_date.replace('-', '_')}",
                )
            )
            continue

        ts_open_raw = r.get("ts_open_utc_s", r.get("timestamp_utc_sec", r.get("timestampUtcSec")))
        if isinstance(ts_open_raw, bool) or not isinstance(ts_open_raw, int):
            quarantined.append(QuarantinedRowRecord(symbol, td, "INVALID_UTC_SECONDS_TYPE"))
            continue
        if ts_open_raw <= 0 or ts_open_raw > MAX_PLAUSIBLE_UTC_SEC:
            quarantined.append(QuarantinedRowRecord(symbol, td, "INVALID_OR_MILLISECOND_TIMESTAMP"))
            continue

        rth_dur = EARLY_RTH_DURATION_SEC if td in NYSE_EARLY_CLOSE_DATES else REGULAR_RTH_DURATION_SEC
        ts_close = int(ts_open_raw) + rth_dur if "ts_open_utc_s" in r else int(ts_open_raw)
        if ts_close <= 0 or ts_close > MAX_PLAUSIBLE_UTC_SEC:
            quarantined.append(QuarantinedRowRecord(symbol, td, "INVALID_CLOSE_UTC_SECONDS"))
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
            quarantined.append(QuarantinedRowRecord(symbol, td, "NON_POSITIVE_OR_NAN_OHLC"))
            continue

        if w_raw is None or isinstance(w_raw, bool) or not math.isfinite(float(w_raw)) or float(w_raw) < 0.0:
            quarantined.append(QuarantinedRowRecord(symbol, td, "NEGATIVE_OR_NAN_VOLUME"))
            continue

        o_f, h_f, l_f, c_f, w_f = float(o_raw), float(h_raw), float(l_raw), float(c_raw), float(w_raw)
        if h_f < max(o_f, c_f) or l_f > min(o_f, c_f) or h_f < l_f:
            quarantined.append(QuarantinedRowRecord(symbol, td, "OHLC_ENVELOPE_VIOLATION"))
            continue

        if candidate_rows and ts_close <= int(candidate_rows[-1]["timestamp_utc_sec"]):
            quarantined.append(QuarantinedRowRecord(symbol, td, "NON_MONOTONIC_TIMESTAMP"))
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
                    if (mu_raw is not None and not isinstance(mu_raw, bool) and math.isfinite(float(mu_raw)) and float(mu_raw) > 0.0)
                    else None
                ),
            }
        )

    # Apply strictly causal forward share-equivalent split multiplier (depends ONLY on splits <= td)
    splits = _load_causal_splits_for_symbol(
        splits_path,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )
    sp_ptr = 0
    cum_mult = 1.0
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
            "benchmarkClose": None,
        }
        if row["vw_raw"] is not None:
            bar_dict["vw"] = float(row["vw_raw"]) * cum_mult
        normalized_bars.append(bar_dict)

    assert_bars_respect_holdout_barrier(
        normalized_bars,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )
    return normalized_bars, rows_total, holdout_excluded, quarantined


def align_benchmark_causally(
    bars: Sequence[Mapping[str, Any]],
    benchmark_ts_utc_sec: Sequence[int],
    benchmark_closes: Sequence[float],
) -> tuple[dict[str, Any], ...]:
    """Attach ``benchmarkClose`` matching strictly ``benchmark_ts <= bar_ts`` (never future/back-fill)."""
    out: list[dict[str, Any]] = []
    for b in bars:
        row = dict(b)
        ts = int(row["timestamp_utc_sec"])
        pos = bisect_right(benchmark_ts_utc_sec, ts) - 1
        if pos >= 0:
            bc = float(benchmark_closes[pos])
            row["benchmarkClose"] = bc if (math.isfinite(bc) and bc > 0.0) else None
        else:
            row["benchmarkClose"] = None
        out.append(row)
    return tuple(out)


def load_pit_empirical_dataset(
    *,
    data_root: Path | None = None,
    phase: str = "CONFIRMATORY",
    sealed_holdout_start: str = "2026-05-28",
    allow_holdout: bool = False,
    symbols_filter: Sequence[str] | None = None,
    universes_requested: Sequence[DirectionalUniverse] = ALL_DR3_UNIVERSES,
    benchmark_symbol: str = "SPY",
    fail_on_holdout_rows_in_file: bool = False,
    ticker_reuse_min_date: Mapping[str, str] = KNOWN_TICKER_REUSE_MIN_DATE,
) -> LoadedEmpiricalDataset:
    """Load real daily OHLCV series from local disk with strict PIT & holdout-barrier guarantees."""
    if phase == "CONFIRMATORY" and allow_holdout:
        raise HoldoutBarrierBreachError("allow_holdout=True is strictly forbidden when phase == 'CONFIRMATORY'")

    root = (data_root if data_root is not None else default_oracle_data_root()).resolve()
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

    rth_1d_dir = root / "data" / "canonical" / "rth_1D"
    byma_1d_dir = root / "data" / "canonical" / "byma_rth_1D"
    splits_dir = root / "data" / "events" / "corporate_actions"

    # 1. Load causal SPY benchmark first (without look-ahead; None if absent on disk)
    bench_sym = benchmark_symbol.strip().upper()
    bench_parquet = rth_1d_dir / f"{bench_sym}.parquet"
    bench_ts: list[int] = []
    bench_closes: list[float] = []
    bench_present = False
    if bench_parquet.is_file():
        bench_bars, _, _, _ = _ingest_single_symbol_parquet(
            symbol=bench_sym,
            parquet_path=bench_parquet,
            splits_path=splits_dir / f"{bench_sym}_splits.parquet",
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=allow_holdout,
            fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
            ticker_reuse_min_date=ticker_reuse_min_date,
        )
        if bench_bars:
            bench_present = True
            bench_ts = [int(b["timestamp_utc_sec"]) for b in bench_bars]
            bench_closes = [float(b["close"]) for b in bench_bars]

    # 2. Ingest requested instruments per universe (0 synthetic data fabrication)
    raw_by_universe: dict[DirectionalUniverse, list[DirectionalAssetSeries]] = {
        u: [] for u in universes_requested
    }
    symbol_meta: dict[str, SymbolMetadataRecord] = {}
    pit_reports: dict[str, PitValidationReport] = {}
    all_quarantined: list[QuarantinedRowRecord] = []
    all_loaded_dates: list[str] = []

    rows_total = 0
    rows_admitted = 0
    holdout_excluded_total = 0

    for inst in instruments:
        sym = str(inst["ticker"]).strip().upper()
        if filter_set is not None and sym not in filter_set:
            continue
        uni = _map_instrument_to_dr3_universe(inst)
        if uni not in raw_by_universe:
            continue

        base_dir = byma_1d_dir if uni == "BYMA_LITE" else rth_1d_dir
        pq_path = base_dir / f"{sym}.parquet"
        if not pq_path.is_file():
            continue

        sym_bars, sym_total, sym_ho_excl, sym_quar = _ingest_single_symbol_parquet(
            symbol=sym,
            parquet_path=pq_path,
            splits_path=splits_dir / f"{sym}_splits.parquet",
            phase=phase,
            sealed_holdout_start=sealed_holdout_start,
            allow_holdout=allow_holdout,
            fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
            ticker_reuse_min_date=ticker_reuse_min_date,
        )
        rows_total += sym_total
        holdout_excluded_total += sym_ho_excl
        all_quarantined.extend(sym_quar)

        if not sym_bars:
            continue

        aligned_bars = align_benchmark_causally(sym_bars, bench_ts, bench_closes)
        pit_rep = validate_pit_invariants(aligned_bars, strict_ohlc_envelope=True)
        if not pit_rep.valid:
            raise RuntimeError(
                f"PIT validation failed after quarantine for symbol {sym!r}: {pit_rep.violation_counts}"
            )

        pit_reports[sym] = pit_rep
        rows_admitted += len(aligned_bars)
        sym_dates = [str(b["trade_date"]) for b in aligned_bars]
        all_loaded_dates.extend(sym_dates)

        raw_by_universe[uni].append(DirectionalAssetSeries(symbol=sym, bars=aligned_bars))
        symbol_meta[sym] = SymbolMetadataRecord(
            symbol=sym,
            universe=uni,
            asset_class=str(inst.get("asset_class", "")),
            stratum=str(inst.get("stratum", "")),
            is_delisted=bool(inst.get("is_delisted", False)),
            delisted_date=str(inst["delisted_date"]) if inst.get("delisted_date") else None,
            bars_admitted=len(aligned_bars),
            date_min=min(sym_dates),
            date_max=max(sym_dates),
        )

    # Also check if standalone BYMA_LITE files exist in byma_rth_1D when not listed in pilot_universe.json
    if "BYMA_LITE" in raw_by_universe and len(raw_by_universe["BYMA_LITE"]) == 0 and byma_1d_dir.is_dir():
        for pq_path in sorted(byma_1d_dir.glob("*.parquet")):
            sym = pq_path.stem.upper()
            if filter_set is not None and sym not in filter_set:
                continue
            sym_bars, sym_total, sym_ho_excl, sym_quar = _ingest_single_symbol_parquet(
                symbol=sym,
                parquet_path=pq_path,
                splits_path=splits_dir / f"{sym}_splits.parquet",
                phase=phase,
                sealed_holdout_start=sealed_holdout_start,
                allow_holdout=allow_holdout,
                fail_on_holdout_rows_in_file=fail_on_holdout_rows_in_file,
                ticker_reuse_min_date=ticker_reuse_min_date,
            )
            rows_total += sym_total
            holdout_excluded_total += sym_ho_excl
            all_quarantined.extend(sym_quar)
            if not sym_bars:
                continue
            aligned_bars = align_benchmark_causally(sym_bars, bench_ts, bench_closes)
            pit_rep = validate_pit_invariants(aligned_bars, strict_ohlc_envelope=True)
            if not pit_rep.valid:
                raise RuntimeError(f"PIT validation failed for BYMA_LITE symbol {sym!r}")
            pit_reports[sym] = pit_rep
            rows_admitted += len(aligned_bars)
            sym_dates = [str(b["trade_date"]) for b in aligned_bars]
            all_loaded_dates.extend(sym_dates)
            raw_by_universe["BYMA_LITE"].append(DirectionalAssetSeries(symbol=sym, bars=aligned_bars))
            symbol_meta[sym] = SymbolMetadataRecord(
                symbol=sym,
                universe="BYMA_LITE",
                asset_class="BYMA_LITE",
                stratum="BYMA_LITE",
                is_delisted=False,
                delisted_date=None,
                bars_admitted=len(aligned_bars),
                date_min=min(sym_dates),
                date_max=max(sym_dates),
            )

    # 3. Global holdout barrier verification across every loaded observation
    global_hb = assert_bars_respect_holdout_barrier(
        all_loaded_dates,
        phase=phase,
        sealed_holdout_start=sealed_holdout_start,
        allow_holdout=allow_holdout,
    )

    assets_by_uni: dict[DirectionalUniverse, tuple[DirectionalAssetSeries, ...]] = {}
    avail_unis: list[str] = []
    unavail_unis: list[str] = []
    syms_by_uni: dict[str, tuple[str, ...]] = {}

    for uni in universes_requested:
        ordered_assets = tuple(sorted(raw_by_universe[uni], key=lambda a: a.symbol))
        assets_by_uni[uni] = ordered_assets
        syms_by_uni[uni] = tuple(a.symbol for a in ordered_assets)
        if len(ordered_assets) > 0:
            avail_unis.append(uni)
        else:
            unavail_unis.append(uni)

    delisted_syms = tuple(sorted(s for s, m in symbol_meta.items() if m.is_delisted))
    quar_counts: dict[str, int] = {}
    for q in all_quarantined:
        quar_counts[q.reason_code] = quar_counts.get(q.reason_code, 0) + 1

    summary = DatasetAuditSummary(
        data_snapshot_sha256=snap_sha,
        selection_mode=selection_mode,
        symbols_loaded=len(symbol_meta),
        delisted_count=len(delisted_syms),
        date_min=min(all_loaded_dates) if all_loaded_dates else None,
        date_max=max(all_loaded_dates) if all_loaded_dates else None,
        rows_total=rows_total,
        rows_quarantined=len(all_quarantined),
        holdout_rows_excluded=holdout_excluded_total,
        universes_available=tuple(avail_unis),
        universes_unavailable=tuple(unavail_unis),
        rows_admitted=rows_admitted,
        inventoried_files_count=inv_count,
        benchmark_symbol=bench_sym,
        benchmark_present=bench_present,
        benchmark_bars_loaded=len(bench_ts),
        symbols_by_universe=syms_by_uni,
        delisted_symbols=delisted_syms,
        quarantine_reason_counts=dict(sorted(quar_counts.items())),
    )

    return LoadedEmpiricalDataset(
        audit_summary=summary,
        assets_by_universe=assets_by_uni,
        symbol_metadata=symbol_meta,
        pit_reports_by_symbol=pit_reports,
        quarantined_records=tuple(all_quarantined),
        holdout_barrier_result=global_hb,
    )
