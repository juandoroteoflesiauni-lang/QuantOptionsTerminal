"""Build and seal the offline, isolated Track 1B catalog."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import duckdb
import polars as pl

from .audit import canonical_json, hash_manifest, inspect_float_quarantine, json_safe, logical_frame_sha256
from .builder import checked_output_path
from .contracts import CALENDAR_FILE, GOVERNANCE, MAX_PIT_DATE, PACKAGE_ROOT, REPO_ROOT, HoldoutBarrierBreachError
from .intraday_flow_builders import (
    CUTOFF_UTC_S, DATASETS, META_REASON, META_START, RTH, daily_realized_variance, prepare_oi,
    prepare_rth, prepare_unusual, read_admitted, reconcile_daily_prices, session_dimensions,
    split_dimensions, validate_frame,
)
from .readers import read_ohlcv_pit, read_splits_pit, resolve_data_root

DEFAULT_OUT = PACKAGE_ROOT / "out/intraday_flow"
DEFAULT_REPORTS = PACKAGE_ROOT / "reports"
TEST_ROOT = PACKAGE_ROOT / "out/test-tmp"
CATALOG = "pit_intraday_flow_catalog.duckdb"
REPORT = "intraday_flow_pit_audit_report"
PANEL = "v_pit_spy_qqq_intraday_flow_daily"
TRACK_1B_GOVERNANCE = {
    **GOVERNANCE, "governance_decision": "BLOCKED_EXPLORATORY", "implement_authorized": False,
}
UNIVERSE_FILE = REPO_ROOT / "research/avwap_oracle/config/pilot_universe.json"
DUCKDB_CONFIG = {"enable_external_access": "false", "threads": "1"}


def _scoped_path(path: Path, production: Path) -> Path:
    resolved = checked_output_path(path)
    if resolved != production and (resolved == TEST_ROOT or not resolved.is_relative_to(TEST_ROOT)):
        raise ValueError(f"Track 1B output is outside its permitted scope: {resolved}")
    return resolved


def _source_support(root: Path, relative: str, pattern: str) -> None:
    folder = root / relative
    if not folder.resolve().is_relative_to(root):
        raise ValueError(f"Input directory escapes data root: {relative}")
    if any(not path.resolve().is_relative_to(root) for path in folder.glob(pattern)):
        raise ValueError(f"Input file escapes data root: {relative}")


def _publish(staged: list[tuple[Path, Path]], backup_dir: Path) -> None:
    """Replace only Track 1B artifacts and roll back on a publication error."""
    backup_dir.mkdir()
    replaced: list[tuple[Path, Path | None]] = []
    try:
        for index, (source, target) in enumerate(staged):
            if target.resolve() != target or target.is_symlink():
                raise ValueError(f"Track 1B destination resolves elsewhere: {target}")
            target.parent.mkdir(parents=True, exist_ok=True)
            prior = backup_dir / str(index) if target.exists() else None
            if prior is not None:
                target.replace(prior)
            replaced.append((target, prior))
            source.replace(target)
    except Exception:
        for target, prior in reversed(replaced):
            if prior is None:
                target.unlink(missing_ok=True)
            else:
                prior.replace(target)
        raise


def _create_views(con: duckdb.DuckDBPyConnection) -> None:
    for name in DATASETS:
        con.execute(f'''
            CREATE VIEW v_pit_{name} AS
            SELECT * FROM "{name}"
            WHERE pit_eligible AND is_quality_eligible
              AND effective_trade_date <= DATE '{MAX_PIT_DATE}'
              AND effective_at_utc_s <= {CUTOFF_UTC_S}
        ''')
    con.execute(f'''
        CREATE VIEW {PANEL} AS
        SELECT d.*, CASE WHEN mo.symbol IS NOT NULL THEN mo END AS massive_oi_at_open,
               CASE WHEN ro.symbol IS NOT NULL THEN ro END AS reconciled_oi_at_open,
               flow.unusual_at_open, flow.unusual_by_close
        FROM daily_rv_intraday AS d
        LEFT JOIN v_pit_massive_oi AS mo
          ON mo.symbol = d.symbol AND mo.effective_trade_date = d.trade_date
         AND mo.effective_at_utc_s <= d.session_open_utc_s
        LEFT JOIN v_pit_reconciled_oi AS ro
          ON ro.symbol = d.symbol AND ro.effective_trade_date = d.trade_date
         AND ro.effective_at_utc_s <= d.session_open_utc_s
        LEFT JOIN LATERAL (
          SELECT
            list(u ORDER BY u.available_at_utc_s, u.source_trade_date)
              FILTER (WHERE u.available_at_utc_s <= d.session_open_utc_s
                        AND u.effective_at_utc_s <= d.session_open_utc_s) AS unusual_at_open,
            list(u ORDER BY u.available_at_utc_s, u.source_trade_date)
              FILTER (WHERE u.available_at_utc_s <= d.session_close_utc_s
                        AND u.effective_at_utc_s <= d.session_close_utc_s) AS unusual_by_close
          FROM v_pit_massive_unusual AS u
          WHERE u.symbol = d.symbol AND u.effective_trade_date = d.trade_date
        ) AS flow ON TRUE
        WHERE d.symbol IN ('SPY', 'QQQ') AND d.pit_eligible
          AND d.trade_date <= DATE '{MAX_PIT_DATE}' AND d.effective_at_utc_s <= {CUTOFF_UTC_S}
    ''')


def _verify_catalog(path: Path, dataset_stats: dict[str, dict]) -> dict[str, Any]:
    expected_tables = set(DATASETS)
    expected_views = {PANEL, *[f"v_pit_{name}" for name in DATASETS]}
    counts: dict[str, int] = {}
    with duckdb.connect(str(path), read_only=True, config=DUCKDB_CONFIG) as con:
        schema = dict(con.execute(
            "SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'main'"
        ).fetchall())
        if ({name for name, kind in schema.items() if kind == "BASE TABLE"} != expected_tables
            or {name for name, kind in schema.items() if kind == "VIEW"} != expected_views):
            raise ValueError("Unexpected Track 1B catalog objects")
        for name in sorted(schema):
            fields = con.execute(f'DESCRIBE "{name}"').fetchall()
            invalid = []
            for column, dtype, *_ in fields:
                if dtype == "DATE":
                    invalid.append(f'"{column}" > DATE \'{MAX_PIT_DATE}\'')
                if column.endswith("_utc_s") or column == "time":
                    invalid.append(f'("{column}" < 1 OR "{column}" > {CUTOFF_UTC_S})')
                if dtype in {"FLOAT", "DOUBLE"}:
                    invalid.append(f'(NOT isfinite("{column}"))')
            predicate = " OR ".join(invalid)
            count, bad = con.execute(
                f'SELECT count(*), count(*) FILTER (WHERE {predicate}) FROM "{name}"'
            ).fetchone()
            if bad:
                raise HoldoutBarrierBreachError(f"{name}: {bad} invalid catalog observations")
            counts[name] = count
            if name in RTH or name in {f"v_pit_{d}" for d in RTH}:
                if any(field[0] == "is_full_rth_session" for field in fields):
                    raise ValueError("Daily completeness in a per-bar relation")
        for name in DATASETS:
            if counts[name] != dataset_stats[name]["rows_admitted"]:
                raise ValueError(f"Catalog row count differs from its Parquet: {name}")
            if counts[f"v_pit_{name}"] != dataset_stats[name]["rows_in_pit_view"]:
                raise ValueError(f"View eligibility count mismatch: {name}")
        if counts[PANEL] != con.execute(
            "SELECT count(*) FROM daily_rv_intraday WHERE symbol IN ('SPY', 'QQQ')"
        ).fetchone()[0]:
            raise ValueError("Unexpected panel cardinality")
        for label, boundary in (("unusual_at_open", "session_open_utc_s"), ("unusual_by_close", "session_close_utc_s")):
            bad = con.execute(f'''
                SELECT count(*) FROM {PANEL} AS p, unnest(p.{label}) AS e(event)
                WHERE event.effective_trade_date <> p.trade_date
                   OR event.available_at_utc_s > p.{boundary} OR event.effective_at_utc_s > p.{boundary}
            ''').fetchone()[0]
            if bad:
                raise HoldoutBarrierBreachError(f"{label}: {bad} events exceed their evaluation instant")
    return {"catalog_rows": counts, "holdout_rows_admitted": 0, "after_cutoff_utc_rows_admitted": 0}


def _coverage(frame: pl.DataFrame) -> list[dict[str, Any]]:
    return (frame.group_by("symbol", pl.col("trade_date").dt.year().alias("year")).agg(
        pl.len().alias("rows"), pl.col("trade_date").min().alias("min_trade_date"),
        pl.col("trade_date").max().alias("max_trade_date"),
        pl.col("is_quality_eligible").sum().alias("quality_eligible_rows"),
        pl.col("effective_trade_date").is_not_null().sum().alias("rows_with_effective_session"),
    ).sort("symbol", "year").to_dicts())


def _universe_coverage(frame: pl.DataFrame, universe: dict) -> dict[str, dict[str, int]]:
    instruments = universe["instruments"]
    groups = {
        "SPY": ["SPY"],
        "QQQ": ["QQQ"],
        "US_FULL": [item["ticker"] for item in instruments if item["asset_class"] != "US_ADR"],
        "ADR_DUAL": [item["ticker"] for item in instruments if item["asset_class"] == "US_ADR"],
    }
    return {
        name: frame.filter(pl.col("symbol").is_in(symbols)).select(
            pl.len().alias("observed_sessions"),
            pl.col("is_full_5m_grid").sum().alias("full_5m_grid_sessions"),
            pl.col("is_full_source_minutes").sum().alias("full_source_minute_sessions"),
            (pl.col("is_full_5m_grid") & ~pl.col("is_full_source_minutes")).sum()
            .alias("full_grid_with_fewer_minutes_sessions"),
            pl.col("is_quality_eligible").sum().alias("intraday_rv_eligible_sessions"),
            pl.col("is_overnight_eligible").sum().alias("overnight_eligible_sessions"),
        ).row(0, named=True)
        for name, symbols in groups.items()
    }


def _split_audit(splits: pl.DataFrame, daily: pl.DataFrame, dimensions: pl.DataFrame, sessions: pl.DataFrame) -> dict:
    previous = daily.select(
        "symbol", pl.col("trade_date").alias("previous_session_date"), pl.col("close").alias("previous_close"),
    )
    observed = (daily.select("symbol", "trade_date", "open")
        .join(sessions.select("trade_date", "previous_session_date"), on="trade_date", how="left")
        .join(previous, on=["symbol", "previous_session_date"], how="left")
        .join(dimensions, on=["symbol", "trade_date"], how="left")
        .filter(pl.col("split_status") != "NO_SPLIT")
        .with_columns(
            (pl.col("previous_close") / pl.col("open")).alias("raw_previous_close_open_ratio"),
            (pl.col("open") * pl.col("split_ratio_on_trade_date") / pl.col("previous_close") - 1)
            .alias("adjusted_overnight_simple_return"),
        ).sort("symbol", "trade_date"))
    return {
        "price_basis": "RAW",
        "safe_split_rows": int(splits["safe_to_apply"].sum()),
        "unsafe_split_rows": int((~splits["safe_to_apply"]).sum()),
        "raw_daily_ohlcv_and_source_minutes_reconciled_for_each_rth_frame": True,
        "splits_on_observed_sessions": observed.to_dicts(),
    }


def _render_report(report: dict) -> str:
    lines = [
        "# Track 1B PIT audit", "",
        f"Report SHA-256 `{report['report_sha256']}`", "",
        f"Input manifest SHA-256 `{report['input_snapshot_sha256']}`",
        f"Parquet manifest SHA-256 `{report['parquet_manifest_sha256']}`",
        f"Logical manifest SHA-256 `{report['logical_sha256']}`", "",
        "## Governance", "",
        "EXPLORATORY / DR-1 / BLOCKED_EXPLORATORY. implement_authorized=false.",
        "used_sealed_holdout=false. is_holdout_consumed=false.",
        f"Cutoff {MAX_PIT_DATE} at NYSE close ({CUTOFF_UTC_S} UTC epoch seconds). Zero holdout rows admitted.", "",
        "## Admission and hashes", "",
        "| Dataset | Files | Source rows | Holdout excluded by source day | META excluded | Parquet rows | PIT view rows |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for name, entry in report["datasets"].items():
        lines.append(f"| {name} | {entry.get('files', '—')} | {entry.get('rows_in_source', '—')} | "
                     f"{entry.get('holdout_rows_excluded', '—')} | {entry.get('meta_rows_quarantined', '—')} | "
                     f"{entry['rows_admitted']} | {entry['rows_in_pit_view']} |")
    lines.extend(["", "| Dataset | Logical SHA-256 | Parquet SHA-256 |", "|---|---|---|"])
    for name, entry in report["datasets"].items():
        lines.append(f"| {name} | `{entry['logical_sha256']}` | `{report['parquet_files_sha256'][name+'.parquet']}` |")
    lines.extend([
        "", "## Realized variance coverage", "",
        "| Universe | Observed sessions | Full 5m grid | Full source minutes | Full grid with fewer source minutes | RV eligible | Overnight eligible |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ])
    for name, item in report["daily_completeness"].items():
        lines.append(f"| {name} | " + " | ".join(map(str, item.values())) + " |")
    lines.extend(["", "Symbol/year counts, null counts and source seals are in the accompanying JSON.", "",
                  "## Splits, event timing and quarantine", ""])
    for note in report["methodology"]:
        lines.append(f"- {note}")
    split_info = report["splits"]
    event_info = report["datasets"]["massive_unusual"]
    lines.extend([
        "", f"Raw basis reconciled to Track 1 daily bars. Safe split rows {split_info['safe_split_rows']}, "
        f"unsafe split rows {split_info['unsafe_split_rows']}.",
        f"Unusual observations by literal availability at source cutoff by date: "
        f"{event_info['availability_intraday']} intraday, "
        f"{event_info['availability_same_day_post_close']} same-day post-close, "
        f"{event_info['availability_later_date']} later date. "
        f"{event_info['availability_after_cutoff_excluded']} further rows cross the UTC cutoff by availability.",
        f"Float snapshots blocked at the admission boundary: {report['float_quarantine']['rows']}.",
        "", "| Symbol | Effective date | Split status | Safe factor on date | Raw previous close/open | Adjusted overnight simple return |",
        "|---|---|---|---:|---:|---:|",
    ])
    for item in split_info["splits_on_observed_sessions"]:
        lines.append("| " + " | ".join(str(item[key]) if item[key] is not None else "—" for key in (
            "symbol", "trade_date", "split_status", "split_ratio_on_trade_date",
            "raw_previous_close_open_ratio", "adjusted_overnight_simple_return",
        )) + " |")
    return "\n".join(lines) + "\n"


def _build_stage(root: Path, stage: Path, symbols: tuple[str, ...] | None) -> dict:
    universe = json.loads(UNIVERSE_FILE.read_text(encoding="utf-8"))
    if universe["selection_mode"] != TRACK_1B_GOVERNANCE["universe_selection_mode"]:
        raise ValueError("Unexpected pilot universe selection")
    _source_support(root, "canonical/rth_1D", "*.parquet")
    _source_support(root, "events/corporate_actions", "*_splits.parquet")
    _source_support(root, "snapshots", "float_snapshots.parquet")
    daily_source = read_ohlcv_pit(root, symbols=symbols)
    split_source = read_splits_pit(root, symbols=symbols)
    daily = daily_source.frame.filter(~((pl.col("symbol") == "META") & (pl.col("trade_date") < META_START)))
    sessions = session_dimensions(daily["trade_date"])
    factors = split_dimensions(split_source.frame, daily)
    parquet_dir = stage / "parquet"
    parquet_dir.mkdir()
    inputs = {"calendar/nyse_calendar.py": CALENDAR_FILE, "config/pilot_universe.json": UNIVERSE_FILE}
    source_files = [*daily_source.input_files, *split_source.input_files]
    float_file = root / "snapshots/float_snapshots.parquet"
    if float_file.is_file():
        source_files.append(float_file)
    dataset_stats: dict[str, dict] = {}
    parquet_files: dict[str, Path] = {}
    catalog = stage / CATALOG
    with duckdb.connect(str(catalog), config=DUCKDB_CONFIG) as con:
        def save(name: str, frame: pl.DataFrame, pre_stats: dict) -> None:
            validate_frame(frame, name)
            path = parquet_dir / f"{name}.parquet"
            frame.write_parquet(path, compression="zstd", statistics=True, row_group_size=131_072)
            persisted = pl.read_parquet(path).rechunk()
            if not persisted.equals(frame):
                raise ValueError(f"Parquet round-trip mismatch: {name}")
            parquet_files[path.name] = path
            con.register("validated", persisted.to_arrow())
            con.execute(f'CREATE TABLE "{name}" AS SELECT * FROM validated')
            con.unregister("validated")
            row_stats = frame.select(
                (pl.col("is_quality_eligible") & pl.col("pit_eligible")
                 & pl.col("effective_trade_date").is_not_null()).sum().alias("rows_in_pit_view"),
            ).row(0, named=True)
            dataset_stats[name] = {
                **pre_stats, **row_stats, "rows_admitted": frame.height,
                "schema": {col: str(dtype) for col, dtype in frame.schema.items()},
                "nulls_by_column": dict(zip(frame.columns, frame.null_count().row(0))),
                "coverage_by_symbol_year": _coverage(frame),
                "logical_sha256": logical_frame_sha256(frame),
            }

        bars = {}
        for name in RTH:
            partition = read_admitted(root, name, symbols)
            frame = prepare_rth(partition.frame, name, sessions, factors)
            reconcile_daily_prices(frame, daily)
            source_files.extend(partition.input_files)
            save(name, frame, partition.stats)
            if name != "rth_65m":
                bars[name] = frame
        derived = daily_realized_variance(bars["rth_5m"], bars["rth_15m"], sessions)
        del bars, frame, partition
        completeness = _universe_coverage(derived, universe)
        for name in ("massive_oi", "reconciled_oi", "massive_unusual"):
            partition = read_admitted(root, name, symbols)
            source_files.extend(partition.input_files)
            frame = prepare_unusual(partition.frame) if name == "massive_unusual" else prepare_oi(partition.frame, name)
            save(name, frame, partition.stats)
        save("daily_rv_intraday", derived, {})
        _create_views(con)
        con.execute("CHECKPOINT")
    validation = _verify_catalog(catalog, dataset_stats)
    inputs.update({path.relative_to(root).as_posix(): path for path in source_files})
    input_sha, input_hashes = hash_manifest(inputs)
    parquet_sha, parquet_hashes = hash_manifest(parquet_files)
    logical = {name: dataset_stats[name]["logical_sha256"] for name in DATASETS}
    report = json_safe({
        "schema_version": 1, "governance": TRACK_1B_GOVERNANCE,
        "data_root": str(root), "cutoff_utc_s": CUTOFF_UTC_S,
        "datasets": dataset_stats, "daily_completeness": completeness,
        "splits": _split_audit(split_source.frame, daily, factors, sessions),
        "float_quarantine": inspect_float_quarantine(root),
        "meta_quarantine_reason": META_REASON,
        "input_snapshot_sha256": input_sha, "input_files_sha256": input_hashes,
        "parquet_manifest_sha256": parquet_sha, "parquet_files_sha256": parquet_hashes,
        "logical_sha256": hashlib.sha256(canonical_json(logical).encode()).hexdigest(),
        "validation": validation,
        "methodology": [
            "RTH intervals use scheduled NYSE boundaries and UTC seconds. Bar views contain prefix coverage through bar end.",
            "Daily RV requires the full 5m grid and 5m-to-15m reconciliation. Source minute completeness is a separate flag.",
            "Returns start at the first open and continue between closes. BV uses the pi/2 and n/(n-1) factors.",
            "Overnight uses consecutive NYSE sessions, observed boundary bars and safe split ratios on the effective date.",
            "The forward price factor multiplies safe effective ratios through the row date. Stored bars retain raw OHLCV.",
            f"META before {META_START} is excluded consistently with F3-9 ({META_REASON}).",
            "OI uses the exact next NYSE opening, with the cutoff-day effective date and time left null.",
            "Source OI missing sentinels and unavailable or nonfinite metrics are stored as Arrow/SQL null.",
            "Unusual preserves the producer-assigned availability timestamp. Historical receipt time is unobserved.",
            "The SPY/QQQ panel uses exact effective sessions and literal UTC thresholds for unusual at open and by close.",
            "Source byte seals include the original files. Holdout observation values are excluded from analytical admission.",
            "The reproducibility test compares Parquet and report bytes and verifies every DuckDB schema and ordered relation.",
        ],
    })
    report["report_sha256"] = hashlib.sha256(canonical_json(report).encode()).hexdigest()
    return report


def build_intraday_flow_pipeline(
    data_root: str | Path | None = None, *, out_dir: Path | None = None,
    reports_dir: Path | None = None, symbols: tuple[str, ...] | None = None,
) -> dict:
    root = resolve_data_root(data_root)
    out = _scoped_path(out_dir or DEFAULT_OUT, DEFAULT_OUT)
    reports = _scoped_path(reports_dir or DEFAULT_REPORTS, DEFAULT_REPORTS)
    if root.is_relative_to(out) or out.is_relative_to(root) or reports.is_relative_to(root):
        raise ValueError("Input data and output directories must be disjoint")
    out.mkdir(parents=True, exist_ok=True)
    lock = out / ".track-1b-build.lock"
    with lock.open("x", encoding="utf-8"):
        pass
    try:
        with TemporaryDirectory(prefix=".stage-", dir=out) as scratch:
            stage = Path(scratch)
            report = _build_stage(root, stage, symbols)
            json_file = stage / f"{REPORT}.json"
            md_file = stage / f"{REPORT}.md"
            json_file.write_text(json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")
            md_file.write_text(_render_report(report), encoding="utf-8")
            staged = [(stage / "parquet" / f"{name}.parquet", out / "parquet" / f"{name}.parquet") for name in DATASETS]
            staged.extend([(stage / CATALOG, out / CATALOG), (json_file, reports / json_file.name), (md_file, reports / md_file.name)])
            _publish(staged, stage / "backup")
    finally:
        lock.unlink()
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-root", type=Path)
    args = parser.parse_args()
    report = build_intraday_flow_pipeline(args.data_root)
    print(f"Track 1B | {report['governance']['phase']} | cutoff {MAX_PIT_DATE} ({CUTOFF_UTC_S} UTC)")
    for name, entry in report["datasets"].items():
        print(f"{name}: {entry['rows_admitted']} Parquet rows, {entry['rows_in_pit_view']} PIT view rows")
    print(f"{PANEL}: {report['validation']['catalog_rows'][PANEL]} rows")
    print(f"Holdout rows admitted: {report['validation']['holdout_rows_admitted']}")
    print(f"Logical SHA-256: {report['logical_sha256']}")
    print(f"Parquet manifest SHA-256: {report['parquet_manifest_sha256']}")
    print(f"Report SHA-256: {report['report_sha256']}")
    print(f"Catalog: {DEFAULT_OUT / CATALOG}")
    print(f"Reports: {DEFAULT_REPORTS / (REPORT + '.json')} and {DEFAULT_REPORTS / (REPORT + '.md')}")


if __name__ == "__main__":
    main()

