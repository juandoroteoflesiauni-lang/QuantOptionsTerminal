"""Typed extraction and a six-table/six-view local catalog. No forward fills."""
from __future__ import annotations

import json
import math
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb
import polars as pl

from .contracts import DATASETS, ET, MAX_PIT_DATE, PACKAGE_ROOT, assert_barrier, session_close

WHAM_NUMERIC_PATHS = (
    "contango10d", "macroShare10d", "spot",
    "impliedVsRealized.d5", "impliedVsRealized.d10",
    "exMacroCurveR2.line", "exMacroCurveR2.quadratic",
    "hv.d1", "hv.d5", "hv.d10", "hv.d20",
    "iv.d1", "iv.d3", "iv.d5", "iv.d10", "iv.d15",
    "ivExMacro.d1", "ivExMacro.d3", "ivExMacro.d5", "ivExMacro.d10", "ivExMacro.d15",
    "today.moveMultiple", "today.moveMultipleMedian", "today.restOfDayMovePct",
    "nextSession.impliedMovePct", "nextSession.moveMultiple", "nextSession.moveMultipleMedian",
)


def extract_wham(frame: pl.DataFrame) -> pl.DataFrame:
    """Decode a fixed scalar allowlist; forecasts never establish availability."""
    typed: list[dict[str, Any]] = []
    for row in frame.iter_rows(named=True):
        output: dict[str, Any] = {}
        reasons: list[str] = []
        try:
            payload = json.loads(row["payload_json"])
            if not isinstance(payload, dict):
                raise ValueError("WHAM payload must be an object")
        except (ValueError, TypeError):
            payload = {}
            reasons.append("INVALID_PAYLOAD_JSON")
        quote = None
        try:
            quote = datetime.fromisoformat(payload["quoteDate"].replace("Z", "+00:00"))
            if quote.tzinfo is None:
                raise ValueError("Naive quote timestamp")
            quote = quote.astimezone(ET)
            if quote.date() != row["source_trade_date"]:
                reasons.append("QUOTE_SOURCE_DATE_MISMATCH")
                quote = None
        except (ValueError, TypeError, KeyError, AttributeError):
            reasons.append("INVALID_QUOTE_TIMESTAMP")
        close = session_close(row["source_trade_date"])
        bucket = "UNKNOWN"
        if quote is not None:
            if quote.hour == 9 and 33 <= quote.minute < 35:
                bucket = "MORNING_0933"
            elif close - timedelta(minutes=20) <= quote <= close:
                bucket = "NEAR_CLOSE"
        if bucket == "UNKNOWN":
            reasons.append("UNSUPPORTED_TIMING_BUCKET")
        try:
            if payload.get("tradeDate") != str(row["source_trade_date"]):
                reasons.append("PAYLOAD_TRADE_DATE_MISMATCH")
            if str(payload.get("ticker", "")).upper() != row["symbol"]:
                reasons.append("PAYLOAD_SYMBOL_MISMATCH")
            hv_as_of = datetime.strptime(payload["hv"]["asOf"], "%Y-%m-%d").date()
            if hv_as_of > row["source_trade_date"]:
                hv_as_of = None
                reasons.append("FUTURE_HV_AS_OF")
        except (ValueError, TypeError, KeyError):
            hv_as_of = None
            reasons.append("INVALID_HV_AS_OF")
        output.update(wham_quote_ts_et=quote, wham_timing_bucket=bucket, hv_as_of=hv_as_of)
        for path in WHAM_NUMERIC_PATHS:
            value: Any = payload
            for part in path.split("."):
                value = value.get(part) if isinstance(value, dict) else None
            name = "orats_spot_wham" if path == "spot" else path.replace(".", "_")
            if value is None:
                output[name] = None
            elif isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
                output[name] = float(value)
            else:
                output[name] = None
                reasons.append(f"INVALID_NUMERIC:{path}")
        output["wham_quality_reason"] = "|".join(sorted(set(reasons))) if reasons else "OK"
        output["wham_valid"] = not reasons and row["wham_status"] == "OK_DATA"
        typed.append(output)
    schema = {
        "wham_quote_ts_et": pl.Datetime("us", "America/New_York"),
        "wham_timing_bucket": pl.String, "hv_as_of": pl.Date,
        **{("orats_spot_wham" if p == "spot" else p.replace(".", "_")): pl.Float64 for p in WHAM_NUMERIC_PATHS},
        "wham_quality_reason": pl.String, "wham_valid": pl.Boolean,
    }
    parsed = pl.DataFrame(typed, schema=schema)
    result = frame.drop("payload_json").hstack(parsed).with_columns(
        (pl.col("is_quality_eligible") & pl.col("wham_valid")).alias("is_quality_eligible")
    ).drop("wham_valid")
    assert_barrier(result)
    return result


def prepare_frame(frame: pl.DataFrame, dataset: str) -> pl.DataFrame:
    """Add observed timing evidence, keeping NEXT_SESSION_OPEN as the decision policy."""
    if dataset == "orats_wham":
        return extract_wham(frame)
    if dataset in {"orats_cores", "orats_summaries"}:
        timestamps = []
        for row in frame.iter_rows(named=True):
            try:
                observed = datetime.fromisoformat(row["updated_at_raw"].replace("Z", "+00:00"))
                if observed.tzinfo is None:
                    raise ValueError("Naive updated timestamp")
                observed = observed.astimezone(ET)
                if observed.date() != row["source_trade_date"] or observed > session_close(row["source_trade_date"]):
                    raise ValueError("Inconsistent source observation")
            except (ValueError, TypeError, AttributeError) as exc:
                raise ValueError(f"INVALID_ORATS_UPDATED_AT: {row['symbol']} {row['source_trade_date']}") from exc
            timestamps.append(int(observed.timestamp()))
        return frame.with_columns(
            pl.Series("source_quote_ts_utc_s", timestamps, dtype=pl.Int64),
            pl.lit("EOD_T_MINUS_14M").alias("source_observation_timing"),
        )
    return frame.with_columns(pl.lit("EFFECTIVE_DATE_ONLY" if dataset == "splits" else "EOD_T").alias("source_observation_timing"))


def checked_output_path(path: str | Path) -> Path:
    """All outputs, including caller-selected test builds, must stay inside this package."""
    path = Path(path).resolve()
    if not path.is_relative_to(PACKAGE_ROOT) or path == PACKAGE_ROOT:
        raise ValueError("Output path must be strictly inside research/options_pit_pipeline")
    return path


def materialize(frames: dict[str, pl.DataFrame], out_dir: Path) -> dict[str, Path]:
    """Persist exactly six ordered Parquet tables and six physical DuckDB tables/views."""
    out_dir = checked_output_path(out_dir)
    if set(frames) != set(DATASETS):
        raise ValueError("Exactly the six Track 1 datasets are required")
    # Validate all inputs before writing the first artifact.
    for dataset, frame in frames.items():
        assert_barrier(frame)
        if frame.height != frame.unique(subset=["symbol", "source_trade_date"]).height:
            raise ValueError(f"DUPLICATE_PRIMARY_KEY: {dataset}")
        if not frame.equals(frame.sort(["symbol", "source_trade_date"])):
            raise ValueError(f"UNSORTED_DATASET: {dataset}")
        if "is_point_in_time" in frame and frame.filter(~pl.col("is_point_in_time").fill_null(False)).height:
            raise ValueError("FLOAT_NON_PIT_QUARANTINE")
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / ".gitignore").write_text("*.parquet\n*.duckdb\n*.wal\ntest-tmp/\n", encoding="utf-8")
    paths = {}
    for dataset in DATASETS:
        path = out_dir / "parquet" / dataset / "part-00000.parquet"
        path.parent.mkdir(parents=True, exist_ok=True)
        frames[dataset].write_parquet(path, compression="zstd", statistics=True)
        paths[dataset] = path
    catalog = out_dir / "pit_catalog.duckdb"
    with duckdb.connect(str(catalog), config={"enable_external_access": "false"}) as con:
        con.execute("BEGIN TRANSACTION")
        for view in ["v_pit_spy_qqq_panel", "v_pit_ohlcv", *[f"v_pit_{d}" for d in DATASETS[2:]]]:
            con.execute(f'DROP VIEW IF EXISTS "{view}"')
        for dataset in DATASETS:
            # Arrow registration avoids external SQL readers/extensions entirely.
            con.register("admitted", frames[dataset].to_arrow())
            con.execute(f'CREATE OR REPLACE TABLE "{dataset}" AS SELECT * FROM admitted ORDER BY symbol, source_trade_date')
            con.unregister("admitted")
        guard = ("pit_eligible AND is_quality_eligible AND source_trade_date <= DATE '2026-05-27' "
                 "AND available_trade_date <= DATE '2026-05-27' "
                 "AND (effective_trade_date IS NULL OR effective_trade_date <= DATE '2026-05-27')")
        for dataset in ("ohlcv", *DATASETS[2:]):
            con.execute(f'CREATE VIEW "v_pit_{dataset}" AS SELECT * FROM "{dataset}" WHERE {guard}')
        selections = [
            "o.symbol", "o.trade_date", "o.source_trade_date", "o.available_trade_date", "o.effective_trade_date",
            "o.availability_timing", "o.availability_status", "o.source_dataset", "o.pit_eligible",
            "o.time", "o.open", "o.high AS high_t_eod", "o.low AS low_t_eod",
            "o.close AS close_t_eod", "o.volume AS volume_t_eod",
        ]
        joins = []
        for index, dataset in enumerate(DATASETS[2:]):
            for suffix in ("t_eod", "t_lag1"):
                alias = f"d{index}_{suffix}"
                key = "source_trade_date" if suffix == "t_eod" else "effective_trade_date"
                joins.append(f'LEFT JOIN "v_pit_{dataset}" {alias} ON {alias}.symbol=o.symbol AND {alias}.{key}=o.trade_date')
                for column in frames[dataset].columns:
                    if column == "symbol":
                        continue
                    name = f"{dataset}_{column}_{suffix}"
                    selections.append(f'{alias}."{column}" AS "{name}"')
        con.execute('CREATE VIEW v_pit_spy_qqq_panel AS SELECT ' + ", ".join(selections)
                    + " FROM v_pit_ohlcv o " + " ".join(joins) + " WHERE o.symbol IN ('SPY','QQQ')")
        con.execute("COMMIT")
    return paths
