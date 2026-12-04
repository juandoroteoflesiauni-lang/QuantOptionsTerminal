"""Causal volatility distributions, dispersion bands and as-of IV/VRP regimes.

Exact expanding quantiles deliberately do not claim O(1) update complexity.
All timestamps are UTC seconds and availability, rather than bar-open time,
determines whether an implied-volatility observation can be used.
"""
from __future__ import annotations

from dataclasses import dataclass
import math

import numpy as np
from validation_harness.inference import cusum_drift_monitor, whole_date_stationary_bootstrap

from .volatility_estimators import _arrays, _window, rv_close_to_close
from .volatility_models import HORIZONS

QUANTILES = (0.10, 0.25, 0.50, 0.75, 0.90)


@dataclass(frozen=True)
class ConeResult:
    horizon: int
    quantiles: tuple[float, ...]
    realized_vol: np.ndarray
    bands: np.ndarray
    cone_rank: np.ndarray
    log_return_lower: np.ndarray
    log_return_upper: np.ndarray
    price_lower: np.ndarray
    price_upper: np.ndarray
    history_count: np.ndarray
    annualization_factor: float


def _scale(annualization_factor: float) -> float:
    if not math.isfinite(annualization_factor) or annualization_factor <= 0.0:
        raise ValueError("annualization_factor must be finite and positive")
    return math.sqrt(annualization_factor)


def compute_causal_vol_cones(close, *, horizons=HORIZONS, quantiles=QUANTILES,
                             min_history: int = 40, history_window: int | None = None,
                             annualization_factor: float = 1.0) -> dict[int, ConeResult]:
    """At t include only trailing windows whose last return is observed by t.

    history_window counts chronological bars (missing values do not compress time).
    Quantiles use linear interpolation; rank gives half weight to equal values.
    Price bands describe symmetric log-return dispersion, not price probabilities.
    """
    (c,) = _arrays(close)
    minimum = _window(min_history)
    length = None if history_window is None else _window(history_window)
    q = tuple(float(v) for v in quantiles)
    if not q or any(not math.isfinite(v) or not 0.0 < v < 1.0 for v in q) or any(a >= b for a, b in zip(q, q[1:])):
        raise ValueError("quantiles must be strictly increasing in (0,1)")
    scale = _scale(annualization_factor)
    result = {}
    for horizon in horizons:
        h = _window(horizon)
        if h not in HORIZONS or h in result:
            raise ValueError("horizons must be unique supported horizons")
        daily = rv_close_to_close(c, h)
        bands, rank = np.full((c.size, len(q)), np.nan), np.full(c.size, np.nan)
        count = np.zeros(c.size, dtype=np.int64)
        for t in range(c.size):
            start = 0 if length is None else max(0, t - length + 1)
            history = daily[start:t + 1]
            history = history[np.isfinite(history)]
            count[t] = history.size
            if history.size < minimum:
                continue
            bands[t] = np.quantile(history, q, method="linear") * scale
            if math.isfinite(daily[t]):
                rank[t] = (np.count_nonzero(history < daily[t]) + 0.5 * np.count_nonzero(history == daily[t])) / history.size
        dispersion = bands / scale * math.sqrt(h)
        with np.errstate(over="ignore", invalid="ignore"):
            lower, upper = c[:, None] * np.exp(-dispersion), c[:, None] * np.exp(dispersion)
        lower[~np.isfinite(lower)], upper[~np.isfinite(upper)] = np.nan, np.nan
        result[h] = ConeResult(h, q, daily * scale, bands, rank, -dispersion, dispersion,
                               lower, upper, count, annualization_factor)
    return result


def evaluate_cone_coverage(cones: dict[int, ConeResult], future_daily_variance: dict[int, np.ndarray],
                           oos_mask, *, block_size: int = 100, n_boot: int = 199,
                           seed: int = 42) -> dict:
    """OOS future-volatility quantile coverage, chronological blocks and bootstrap.

    Future targets are used exclusively here, never by the cone construction.
    The stationary bootstrap test is for mean calibration; block coverage and
    Page CUSUM expose temporal instability without assuming independent windows.
    """
    size = _window(block_size)
    mask = np.asarray(oos_mask, dtype=bool)
    report = {}
    for h, cone in cones.items():
        y = np.asarray(future_daily_variance[h], dtype=np.float64)
        if y.shape != cone.realized_vol.shape or mask.shape != y.shape:
            raise ValueError("targets, OOS mask and cones must align")
        valid = mask & np.isfinite(y) & (y >= 0.0) & np.all(np.isfinite(cone.bands), axis=1)
        dates = np.flatnonzero(valid)
        if dates.size < 4:
            report[str(h)] = {"status": "NOT_EVALUABLE", "n_obs": int(dates.size)}
            continue
        hits = np.sqrt(y[dates, None]) * math.sqrt(cone.annualization_factor) <= cone.bands[dates]
        boot = whole_date_stationary_bootstrap(dates.size, n_boot=n_boot, horizon_floor=h, seed=seed)
        by_quantile = {}
        for j, q in enumerate(cone.quantiles):
            series = hits[:, j].astype(float)
            coverage = float(np.mean(series))
            centered = series - coverage
            deviations = np.mean(centered[boot.indices], axis=1)
            p = (1 + int(np.sum(np.abs(deviations) >= abs(coverage - q)))) / (n_boot + 1)
            # Blocks are chronological index intervals, preserving missing dates.
            blocks = []
            for start in range(int(dates[0]), int(dates[-1]) + 1, size):
                included = (dates >= start) & (dates < start + size)
                if np.any(included):
                    value = float(np.mean(series[included]))
                    blocks.append({"start_idx": start, "n_obs": int(np.sum(included)),
                                   "coverage": value, "absolute_error": abs(value - q)})
            drift = cusum_drift_monitor(series, target_mean=q, sigma=math.sqrt(q * (1.0 - q)))
            by_quantile[str(q)] = {"target": q, "coverage": coverage,
                                   "absolute_error": abs(coverage - q), "calibration_p_value": p,
                                   "blocks": blocks, "cusum_alarm": drift.alarm_triggered,
                                   "cusum_first_alarm_index": drift.first_alarm_index}
        report[str(h)] = {"status": "OK", "n_obs": int(dates.size), "quantiles": by_quantile}
    return report


def _times(values, name: str) -> np.ndarray:
    a = np.asarray(values)
    if a.ndim != 1 or a.dtype.kind not in "iuf" or not np.all(np.isfinite(a)):
        raise ValueError(f"{name} must contain finite UTC seconds")
    if np.any(np.abs(a) >= 100_000_000_000) or np.any(a != np.floor(a)) or np.any(np.diff(a) <= 0):
        raise ValueError(f"{name} must be increasing integer UTC seconds, never milliseconds")
    return a.astype(np.int64, copy=True)


@dataclass(frozen=True)
class VRPResult:
    aligned_iv30: np.ndarray
    iv_available_at: np.ndarray
    rv_forecast_ann: np.ndarray
    vrp_level: np.ndarray
    vrp_ratio: np.ndarray
    vrp_zscore: np.ndarray
    p25: np.ndarray
    p75: np.ndarray
    regime: np.ndarray


def compute_causal_vrp_regimes(iv30, rv_forecast_daily, *, time, iv_available_at,
                               annualization_factor: float, min_history: int = 40,
                               history_window: int | None = None, eps: float = 1e-10,
                               frozen_train_levels=None) -> VRPResult:
    """As-of join, explicit sqrt(252) when factor=252, thresholds through t-1.

    Frozen levels must be supplied from a completed, strictly prior training
    period; timestamped pairs (available_at, level) make this check enforceable.
    Unknown regimes use UNAVAILABLE; they never silently become NEUTRAL.
    """
    (iv,), (rv,) = _arrays(iv30), _arrays(rv_forecast_daily)
    t, available = _times(time, "time"), _times(iv_available_at, "iv_available_at")
    if t.size != rv.size or available.size != iv.size:
        raise ValueError("IV availability and forecast timestamps must align")
    minimum = _window(min_history)
    length = None if history_window is None else _window(history_window)
    if not math.isfinite(eps) or eps <= 0.0:
        raise ValueError("eps must be finite and positive")
    scale = _scale(annualization_factor)
    positions = np.searchsorted(available, t, side="right") - 1
    aligned, source_time = np.full(rv.size, np.nan), np.full(rv.size, np.nan)
    found = positions >= 0
    aligned[found] = iv[positions[found]]
    source_time[found] = available[positions[found]]
    aligned[~np.isfinite(aligned) | (aligned < 0.0)] = np.nan
    ann = np.where(np.isfinite(rv) & (rv >= 0.0), rv * scale, np.nan)
    level = aligned - ann
    ratio = aligned / np.maximum(ann, eps)
    z, p25, p75 = (np.full(rv.size, np.nan) for _ in range(3))
    regime = np.full(rv.size, "UNAVAILABLE", dtype="<U16")
    frozen = None
    if frozen_train_levels is not None:
        rows = np.asarray(frozen_train_levels, dtype=np.float64)
        if rows.ndim != 2 or rows.shape[1] != 2 or not np.all(np.isfinite(rows)):
            raise ValueError("frozen levels must be finite (available_at, level) pairs")
        if t.size == 0 or np.any(rows[:, 0] >= t[0]) or np.any(np.abs(rows[:, 0]) >= 100_000_000_000):
            raise ValueError("frozen training history must precede every forecast in UTC seconds")
        frozen = rows[:, 1].copy()
    for i in range(rv.size):
        start = 0 if length is None else max(0, i - length)
        history = level[start:i] if frozen is None else frozen
        history = history[np.isfinite(history)]
        if history.size >= minimum:
            p25[i], p75[i] = np.quantile(history, [0.25, 0.75], method="linear")
            std = float(np.std(history, ddof=0))
            if std > 0.0 and math.isfinite(level[i]):
                z[i] = (level[i] - float(np.mean(history))) / std
        if not math.isfinite(level[i]):
            continue
        if level[i] < 0.0:
            regime[i] = "STRESS_INVERTED"
        elif math.isfinite(p25[i]):
            regime[i] = ("COMPRESSED_VRP" if level[i] < p25[i] else
                         "ELEVATED_VRP" if level[i] > p75[i] else "NEUTRAL_VRP")
    return VRPResult(aligned, source_time, ann, level, ratio, z, p25, p75, regime)
