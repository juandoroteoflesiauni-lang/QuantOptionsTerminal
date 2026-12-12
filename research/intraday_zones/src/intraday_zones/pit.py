"""Load closed 5-minute RTH bars within the authorized exploratory PIT window."""

from __future__ import annotations

import ast
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from datetime import date, datetime, time as civil_time, timedelta
from itertools import groupby
from math import isclose, isfinite, nan
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb


PILOT_START = date(2021, 1, 15)
PILOT_END = date(2022, 1, 13)
PILOT_START_UTC_S = 1610686800  # Midnight ET on the first pilot date.
PILOT_LAST_CLOSE = 1642107600
MAX_PIT_DATE = date(2026, 5, 27)
MAX_PIT_UTC_S = 1779912000
BAR_S = 300
REGULAR_BUCKETS = 78
PILOT_CATALOG = Path(
    "C:/dev/QuantOptionsTerminal/research/options_pit_pipeline/out/"
    "intraday_flow/pit_intraday_flow_catalog.duckdb"
)
_CALENDAR = Path(__file__).resolve().parents[3] / "avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py"
_SPLIT_STATUSES = frozenset(("NO_SPLIT", "SAFE_VERIFIED", "UNVERIFIED_SPLIT"))


class HoldoutBarrierBreachError(RuntimeError):
    """The request or data crossed a sealed PIT boundary."""


@dataclass(frozen=True, slots=True)
class Bar:
    time: int
    bucket_id: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    vw: float
    m2_within: float
    n_source_minutes: int = 5


@dataclass(frozen=True, slots=True)
class Session:
    symbol: str
    trade_date: date
    market_index: int
    expected_bars: int
    bars: tuple[Bar, ...]
    price_split_factor: float = 1.0
    split_ratio_on_trade_date: float = 1.0
    split_status: str = "NO_SPLIT"
    week_start: bool = False
    month_start: bool = False

    @property
    def safe(self) -> bool:
        return self.split_status in ("NO_SPLIT", "SAFE_VERIFIED")

    @property
    def complete(self) -> bool:
        return (
            self.expected_bars > 0
            and len(self.bars) == self.expected_bars
            and all(b.bucket_id == k for k, b in enumerate(self.bars))
        )


def ordered_sessions(sessions: Sequence[Session]) -> Iterator[tuple[Session | None, Session]]:
    """Iterate one symbol in market-calendar order, with a verified adjacent predecessor."""
    prior = None
    for session in sessions:
        if prior is not None and (
            session.symbol != prior.symbol
            or session.trade_date <= prior.trade_date
            or session.market_index <= prior.market_index
        ):
            raise ValueError("sessions must be ordered and belong to one symbol")
        adjacent = prior is not None and session.market_index == prior.market_index + 1
        yield prior if adjacent else None, session
        prior = session


def _nyse_calendar(end: date = MAX_PIT_DATE) -> dict[date, tuple[int, bool, bool, int, int]]:
    """Index NYSE sessions from the pilot start using the audited calendar constants."""
    if end > MAX_PIT_DATE:
        raise HoldoutBarrierBreachError("calendar exceeds the hard PIT cutoff")
    tree = ast.parse(_CALENDAR.read_text(encoding="utf-8"))
    dates = {
        node.target.id: frozenset(ast.literal_eval(node.value.args[0]))
        for node in tree.body
        if isinstance(node, ast.AnnAssign)
        and isinstance(node.target, ast.Name)
        and node.target.id in {"CLOSED", "EARLY"}
        and isinstance(node.value, ast.Call)
    }
    if dates.keys() != {"CLOSED", "EARLY"}:
        raise ValueError("approved NYSE calendar constants changed")
    et = ZoneInfo("America/New_York")
    prior = None
    calendar = {}
    # Start at the calendar boundary of the first pilot month to certify anchors.
    day = PILOT_START.replace(day=1)
    while day <= end:
        if day.weekday() < 5 and day.isoformat() not in dates["CLOSED"]:
            if day >= PILOT_START:
                week_start = prior is None or day.isocalendar()[:2] != prior.isocalendar()[:2]
                month_start = prior is None or (day.year, day.month) != (prior.year, prior.month)
                count = 42 if day.isoformat() in dates["EARLY"] else REGULAR_BUCKETS
                opening = int(datetime.combine(day, civil_time(9, 30), tzinfo=et).timestamp())
                calendar[day] = (len(calendar), week_start, month_start, count, opening)
            prior = day
        day += timedelta(days=1)
    return calendar


def load_rth_5m(
    catalog: Path,
    symbols: Sequence[str],
    start: date = PILOT_START,
    end: date = PILOT_END,
    *,
    as_of_utc_s: int = PILOT_LAST_CLOSE,
) -> dict[str, tuple[Session, ...]]:
    """Load observed raw bars, including open session prefixes and interior holes."""
    if max(start, end) > MAX_PIT_DATE or as_of_utc_s > MAX_PIT_UTC_S:
        raise HoldoutBarrierBreachError("rth_5m request exceeds the hard PIT cutoff")
    if not PILOT_START <= start <= end or as_of_utc_s < PILOT_START_UTC_S:
        raise ValueError("rth_5m requires ordered dates and a clock on or after the blind pilot start")
    requested = sorted(set(symbols))
    if not requested:
        return {}
    path = Path(catalog).resolve()
    if path != PILOT_CATALOG.resolve():
        raise ValueError("rth_5m requires the authorized exploratory flow catalog")
    placeholders = ", ".join("?" for _ in requested)
    query = f"""
        SELECT symbol, trade_date, time, effective_at_utc_s, bucket_id,
               open, high, low, close, volume, vw, m2_within,
               price_split_factor, split_ratio_on_trade_date, split_status,
               session_open_utc_s, session_close_utc_s, is_early_close, n_source_minutes
        FROM rth_5m
        WHERE trade_date >= ? AND trade_date <= ?
          AND effective_at_utc_s <= ?
          AND trade_date <= DATE '2026-05-27'
          AND effective_at_utc_s <= 1779912000
          AND effective_at_utc_s <= session_close_utc_s
          AND pit_eligible = TRUE AND is_quality_eligible = TRUE
          AND NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')
          AND symbol IN ({placeholders})
        ORDER BY symbol, trade_date, bucket_id
    """
    calendar = _nyse_calendar(end)
    grouped: dict[str, list[Session]] = {symbol: [] for symbol in requested}
    with duckdb.connect(
        str(path), read_only=True, config={"enable_external_access": "false", "temp_directory": "", "threads": "2"}
    ) as connection:
        cursor = connection.execute(query, [start, end, as_of_utc_s, *requested])

        def records():
            batch = cursor.fetchmany(8192)
            while batch:
                yield from batch
                batch = cursor.fetchmany(8192)

        for (symbol, day), rows in groupby(records(), key=lambda row: row[:2]):
            if (symbol not in grouped or not start <= day <= end
                    or (symbol == "META" and day < date(2022, 6, 9))):
                raise HoldoutBarrierBreachError("rth_5m row outside the requested date or universe")
            ordinal, week_start, month_start, expected, opening = calendar[day]
            bars = []
            metadata = None
            prev_bucket = -1
            for row in rows:
                (_, _, time, available, bucket, o, h, l, c, v, vw, m2,
                 f, ratio, status, so, sc, is_early_close, n_source_minutes) = row
                if available > min(as_of_utc_s, MAX_PIT_UTC_S, sc):
                    raise HoldoutBarrierBreachError("rth_5m row exceeds its effective UTC cutoff")
                signature = (f, ratio, status, so, sc)
                if metadata is None:
                    metadata = signature
                if (
                    signature != metadata
                    or not prev_bucket < bucket < expected
                    or so != opening
                    or time != so + BAR_S * bucket
                    or available != time + BAR_S
                    or sc - so != BAR_S * expected
                    or is_early_close is None or bool(is_early_close) is not (expected == 42)
                    or type(n_source_minutes) is not int or not 1 <= n_source_minutes <= 5
                    or status not in _SPLIT_STATUSES
                    or not isfinite(f) or f <= 0
                    or (status == "UNVERIFIED_SPLIT") != (ratio is None)
                    or (ratio is not None and (not isfinite(ratio) or ratio <= 0))
                    or (status == "NO_SPLIT" and ratio != 1.0)
                ):
                    raise ValueError(f"invalid RTH bar coordinates or split metadata for {symbol} {day}")
                if (
                    not all(isfinite(x) and x > 0 for x in (o, h, l, c, v, vw))
                    or not isfinite(m2) or m2 < 0
                    or not l <= min(o, c) <= max(o, c) <= h
                ):
                    raise ValueError(f"invalid RTH observation for {symbol} {day}")
                bars.append(Bar(time, bucket, o, h, l, c, v, vw, m2, n_source_minutes))
                prev_bucket = bucket
            f, ratio, status, _, _ = metadata
            history = grouped[symbol]
            # The initial factor may reflect verified splits before the pilot.
            if history and history[-1].market_index + 1 == ordinal:
                step = 1.0 if ratio is None else ratio
                if not isclose(f, history[-1].price_split_factor * step, rel_tol=1e-12):
                    raise ValueError(f"inconsistent adjacent split factors for {symbol} {day}")
            history.append(
                Session(symbol, day, ordinal, expected, tuple(bars), f, ratio if ratio is not None else nan,
                        status, week_start, month_start)
            )
    return {symbol: tuple(sessions) for symbol, sessions in grouped.items()}
