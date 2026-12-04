"""Deterministic local readers; holdout values never leave the date-only admission scan."""
from __future__ import annotations

import os
from pathlib import Path

import polars as pl

from .contracts import (
    DATASETS, MAX_PIT_DATE, REPO_ROOT, SOURCE_DIRS,
    HoldoutBarrierBreachError, ReadResult, normalize_temporal,
)


def resolve_data_root(data_root: str | Path | None = None) -> Path:
    """Explicit argument > OPTIONS_PIT_DATA_ROOT > local data > main checkout."""
    explicit = data_root if data_root is not None else os.environ.get("OPTIONS_PIT_DATA_ROOT")
    candidates = [Path(explicit)] if explicit is not None else [
        REPO_ROOT / "data", REPO_ROOT / "research/avwap_oracle/data",
        Path("C:/dev/QuantOptionsTerminal/research/avwap_oracle/data"),
    ]
    for candidate in candidates:
        root = candidate.resolve()
        if (root / "canonical/rth_1D").is_dir():
            return root
    raise FileNotFoundError("No local canonical/rth_1D in configured data_root")


def read_dataset(data_root: Path, dataset: str, *, symbols: tuple[str, ...] | None = None,
                 strict: bool = False) -> ReadResult:
    """Date-only accounting precedes loading values; no imputation or conflict resolution."""
    if dataset not in DATASETS:
        raise ValueError(f"Unknown dataset: {dataset}")
    root = Path(data_root).resolve()
    pattern = "*_splits.parquet" if dataset == "splits" else "*.parquet"
    files = tuple(p for p in sorted((root / SOURCE_DIRS[dataset]).glob(pattern))
                  if symbols is None or p.stem.removesuffix("_splits") in symbols)
    if not files:
        raise FileNotFoundError(f"No input files for {dataset}")
    source_date = "effective_date" if dataset == "splits" else "trade_date"
    scans = [pl.scan_parquet(p) for p in files]
    schemas = [dict(scan.collect_schema()) for scan in scans]
    if any(schema != schemas[0] for schema in schemas):
        raise ValueError(f"Schema drift in {dataset}")
    scan = pl.concat(scans)
    dates = scan.select(pl.col(source_date).cast(pl.Date, strict=True)).collect()
    if dates[source_date].null_count():
        raise ValueError(f"Null source dates in {dataset}")
    excluded = int((dates[source_date] > MAX_PIT_DATE).sum())
    if strict and excluded:
        raise HoldoutBarrierBreachError(f"{dataset}: {excluded} dates exceed {MAX_PIT_DATE}")
    frame = scan.filter(pl.col(source_date).cast(pl.Date) <= MAX_PIT_DATE).collect()
    if dataset == "splits":
        frame = frame.rename({"effective_date": "trade_date"})
    frame = normalize_temporal(frame, dataset)
    duplicate_count = frame.height - frame.unique(subset=["symbol", "source_trade_date"]).height
    if duplicate_count:
        raise ValueError(f"DUPLICATE_PRIMARY_KEY: {dataset}: {duplicate_count}")
    # Canonical market OHLCV never comes from an ORATS reference spot.
    if dataset == "ohlcv":
        frame = frame.rename({"ts_open_utc_s": "time", "o": "open", "h": "high", "l": "low", "c": "close", "W": "volume"})
        if any(frame[column].null_count() for column in ["time", "open", "high", "low", "close", "volume"]):
            raise ValueError("INVALID_CANONICAL_OHLCV: null required observation")
        bad = frame.filter(
            (pl.col("time") <= 0) | (pl.col("time") >= 100_000_000_000)
            | ~pl.all_horizontal([pl.col(c).is_finite() for c in ["open", "high", "low", "close", "volume"]])
            | (pl.col("volume") < 0) | (pl.col("high") < pl.col("low"))
            | (pl.col("open") < pl.col("low")) | (pl.col("open") > pl.col("high"))
            | (pl.col("close") < pl.col("low")) | (pl.col("close") > pl.col("high"))
        )
        if bad.height:
            raise ValueError(f"INVALID_CANONICAL_OHLCV: {bad.height}")
    rename = {name: name.replace("_orats_ref_px_blocked_", "orats_spot_")
              for name in frame.columns if name.startswith("_orats_ref_px_blocked_")}
    if rename:
        frame = frame.rename(rename)
    if dataset == "orats_gex_opex":
        frame = frame.with_columns((
            (pl.col("coverage_status") == "COMPLETE")
            & pl.col("massive_spot").is_finite() & (pl.col("massive_spot") > 0)
            & (pl.col("gex_unit_status") == "DOLLAR_GAMMA_PER_1PCT_MOVE")
        ).fill_null(False).alias("is_quality_eligible"))
    elif dataset == "splits":
        frame = frame.with_columns(pl.col("safe_to_apply").fill_null(False).alias("is_quality_eligible"))
    else:
        frame = frame.with_columns(pl.lit(True).alias("is_quality_eligible"))
    stats = {
        "files": len(files), "rows_read": dates.height, "holdout_rows_excluded": excluded,
        "rows_retained": frame.height, "duplicate_keys_detected": duplicate_count,
        "quality_rows_excluded_from_views": frame.filter(~pl.col("is_quality_eligible")).height,
        "source_nulls_by_column": {c: int(n) for c, n in zip(frame.columns, frame.null_count().row(0))},
        "nonfinite_by_column": {c: int((~frame[c].is_finite()).fill_null(False).sum())
                                for c, t in frame.schema.items() if t.is_float()},
    }
    return ReadResult(frame, stats, files)


def read_ohlcv_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "ohlcv", **kwargs)


def read_splits_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "splits", **kwargs)


def read_orats_cores_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "orats_cores", **kwargs)


def read_orats_summaries_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "orats_summaries", **kwargs)


def read_orats_gex_opex_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "orats_gex_opex", **kwargs)


def read_orats_wham_pit(data_root: Path, **kwargs) -> ReadResult:
    return read_dataset(data_root, "orats_wham", **kwargs)
