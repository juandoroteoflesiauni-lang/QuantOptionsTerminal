"""Offline source contracts. Dates are civil ET dates; bar timestamps are UTC seconds."""
from __future__ import annotations

import ast
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from enum import StrEnum
from pathlib import Path
from typing import Any, TypedDict
from zoneinfo import ZoneInfo

import polars as pl

PACKAGE_ROOT = Path(__file__).resolve().parents[2]
REPO_ROOT = PACKAGE_ROOT.parents[1]
HOLDOUT_START = date(2026, 5, 28)
HOLDOUT_END = date(2026, 11, 24)
MAX_PIT_DATE = date(2026, 5, 27)
ET = ZoneInfo("America/New_York")
DATASETS = ("ohlcv", "splits", "orats_cores", "orats_summaries", "orats_gex_opex", "orats_wham")
SOURCE_DIRS = {
    "ohlcv": "canonical/rth_1D", "splits": "events/corporate_actions",
    **{name: f"derivatives/{name}" for name in DATASETS[2:]},
}
DATE_COLUMNS = ("trade_date", "source_trade_date", "available_trade_date", "effective_trade_date")
GOVERNANCE = {
    "phase": "EXPLORATORY", "owner_engine": "DR-1", "used_sealed_holdout": False,
    "is_holdout_consumed": False, "universe_selection_mode": "RETROSPECTIVE_QUOTA",
    "holdout_start": str(HOLDOUT_START), "holdout_end": str(HOLDOUT_END),
    "max_pit_date": str(MAX_PIT_DATE),
}

# Read the approved local calendar as data, without importing network-capable adapters.
CALENDAR_FILE = REPO_ROOT / "research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py"
_CALENDAR_AST = ast.parse(CALENDAR_FILE.read_text(encoding="utf-8"))
CALENDAR_SETS = {
    node.target.id: frozenset(ast.literal_eval(node.value.args[0]))
    for node in _CALENDAR_AST.body
    if isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name)
    and node.target.id in {"CLOSED", "EARLY"} and isinstance(node.value, ast.Call)
}
if set(CALENDAR_SETS) != {"CLOSED", "EARLY"}:
    raise RuntimeError("Approved local NYSE calendar contract changed")


class AvailabilityTiming(StrEnum):
    NEXT_SESSION_OPEN = "NEXT_SESSION_OPEN"
    EFFECTIVE_SESSION_OPEN = "EFFECTIVE_SESSION_OPEN"


class HoldoutBarrierBreachError(RuntimeError):
    """A forbidden date reached a strict reader or an output boundary."""


class PitRecord(TypedDict):
    symbol: str
    trade_date: date
    source_trade_date: date
    available_trade_date: date
    effective_trade_date: date | None
    availability_timing: str
    availability_status: str
    source_dataset: str
    pit_eligible: bool
    is_quality_eligible: bool


@dataclass(frozen=True)
class ReadResult:
    frame: pl.DataFrame
    stats: dict[str, Any]
    input_files: tuple[Path, ...]


def next_session(day: date) -> date:
    """Next session using the repository's approved 2020–2028 calendar only."""
    if not 2020 <= day.year <= 2028:
        raise ValueError(f"HISTORICAL_CALENDAR_OUT_OF_COVERAGE: {day}")
    candidate = day + timedelta(days=1)
    while candidate.weekday() >= 5 or str(candidate) in CALENDAR_SETS["CLOSED"]:
        candidate += timedelta(days=1)
    if candidate.year > 2028:
        raise ValueError(f"HISTORICAL_CALENDAR_OUT_OF_COVERAGE: {candidate}")
    return candidate


def session_close(day: date) -> datetime:
    """Verified ET close; never invent a session outside calendar coverage."""
    if not 2020 <= day.year <= 2028:
        raise ValueError(f"HISTORICAL_CALENDAR_OUT_OF_COVERAGE: {day}")
    if day.weekday() >= 5 or str(day) in CALENDAR_SETS["CLOSED"]:
        raise ValueError(f"NOT_A_US_SESSION: {day}")
    return datetime(day.year, day.month, day.day, 13 if str(day) in CALENDAR_SETS["EARLY"] else 16, tzinfo=ET)


def assert_barrier(frame: pl.DataFrame) -> None:
    """Reject forbidden dates, including prefixed dates in the consolidated panel."""
    for name, dtype in frame.schema.items():
        if dtype == pl.Date and (frame[name] > MAX_PIT_DATE).any():
            raise HoldoutBarrierBreachError(f"{name} exceeds MAX_PIT_DATE={MAX_PIT_DATE}")
    for name in ("symbol", "source_trade_date", "available_trade_date"):
        if name in frame.columns and frame[name].null_count():
            raise ValueError(f"Required PIT column contains null: {name}")
    if set(DATE_COLUMNS).issubset(frame.columns):
        invalid = frame.filter(
            (pl.col("available_trade_date") < pl.col("source_trade_date"))
            | (pl.col("effective_trade_date") < pl.col("available_trade_date"))
            | (pl.col("effective_trade_date").is_null() & (
                (pl.col("source_trade_date") != MAX_PIT_DATE)
                | (pl.col("availability_status") != "NEXT_SESSION_BEYOND_PIT_CUTOFF")
            ))
        )
        if invalid.height:
            raise ValueError("INVALID_TEMPORAL_AVAILABILITY_CONTRACT")


def normalize_temporal(frame: pl.DataFrame, dataset: str) -> pl.DataFrame:
    """Normalize source identity and causal dates without changing input arguments."""
    frame = frame.rename({"ticker": "symbol"}).with_columns(
        pl.col("symbol").str.strip_chars().str.to_uppercase(),
        pl.col("trade_date").cast(pl.Date, strict=True),
    )
    days = frame["trade_date"].to_list()
    effective = [day if dataset == "splits" else next_session(day) for day in days]
    result = frame.with_columns(
        pl.col("trade_date").alias("source_trade_date"),
        pl.col("trade_date").alias("available_trade_date"),
        pl.Series("effective_trade_date", [d if d <= MAX_PIT_DATE else None for d in effective], dtype=pl.Date),
        pl.Series("availability_status", ["AVAILABLE" if d <= MAX_PIT_DATE else "NEXT_SESSION_BEYOND_PIT_CUTOFF" for d in effective], dtype=pl.String),
        pl.lit(AvailabilityTiming.EFFECTIVE_SESSION_OPEN.value if dataset == "splits" else AvailabilityTiming.NEXT_SESSION_OPEN.value).alias("availability_timing"),
        pl.lit(dataset).alias("source_dataset"), pl.lit(True).alias("pit_eligible"),
    ).sort(["symbol", "source_trade_date"])
    assert_barrier(result)
    return result
