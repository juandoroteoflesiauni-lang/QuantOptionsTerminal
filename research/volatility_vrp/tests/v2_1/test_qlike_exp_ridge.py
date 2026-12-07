"""Numerical and contract tests for the offline QLIKE ridge solver."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from volatility_vrp.v2_1.qlike_exp_ridge import fit_qlike_exp_ridge


FIXTURE_PATH = Path(__file__).resolve().parents[4] / "fixtures" / "v2_1_qlike_ridge_reference.json"
CASES = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))["cases"]
VALID_CASES = [case for case in CASES if case["expected"]["reason"] is None]


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_independent_reference(case):
    x = np.array(case["features"])
    y = np.array(case["target"])
    result = fit_qlike_exp_ridge(x, y, ridge_lambda=case["ridge_lambda"])
    expected = case["expected"]
    assert result.reason == expected["reason"]
    if expected["reason"] is not None:
        assert np.isnan(result.beta).all()
        prediction = result.predict(case["predict_features"])
        assert prediction.reason == result.reason
        assert np.isnan(prediction.variance).all()
        return

    np.testing.assert_allclose(result.beta, expected["beta"], atol=1e-9, rtol=0.0)
    np.testing.assert_allclose(result.feature_mean, expected["feature_mean"], atol=0.0, rtol=1e-14)
    np.testing.assert_allclose(result.feature_std, expected["feature_std"], atol=0.0, rtol=1e-14)
    assert 0 <= result.iterations <= 100
    train = result.predict(x)
    future = result.predict(case["predict_features"])
    for prediction, key in ((train, "fitted_variance"), (future, "predicted_variance")):
        assert prediction.reason is None
        assert np.all(np.isfinite(prediction.variance) & (prediction.variance > 0.0))
        np.testing.assert_allclose(prediction.variance, expected[key], atol=1e-9, rtol=0.0)
        # The tiny-target case also needs a relative check to detect an erroneous scale.
        np.testing.assert_allclose(prediction.variance, expected[key], atol=0.0, rtol=1e-9)


def test_intercept_only():
    y = np.array([0.0, 0.4, 1.4, 2.8])
    result = fit_qlike_exp_ridge(np.empty((y.size, 0)), y, ridge_lambda=5.0)
    assert result.reason is None
    assert result.iterations == 0
    np.testing.assert_allclose(result.beta, [np.log(np.mean(y))], atol=1e-12, rtol=0.0)


@pytest.mark.parametrize("scale", [1e-210, 0.03, 23.7, 1e210])
def test_target_scale_equivariance(scale):
    case = next(case for case in VALID_CASES if case["name"] == "p5")
    x = np.array(case["features"])
    y = np.array(case["target"])
    fit = fit_qlike_exp_ridge(x, y, ridge_lambda=case["ridge_lambda"])
    scaled = fit_qlike_exp_ridge(x, scale * y, ridge_lambda=case["ridge_lambda"])
    assert fit.reason is None and scaled.reason is None
    expected = fit.beta.copy()
    expected[0] += np.log(scale)
    np.testing.assert_allclose(scaled.beta, expected, atol=1e-10, rtol=0.0)


@pytest.mark.parametrize("case", VALID_CASES, ids=lambda case: case["name"])
def test_stationarity_positive_hessian_and_permutation(case):
    x = np.array(case["features"])
    y = np.array(case["target"])
    lam = case["ridge_lambda"]
    fit = fit_qlike_exp_ridge(x, y, ridge_lambda=lam)
    assert fit.reason is None

    # Use the independent high-precision moments to build the score and Hessian.
    mean = np.array(case["expected"]["feature_mean"])
    std = np.array(case["expected"]["feature_std"])
    standardized = np.divide(x - mean, std, out=np.zeros_like(x), where=std > 0.0)
    design = np.column_stack((np.ones(y.size), standardized))
    ratio = y / fit.predict(x).variance
    penalty = np.diag([0.0, *([2.0 * lam] * x.shape[1])])
    score = np.mean((1.0 - ratio)[:, None] * design, axis=0) + penalty @ fit.beta
    hessian = design.T @ np.diag(ratio) @ design / y.size + penalty
    assert np.max(np.abs(score)) <= 1e-10
    assert np.linalg.eigvalsh(hessian)[0] > 0.0

    permutation = np.random.default_rng(61).permutation(y.size)
    permuted = fit_qlike_exp_ridge(x[permutation], y[permutation], ridge_lambda=lam)
    assert permuted.reason is None
    np.testing.assert_allclose(permuted.beta, fit.beta, atol=1e-10, rtol=0.0)
    np.testing.assert_allclose(permuted.predict(x).variance, fit.predict(x).variance, atol=1e-10, rtol=0.0)


def test_fit_and_prediction_do_not_mutate_arguments():
    x = np.array([[2.0], [9.0], [1.0], [4.0]])
    y = np.array([0.2, 0.4, 0.1, 0.0])
    predict = np.array([[3.0], [0.0]])
    copies = [arr.copy() for arr in (x, y, predict)]
    for arr in (x, y, predict):
        arr.setflags(write=False)
    result = fit_qlike_exp_ridge(x, y, ridge_lambda=0.01)
    assert result.reason is None
    assert result.predict(predict).reason is None
    for actual, original in zip((x, y, predict), copies):
        np.testing.assert_array_equal(actual, original)


@pytest.mark.parametrize(("x", "y", "lam", "reason"), [
    (np.empty((0, 2)), [], 0.01, "EMPTY_TRAINING_SET"),
    ([[1.0], [2.0]], [0.0, 0.0], 0.01, "ZERO_TARGET_MEAN"),
    ([[1.0]], [np.nan], 0.01, "INVALID_TARGET"),
    ([[1.0]], [np.inf], 0.01, "INVALID_TARGET"),
    ([[np.inf]], [0.1], 0.01, "INVALID_FEATURES"),
    ([[np.nan]], [0.1], 0.01, "INVALID_FEATURES"),
    ([[1.0]], [0.1], -0.01, "INVALID_RIDGE"),
    ([[1.0]], [0.1], 0.0, "INVALID_RIDGE"),
    ([[1.0]], [0.1], np.inf, "INVALID_RIDGE"),
    ([[1.0], [2.0]], [0.1], 0.01, "INVALID_SHAPE"),
])
def test_invalid_fit_is_nan_with_reason(x, y, lam, reason):
    fit = fit_qlike_exp_ridge(x, y, ridge_lambda=lam)
    assert fit.reason == reason
    assert fit.beta.shape == (np.asarray(x).shape[1] + 1,)
    assert np.isnan(fit.beta).all()


@pytest.mark.parametrize(("x", "reason"), [
    ([[0.0, 1.0]], "INVALID_SHAPE"),
    ([[np.nan], [0.0]], "INVALID_FEATURES"),
    ([[1e5], [0.0]], "UNREPRESENTABLE_FORECAST"),
    ([[-1e5], [0.0]], "UNREPRESENTABLE_FORECAST"),
    ([[1e308], [0.0]], "UNREPRESENTABLE_FORECAST"),
])
def test_invalid_prediction_is_nan_with_reason(x, reason):
    fit = fit_qlike_exp_ridge([[-0.5], [0.0], [0.5]], [0.01, 0.2, 5.0], ridge_lambda=0.001)
    assert fit.reason is None
    forecast = fit.predict(x)
    assert forecast.reason == reason
    assert forecast.variance.shape == (len(x),)
    assert np.isnan(forecast.variance).all()
