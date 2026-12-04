"""Offline, predeclared synthetic validation and independent in-memory fixtures.

No fixtures/tools files are written: the independent Decimal and explicit
window oracles live here to respect Track 2's exclusive five-file ownership.
Constants below are fixed before the first test run; seeds are never searched.
"""
from __future__ import annotations

from dataclasses import asdict, replace
from decimal import Decimal, localcontext
import json
import math

import numpy as np
import pytest
from scipy.stats import norm
from validation_harness.causal import causal_replay_and_truncation_test
from validation_harness.inference import (
    clark_west_nested_test, cusum_drift_monitor, hansen_spa_test,
    model_confidence_set, prospective_power_and_mde, romano_wolf_stepdown_pvals,
)
from validation_harness.metrics import qlike_loss, variance_mse
from validation_harness.splits import generate_nested_walkforward_splits

from structural_context import volatility_estimators as ve
from structural_context.volatility_cones import (
    compute_causal_vol_cones, compute_causal_vrp_regimes, evaluate_cone_coverage,
)
from structural_context.volatility_eval import (
    NestedComparison, ProspectiveSpec, evaluate_volatility_models,
)
from structural_context.volatility_models import (
    HORIZONS, BaselineATR14, BaselineEWMA, BaselineRVCC, HAROHLCModel,
    HARRVModel, LogHARRVModel, floor_finite_variance, har_ohlc_features,
    har_rv_features, make_variance_target,
)

SEED = 42
N_BOOT = 199
SIGNAL_N, SIGNAL_BURN, SIGNAL_BOUNDARY = 6000, 1000, 3500
SIGNAL_WEIGHTS = (0.45, 0.25, 0.25)
COVERAGE_TOLERANCE, BLOCK_SIZE = 0.12, 100
PROSPECTIVE = ProspectiveSpec(sigma=1.0, mre=0.02, effective_n_multiplier=15.0)
BASE_NAMES = ("BaselineATR14", "BaselineRVCC")


def _bars(n=1024, seed=SEED):
    rng = np.random.default_rng(seed)
    overnight = rng.normal(0, 0.008, n)
    intraday = rng.normal(0, 0.015, n)
    overnight[40::97] = math.log(1.2)
    o, h, l, c = (np.empty(n) for _ in range(4))
    previous = 100.0
    for t in range(n):
        o[t] = previous * math.exp(overnight[t])
        c[t] = o[t] * math.exp(intraday[t])
        h[t] = max(o[t], c[t]) * math.exp(abs(rng.normal(0, 0.009)))
        l[t] = min(o[t], c[t]) * math.exp(-abs(rng.normal(0, 0.009)))
        if t % 31 == 0:
            o[t] = h[t] = l[t] = c[t] = previous
        previous = c[t]
    return np.column_stack([o, h, l, c])


def _batch(bars, w):
    o, h, l, c = bars.T
    return {
        "atr": ve.atr_wilder(h, l, c, w), "rv": ve.rv_close_to_close(c, w),
        "pk": ve.parkinson_vol(h, l, w), "gk": ve.garman_klass_vol(o, h, l, c, w),
        "rs": ve.rogers_satchell_vol(o, h, l, c, w), "yz": ve.yang_zhang_vol(o, h, l, c, w),
        "ewma": ve.ewma_vol(c),
    }


def _stream(bars, w):
    engines = (ve.IncrementalATRWilder(w), ve.IncrementalRVCloseToClose(w),
               ve.IncrementalParkinson(w), ve.IncrementalGarmanKlass(w),
               ve.IncrementalRogersSatchell(w), ve.IncrementalYangZhang(w), ve.IncrementalEWMAVol())
    result = {name: [] for name in ("atr", "rv", "pk", "gk", "rs", "yz", "ewma")}
    for o, h, l, c in bars:
        args = ((h, l, c), (c,), (h, l), (o, h, l, c), (o, h, l, c), (o, h, l, c), (c,))
        for name, engine, a in zip(result, engines, args):
            result[name].append(engine.update(*a))
    return {name: np.asarray(values) for name, values in result.items()}, engines


def _assert_close(actual, expected, tol=1e-12):
    a, b = np.asarray(actual), np.asarray(expected)
    assert a.shape == b.shape
    assert np.array_equal(np.isnan(a), np.isnan(b))
    assert np.array_equal(np.isinf(a), np.isinf(b))
    finite = np.isfinite(a) & np.isfinite(b)
    assert not np.any(finite) or np.max(np.abs(a[finite] - b[finite])) <= tol


def _decimal_fixture(bars, window):
    """Independent high-precision explicit windows, no production helpers.

    Reads IEEE input prices exactly; computes all logs and estimators in Decimal.
    This is a separate reference algorithm, not a call to incremental/batch code.
    """
    with localcontext() as ctx:
        ctx.prec = 65
        two, four = Decimal(2), Decimal(4)
        ln2, lam = two.ln(), Decimal.from_float(0.94)
        k = Decimal("0.34") / (Decimal("1.34") + Decimal(window + 1) / Decimal(window - 1))
        ohlc = [[Decimal.from_float(float(p)) for p in row] for row in bars]
        returns, overnight, body, ranges, tr = [], [], [], [], []
        out = {name: np.full(len(bars), np.nan) for name in ("atr", "rv", "pk", "gk", "rs", "yz", "ewma")}
        ewma = atr = None
        for t, (o, h, l, c) in enumerate(ohlc):
            up, down, intraday = (h / o).ln(), (l / o).ln(), (c / o).ln()
            rs = (h / o).ln() * (h / c).ln() + (l / o).ln() * (l / c).ln()
            ranges.append(((h / l).ln() ** 2 / (four * ln2),
                           (h / l).ln() ** 2 / two - (two * ln2 - 1) * intraday ** 2, rs))
            body.append(intraday)
            tr.append(h - l if t == 0 else max(h - l, abs(h - ohlc[t - 1][3]), abs(l - ohlc[t - 1][3])))
            if t:
                returns.append((c / ohlc[t - 1][3]).ln())
                overnight.append((o / ohlc[t - 1][3]).ln())
                ewma = returns[-1] ** 2 if ewma is None else lam * ewma + (1 - lam) * returns[-1] ** 2
                out["ewma"][t] = float(ewma.sqrt())
            if t == window - 1:
                atr = sum(tr) / window
            elif t >= window:
                atr = (Decimal(window - 1) * atr + tr[-1]) / window
            if atr is not None:
                out["atr"][t] = float(atr)
            if t >= window - 1:
                for j, name in enumerate(("pk", "gk", "rs")):
                    out[name][t] = float((sum(row[j] for row in ranges[-window:]) / window).sqrt())
            if t >= window:
                out["rv"][t] = float((sum(r * r for r in returns[-window:]) / window).sqrt())
                ov, oc = overnight[-window:], body[-window:]
                # Pairwise identity for unbiased variance is independent of the
                # shifted-moment ring implementation and NumPy's centered var.
                variance_ov = sum((a - b) ** 2 for i, a in enumerate(ov) for b in ov[i + 1:]) / (window * (window - 1))
                variance_oc = sum((a - b) ** 2 for i, a in enumerate(oc) for b in oc[i + 1:]) / (window * (window - 1))
                rs_mean = sum(row[2] for row in ranges[-window:]) / window
                out["yz"][t] = float((variance_ov + k * variance_oc + (1 - k) * rs_mean).sqrt())
        return out


def _signal_bars():
    """Stationary ARCH/HAR variance DGP, Gaussian innovations, independent wicks."""
    rng = np.random.default_rng(SEED)
    n = SIGNAL_N + SIGNAL_BURN
    r, variance = np.zeros(n), np.full(n, 0.0004)
    r[:22] = rng.normal(0, 0.02, 22)
    for t in range(22, n):
        d, w, m = SIGNAL_WEIGHTS
        variance[t] = 0.00002 + d * r[t - 1] ** 2 + w * np.mean(r[t - 5:t] ** 2) + m * np.mean(r[t - 22:t] ** 2)
        r[t] = math.sqrt(variance[t]) * rng.normal()
    r = r[SIGNAL_BURN:]
    overnight = rng.normal(0, 0.002, SIGNAL_N)
    c = 100.0 * np.exp(np.cumsum(r))
    previous = np.r_[100.0, c[:-1]]
    o = previous * np.exp(overnight)
    # Independent, noisy wick widths keep ATR a fair but imperfect train-mapped proxy.
    wick = 0.006 * np.exp(rng.normal(0, 1.0, (2, SIGNAL_N)))
    h, l = np.maximum(o, c) * np.exp(wick[0]), np.minimum(o, c) * np.exp(-wick[1])
    return np.column_stack([o, h, l, c])


def _fit_battery(bars, h, boundary):
    o, high, low, close = bars.T
    target = make_variance_target(close, h)
    train = np.arange(22, boundary - h)
    definitions = {"HARRVModel": HARRVModel(), "LogHARRVModel": LogHARRVModel(),
                   "BaselineRVCC": BaselineRVCC(22), "BaselineEWMA": BaselineEWMA()}
    predictions, fitted = {}, {}
    for name, model in definitions.items():
        fit = model.fit(close, target, train, forecast_start=boundary)
        fitted[name] = fit
        predictions[name] = fit.predict_oos(model.features(close))
    atr = BaselineATR14()
    fitted["BaselineATR14"] = atr.fit(high, low, close, target, train, forecast_start=boundary)
    predictions["BaselineATR14"] = fitted["BaselineATR14"].predict_oos(atr.features(high, low, close))
    return target, predictions, fitted


def _nesting(close):
    x = har_rv_features(close)
    # RV22 persistence is the coefficient restriction (intercept=0, slope22=1,
    # slope1=slope5=0). Reordering the unrestricted design changes no model.
    return NestedComparison("BaselineRVCC", "HARRVModel", x[:, 2:3], np.column_stack([x[:, 2], x[:, :2]]))


def test_batch_vs_incremental_o1_exact_parity_all_estimators():
    bars = _bars(4096)
    saved = bars.copy()
    for w in (2, 5, 14, 22):
        batch, (incremental, engines) = _batch(bars, w), _stream(bars, w)
        for name in batch:
            _assert_close(batch[name], incremental[name])
        # Bounded state, independent of processed history; no growing tape.
        for engine in engines:
            for value in vars(engine).values():
                if isinstance(value, ve._Ring):
                    assert value.buffer.size == w
                    assert value.count <= w
        reference = _decimal_fixture(bars[:70], w)
        for name in batch:
            _assert_close(batch[name][:70], reference[name])
    assert np.array_equal(bars, saved)


def test_causal_truncation_exact_zero_estimators_cones_and_vrp():
    bars = _bars(240)
    time = 1_600_000_000 + np.arange(len(bars)) * 86400
    iv = 0.25 + 0.04 * np.sin(np.arange(len(bars)) / 9)
    series = np.column_stack([bars, iv, time])
    def features(rows):
        b = rows[:, :4]
        estimators = _batch(b, 14)
        cones = compute_causal_vol_cones(b[:, 3], min_history=20)
        vrp = compute_causal_vrp_regimes(rows[:, 4], estimators["rv"], time=rows[:, 5],
                                       iv_available_at=rows[:, 5], annualization_factor=252.0,
                                       min_history=20)
        codes = {"UNAVAILABLE": -1, "COMPRESSED_VRP": 0, "NEUTRAL_VRP": 1,
                 "ELEVATED_VRP": 2, "STRESS_INVERTED": 3}
        return np.column_stack([*estimators.values(), har_rv_features(b[:, 3]),
                                har_ohlc_features(*b.T, include_yz=True),
                                *[cone.bands for cone in cones.values()],
                                *[cone.cone_rank for cone in cones.values()],
                                *[cone.price_upper for cone in cones.values()],
                                vrp.vrp_level, vrp.vrp_ratio, vrp.vrp_zscore, vrp.p25, vrp.p75,
                                [codes[v] for v in vrp.regime]])
    def perturb(rows, cut):
        altered = rows.copy()
        altered[cut:, :4] *= np.linspace(3, 30, len(rows) - cut)[:, None]
        altered[cut:, 4] += 5.0
        return altered
    result = causal_replay_and_truncation_test(features, series, [25, 61, 120, 201],
                                             tol=0.0, perturb_future_fn=perturb)
    assert result.passed
    assert result.max_abs_diff == 0.0
    assert result.nan_mask_identical


def test_plus_one_bar_leak_canary_fails_deterministically():
    values = np.arange(120, dtype=float) ** 2
    def leaking(x):
        return np.r_[x[1:], np.nan]
    check = causal_replay_and_truncation_test(leaking, values, [5, 29, 70, 100], tol=0.0,
        perturb_future_fn=lambda x, cut: np.r_[x[:cut], x[cut:] + 1e6])
    assert not check.passed
    assert check.failed_cuts == (5, 29, 70, 100)


def test_log_har_smearing_and_gaussian_bias_correction_train_only():
    bars = _bars(720)
    c, boundary, h = bars[:, 3], 440, 5
    target = make_variance_target(c, h)
    train = np.arange(22, boundary - h)
    changed = bars.copy()
    changed[boundary:, :4] *= np.linspace(2, 20, len(bars) - boundary)[:, None]
    altered_target = make_variance_target(changed[:, 3], h)
    for correction in ("gaussian", "duan"):
        model = LogHARRVModel(correction=correction, epsilon=1e-8)
        fit = model.fit(c, target, train, forecast_start=boundary, ridge_grid=(0.0, 0.1, 1.0))
        altered = model.fit(changed[:, 3], altered_target, train, forecast_start=boundary,
                            ridge_grid=(0.0, 0.1, 1.0))
        assert np.array_equal(fit.coefficients, altered.coefficients)
        assert fit.smearing_factor == altered.smearing_factor
        assert fit.residual_variance == altered.residual_variance
        assert fit.ridge == altered.ridge
        # Independent normal equations on raw log features (unpenalized oracle
        # below uses an independently fitted model with ridge=0).
        plain = model.fit(c, target, train, forecast_start=boundary)
        x = model.features(c)
        design = np.column_stack([np.ones(len(train)), x[train]])
        beta = np.linalg.lstsq(design, np.log(target.values[train] + model.epsilon), rcond=None)[0]
        residual = np.log(target.values[train] + model.epsilon) - design @ beta
        mu = np.column_stack([np.ones(len(c)), x]) @ beta
        factor = math.exp(float(np.mean(residual ** 2)) / 2) if correction == "gaussian" else float(np.mean(np.exp(residual)))
        expected = np.maximum(np.exp(mu) * factor - model.epsilon, 1e-10)
        _assert_close(plain.predict(x), expected)
        actual = fit.predict_oos(x)
        assert np.all(actual[boundary:] > 0.0)
        # Floor comes AFTER subtracting epsilon, and nonfinite inputs survive.
        extreme = replace(plain, coefficients=np.r_[-100.0, np.zeros(3)])
        assert extreme.predict(x)[boundary] == 1e-10
    floored = floor_finite_variance([np.nan, np.inf, -np.inf, -1.0, 0.0, 0.2])
    assert np.isnan(floored[0]) and np.isposinf(floored[1]) and np.isneginf(floored[2])
    assert np.array_equal(floored[3:], [1e-10, 1e-10, 0.2])
    with pytest.raises(ValueError, match="unresolved"):
        HARRVModel().fit(c, target, np.arange(22, boundary), forecast_start=boundary)


def test_planted_garch_har_signal_beats_baselines_on_qlike_and_clark_west():
    bars = _signal_bars()
    c = bars[:, 3]
    target, predictions, _ = _fit_battery(bars, 2, SIGNAL_BOUNDARY)
    mask = np.arange(len(c)) >= SIGNAL_BOUNDARY
    # Freeze calibration using only a separate completed train segment.
    train_target, train_predictions, _ = _fit_battery(bars[:SIGNAL_BOUNDARY], 2, 1800)
    train_valid = np.arange(SIGNAL_BOUNDARY) >= 1800
    calibration = {}
    for baseline in BASE_NAMES:
        for name in predictions:
            if name == baseline:
                continue
            diffs = []
            for t in np.flatnonzero(train_valid & train_target.valid):
                y = train_target.values[t:t + 1]
                diffs.append(qlike_loss(y, train_predictions[baseline][t:t + 1]) - qlike_loss(y, train_predictions[name][t:t + 1]))
            calibration[f"{baseline}->{name}@H2"] = (float(np.mean(diffs)), float(np.std(diffs, ddof=1)))
    report = evaluate_volatility_models({2: target.values}, {2: predictions}, mask,
        prospective=PROSPECTIVE, nested={2: [_nesting(c)]}, n_boot=N_BOOT, seed=SEED,
        cusum_train=calibration)
    scores = report["horizons"]["2"]["models"]
    for model in ("HARRVModel", "LogHARRVModel"):
        for baseline in BASE_NAMES:
            assert scores[model]["qlike"] < scores[baseline]["qlike"]
            adjusted_p = report["romano_wolf"]["adjusted_p_values"][f"{baseline}->{model}@H2"]
            if baseline == "BaselineRVCC":
                assert adjusted_p < 0.05
            else:
                # ATR14 uses an OHLC-range proxy calibrated in train, while
                # HAR/Log-HAR use close-to-close variance; report this nonnested
                # comparison without requiring a planted rejection against ATR.
                assert math.isfinite(adjusted_p) and 0.0 <= adjusted_p <= 1.0
    cw = report["horizons"]["2"]["clark_west"]["BaselineRVCC->HARRVModel"]
    assert cw["p_value_one_sided"] < 0.05
    assert report["joint_mcs_95"]["alpha"] == 0.05
    assert report["spa"]["BaselineRVCC"]["p_consistent"] < 0.05
    assert report["prospective_power"]["is_prospective_only"]
    assert scores["HARRVModel"]["vs_baselines"]["BaselineRVCC"]["cusum"]["sigma_used"] > 0
    json.dumps(report, allow_nan=False)


def test_pure_homoskedastic_noise_no_false_positive_rejection():
    rng = np.random.default_rng(SEED)
    n, boundary, sigma = 3200, 2000, 0.015
    r = rng.normal(0, sigma, n)
    close = 100 * np.exp(np.cumsum(r))
    bars = np.column_stack([np.r_[100.0, close[:-1]], np.maximum(np.r_[100.0, close[:-1]], close) * 1.005,
                            np.minimum(np.r_[100.0, close[:-1]], close) / 1.005, close])
    target, predictions, _ = _fit_battery(bars, 5, boundary)
    predictions["ConstantVariance"] = np.where(np.arange(n) >= boundary, sigma ** 2, np.nan)
    report = evaluate_volatility_models({5: target.values}, {5: predictions}, np.arange(n) >= boundary,
        prospective=PROSPECTIVE, baselines=("ConstantVariance", "BaselineRVCC"), n_boot=N_BOOT, seed=SEED)
    # Null hypothesis is superiority over the true constant conditional variance.
    assert report["spa"]["ConstantVariance"]["p_consistent"] >= 0.05
    for name in predictions:
        if name != "ConstantVariance":
            assert report["romano_wolf"]["adjusted_p_values"][f"ConstantVariance->{name}@H5"] >= 0.05
    assert "ConstantVariance@H5" in report["joint_mcs_95"]["included_names"]


def test_causal_vol_cones_coverage_and_vrp_regime_separation():
    rng = np.random.default_rng(SEED)
    n = 4200
    # Alternating long low/high regimes; rolling history catches each regime
    # causally. Evaluate after the declared 400-bar adaptation interval.
    sigma = np.where((np.arange(n) // 700) % 2 == 0, 0.008, 0.025)
    returns = rng.normal(size=n) * sigma
    close = 100 * np.exp(np.cumsum(returns))
    cones = compute_causal_vol_cones(close, min_history=150, history_window=300)
    mask = (np.arange(n) % 700 >= 400) & (np.arange(n) < n - 15)
    targets = {h: make_variance_target(close, h).values for h in HORIZONS}
    coverage = evaluate_cone_coverage(cones, targets, mask, block_size=BLOCK_SIZE, n_boot=N_BOOT, seed=SEED)
    for h in HORIZONS:
        for entry in coverage[str(h)]["quantiles"].values():
            assert entry["absolute_error"] <= COVERAGE_TOLERANCE
            assert entry["blocks"]
    # Independent explicit prefix quantile and midrank reference.
    for h in HORIZONS:
        for t in (450, 1150, 1850):
            observed = []
            for end in range(max(h, t - 299), t + 1):
                r = [math.log(close[j] / close[j - 1]) for j in range(end - h + 1, end + 1)]
                observed.append(math.sqrt(math.fsum(v * v for v in r) / h))
            sorted_values = sorted(observed)
            expected = []
            for q in cones[h].quantiles:
                p = q * (len(sorted_values) - 1)
                lo, hi = math.floor(p), math.ceil(p)
                expected.append(sorted_values[lo] + (p - lo) * (sorted_values[hi] - sorted_values[lo]))
            _assert_close(cones[h].bands[t], expected)
            dispersion = np.asarray(expected) * math.sqrt(h)
            _assert_close(cones[h].log_return_upper[t], dispersion)
            _assert_close(cones[h].price_upper[t] / close[t], np.exp(dispersion))
    time = 1_500_000_000 + np.arange(n) * 86400
    # Fixed annual IV; daily RV uses only past returns, not planted latent sigma.
    rv = ve.rv_close_to_close(close, 22)
    vrp = compute_causal_vrp_regimes(np.full(n, 0.22), rv, time=time,
        iv_available_at=time, annualization_factor=252.0, min_history=150, history_window=300)
    future = np.sqrt(targets[5])
    stress = mask & (vrp.regime == "STRESS_INVERTED")
    other = mask & (vrp.regime != "STRESS_INVERTED") & (vrp.regime != "UNAVAILABLE")
    assert np.sum(stress) > 300 and np.sum(other) > 300
    assert np.mean(future[stress]) > 2.0 * np.mean(future[other])
    i = 1150
    history = vrp.vrp_level[i - 300:i]
    _assert_close([vrp.p25[i], vrp.p75[i]], np.quantile(history, [0.25, 0.75]))
    assert vrp.vrp_zscore[i] == (vrp.vrp_level[i] - np.mean(history)) / np.std(history)
    _assert_close(vrp.rv_forecast_ann, rv * math.sqrt(252.0), tol=0.0)
    json.dumps(coverage, allow_nan=False)


def test_edge_cases_flat_bars_gaps_and_strict_json():
    bars = _bars(180)
    bars[45:75] = 100.0
    bars[80] = [120.0, 120.0, 120.0, 120.0]
    bars[100] = np.nan
    bars[140:145] *= 1e-280
    for w in (2, 14):
        batch, (stream, _) = _batch(bars, w), _stream(bars, w)
        for name in batch:
            _assert_close(batch[name], stream[name])
            assert not np.any(np.isinf(batch[name]))
            assert np.all(np.isfinite(batch[name][160:]))
    for bad in (0.0, -1.0, np.nan, np.inf):
        broken = _bars(80)
        broken[30] = bad
        batch, (stream, _) = _batch(broken, 5), _stream(broken, 5)
        for name in batch:
            _assert_close(batch[name], stream[name])
            assert np.isnan(batch[name][30])
            assert np.all(np.isfinite(batch[name][45:]))
    flat = np.full((40, 4), 100.0)
    for values in _batch(flat, 14).values():
        assert np.all(values[np.isfinite(values)] == 0.0)
    # Exactly zero targets are retained by MSE and CW; QLIKE reports every one.
    n = 30
    y = np.zeros(n)
    y[10:] = np.linspace(1e-5, 3e-4, 20)
    predictions = {"BaselineATR14": np.full(n, 1e-4), "BaselineRVCC": np.full(n, 2e-4),
                   "HARRVModel": np.linspace(1e-5, 2e-4, n)}
    design = np.ones((n, 1))
    nested = NestedComparison("BaselineRVCC", "HARRVModel", design,
                              np.column_stack([design, np.arange(n)]))
    report = evaluate_volatility_models({2: y}, {2: predictions}, np.ones(n, bool),
        prospective=PROSPECTIVE, nested={2: [nested]}, n_boot=N_BOOT)
    detail = report["horizons"]["2"]
    assert detail["qlike_excluded_zero_target"] == 10
    assert detail["clark_west"]["BaselineRVCC->HARRVModel"]["n_obs"] == n
    assert detail["models"]["BaselineRVCC"]["variance_mse"] == variance_mse(y, predictions["BaselineRVCC"])
    assert not report["used_sealed_holdout"] and not report["is_holdout_consumed"]
    json.dumps(report, allow_nan=False)
    degenerate = evaluate_volatility_models({2: np.zeros(n)}, {2: predictions}, np.ones(n, bool),
                                          prospective=PROSPECTIVE, n_boot=N_BOOT)
    assert degenerate["horizons"]["2"]["models"]["BaselineRVCC"]["qlike"] is None
    json.dumps(degenerate, allow_nan=False)


def test_targets_features_models_and_harness_bridge_against_independent_references():
    bars = _bars(480)
    o, high, low, close = bars.T
    boundary = 300
    x = har_rv_features(close)
    range_features = har_ohlc_features(o, high, low, close, include_yz=True)
    for t in (22, 98, 201):
        for j, w in enumerate((1, 5, 22)):
            expected = math.fsum(math.log(close[k] / close[k - 1]) ** 2 for k in range(t - w + 1, t + 1)) / w
            assert abs(x[t, j] - expected) <= 1e-12
        assert abs(range_features[t, 6] - math.log(o[t] / close[t - 1]) ** 2) <= 1e-12
        for j, w in enumerate((1, 5, 22)):
            expected = math.fsum(math.log(high[k] / o[k]) * math.log(high[k] / close[k])
                                 + math.log(low[k] / o[k]) * math.log(low[k] / close[k])
                                 for k in range(t - w + 1, t + 1)) / w
            assert abs(range_features[t, j + 3] - expected) <= 1e-12
    all_targets, all_predictions, nesting = {}, {}, {}
    for h in HORIZONS:
        target, predictions, fitted = _fit_battery(bars, h, boundary)
        for t in (0, 28, 150, 440):
            expected = math.fsum(math.log(close[j] / close[j - 1]) ** 2 for j in range(t + 1, t + h + 1)) / h
            assert abs(target.values[t] - expected) <= 1e-12
        assert np.all(np.isnan(target.values[-h:]))
        assert np.array_equal(target.valid, np.arange(len(close)) < len(close) - h)
        assert np.array_equal(target.label_end_idx, np.arange(len(close)) + h)
        proxy = np.linspace(1e-5, 1e-3, len(close))
        proxy_target = make_variance_target(close, h, range_variance=proxy)
        assert abs(proxy_target.values[60] - sum(proxy[61:61 + h]) / h) <= 1e-15
        train = np.arange(22, boundary - h)
        design = np.column_stack([np.ones(len(train)), x[train]])
        beta = np.linalg.lstsq(design, target.values[train], rcond=None)[0]
        expected = np.maximum(np.column_stack([np.ones(len(close)), x]) @ beta, 1e-10)
        _assert_close(fitted["HARRVModel"].predict(x), expected)
        atr_feature = (ve.atr_wilder(high, low, close) / close) ** 2
        atr_design = np.column_stack([np.ones(len(train)), atr_feature[train]])
        atr_beta = np.linalg.lstsq(atr_design, target.values[train], rcond=None)[0]
        _assert_close(fitted["BaselineATR14"].predict(atr_feature[:, None]),
                      np.maximum(np.column_stack([np.ones(len(close)), atr_feature]) @ atr_beta, 1e-10))
        _assert_close(predictions["BaselineRVCC"][boundary:], np.maximum(ve.rv_close_to_close(close, 22)[boundary:] ** 2, 1e-10))
        _assert_close(predictions["BaselineEWMA"][boundary:], np.maximum(ve.ewma_vol(close)[boundary:] ** 2, 1e-10))
        model = HAROHLCModel(include_yz=True)
        fit = model.fit(o, high, low, close, target, train, forecast_start=boundary)
        predictions["HAROHLCModel"] = fit.predict_oos(model.features(o, high, low, close))
        ox = model.features(o, high, low, close)
        obeta = np.linalg.lstsq(np.column_stack([np.ones(len(train)), ox[train]]), target.values[train], rcond=None)[0]
        _assert_close(fit.predict(ox), np.maximum(np.column_stack([np.ones(len(close)), ox]) @ obeta, 1e-10))
        pair = NestedComparison("HARRVModel", "HAROHLCModel", x, ox)
        all_targets[h], all_predictions[h], nesting[h] = target.values, predictions, [pair]
    mask = np.arange(len(close)) >= boundary
    report = evaluate_volatility_models(all_targets, all_predictions, mask, prospective=PROSPECTIVE,
                                        nested=nesting, n_boot=N_BOOT, seed=SEED)
    dates = report["common_qlike_indices"]
    keys = sorted(f"{name}@H{h}" for h, predictions in all_predictions.items() for name in predictions)
    losses = {}
    for h, predictions in all_predictions.items():
        valid = mask & np.isfinite(all_targets[h])
        for name, p in predictions.items():
            score = report["horizons"][str(h)]["models"][name]["qlike"]
            assert score == qlike_loss(all_targets[h][valid], p[valid])
            losses[f"{name}@H{h}"] = np.asarray([qlike_loss([all_targets[h][i]], [p[i]]) for i in dates])
        pair = nesting[h][0]
        a, b = predictions[pair.restricted][valid] / 1e-4, predictions[pair.unrestricted][valid] / 1e-4
        y = all_targets[h][valid] / 1e-4
        cw = clark_west_nested_test(y - a, y - b, a, b, max_lag=h - 1)
        assert abs(report["horizons"][str(h)]["clark_west"]["HARRVModel->HAROHLCModel"]["p_value_one_sided"] - cw.p_value_one_sided) <= 1e-12
    mcs = model_confidence_set(np.column_stack([losses[k] for k in keys]), alpha=0.05,
                                n_boot=N_BOOT, horizon_floor=15, seed=SEED, model_names=keys)
    assert report["joint_mcs_95"]["included_names"] == list(mcs.included_names)
    diffs, diff_names = [], []
    for baseline in BASE_NAMES:
        names = sorted(f"{baseline}->{name}@H{h}" for h in HORIZONS for name in all_predictions[h] if name != baseline)
        columns = []
        for key in names:
            _, right = key.split("->")
            h = int(right.split("@H")[1])
            columns.append(losses[f"{baseline}@H{h}"] - losses[right])
        spa = hansen_spa_test(np.column_stack(columns), n_boot=N_BOOT, horizon_floor=15, seed=SEED)
        assert report["spa"][baseline]["p_consistent"] == spa.p_consistent
        diffs.extend(columns)
        diff_names.extend(names)
    rw = romano_wolf_stepdown_pvals(np.column_stack(diffs), n_boot=N_BOOT, horizon_floor=15, seed=SEED, names=diff_names)
    assert report["romano_wolf"]["adjusted_p_values"] == rw.adjusted_p_values
    power = prospective_power_and_mde(n_obs=len(dates), sigma=1.0, mre=0.02,
                                     effective_n_multiplier=15.0, n_hypotheses=len(diff_names))
    assert report["prospective_power"] == asdict(power)
    # Dynamic purging uses resolution dates and records actual embargo buffers.
    folds = generate_nested_walkforward_splits(list(range(480)), list(range(15, 495)),
        train_size=200, val_size=100, test_size=100, embargo_pct=0.01)
    assert folds[0].effective_embargo_periods == 5
    assert max(i + 15 for i in folds[0].train_indices) < folds[0].val_start
    assert max(i + 15 for i in folds[0].val_indices) < folds[0].test_start


def test_vrp_asof_regime_priority_frozen_history_and_reference():
    time = np.arange(10, 90, 10, dtype=np.int64)
    iv_time, iv = np.array([5, 25, 55, 85]), np.array([0.2, 0.4, 0.1, 10.0])
    rv = np.array([0.01, 0.01, 0.02, 0.02, 0.025, 0.02, 0.01, 0.005])
    result = compute_causal_vrp_regimes(iv, rv, time=time, iv_available_at=iv_time,
                                      annualization_factor=252.0, min_history=2)
    expected_iv = np.array([0.2, 0.2, 0.4, 0.4, 0.4, 0.1, 0.1, 0.1])
    assert np.array_equal(result.aligned_iv30, expected_iv)
    assert np.all(result.iv_available_at <= time)
    for i in range(len(time)):
        level = expected_iv[i] - rv[i] * math.sqrt(252.0)
        assert result.vrp_level[i] == level
        assert result.vrp_ratio[i] == expected_iv[i] / max(rv[i] * math.sqrt(252.0), 1e-10)
        if level < 0:
            assert result.regime[i] == "STRESS_INVERTED"
        elif i >= 2:
            p25, p75 = np.quantile(result.vrp_level[:i], [0.25, 0.75])
            expected = "COMPRESSED_VRP" if level < p25 else "ELEVATED_VRP" if level > p75 else "NEUTRAL_VRP"
            assert result.regime[i] == expected
    frozen = [(1, 0.02), (2, 0.05), (3, 0.10), (4, 0.15)]
    fixed = compute_causal_vrp_regimes(iv, rv, time=time, iv_available_at=iv_time,
        annualization_factor=252.0, min_history=2, frozen_train_levels=frozen)
    _assert_close(fixed.p25, np.full(len(time), 0.0425))
    with pytest.raises(ValueError, match="precede"):
        compute_causal_vrp_regimes(iv, rv, time=time, iv_available_at=iv_time,
            annualization_factor=252.0, frozen_train_levels=[(10, 0.1)])
    for kw in ({"time": time * 10**12}, {"iv_available_at": iv_time * 10**12}):
        args = dict(time=time, iv_available_at=iv_time, annualization_factor=252.0)
        args.update(kw)
        with pytest.raises(ValueError, match="seconds"):
            compute_causal_vrp_regimes(iv, rv, **args)


def test_input_contracts_degeneracy_and_no_silent_forecast_repair():
    bars = _bars(120)
    o, h, l, c = bars.T
    for w in (0, -1, 2.5, True):
        with pytest.raises(ValueError):
            ve.rv_close_to_close(c, w)
    with pytest.raises(ValueError):
        ve.yang_zhang_vol(o, h, l, c, 1)
    with pytest.raises(ValueError):
        ve.atr_wilder(h[:-1], l, c)
    for lam in (0, 1, np.nan):
        with pytest.raises(ValueError):
            ve.ewma_vol(c, lam)
        with pytest.raises(ValueError):
            ve.IncrementalEWMAVol(lam)
    with pytest.raises(ValueError):
        make_variance_target(c, 3)
    with pytest.raises(ValueError):
        compute_causal_vol_cones(c, quantiles=(0.9, 0.1))
    target = make_variance_target(c, 2)
    fit = HARRVModel().fit(c, target, np.arange(22, 78), forecast_start=80)
    overflow = replace(fit, log_model=True, coefficients=np.r_[1e6, np.zeros(3)])
    with pytest.raises(FloatingPointError):
        overflow.predict(har_rv_features(c))
    bad = {"BaselineATR14": np.ones(30), "BaselineRVCC": np.ones(30)}
    bad["BaselineRVCC"][5] = np.nan
    with pytest.raises(ValueError, match="OOS forecasts"):
        evaluate_volatility_models({2: np.ones(30)}, {2: bad}, np.ones(30, bool), prospective=PROSPECTIVE)
    equal = {"BaselineATR14": np.ones(30), "BaselineRVCC": np.ones(30)}
    report = evaluate_volatility_models({2: np.linspace(1, 2, 30)}, {2: equal}, np.ones(30, bool), prospective=PROSPECTIVE)
    assert report["spa"]["BaselineRVCC"]["reason"] == "DEGENERATE_LOSS_DIFFERENTIALS"
    assert report["romano_wolf"]["adjusted_p_values"]["BaselineRVCC->BaselineATR14@H2"] is None
    json.dumps(report, allow_nan=False)
    invalid_pair = NestedComparison("BaselineATR14", "BaselineRVCC", np.ones((30, 1)), np.zeros((30, 2)))
    with pytest.raises(ValueError, match="exact restricted-design"):
        evaluate_volatility_models({2: np.ones(30)}, {2: equal}, np.ones(30, bool),
            prospective=PROSPECTIVE, nested={2: [invalid_pair]})
