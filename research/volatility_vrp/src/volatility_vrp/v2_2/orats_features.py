"""Next-session ORATS alignment, log variance premiums and causal regimes."""

from __future__ import annotations

import math
import operator
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, fields
from datetime import date, timedelta
from pathlib import Path
from typing import TypeVar

import duckdb
import numpy as np
from numpy.typing import ArrayLike, NDArray

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from volatility_vrp.v2_1.intraday_features import (
    MAX_TRADE_DATE,
    MAX_UTC_S,
    FloatArray,
    HoldoutBarrierBreachError,
    IntradayFeatures,
    _READ_ONLY_CONFIG,
    _catalog_path,
    assert_pit_columns,
    load_universes,
)


_TRADING_DAYS = 252.0
_WHAM_CALENDAR_DAYS = 365.0
_LOG_TRADING_DAYS = math.log(_TRADING_DAYS)
_WHAM_TO_TRADING_VOL = math.sqrt(_TRADING_DAYS / _WHAM_CALENDAR_DAYS)
_SESSION_DATES = ("trade_date", "source_trade_date", "available_trade_date", "effective_trade_date")
_SnapshotKey = tuple[str, date]


@dataclass(frozen=True)
class CoreSnapshot:
    source_trade_date: date
    or_iv_xern_20d_dec: float
    iv_30d_dec: float
    ex_ern_iv_30d_dec: float
    or_hv_5d_dec: float


@dataclass(frozen=True)
class SummarySnapshot:
    source_trade_date: date
    contango: float
    r_slp_30: float
    skewing: float


@dataclass(frozen=True)
class WhamSnapshot:
    source_trade_date: date
    iv_d5: float
    ivExMacro_d5: float
    hv_d5: float
    impliedVsRealized_d5: float
    contango10d: float


_Snapshot = TypeVar("_Snapshot", CoreSnapshot, SummarySnapshot, WhamSnapshot)


@dataclass(frozen=True)
class OratsSnapshots:
    """Source rows keyed by (symbol, effective_trade_date) for each table."""

    cores: Mapping[_SnapshotKey, CoreSnapshot]
    summaries: Mapping[_SnapshotKey, SummarySnapshot]
    wham: Mapping[_SnapshotKey, WhamSnapshot]


@dataclass(frozen=True)
class OratsFeatures:
    or_iv_xern_20d_dec: FloatArray
    ln_iv_xern_20d_daily: FloatArray
    contango: FloatArray
    r_slp_30: FloatArray
    skewing: FloatArray
    asinh_contango: FloatArray
    asinh_r_slp_30: FloatArray
    asinh_skewing: FloatArray
    rv_20d_mean: FloatArray
    rv_5d_mean: FloatArray
    log_vrp_20d: FloatArray
    wham_iv_d5_252: FloatArray
    wham_iv_exmacro_d5_252: FloatArray
    log_vrp_5d_wham_exmacro: FloatArray
    log_vrp_5d_wham_raw: FloatArray
    wham_implied_vs_hv_d5: FloatArray


@dataclass(frozen=True)
class VrpV2RegimeResult:
    p25: FloatArray
    p75: FloatArray
    zscore: FloatArray
    regime: NDArray[np.str_]
    history_count: NDArray[np.int64]


def _read_table(
    connection: duckdb.DuckDBPyConnection,
    table: str,
    snapshot_type: type[_Snapshot],
    through: date,
    close_utc_s: int,
    symbols: Sequence[str],
) -> dict[_SnapshotKey, _Snapshot]:
    numeric_fields = tuple(field.name for field in fields(snapshot_type) if field.name != "source_trade_date")
    date_fields = _SESSION_DATES
    params: list[object] = [through, through, through, through, list(symbols)]
    if table == "orats_wham":
        date_fields = (*date_fields, "hv_as_of")
        quote_field = "wham_quote_utc_s"
        quote_projection = f"epoch(wham_quote_ts_et) AS {quote_field}"
        timing_filter = """
            AND (hv_as_of IS NULL OR hv_as_of <= DATE '2026-05-27')
            AND (hv_as_of IS NULL OR hv_as_of <= ?)
            AND (hv_as_of IS NULL OR hv_as_of <= source_trade_date)
            AND (wham_quote_ts_et IS NULL OR (epoch(wham_quote_ts_et) <= ?
                                             AND epoch(wham_quote_ts_et) <= ?))
        """
        params.append(through)
    else:
        quote_field = "source_quote_ts_utc_s"
        quote_projection = quote_field
        timing_filter = """
            AND (source_quote_ts_utc_s IS NULL OR (source_quote_ts_utc_s <= ?
                                                 AND source_quote_ts_utc_s <= ?))
        """
    params.extend((MAX_UTC_S, close_utc_s))
    projection = ", ".join(f'"{name}"' for name in ("symbol", *date_fields, *numeric_fields))
    columns = connection.execute(
        f"""
        SELECT {projection}, {quote_projection}
        FROM "{table}"
        WHERE trade_date <= DATE '2026-05-27'
          AND trade_date <= ?
          AND source_trade_date <= DATE '2026-05-27'
          AND source_trade_date <= ?
          AND available_trade_date <= DATE '2026-05-27'
          AND available_trade_date <= ?
          AND effective_trade_date IS NOT NULL
          AND effective_trade_date <= DATE '2026-05-27'
          AND effective_trade_date <= ?
          AND effective_trade_date > source_trade_date
          AND available_trade_date <= effective_trade_date
          AND availability_status = 'AVAILABLE'
          AND availability_timing = 'NEXT_SESSION_OPEN'
          AND pit_eligible = TRUE AND is_quality_eligible = TRUE
          AND NOT (symbol = 'META' AND trade_date < DATE '2022-06-09')
          AND symbol = ANY(?)
          {timing_filter}
        """,
        params,
    ).fetchnumpy()
    assert_pit_columns(columns, date_columns=date_fields)
    dates = {name: np.ma.asarray(columns[name]).astype("datetime64[D]") for name in date_fields}
    for name, values in dates.items():
        if np.ma.any(values > np.datetime64(through)):
            raise HoldoutBarrierBreachError(f"{table}.{name} exceeds requested cutoff {through}")
    if np.ma.any(np.ma.asarray(columns[quote_field]) > close_utc_s):
        raise HoldoutBarrierBreachError(f"{table}.{quote_field} exceeds the cutoff session close")

    source_dates = dates["source_trade_date"]
    effective_dates = dates["effective_trade_date"]
    if (np.ma.count_masked(source_dates) or np.ma.count_masked(effective_dates)
            or np.any(np.isnat(source_dates)) or np.any(np.isnat(effective_dates))
            or np.any(effective_dates <= source_dates)):
        raise HoldoutBarrierBreachError(f"{table} violates strict NEXT_SESSION_OPEN dating")
    available_dates = dates["available_trade_date"]
    if (np.ma.count_masked(available_dates) or np.any(np.isnat(available_dates))
            or np.any(available_dates > effective_dates)):
        raise HoldoutBarrierBreachError(f"{table} requires available_trade_date <= effective_trade_date")
    if table == "orats_wham" and np.ma.any(dates["hv_as_of"] > source_dates):
        raise HoldoutBarrierBreachError(f"{table} requires hv_as_of <= source_trade_date")

    values = [np.ma.asarray(columns[name], dtype=np.float64).filled(np.nan) for name in numeric_fields]
    records: dict[_SnapshotKey, _Snapshot] = {}
    for symbol, effective, source, *row in zip(columns["symbol"], effective_dates.astype(date),
                                                source_dates.astype(date), *values, strict=True):
        key = (str(symbol), effective)
        if key in records:
            raise ValueError(f"Duplicate {table} snapshot for {key}")
        records[key] = snapshot_type(source, *row)
    return records


def load_orats_snapshots(
    path: Path | str | None = None, *, through: date = MAX_TRADE_DATE,
    symbols: Sequence[str] | None = None,
) -> OratsSnapshots:
    """Read eligible ORATS vintages visible by the last NYSE close on or before through."""
    if through > MAX_TRADE_DATE:
        raise HoldoutBarrierBreachError(f"Requested cutoff {through} exceeds {MAX_TRADE_DATE}")
    if symbols is None:
        universes = load_universes()
        symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])

    day = through
    while (session := get_session_bounds(day)) is None:
        day -= timedelta(days=1)
    close_utc_s = session.rth_close_utc_s
    with duckdb.connect(_catalog_path(path, "V2_1_DAILY_CATALOG"), read_only=True,
                        config=_READ_ONLY_CONFIG) as connection:
        return OratsSnapshots(
            cores=_read_table(connection, "orats_cores", CoreSnapshot, through, close_utc_s, symbols),
            summaries=_read_table(connection, "orats_summaries", SummarySnapshot, through, close_utc_s, symbols),
            wham=_read_table(connection, "orats_wham", WhamSnapshot, through, close_utc_s, symbols),
        )


def _positive(values: ArrayLike) -> FloatArray:
    array = np.asarray(values, dtype=np.float64)
    return np.where(np.isfinite(array) & (array > 0.0), array, np.nan)


def compute_forecast_log_vrp(
    iv_dec: ArrayLike, rv_forecast_daily: ArrayLike, *, iv_calendar_basis: float = _TRADING_DAYS,
) -> FloatArray | np.float64:
    """Compare annualized IV with a forecast of unannualized daily variance."""
    if (isinstance(iv_calendar_basis, (bool, np.bool_))
            or not math.isfinite(iv_calendar_basis) or iv_calendar_basis <= 0.0):
        raise ValueError("iv_calendar_basis must be finite and positive")
    # Evaluate in log space so extreme positive bases and forecasts stay representable.
    ln_iv_daily = 2.0 * np.log(_positive(iv_dec)) - math.log(iv_calendar_basis)
    return ln_iv_daily - np.log(_positive(rv_forecast_daily))


def _aligned(
    rows: Mapping[_SnapshotKey, _Snapshot], symbol: str, dates: tuple[date, ...], field: str,
) -> FloatArray:
    values = np.fromiter(
        (getattr(row, field) if (row := rows.get((symbol, day))) is not None else np.nan for day in dates),
        dtype=np.float64,
        count=len(dates),
    )
    return np.where(np.isfinite(values), values, np.nan)


def _rolling_rv_mean(rv: FloatArray, window: int) -> FloatArray:
    result = np.full(len(rv), np.nan)
    valid = np.isfinite(rv) & (rv > 0.0)
    for end in range(window, len(rv) + 1):
        start = end - window
        if valid[start:end].all():
            values = rv[start:end]
            try:
                result[end - 1] = math.fsum(values) / window
            except OverflowError:
                scale = values.max()
                result[end - 1] = (math.fsum(values / scale) / window) * scale
    return result


def build_orats_features(
    features: IntradayFeatures, snapshots: OratsSnapshots, *, symbol: str,
) -> OratsFeatures:
    """Join exact effective dates and compute premiums on the intraday session index."""
    dates = features.dates
    or_iv_xern_20d_dec = _positive(_aligned(snapshots.cores, symbol, dates, "or_iv_xern_20d_dec"))
    contango = _aligned(snapshots.summaries, symbol, dates, "contango")
    r_slp_30 = _aligned(snapshots.summaries, symbol, dates, "r_slp_30")
    skewing = _aligned(snapshots.summaries, symbol, dates, "skewing")
    iv_d5 = _positive(_aligned(snapshots.wham, symbol, dates, "iv_d5"))
    iv_exmacro_d5 = _positive(_aligned(snapshots.wham, symbol, dates, "ivExMacro_d5"))
    hv_d5 = _positive(_aligned(snapshots.wham, symbol, dates, "hv_d5"))

    rv_20d_mean = _rolling_rv_mean(features.rv_total, 20)
    rv_5d_mean = _rolling_rv_mean(features.rv_total, 5)
    wham_iv_d5_252 = iv_d5 * _WHAM_TO_TRADING_VOL
    with np.errstate(over="ignore"):
        wham_ratio = wham_iv_d5_252 / hv_d5

    return OratsFeatures(
        or_iv_xern_20d_dec=or_iv_xern_20d_dec,
        ln_iv_xern_20d_daily=2.0 * np.log(or_iv_xern_20d_dec) - _LOG_TRADING_DAYS,
        contango=contango,
        r_slp_30=r_slp_30,
        skewing=skewing,
        asinh_contango=np.arcsinh(contango),
        asinh_r_slp_30=np.arcsinh(r_slp_30),
        asinh_skewing=np.arcsinh(skewing),
        rv_20d_mean=rv_20d_mean,
        rv_5d_mean=rv_5d_mean,
        log_vrp_20d=compute_forecast_log_vrp(or_iv_xern_20d_dec, rv_20d_mean),
        wham_iv_d5_252=wham_iv_d5_252,
        wham_iv_exmacro_d5_252=iv_exmacro_d5 * _WHAM_TO_TRADING_VOL,
        log_vrp_5d_wham_exmacro=compute_forecast_log_vrp(iv_exmacro_d5, rv_5d_mean,
                                                         iv_calendar_basis=_WHAM_CALENDAR_DAYS),
        log_vrp_5d_wham_raw=compute_forecast_log_vrp(iv_d5, rv_5d_mean,
                                                     iv_calendar_basis=_WHAM_CALENDAR_DAYS),
        wham_implied_vs_hv_d5=np.where(np.isfinite(wham_ratio), wham_ratio, np.nan),
    )


def _wide_history_quartiles(history: FloatArray) -> tuple[float, float]:
    """Interpolate R-7 on the original grid without subtracting opposite extremes."""
    ordered = np.sort(history)
    quartiles = []
    for quarter in (1, 3):
        index, remainder = divmod((len(ordered) - 1) * quarter, 4)
        lower = ordered[index]
        if remainder:
            upper_weight = remainder / 4.0
            lower = math.fsum(((1.0 - upper_weight) * lower, upper_weight * ordered[index + 1]))
        quartiles.append(lower)
    return quartiles[0], quartiles[1]


def _positive_history_length(value: int, name: str) -> int:
    if isinstance(value, (bool, np.bool_)):
        raise ValueError(f"{name} must be a positive integer")
    try:
        length = operator.index(value)
    except TypeError as exc:
        raise ValueError(f"{name} must be a positive integer") from exc
    if length < 1:
        raise ValueError(f"{name} must be a positive integer")
    return length


def classify_vrp_v2_regimes(
    log_vrp: ArrayLike, contango: ArrayLike, *, min_history: int = 40, history_window: int | None = None,
) -> VrpV2RegimeResult:
    """Classify each session using only finite premiums strictly before it."""
    min_history = _positive_history_length(min_history, "min_history")
    if history_window is not None:
        history_window = _positive_history_length(history_window, "history_window")
        if history_window < min_history:
            raise ValueError("history_window must be at least min_history")
    premiums = np.asarray(log_vrp, dtype=np.float64)
    slopes = np.asarray(contango, dtype=np.float64)
    if premiums.ndim != 1 or slopes.shape != premiums.shape:
        raise ValueError("log_vrp and contango must be one-dimensional and of equal length")

    p25, p75, zscore = np.full((3, len(premiums)), np.nan)
    regime = np.full(len(premiums), "UNAVAILABLE", dtype="<U15")
    history_count = np.empty(len(premiums), dtype=np.int64)
    finite = np.isfinite(premiums)
    for i, (current, slope) in enumerate(zip(premiums, slopes, strict=True)):
        start = 0 if history_window is None else max(0, i - history_window)
        history = premiums[start:i][finite[start:i]]
        history_count[i] = history.size
        if history.size < min_history:
            continue
        low, high = history.min(), history.max()
        if low == high:
            p25[i] = p75[i] = low
        else:
            # A power-of-two scale keeps both moments in range, even for subnormal premiums.
            _, exponent = math.frexp(max(abs(low), abs(high)))
            scale = math.ldexp(1.0, exponent - 1)
            normalized = history / scale
            if exponent == np.finfo(np.float64).maxexp:
                p25[i], p75[i] = _wide_history_quartiles(history)
            else:
                p25[i], p75[i] = np.quantile(history, (0.25, 0.75), method="linear")
            if finite[i]:
                mean = np.mean(normalized)
                deviation = np.std(normalized, ddof=0)
                with np.errstate(over="ignore", divide="ignore"):
                    scaled_current = current / scale
                    if np.isfinite(scaled_current):
                        score = (scaled_current - mean) / deviation
                    else:
                        score = current / (scale * deviation) - mean / deviation
                if math.isfinite(score):
                    zscore[i] = score
        if not finite[i]:
            continue
        if not np.isfinite(slope):
            continue
        if current < 0.0 and slope < 0.0:
            regime[i] = "STRESS_INVERTED"
        elif current < p25[i]:
            regime[i] = "COMPRESSED_VRP"
        elif current > p75[i]:
            regime[i] = "ELEVATED_VRP"
        else:
            regime[i] = "NEUTRAL_VRP"

    return VrpV2RegimeResult(p25, p75, zscore, regime, history_count)
