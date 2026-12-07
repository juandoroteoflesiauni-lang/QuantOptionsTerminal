"""Offline PIT admission, daily 5m features and session-indexed targets for VOL-5M-POS."""

from __future__ import annotations

import json
import math
import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import Literal

import duckdb
import numpy as np
from numpy.typing import NDArray

from avwap_oracle.math_core.nyse_calendar import MIN_SUPPORTED_YEAR, get_session_bounds
from structural_context.volatility_estimators import atr_wilder
from validation_harness import HoldoutBarrierBreachError


MAX_TRADE_DATE = date(2026, 5, 27)
MAX_UTC_S = 1779912000
RECONCILIATION_TOL = 1e-15
HORIZONS = (2, 5)
OHLCV = ("open", "high", "low", "close", "volume")
AdmissionMode = Literal["primary", "full_minutes", "exclude_early_close"]
FloatArray = NDArray[np.float64]
Columns = dict[str, NDArray]

_REPO = Path(__file__).resolve().parents[5]
_UNIVERSE_PATH = _REPO / "research/avwap_oracle/config/pilot_universe.json"
_READ_ONLY_CONFIG = {"temp_directory": "", "threads": 2}
_TABLE_FIELDS = {
    "rth_5m": (
        "bucket_id", *OHLCV, "n_source_minutes", "pit_eligible", "split_status",
        "price_split_factor", "split_ratio_on_trade_date",
    ),
    "daily_rv_intraday": (
        "pit_eligible", "is_quality_eligible", "is_full_rth_session", "is_early_close",
        "is_overnight_eligible", "rv_5m_intraday", "r_overnight_sq", "rv_5m_total",
    ),
    "ohlcv": (*OHLCV, "bar_count", "availability_status"),
    "splits": ("safe_to_apply", "split_from_canonical", "split_to_canonical"),
}


@dataclass(frozen=True)
class DailyRollup:
    raw: tuple[float, ...]
    adjusted: tuple[float, ...]
    n_bars: int
    n_source_minutes: int
    full_grid: bool
    has_session_close: bool
    split_factor: float
    split_ratio: float
    rs_pos: float
    rs_neg: float


@dataclass(frozen=True)
class DailyRV:
    pit_eligible: bool
    quality_eligible: bool
    full_rth_session: bool
    early_close: bool
    overnight_eligible: bool
    intraday: float
    overnight_sq: float
    total: float


@dataclass(frozen=True)
class Observation:
    trade_date: date
    rollup: DailyRollup | None
    rv: DailyRV | None


@dataclass(frozen=True)
class Targets:
    variance: FloatArray
    valid: NDArray[np.bool_]
    label_end_idx: NDArray[np.int64]
    reason: tuple[str | None, ...]


@dataclass(frozen=True)
class IntradayFeatures:
    dates: tuple[date, ...]
    session_close_utc_s: tuple[int, ...]
    admitted: NDArray[np.bool_]
    rs_pos: FloatArray
    rs_neg: FloatArray
    rv_intraday: FloatArray
    overnight_sq: FloatArray
    rv_total: FloatArray
    r_rth: FloatArray
    r_on: FloatArray
    r_cc: FloatArray
    c_c: FloatArray
    atr14_var_proxy: FloatArray
    rw21_rv: FloatArray
    targets: dict[int, Targets]

    @property
    def c_a(self) -> FloatArray:
        return self.c_c[:, :3]

    @property
    def c_b(self) -> FloatArray:
        return self.c_c[:, :5]


def load_universes(path: Path = _UNIVERSE_PATH) -> dict[str, tuple[str, ...]]:
    """Return membership from the approved local pilot selection."""
    rows = json.loads(path.read_text(encoding="utf-8"))["instruments"]
    return {
        "SPY": ("SPY",),
        "QQQ": ("QQQ",),
        "US_INDEX": tuple(row["ticker"] for row in rows if row["asset_class"] == "US_ETF"),
        "US_FULL": tuple(row["ticker"] for row in rows if row["asset_class"] not in {"US_ADR", "BYMA_LITE"}),
        "ADR_DUAL": tuple(row["ticker"] for row in rows if row["asset_class"] == "US_ADR"),
        "BYMA_LITE": (),  # DATA_UNAVAILABLE
    }


def assert_pit_columns(
    columns: Mapping[str, NDArray], *, date_columns: Sequence[str] = (),
    timestamp_columns: Sequence[str] = (),
) -> None:
    """Check all projected date, timestamp and UTC-second fields immediately after SQL."""
    for name, array in columns.items():
        values = np.ma.asarray(array)
        if name in timestamp_columns:
            timestamps = values if values.dtype.kind == "M" else values.astype("datetime64[us]")
            exceeds = timestamps > np.datetime64(MAX_UTC_S, "s")
        elif name in date_columns or name.endswith("_date"):
            exceeds = values.astype("datetime64[D]") > np.datetime64(MAX_TRADE_DATE)
        elif values.dtype.kind == "M":
            exceeds = values > np.datetime64(MAX_UTC_S, "s")
        elif name == "time" or name.endswith("_utc_s"):
            exceeds = values > MAX_UTC_S
        else:
            continue
        if np.ma.any(exceeds):
            raise HoldoutBarrierBreachError(f"{name} exceeds the sealed PIT cutoff")


def _schema(connection: duckdb.DuckDBPyConnection, table: str) -> dict[str, str]:
    schema = {row[0]: row[1] for row in connection.execute(f'DESCRIBE "{table}"').fetchall()}
    if table in ("rth_5m", "daily_rv_intraday") and "effective_at_utc_s" not in schema:
        raise HoldoutBarrierBreachError(f"{table} is missing required effective_at_utc_s")
    return schema


def _session_closes(through: date) -> tuple[list[date], list[int]]:
    first = date(MIN_SUPPORTED_YEAR, 1, 1)
    days, closes = [], []
    for offset in range((through - first).days + 1):
        day = first + timedelta(days=offset)
        bounds = get_session_bounds(day)
        if bounds is not None:
            days.append(day)
            closes.append(bounds.rth_close_utc_s)
    return days, closes


def _read(
    connection: duckdb.DuckDBPyConnection,
    table: str,
    schema: Mapping[str, str],
    through: date,
    symbols: Sequence[str] | None,
    session_closes: tuple[list[date], list[int]] | None = None,
) -> Columns:
    date_columns = tuple(col for col, dtype in schema.items() if dtype == "DATE")
    timestamps = tuple(col for col, dtype in schema.items() if dtype.startswith("TIMESTAMP"))
    utc_seconds = tuple(col for col in schema if col == "time" or col.endswith("_utc_s"))
    fields = dict.fromkeys(("symbol", "trade_date", *date_columns, *timestamps, *utc_seconds,
                           *_TABLE_FIELDS[table]))
    projection = ", ".join('"' + name.replace('"', '""') + '"' for name in fields)
    source = f'"{table}"'
    predicates = ["trade_date <= DATE '2026-05-27'", "trade_date <= ?",
                  "NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')"]
    params: list[object] = [through]
    if "source_trade_date" in schema:
        predicates.append("source_trade_date <= DATE '2026-05-27'")
    if "available_trade_date" in schema:
        predicates.extend(("available_trade_date <= DATE '2026-05-27'", "available_trade_date <= ?"))
        params.append(through)
    if "effective_trade_date" in schema:
        predicates.append("(effective_trade_date IS NULL OR effective_trade_date <= DATE '2026-05-27')")
    if "effective_at_utc_s" in schema:
        predicates.append("effective_at_utc_s <= 1779912000")
        if "session_close_utc_s" in schema:
            predicates.append("effective_at_utc_s <= session_close_utc_s")
        elif session_closes is not None:
            source += (" JOIN (SELECT unnest(?::DATE[]) AS calendar_date,"
                       " unnest(?::BIGINT[]) AS close_utc_s) AS calendar"
                       " ON calendar.calendar_date = trade_date")
            predicates.append("effective_at_utc_s <= calendar.close_utc_s")
            params[:0] = session_closes
    if table == "splits":
        predicates.append("safe_to_apply = TRUE")
    if symbols is not None:
        predicates.append("symbol = ANY(?)")
        params.append(list(symbols))
    where = " AND ".join(predicates)
    order = "symbol, trade_date, bucket_id" if table == "rth_5m" else "symbol, trade_date"
    columns = connection.execute(
        f"SELECT {projection} FROM {source} WHERE {where} ORDER BY {order}", params
    ).fetchnumpy()
    assert_pit_columns(columns, date_columns=date_columns, timestamp_columns=timestamps)
    return columns


def _catalog_path(path: Path | str | None, variable: str) -> str:
    supplied = path if path is not None else os.environ.get(variable)
    if supplied is None or supplied == "":
        raise ValueError(f"An explicit catalog path or {variable} is required")
    return str(Path(supplied).resolve(strict=True))


def _check_cutoff(through: date) -> None:
    if through > MAX_TRADE_DATE:
        raise HoldoutBarrierBreachError(f"Requested cutoff {through} exceeds {MAX_TRADE_DATE}")


def load_daily_audit(
    path: Path | str | None = None, *, through: date = MAX_TRADE_DATE,
    symbols: Sequence[str] | None = None,
) -> tuple[Columns, Columns]:
    """Read daily OHLCV and split facts for reconciliation, never for close-of-session features."""
    _check_cutoff(through)
    with duckdb.connect(_catalog_path(path, "V2_1_DAILY_CATALOG"), read_only=True,
                        config=_READ_ONLY_CONFIG) as connection:
        ohlcv = _read(connection, "ohlcv", _schema(connection, "ohlcv"), through, symbols)
        splits = _read(connection, "splits", _schema(connection, "splits"), through, symbols)
    return ohlcv, splits


def load_intraday_observations(
    path: Path | str | None = None, *, through: date = MAX_TRADE_DATE,
    symbols: Sequence[str] | None = None,
) -> dict[str, tuple[Observation, ...]]:
    """Load censored catalog slices in bounded symbol batches; retain only daily aggregates."""
    _check_cutoff(through)
    if symbols is None:
        universes = load_universes()
        symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    result = {}
    with duckdb.connect(_catalog_path(path, "V2_1_INTRADAY_CATALOG"), read_only=True,
                        config=_READ_ONLY_CONFIG) as connection:
        bar_schema = _schema(connection, "rth_5m")
        rv_schema = _schema(connection, "daily_rv_intraday")
        closes = None
        if "session_close_utc_s" not in bar_schema or "session_close_utc_s" not in rv_schema:
            closes = _session_closes(through)
        for symbol in dict.fromkeys(symbols):
            bars = _read(connection, "rth_5m", bar_schema, through, (symbol,), closes)
            rv = _read(connection, "daily_rv_intraday", rv_schema, through, (symbol,), closes)
            result[symbol] = _observations(bars, rv)
    return result


def _numeric(column: NDArray) -> FloatArray:
    return np.ma.asarray(column, dtype=np.float64).filled(np.nan)


def _observations(bars: Columns, rv: Columns) -> tuple[Observation, ...]:
    bar_days = bars["trade_date"].astype("datetime64[D]").astype(date)
    boundaries = np.r_[0, np.flatnonzero(bar_days[1:] != bar_days[:-1]) + 1, len(bar_days)]
    rollups = {}
    prices = np.column_stack([_numeric(bars[key]) for key in OHLCV])
    for start, end in zip(boundaries[:-1], boundaries[1:]):
        if start == end:
            continue
        day = bar_days[start]
        session = get_session_bounds(day)
        if session is None or session.rth_close_utc_s > MAX_UTC_S:
            raise ValueError(f"Invalid RTH session {day}")
        span = slice(start, end)
        rollups[day] = _rollup(bars, prices[span], span, session.rth_minutes // 5)

    days = rv["trade_date"].astype("datetime64[D]").astype(date)
    flags = [np.ma.asarray(rv[key]).filled(False) for key in _TABLE_FIELDS["daily_rv_intraday"][:5]]
    variances = [_numeric(rv[key]) for key in _TABLE_FIELDS["daily_rv_intraday"][5:]]
    daily_rv = {day: DailyRV(*values) for day, *values in zip(days, *flags, *variances)}
    if len(daily_rv) != len(days):
        raise ValueError("Duplicate daily RV session")
    return tuple(Observation(day, rollups.get(day), daily_rv.get(day))
                 for day in sorted(rollups.keys() | daily_rv.keys()))


def _rollup(bars: Columns, prices: FloatArray, span: slice, expected: int) -> DailyRollup:
    bucket = bars["bucket_id"][span]
    n_bars = len(bucket)
    if not np.all(np.diff(bucket) > 0):
        raise ValueError("Non-increasing RTH bucket IDs")
    full_grid = n_bars == expected and np.array_equal(bucket, np.arange(expected))
    nan = math.nan
    raw = adjusted = (nan,) * len(OHLCV)
    rs_pos = rs_neg = nan
    factor = _numeric(bars["price_split_factor"][span])
    ratio = _numeric(bars["split_ratio_on_trade_date"][span])
    statuses = np.ma.asarray(bars["split_status"][span]).filled("")
    pit = np.ma.asarray(bars["pit_eligible"][span]).filled(False)
    n_minutes = bars["n_source_minutes"][span]
    if np.ma.is_masked(n_minutes):
        raise ValueError("Missing source-minute count")
    valid_prices = np.isfinite(prices).all() and (prices[:, :4] > 0).all() and (prices[:, 4] >= 0).all()
    if pit.all() and valid_prices:
        opening, high, low, close, volume = prices.T
        raw = (float(opening[0]), float(high.max()), float(low.min()), float(close[-1]), math.fsum(volume))
        safe_split = (np.all(statuses == statuses[0]) and statuses[0] in {"NO_SPLIT", "SAFE_VERIFIED"}
                      and np.all(factor == factor[0]) and math.isfinite(factor[0]) and factor[0] > 0
                      and np.all(ratio == ratio[0]) and math.isfinite(ratio[0]) and ratio[0] > 0)
        if safe_split:
            adjusted = tuple(value * float(factor[0]) for value in raw[:4]) + (raw[4] / float(factor[0]),)
            if not all(map(math.isfinite, adjusted)):
                adjusted = (nan,) * len(OHLCV)
        if full_grid and math.isfinite(adjusted[3]):
            returns = np.log(close / np.r_[opening[0], close[:-1]])
            rs_pos = math.fsum(returns[returns > 0] ** 2)
            rs_neg = math.fsum(returns[returns < 0] ** 2)
    return DailyRollup(raw, adjusted, n_bars, int(np.sum(n_minutes)), full_grid,
                       bool(bucket[-1] == expected - 1), float(factor[0]), float(ratio[0]), rs_pos, rs_neg)


def _strict_window(series: FloatArray, width: int, *, total: bool = False) -> FloatArray:
    result = np.full(len(series), np.nan)
    for end in range(width, len(series) + 1):
        window = series[end - width:end]
        if np.isfinite(window).all():
            result[end - 1] = math.fsum(window) / (1 if total else width)
    return result


def _divide(numerator: FloatArray, denominator: FloatArray) -> FloatArray:
    valid = np.isfinite(numerator) & np.isfinite(denominator) & (denominator > 0)
    return np.divide(numerator, denominator, out=np.full(len(numerator), np.nan), where=valid)


def _reconcile(actual: float, catalog: float, field: str, day: date) -> None:
    tolerance = max(RECONCILIATION_TOL, RECONCILIATION_TOL * max(abs(actual), abs(catalog)))
    if math.isfinite(catalog) and (not math.isfinite(actual) or abs(actual - catalog) > tolerance):
        raise ValueError(f"{field} reconciliation failed on {day}: {actual} vs {catalog}")


def _targets(raw_total: FloatArray, horizon: int) -> Targets:
    n = len(raw_total)
    values = np.full(n, np.nan)
    ends = np.arange(n, dtype=np.int64) + horizon
    valid = np.zeros(n, dtype=bool)
    reasons = []
    for i, end in enumerate(ends):
        future = raw_total[i + 1:end + 1]
        if end >= n:
            reason = "CENSORED_BOUNDARY_CUTOFF"
        elif not np.isfinite(future).all():
            reason = "CENSORED_INELIGIBLE_FUTURE_SESSION"
        elif np.any(future <= 0):
            reason = "CENSORED_NONPOSITIVE_TARGET"
        else:
            mean = math.fsum(future) / horizon
            reason = None if mean > 0 else "CENSORED_NONPOSITIVE_TARGET"
            if reason is None:
                values[i], valid[i] = mean, True
        reasons.append(reason)
    return Targets(values, valid, ends, tuple(reasons))


def build_intraday_features(
    observations: Sequence[Observation], *, admission: AdmissionMode = "primary",
) -> IntradayFeatures:
    """Evaluate one symbol on its observed NYSE span, including internal missing sessions."""
    if admission not in ("primary", "full_minutes", "exclude_early_close"):
        raise ValueError(f"Unknown admission mode: {admission}")
    by_day = {row.trade_date: row for row in observations}
    if len(by_day) != len(observations):
        raise ValueError("Duplicate symbol session")
    sessions = []
    if by_day:
        first, last = min(by_day), max(by_day)
        _check_cutoff(last)
        for offset in range((last - first).days + 1):
            bounds = get_session_bounds(first + timedelta(days=offset))
            if bounds is not None:
                sessions.append((date.fromisoformat(bounds.trade_date), bounds))
        if not by_day.keys() <= {day for day, _ in sessions}:
            raise ValueError("Observation falls outside the approved NYSE session grid")

    n = len(sessions)
    adj = np.full((n, len(OHLCV)), np.nan)
    admitted = np.zeros(n, dtype=bool)
    rs_pos, rs_neg, rv, on_sq, raw_total, r_rth, r_on, r_cc = np.full((8, n), np.nan)
    previous = None
    for i, (day, bounds) in enumerate(sessions):
        obs = by_day.get(day)
        rollup = obs.rollup if obs is not None else None
        daily = obs.rv if obs is not None else None
        if daily is not None and any(math.isinf(value) for value in (daily.intraday, daily.overnight_sq, daily.total)):
            raise ValueError(f"Infinite catalog variance on {day}")
        prior = previous
        previous = rollup
        if rollup is None:
            continue
        adj[i] = rollup.adjusted
        if daily is None or not (daily.pit_eligible and daily.quality_eligible and rollup.full_grid
                                  and math.isfinite(adj[i, 3])):
            continue
        if daily.early_close != bounds.is_early_close:
            raise ValueError(f"Early close disagrees with the NYSE calendar on {day}")
        if admission == "full_minutes" and not daily.full_rth_session:
            continue
        if admission == "exclude_early_close" and bounds.is_early_close:
            continue

        admitted[i] = True
        rs_pos[i], rs_neg[i] = rollup.rs_pos, rollup.rs_neg
        rv[i] = daily.intraday
        _reconcile(rs_pos[i] + rs_neg[i], rv[i], "intraday variance", day)
        r_rth[i] = math.log(rollup.raw[3] / rollup.raw[0])
        if not (daily.overnight_eligible and prior is not None and prior.has_session_close
                and math.isfinite(prior.raw[3])):
            continue
        r_on[i] = math.log(rollup.raw[0] * rollup.split_ratio / prior.raw[3])
        r_cc[i] = r_on[i] + r_rth[i]
        on_sq[i] = daily.overnight_sq
        _reconcile(r_on[i] ** 2, on_sq[i], "overnight square", day)
        if math.isfinite(daily.total) and math.isfinite(rv[i]) and math.isfinite(on_sq[i]):
            total = rv[i] + on_sq[i]
            _reconcile(total, daily.total, "total variance", day)
            raw_total[i] = total

    rv_total = np.where(np.isfinite(raw_total) & (raw_total > 0), raw_total, np.nan)
    rv_week = _strict_window(rv_total, 5)
    atr = atr_wilder(adj[:, 1], adj[:, 2], adj[:, 3], window=14)
    features = np.column_stack((
        np.log(rv_total), np.log(rv_week), np.log(_strict_window(rv_total, 22)),
        _divide(rs_neg - rs_pos, rv),
        _divide(_strict_window(rs_neg, 5) - _strict_window(rs_pos, 5), _strict_window(rv, 5)),
        _divide(on_sq, rv_total), _divide(_strict_window(on_sq, 5), rv_week),
        _divide(np.minimum(r_cc, 0.0), np.sqrt(rv_total)),
        _divide(np.minimum(_strict_window(r_cc, 5, total=True), 0.0),
                np.sqrt(_strict_window(rv_total, 5, total=True))),
    ))
    return IntradayFeatures(
        tuple(day for day, _ in sessions), tuple(bounds.rth_close_utc_s for _, bounds in sessions),
        admitted, rs_pos, rs_neg, rv, on_sq, rv_total, r_rth, r_on, r_cc, features,
        _divide(atr, adj[:, 3]) ** 2, _strict_window(rv_total, 21),
        {h: _targets(raw_total, h) for h in HORIZONS},
    )
