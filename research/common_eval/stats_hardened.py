"""Pure Float64 evaluation primitives for aligned, chronological inputs."""

from __future__ import annotations

from collections.abc import Sequence
import math
from numbers import Real

import numpy as np
from numpy.typing import ArrayLike


def holm_adjust(pvalues: ArrayLike) -> np.ndarray:
    """Return Holm step-down adjusted p-values with NaNs in the fixed family."""
    p = np.asarray(pvalues, dtype=float)
    if p.ndim != 1 or np.isinf(p).any() or np.any((p < 0.0) | (p > 1.0)):
        raise ValueError("Holm requires a vector of p-values in [0, 1] or NaN")
    observed = np.flatnonzero(~np.isnan(p))
    ordered = observed[np.argsort(p[observed], kind="stable")]
    scaled = (len(p) - np.arange(len(ordered))) * p[ordered]
    adjusted = np.full_like(p, np.nan)
    adjusted[ordered] = np.minimum(1.0, np.maximum.accumulate(scaled))
    return adjusted


def select_ridge(ridges: Sequence[float], scores: Sequence[float]) -> float:
    """Minimize the finite validation score, favoring larger λ at exact ties."""
    pairs = [(score, ridge) for ridge, score in zip(ridges, scores, strict=True) if math.isfinite(score)]
    if any(not math.isfinite(ridge) for _, ridge in pairs):
        raise ValueError("Ridge candidates with finite scores must have finite λ")
    if not pairs:
        return math.nan
    best_score = min(score for score, _ in pairs)
    return float(max(ridge for score, ridge in pairs if score == best_score))


def vol_targeting_backtest(
    forecast: ArrayLike,
    next_log_returns: ArrayLike,
    cost_bps: float,
    *,
    no_trade_buffer: float = 0.0,
    comparator_net: ArrayLike | None = None,
) -> dict[str, np.ndarray | float]:
    """Target 10% annual volatility with a 2× cap, starting from cash.

    Rows are ascending exposure dates and columns are independent symbols. A
    vector represents one symbol. The buffer is an absolute weight difference.
    A valid target within the buffer keeps the previous weight. An unavailable
    forecast closes that sleeve. With a zero buffer, the returned paths match
    the P3 symbol-level paths. For panels, mean_turnover averages symbol-date
    cells on finite net support. An aligned comparator narrows that support.
    """
    variance = np.asarray(forecast, dtype=float)
    returns = np.asarray(next_log_returns, dtype=float)
    if variance.shape != returns.shape or variance.ndim not in (1, 2):
        raise ValueError("Expected aligned forecast and return vectors or panels")
    if not math.isfinite(cost_bps) or cost_bps < 0.0:
        raise ValueError("Expected finite nonnegative cost_bps")
    if not math.isfinite(no_trade_buffer) or no_trade_buffer < 0.0:
        raise ValueError("Expected finite nonnegative no_trade_buffer")

    observed = np.isfinite(variance) & (variance > 0.0)
    weight = np.zeros_like(variance)
    weight[observed] = np.clip(0.10 / (math.sqrt(252) * np.sqrt(variance[observed])), 0.0, 2.0)
    if no_trade_buffer > 0.0:
        previous_weight = np.zeros(variance.shape[1:])
        for row, target in enumerate(weight):
            keep = observed[row] & (np.abs(target - previous_weight) <= no_trade_buffer)
            weight[row] = np.where(keep, previous_weight, target)
            previous_weight = weight[row]

    lagged = np.zeros_like(weight)
    lagged[1:] = weight[:-1]
    turnover = np.abs(weight - lagged)
    with np.errstate(over="ignore", invalid="ignore"):
        gross = np.where(weight == 0.0, 0.0, weight * np.expm1(returns))
        net = gross - cost_bps * 1e-4 * turnover

    support = np.isfinite(net)
    reported_net = np.where(support, net, np.nan)
    if comparator_net is not None:
        comparator = np.asarray(comparator_net, dtype=float)
        if comparator.shape != net.shape:
            raise ValueError("Comparator net returns must align with the strategy net returns")
        support &= np.isfinite(comparator)
    return {
        "weight": weight,
        "turnover": turnover,
        "net": reported_net,
        "abstained": ~observed,
        "mean_turnover": float(turnover[support].mean()) if support.any() else math.nan,
    }


def slice_metrics_by_regime(
    dates: ArrayLike, values: ArrayLike, regime_labels: ArrayLike,
) -> dict[str, dict[str, int | float]]:
    """Summarize finite values per explicit regime on the aligned date axis.

    A panel may contribute several symbol values on the same date. Date counts
    are unique within each regime, and an observed regime can have empty support.
    """
    days = np.asarray(dates, dtype=object)
    observations = np.asarray(values, dtype=float)
    labels = np.asarray(regime_labels, dtype=object)
    if (days.ndim != 1 or observations.ndim not in (1, 2)
            or len(days) != observations.shape[0] or labels.shape != observations.shape):
        raise ValueError("Dates, values, and regime labels must align by row")

    valid_dates = np.array([
        day is not None and day == day and (not isinstance(day, Real) or math.isfinite(day)) and day != ""
        for day in days
    ], dtype=bool)
    if observations.ndim == 2:
        valid_dates = valid_dates[:, None]
    supported = np.isfinite(observations) & valid_dates
    regimes = sorted({label for label in labels.flat if isinstance(label, str) and label})
    summary = {}
    for regime in regimes:
        mask = supported & (labels == regime)
        row_mask = mask.any(axis=1) if mask.ndim == 2 else mask
        subset = observations[mask]
        summary[regime] = {
            "n_dates": len(set(days[row_mask])),
            "n_values": subset.size,
            "mean": float(subset.mean()) if subset.size else math.nan,
        }
    return summary
