"""Point-in-time excursion labels, causal FHS and barrier scoring for P5a."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path
from typing import NamedTuple

import duckdb
import numpy as np
from scipy.special import erfc, erfcx, log_ndtr, ndtr, ndtri

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from validation_harness import HoldoutBarrierBreachError
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.intraday_features import MAX_TRADE_DATE, MAX_UTC_S


CONE_QUANTILES = (0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95)
ES_ALPHAS = (0.05, 0.10)
INTERVAL_PAIRS = ((0.25, 0.75), (0.10, 0.90), (0.05, 0.95))
BGK_BETA1 = 0.5825971579390107
BARRIER_KS = (0.5, 1.0, 1.5, 2.0)
_SQRT_2 = np.sqrt(2.0)
_EXTREMA_FIELDS = (
    "adj_close", "adj_close_5m_max", "adj_close_5m_min", "adj_high_5m_max", "adj_low_5m_min",
)


@dataclass(frozen=True)
class SessionExtrema:
    trade_date: date
    adj_close: float
    adj_close_5m_max: float
    adj_close_5m_min: float
    adj_high_5m_max: float
    adj_low_5m_min: float
    n_bars: int
    full_grid: bool
    has_session_close: bool


@dataclass(frozen=True)
class ExcursionTargets:
    symbols: tuple[str, ...]
    log_return: np.ndarray
    daily_close_max: np.ndarray
    daily_close_min: np.ndarray
    close_5m_max: np.ndarray
    close_5m_min: np.ndarray
    hl_5m_max: np.ndarray
    hl_5m_min: np.ndarray
    valid: np.ndarray
    label_end_idx: np.ndarray
    expected_5m_steps: np.ndarray


class FHSCones(NamedTuple):
    quantiles: np.ndarray
    var_left: np.ndarray
    es_left: np.ndarray
    var_right_reflected: np.ndarray
    es_right_reflected: np.ndarray
    history_count: np.ndarray


class FHSTouchProbabilities(NamedTuple):
    p_up: np.ndarray
    p_down: np.ndarray
    history_count: np.ndarray


def _session_extrema(columns, through: date) -> tuple[SessionExtrema, ...]:
    days = columns["trade_date"].astype("datetime64[D]").astype(date)
    if np.ma.is_masked(days) or any(day is None or day > through for day in days):
        raise HoldoutBarrierBreachError("rth_5m trade_date exceeds the requested vintage or is missing")
    prices = np.column_stack([intraday._numeric(columns[key]) for key in intraday.OHLCV])
    edges = np.r_[0, np.flatnonzero(days[1:] != days[:-1]) + 1, len(days)]
    result = []
    for start, stop in zip(edges[:-1], edges[1:], strict=True):
        if start == stop:
            continue
        day = days[start]
        bounds = get_session_bounds(day)
        if bounds is None:
            raise ValueError(f"Unexpected RTH session {day}")
        span = slice(start, stop)
        effective = columns["effective_at_utc_s"][span]
        if np.ma.is_masked(effective) or np.any(effective > min(bounds.rth_close_utc_s, MAX_UTC_S)):
            raise HoldoutBarrierBreachError(f"rth_5m effective time exceeds the close on {day}")
        rollup = intraday._rollup(columns, prices[span], span, bounds.rth_minutes // 5)
        _, high, low, close, _ = rollup.adjusted
        close_max = close_min = np.nan
        if np.isfinite(close):
            raw_closes = prices[span, 3]
            close_max = float(raw_closes.max()) * rollup.split_factor
            close_min = float(raw_closes.min()) * rollup.split_factor
            if not np.isfinite(close_max) or close_min <= 0.0 or low <= 0.0:
                close = close_max = close_min = high = low = np.nan
        result.append(SessionExtrema(day, close, close_max, close_min, high, low,
                                     rollup.n_bars, rollup.full_grid, rollup.has_session_close))
    return tuple(result)


def load_session_extrema(
    intraday_catalog: Path | str, symbols: Sequence[str], *, through: date = MAX_TRADE_DATE,
) -> dict[str, tuple[SessionExtrema, ...]]:
    """Load split-adjusted session extrema with the v2-1 PIT SQL and runtime guard."""
    intraday._check_cutoff(through)
    path = intraday._catalog_path(intraday_catalog, "V2_1_INTRADAY_CATALOG")
    with duckdb.connect(path, read_only=True, config=intraday._READ_ONLY_CONFIG) as connection:
        schema = intraday._schema(connection, "rth_5m")
        closes = None if "session_close_utc_s" in schema else intraday._session_closes(through)
        # _read pushes date, availability, effective UTC seconds and quarantine into SQL,
        # and calls assert_pit_columns on every returned batch.
        return {
            symbol: _session_extrema(intraday._read(connection, "rth_5m", schema, through, (symbol,), closes), through)
            for symbol in dict.fromkeys(symbols)
        }


def reconcile_session_extrema(extrema: SessionExtrema, rollup: intraday.DailyRollup) -> None:
    """Raise if close/high/low differ from the adjusted daily rollup by more than 1e-15."""
    actual = np.array([extrema.adj_high_5m_max, extrema.adj_low_5m_min, extrema.adj_close])
    expected = np.array(rollup.adjusted[1:4])
    if not np.allclose(actual, expected, rtol=0.0, atol=1e-15, equal_nan=True):
        raise ValueError(f"Adjusted extrema disagree with the daily rollup on {extrema.trade_date}")


def _calendar_steps(dates: tuple[date, ...], extension: int) -> np.ndarray:
    """Verify the session grid and extend it with known schedules for censored labels."""
    if not dates:
        return np.empty(0, dtype=np.int64)
    intraday._check_cutoff(max(dates))
    stop = dates[-1]
    day = dates[0]
    scheduled_days, minutes = [], []
    while day <= stop or len(scheduled_days) < len(dates) + extension:
        bounds = get_session_bounds(day)
        if bounds is not None:
            scheduled_days.append(day)
            minutes.append(bounds.rth_minutes // 5)
        day += timedelta(days=1)
    if tuple(scheduled_days[:len(dates)]) != dates:
        raise ValueError("dates must be consecutive NYSE sessions in increasing order")
    return np.r_[0, np.cumsum(minutes, dtype=np.int64)]


def _admitted_prices(dates, observations, extrema, admission) -> np.ndarray:
    obs = {row.trade_date: row for row in observations}
    extremes = {row.trade_date: row for row in extrema}
    if len(obs) != len(observations) or len(extremes) != len(extrema):
        raise ValueError("Duplicate symbol session")
    prices = np.full((len(dates), len(_EXTREMA_FIELDS)), np.nan)
    for i, day in enumerate(dates):
        row = obs.get(day)
        source = extremes.get(day)
        if row is None or row.rollup is None or row.rv is None or source is None:
            continue
        rollup, daily = row.rollup, row.rv
        if not (daily.pit_eligible and daily.quality_eligible and rollup.full_grid and source.full_grid
                and source.has_session_close and np.isfinite(rollup.adjusted[3])):
            continue
        if daily.early_close != get_session_bounds(day).is_early_close:
            raise ValueError(f"Early close disagrees with the NYSE calendar on {day}")
        if admission == "full_minutes" and not daily.full_rth_session:
            continue
        if admission == "exclude_early_close" and daily.early_close:
            continue
        values = np.array([getattr(source, field) for field in _EXTREMA_FIELDS])
        if (np.isfinite(values) & (values > 0.0)).all():
            reconcile_session_extrema(source, rollup)
            close, close_max, close_min, high, low = values
            if not high >= close_max >= close >= close_min >= low:
                raise ValueError(f"Inconsistent session extrema on {day}")
            prices[i] = values
    return prices


def build_excursion_targets(
    dates: Sequence[date],
    observations_by_symbol: Mapping[str, Sequence[intraday.Observation]],
    extrema_by_symbol: Mapping[str, Sequence[SessionExtrema]],
    *,
    admission: intraday.AdmissionMode = "primary",
    horizons: Sequence[int] = intraday.HORIZONS,
) -> dict[int, ExcursionTargets]:
    """Return one (session, symbol) panel per horizon, plus a one-dimensional step schedule."""
    dates, horizons = tuple(dates), tuple(horizons)
    if admission not in {"primary", "full_minutes", "exclude_early_close"}:
        raise ValueError(f"Unknown admission mode: {admission}")
    if any(isinstance(h, (bool, np.bool_)) or h not in intraday.HORIZONS for h in horizons):
        raise ValueError(f"Supported horizons: {intraday.HORIZONS}")
    if any(not isinstance(h, (int, np.integer)) for h in horizons):
        raise ValueError("horizons must contain integers")
    if not horizons:
        return {}
    schedule = _calendar_steps(dates, max(horizons))
    symbols = tuple(observations_by_symbol)
    prices = np.full((len(dates), len(symbols), len(_EXTREMA_FIELDS)), np.nan)
    for j, symbol in enumerate(symbols):
        prices[:, j] = _admitted_prices(dates, observations_by_symbol[symbol],
                                        extrema_by_symbol.get(symbol, ()), admission)
    admitted = np.isfinite(prices[:, :, 0])
    result = {}
    for h in horizons:
        # Evaluate only complete paths, so missing sessions never get bridged.
        values = np.full((7, *admitted.shape), np.nan)
        valid = np.zeros(admitted.shape, dtype=bool)
        ends = np.full(admitted.shape, -1, dtype=np.int64)
        for t in range(len(dates) - h):
            good = admitted[t:t + h + 1].all(axis=0)
            base = prices[t, good, 0]
            path = prices[t + 1:t + h + 1, good, :]
            close, close_max, close_min, high, low = path.transpose(2, 0, 1)
            extrema = (close[-1], close.max(axis=0), close.min(axis=0),
                       close_max.max(axis=0), close_min.min(axis=0), high.max(axis=0), low.min(axis=0))
            if not ((extrema[5] >= extrema[3]) & (extrema[3] >= extrema[1])
                    & (extrema[6] <= extrema[4]) & (extrema[4] <= extrema[2])).all():
                raise ValueError(f"Inconsistent monitoring extrema at {dates[t]}")
            extrema = np.asarray(extrema)
            with np.errstate(over="ignore", under="ignore", divide="ignore"):
                ratio = extrema / base
                log_ratio = np.log(ratio)
                unstable = ~np.isfinite(log_ratio)
                if unstable.any():
                    log_ratio[unstable] = (np.log(extrema) - np.log(base))[unstable]
            values[:, t, good] = log_ratio
            valid[t] = good
            ends[t, good] = t + h
        steps = schedule[h + 1:h + len(dates) + 1] - schedule[1:len(dates) + 1]
        result[h] = ExcursionTargets(symbols, *values, valid, ends, steps)
    return result


def _arrays_2d(*arrays) -> tuple[np.ndarray, ...]:
    panels = tuple(np.asarray(array, dtype=float) for array in arrays)
    if panels[0].ndim != 2 or any(panel.shape != panels[0].shape for panel in panels):
        raise ValueError("inputs must have the same two-dimensional shape (T, S)")
    return panels


def _history_minimum(mode, min_history, *, allow_gaussian=False) -> int:
    if mode not in ("pool", "symbol") and not (allow_gaussian and mode == "gaussian"):
        raise ValueError(f"Unknown history mode: {mode}")
    if min_history is None:
        return 60 if mode == "symbol" else 200
    if (isinstance(min_history, (bool, np.bool_)) or not isinstance(min_history, (int, np.integer))
            or min_history < 1):
        raise ValueError("min_history must be a positive integer")
    return int(min_history)


def _levels(values, name, *, unit_interval, increasing=False) -> np.ndarray:
    levels = np.asarray(values, dtype=float)
    if (levels.ndim != 1 or levels.size == 0 or not (np.isfinite(levels) & (levels > 0.0)).all()
            or (unit_interval and not (levels < 1.0).all())
            or (increasing and not (np.diff(levels) > 0.0).all())):
        raise ValueError(f"Invalid {name}")
    return levels


def _positive_finite(values):
    return np.isfinite(values) & (values > 0.0)


def _history_order(ends, valid):
    flat = np.flatnonzero((valid & np.isfinite(ends) & (ends >= 0.0)).ravel())
    labels = ends.ravel()[flat]
    order = np.argsort(labels, kind="stable")
    return flat[order], labels[order]


def _history_groups(mode, symbols):
    yield from (range(symbols),) if mode == "pool" else (range(i, i + 1) for i in range(symbols))


def _tail_stats(values, alphas):
    var = np.quantile(values, alphas, method="linear")
    es = np.empty(len(alphas))
    for i, v in enumerate(var):
        tail = values[values <= v]
        if not tail.size:
            es[i] = np.nan
            continue
        scale = max(abs(tail.min()), abs(tail.max()))
        average = np.mean(tail / scale) * scale if scale else 0.0
        # The sample mean cannot exceed its quantile. Guard only against rounding at equality.
        es[i] = min(average, v)
    return var, es


def compute_fhs_cones(
    log_returns, sigma_hat, label_end, *, mode="pool", min_history=None,
    quantiles=CONE_QUANTILES, es_alphas=ES_ALPHAS,
) -> FHSCones:
    """Forecast in return units using only labels resolved strictly before the origin."""
    returns, sigma, ends = _arrays_2d(log_returns, sigma_hat, label_end)
    minimum = _history_minimum(mode, min_history, allow_gaussian=True)
    quantiles = _levels(quantiles, "quantiles", unit_interval=True, increasing=True)
    alphas = _levels(es_alphas, "es_alphas", unit_interval=True)
    usable = _positive_finite(sigma)
    history = np.zeros(sigma.shape, dtype=np.int64)
    cones = np.full((*sigma.shape, len(quantiles)), np.nan)
    tails = np.full((4, *sigma.shape, len(alphas)), np.nan)
    if mode == "gaussian":
        v = ndtri(alphas)
        e = -np.exp(-0.5 * v ** 2) / (np.sqrt(2.0 * np.pi) * alphas)
        cones[usable] = sigma[usable, None] * ndtri(quantiles)
        tails[:, usable, :] = np.array([v, e, v, e])[:, None, :] * sigma[usable, None]
        return FHSCones(cones, *tails, history)

    standardized = np.full(sigma.shape, np.nan)
    with np.errstate(over="ignore", under="ignore"):
        np.divide(returns, sigma, out=standardized, where=usable & np.isfinite(returns))
    for group in _history_groups(mode, sigma.shape[1]):
        series = standardized[:, group]
        order, resolved = _history_order(ends[:, group], np.isfinite(series))
        sorted_by_end = series.ravel()[order]
        counts = np.searchsorted(resolved, np.arange(len(ends)), side="left")
        history[:, group] = counts[:, None]
        for t in np.flatnonzero(counts >= minimum):
            columns = np.asarray(group)[usable[t, group]]
            if not columns.size:
                continue
            sample = sorted_by_end[:counts[t]]
            scale = sigma[t, columns, None]
            cones[t, columns] = np.quantile(sample, quantiles, method="linear") * scale
            left_var, left_es = _tail_stats(sample, alphas)
            right_var, right_es = _tail_stats(-sample, alphas)
            tails[:, t, columns] = np.array([left_var, left_es, right_var, right_es])[:, None, :] * scale
    return FHSCones(cones, *tails, history)


def bgk_touch_probability(barrier_log_dist, sigma_hat, steps, *, side="up", drift_mode="gbm"):
    """One-sided first-passage probability with a BGK shift for finite monitoring steps."""
    if side not in ("up", "down") or drift_mode not in ("zero", "gbm"):
        raise ValueError("Invalid barrier side or drift mode")
    b, sigma, m = np.broadcast_arrays(*map(lambda x: np.asarray(x, dtype=float),
                                           (barrier_log_dist, sigma_hat, steps)))
    out = np.full(b.shape, np.nan)
    valid = _positive_finite(b) & _positive_finite(sigma) & (m >= 1.0)
    with np.errstate(over="ignore", under="ignore"):
        x = b[valid] / sigma[valid] + BGK_BETA1 / np.sqrt(m[valid])
        if drift_mode == "zero":
            out[valid] = erfc(x / _SQRT_2)
        else:
            d = (0.5 if side == "down" else -0.5) * sigma[valid]
            a, c = x - d, x + d
            second = np.empty_like(x)
            scaled = c >= 0
            second[scaled] = 0.5 * np.exp(-0.5 * a[scaled] ** 2) * erfcx(c[scaled] / _SQRT_2)
            negative = ~scaled
            # Here d < 0, so the original exponential is bounded by one.
            second[negative] = np.exp(2.0 * (x[negative] * d[negative]) + log_ndtr(-c[negative]))
            out[valid] = np.minimum(ndtr(-a) + second, 1.0)
    return out.item() if out.ndim == 0 else out


def compute_fhs_touch_probabilities(
    ext_max, ext_min, sigma_hat, label_end, *, ks=BARRIER_KS, mode="pool", min_history=None,
) -> FHSTouchProbabilities:
    """Estimate upper and lower touches with causal Jeffreys-smoothed counts."""
    high, low, sigma, ends = _arrays_2d(ext_max, ext_min, sigma_hat, label_end)
    minimum = _history_minimum(mode, min_history)
    levels = _levels(ks, "ks", unit_interval=False)
    usable = _positive_finite(sigma)
    up, down = np.full((2, *sigma.shape), np.nan)
    with np.errstate(over="ignore", under="ignore"):
        np.divide(high, sigma, out=up, where=usable & np.isfinite(high))
        np.divide(-low, sigma, out=down, where=usable & np.isfinite(low))
    n_times = len(ends)
    history = np.zeros(sigma.shape, dtype=np.int64)
    probs = np.full((2, *sigma.shape, len(levels)), np.nan)
    for group in _history_groups(mode, sigma.shape[1]):
        u, d = up[:, group], down[:, group]
        order, resolved = _history_order(ends[:, group], np.isfinite(u) & np.isfinite(d))
        counts = np.searchsorted(resolved, np.arange(n_times), side="left")
        history[:, group] = counts[:, None]
        hits = np.stack((u.ravel()[order, None] >= levels, d.ravel()[order, None] >= levels))
        totals = np.cumsum(hits, axis=1)
        for t in np.flatnonzero(counts >= minimum):
            columns = np.asarray(group)[usable[t, group]]
            probs[:, t, columns] = ((totals[:, counts[t] - 1, :] + 0.5) / (counts[t] + 1.0))[:, None, :]
    return FHSTouchProbabilities(*probs, history)


def _broadcast(*values):
    return np.broadcast_arrays(*(np.asarray(value, dtype=float) for value in values))


def _scalar_or_array(values):
    return values.item() if values.ndim == 0 else values


def pinball_loss(y, q, alpha):
    y, q, alpha = _broadcast(y, q, alpha)
    valid = np.isfinite(y) & np.isfinite(q) & (alpha > 0) & (alpha < 1)
    out = np.full(y.shape, np.nan)
    out[valid] = (alpha[valid] - (y[valid] < q[valid])) * (y[valid] - q[valid])
    return _scalar_or_array(out)


def winkler_score(y, lo, hi, alpha_interval):
    y, lo, hi, alpha = _broadcast(y, lo, hi, alpha_interval)
    valid = np.isfinite(y) & np.isfinite(lo) & np.isfinite(hi) & (lo <= hi) & (alpha > 0) & (alpha < 1)
    yv, lv, hv = y[valid], lo[valid], hi[valid]
    out = np.full(y.shape, np.nan)
    out[valid] = hv - lv + 2.0 * (np.maximum(lv - yv, 0.0) + np.maximum(yv - hv, 0.0)) / alpha[valid]
    return _scalar_or_array(out)


def _es_domain(y, var, es, alpha):
    return np.isfinite(y) & np.isfinite(var) & np.isfinite(es) & (es <= var) & (var < 0) & (alpha > 0) & (alpha < 1)


def fz0_loss(y, var_forecast, es_forecast, alpha):
    y, var, es, alpha = _broadcast(y, var_forecast, es_forecast, alpha)
    valid = _es_domain(y, var, es, alpha)
    out = np.full(y.shape, np.nan)
    out[valid] = var[valid] / es[valid] + np.log(-es[valid]) - 1.0
    hit = valid & (y <= var)
    out[hit] += ((var[hit] - y[hit]) / -es[hit]) / alpha[hit]
    return _scalar_or_array(out)


def acerbi_szekely_z2(y, var_forecast, es_forecast, alpha):
    y, var, es, alpha = _broadcast(y, var_forecast, es_forecast, alpha)
    valid = _es_domain(y, var, es, alpha)
    out = np.full(y.shape, np.nan)
    out[valid] = 1.0
    hit = valid & (y <= var)
    out[hit] -= (y[hit] / es[hit]) / alpha[hit]
    return _scalar_or_array(out)


def _binary_domain(event, prob):
    return ((event == 0) | (event == 1)) & (prob >= 0) & (prob <= 1)


def brier_score(event, prob):
    event, prob = _broadcast(event, prob)
    valid = _binary_domain(event, prob)
    out = np.full(event.shape, np.nan)
    out[valid] = (prob[valid] - event[valid]) ** 2
    return _scalar_or_array(out)


def binary_log_loss(event, prob):
    event, prob = _broadcast(event, prob)
    out = np.full(event.shape, np.nan)
    interior = (prob > 0) & (prob < 1)
    one, zero = interior & (event == 1), interior & (event == 0)
    out[one] = -np.log(prob[one])
    out[zero] = -np.log1p(-prob[zero])
    return _scalar_or_array(out)


def expected_calibration_error(event, prob, *, n_bins=10) -> float:
    if isinstance(n_bins, (bool, np.bool_)) or not isinstance(n_bins, (int, np.integer)) or n_bins < 1:
        raise ValueError("n_bins must be a positive integer")
    event, prob = _broadcast(event, prob)
    valid = _binary_domain(event, prob)
    n = np.count_nonzero(valid)
    if not n:
        return float("nan")
    p, y = prob[valid], event[valid]
    edges = np.arange(1, n_bins) / n_bins
    indices = np.searchsorted(edges, p, side="right")
    errors = np.bincount(indices, weights=y - p, minlength=n_bins)
    return float(np.abs(errors).sum() / n)
