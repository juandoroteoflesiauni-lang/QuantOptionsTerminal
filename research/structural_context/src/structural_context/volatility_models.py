"""Causal daily-variance targets, HAR features and train-only fitted models.

Fit returns a new frozen result. Caller arrays are never modified. Targets carry
their actual resolution index; fitting requires a forecast boundary and rejects
unresolved labels, including during inner Ridge selection.
"""
from __future__ import annotations

from dataclasses import dataclass
import math

import numpy as np
from validation_harness.splits import generate_nested_walkforward_splits

from .volatility_estimators import (
    _arrays, _rolling, _window, atr_wilder, ewma_vol, log_returns,
    rogers_satchell_vol, rv_close_to_close, yang_zhang_vol,
)

HORIZONS = (2, 5, 10, 15)


@dataclass(frozen=True)
class VarianceTarget:
    values: np.ndarray
    valid: np.ndarray
    label_end_idx: np.ndarray
    horizon: int


def make_variance_target(close, horizon: int, *, range_variance=None) -> VarianceTarget:
    """Mean daily variance in (t,t+H]; optional explicit daily range proxy."""
    h = _window(horizon)
    if h not in HORIZONS:
        raise ValueError(f"horizon must be in {HORIZONS}")
    (c,) = _arrays(close)
    proxy = log_returns(c) ** 2 if range_variance is None else _arrays(range_variance)[0].copy()
    if proxy.size != c.size or np.any(np.isfinite(proxy) & (proxy < 0.0)):
        raise ValueError("range proxy must be aligned, nonnegative daily variance")
    values = np.full(c.size, np.nan)
    past = _rolling(proxy, h)
    if c.size > h:
        values[:-h] = past[h:]
    return VarianceTarget(values, np.isfinite(values), np.arange(c.size, dtype=np.int64) + h, h)


def har_rv_features(close) -> np.ndarray:
    variance = log_returns(close) ** 2
    return np.column_stack([_rolling(variance, w) for w in (1, 5, 22)])


def har_ohlc_features(open_, high, low, close, *, include_yz: bool = False) -> np.ndarray:
    o, h, l, c = _arrays(open_, high, low, close)
    rs = rogers_satchell_vol(o, h, l, c, 1) ** 2
    overnight = np.full(c.size, np.nan)
    good = np.isfinite(rs)
    idx = np.flatnonzero(good[1:] & good[:-1]) + 1
    overnight[idx] = (np.log(o[idx]) - np.log(c[idx - 1])) ** 2
    columns = [har_rv_features(c)] + [_rolling(rs, w)[:, None] for w in (1, 5, 22)] + [overnight[:, None]]
    if include_yz:
        columns += [yang_zhang_vol(o, h, l, c, w)[:, None] ** 2 for w in (5, 22)]
    return np.column_stack(columns)


def floor_finite_variance(values, epsilon_floor: float = 1e-10) -> np.ndarray:
    """Apply a variance floor only to finite numbers, preserving NaN and Inf."""
    if not math.isfinite(epsilon_floor) or epsilon_floor <= 0.0:
        raise ValueError("epsilon_floor must be finite and positive")
    out = np.asarray(values, dtype=np.float64).copy()
    finite = np.isfinite(out)
    out[finite] = np.maximum(out[finite], epsilon_floor)
    return out


def _indices(indices, n: int) -> np.ndarray:
    raw = np.asarray(indices)
    if raw.ndim != 1 or raw.dtype.kind not in "iu" or raw.size == 0:
        raise ValueError("train_indices must be a nonempty integer vector")
    idx = raw.astype(np.int64, copy=True)
    if idx[0] < 0 or idx[-1] >= n or np.any(np.diff(idx) <= 0):
        raise ValueError("train_indices must be sorted, unique and in bounds")
    return idx


def _readonly(value) -> np.ndarray:
    out = np.asarray(value, dtype=np.float64).copy()
    out.flags.writeable = False
    return out


@dataclass(frozen=True)
class FittedVarianceModel:
    coefficients: np.ndarray
    center: np.ndarray
    scale: np.ndarray
    log_model: bool
    correction: str
    residual_variance: float
    smearing_factor: float
    epsilon: float
    epsilon_floor: float
    ridge: float
    forecast_start: int
    train_indices: tuple[int, ...]
    kind: str = "regression"

    def predict(self, features) -> np.ndarray:
        x = np.asarray(features, dtype=np.float64)
        if x.ndim != 2 or x.shape[1] != self.center.size:
            raise ValueError("feature shape does not match fitted model")
        out = np.full(x.shape[0], np.nan)
        good = np.all(np.isfinite(x), axis=1)
        if self.kind == "persistence":
            prediction = x[good, 0].copy()
        else:
            design = np.column_stack([np.ones(np.sum(good)), (x[good] - self.center) / self.scale])
            prediction = design @ self.coefficients
            if self.log_model:
                with np.errstate(over="ignore", invalid="ignore"):
                    if self.correction == "gaussian":
                        prediction = np.exp(prediction + self.residual_variance / 2.0) - self.epsilon
                    else:
                        prediction = np.exp(prediction) * self.smearing_factor - self.epsilon
        out[good] = floor_finite_variance(prediction, self.epsilon_floor)
        if np.any(~np.isfinite(out[good])):
            raise FloatingPointError("nonfinite prediction from finite features; no floor substitution")
        return out

    def predict_oos(self, features) -> np.ndarray:
        out = self.predict(features)
        out[:self.forecast_start] = np.nan
        return out


def _solve(x: np.ndarray, y: np.ndarray, ridge: float) -> tuple[np.ndarray, ...]:
    center, scale = np.mean(x, axis=0), np.std(x, axis=0, ddof=0)
    # A genuinely constant column carries no slope information.
    scale = np.where(scale == 0.0, 1.0, scale)
    design = np.column_stack([np.ones(x.shape[0]), (x - center) / scale])
    penalty = np.diag(np.r_[0.0, np.full(x.shape[1], math.sqrt(ridge))])
    coefficients = np.linalg.lstsq(np.vstack([design, penalty]), np.r_[y, np.zeros(design.shape[1])], rcond=None)[0]
    residual = y - design @ coefficients
    return coefficients, center, scale, residual


def _fit(features, target: VarianceTarget, train_indices, *, forecast_start: int,
         ridge: float = 0.0, ridge_grid=None, log_model: bool = False,
         correction: str = "duan", epsilon: float = 1e-10,
         epsilon_floor: float = 1e-10, persistence: bool = False) -> FittedVarianceModel:
    x = np.asarray(features, dtype=np.float64)
    y = np.asarray(target.values, dtype=np.float64)
    if x.ndim != 2 or y.ndim != 1 or x.shape[0] != y.size:
        raise ValueError("features and target must align")
    idx = _indices(train_indices, y.size)
    boundary = _window(forecast_start)
    if boundary > y.size or np.any(idx >= boundary) or np.any(target.label_end_idx[idx] >= boundary):
        raise ValueError("training label is unresolved at forecast boundary; purge it")
    if not (math.isfinite(ridge) and ridge >= 0.0 and math.isfinite(epsilon) and epsilon > 0.0):
        raise ValueError("ridge >= 0 and epsilon > 0 required")
    floor_finite_variance([], epsilon_floor)
    if correction not in ("gaussian", "duan"):
        raise ValueError("correction must be gaussian or duan")
    good = target.valid[idx] & np.isfinite(y[idx]) & (y[idx] >= 0.0) & np.all(np.isfinite(x[idx]), axis=1)
    idx = idx[good]
    if idx.size < x.shape[1] + 3:
        raise ValueError("insufficient finite resolved training rows")
    transformed = np.log(y[idx] + epsilon) if log_model else y[idx]
    selected = float(ridge)
    if ridge_grid is not None:
        candidates = tuple(float(a) for a in ridge_grid)
        if not candidates or any(not math.isfinite(a) or a < 0.0 for a in candidates):
            raise ValueError("ridge_grid must contain finite nonnegative penalties")
        # All inner folds live strictly inside the already purged outer train.
        folds = generate_nested_walkforward_splits(
            idx.tolist(), target.label_end_idx[idx].tolist(),
            train_size=max(x.shape[1] + 4, idx.size // 2),
            test_size=max(4, idx.size // 5), embargo_periods=target.horizon,
        )
        if not folds:
            raise ValueError("insufficient train history for nested Ridge selection")
        scores = []
        for alpha in candidates:
            errors = []
            for fold in folds:
                tr, va = np.asarray(fold.train_indices), np.asarray(fold.test_indices)
                if tr.size < x.shape[1] + 3:
                    continue
                beta, center, scale, _ = _solve(x[idx[tr]], transformed[tr], alpha)
                estimate = np.column_stack([np.ones(va.size), (x[idx[va]] - center) / scale]) @ beta
                errors.extend((transformed[va] - estimate) ** 2)
            if not errors:
                raise ValueError("no evaluable inner folds after purging")
            scores.append(float(np.mean(errors)))
        selected = candidates[int(np.argmin(scores))]
    beta, center, scale, residual = _solve(x[idx], transformed, selected)
    with np.errstate(over="ignore"):
        smearing = float(np.mean(np.exp(residual))) if log_model else 1.0
    residual_variance = float(np.var(residual, ddof=0)) if log_model else 0.0
    if not math.isfinite(smearing) or not math.isfinite(residual_variance):
        raise FloatingPointError("nonfinite train-only bias correction")
    return FittedVarianceModel(_readonly(beta), _readonly(center), _readonly(scale), log_model,
                               correction, residual_variance, smearing, epsilon, epsilon_floor,
                               selected, boundary, tuple(int(i) for i in idx),
                               "persistence" if persistence else "regression")


@dataclass(frozen=True)
class HARRVModel:
    def features(self, close) -> np.ndarray:
        return har_rv_features(close)

    def fit(self, close, target: VarianceTarget, train_indices, *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(close), target, train_indices, forecast_start=forecast_start, **kwargs)


@dataclass(frozen=True)
class LogHARRVModel:
    correction: str = "duan"
    epsilon: float = 1e-10

    def features(self, close) -> np.ndarray:
        if not math.isfinite(self.epsilon) or self.epsilon <= 0.0:
            raise ValueError("epsilon must be positive")
        return np.log(har_rv_features(close) + self.epsilon)

    def fit(self, close, target: VarianceTarget, train_indices, *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(close), target, train_indices, forecast_start=forecast_start,
                    log_model=True, correction=self.correction, epsilon=self.epsilon, **kwargs)


@dataclass(frozen=True)
class HAROHLCModel:
    include_yz: bool = False

    def features(self, open_, high, low, close) -> np.ndarray:
        return har_ohlc_features(open_, high, low, close, include_yz=self.include_yz)

    def fit(self, open_, high, low, close, target: VarianceTarget, train_indices,
            *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(open_, high, low, close), target, train_indices,
                    forecast_start=forecast_start, **kwargs)


@dataclass(frozen=True)
class BaselineRVCC:
    window: int

    def features(self, close) -> np.ndarray:
        return (rv_close_to_close(close, self.window) ** 2)[:, None]

    def fit(self, close, target: VarianceTarget, train_indices, *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(close), target, train_indices, forecast_start=forecast_start, persistence=True, **kwargs)


@dataclass(frozen=True)
class BaselineEWMA:
    lam: float = 0.94

    def features(self, close) -> np.ndarray:
        return (ewma_vol(close, self.lam) ** 2)[:, None]

    def fit(self, close, target: VarianceTarget, train_indices, *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(close), target, train_indices, forecast_start=forecast_start, persistence=True, **kwargs)


@dataclass(frozen=True)
class BaselineATR14:
    def features(self, high, low, close) -> np.ndarray:
        h, l, c = _arrays(high, low, close)
        out = np.full(c.size, np.nan)
        valid = np.isfinite(c) & (c > 0.0)
        atr = atr_wilder(h, l, c)
        out[valid] = (atr[valid] / c[valid]) ** 2
        return out[:, None]

    def fit(self, high, low, close, target: VarianceTarget, train_indices,
            *, forecast_start: int, **kwargs) -> FittedVarianceModel:
        return _fit(self.features(high, low, close), target, train_indices,
                    forecast_start=forecast_start, **kwargs)
