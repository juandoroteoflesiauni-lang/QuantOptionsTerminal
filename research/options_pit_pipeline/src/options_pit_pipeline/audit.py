"""Read-only source inventory, strict JSON seals, and exhaustive output checks."""
from __future__ import annotations

import hashlib
import json
import math
from collections import Counter
from datetime import date, datetime
from pathlib import Path
from typing import Any

import duckdb
import polars as pl

from .contracts import DATASETS, GOVERNANCE, MAX_PIT_DATE, assert_barrier

APPENDIX_DIRS = {
    "massive_oi": "derivatives/massive_oi",
    "massive_unusual": "derivatives/massive_unusual",
    "reconciled_oi": "derivatives/reconciled_oi",
    "rth_5m": "canonical/rth_5m", "rth_15m": "canonical/rth_15m",
    "rth_65m": "canonical/rth_65m",
}


def json_safe(value: Any, *, logical: bool = False) -> Any:
    """Only the JSON boundary maps undefined numbers to null; logical hashes tag them."""
    if isinstance(value, dict):
        return {str(k): json_safe(v, logical=logical) for k, v in value.items()}
    if isinstance(value, (tuple, list)):
        return [json_safe(v, logical=logical) for v in value]
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, float):
        if not math.isfinite(value):
            return {"nonfinite": "NaN" if math.isnan(value) else str(value)} if logical else None
        return 0.0 if value == 0 else value
    return value


def canonical_json(value: Any) -> str:
    return json.dumps(json_safe(value), sort_keys=True, separators=(",", ":"), allow_nan=False, ensure_ascii=True)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def hash_manifest(files: dict[str, Path]) -> tuple[str, dict[str, str]]:
    hashes = {name: sha256_file(path) for name, path in sorted(files.items())}
    return hashlib.sha256(canonical_json(hashes).encode()).hexdigest(), hashes


def logical_frame_sha256(frame: pl.DataFrame) -> str:
    """Schema + ordered typed rows; distinct null/NaN, independent of file paths/encoding."""
    digest = hashlib.sha256(canonical_json({c: str(t) for c, t in frame.schema.items()}).encode())
    for row in frame.iter_rows():
        digest.update(json.dumps(json_safe(row, logical=True), sort_keys=True, separators=(",", ":"), allow_nan=False).encode())
        digest.update(b"\n")
    return digest.hexdigest()


def inventory_appendix(data_root: Path) -> tuple[dict[str, Any], tuple[Path, ...]]:
    """Inventory only: schemas and date/availability counts, never intraday feature values."""
    appendix = {}
    all_files = []
    for dataset, relative in APPENDIX_DIRS.items():
        files = sorted((data_root / relative).glob("*.parquet"))
        all_files.extend(files)
        variants: dict[str, dict[str, Any]] = {}
        rows = excluded = unavailable = 0
        minimum = maximum = None
        for path in files:
            scan = pl.scan_parquet(path)
            schema = {c: str(t) for c, t in scan.collect_schema().items()}
            key = canonical_json(schema)
            variant = variants.setdefault(key, {"columns": schema, "files": []})
            variant["files"].append(path.name)
            projection = [pl.col("trade_date").cast(pl.Date)]
            if "available_at_utc_s" in schema:
                projection.append(pl.from_epoch("available_at_utc_s", time_unit="s").dt.replace_time_zone("UTC").dt.convert_time_zone("America/New_York").dt.date().alias("available_date"))
            dates = scan.select(projection).collect()
            if dates["trade_date"].null_count():
                raise ValueError(f"Null inventory dates: {path.name}")
            pre = dates.filter(pl.col("trade_date") <= MAX_PIT_DATE)
            rows += pre.height
            excluded += dates.height - pre.height
            if "available_date" in pre.columns:
                unavailable += pre.filter(pl.col("available_date").is_null() | (pl.col("available_date") > MAX_PIT_DATE)).height
            if pre.height:
                low, high = pre["trade_date"].min(), pre["trade_date"].max()
                minimum = low if minimum is None else min(minimum, low)
                maximum = high if maximum is None else max(maximum, high)
        appendix[dataset] = {
            "source_directory": str((data_root / relative).resolve()), "file_count": len(files),
            "schema_variants": list(variants.values()), "rows_at_or_before_cutoff": rows,
            "holdout_rows_excluded": excluded, "pre_cutoff_rows_unavailable_by_cutoff": unavailable,
            "min_source_trade_date": minimum, "max_source_trade_date": maximum,
            "materialized": False,
        }
    return appendix, tuple(all_files)


def inspect_float_quarantine(data_root: Path) -> dict[str, Any]:
    """Return metadata only. Float values never enter a table or a view."""
    path = data_root / "snapshots/float_snapshots.parquet"
    if not path.is_file():
        return {"file_present": False, "rows": 0, "pit_eligible": False, "materialized": False}
    frame = pl.read_parquet(path, columns=["is_point_in_time", "availability_quality"])
    return {
        "file_present": True, "rows": frame.height,
        "non_pit_rows": frame.filter(~pl.col("is_point_in_time").fill_null(False)).height,
        "availability_quality_counts": dict(Counter(frame["availability_quality"].to_list())),
        "pit_eligible": False, "materialized": False, "reason": "FLOAT_CURRENT_SNAPSHOT_ONLY",
    }


def verify_outputs(out_dir: Path) -> dict[str, Any]:
    """Check every Parquet, physical table, view and temporal column, with no bypass flag."""
    paths = sorted((out_dir / "parquet").rglob("*.parquet"))
    expected = {f"{dataset}/part-00000.parquet" for dataset in DATASETS}
    if {str(p.relative_to(out_dir / "parquet")).replace("\\", "/") for p in paths} != expected:
        raise ValueError("Unexpected or missing materialized Parquet")
    counts = {}
    for path in paths:
        frame = pl.read_parquet(path)
        assert_barrier(frame)
        if frame.height != frame.unique(subset=["symbol", "source_trade_date"]).height:
            raise ValueError(f"DUPLICATE_PRIMARY_KEY: {path.parent.name}")
        if not frame.equals(frame.sort(["symbol", "source_trade_date"])):
            raise ValueError(f"UNSORTED_DATASET: {path.parent.name}")
        if "is_point_in_time" in frame.columns:
            raise ValueError("Float source forbidden in Track 1 tables")
        counts[path.parent.name] = frame.height
    with duckdb.connect(str(out_dir / "pit_catalog.duckdb"), read_only=True,
                        config={"enable_external_access": "false"}) as con:
        tables = [r[0] for r in con.execute("SELECT table_name FROM information_schema.tables WHERE table_schema='main' AND table_type='BASE TABLE' ORDER BY table_name").fetchall()]
        views = [r[0] for r in con.execute("SELECT table_name FROM information_schema.tables WHERE table_schema='main' AND table_type='VIEW' ORDER BY table_name").fetchall()]
        expected_views = {"v_pit_ohlcv", "v_pit_spy_qqq_panel", *[f"v_pit_{d}" for d in DATASETS[2:]]}
        if set(tables) != set(DATASETS) or set(views) != expected_views:
            raise ValueError("Catalog must contain exactly six tables and six views")
        schemas = {}
        row_counts = {}
        for name in tables + views:
            description = con.execute(f'DESCRIBE "{name}"').fetchall()
            schemas[name] = {r[0]: r[1] for r in description}
            for column, dtype in schemas[name].items():
                if dtype == "DATE":
                    n = con.execute(f'SELECT count(*) FROM "{name}" WHERE "{column}" > DATE \'2026-05-27\'').fetchone()[0]
                    if n:
                        from .contracts import HoldoutBarrierBreachError
                        raise HoldoutBarrierBreachError(f"{name}.{column}: {n} forbidden rows")
            row_counts[name] = con.execute(f'SELECT count(*) FROM "{name}"').fetchone()[0]
            if name in tables:
                parquet_frame = pl.read_parquet(out_dir / "parquet" / name / "part-00000.parquet")
                db_frame = pl.from_arrow(con.execute(f'SELECT * FROM "{name}" ORDER BY symbol,source_trade_date').fetch_arrow_table())
                db_frame = db_frame.with_columns([
                    pl.col(column).dt.convert_time_zone(dtype.time_zone)
                    for column, dtype in parquet_frame.schema.items()
                    if isinstance(dtype, pl.Datetime) and dtype.time_zone is not None
                ])
                if not db_frame.equals(parquet_frame):
                    raise ValueError(f"Catalog differs from Parquet: {name}")
            elif name != "v_pit_spy_qqq_panel":
                if con.execute(f'SELECT count(*) FROM "{name}" WHERE NOT pit_eligible OR NOT is_quality_eligible').fetchone()[0]:
                    raise ValueError(f"Ineligible row in {name}")
        panel = pl.from_arrow(con.execute("SELECT * FROM v_pit_spy_qqq_panel ORDER BY symbol,trade_date").fetch_arrow_table())
        assert_barrier(panel)
    return {"parquet_row_counts": counts, "catalog_row_counts": row_counts,
            "panel_schema": schemas["v_pit_spy_qqq_panel"],
            "panel_logical_sha256": logical_frame_sha256(panel), "forbidden_date_rows": 0,
            "tables": tables, "views": views}


def coverage(frame: pl.DataFrame) -> list[dict[str, Any]]:
    """Coverage is computed from retained real records, including quality flags and gaps."""
    return frame.group_by("symbol").agg(
        pl.len().alias("rows"), pl.col("source_trade_date").min().alias("min_source_trade_date"),
        pl.col("source_trade_date").max().alias("max_source_trade_date"),
        pl.col("effective_trade_date").max().alias("max_effective_trade_date"),
        (~pl.col("is_quality_eligible")).sum().alias("quality_rows_excluded_from_views"),
        pl.col("effective_trade_date").is_null().sum().alias("next_session_beyond_cutoff_rows"),
    ).sort("symbol").to_dicts()


def render_report(report: dict[str, Any]) -> str:
    """Readable coverage for every symbol, input/output schemas and Track 1B inventory."""
    lines = ["# Options PIT audit — Track 1", "", "```json", json.dumps(report["governance"], indent=2), "```", "",
             f"Data root: `{report['data_root']}`", "", "## Temporal policy and limitations", ""]
    lines.extend(f"- {note}" for note in report["methodology_notes"])
    lines += ["", "## Seals", ""]
    lines.extend(f"- {key}: `{report[key]}`" for key in ["input_snapshot_sha256", "parquet_manifest_sha256", "logical_data_sha256", "report_sha256"])
    lines += ["", "## Holdout and quality accounting", "", "| Dataset | Read | Retained | Holdout excluded | Quality excluded from views |", "|---|---:|---:|---:|---:|"]
    for name, entry in report["datasets"].items():
        stats = entry["stats"]
        lines.append(f"| {name} | {stats['rows_read']} | {stats['rows_retained']} | {stats['holdout_rows_excluded']} | {stats['quality_rows_excluded_from_views']} |")
    lines += ["", "## Float quarantine", "", "```json", json.dumps(report["float_quarantine"], indent=2), "```"]
    for name, entry in report["datasets"].items():
        lines += ["", f"## {name}: full universe coverage", "", "| Symbol | Rows | First source date | Last source date | Last effective date | Quality excluded | Cutoff-null effective |", "|---|---:|---|---|---|---:|---:|"]
        for row in entry["coverage"]:
            lines.append("| " + " | ".join(str(row[k]) if row[k] is not None else "—" for k in ["symbol", "rows", "min_source_trade_date", "max_source_trade_date", "max_effective_trade_date", "quality_rows_excluded_from_views", "next_session_beyond_cutoff_rows"]) + " |")
        lines += ["", "Final schema / null and nonfinite counts:", "", "| Column | Type | Null | Nonfinite |", "|---|---|---:|---:|"]
        for column, dtype in entry["schema"].items():
            lines.append(f"| {column} | {dtype} | {entry['nulls_by_column'][column]} | {entry['nonfinite_by_column'].get(column, 0)} |")
    lines += ["", "## v_pit_spy_qqq_panel schema", "", "| Column | DuckDB type |", "|---|---|"]
    lines.extend(f"| {column} | {dtype} |" for column, dtype in report["validation"]["panel_schema"].items())
    lines += ["", "## Track 1B: read-only inventory", "", "No additional tables or views were materialized."]
    for name, entry in report["track_1b_inventory"].items():
        lines += ["", f"### {name}", "", f"Source: `{entry['source_directory']}`; files: {entry['file_count']}; pre-cutoff rows: {entry['rows_at_or_before_cutoff']}; holdout excluded: {entry['holdout_rows_excluded']}; pre-cutoff unavailable: {entry['pre_cutoff_rows_unavailable_by_cutoff']}; range: {entry['min_source_trade_date']} .. {entry['max_source_trade_date']}."]
        for variant in entry["schema_variants"]:
            lines += ["", f"Schema ({len(variant['files'])} files):", "", "| Column | Type |", "|---|---|"]
            lines.extend(f"| {column} | {dtype} |" for column, dtype in variant["columns"].items())
    return "\n".join(lines) + "\n"
