"""Freeze approved Bundle-Shot fits and regenerate the independent stdlib parity oracle."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import NormalDist
import subprocess

ROOT = Path(__file__).resolve().parents[1]
PROMOTION = ROOT / "promotions/v2_2_bundle_shot"
FIXTURE = ROOT / "fixtures/v2_2_promoted_ts_reference.json"
BASE = "46e66d2dabccfa7ed3f880ede7a4babdaaeb443f"
MANIFEST_SHA = "95233df6b0050708e60b6e2c168c394c8ca5fb35277a9cf980a6955ed3479b64"
REPORT_SHA = "f75fe7a34e8146f5761c501d70497d0b13ee0c6bac11db48fb79c1aff9b6a43d"
REPORT_BYTES_SHA = "ca73712eed7278fd544133ab91c9b96a67b31caaae00f9d1e8772f392e689521"
NAMES = (
    "log_rv_total", "log_rv_mean_5", "log_rv_mean_22", "rs_imbalance",
    "rs_imbalance_5", "overnight_share", "overnight_share_5", "negative_close_return_scaled",
    "negative_close_return_5_scaled", "log_iv_xern_20d_daily", "asinh_contango",
    "asinh_r_slp_30", "asinh_skewing",
)
CENTER = (0, 1, 2, 9)
QUANTILES = (.05, .10, .25, .50, .75, .90, .95)
ALPHAS = (.05, .10)
NAN = math.nan


def frozen_blobs():
    paths = ("manifests/v2_2_bundle_shot_prereg.yaml", "reports/v2_2_bundle_shot_report.json")
    blobs = tuple(subprocess.check_output(
        ["git", "show", f"{BASE}:research/volatility_vrp/{path}"], cwd=ROOT,
    ) for path in paths)
    if any(b"\r" in raw or sha256(raw).hexdigest() != expected
           for raw, expected in zip(blobs, (MANIFEST_SHA, REPORT_BYTES_SHA), strict=True)):
        raise ValueError("Frozen Git blob SHA-256 or LF mismatch")
    return blobs


def finite(value):
    return value is not None and math.isfinite(value)


def strict(value):
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {key: strict(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [strict(item) for item in value]
    return value


def positive(value):
    return finite(value) and value > 0


def fit_snapshot(qlike, bundle, data, matrix, horizon, boundary, spec):
    levels = bundle._levels(data.variance, boundary)
    y, ends = data.y[horizon][:boundary], data.label_end[horizon][:boundary]
    mask = bundle.purged_train(y, ends, boundary)
    indices, x, train = bundle.p3._pool_train(matrix[:boundary], y, mask, levels,
                                              range(len(data.symbols)), CENTER)
    fit = qlike(x, train, ridge_lambda=spec["ridge_primary"])
    if fit.reason is not None or not indices:
        raise RuntimeError(f"Ineligible frozen fit, horizon={horizon}: {fit.reason}")
    return fit, indices, levels, len(train), data.dates[int(ends[mask].max())]


def calibrate(exploratory, sealed):
    """Explicit post-promotion extraction only. The default oracle never opens catalogs."""
    from datetime import date
    from unittest.mock import patch

    import duckdb
    import numpy as np
    import yaml
    from validation_harness import compute_report_sha256
    from volatility_vrp.v2_2 import bundle_shot_holdout as bundle

    manifest, report = frozen_blobs()
    spec, closed = yaml.safe_load(manifest), json.loads(report)
    if (closed.pop("report_sha256") != REPORT_SHA or compute_report_sha256(closed) != REPORT_SHA
            or not all(str(verdict).startswith("PROMOTE_") for verdict in closed["verdicts"].values())
            or spec["ridge_primary"] != .01 or tuple(spec["backbone_design"]["centered_columns"]) != CENTER):
        raise ValueError("Frozen promotion gate mismatch")
    expected = (
        ("intraday_flow/pit_intraday_flow_catalog.duckdb", "45ba01aaa557cd106985c8ba5f6cfa030202060134ed75c03f0a591632099067"),
        ("pit_catalog.duckdb", "edae5830bd1f7ccdf4fda193f590faeb04146d5b6efe1ebb55240aa3b8f5ed2a"),
        ("pit_intraday_flow_catalog.duckdb", "c92a97e55a63260d7898aae03be3d1d674bc9c957d7115e0e819ab4ad4f57ba7"),
        ("pit_catalog.duckdb", "563716c3fd3d210a446b1a4e8c98694d9268a56e91d0237b49f287c0e14a18fb"),
    )
    def catalog(root, item):
        name, digest = item
        path = root / name
        with path.open("rb") as stream:
            if sha256_stream(stream) != digest:
                raise ValueError(f"Unapproved catalog hash: {name}")
        return path
    pre_paths = tuple(catalog(exploratory, item) for item in expected[:2])
    prod_paths = tuple(catalog(sealed, item) for item in expected[2:])
    universe = bundle.intraday.load_universes()
    symbols = universe["US_FULL"]

    def panel(paths, through):
        observations = {}
        with duckdb.connect(str(paths[0]), read_only=True, config=bundle.CATALOG_CONFIG) as con:
            bars_schema = bundle.intraday._schema(con, "rth_5m")
            rv_schema = bundle.intraday._schema(con, "daily_rv_intraday")
            for symbol in symbols:
                bars = bundle._read_intraday(con, "rth_5m", bars_schema, through, symbol)
                rv = bundle._read_intraday(con, "daily_rv_intraday", rv_schema, through, symbol)
                observations[symbol] = bundle._observations(bars, rv)
        with duckdb.connect(str(paths[1]), read_only=True, config=bundle.CATALOG_CONFIG) as con:
            snapshots = bundle.orats.OratsSnapshots(
                bundle._read_orats(con, "orats_cores", bundle.orats.CoreSnapshot, through, bundle._close(through), symbols),
                bundle._read_orats(con, "orats_summaries", bundle.orats.SummarySnapshot, through, bundle._close(through), symbols),
                {},
            )
        built = bundle.build_panel(observations, snapshots, through, spec["admission_primary"])
        design = np.stack([bundle.pilot.design_refined_features(
            {model: built.features[model][:, j] for model in (bundle.CC, bundle.HEXP)},
            built.dates, snapshots, ticker,
        )[bundle.CC_CLEAN] for j, ticker in enumerate(built.symbols)], axis=1)
        return built, snapshots, design

    pre_through, prod_through = date(2026, 5, 27), date(2026, 11, 24)
    pre, _, x_pre = panel(pre_paths, pre_through)
    prod, orats, x_prod = panel(prod_paths, prod_through)
    first = prod.dates.index(bundle.SEALED_HOLDOUT_START)
    stop = first + spec["refit_cadence_sessions"]
    assert first == len(pre.dates) and prod.dates[:first] == pre.dates
    eval_start = prod.dates.index(bundle.EVAL_START)
    out = {"snapshots": {}, "real": [], "calibration_audit": []}
    for key, through, data, matrix in (
        ("V22_PRE_HOLDOUT_2026_05_28", pre_through, pre, x_pre),
        ("V22_PRODUCTION_2026_11_24", prod_through, prod, x_prod),
    ):
        out["snapshots"][key] = {}
        for horizon in (2, 5):
            fit, eligible, levels, rows, last = fit_snapshot(
                bundle.fit_qlike_exp_ridge, bundle, data, matrix, horizon, len(data.dates), spec,
            )
            assert fit.beta.shape == (14,) and last <= through
            assert np.isfinite(np.r_[fit.beta, fit.feature_mean, fit.feature_std]).all()
            out["snapshots"][key][str(horizon)] = {
                "modelVersion": "v2-2/Pool_C_C_ORATS_FULL_CLEAN",
                "horizon": horizon, "calibratedThroughDate": through.isoformat(),
                "calibratedThroughUtcSec": bundle._close(through), "manifestSha256": MANIFEST_SHA,
                "reportSha256": REPORT_SHA, "centeredCols": CENTER, "featureNames": NAMES,
                "featureMean": fit.feature_mean.tolist(), "featureStd": fit.feature_std.tolist(), "beta": fit.beta.tolist(),
            }
            out["calibration_audit"].append([key, horizon, rows, len(eligible), last.isoformat()])
            if data is not pre:
                continue
            # Isolate the original walk-forward's first block. No scores or registry operations.
            with patch.object(bundle, "refit_blocks", return_value=iter([(first, stop)])):
                original, _ = bundle.walk_forward(prod, orats, {"US_FULL": symbols, "ADR_DUAL": ()}, horizon, spec)
            original = original[bundle.CC_CLEAN][first-eval_start:stop-eval_start]
            projected = np.full(original.shape, np.nan)
            projected[:, eligible] = bundle.p3.predict_orats_block(
                fit, x_prod[first:stop, eligible], levels[eligible], CENTER,
            )
            if not np.array_equal(projected.view(np.uint64), original.view(np.uint64)):
                raise ValueError(f"First-block Python forecast is not bit-exact, H={horizon}")
            print(f"PASS: Python first block bit-exact, H={horizon}, {stop-first} sessions × {len(symbols)} symbols")
            for j in eligible:
                ticker = symbols[j]
                core = orats.cores.get((ticker, prod.dates[first]))
                summary = orats.summaries.get((ticker, prod.dates[first]))
                out["real"].append({
                    "symbol": ticker, "pool": "US_FULL", "date": prod.dates[first].isoformat(),
                    "horizon": horizon, "intraday": x_prod[first, j, :9].tolist(),
                    "orats": {"orIvXern20dDec": core.or_iv_xern_20d_dec if core else None,
                              "contango": summary.contango if summary else None,
                              "rSlp30": summary.r_slp_30 if summary else None,
                              "skewing": summary.skewing if summary else None},
                    "level": float(levels[j]), "pythonFeatures": x_prod[first, j].tolist(),
                    "pythonDaily": float(original[0, j]),
                })
    return strict(out)


def sha256_stream(stream):
    from hashlib import file_digest
    return file_digest(stream, "sha256").hexdigest()


def numeric(value):
    if isinstance(value, str):
        return {"NaN": NAN, "+Infinity": math.inf, "-Infinity": -math.inf}[value]
    return NAN if value is None else value


def iv(x):
    return x if 0 < x <= 10**6 else NAN


def summary(x):
    return x if -10**6 <= x <= 10**6 else NAN


def features(intraday, orats):
    x = [numeric(value) for value in intraday]
    q = iv(numeric(orats["orIvXern20dDec"]))
    return [*x, 2 * math.log(q) - math.log(252) if positive(q) else NAN,
            *(math.asinh(summary(numeric(orats[key]))) for key in ("contango", "rSlp30", "skewing"))]


def divide(numerator, denominator):
    return numerator / denominator if positive(denominator) else NAN


def intraday_features(series):
    if not series:
        return [NAN] * 9

    def get(day, name):
        x = numeric(day.get(name))
        return x if name != "rv5mTotal" or positive(x) else NAN

    def rolling(name, width):
        values = [get(day, name) for day in series[-width:]]
        return math.fsum(values) if len(values) == width and all(map(math.isfinite, values)) else NAN

    current = series[-1]
    close = get(current, "closeReturn")
    d = get(current, "rv5mTotal")
    r = rolling("rv5mTotal", 5)
    log_variance = [math.log(n) if positive(n) else NAN for n in (d, r / 5, rolling("rv5mTotal", 22) / 22)]
    return [*log_variance,
            divide(get(current, "rsMinus") - get(current, "rsPlus"), get(current, "rv5mIntraday")),
            divide(rolling("rsMinus", 5) - rolling("rsPlus", 5), rolling("rv5mIntraday", 5)),
            divide(get(current, "rOvernightSq"), d), divide(rolling("rOvernightSq", 5), r),
            divide(min(close, 0) if finite(close) else NAN, math.sqrt(d)),
            divide(min(rolling("closeReturn", 5), 0), math.sqrt(r))]


def level(values, minimum):
    logs = [math.log(x) for x in map(numeric, values) if positive(x)]
    return math.fsum(logs) / len(logs) if len(logs) >= minimum else NAN


def variance_prediction(features13, normalizer, snapshot):
    x = [numeric(y) for y in features13]
    coeff = [numeric(y) for y in snapshot["beta"]]
    means = [numeric(y) for y in snapshot["featureMean"]]
    stds = [numeric(y) for y in snapshot["featureStd"]]
    normalizer = numeric(normalizer)
    keys = ("dailyVarianceForecast", "horizonVarianceForecast", "horizonSigma", "annualizedVol")
    if (len(x) != 13 or not all(map(finite, [normalizer, *x, *coeff, *means, *stds]))
            or min(stds) < 0):
        return dict.fromkeys(keys, NAN)
    contributions = [coeff[0]]
    for i, (value, mean, std, beta) in enumerate(zip(x, means, stds, coeff[1:], strict=True)):
        if i in snapshot["centeredCols"]:
            value -= normalizer
        if not finite(value):
            return dict.fromkeys(keys, NAN)
        if not std:
            continue
        delta = value - mean
        z = delta / std if finite(delta) else value / std - mean / std
        contributions.append(beta * z)
    try:
        normalized = math.exp(math.fsum(contributions))
        daily = normalized * math.exp(normalizer)
    except (OverflowError, ValueError):
        return dict.fromkeys(keys, NAN)
    if not positive(normalized) or not positive(daily):
        return dict.fromkeys(keys, NAN)
    horizon_var = snapshot["horizon"] * daily
    year_var = 252 * daily
    return dict(zip(keys, (daily, horizon_var if positive(horizon_var) else NAN,
                          math.sqrt(horizon_var) if positive(horizon_var) else NAN,
                          math.sqrt(year_var) if positive(year_var) else NAN), strict=True))


def cone(spot, sigma, probabilities, alphas):
    spot, sigma = map(numeric, (spot, sigma))
    normal = NormalDist(sigma=sigma) if positive(spot) and positive(sigma) else None
    returns, prices, var, es = [], [], [], []
    for p in probabilities:
        returns.append(normal.inv_cdf(p) if normal else NAN)
        try:
            price = spot * math.exp(returns[-1])
        except OverflowError:
            price = NAN
        prices.append(price if positive(price) else NAN)
    for alpha in alphas:
        quantile = NormalDist().inv_cdf(alpha)
        var.append(normal.inv_cdf(alpha) if normal else NAN)
        es.append(-sigma * NormalDist().pdf(quantile) / alpha if normal else NAN)
    return {"quantiles": probabilities, "esAlphas": alphas, "logReturnQuantiles": returns,
            "priceLevels": prices, "varLeft": var, "esLeft": es, "varRightReflected": var, "esRightReflected": es}


def bgk(spot, barrier, sigma, steps):
    spot, barrier, sigma, steps = map(numeric, (spot, barrier, sigma, steps))
    if not all(map(positive, (spot, barrier, sigma))) or not finite(steps) or steps < 1 or spot == barrier:
        return NAN
    relative = barrier / spot
    if not positive(relative) or relative == 1:
        return NAN
    boundary = abs(math.log(relative)) / sigma + .5825971579390107 / math.sqrt(steps)
    return math.erfc(boundary / math.sqrt(2))


def r7(history, fraction):
    values = sorted(history)
    index, weight = divmod((len(values) - 1) * fraction, 1.)
    return math.fsum(((1 - weight) * values[int(index)], weight * values[math.ceil(index + weight)]))


def regimes(premiums, contango, minimum):
    premiums = list(map(numeric, premiums))
    output = {key: [] for key in ("p25", "p75", "zscore", "regime", "historyCount")}
    for i, current in enumerate(premiums):
        past = [value for value in premiums[:i] if finite(value)]
        q1, q3, score, state = NAN, NAN, NAN, "UNAVAILABLE"
        slope = summary(numeric(contango[i]))
        if len(past) >= minimum:
            q1, q3 = (r7(past, quantile) for quantile in (.25, .75))
            if finite(current) and min(past) != max(past):
                scale = math.ldexp(1., math.frexp(max(map(abs, past)))[1] - 1)
                scaled = [value / scale for value in past]
                mean = math.fsum(scaled) / len(scaled)
                stdev = math.sqrt(math.fsum((value - mean)**2 for value in scaled) / len(scaled))
                normalized = current / scale
                if positive(stdev):
                    score = ((normalized - mean) / stdev if finite(normalized)
                             else current / (scale * stdev) - mean / stdev)
            if finite(current) and finite(slope):
                if max(current, slope) < 0:
                    state = "STRESS_INVERTED"
                elif current < q1:
                    state = "COMPRESSED_VRP"
                elif current > q3:
                    state = "ELEVATED_VRP"
                else:
                    state = "NEUTRAL_VRP"
        for key, entry in zip(output, (q1, q3, score, state, len(past)), strict=True):
            output[key].append(entry)
    return output


def dto(forecast_value, spot, sigma, touch, as_of_utc, snapshot):
    assert snapshot["calibratedThroughUtcSec"] <= as_of_utc
    projected = cone(spot, sigma, QUANTILES, ALPHAS)
    prices = projected["priceLevels"]
    return {
        "value": numeric(forecast_value), "uncertainty_band": (prices[0], prices[-1]) if all(
            finite(x) for x in (prices[0], prices[-1])) else None,
        "gauss_quantiles": [{"probability": q, "log_return": r, "price": p}
                            for q, r, p in zip(QUANTILES, projected["logReturnQuantiles"], prices, strict=True)],
        "bgk_zero_eod_p_touch": numeric(touch), "regime_label": "NEUTRAL_VRP",
        "as_of_utc": as_of_utc, "pit_lag_policy": "NEXT_SESSION_OPEN_T_LAG1",
        "staleness_flag": False, "sample_quality_badge": "PIT_ELIGIBLE", "model_version": snapshot["modelVersion"],
        "governance": {"stage": "PROMOTED_SEALED_HOLDOUT", "manifestSha256": snapshot["manifestSha256"],
                       "reportSha256": snapshot["reportSha256"]},
    }


def render(seed):
    cases = []
    def add(kind, inputs, expected):
        def canonical_zero(value):
            if isinstance(value, (list, tuple)):
                return [canonical_zero(item) for item in value]
            if isinstance(value, dict):
                return {key: canonical_zero(item) for key, item in value.items()}
            return 0.0 if isinstance(value, float) and value == 0 else value

        cases.append({"kind": kind, "inputs": inputs, "expected": canonical_zero(expected)})

    invalid = ("NaN", "+Infinity", "-Infinity")
    for val in (*invalid, 0, -1., 1e-12, .24, 1e6, -1e6, 1000000.00001, 3.4028234663852886e40):
        add("sanitize", [val], [iv(numeric(val)), summary(numeric(val))])
    for val in (5e-324, 1e-320, 1e-310, 1e-300, 1e-80, 1e-20, 1e-8, .001, .02425, .05, .1, .25, .5, .75, .9, .95, .999, 1-1e-12):
        add("ndtri", [val], NormalDist().inv_cdf(val))
    for x in (-30, -7, -4.001, -4, -.46875, 0., .46875, .46876, .9, 4., 4.001, 12, 25, 26.542, 26.543, 27, 30):
        add("erfc", [x], math.erfc(x))
    for h in (2, 5):
        for spot, barrier, sigma in ((100, 104, .04), (100, 96, .04), (100, 100, .04),
                                      (100, 0, .04), (0, 100, .04), (100, 104, 0), (100, 104, "+Infinity"),
                                      (100, 104, .0005)):
            add("bgk", [spot, barrier, sigma, h], bgk(spot, barrier, sigma, h))
    for steps in (0, "+Infinity", 1.5):
        add("bgk", [100, 110, .2, steps], bgk(100, 110, .2, steps))
    for spot, sigma in ((100, .05), (438.5, .011), (0, .011), (-10., .11), (100, "NaN"), (100, 0), (100, "+Infinity")):
        add("cone", [spot, sigma, QUANTILES, ALPHAS], cone(spot, sigma, QUANTILES, ALPHAS))
    for sample in ([], [.001]*21, [.001]*22, [.001]*20 + [.0001,.0002,0.,"+Infinity","NaN"]):
        add("level", [sample, 22], level(sample, 22))
    base = [{"rv5mIntraday": .001*(1+i/50), "bv5m": .0009, "rOvernightSq": .0002, "jump5m": .0001,
             "rv5mTotal": .001*(1+i/50)+.0002, "closeReturn": (-1)**i*(i+1)/1000,
             "rsPlus": .0004, "rsMinus": .0006} for i in range(25)]
    gap = {key: "NaN" for key in base[0]}
    missing_rs = {key: value for key, value in base[-1].items() if key not in ("rsPlus", "rsMinus")}
    negative_returns = [row | {"closeReturn": -abs(row["closeReturn"])} for row in base]
    upside_only = [row | {"rsPlus": row["rv5mIntraday"], "rsMinus": 0.} for row in base]
    downside_only = [row | {"rsPlus": 0., "rsMinus": row["rv5mIntraday"]} for row in base]
    no_overnight = [row | {"rOvernightSq": 0., "rv5mTotal": row["rv5mIntraday"]} for row in base]
    signed_zero = no_overnight[-1] | {"rOvernightSq": -0.0, "closeReturn": -0.0}
    for series in ([], base[-3:], base[-5:], base[-21:], base[-22:], base,
                   negative_returns, upside_only, downside_only, no_overnight,
                   [*no_overnight[:-1], signed_zero], [*base[:-3], gap, *base[-2:]],
                   [*base[:-8], gap, *base[-7:]], [*base[:-1], missing_rs],
                   [*base[:-1], base[-1] | {"rv5mTotal": 0}],
                   [*base[:-1], base[-1] | {"closeReturn": "+Infinity"}]):
        add("intraday", [series], intraday_features(series))
    for row in (.24, 0, -1, 1000001, *invalid):
        orats = {"orIvXern20dDec": row, "contango": 3.4028234663852886e40, "rSlp30": -.0001, "skewing": 6.}
        add("features", [[1.]*9, orats], features([1.]*9, orats))
    add("features", [[-0.0]*9, dict(orIvXern20dDec=.24, contango=-0.0, rSlp30=-0.0, skewing=-0.0)],
        features([-0.0]*9, dict(orIvXern20dDec=.24, contango=-0.0, rSlp30=-0.0, skewing=-0.0)))
    cuts = (1, 5, 12, 21, 22, 24)
    add("prefix", [negative_returns, cuts],
        [[intraday_features(negative_returns[:cut]), level([row["rv5mTotal"] for row in negative_returns[:cut]], 22)]
         for cut in cuts])
    samples = [
        ([-4. + i/5 for i in range(40)] + [-2, 8, -9, .2, "NaN", -4], [0.]*40 + [-.1, -.1, .1, .2, .2, 1e7], 40),
        ([.2]*40+[.2, .1, .3], [1]*43, 40),
        ([1., 2., 3., 4., 1.75, 3.25, .75], [0.]*7, 4),
        (["NaN"]*3 + [-1., -2.], [-1.] * 5, 2),
    ]
    for premiums, contango, minimum in samples:
        add("regimes", [premiums, contango, minimum], regimes(premiums, contango, minimum))
    for row in seed["real"]:
        snapshot = seed["snapshots"]["V22_PRE_HOLDOUT_2026_05_28"][str(row["horizon"])]
        actual = features(row["intraday"], row["orats"])
        for a, b in zip(actual, row["pythonFeatures"], strict=True):
            assert (not finite(a) and not finite(b)) or abs(a-b) <= 1e-9
        modeled = variance_prediction(actual, row["level"], snapshot)
        a, b = modeled["dailyVarianceForecast"], row["pythonDaily"]
        assert (not finite(a) and not finite(b)) or abs(a-b) <= 1e-9
        add("real", [row["symbol"], row["horizon"], row["intraday"], row["orats"], row["level"]],
            {"features": actual, "forecast": modeled, "pythonDaily": b})
    for key, fits in sorted(seed["snapshots"].items()):
        for h, snapshot in sorted(fits.items()):
            reasonable = [float(x) + (-7. if i in CENTER else 0) for i, x in enumerate(snapshot["featureMean"])]
            for x, normalizer in ((reasonable, -7.), (reasonable, "NaN"),
                                  ([*reasonable[:-1], "+Infinity"], -7.)):
                add("forecast", [key, int(h), x, normalizer], variance_prediction(x, normalizer, snapshot))
    pre_key = "V22_PRE_HOLDOUT_2026_05_28"
    prod_key = "V22_PRODUCTION_2026_11_24"
    prod_h2 = seed["snapshots"][prod_key]["2"]
    pre_h2 = seed["snapshots"][pre_key]["2"]
    zero_scale = prod_h2 | {"featureStd": [0., *prod_h2["featureStd"][1:]]}
    x = [mean - (7. if i in CENTER else 0) for i, mean in enumerate(prod_h2["featureMean"])]
    x[0] = 1e100
    add("forecast_edge", [zero_scale, x, -7.], variance_prediction(x, -7., zero_scale))
    overflow = prod_h2 | {"beta": [720., *([0.] * 13)]}
    add("forecast_edge", [overflow, x, -700.], variance_prediction(x, -700., overflow))

    for key, chosen, as_of_utc, spot, sigma, val, touch in (
        (pre_key, pre_h2, pre_h2["calibratedThroughUtcSec"] + 86400, 100., .04, .0002, .23),
        (prod_key, prod_h2, prod_h2["calibratedThroughUtcSec"], 0., .04, "NaN", "+Infinity"),
        (prod_key, prod_h2, prod_h2["calibratedThroughUtcSec"], 100., .04, -0.0, -0.0),
    ):
        add("dto", [val, spot, sigma, touch, key, as_of_utc], dto(val, spot, sigma, touch, as_of_utc, chosen))
    return strict({"schema_version": 1, "seed": seed, "cases": cases})


def render_snapshot_ts(seed):
    lines = [
        "// Generated by tools/v2_2_promoted_ts_ref.py from catalog-locked fits.",
        'const SEALED_HOLDOUT_END = "2026-11-24";',
        "export type V22Horizon = 2 | 5;",
        "export interface V22PromotedSnapshot {",
        "  readonly modelVersion: string;",
        "  readonly horizon: V22Horizon;",
        "  readonly calibratedThroughDate: string;",
        "  readonly calibratedThroughUtcSec: number;",
        "  readonly manifestSha256: string;",
        "  readonly reportSha256: string;",
        "  readonly centeredCols: readonly number[];",
        "  readonly featureNames: readonly string[];",
        "  readonly featureMean: readonly number[];",
        "  readonly featureStd: readonly number[];",
        "  readonly beta: readonly number[];",
        "}",
        "",
        "function freeze(snapshot: V22PromotedSnapshot): V22PromotedSnapshot {",
        "  Object.freeze(snapshot.centeredCols);",
        "  Object.freeze(snapshot.featureNames);",
        "  Object.freeze(snapshot.featureMean);",
        "  Object.freeze(snapshot.featureStd);",
        "  Object.freeze(snapshot.beta);",
        "  return Object.freeze(snapshot);",
        "}",
        "",
    ]
    for name, snapshots in sorted(seed["snapshots"].items()):
        lines.append(f"export const {name}: Readonly<Record<V22Horizon, V22PromotedSnapshot>> = Object.freeze({{")
        for horizon, snapshot in sorted(snapshots.items()):
            fields = json.dumps(snapshot, allow_nan=False, indent=2, sort_keys=True).splitlines()
            if name == "V22_PRODUCTION_2026_11_24":
                through = json.dumps(snapshot["calibratedThroughDate"], allow_nan=False)
                fields = [line.replace(f'"calibratedThroughDate": {through}',
                                       '"calibratedThroughDate": SEALED_HOLDOUT_END') for line in fields]
            lines.extend([f"  {horizon}: freeze({fields[0]}",
                          *("  " + line for line in fields[1:-1]), "  }),"])
        lines.extend(("});", ""))
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exploratory-root", type=Path)
    parser.add_argument("--sealed-root", type=Path)
    parser.add_argument("--export-snapshots", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if bool(args.exploratory_root) != bool(args.sealed_root):
        parser.error("both catalog roots are required for authorized calibration")
    if args.exploratory_root:
        seed = calibrate(args.exploratory_root, args.sealed_root)
    else:
        loaded = json.loads(FIXTURE.read_bytes())
        seed = loaded["seed"] if "seed" in loaded else loaded
    fixture = render(seed)
    raw = (json.dumps(fixture, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    snapshot_path = ROOT / "src/core/volatility/v22PromotedSnapshots.ts"
    for path in (FIXTURE, PROMOTION / "04_parity_fixtures.json"):
        if args.check:
            if path.read_bytes() != raw:
                raise ValueError(f"Fixture reproduction mismatch: {path.name}")
        else:
            path.write_bytes(raw)
    generated_snapshots = render_snapshot_ts(seed).encode("utf-8")
    if args.check:
        if snapshot_path.read_bytes() != generated_snapshots:
            raise ValueError("Snapshot reproduction mismatch")
    elif args.export_snapshots:
        snapshot_path.write_bytes(generated_snapshots)
    print(f"PASS: {len(fixture['cases'])} vectors; strict JSON LF; sha256={sha256(raw).hexdigest()}")


if __name__ == "__main__":
    main()
