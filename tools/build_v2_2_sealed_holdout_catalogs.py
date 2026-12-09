"""Build and verify the isolated v2-2 catalogs without reporting market values."""

from __future__ import annotations

from datetime import date, datetime, timedelta
import json
from itertools import zip_longest
import math
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from typing import Any

import duckdb
import numpy as np
import polars as pl
import pyarrow as pa

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "research/options_pit_pipeline/src"))

from options_pit_pipeline.audit import sha256_file
from options_pit_pipeline.builder import WHAM_NUMERIC_PATHS, prepare_frame
from options_pit_pipeline.contracts import CALENDAR_SETS, ET, MAX_PIT_DATE, next_session, session_close
from options_pit_pipeline.intraday_flow_builders import (
    CUTOFF_UTC_S, META_START, daily_realized_variance, prepare_rth, reconcile_daily_prices,
    session_dimensions, split_dimensions,
)

SEALED_HOLDOUT_END = date(2026, 11, 24)
SEALED_HOLDOUT_MAX_UTC_S = 1795554000
SEALED_HOLDOUT_START = next_session(MAX_PIT_DATE)
BASE = Path("C:/dev/QuantOptionsTerminal/research")
DATA_ROOT = BASE / "avwap_oracle/data"
OUT_ROOT = BASE / "options_pit_pipeline/out"
DESTINATION = OUT_ROOT / "sealed_holdout_v2_2_20261124"
DAILY = "pit_catalog.duckdb"
INTRADAY = "pit_intraday_flow_catalog.duckdb"
BASELINE = {DAILY: OUT_ROOT / DAILY, INTRADAY: OUT_ROOT / "intraday_flow" / INTRADAY}
DAILY_TABLES = ("ohlcv", "splits", "orats_cores", "orats_summaries", "orats_wham")
INTRADAY_TABLES = ("rth_5m", "daily_rv_intraday")
SOURCES = {
    "ohlcv": "canonical/rth_1D",
    "splits": "events/corporate_actions",
    "orats_cores": "derivatives/orats_cores",
    "orats_summaries": "derivatives/orats_summaries",
    "orats_wham": "derivatives/orats_wham",
    "rth_5m": "canonical/rth_5m",
    "rth_15m": "canonical/rth_15m",
}
NEXT_OPEN = "NEXT_SESSION_OPEN"
AVAILABLE = "AVAILABLE"
BEYOND = "NEXT_SESSION_BEYOND_PIT_CUTOFF"
CONFIG = {"enable_external_access": "false", "threads": "1"}
BAR_COLUMNS = {"ts_open_utc_s": "time", "o": "open", "h": "high", "l": "low", "c": "close", "W": "volume"}


class BuildError(RuntimeError):
    """An error whose text is restricted to safe metadata."""


def _admitted(dataset: str) -> pl.DataFrame:
    root = DATA_ROOT.resolve(strict=True)
    directory = (root / SOURCES[dataset]).resolve(strict=True)
    if not directory.is_relative_to(root):
        raise BuildError(f"Source directory escapes the allowed root for {dataset}")
    pattern = "*_splits.parquet" if dataset == "splits" else "*.parquet"
    files = sorted(directory.glob(pattern))
    if not files or any(not path.resolve(strict=True).is_relative_to(directory) for path in files):
        raise BuildError(f"Source files missing or outside the allowed directory for {dataset}")
    days = "effective_date" if dataset == "splits" else "trade_date"
    scans = [pl.scan_parquet(path) for path in files]
    schema = scans[0].collect_schema()
    if any(scan.collect_schema() != schema for scan in scans[1:]):
        raise BuildError(f"Schema drift in {dataset}")
    scan = pl.concat(scans).with_columns(pl.col(days).cast(pl.Date, strict=True))
    # Keep null dates in the admission scan so that they fail closed below.
    admitted = (pl.col(days) <= SEALED_HOLDOUT_END) | pl.col(days).is_null()
    if dataset in ("rth_5m", "rth_15m", "ohlcv"):
        stamp = pl.col("ts_open_utc_s")
        admitted &= (stamp <= SEALED_HOLDOUT_MAX_UTC_S) | stamp.is_null()
    if dataset in ("rth_5m", "rth_15m"):
        admitted &= ~((pl.col("ticker") == "META") & (pl.col(days) < META_START))
    frame = scan.filter(admitted).collect()
    if frame[days].null_count() or frame["ticker"].null_count():
        raise BuildError(f"Required date or symbol is null in {dataset}")
    if dataset == "splits":
        frame = frame.rename({"effective_date": "trade_date"})
    return frame


def _assert_sealed_dates(frame: pl.DataFrame, dataset: str) -> None:
    for column, dtype in frame.schema.items():
        if isinstance(dtype, pl.Datetime) and (frame[column].dt.epoch("s") > SEALED_HOLDOUT_MAX_UTC_S).any():
            raise BuildError(f"Timestamp exceeded the sealed cutoff in {dataset}.{column}")
        if dtype == pl.Date and (frame[column] > SEALED_HOLDOUT_END).any():
            raise BuildError(f"Date exceeded the sealed cutoff in {dataset}.{column}")
        if column in ("time", "source_quote_ts_utc_s") or column.endswith("_utc_s"):
            seconds = frame[column]
            if (seconds > SEALED_HOLDOUT_MAX_UTC_S).any():
                raise BuildError(f"UTC cutoff exceeded in {dataset}.{column}")
    invalid = frame.filter(
        (pl.col("available_trade_date") < pl.col("source_trade_date"))
        | (pl.col("effective_trade_date") < pl.col("available_trade_date"))
        | (pl.col("effective_trade_date").is_null()
           & ((pl.col("source_trade_date") != SEALED_HOLDOUT_END)
              | (pl.col("availability_status") != BEYOND)))
    )
    if invalid.height:
        raise BuildError(f"Invalid temporal availability in {dataset}")


def _normalize_temporal(frame: pl.DataFrame, dataset: str) -> pl.DataFrame:
    is_split = dataset == "splits"
    frame = frame.rename({"ticker": "symbol"}).with_columns(pl.col("symbol").str.strip_chars().str.to_uppercase())
    effective = [day if is_split else next_session(day) for day in frame["trade_date"]]
    available = [day <= SEALED_HOLDOUT_END for day in effective]
    frame = frame.with_columns(
        pl.col("trade_date").alias("source_trade_date"),
        pl.col("trade_date").alias("available_trade_date"),
        pl.Series("effective_trade_date", [day if ok else None for day, ok in zip(effective, available, strict=True)],
                  dtype=pl.Date),
        pl.Series("availability_status", [AVAILABLE if ok else BEYOND for ok in available], dtype=pl.String),
        pl.lit("EFFECTIVE_SESSION_OPEN" if is_split else NEXT_OPEN).alias("availability_timing"),
        pl.lit(dataset).alias("source_dataset"), pl.lit(True).alias("pit_eligible"),
    ).sort("symbol", "source_trade_date")
    if frame.select(pl.struct("symbol", "source_trade_date").is_duplicated().any()).item():
        raise BuildError(f"Duplicate source key in {dataset}")
    return frame


def _extract_wham(frame: pl.DataFrame) -> pl.DataFrame:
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
    return result


def _daily_frame(dataset: str) -> pl.DataFrame:
    frame = _normalize_temporal(_admitted(dataset), dataset)
    if dataset == "ohlcv":
        frame = frame.rename(BAR_COLUMNS)
        invalid = frame.filter(
            (pl.col("time") <= 0) | pl.col("time").is_null()
            | ~pl.all_horizontal(pl.col("open", "high", "low", "close", "volume").is_finite().fill_null(False))
            | (pl.col("volume") < 0) | (pl.col("high") < pl.max_horizontal("open", "close"))
            | (pl.col("low") > pl.min_horizontal("open", "close"))
        )
        if invalid.height:
            raise BuildError("Invalid canonical daily OHLCV")
    rename = {name: name.replace("_orats_ref_px_blocked_", "orats_spot_")
              for name in frame.columns if name.startswith("_orats_ref_px_blocked_")}
    quality = pl.col("safe_to_apply").fill_null(False) if dataset == "splits" else pl.lit(True)
    frame = frame.rename(rename).with_columns(quality.alias("is_quality_eligible"))
    return _extract_wham(frame) if dataset == "orats_wham" else prepare_frame(frame, dataset)


def _write_table(connection, dataset: str, frame: pl.DataFrame) -> None:
    _assert_sealed_dates(frame, dataset)
    connection.register("admitted", frame.to_arrow())
    try:
        connection.execute(f'CREATE TABLE "{dataset}" AS SELECT * FROM admitted')
    finally:
        connection.unregister("admitted")


def _build(daily_file: Path, intraday_file: Path) -> None:
    daily = _daily_frame("ohlcv")
    splits = _daily_frame("splits")
    with duckdb.connect(str(daily_file), config=CONFIG) as connection:
        for dataset in DAILY_TABLES:
            frame = daily if dataset == "ohlcv" else splits if dataset == "splits" else _daily_frame(dataset)
            _write_table(connection, dataset, frame)
        connection.execute("CHECKPOINT")

    daily = daily.filter(~((pl.col("symbol") == "META") & (pl.col("trade_date") < META_START)))
    sessions = session_dimensions(daily["trade_date"])
    factors = split_dimensions(splits, daily)
    five = prepare_rth(_admitted("rth_5m").rename({"ticker": "symbol"}), "rth_5m", sessions, factors)
    reconcile_daily_prices(five, daily)
    fifteen = prepare_rth(_admitted("rth_15m").rename({"ticker": "symbol"}), "rth_15m", sessions, factors)
    rv = daily_realized_variance(five, fifteen, sessions)
    with duckdb.connect(str(intraday_file), config=CONFIG) as connection:
        _write_table(connection, "rth_5m", five)
        _write_table(connection, "daily_rv_intraday", rv)
        connection.execute("CHECKPOINT")


def _prefix(connection, table, *, sealed):
    cutoff = "trade_date <= ?"
    params = [MAX_PIT_DATE]
    if table in INTRADAY_TABLES:
        cutoff += " AND effective_at_utc_s <= ?"
        params.append(CUTOFF_UTC_S)
    columns = "*"
    if table in DAILY_TABLES and table != "splits":
        effective, status = (SEALED_HOLDOUT_START, AVAILABLE) if sealed else (None, BEYOND)
        counts = connection.execute(f"""
            SELECT count(*), count(*) FILTER (
                WHERE effective_trade_date IS NOT DISTINCT FROM ? AND availability_status = ?
                  AND availability_timing = ?)
            FROM "{table}" WHERE trade_date <= ? AND trade_date = ?
            """, [effective, status, NEXT_OPEN, MAX_PIT_DATE, MAX_PIT_DATE]).fetchone()
        if counts[0] != counts[1]:
            raise BuildError(f"Invalid boundary transition in {table}")
        if sealed:
            columns = ("* REPLACE (CASE WHEN trade_date = ? THEN NULL ELSE effective_trade_date END AS effective_trade_date, "
                       "CASE WHEN trade_date = ? THEN ? ELSE availability_status END AS availability_status)")
            params = [MAX_PIT_DATE, MAX_PIT_DATE, BEYOND, *params]
    order = "symbol, trade_date, bucket_id" if table == "rth_5m" else "symbol, trade_date"
    return connection.execute(f'SELECT {columns} FROM "{table}" WHERE {cutoff} ORDER BY {order}',
                              params).fetch_record_batch(65_536)


def _same_rows(left, right) -> bool:
    if not left.schema.equals(right.schema):
        return False
    for a, b in zip_longest(left, right):
        if a is None or b is None or a.num_rows != b.num_rows:
            return False
        for x, y in zip(a.columns, b.columns, strict=True):
            if pa.types.is_floating(x.type):
                if not x.is_null().equals(y.is_null()):
                    return False
                x_bits = x.drop_null().to_numpy().view(f"uint{x.type.bit_width}")
                y_bits = y.drop_null().to_numpy().view(f"uint{y.type.bit_width}")
                if not np.array_equal(x_bits, y_bits):
                    return False
            elif not x.equals(y):
                return False
    return True


def _verify(staged: Path, baseline: Path, tables: tuple[str, ...]) -> list[str]:
    summary = []
    with (duckdb.connect(str(staged), read_only=True, config=CONFIG) as new,
          duckdb.connect(str(baseline), read_only=True, config=CONFIG) as old):
        if set(new.execute("SHOW TABLES").fetchnumpy()["name"]) != set(tables):
            raise BuildError(f"Unexpected tables in {staged.name}")
        for table in tables:
            if not _same_rows(_prefix(new, table, sealed=True), _prefix(old, table, sealed=False)):
                raise BuildError(f"Bitwise prefix parity failed in {table}")
            rows, first, last, sealed_dates = new.execute(f"""
                SELECT count(*), min(trade_date), max(trade_date),
                       count(DISTINCT trade_date) FILTER (WHERE trade_date BETWEEN ? AND ?)
                FROM "{table}" WHERE trade_date <= ?
                """, [SEALED_HOLDOUT_START, SEALED_HOLDOUT_END, SEALED_HOLDOUT_END]).fetchone()
            summary.append(f"{table} rows={rows} min_date={first} max_date={last} sealed_dates={sealed_dates} "
                           f"parity_through_{MAX_PIT_DATE}=PASS")
    return summary


def _publish(staged: Path) -> None:
    DESTINATION.mkdir(exist_ok=True)
    published = []
    try:
        for name in BASELINE:
            target = DESTINATION / name
            os.link(staged / name, target)
            published.append(target)
    except BaseException:
        for path in published:
            path.unlink()
        raise


def main() -> None:
    if (SEALED_HOLDOUT_END.isoformat() in CALENDAR_SETS["CLOSED"]
            or int(session_close(SEALED_HOLDOUT_END).timestamp()) != SEALED_HOLDOUT_MAX_UTC_S):
        raise BuildError("Sealed cutoff disagrees with the approved NYSE calendar")
    if DESTINATION.is_symlink() or DESTINATION.resolve() != OUT_ROOT.resolve() / DESTINATION.name:
        raise BuildError("Sealed output directory must be isolated")
    if DESTINATION.exists() and any(DESTINATION.iterdir()):
        raise BuildError("Sealed output directory is already populated")
    before = {name: sha256_file(path) for name, path in BASELINE.items()}
    with TemporaryDirectory(dir=OUT_ROOT, prefix=".sealed_v2_2_stage_") as folder:
        staged = Path(folder)
        _build(staged / DAILY, staged / INTRADAY)
        lines = _verify(staged / DAILY, BASELINE[DAILY], DAILY_TABLES)
        lines.extend(_verify(staged / INTRADAY, BASELINE[INTRADAY], INTRADAY_TABLES))
        after = {name: sha256_file(path) for name, path in BASELINE.items()}
        if before != after:
            raise BuildError("Exploratory catalog hash changed")
        for name in BASELINE:
            lines.append(f"sealed {name} sha256={sha256_file(staged / name)}")
            lines.append(f"exploratory {name} sha256={before[name]} unchanged=PASS")
        _publish(staged)
    print("\n".join(lines))


if __name__ == "__main__":
    try:
        main()
    except BuildError as error:
        raise SystemExit(str(error)) from None
    except Exception as error:
        raise SystemExit(f"Sealed catalog build failed ({type(error).__name__})") from None
