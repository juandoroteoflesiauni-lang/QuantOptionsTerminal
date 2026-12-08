"""Reference parity and pilot-only PIT tests for v2-2 P5a."""

import json
import os
from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path

import duckdb
import numpy as np
import pytest

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from validation_harness import HoldoutBarrierBreachError
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_2 import fhs_bgk as p5a


ROOT = Path(__file__).resolve().parents[4]
FIXTURE = ROOT / "fixtures/v2_2_fhs_bgk_reference.json"
SCORE_TESTS = ("pinball_loss", "winkler_score", "fz0_loss", "acerbi_szekely_z2",
               "brier_score", "binary_log_loss")
EXCURSIONS = ("log_return", "daily_close_max", "daily_close_min", "close_5m_max",
              "close_5m_min", "hl_5m_max", "hl_5m_min")


@pytest.fixture(scope="module")
def reference():
    contents = FIXTURE.read_bytes()
    assert contents.endswith(b"\n") and b"\r" not in contents
    return json.loads(contents)


def _readonly(value):
    result = np.asarray(value, dtype=float)
    result.setflags(write=False)
    return result


def _assert_reference(actual, expected):
    actual = np.asarray(actual)
    expected = np.asarray(expected, dtype=float)
    assert actual.shape == expected.shape
    np.testing.assert_array_equal(np.isfinite(actual), np.isfinite(expected))
    np.testing.assert_array_equal(np.isnan(actual), np.isnan(expected))
    zero = expected == 0
    nonzero = np.isfinite(expected) & ~zero
    np.testing.assert_allclose(actual[zero], 0.0, rtol=0.0, atol=1e-9)
    np.testing.assert_allclose(actual[nonzero], expected[nonzero], rtol=1e-9, atol=0.0)


def _assert_bits(actual, expected):
    assert actual.shape == expected.shape
    assert actual.dtype == expected.dtype == np.float64
    np.testing.assert_array_equal(actual.view(np.uint64), expected.view(np.uint64))


@pytest.mark.parametrize("mode", ("pool", "symbol", "gaussian"))
def test_causal_fhs_reference_and_immutability(reference, mode):
    data = reference["history"]
    r, sig, ends, high, low = (_readonly(data[field]) for field in ("returns", "sigma", "label_end", "max", "min"))
    cone = p5a.compute_fhs_cones(r, sig, ends, mode=mode, min_history=data["minimum"])
    expected = data["expected"][mode]
    for field in cone._fields:
        _assert_reference(getattr(cone, field), expected[field])
    assert np.all(cone.es_left[np.isfinite(cone.es_left)] <= cone.var_left[np.isfinite(cone.es_left)])
    right = np.isfinite(cone.es_right_reflected)
    assert np.all(cone.es_right_reflected[right] <= cone.var_right_reflected[right])
    if mode != "gaussian":
        touch = p5a.compute_fhs_touch_probabilities(high, low, sig, ends, mode=mode,
                                                   min_history=data["minimum"])
        _assert_reference(touch.p_up, expected["p_up"])
        _assert_reference(touch.p_down, expected["p_down"])
        _assert_reference(touch.history_count, expected["touch_history_count"])
        for output in (touch.p_up, touch.p_down):
            finite = output[np.isfinite(output)]
            assert finite.size and ((finite > 0) & (finite < 1)).all()


def test_fhs_frozen_constants_and_defaults():
    assert p5a.CONE_QUANTILES == (.05, .10, .25, .50, .75, .90, .95)
    assert p5a.ES_ALPHAS == (.05, .10)
    assert p5a.INTERVAL_PAIRS == ((.25, .75), (.10, .90), (.05, .95))
    assert p5a.BARRIER_KS == (.5, 1., 1.5, 2.)
    assert p5a.BGK_BETA1 == .5825971579390107
    values = _readonly(np.ones((105, 2)))
    labels = _readonly(np.repeat(np.arange(105)[:, None], 2, axis=1))
    for mode, threshold in (("pool", 100), ("symbol", 60)):
        fhs = p5a.compute_fhs_cones(values, values, labels, mode=mode)
        touch = p5a.compute_fhs_touch_probabilities(values, -values, values, labels, mode=mode)
        assert np.isnan(fhs.quantiles[:threshold]).all()
        assert np.isnan(touch.p_up[:threshold]).all()
        np.testing.assert_array_equal(fhs.quantiles[threshold], 1.0)
        assert np.all((touch.p_up[threshold] > 0) & (touch.p_up[threshold] < 1))
        np.testing.assert_array_equal(fhs.history_count[threshold], 200 if mode == "pool" else 60)


@pytest.mark.parametrize("kwargs", [
    {"min_history": True}, {"min_history": 1.0}, {"min_history": 0}, {"mode": "invalid"},
    {"quantiles": [.1, .1]}, {"quantiles": [.9, .2]}, {"quantiles": [0., .5]}, {"es_alphas": [1.]},
])
def test_invalid_fhs_settings(kwargs):
    panel = np.ones((1, 1))
    with pytest.raises(ValueError):
        p5a.compute_fhs_cones(panel, panel, panel, **kwargs)


@pytest.mark.parametrize("parameter", ("quantiles", "es_alphas"))
def test_empty_fhs_cone_levels_rejected(parameter):
    panel = _readonly([[1.]])
    with pytest.raises(ValueError, match=f"Invalid {parameter}"):
        p5a.compute_fhs_cones(panel, panel, panel, **{parameter: ()})


def test_empty_fhs_touch_levels_rejected():
    panel = _readonly([[1.]])
    with pytest.raises(ValueError, match="Invalid ks"):
        p5a.compute_fhs_touch_probabilities(panel, panel, panel, panel, ks=())


def test_fhs_misaligned_panels_and_touch_params():
    panel = np.ones((2, 2))
    with pytest.raises(ValueError):
        p5a.compute_fhs_cones(panel, panel[:, 0], panel)
    with pytest.raises(ValueError):
        p5a.compute_fhs_touch_probabilities(panel, panel, panel[:, :1], panel)
    with pytest.raises(ValueError):
        p5a.compute_fhs_touch_probabilities(panel, panel, panel, panel, mode="gaussian")
    with pytest.raises(ValueError):
        p5a.compute_fhs_touch_probabilities(panel, panel, panel, panel, ks=[0])


@pytest.mark.parametrize("side", ("up", "down"))
@pytest.mark.parametrize("drift_mode", ("zero", "gbm"))
def test_bgk_scalar_and_vector_reference(reference, side, drift_mode):
    cases = [case for case in reference["bgk"] if case["side"] == side and case["drift_mode"] == drift_mode]
    steps = {"continuous": np.inf, "missing": np.nan}
    barriers, sigma, m = map(_readonly, (
        [x["barrier"] for x in cases], [x["sigma"] for x in cases], [steps.get(x["steps"], x["steps"]) for x in cases],
    ))
    predicted = p5a.bgk_touch_probability(barriers, sigma, m, side=side, drift_mode=drift_mode)
    _assert_reference(predicted, [x["expected"] for x in cases])
    for b, vol, n, case in zip(barriers, sigma, m, cases, strict=True):
        result = p5a.bgk_touch_probability(b, vol, n, side=side, drift_mode=drift_mode)
        assert isinstance(result, float)
        _assert_reference(result, case["expected"])


def test_bgk_continuous_identity_and_extreme_drift():
    b = _readonly([.025, .05, .1])
    sigma = .07
    # erfc and scipy's erfc need not round to the same bits.
    import math

    _assert_reference(p5a.bgk_touch_probability(b, sigma, np.inf, drift_mode="zero"),
                      [math.erfc(k / (sigma * math.sqrt(2))) for k in b])
    up = p5a.bgk_touch_probability(b, sigma, 156, side="up")
    down = p5a.bgk_touch_probability(b, sigma, 156, side="down")
    assert (down > up).all()
    with np.errstate(all="raise"):
        for side in ("up", "down"):
            extreme = p5a.bgk_touch_probability(_readonly([500., 500.]), _readonly([.01, 1e-6]),
                                                _readonly([390., np.inf]), side=side)
            np.testing.assert_array_equal(extreme, 0.0)
    for point in (-np.inf, np.nan, .5):
        assert np.isnan(p5a.bgk_touch_probability(.1, .2, point))
    with pytest.raises(ValueError):
        p5a.bgk_touch_probability(.1, .2, 2, side="lower")


@pytest.mark.parametrize("name", SCORE_TESTS)
def test_scores_reference_vector_and_scalar(reference, name):
    cases = reference["scores"][name]
    metric = getattr(p5a, name)
    args = tuple(map(_readonly, zip(*(case["args"] for case in cases), strict=True)))
    _assert_reference(metric(*args), [case["expected"] for case in cases])
    for i, case in enumerate(cases):
        _assert_reference(metric(*(arg[i] for arg in args)), case["expected"])


def test_z2_sign_and_strict_domains():
    for metric in (p5a.fz0_loss, p5a.acerbi_szekely_z2):
        for var, es in ((-.1, 0.), (-.1, .1), (0., -.2), (.1, -.2), (-.3, -.2)):
            assert np.isnan(metric(-.3, var, es, .5))
    y = _readonly([-.5, .25])
    assert p5a.acerbi_szekely_z2(y, -.25, -.25, .5).mean() < 0.0
    assert p5a.acerbi_szekely_z2(y, -.25, -1., .5).mean() > 0.0
    assert p5a.acerbi_szekely_z2(y, -.25, -.5, .5).mean() == 0.0
    assert np.isnan(p5a.binary_log_loss(_readonly([0., 1.]), _readonly([0., 1.]))).all()


def test_equal_width_ece_edges_and_empty(reference):
    for case in reference["ece"]:
        _assert_reference(p5a.expected_calibration_error(_readonly(case["events"]), _readonly(case["probabilities"]),
                                                         n_bins=case["bins"]), case["expected"])
    with pytest.raises(ValueError):
        p5a.expected_calibration_error([0], [.2], n_bins=True)


@pytest.fixture(scope="module")
def excursion_catalog(reference, tmp_path_factory):
    path = tmp_path_factory.mktemp("p5a_reference") / "intraday.duckdb"
    data = reference["excursions"]
    dates = tuple(map(date.fromisoformat, data["dates"]))
    records, observations = [], {}
    for symbol, inputs in data["inputs"].items():
        by_day = []
        for day, raw, width in zip(dates, inputs, data["widths"], strict=False):
            if raw is None:
                continue
            bounds = get_session_bounds(day)
            factor = raw["factor"]
            ratio = None if raw["split"] == "UNVERIFIED_SPLIT" else 2.0 if raw["split"] == "SAFE_VERIFIED" else 1.0
            for i in range(width):
                price = raw["closes"][min(i, 2)]
                close_time = bounds.rth_open_utc_s + 300 * (i + 1)
                records.append((symbol, day, day, day, day, close_time, bounds.rth_close_utc_s,
                                i, price, raw["high"], raw["low"], price, 1.0, 5, True,
                                raw["split"], factor, ratio))
            opening, _, close = raw["closes"]
            prices = (opening, raw["high"], raw["low"], close)
            adjusted = (*[p * factor for p in prices], width / factor) if ratio is not None else (np.nan,) * 5
            rollup = intraday.DailyRollup((*prices, width), adjusted, width, 5 * width, True, True,
                                         factor, ratio, np.nan, np.nan)
            rv = intraday.DailyRV(True, raw["admitted"], raw["has_minutes"], bounds.is_early_close,
                                  False, np.nan, np.nan, np.nan)
            by_day.append(intraday.Observation(day, rollup, rv))
        observations[symbol] = tuple(by_day)
    first = records[0]
    # The timestamp is deliberately late for the same session and must be rejected by SQL.
    late = (*first[:5], first[6] + 1, first[6], *first[7:])
    # Strict PIT eligibility, invalid prices or a nonuniform split factor poison a whole session.
    pit_bad = ("BAD_PIT", *first[1:14], False, *first[15:])
    price_bad = ("BAD_PRICE", *first[1:11], 0.0, *first[12:])
    mix_a = ("BAD_SPLIT", *first[1:])
    mix_b = ("BAD_SPLIT", *records[1][1:16], 3.0, records[1][17])
    quarantined = ("META", *first[1:])
    with duckdb.connect(str(path)) as db:
        db.execute("""
            CREATE TABLE rth_5m (
                symbol VARCHAR, trade_date DATE, source_trade_date DATE, available_trade_date DATE,
                effective_trade_date DATE, effective_at_utc_s BIGINT, session_close_utc_s BIGINT,
                bucket_id INTEGER, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume DOUBLE,
                n_source_minutes INTEGER, pit_eligible BOOLEAN, split_status VARCHAR,
                price_split_factor DOUBLE, split_ratio_on_trade_date DOUBLE
            )
        """)
        db.executemany("INSERT INTO rth_5m VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                       [*records, late, pit_bad, price_bad, mix_a, mix_b, quarantined])
    return path, dates, observations


@pytest.mark.parametrize("admission", ("primary", "full_minutes", "exclude_early_close"))
def test_excursions_reference_and_expected_steps(reference, excursion_catalog, admission):
    catalog, dates, obs = excursion_catalog
    loaded = p5a.load_session_extrema(catalog, tuple(obs), through=dates[-1])
    panels = p5a.build_excursion_targets(dates, obs, loaded, admission=admission)
    for h, panel in panels.items():
        assert panel.symbols == tuple(obs)
        expected = reference["excursions"]["expected"][admission][str(h)]
        for key, values in expected.items():
            _assert_reference(getattr(panel, key), values)
        np.testing.assert_array_equal(panel.label_end_idx[-h:], -1)
        assert np.isnan(panel.log_return[-h:]).all()
    assert panels[2].expected_5m_steps[2] == 120
    assert panels[2].expected_5m_steps[3] == 156


def test_wider_horizon_session_cannot_hide_corrupt_individual_extrema(excursion_catalog):
    catalog, dates, observations = excursion_catalog
    symbol = "ALPHA"
    observations = {symbol: observations[symbol]}
    dates = dates[:3]
    extrema = p5a.load_session_extrema(catalog, (symbol,), through=dates[-1])
    start, middle, last = extrema[symbol]
    assert p5a.build_excursion_targets(dates, observations, extrema, horizons=(2,))[2].valid[0, 0]
    corrupt = replace(middle, adj_close_5m_max=middle.adj_high_5m_max + 0.5)
    assert middle.adj_high_5m_max < corrupt.adj_close_5m_max < last.adj_high_5m_max
    with pytest.raises(ValueError, match=f"Inconsistent session extrema on {middle.trade_date}"):
        p5a.build_excursion_targets(dates, observations, {symbol: (start, corrupt, last)}, horizons=(2,))


def test_loader_quarantine_invalid_sessions_and_calendar_fallback(excursion_catalog, tmp_path):
    catalog, dates, obs = excursion_catalog
    symbols = ("META", "BAD_PIT", "BAD_PRICE", "BAD_SPLIT", "ZETA", "ALPHA")
    loaded = p5a.load_session_extrema(catalog, symbols, through=dates[-2])
    assert loaded["META"] == ()
    assert loaded["ALPHA"][0].n_bars == 78
    assert max(x.trade_date for x in loaded["ALPHA"]) == dates[-2]
    unsafe = loaded["ZETA"][5]
    assert unsafe.full_grid and unsafe.n_bars == 78
    for row in (unsafe, *(loaded[symbol][0] for symbol in symbols[1:4])):
        assert all(np.isnan(v) for v in (row.adj_close, row.adj_close_5m_max, row.adj_close_5m_min,
                                         row.adj_high_5m_max, row.adj_low_5m_min))
    p5a.reconcile_session_extrema(unsafe, obs["ZETA"][5].rollup)
    with pytest.raises(ValueError, match="disagree"):
        p5a.reconcile_session_extrema(loaded["ALPHA"][0], obs["ALPHA"][1].rollup)
    # Build the calendar-fallback schema from synthetic rows only.
    fallback = tmp_path / "fallback.duckdb"
    with duckdb.connect(str(fallback)) as db:
        db.execute("ATTACH ? AS test_source (READ_ONLY)".replace("?", "'" + catalog.as_posix().replace("'", "''") + "'"))
        db.execute("CREATE TABLE rth_5m AS SELECT * EXCLUDE (session_close_utc_s) FROM test_source.rth_5m")
    assert p5a.load_session_extrema(fallback, ("ALPHA",), through=dates[-2])["ALPHA"] == loaded["ALPHA"]
    with pytest.raises(ValueError, match="consecutive"):
        p5a.build_excursion_targets((dates[0], dates[2]), obs, loaded)


def test_reject_holdout_before_catalog_resolution(tmp_path):
    with pytest.raises(HoldoutBarrierBreachError, match="cutoff"):
        p5a.load_session_extrema(tmp_path / "nonexistent.duckdb", ("SPY",), through=date(2026, 5, 28))


def _pilot_inputs(catalog, through, symbols):
    assert through <= date(2022, 1, 13)
    start = date(2021, 1, 15)
    dates = tuple(day for offset in range((through - start).days + 1)
                  if get_session_bounds(day := start + timedelta(days=offset)) is not None)
    daily = intraday.load_intraday_observations(catalog, symbols=symbols, through=through)
    extrema = p5a.load_session_extrema(catalog, symbols, through=through)
    variances = np.full((len(dates), len(symbols)), np.nan)
    indices = {day: i for i, day in enumerate(dates)}
    raw_extremes = np.full((len(dates), len(symbols), 5), np.nan)
    for j, ticker in enumerate(symbols):
        by_day = {row.trade_date: row.rollup for row in daily[ticker]}
        for row in extrema[ticker]:
            p5a.reconcile_session_extrema(row, by_day[row.trade_date])
            raw_extremes[indices[row.trade_date], j] = (
                row.adj_close, row.adj_close_5m_max, row.adj_close_5m_min, row.adj_high_5m_max, row.adj_low_5m_min,
            )
        features = intraday.build_intraday_features(daily[ticker])
        positions = [indices[day] for day in features.dates]
        variances[positions, j] = features.atr14_var_proxy
    return dates, p5a.build_excursion_targets(dates, daily, extrema), variances, raw_extremes


def test_real_pilot_prefixes_bit_exact():
    configured = os.environ.get("QOT_P5A_TEST_INTRADAY_CATALOG") or os.environ.get("V2_1_INTRADAY_CATALOG")
    if not configured:
        pytest.skip("Supply QOT_P5A_TEST_INTRADAY_CATALOG or V2_1_INTRADAY_CATALOG for the bounded real pilot test")
    catalog = Path(configured).resolve(strict=True)
    symbols = ("SPY", "QQQ", "NVDA", "GGAL")
    short, long = [_pilot_inputs(catalog, cut, symbols) for cut in (date(2021, 10, 29), date(2022, 1, 13))]
    days, short_panels, short_var, short_extrema = short
    n = len(days)
    assert long[0][:n] == days
    _assert_bits(short_var, long[2][:n])
    _assert_bits(short_extrema, long[3][:n])
    for h in (2, 5):
        short_path, long_path = short_panels[h], long[1][h]
        assert short_path.valid.any(axis=0)[:3].all()
        assert long_path.valid[n - h:n, :3].any()
        np.testing.assert_array_equal(short_path.valid[:-h], long_path.valid[:n - h])
        np.testing.assert_array_equal(short_path.label_end_idx[:-h], long_path.label_end_idx[:n - h])
        np.testing.assert_array_equal(short_path.label_end_idx[-h:], -1)
        np.testing.assert_array_equal(short_path.expected_5m_steps, long_path.expected_5m_steps[:n])
        for key in EXCURSIONS:
            short_values, long_values = getattr(short_path, key), getattr(long_path, key)
            _assert_bits(short_values[:-h], long_values[:n - h])
            assert np.isnan(short_values[-h:]).all()

        for short_output, long_output in zip(
            _causal_outputs(h, short_path, short_var), _causal_outputs(h, long_path, long[2]), strict=True,
        ):
            assert np.isfinite(short_output).any()
            if short_output.dtype == np.float64:
                _assert_bits(short_output, long_output[:n])
            else:
                np.testing.assert_array_equal(short_output, long_output[:n])


def _causal_outputs(h, panel, variance):
    sigma = _readonly(np.sqrt(h * variance))
    labels = _readonly(panel.label_end_idx)
    cones = p5a.compute_fhs_cones(_readonly(panel.log_return), sigma, labels)
    extrema = p5a.compute_fhs_touch_probabilities(_readonly(panel.hl_5m_max), _readonly(panel.hl_5m_min),
                                                 sigma, labels)
    assert np.isfinite(cones.quantiles).any() and np.isfinite(extrema.p_up).any()
    probabilities = [
        p5a.bgk_touch_probability(sigma[:, :, None] * p5a.BARRIER_KS, sigma[:, :, None],
                                  panel.expected_5m_steps[:, None, None], side=side)
        for side in ("up", "down")
    ]
    return (*cones, *extrema, *probabilities)
