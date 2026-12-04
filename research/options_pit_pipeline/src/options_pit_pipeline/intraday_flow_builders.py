"""PIT normalization and causal realized variance for the isolated Track 1B build."""
from __future__ import annotations

from bisect import bisect_right
from datetime import date, datetime, time, timedelta
from math import isfinite, pi
from pathlib import Path
from typing import Iterable

import polars as pl

from .audit import APPENDIX_DIRS
from .contracts import (
    CALENDAR_SETS, ET, HOLDOUT_END, HOLDOUT_START, MAX_PIT_DATE,
    HoldoutBarrierBreachError, ReadResult, assert_barrier, next_session, session_close,
)

RTH = {"rth_5m": 5, "rth_15m": 15, "rth_65m": 65}
DATASETS = (*RTH, "massive_oi", "reconciled_oi", "massive_unusual", "daily_rv_intraday")
META_START = date(2022, 6, 9)
META_REASON = "TICKER_REUSE_ENTITY_MISMATCH_PRE_2022_06_09"
CUTOFF_UTC_S = int(session_close(MAX_PIT_DATE).timestamp())
BAR_VALUES = {"o": "open", "h": "high", "l": "low", "c": "close", "W": "volume"}
COMMON = (
    "symbol", "trade_date", "source_trade_date", "available_trade_date", "effective_trade_date",
    "effective_at_utc_s", "availability_timing", "availability_status", "source_dataset",
    "pit_eligible", "is_quality_eligible",
)
UNUSUAL_SCHEMA = {
    "available_trade_date": pl.Date, "effective_trade_date": pl.Date, "effective_at_utc_s": pl.Int64,
    "availability_timing": pl.String, "availability_status": pl.String,
}


def _open_utc_s(day: date) -> int:
    return int(datetime.combine(day, time(9, 30), ET).timestamp())


def _bounds(day: date) -> tuple[int, int]:
    return _open_utc_s(day), int(session_close(day).timestamp())


def _previous_session(day: date) -> date:
    prior = day - timedelta(days=1)
    while prior.weekday() >= 5 or prior.isoformat() in CALENDAR_SETS["CLOSED"]:
        prior -= timedelta(days=1)
    session_close(prior)
    return prior


def session_dimensions(days: Iterable[date]) -> pl.DataFrame:
    dates = sorted(set(days))
    bounds = [_bounds(day) for day in dates]
    return pl.DataFrame(
        {
            "trade_date": dates,
            "session_open_utc_s": [opening for opening, _ in bounds],
            "session_close_utc_s": [closing for _, closing in bounds],
            "expected_session_minutes": [(closing - opening) // 60 for opening, closing in bounds],
            "previous_session_date": [_previous_session(day) for day in dates],
            "is_early_close": [day.isoformat() in CALENDAR_SETS["EARLY"] for day in dates],
        },
        schema={
            "trade_date": pl.Date, "session_open_utc_s": pl.Int64, "session_close_utc_s": pl.Int64,
            "expected_session_minutes": pl.Int32, "previous_session_date": pl.Date,
            "is_early_close": pl.Boolean,
        },
    )


def read_admitted(
    root: Path, dataset: str, symbols: tuple[str, ...] | None = None,
) -> ReadResult:
    """Count exclusions on metadata projections before loading eligible payloads."""
    relative = APPENDIX_DIRS[dataset]
    directory = (root / relative).resolve()
    if not directory.is_relative_to(root):
        raise ValueError(f"Source path escapes data root: {relative}")
    files = tuple(path for path in sorted(directory.glob("*.parquet"))
                  if symbols is None or path.stem in symbols)
    if not files:
        raise FileNotFoundError(f"No local input files for {dataset}")
    if any(not path.resolve().is_relative_to(root) for path in files):
        raise ValueError(f"Source file escapes data root: {relative}")
    scans = [pl.scan_parquet(path) for path in files]
    schema = scans[0].collect_schema()
    if any(scan.collect_schema() != schema for scan in scans[1:]):
        raise ValueError(f"Schema drift in {dataset}")
    scan = pl.concat(scans).with_columns(pl.col("trade_date").cast(pl.Date, strict=True))
    days = pl.col("trade_date")
    inside = days <= MAX_PIT_DATE
    old_meta = (pl.col("ticker") == "META") & (days < META_START)
    stats = scan.select(
        pl.len().alias("rows_in_source"), days.min().alias("min_source_date"),
        days.max().alias("max_source_date"), days.null_count().alias("null_dates"),
        inside.sum().alias("rows_at_or_before_cutoff"),
        days.is_between(HOLDOUT_START, HOLDOUT_END).sum().alias("holdout_rows_excluded"),
        (days > HOLDOUT_END).sum().alias("after_holdout_rows_excluded"),
    ).collect().row(0, named=True)
    if stats.pop("null_dates"):
        raise ValueError(f"Null source trade_date in {dataset}")
    metadata = scan.filter(inside)
    stats.update(metadata.select(
        (old_meta).sum().alias("meta_rows_quarantined"),
        days.filter(old_meta).n_unique().alias("meta_sessions_quarantined"),
    ).collect().row(0, named=True))
    admissible = inside & ~old_meta
    if dataset == "massive_unusual":
        available = pl.col("available_at_utc_s")
        stamps = metadata.select("trade_date", "available_at_utc_s").collect()
        timing = stamps.join(session_dimensions(stamps["trade_date"]), on="trade_date", how="left").with_columns(
            pl.from_epoch(available, time_unit="s").dt.replace_time_zone("UTC")
            .dt.convert_time_zone("America/New_York").dt.date().alias("_available_date"),
        ).select(
            (available > CUTOFF_UTC_S).sum().alias("availability_after_cutoff_excluded"),
            available.null_count().alias("availability_missing_excluded"),
            (available < 1).sum().alias("availability_nonpositive_excluded"),
            available.is_between(pl.col("session_open_utc_s"), pl.col("session_close_utc_s"))
            .sum().alias("availability_intraday"),
            ((available > pl.col("session_close_utc_s")) & (pl.col("_available_date") == days))
            .sum().alias("availability_same_day_post_close"),
            (pl.col("_available_date") > days).sum().alias("availability_later_date"),
        ).row(0, named=True)
        stats.update(timing)
        admissible &= available.is_between(1, CUTOFF_UTC_S)
    frame = scan.filter(admissible).collect().rename({"ticker": "symbol"})
    stats["source_path"] = relative
    stats["files"] = len(files)
    if frame.select((pl.col("symbol").is_null() | (pl.col("symbol") == "")).any()).item():
        raise ValueError(f"Invalid symbol in {dataset}")
    return ReadResult(frame, stats, files)


def split_dimensions(splits: pl.DataFrame, observations: pl.DataFrame) -> pl.DataFrame:
    """Apply verified effective ratios in forward chronological order."""
    events: dict[str, list[tuple[date, float, float | None, str]]] = {}
    for row in splits.sort("symbol", "trade_date").iter_rows(named=True):
        symbol, day = row["symbol"], row["trade_date"]
        items = events.setdefault(symbol, [])
        if items and items[-1][0] == day:
            raise ValueError(f"Duplicate split at {symbol} {day}")
        cumulative = items[-1][1] if items else 1.0
        ratio, status = None, "UNVERIFIED_SPLIT"
        if row["safe_to_apply"]:
            base, target = row["split_from_canonical"], row["split_to_canonical"]
            if not all(value is not None and isfinite(value) and value > 0 for value in (base, target)):
                raise ValueError(f"Invalid verified split at {symbol} {day}")
            ratio, status = target / base, "SAFE_VERIFIED"
            cumulative *= ratio
            if not isfinite(cumulative) or cumulative <= 0:
                raise ValueError(f"Invalid cumulative split factor at {symbol} {day}")
        items.append((day, cumulative, ratio, status))
    effective_dates = {symbol: [item[0] for item in items] for symbol, items in events.items()}
    rows = []
    for symbol, day in observations.select("symbol", "trade_date").unique().sort("symbol", "trade_date").iter_rows():
        index = bisect_right(effective_dates.get(symbol, ()), day) - 1
        factor, ratio, status = 1.0, 1.0, "NO_SPLIT"
        if index >= 0:
            event_day, factor, event_ratio, event_status = events[symbol][index]
            if event_day == day:
                ratio, status = event_ratio, event_status
        rows.append((symbol, day, factor, ratio, status))
    return pl.DataFrame(
        rows, orient="row",
        schema={"symbol": pl.String, "trade_date": pl.Date, "price_split_factor": pl.Float64,
                "split_ratio_on_trade_date": pl.Float64, "split_status": pl.String},
    )


def _add_pit_fields(frame: pl.DataFrame, dataset: str) -> pl.DataFrame:
    result = frame.with_columns(
        pl.col("trade_date").alias("source_trade_date"),
        pl.lit(dataset).alias("source_dataset"),
        pl.lit(True).alias("pit_eligible"),
    )
    return result.select(*COMMON, pl.exclude(*COMMON))


def prepare_rth(
    frame: pl.DataFrame, dataset: str, sessions: pl.DataFrame, splits: pl.DataFrame,
) -> pl.DataFrame:
    minutes = RTH[dataset]
    keys = ["symbol", "trade_date"]
    bar = (frame.rename({**BAR_VALUES, "ts_open_utc_s": "bar_start_utc_s", "mu": "vw",
                         "M2_within": "m2_within", "bar_count": "n_source_minutes"})
           .join(sessions.drop("previous_session_date"), on="trade_date", how="left", validate="m:1")
           .join(splits, on=keys, how="left", validate="m:1")
           .sort(*keys, "bucket_id")
           .with_columns(
               pl.col("bar_start_utc_s").alias("time"),
               pl.min_horizontal(pl.col("bar_start_utc_s") + minutes * 60,
                                 "session_close_utc_s").alias("bar_end_utc_s"),
               pl.col("bucket_id").cum_count().over(keys).alias("_observed_buckets"),
               pl.col("n_source_minutes").cum_sum().over(keys).alias("_observed_minutes"),
           )
           .with_columns(((pl.col("bar_end_utc_s") - pl.col("bar_start_utc_s")) // 60)
                         .cast(pl.Int32).alias("expected_source_minutes")))
    valid = (
        pl.col("session_close_utc_s").is_not_null() & pl.col("price_split_factor").is_not_null()
        & pl.col("bar_start_utc_s").is_between(pl.col("session_open_utc_s"), pl.col("session_close_utc_s"), closed="left")
        & (pl.col("bar_start_utc_s") == pl.col("session_open_utc_s") + pl.col("bucket_id") * minutes * 60)
        & pl.col("n_source_minutes").is_between(1, pl.col("expected_source_minutes"))
        & pl.all_horizontal(pl.col("open", "high", "low", "close", "volume", "vw").is_finite()
                            & (pl.col("open", "high", "low", "close", "volume", "vw") > 0))
        & pl.col("m2_within").is_finite() & (pl.col("m2_within") >= 0)
        & (pl.col("low") <= pl.min_horizontal("open", "close"))
        & (pl.col("high") >= pl.max_horizontal("open", "close"))
        & (pl.col("bucket_id").diff().over(keys).fill_null(1) > 0)
    )
    if not bar.select(valid.fill_null(False).all()).item():
        raise ValueError(f"Invalid canonical bar, grid, or duplicate in {dataset}")
    gap = ((pl.col("_observed_buckets") != pl.col("bucket_id") + 1)
           | (pl.col("_observed_minutes") != (pl.col("bar_end_utc_s") - pl.col("session_open_utc_s")) // 60))
    return _add_pit_fields(bar.with_columns(
        pl.col("trade_date").alias("available_trade_date"),
        pl.col("trade_date").alias("effective_trade_date"),
        pl.col("bar_end_utc_s").alias("effective_at_utc_s"),
        pl.lit("BAR_END").alias("availability_timing"),
        pl.lit("AVAILABLE").alias("availability_status"),
        pl.lit(True).alias("is_quality_eligible"),
        pl.when(gap).then(pl.lit("PREFIX_WITH_GAPS")).otherwise(pl.lit("COMPLETE_PREFIX"))
          .alias("session_coverage_status"),
    ).drop("_observed_buckets", "_observed_minutes", "expected_session_minutes"), dataset)


def _ohlcv_rollup() -> list[pl.Expr]:
    return [pl.col("open").first(), pl.col("high").max(), pl.col("low").min(), pl.col("close").last(),
            pl.col("volume").sum(), pl.col("n_source_minutes").sum()]


def _matches_ohlcv() -> pl.Expr:
    return pl.all_horizontal(
        [pl.col(column) == pl.col(f"{column}_check")
         for column in ("open", "high", "low", "close", "n_source_minutes")]
        + [(pl.col("volume") - pl.col("volume_check")).abs()
           <= 1e-9 * pl.max_horizontal(pl.lit(1.0), pl.col("volume_check").abs())]
    ).fill_null(False)


def reconcile_daily_prices(bars: pl.DataFrame, daily: pl.DataFrame) -> None:
    """Require the same raw price basis as Track 1 at every observed session edge."""
    keys = ["symbol", "trade_date"]
    expected = daily.select(*keys, *BAR_VALUES.values(), pl.col("bar_count").alias("n_source_minutes"))
    rolled = bars.group_by(keys).agg(*_ohlcv_rollup()).join(
        expected, on=keys, how="full", coalesce=True, suffix="_check", validate="1:1",
    )
    if not rolled.select(_matches_ohlcv().all()).item():
        raise ValueError("Raw intraday OHLCV or source-minute totals disagree with Track 1 daily")


def daily_realized_variance(
    five: pl.DataFrame, fifteen: pl.DataFrame, sessions: pl.DataFrame,
) -> pl.DataFrame:
    keys = ["symbol", "trade_date"]
    bucket_key = [*keys, "bucket_id"]
    rolled_15m = five.with_columns(pl.col("bucket_id") // 3).group_by(bucket_key).agg(*_ohlcv_rollup())
    parity = (rolled_15m.join(
        fifteen.select(*bucket_key, *BAR_VALUES.values(), "n_source_minutes"),
        on=bucket_key, how="full", coalesce=True, suffix="_check", validate="1:1",
    ).group_by(keys).agg(_matches_ohlcv().all().alias("is_rth_15m_consistent")))
    returns = five.select(
        *keys, "bucket_id", "bar_start_utc_s", "bar_end_utc_s", "open", "close", "n_source_minutes",
        "split_ratio_on_trade_date",
        (pl.col("close") / pl.col("close").shift(1).over(keys).fill_null(pl.col("open"))).log().alias("_r"),
    ).with_columns((pl.col("_r") * pl.col("_r").shift(1).over(keys)).abs().alias("_adjacent"))
    day = (returns.group_by(keys).agg(
        pl.len().cast(pl.Int32).alias("n_bars_rth"),
        pl.col("n_source_minutes").sum().alias("n_source_minutes_session"),
        pl.col("open").first().alias("_open"), pl.col("close").last().alias("_close"),
        pl.col("bar_start_utc_s").first().alias("_first_start"),
        pl.col("bar_end_utc_s").last().alias("_last_end"),
        pl.col("split_ratio_on_trade_date").first().alias("_ratio"),
        pl.col("_r").pow(2).sum().alias("_rv"),
        pl.col("_adjacent").sum().alias("_adjacent_sum"),
    ).join(parity, on=keys, how="left", validate="1:1")
      .join(sessions, on="trade_date", how="left", validate="m:1")
      .with_columns(
          (pl.col("expected_session_minutes") // 5).cast(pl.Int32).alias("n_expected_bars_rth"),
          (pl.col("_first_start") == pl.col("session_open_utc_s")).alias("_has_open"),
          (pl.col("_last_end") == pl.col("session_close_utc_s")).alias("_has_close"),
      )
      .with_columns(
          (pl.col("n_bars_rth") == pl.col("n_expected_bars_rth")).alias("is_full_5m_grid"),
          (pl.col("n_source_minutes_session") == pl.col("expected_session_minutes")).alias("is_full_source_minutes"),
          pl.col("is_rth_15m_consistent").fill_null(False),
      ))
    preceding = day.select(
        "symbol", pl.col("trade_date").alias("previous_session_date"),
        pl.when("_has_close").then("_close").alias("_prev_close"),
    )
    day = day.join(preceding, on=["symbol", "previous_session_date"], how="left", validate="1:1")
    day = day.with_columns(
        (pl.col("is_full_5m_grid") & pl.col("is_full_source_minutes")).alias("is_full_rth_session"),
        (pl.col("is_full_5m_grid") & pl.col("is_rth_15m_consistent")).alias("is_quality_eligible"),
        (pl.col("_has_open") & pl.col("_prev_close").is_not_null() & pl.col("_ratio").is_not_null())
        .alias("is_overnight_eligible"),
    ).with_columns(
        pl.when("is_quality_eligible").then("_rv").alias("rv_5m_intraday"),
        pl.when("is_quality_eligible").then(
            (pi / 2) * pl.col("n_bars_rth") / (pl.col("n_bars_rth") - 1) * pl.col("_adjacent_sum")
        ).alias("bv_5m"),
        pl.when("is_overnight_eligible").then(
            (pl.col("_open") * pl.col("_ratio") / pl.col("_prev_close")).log().pow(2)
        ).alias("r_overnight_sq"),
    ).with_columns(
        (pl.col("rv_5m_intraday") + pl.col("r_overnight_sq")).alias("rv_5m_total"),
        (pl.col("rv_5m_intraday") - pl.col("bv_5m")).clip(lower_bound=0).alias("jump_5m"),
        pl.col("trade_date").alias("available_trade_date"),
        pl.col("trade_date").alias("effective_trade_date"),
        pl.col("session_close_utc_s").alias("effective_at_utc_s"),
        pl.lit("SESSION_CLOSE").alias("availability_timing"),
        pl.lit("AVAILABLE").alias("availability_status"),
    )
    return _add_pit_fields(
        day.drop("previous_session_date", *[c for c in day.columns if c.startswith("_")])
        .sort("symbol", "trade_date"), "daily_rv_intraday",
    )


def prepare_oi(frame: pl.DataFrame, dataset: str) -> pl.DataFrame:
    days = sorted(frame["trade_date"].unique())
    targets = [next_session(day) for day in days]
    timing = pl.DataFrame(
        {
            "trade_date": days,
            "effective_trade_date": [day if day <= MAX_PIT_DATE else None for day in targets],
            "effective_at_utc_s": [_open_utc_s(day) if day <= MAX_PIT_DATE else None for day in targets],
        },
        schema={"trade_date": pl.Date, "effective_trade_date": pl.Date, "effective_at_utc_s": pl.Int64},
    )
    if dataset == "massive_oi":
        flag = "is_oi_total_consistent"
        values = ("total_call_oi", "total_put_oi", "total_oi")
        consistent = pl.col("total_call_oi") + pl.col("total_put_oi") == pl.col("total_oi")
    else:
        flag = "is_oi_confirmed"
        values = ("orats_total_oi_raw", "massive_total_oi_raw", "effective_total_oi")
        frame = frame.with_columns(pl.col("oi_asof_date").cast(pl.Date, strict=True))
        consistent = ((pl.col("oi_asof_date") == pl.col("trade_date"))
                      & ((pl.col("effective_total_oi") > 0)
                         | ((pl.col("effective_total_oi") == 0) & (pl.col("oi_source") == "BOTH_ZERO"))))
    for day in days:
        session_close(day)
    frame = frame.with_columns(pl.when(pl.col(c) >= 0).then(pl.col(c)).alias(c) for c in values)
    return _add_pit_fields(frame.join(timing, on="trade_date", how="left", validate="m:1")
        .with_columns(
            (consistent & pl.col(values[-1]).is_not_null()).fill_null(False).alias(flag),
            pl.col("trade_date").alias("available_trade_date"),
            pl.lit("NEXT_SESSION_OPEN").alias("availability_timing"),
            pl.when(pl.col("effective_trade_date").is_not_null()).then(pl.lit("AVAILABLE"))
            .otherwise(pl.lit("NEXT_SESSION_BEYOND_PIT_CUTOFF")).alias("availability_status"),
        ).with_columns(pl.col(flag).alias("is_quality_eligible")).sort("symbol", "trade_date"), dataset)


def prepare_unusual(frame: pl.DataFrame) -> pl.DataFrame:
    timing = []
    for day, stamp in frame.select("trade_date", "available_at_utc_s").iter_rows():
        source_open, source_close = _bounds(day)
        actual_day = datetime.fromtimestamp(stamp, ET).date()
        if stamp < source_open or stamp > CUTOFF_UTC_S:
            raise HoldoutBarrierBreachError("Invalid unusual availability at normalization boundary")
        if stamp <= source_close:
            target, policy = day, "INTRADAY"
        else:
            local_session = actual_day.weekday() < 5 and actual_day.isoformat() not in CALENDAR_SETS["CLOSED"]
            target = (actual_day if local_session and stamp <= _bounds(actual_day)[1] else next_session(actual_day))
            target, policy = max(next_session(day), target), "NEXT_SESSION_OPEN"
        effective = max(stamp, _open_utc_s(target))
        timing.append((actual_day, target, effective, policy, "AVAILABLE"))
    result = frame.hstack(pl.DataFrame(timing, orient="row", schema=UNUSUAL_SCHEMA))
    result = result.with_columns(
        pl.when(pl.col(name).is_finite()).then(pl.col(name)).alias(name)
        for name, dtype in frame.schema.items() if dtype.is_float()
    ).with_columns(pl.col("is_complete_day").fill_null(False).alias("is_quality_eligible"))
    return _add_pit_fields(result.sort("symbol", "trade_date"), "massive_unusual")


def validate_frame(frame: pl.DataFrame, dataset: str) -> None:
    assert_barrier(frame)
    key = ["symbol", "bar_start_utc_s" if dataset in RTH else "source_trade_date"]
    if frame.select(pl.struct(key).is_duplicated().any()).item() or not frame.equals(frame.sort(key)):
        raise ValueError(f"Nonunique or unsorted keys in {dataset}")
    for name, dtype in frame.schema.items():
        if name.endswith("_utc_s") or name == "time":
            values = frame[name]
            if ((values < 1) | (values > CUTOFF_UTC_S)).any():
                raise HoldoutBarrierBreachError(f"{dataset}.{name} outside PIT UTC seconds")
        if dtype.is_float() and (~frame[name].is_finite()).any():
            raise ValueError(f"{dataset}.{name} contains non-finite values")
    if frame.select((pl.col("effective_trade_date").is_null() != pl.col("effective_at_utc_s").is_null()).any()).item():
        raise ValueError(f"Incomplete effective time in {dataset}")

