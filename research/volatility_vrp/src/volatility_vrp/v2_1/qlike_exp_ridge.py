"""Offline direct QLIKE regression with an exponential link."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

import numpy as np
from numpy.typing import ArrayLike, NDArray


FloatArray = NDArray[np.float64]
Failure = Literal[
    "INVALID_SHAPE",
    "EMPTY_TRAINING_SET",
    "INVALID_TARGET",
    "ZERO_TARGET_MEAN",
    "INVALID_FEATURES",
    "INVALID_RIDGE",
    "INVALID_STANDARDIZATION",
    "UNREPRESENTABLE_FORECAST",
    "SINGULAR_HESSIAN",
    "NUMERICAL_FAILURE",
    "LINE_SEARCH_FAILED",
    "ITERATION_LIMIT",
]


@dataclass(frozen=True)
class VariancePrediction:
    variance: FloatArray
    reason: Failure | None = None


@dataclass(frozen=True)
class QlikeExpRidgeFit:
    beta: FloatArray
    feature_mean: FloatArray
    feature_std: FloatArray
    iterations: int
    reason: Failure | None = None

    def predict(self, features: ArrayLike) -> VariancePrediction:
        """Predict daily variance using the fitted training mean and standard deviation."""
        x = np.asarray(features, dtype=np.float64)
        n = x.shape[0] if x.ndim else 0
        if self.reason is not None:
            return VariancePrediction(np.full(n, np.nan), self.reason)
        if x.ndim != 2 or x.shape[1] != self.feature_mean.size:
            return VariancePrediction(np.full(n, np.nan), "INVALID_SHAPE")
        if not np.all(np.isfinite(x)):
            return VariancePrediction(np.full(n, np.nan), "INVALID_FEATURES")

        design = _design_matrix(x, self.feature_mean, self.feature_std)
        forecast = _positive_forecast(design, self.beta)
        if forecast is None:
            return VariancePrediction(np.full(n, np.nan), "UNREPRESENTABLE_FORECAST")
        return VariancePrediction(forecast)


def _design_matrix(x: FloatArray, mean: FloatArray, std: FloatArray) -> FloatArray:
    design = np.zeros((x.shape[0], x.shape[1] + 1))
    design[:, 0] = 1.0
    # A constant training column has zero standardized exposure, also at prediction time.
    varies = std > 0.0
    varying_x, varying_mean, varying_std = x[:, varies], mean[varies], std[varies]
    with np.errstate(over="ignore", invalid="ignore", under="ignore"):
        centered = varying_x - varying_mean
        scaled = centered / varying_std
        # Opposite-sign inputs can overflow the subtraction before division.
        rows, cols = np.nonzero(np.isinf(centered))
        if rows.size:
            scaled[rows, cols] = (
                varying_x[rows, cols] / varying_std[cols]
                - varying_mean[cols] / varying_std[cols]
            )
    design[:, 1:][:, varies] = scaled
    return design


def _positive_forecast(design: FloatArray, beta: FloatArray) -> FloatArray | None:
    with np.errstate(over="ignore", invalid="ignore", under="ignore"):
        eta = design @ beta
        variance = np.exp(eta)
    if not np.all(np.isfinite(eta) & np.isfinite(variance) & (variance > 0.0)):
        return None
    return variance


def _armijo_update(
    design: FloatArray,
    beta: FloatArray,
    weights: FloatArray,
    direction: FloatArray,
    slope: float,
    ridge_lambda: float,
) -> FloatArray | None:
    step = 1.0
    while step > 0.0:
        candidate = beta + step * direction
        delta = candidate - beta
        if not np.any(delta):
            return None
        delta_eta = design @ delta
        # Compare the change directly so Armijo works near a large objective offset.
        # Zero targets contribute only the linear term.
        exp_change = np.zeros_like(weights)
        np.expm1(-delta_eta, out=exp_change, where=weights > 0.0)
        loss_change = np.mean(delta_eta + weights * exp_change)
        loss_change += delta[1:] @ (ridge_lambda * (beta[1:] + candidate[1:]))
        if np.isfinite(loss_change) and loss_change <= 1e-4 * step * slope:
            return candidate
        step *= 0.5
    return None


def fit_qlike_exp_ridge(
    features: ArrayLike, target: ArrayLike, *, ridge_lambda: float
) -> QlikeExpRidgeFit:
    """Fit on rows of raw regressors and nonnegative daily realized variances.

    The design adds an unpenalized intercept. Population moments are estimated
    from these rows alone. Zero targets contribute to the fit when the mean is
    positive. The ridge penalty must be finite and strictly positive.
    Failure returns an all-NaN coefficient vector and a reason.
    """
    x = np.asarray(features, dtype=np.float64)
    y = np.asarray(target, dtype=np.float64)
    p = x.shape[1] if x.ndim == 2 else 0
    mean = np.full(p, np.nan)
    std = np.full(p, np.nan)

    def failed(reason: Failure, iterations: int = 0) -> QlikeExpRidgeFit:
        return QlikeExpRidgeFit(np.full(p + 1, np.nan), mean, std, iterations, reason)

    if x.ndim != 2 or y.ndim != 1 or x.shape[0] != y.size:
        return failed("INVALID_SHAPE")
    if not y.size:
        return failed("EMPTY_TRAINING_SET")
    if not np.all(np.isfinite(y) & (y >= 0.0)):
        return failed("INVALID_TARGET")
    if not np.all(np.isfinite(x)):
        return failed("INVALID_FEATURES")
    if not np.isfinite(ridge_lambda) or ridge_lambda <= 0.0:
        return failed("INVALID_RIDGE")
    peak_y = float(np.max(y))
    if peak_y == 0.0:
        return failed("ZERO_TARGET_MEAN")

    # Canonicalize summation order before computing moments and Newton updates.
    order = np.lexsort((y, *x.T))
    x, y = x[order], y[order]
    with np.errstate(over="ignore", invalid="ignore", under="ignore", divide="ignore"):
        # Scaling columns before computing moments avoids squaring extreme raw units.
        peak_x = np.max(np.abs(x), axis=0)
        scaled = np.divide(x, peak_x, out=np.zeros_like(x), where=peak_x > 0.0)
        normalized_std = np.std(scaled, axis=0)
        mean = np.mean(scaled, axis=0) * peak_x
        std = normalized_std * peak_x
        valid_moments = np.isfinite(mean) & np.isfinite(std) & ((normalized_std == 0.0) | (std > 0.0))
        if not np.all(valid_moments):
            return failed("INVALID_STANDARDIZATION")
        design = _design_matrix(x, mean, std)
        if not np.all(np.isfinite(design)):
            return failed("INVALID_STANDARDIZATION")

        beta = np.zeros(p + 1)
        beta[0] = np.log(peak_y) + np.log(np.mean(y / peak_y))
        log_y = np.log(y)
        diagonal = np.arange(1, p + 1)

        for iteration in range(101):
            eta = design @ beta
            if not np.all(np.isfinite(eta)):
                return failed("UNREPRESENTABLE_FORECAST", iteration)
            log_weights = log_y - eta
            weights = np.exp(log_weights)
            gradient = design.T @ (-np.expm1(log_weights) / y.size)
            gradient[1:] += 2.0 * (ridge_lambda * beta[1:])
            if not np.all(np.isfinite(gradient)):
                return failed("NUMERICAL_FAILURE", iteration)
            if np.max(np.abs(gradient)) <= 1e-12:
                if _positive_forecast(design, beta) is None:
                    return failed("UNREPRESENTABLE_FORECAST", iteration)
                return QlikeExpRidgeFit(beta, mean, std, iteration)
            if iteration == 100:
                break

            hessian = (design.T * (weights / y.size)) @ design
            hessian[diagonal, diagonal] += np.float64(ridge_lambda) * 2.0
            if not np.all(np.isfinite(hessian)):
                return failed("NUMERICAL_FAILURE", iteration)
            try:
                direction = np.linalg.solve(hessian, -gradient)
            except np.linalg.LinAlgError:
                return failed("SINGULAR_HESSIAN", iteration)
            slope = gradient @ direction
            if not np.isfinite(slope) or slope >= 0.0:
                return failed("NUMERICAL_FAILURE", iteration)
            candidate = _armijo_update(design, beta, weights, direction, float(slope), ridge_lambda)
            if candidate is None:
                return failed("LINE_SEARCH_FAILED", iteration)
            beta = candidate

    return failed("ITERATION_LIMIT", 100)
