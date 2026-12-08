"""Additive P5d-a weighted FHS primitives and a strictly blind pilot gate."""

from __future__ import annotations

import argparse
from dataclasses import replace
from datetime import date, datetime, timezone
import hashlib
import math
from numbers import Real
from pathlib import Path
from typing import NamedTuple

import duckdb
import numpy as np

from validation_harness import compute_report_sha256, sanitize_strict_json
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.panel_hexp import MIN_LEVEL, _Sample, _symbol_baselines, _symbol_series
from volatility_vrp.v2_1.power_gate import _guard_dates, _nyse_dates
from volatility_vrp.v2_1.qlike_exp_ridge import fit_qlike_exp_ridge
from volatility_vrp.v2_2 import fhs_bgk as p5a
from volatility_vrp.v2_2 import fhs_bgk_power_gate as p5b
from volatility_vrp.v2_2 import orats_power_gate as p2
from volatility_vrp.v2_2.orats_features import _aligned


SENTINEL_ABS_MAX = 1e6
EWMA_HALFLIFE = 126.0
MIN_HISTORY = 200
PILOT_START = date(2021, 1, 15)
PILOT_SPLIT = date(2021, 8, 18)
EVAL_START = date(2021, 8, 19)
PILOT_END = date(2022, 1, 13)
RIDGE_LAMBDA = 0.01
UNIVERSES = ("US_FULL", "SPY", "QQQ", "ADR_DUAL")
FAMILIES = (2, 4, 8)

CC, ATR = p5b.CC, p5b.ATR
CC_CLEAN = "Pool_C_C_ORATS_FULL_CLEAN"
HEXP_CLEAN = "Pool_HExp_C_ORATS_FULL_CLEAN"
CC_ERN = "Pool_C_C_ORATS_FULL_ERN"
HEXP_ERN = "Pool_HExp_C_ORATS_FULL_ERN"
EWMA_FHS = "EWMA_FHS_POOL"
EWMA_EXTREMA = "EWMA_FHS_EXTREMA_POOL"
FHS, GAUSS = p5b.FHS, p5b.GAUSS
ZERO, REFLECT = p5b.ZERO, p5b.REFLECT
REPORT_PATH = p5b.RESEARCH / "reports/v2_2_p5d_pilot_power_gate.json"
LEDGER_PATH = p5b.RESEARCH / "ledger/v2_2_p5d_pilot_ledger.jsonl"
CENTERS = {CC: (0, 1, 2), **dict.fromkeys((CC_CLEAN, HEXP_CLEAN, CC_ERN, HEXP_ERN), (0, 1, 2, 9))}
QLIKE_PAIRS = ((CC_ERN, CC_CLEAN), (HEXP_ERN, HEXP_CLEAN), (CC_CLEAN, CC), (CC_CLEAN, ATR), (CC_ERN, ATR))
CONE_PAIRS = (
    ((CC_CLEAN, EWMA_FHS), (ATR, GAUSS)),
    ((CC_CLEAN, GAUSS), (ATR, GAUSS)),
    ((CC_CLEAN, EWMA_FHS), (CC_CLEAN, GAUSS)),
    ((CC_CLEAN, EWMA_FHS), (CC, EWMA_FHS)),
    ((CC_CLEAN, EWMA_FHS), (CC_CLEAN, FHS)),
    ((CC_ERN, EWMA_FHS), (ATR, GAUSS)),
    ((CC_ERN, GAUSS), (ATR, GAUSS)),
    ((CC_ERN, EWMA_FHS), (CC_ERN, GAUSS)),
    ((CC_ERN, EWMA_FHS), (CC_CLEAN, EWMA_FHS)),
)
TOUCH_PAIRS = (
    ((CC_CLEAN, ZERO), (CC_CLEAN, REFLECT)),
    ((CC_CLEAN, ZERO), (ATR, REFLECT)),
    ((CC_CLEAN, EWMA_EXTREMA), (CC_CLEAN, REFLECT)),
    ((CC_CLEAN, EWMA_EXTREMA), (CC_CLEAN, ZERO)),
    ((CC_CLEAN, EWMA_EXTREMA), (ATR, REFLECT)),
    ((CC_ERN, ZERO), (CC_ERN, REFLECT)),
    ((CC_ERN, EWMA_EXTREMA), (CC_ERN, REFLECT)),
    ((CC_ERN, EWMA_EXTREMA), (CC_ERN, ZERO)),
)
MONITORS = ("daily_close", "hl_5m")


class WeightedTail(NamedTuple):
    quantiles: np.ndarray
    var: np.ndarray
    es: np.ndarray


class EWMACones(NamedTuple):
    quantiles: np.ndarray
    var_left: np.ndarray
    es_left: np.ndarray
    var_right_reflected: np.ndarray
    es_right_reflected: np.ndarray
    history_count: np.ndarray
    effective_history: np.ndarray


def sanitize_summary_field(values):
    values = np.asarray(values, dtype=float)
    return np.where(np.isfinite(values) & (np.abs(values) <= SENTINEL_ABS_MAX), values, np.nan)


def sanitize_positive_iv(values):
    values = np.asarray(values, dtype=float)
    return np.where((values > 0.) & (values <= SENTINEL_ABS_MAX), values, np.nan)


def compute_asinh_ern_iv_spread(iv_30d_dec, ex_ern_iv_30d_dec):
    iv, ex = (sanitize_positive_iv(x) for x in (iv_30d_dec, ex_ern_iv_30d_dec))
    return np.arcsinh(np.maximum(2.0*(np.log(iv)-np.log(ex)), 0.0))


def _tail_levels(quantiles, alphas):
    return (p5a._levels(quantiles, "quantiles", unit_interval=True, increasing=True),
            p5a._levels(alphas, "es_alphas", unit_interval=True))


def _atoms(values, weights):
    order = np.argsort(values, kind="mergesort")
    values, weights = values[order], weights[order]
    # Consolidation makes the CDF crossing deterministic at ties.
    if np.any(values[1:] == values[:-1]):
        cuts = np.r_[0, np.flatnonzero(values[1:] != values[:-1])+1, len(values)]
        values = values[cuts[:-1]]
        weights = np.array([math.fsum(weights[i:j]) for i, j in zip(cuts[:-1], cuts[1:], strict=True)])
    return values, weights, math.fsum(weights)


def _weighted_tail(values, weights, quantiles, alphas):
    zs, ws, total = _atoms(values, weights)
    p = np.minimum(np.cumsum(ws)/total, 1.0)
    p[-1] = 1.0
    q_idx = np.minimum(np.searchsorted(p, quantiles, side="left"), len(zs)-1)
    a_idx = np.minimum(np.searchsorted(p, alphas, side="left"), len(zs)-1)
    tail = []
    for k, alpha in zip(a_idx, alphas, strict=True):
        previous = math.fsum(ws[:k])/total if k > 0 else 0.0
        remaining = max(0.0, alpha-previous)
        ps_k = ws[:k]/total
        active = ps_k > 0.0
        active_z = zs[:k][active]
        scale = max(np.abs(active_z).max(initial=0.0), abs(zs[k]) if remaining > 0.0 else 0.0)
        value = 0.0
        if scale > 0.0:
            integral = math.fsum((ps_k[active]/alpha)*(active_z/scale))
            if remaining > 0.0:
                integral += (remaining/alpha)*(zs[k]/scale)
            value = integral*scale
        tail.append(min(value, zs[k]))
    return WeightedTail(zs[q_idx], zs[a_idx], np.asarray(tail))


def weighted_step_quantiles_and_es(values, weights, quantiles, es_alphas):
    """Inverse weighted empirical CDF and its lower-tail integral."""
    z, w = (np.asarray(inputs, dtype=float) for inputs in (values, weights))
    if (z.ndim != 1 or z.shape != w.shape or not z.size
            or not np.isfinite(z).all() or not p5a._positive_finite(w).all()):
        raise ValueError("Expected finite values and aligned positive finite weights")
    q, a = _tail_levels(quantiles, es_alphas)
    if w.max() >= np.finfo(float).max/len(w) or w.max() < np.finfo(float).tiny:
        w = w/w.max()
    return _weighted_tail(z, w, q, a)


def _history_parameters(halflife, min_history, min_neff):
    if (isinstance(halflife, (bool, np.bool_)) or not isinstance(halflife, Real)
            or not halflife > 0):
        raise ValueError("halflife must be positive or +inf")
    if isinstance(min_history, (bool, np.bool_)) or not isinstance(min_history, (int, np.integer)) or min_history < 1:
        raise ValueError("min_history must be a positive integer")
    if min_neff is None:
        min_neff = float(min_history)
    if (isinstance(min_neff, (bool, np.bool_)) or not isinstance(min_neff, Real)
            or not math.isfinite(min_neff) or min_neff < 1):
        raise ValueError("min_neff must be finite and at least one")
    return float(halflife), int(min_history), float(min_neff)


def _standardize(values, sigma):
    result = np.full_like(sigma, np.nan)
    with np.errstate(over="ignore", under="ignore"):
        np.divide(values, sigma, out=result, where=np.isfinite(values) & p5a._positive_finite(sigma))
    return result


def _history(ends, eligible, halflife):
    flat, resolved = p5a._history_order(ends, eligible & (ends == np.floor(ends)))
    valid_origins = len(ends)
    for t, n in enumerate(np.searchsorted(resolved, np.arange(valid_origins), side="left")):
        if not n:
            yield t, flat[:0], np.empty(0), 0., 0.
            continue
        if math.isinf(halflife):
            yield t, flat[:n], np.ones(n), float(n), float(n)
            continue
        age = (t-1)-resolved[:n]
        with np.errstate(under="ignore", over="ignore"):
            w = np.exp2(-age/halflife)
            squares = w*w
            # A common rescaling leaves Kish and the CDF unchanged. Use it only
            # when all squared weights are too small for stable accumulation.
            if squares.max() < np.finfo(float).tiny:
                w = np.exp2(-(age-age.min())/halflife)
                squares = w*w
        total = math.fsum(w)
        n_eff = float(n) if np.all(w == w[0]) else (total*total)/math.fsum(squares)
        yield t, flat[:n], w, total, n_eff


def compute_ewma_fhs_cones(log_returns, sigma_hat, label_end, *, halflife=EWMA_HALFLIFE, min_history=MIN_HISTORY,
                          min_neff=None, quantiles=p5a.CONE_QUANTILES, es_alphas=p5a.ES_ALPHAS):
    """Weighted conforming forecasts using labels resolved strictly before each origin."""
    h, minimum, min_effective = _history_parameters(halflife, min_history, min_neff)
    q, a = _tail_levels(quantiles, es_alphas)
    y, sigma, ends = p5a._arrays_2d(log_returns, sigma_hat, label_end)
    z = _standardize(y, sigma)
    valid_sigma = p5a._positive_finite(sigma)
    cones = np.full((*sigma.shape, len(q)), np.nan)
    tails = np.full((4, *sigma.shape, len(a)), np.nan)
    history = np.zeros(sigma.shape, dtype=int)
    effective = np.zeros(sigma.shape)
    for t, indices, weights, _, n_eff in _history(ends, np.isfinite(z), h):
        history[t] = len(indices)
        effective[t] = n_eff
        valid = valid_sigma[t]
        if len(indices) < minimum or n_eff < min_effective or not valid.any():
            continue
        sample = z.ravel()[indices]
        left = _weighted_tail(sample, weights, q, a)
        right = _weighted_tail(-sample, weights, q, a)
        scale = sigma[t, valid, None]
        with np.errstate(over="ignore", under="ignore"):
            qt = scale*left.quantiles
            et = scale[None, :, :]*np.array((left.var, left.es, right.var, right.es))[:, None, :]
        cones[t, valid] = np.where(np.isfinite(qt), qt, np.nan)
        tails[:, t, valid] = np.where(np.isfinite(et), et, np.nan)
    return EWMACones(cones, *tails, history, effective)


def compute_ewma_fhs_touch_at_barriers(high, low, sigma, ends, barriers, *, halflife=EWMA_HALFLIFE,
                                      min_history=MIN_HISTORY, min_neff=None):
    """Evaluate physical barriers, with upper probabilities followed by lower."""
    h, minimum, min_effective = _history_parameters(halflife, min_history, min_neff)
    high, low, sigma, ends = p5a._arrays_2d(high, low, sigma, ends)
    barriers = np.asarray(barriers, dtype=float)
    if barriers.ndim != 3 or barriers.shape[:2] != sigma.shape or not barriers.shape[-1]:
        raise ValueError("Expected shape (date, symbol, barrier) aligned with volatility")
    with np.errstate(over="ignore", under="ignore", invalid="ignore", divide="ignore"):
        thresholds = barriers/sigma[..., None]
    valid = (p5a._positive_finite(sigma)[..., None] & p5a._positive_finite(barriers)
             & p5a._positive_finite(thresholds))
    up, down = _standardize(high, sigma), _standardize(-low, sigma)
    n_barriers = barriers.shape[-1]
    probs = np.full((*sigma.shape, 2*n_barriers), np.nan)
    for t, indices, weights, total, n_eff in _history(ends, np.isfinite(up) & np.isfinite(down), h):
        n = len(indices)
        if n < minimum or n_eff < min_effective or not valid[t].any():
            continue
        for side, history in enumerate((up, down)):
            values = history.ravel()[indices]
            if math.isinf(h):
                # Match the integer Jeffreys count exactly when weights are equal.
                hits = n-np.searchsorted(np.sort(values), thresholds[t], side="left")
                p = (hits+.5)/(n+1.0)
            else:
                m, raw_mass, _ = _atoms(values, weights)
                mass = raw_mass/total
                suffix = np.r_[np.cumsum(mass[::-1])[::-1], 0.0]
                np.clip(suffix, 0.0, 1.0, out=suffix)
                locations = np.searchsorted(m, thresholds[t], side="left")
                p = (n_eff*suffix[locations]+.5)/(n_eff+1.0)
            probs[t, :, side*n_barriers:(side+1)*n_barriers] = np.where(valid[t], p, np.nan)
    return probs




def _load_pilot_sources(intraday_catalog, orats_catalog, symbols):
    """Apply the pilot DATE and UTC predicates before fetching bars or extrema."""
    data, extrema = {}, {}
    close = p2._pilot_close()
    with duckdb.connect(intraday._catalog_path(intraday_catalog, "V2_1_INTRADAY_CATALOG"), read_only=True,
                        config=intraday._READ_ONLY_CONFIG) as connection:
        bars_schema = intraday._schema(connection, "rth_5m")
        rv_schema = intraday._schema(connection, "daily_rv_intraday")
        session_closes = None
        if any("session_close_utc_s" not in schema for schema in (bars_schema, rv_schema)):
            session_closes = intraday._session_closes(PILOT_END)
        for symbol in dict.fromkeys(symbols):
            bars = p2._read_pilot_columns(connection, "rth_5m", bars_schema, symbol, close, session_closes)
            rv = p2._read_pilot_columns(connection, "daily_rv_intraday", rv_schema, symbol, close, session_closes)
            data[symbol] = intraday._observations(bars, rv)
            extrema[symbol] = p5a._session_extrema(bars, PILOT_END)
    latest_price = max((r.trade_date for source in (data, extrema) for rows in source.values() for r in rows),
                       default=None)
    for source in (data, extrema):
        p5b._guard_sessions(source)
    snapshots = p2.load_orats_snapshots(orats_catalog, through=PILOT_END, symbols=symbols)
    p2._guard_orats(snapshots)
    latest_orats = max((effective for table in (snapshots.cores, snapshots.summaries, snapshots.wham)
                        for _, effective in table), default=None)
    return data, extrema, snapshots, {
        "max_loaded_trade_date": latest_price.isoformat() if latest_price is not None else None,
        "max_orats_effective_date": latest_orats.isoformat() if latest_orats is not None else None,
    }


def design_refined_features(backbones, dates, snapshots, symbol):
    iv = sanitize_positive_iv(_aligned(snapshots.cores, symbol, dates, "or_iv_xern_20d_dec"))
    summary = [sanitize_summary_field(_aligned(snapshots.summaries, symbol, dates, field))
               for field in ("contango", "r_slp_30", "skewing")]
    extras = (2.*np.log(iv)-math.log(252.), *np.arcsinh(summary))
    spread = compute_asinh_ern_iv_spread(
        _aligned(snapshots.cores, symbol, dates, "iv_30d_dec"),
        _aligned(snapshots.cores, symbol, dates, "ex_ern_iv_30d_dec"),
    )
    c_clean = np.column_stack((backbones[CC], *extras))
    hexp_clean = np.column_stack((backbones["Pool_HExp_C"], *extras))
    return {CC: backbones[CC], CC_CLEAN: c_clean, HEXP_CLEAN: hexp_clean,
            CC_ERN: np.column_stack((c_clean, spread)), HEXP_ERN: np.column_stack((hexp_clean, spread))}


def _training_sample(symbol, horizon, indices, evaluation_start):
    dates = symbol.series.dates
    _guard_dates(dates)
    sessions = np.asarray(dates, dtype="datetime64[D]")
    split = int(np.searchsorted(sessions, np.datetime64(PILOT_SPLIT), side="left"))
    target = symbol.series.targets[horizon]
    origin = np.arange(len(dates))
    ends = target.label_end_idx
    # The same validity and purge conditions as pilot_masks, with the P5d-a split.
    train = (target.valid & p5a._positive_finite(target.variance) & (ends > origin)
             & (ends < len(dates)) & (origin < split) & (ends < split))
    prior = symbol.series.rv_total[:split]
    prior = prior[p5a._positive_finite(prior)]
    level = float(np.mean(np.log(prior))) if len(prior) >= MIN_LEVEL else math.nan
    eval_idx = np.flatnonzero(sessions >= np.datetime64(EVAL_START))
    eval_positions = np.array([indices[dates[i]]-evaluation_start for i in eval_idx], dtype=int)
    return _Sample(replace(symbol, log_level=level), target.variance, train, eval_idx, eval_positions)


def pilot_variances(data, snapshots, universes, dates, horizon):
    """Fit before the split and predict from information available at every origin."""
    _guard_dates(dates)
    p2._guard_orats(snapshots)
    evaluation_start = dates.index(EVAL_START)
    indices = {day: i for i, day in enumerate(dates)}
    symbols = _symbol_series(data, "primary")
    columns = {symbol: i for i, symbol in enumerate(symbols)}
    samples = {ticker: _training_sample(symbol, horizon, indices, evaluation_start)
               for ticker, symbol in symbols.items()}
    designs = {ticker: design_refined_features(symbol.features, symbol.series.dates, snapshots, ticker)
               for ticker, symbol in symbols.items()}
    shape = (len(dates)-evaluation_start, len(columns))
    forecasts = {model: np.full(shape, np.nan) for model in (*CENTERS, ATR)}
    actual = np.full(shape, np.nan)
    for ticker, sample in samples.items():
        forecasts[ATR][sample.calendar_idx, columns[ticker]] = _symbol_baselines(sample)[1]
        actual[sample.calendar_idx, columns[ticker]] = sample.target[sample.eval_idx]
    for pool in ("US_FULL", "ADR_DUAL"):
        for model, centered in CENTERS.items():
            training = {}
            for ticker in universes[pool]:
                sample = samples[ticker]
                x, y = p2.normalize_orats_pool_training(
                    designs[ticker][model], sample.target, sample.train, sample.symbol.log_level, centered,
                )
                if y.size:
                    training[ticker] = (x, y)
            if not training:
                continue
            xs, ys = zip(*training.values(), strict=True)
            fit = fit_qlike_exp_ridge(np.concatenate(xs), np.concatenate(ys), ridge_lambda=RIDGE_LAMBDA)
            for ticker in training:
                sample = samples[ticker]
                forecasts[model][sample.calendar_idx, columns[ticker]] = p2.predict_orats_pool_rows(
                    fit, designs[ticker][model][sample.eval_idx], sample.symbol.log_level, centered,
                )
    return forecasts, actual


def _pooled_cones(kind, returns, sigma, ends, pools):
    if kind == GAUSS:
        return p5a.compute_fhs_cones(returns, sigma, ends, mode="gaussian")
    if kind == FHS:
        return p5b._fhs_cones(returns, sigma, ends, pools)
    quantiles = np.full((*sigma.shape, len(p5a.CONE_QUANTILES)), np.nan)
    tails = np.full((4, *sigma.shape, len(p5a.ES_ALPHAS)), np.nan)
    counts = np.zeros(sigma.shape, dtype=int)
    effective = np.zeros(sigma.shape)
    for positions in pools.values():
        result = compute_ewma_fhs_cones(returns[:, positions], sigma[:, positions], ends[:, positions])
        quantiles[:, positions] = result.quantiles
        tails[:, :, positions] = result[1:5]
        counts[:, positions] = result.history_count
        effective[:, positions] = result.effective_history
    return EWMACones(quantiles, *tails, counts, effective)


def _touch_probabilities(kind, high, low, sigma, reference, ends, steps, pools):
    if kind != EWMA_EXTREMA:
        return p5b._touch_forecast(kind, high, low, sigma, reference, ends, steps, pools)
    barriers = reference[..., None]*p5a.BARRIER_KS
    out = np.full((*sigma.shape, len(p5a.BARRIER_KS)*2), np.nan)
    for positions in pools.values():
        out[:, positions] = compute_ewma_fhs_touch_at_barriers(
            high[:, positions], low[:, positions], sigma[:, positions], ends[:, positions], barriers[:, positions],
        )
    return out


def _pilot_products(dates, data, snapshots, universes, paths, horizon):
    outcomes = p5b._evaluation_slice(paths[horizon], dates.index(EVAL_START))
    variances, actual = pilot_variances(data, snapshots, universes, dates, horizon)
    with np.errstate(invalid="ignore", over="ignore", under="ignore"):
        sigmas = {model: np.sqrt(horizon*f) for model, f in variances.items()}
    sigmas = {model: np.where(p5a._positive_finite(values), values, np.nan) for model, values in sigmas.items()}
    return outcomes, variances, actual, sigmas


def _comparison_cells(leg, pairs, losses, horizon, projected, universes, symbols, *, monitor=None):
    columns = {ticker: i for i, ticker in enumerate(symbols)}
    for candidate, baseline in pairs:
        source = baseline[0] if leg == "touch" else None
        for universe, members in universes.items():
            ix = [columns[ticker] for ticker in members]
            for metric, cand in losses[candidate, source].items():
                base = losses[baseline, source][metric]
                nats = metric in p5b.CONE_METRICS[-2:]
                mre = (p5b.MRE_FZ0_NATS if nats else p5b.MRE_REL)[universe]
                hac = p5b.hac_blind_power(base[:, ix], cand[:, ix], horizon=horizon,
                                          projected=projected, mre=mre, scale="nats" if nats else "relative")
                cell = {"leg": leg, "candidate": "+".join(candidate), "baseline": "+".join(baseline),
                        "metric": metric, "universe": universe, "horizon": horizon, **hac}
                cell.update({f"mde_abs_bonf{k}": None for k in FAMILIES})
                if source is not None:
                    cell.update(monitor=monitor, barrier_sigma_source=source)
                yield cell


def _pilot_cells(data, extrema, snapshots, universes, projection):
    dates = _nyse_dates(PILOT_START, PILOT_END)
    paths = p5a.build_excursion_targets(dates, data, extrema, admission="primary")
    pools = p5b._pools(universes, tuple(data))
    for h, path in paths.items():
        outcomes, variances, actual, sigmas = _pilot_products(dates, data, snapshots, universes, paths, h)
        projected = projection["T_oos_proj"][str(h)]
        pairs = tuple(((candidate,), (baseline,)) for candidate, baseline in QLIKE_PAIRS)
        qlike = {((model,), None): {"qlike": np.column_stack([
            p2.point_losses(realized, forecast) for realized, forecast in zip(actual.T, predicted.T, strict=True)
        ])} for model, predicted in variances.items()}
        yield from _comparison_cells("qlike", pairs, qlike, h, projected, universes, path.symbols)

        cones = {}
        realized, ends = outcomes["log_return"], outcomes["label_end"]
        for model, kind in dict.fromkeys(entry for pair in CONE_PAIRS for entry in pair):
            estimate = _pooled_cones(kind, realized, sigmas[model], ends, pools)
            cones[(model, kind), None] = p5b.cone_losses(realized, estimate)
        yield from _comparison_cells("cones", CONE_PAIRS, cones, h, projected, universes, path.symbols)

        for monitor in MONITORS:
            high, low = outcomes[f"{monitor}_max"], outcomes[f"{monitor}_min"]
            steps = h if monitor == "daily_close" else outcomes["expected_5m_steps"][:, None, None]
            touches = {}
            for source in dict.fromkeys(baseline[0] for _, baseline in TOUCH_PAIRS):
                reference = sigmas[source]
                events = p5b.touch_events(high, low, reference[..., None]*p5a.BARRIER_KS)
                comparisons = (entry for pair in TOUCH_PAIRS if pair[1][0] == source for entry in pair)
                for model, kind in dict.fromkeys(comparisons):
                    prob = _touch_probabilities(kind, high, low, sigmas[model], reference, ends, steps, pools)
                    touches[(model, kind), source] = p5b.touch_losses(events, prob)
            yield from _comparison_cells("touch", TOUCH_PAIRS, touches, h, projected, universes, path.symbols,
                                          monitor=monitor)


def _code_sha():
    own = hashlib.sha256(Path(__file__).read_text(encoding="utf-8").encode()).hexdigest()
    return compute_report_sha256({"p5d_a": own, "p5b_dependencies": p5b._code_sha()})


def _ledger_rows(report):
    shared = {key: report[key] for key in ("report_sha256", "code_sha", "data_sha256", "oos_access", "holdout_access",
                                           "max_loaded_trade_date", "max_orats_effective_date")}
    shared["recorded_at_utc"] = datetime.now(timezone.utc).isoformat()
    yield {**shared, "event": "P5D_PILOT_RUN", "n_cells": len(report["cells"]),
           "results_sha256": report["report_sha256"]}
    for cell in report["cells"]:
        yield {**shared, **cell, "event": "P5D_PILOT_CELL", "results_sha256": compute_report_sha256(cell)}


def run_pilot(intraday_catalog, orats_catalog, *, report_path=REPORT_PATH, ledger_path=LEDGER_PATH):
    report_path, ledger_path = Path(report_path), Path(ledger_path)
    if any(path.exists() or path.is_symlink() for path in (report_path, ledger_path)):
        raise FileExistsError("P5d-a pilot artifacts already exist")
    if report_path.resolve() == ledger_path.resolve():
        raise ValueError("P5d-a report and ledger must have distinct paths")
    approved = intraday.load_universes()
    universes = {name: approved[name] for name in UNIVERSES}
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data, extrema, snapshots, latest = _load_pilot_sources(intraday_catalog, orats_catalog, symbols)
    projection = p2.project_oos()
    inputs = p5b._source_hashes(data, extrema, snapshots)
    cells = list(_pilot_cells(data, extrema, snapshots, universes, projection))
    if len(cells) != 656:
        raise ValueError(f"Expected 656 pilot cells, got {len(cells)}")
    report = sanitize_strict_json({
        "schema_version": 1, "experiment": "v2-2/P5d-a", "oos_access": False, "holdout_access": False,
        "code_sha": _code_sha(), "data_sha256": compute_report_sha256(inputs), "pilot_input_sha256": inputs,
        "pilot_start": PILOT_START.isoformat(), "pilot_split": PILOT_SPLIT.isoformat(),
        "eval_start": EVAL_START.isoformat(), "pilot_end": PILOT_END.isoformat(),
        "ewma_halflife": EWMA_HALFLIFE, "sentinel_abs_max": SENTINEL_ABS_MAX,
        "min_history": MIN_HISTORY, "min_effective_history": MIN_HISTORY, "ridge_lambda": RIDGE_LAMBDA,
        "admission": "primary", "families": FAMILIES, "horizons": intraday.HORIZONS, "universes": universes,
        "mre_relative": p5b.MRE_REL, "mre_fz0_nats": p5b.MRE_FZ0_NATS, "projection": projection,
        "cells": cells, **latest,
    })
    report["report_sha256"] = compute_report_sha256(report)
    p5b._write_artifacts(report_path, ledger_path, p5b._encode_json(report, indent=2),
                         b"".join(p5b._encode_json(row) for row in _ledger_rows(report)))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", type=Path, required=True)
    parser.add_argument("--orats-catalog", type=Path, required=True)
    options = parser.parse_args()
    report = run_pilot(options.intraday_catalog, options.orats_catalog)
    print(f"P5d-a: {len(report['cells'])} blind cells, {len(report['cells'])+1} ledger rows")
    print(f"report_sha256={report['report_sha256']}")


if __name__ == "__main__":
    main()
