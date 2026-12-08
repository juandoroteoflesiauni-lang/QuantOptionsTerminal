"""Preregistered P5c walk-forward tail and first-passage validation."""

from __future__ import annotations

import argparse
from bisect import bisect_left
from dataclasses import asdict
from datetime import date, datetime, timezone
import hashlib
import json
import math
from pathlib import Path

import numpy as np
from scipy.special import ndtr
import yaml

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256, sanitize_strict_json
from validation_harness.inference import (
    cusum_drift_monitor, model_confidence_set, newey_west_se, romano_wolf_stepdown_pvals,
    whole_date_stationary_bootstrap,
)
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.oos_validation import (
    _bootstrap_args, _levels, _mean_on_common_support, _spa, paired_dm, periodic_dsr, purged_train,
)
from volatility_vrp.v2_1.power_gate import calibrate_atr14, forecast_atr14
from volatility_vrp.v2_1.purged_pbo import purged_pbo
from volatility_vrp.v2_1.qlike_exp_ridge import fit_qlike_exp_ridge
from volatility_vrp.v2_2 import fhs_bgk as p5a
from volatility_vrp.v2_2 import fhs_bgk_power_gate as p5b
from volatility_vrp.v2_2 import orats_oos_validation as p3

ROOT, RESEARCH = p5b.ROOT, p5b.RESEARCH
MANIFEST = RESEARCH / "manifests/v2_2_p5_prereg.yaml"
REPORT = RESEARCH / "reports/v2_2_p5c_oos_report.json"
LEDGER = RESEARCH / "ledger/v2_2_p5c_oos_ledger.jsonl"
MANIFEST_SHA256 = "565247d125133fbd20f7aa67bb38cdf43249a06131d83f83c8a74c69a8791c41"
PILOT_REPORT_SHA256 = "52074aa4a1168294e740a58cf55b71fa825aa50ca6c0f609aa18b1e030de83ee"
PILOT_LEDGER_SHA256 = "4a25c7b50a68d35b5f0b73d6fd9df433f914d74d595d0e54016752c50ef9d916"
CUTOFF, MAX_UTC_S, OOS_START = p3.CUTOFF, p3.MAX_UTC_S, p3.OOS_START
PILOT_START, EVAL_START = p5b.PILOT_START, p5b.EVAL_START
CC_FULL, HEXP_FULL, CC, ATR = p5b.BACKBONES
HEXP, RW = "Pool_HExp_C", p3.RW21
BACKBONES = (CC_FULL, HEXP_FULL, CC, HEXP, ATR, RW)
FHS, GAUSS = p5b.FHS, p5b.GAUSS
DRIFT, ZERO, REFLECT, EXTREMA = p5b.DRIFT, p5b.ZERO, p5b.REFLECT, p5b.EXTREMA
UNIVERSES = ("US_FULL", "US_INDEX", "SPY", "QQQ", "ADR_DUAL")
ENDPOINTS = ("cones", "bgk_eod", "fhs_intrabar")
STRICT, REL_GATE, MAX_P, MCS_MIN = 0.0, .02, .05, .10


def read_manifest(path=MANIFEST, *, pilot_report=p5b.REPORT_PATH, pilot_ledger=p5b.LEDGER_PATH):
    raw = p3._lf_bytes(path)
    digest = hashlib.sha256(raw).hexdigest()
    if digest != MANIFEST_SHA256:
        raise ValueError("P5c pre-registration SHA-256 mismatch")
    spec = yaml.safe_load(raw)
    if (spec["holdout_access"] is not False or spec["max_pit_date"] != CUTOFF.isoformat()
            or spec["max_utc_s"] != MAX_UTC_S or spec["ridge_primary"] != .01
            or spec["min_fhs_history"] != 200):
        raise HoldoutBarrierBreachError("P5c manifest violates the sealed PIT contract")
    sealed = json.loads(p3._lf_bytes(pilot_report), parse_constant=p3._reject_json_constant,
                        object_pairs_hook=p3._unique_object)
    if (sealed.pop("report_sha256", None) != PILOT_REPORT_SHA256
            or compute_report_sha256(sealed) != PILOT_REPORT_SHA256
            or sealed["holdout_access"] is not False or sealed["oos_access"] is not False):
        raise ValueError("P5b pilot report seal mismatch")
    ledger_raw = p3._lf_bytes(pilot_ledger)
    if hashlib.sha256(ledger_raw).hexdigest() != PILOT_LEDGER_SHA256 or ledger_raw.count(b"\n") != 585:
        raise ValueError("P5b pilot ledger seal mismatch")
    return spec, digest


def _load_sources(intraday_catalog, orats_catalog, symbols, through):
    p3._check_cutoff(through)
    data, snapshots = p3._load_sealed_inputs(intraday_catalog, orats_catalog, symbols, through)
    extrema = p5a.load_session_extrema(intraday_catalog, symbols, through=through)
    if any(row.trade_date > through for rows in extrema.values() for row in rows):
        raise HoldoutBarrierBreachError(f"Extrema exceed P5c vintage {through}")
    return data, extrema, snapshots


def load_observations(intraday_catalog, orats_catalog, symbols, *, through=CUTOFF):
    p3._check_cutoff(through)
    read_manifest()
    return _load_sources(intraday_catalog, orats_catalog, symbols, through)


def walk_forward(panel, universes, horizon, *, cadence=21):
    """Same block prediction and training as P3, with an independent warm-up cadence."""
    start = bisect_left(panel.dates, EVAL_START)
    oos = bisect_left(panel.dates, OOS_START)
    periods = ((start, oos), (oos, len(panel.dates)))
    out = {model: np.full((len(panel.dates)-start, len(panel.symbols)), np.nan) for model in BACKBONES}
    pools = p5b._pools(universes, panel.symbols)
    target, ends = panel.y[horizon], panel.label_end[horizon]
    audit = []
    for first, last in periods:
        for boundary in range(first, last, cadence):
            stop = min(boundary+cadence, last)
            origins = slice(boundary, stop)
            dest = slice(boundary-start, stop-start)
            train = purged_train(target[:boundary], ends[:boundary], boundary)
            levels = _levels(panel.variance, boundary)
            resolved = ends[:boundary][train]
            audit.append({"refit_date": panel.dates[boundary].isoformat(), "through": panel.dates[stop-1].isoformat(),
                          "max_label_end": panel.dates[resolved.max()].isoformat() if resolved.size else None})
            for model in BACKBONES[:4]:
                x = panel.features[model]
                centered = p3._DESIGNS[model][2]
                for members in pools.values():
                    eligible, xx, yy = p3._pool_train(x[:boundary], target[:boundary], train, levels, members, centered)
                    if eligible:
                        fit = fit_qlike_exp_ridge(xx, yy, ridge_lambda=.01)
                        out[model][dest, eligible] = p3.predict_orats_block(
                            fit, x[origins, eligible], levels[eligible], centered,
                        )
            for j, proxy in enumerate(panel.atr.T):
                valid = train[:, j] & p3._positive(proxy[:boundary])
                if valid.sum() >= 30:
                    scale = calibrate_atr14(proxy[:boundary][valid], target[:boundary, j][valid])
                    out[ATR][dest, j] = forecast_atr14(scale, proxy[origins])
            out[RW][dest] = panel.rw[origins]
    return out, audit


def _sigma(variance, horizon):
    with np.errstate(invalid="ignore", over="ignore"):
        sigma = np.sqrt(horizon*variance)
    return np.where(p3._positive(sigma), sigma, np.nan)


def _touch_products(outcomes, sigmas, pools, horizon, monitor, source, models):
    high, low = (outcomes[f"{monitor}_{side}"] for side in ("max", "min"))
    steps = horizon if monitor == "daily_close" else outcomes["expected_5m_steps"][:, None, None]
    ref = sigmas[source]
    events = p5b.touch_events(high, low, ref[..., None]*p5a.BARRIER_KS)
    probabilities = {}
    for model in models:
        backbone, kind = model.split("+")
        probabilities[model] = p5b._touch_forecast(kind, high, low, sigmas[backbone], ref,
                                                   outcomes["label_end"], steps, pools)
    return events, probabilities


def _cone_products(outcomes, sigmas, pools, models):
    realized, ends = outcomes["log_return"], outcomes["label_end"]
    out = {}
    for model in models:
        backbone, kind = model.split("+")
        sig = sigmas[backbone]
        out[model] = (p5b._fhs_cones(realized, sig, ends, pools) if kind == FHS
                      else p5a.compute_fhs_cones(realized, sig, ends, mode="gaussian"))
    return out


def _pair(losses, columns, baseline, candidate, horizon):
    daily, _ = _mean_on_common_support([losses[name][:, columns] for name in (baseline, candidate)])
    base, cand = daily.T
    stats = paired_dm(base, cand, horizon)
    return {"mean_loss_base": stats["qlike_base"], "mean_loss_candidate": stats["qlike_candidate"],
            "n_oos_dates": stats["n_oos_dates"], "rel_gain": stats["rel_gain"],
            "ci95": stats["hac"]["rel_ci95"], "dm_p": stats["hac"]["p"]}, base-cand


def _common(losses, names, columns):
    daily, count = _mean_on_common_support([losses[name][:, columns] for name in names])
    return daily, daily[count > 0]


def _mcs(losses, names, columns, horizon, spec, *, with_pbo=False):
    daily, values = _common(losses, names, columns)
    result = {"n_dates": len(values), "mean_loss": {
        name: float(values[:, i].mean()) if len(values) else math.nan for i, name in enumerate(names)
    }, "p_values": dict.fromkeys(names), "included_names": []}
    if len(values) >= 4:
        mcs = model_confidence_set(values, alpha=spec["mcs_min_p"], model_names=names,
                                   **_bootstrap_args(len(values), horizon, spec))
        result.update(asdict(mcs))
    if with_pbo:
        result["pbo"] = purged_pbo(-daily, n_blocks=spec["cscv_blocks"], purge=horizon-1,
                                    embargo=spec["embargo_sessions"]) | {
                                        "role": "NON_GATING_DIAGNOSTIC", "M_tuned": 1, "models": list(names),
                                    }
    return result


def _spa_p(losses, baseline, candidates, columns, horizon, spec):
    _, values = _common(losses, (baseline, *candidates), columns)
    if len(values) < 4:
        return math.nan
    return _spa(values[:, :1]-values[:, 1:], _bootstrap_args(len(values), horizon, spec))["p_consistent"]


def _joint(rows, diffs, spec):
    names = [f"{row['leg']}:{row['candidate']}:H={row['horizon']}" for row in rows]
    aligned = np.column_stack(diffs)
    complete = aligned[np.isfinite(aligned).all(axis=1)]
    holm = p3.holm_adjust([row["dm_p"] for row in rows])
    args = _bootstrap_args(len(complete), 5, spec)
    rw = romano_wolf_stepdown_pvals(complete, names=names, **args) if len(complete) >= 4 else None
    for row, name, p in zip(rows, names, holm, strict=True):
        row["joint_holm_p"] = p
        row["joint_rw_p"] = rw.adjusted_p_values[name] if rw else math.nan
    return {"n_aligned_dates": len(aligned), "n_common_dates": len(complete), "bootstrap": args,
            "result": asdict(rw) if rw else None}


def _finite(*values):
    return all(value is not None and math.isfinite(value) for value in values)


def promotion_verdict(leg, first, fallback, shape, first_guards, fallback_guards):
    """Apply the preregistered promotion, fallback and rejection precedence."""
    def passes(rows, checks):
        result = []
        for row, (shape_gain, shape_p) in zip(rows, checks, strict=True):
            gain, rw, holm, spa, strict, p_mcs, member = row
            if not _finite(gain, rw, holm, spa, strict, p_mcs, shape_gain, shape_p) or member is None:
                result.append(None)
            else:
                result.append(gain >= REL_GATE and max(rw, holm, spa) <= MAX_P
                              and strict > STRICT and p_mcs >= MCS_MIN and member
                              and shape_gain > 0 and shape_p <= MAX_P)
        return result

    def guards_ok(guards):
        return len(guards) == 4 and all(member for member, _ in guards) and sum(win for _, win in guards) >= 2

    neutral = ((1.0, 0.0),)*2
    if leg == "cones":
        if all(passes(first, shape)) and guards_ok(first_guards):
            return "PROMOTE_CONES_FHS"
        backup = passes(fallback, neutral)
        if all(backup) and guards_ok(fallback_guards):
            return "PROMOTE_CONES_GAUSS_FALLBACK"
        return "MIXED_CONES" if any(passes(first, neutral)+backup) else "REJECT_CONES"
    suffix = {"bgk_eod": "BGK_EOD", "fhs_intrabar": "FHS_TOUCH_INTRABAR"}[leg]
    outcomes = passes(first, shape if leg == "fhs_intrabar" else neutral)
    if all(outcomes) and guards_ok(first_guards):
        return "PROMOTE_"+suffix
    return ("REJECT_" if outcomes == [False, False] else "MIXED_")+suffix




def _mean(x):
    x = np.asarray(x)
    good = np.isfinite(x)
    return float(x[good].mean()) if good.any() else math.nan


def hac_calibration(series, horizon, *, allowance=.5, threshold=5.):
    """Z2 uses the left tail. Page CUSUM uses the HAC long-run standard deviation."""
    values = np.asarray(series, dtype=float)
    values = values[np.isfinite(values)]
    nw = newey_west_se(values, max_lag=horizon-1)
    sigma = math.sqrt(nw.long_run_variance) if nw.long_run_variance > 0 else math.nan
    result = {"n_dates": len(values), "mean": nw.mean, "sigma_hac": sigma, "t_stat": nw.t_stat,
              "p_underestimate": float(ndtr(nw.t_stat)), "p_two_sided": float(2*ndtr(-abs(nw.t_stat))),
              "first_alarm_index": None, "max_pos_cusum": math.nan, "max_neg_cusum": math.nan}
    if math.isfinite(sigma) and sigma > 1e-12:
        page = cusum_drift_monitor(values, sigma=sigma, allowance_k=allowance, threshold_h=threshold)
        result.update(first_alarm_index=page.first_alarm_index, max_pos_cusum=page.max_pos_cusum,
                      max_neg_cusum=page.max_neg_cusum, alarm_direction=page.alarm_direction)
    return result


def _daily(values):
    return _mean_on_common_support([values])[0][:, 0]


def _coverage(returns, quantiles, horizon, spec):
    result = {}
    options = spec["diagnostics"]
    for i, alpha in enumerate(p5a.CONE_QUANTILES):
        q = quantiles[..., i]
        valid = np.isfinite(returns) & np.isfinite(q)
        hits = _daily(np.where(valid, returns <= q, np.nan))
        good = np.isfinite(hits)
        errors = hits[good]-alpha
        p = math.nan
        if len(errors) >= 4:
            boot = whole_date_stationary_bootstrap(len(errors), **_bootstrap_args(len(errors), horizon, spec))
            excess = np.mean((errors-errors.mean())[boot.indices], axis=1)
            p = float((1+np.count_nonzero(np.abs(excess) >= abs(errors.mean()))) / (len(excess)+1))
        diagnostic = hac_calibration(errors, horizon, allowance=options["cusum_allowance"],
                                     threshold=options["cusum_threshold"])
        idx = diagnostic["first_alarm_index"]
        diagnostic["first_alarm_oos_index"] = int(np.flatnonzero(good)[idx]) if idx is not None else None
        result[str(alpha)] = {"hit_rate": _mean(hits), "abs_error": abs(_mean(hits)-alpha),
                              "stationary_bootstrap_p": p, "page_cusum": diagnostic}
    return result


def _cone_calibration(realized, cones, baseline, horizon, spec):
    result = {"coverage": _coverage(realized, cones.quantiles, horizon, spec), "tails": {}}
    for side in ("left", "right_reflected"):
        y = realized if side == "left" else -realized
        v, e = getattr(cones, f"var_{side}"), getattr(cones, f"es_{side}")
        bv, be = getattr(baseline, f"var_{side}"), getattr(baseline, f"es_{side}")
        for i, alpha in enumerate(p5a.ES_ALPHAS):
            var, es = v[..., i], e[..., i]
            available = np.isfinite(y) & np.isfinite(var) & np.isfinite(es)
            error = available & ((es > var) | (var >= 0.0))
            loss = p5a.fz0_loss(y, var, es, alpha)
            base = p5a.fz0_loss(y, bv[..., i], be[..., i], alpha)
            daily, _ = _mean_on_common_support([base, loss])
            result["tails"][f"{side}:{alpha}"] = {
                "fz0_gain_nats": _mean(daily[:, 0]-daily[:, 1]),
                "n_fz0_paired_dates": int(np.isfinite(daily[:, 0]).sum()),
                "n_domain_violations": int(error.sum()),
                "n_missing_forecast_on_realized": int((np.isfinite(y) & ~available).sum()),
                "z2": hac_calibration(_daily(p5a.acerbi_szekely_z2(y, var, es, alpha)), horizon),
            }
    return result


def _touch_calibration(events, probabilities, n_bins):
    boundary = (probabilities == 0) | (probabilities == 1)
    count = int((boundary & np.isfinite(events)).sum())
    rows = {}
    for j, (side, k) in enumerate((side, k) for side in ("up", "down") for k in p5a.BARRIER_KS):
        y, p = events[..., j], probabilities[..., j]
        good = np.isfinite(y) & np.isfinite(p)
        rows[f"{side}:{k}"] = {"n": int(good.sum()), "touch_rate": _mean(y[good]),
                               "mean_probability": _mean(p[good]),
                               "ece": p5a.expected_calibration_error(y, p, n_bins=n_bins)}
    return {"n_prob_boundary_nan": count, "by_barrier": rows,
            "ece": p5a.expected_calibration_error(events.ravel(), probabilities.ravel(), n_bins=n_bins)}


def earnings_and_strike(dates, symbols, snapshots):
    """Read total and ex-earnings IV from exactly the effective ORATS session."""
    positions = {day: i for i, day in enumerate(dates)}
    columns = {symbol: j for j, symbol in enumerate(symbols)}
    total, ex = np.full((2, len(dates), len(symbols)), np.nan)
    for (symbol, effective), row in snapshots.cores.items():
        if symbol in columns and effective in positions:
            total[positions[effective], columns[symbol]] = row.iv_30d_dec
            ex[positions[effective], columns[symbol]] = row.ex_ern_iv_30d_dec
    available = p3._positive(total) & p3._positive(ex)
    pre = available & (total-ex > 1e-6)
    return pre, available, total


def _strata(dates, symbols, universes, regimes, earnings, earnings_ok, spec):
    shape = regimes.shape
    masks = {}
    for name, (first, last) in spec["diagnostics"]["calendar"].items():
        span = np.array([date.fromisoformat(first) <= day <= date.fromisoformat(last) for day in dates])
        masks[name] = np.broadcast_to(span[:, None], shape)
    masks["STRESS_INVERTED"] = regimes == "STRESS_INVERTED"
    masks["NON_STRESS"] = (regimes != "UNAVAILABLE") & ~masks["STRESS_INVERTED"]
    members = {"ETF": set(universes["US_INDEX"]), "ADR": set(universes["ADR_DUAL"])}
    members["SINGLE_STOCK"] = set(universes["US_FULL"])-members["ETF"]
    for name, tickers in members.items():
        masks[name] = np.broadcast_to([symbol in tickers for symbol in symbols], shape)
    masks["PRE_EARNINGS_30D"] = earnings
    masks["EX_EARNINGS"] = earnings_ok & ~earnings
    return masks


def vol_targeting_buffered(forecast, next_log_returns, cost_bps, delta):
    forecast, actual = map(lambda x: np.asarray(x, dtype=float), (forecast, next_log_returns))
    if (forecast.shape != actual.shape or forecast.ndim not in (1, 2)
            or not _finite(delta, cost_bps) or delta < 0 or cost_bps < 0):
        raise ValueError("Invalid buffered volatility targeting inputs")
    valid = p3._positive(forecast)
    target = np.zeros_like(forecast)
    target[valid] = np.clip(.10/(math.sqrt(252)*np.sqrt(forecast[valid])), 0., 2.)
    weight, turnover = np.zeros_like(target), np.zeros_like(target)
    previous = np.zeros(target.shape[1:])
    for i, desired in enumerate(target):
        keep = (desired > 0) & (previous > 0) & (np.abs(desired-previous) <= delta*previous)
        weight[i] = np.where(keep, previous, desired)
        turnover[i] = np.abs(weight[i]-previous)
        previous = weight[i]
    with np.errstate(over="ignore", invalid="ignore"):
        gross = np.where(weight == 0, 0., weight*np.expm1(actual))
    net = gross-cost_bps*1e-4*turnover
    return {"weight": weight, "turnover": turnover, "net": np.where(np.isfinite(net), net, np.nan),
            "abstained": ~valid}


def vega_notional_var_swap(forecast, realized, strike, regime, rule, cost, wham=False):
    """Return positions and annualized decimal vol P&L with no missing-input imputation."""
    if not _finite(cost) or cost < 0:
        raise ValueError("Invalid swap transaction cost")
    f, y, k = np.broadcast_arrays(*[np.asarray(x, dtype=float) for x in (forecast, realized, strike)])
    if wham:
        k = k*math.sqrt(252/365)
    vol = np.sqrt(252*np.where(p3._positive(f), f, np.nan))
    valid_strike = p3._positive(k)
    if rule == "UNCONDITIONAL_SHORT":
        position = np.where(valid_strike, -1., np.nan)
    elif rule == "FORECAST_SIGNED":
        position = np.where(valid_strike, np.sign(vol-k), np.nan)
    elif rule == "VRP_SHORT_GATED":
        labels = np.broadcast_to(regime, f.shape)
        position = np.where(valid_strike & np.isfinite(vol),
                            -((vol < k) & (labels != "STRESS_INVERTED")).astype(float), np.nan)
    else:
        raise ValueError("Unknown variance swap rule")
    good = valid_strike & np.isfinite(y) & (y >= 0) & np.isfinite(position)
    net = np.full(f.shape, np.nan)
    net[good] = position[good]*(252*y[good]-k[good]**2)/(2*k[good])-np.abs(position[good])*cost
    return position, net


def _swap_summary(panel, forecasts, regimes, strike, start, membership, spec):
    config = spec["economics"]
    rows = []
    for h, models in forecasts.items():
        sets = [(universe, columns, start, strike, config["proxy_strike"])
                for universe, columns in membership.items()]
        if h == 5:
            columns = [panel.symbols.index(ticker) for ticker in config["wham_symbols"] if ticker in panel.symbols]
            if columns:
                sets.append(("WHAM_3ETF", columns, bisect_left(panel.dates, p3.WHAM_START),
                             panel.orats["wham_iv_d5_252"], "wham_exact_5d"))
        for universe, columns, first, strikes, tenor in sets:
            t = slice(first, None)
            for model in p5b.BACKBONES:
                for rule in config["swap_rules"]:
                    for cost in config["swap_cost_decimal"]:
                        position, pnl = vega_notional_var_swap(
                            models[model][first-start:, columns], panel.y[h][t, columns], strikes[t, columns],
                            regimes[t, columns], rule, cost,
                        )
                        for sampling, daily, lag in (("nonoverlapping", _daily(pnl[::h])*100, 0),
                                                     ("daily_1_over_H", _daily(pnl)*(100/h), h-1)):
                            valid = np.isfinite(daily)
                            nw = newey_west_se(daily[valid], max_lag=lag)
                            active = position[::h] if sampling == "nonoverlapping" else position
                            realized = pnl[::h] if sampling == "nonoverlapping" else pnl
                            rows.append({"vehicle": config["swap_vehicle"], "strike": tenor, "universe": universe,
                                         "horizon": h, "model": model, "rule": rule, "cost_vol_points": 100*cost,
                                         "sampling": sampling, "n_dates": int(valid.sum()),
                                         "n_active": int((np.isfinite(realized) & (np.abs(active)>0)).sum()),
                                         "mean_net_vol_points": _mean(daily), "hac_lag": lag, "hac_se": nw.se})
    return rows


def _buffer_summary(panel, forecasts, start, membership, spec):
    config = spec["economics"]
    products = {}
    for h, models in forecasts.items():
        for cost in config["costs_bps"]:
            for delta in config["buffers"]:
                sleeves = {model: vol_targeting_buffered(f[:-1], panel.close_log_returns[start+1:], cost, delta)
                           for model, f in models.items()}
                for universe, columns in membership.items():
                    products[universe, h, cost, delta] = {
                        model: (rows["net"][:, columns].mean(axis=1), rows["turnover"][:, columns].mean(axis=1))
                        for model, rows in sleeves.items()
                    }
    sharpes = []
    m = sum(map(len, products.values()))
    for models in products.values():
        for net, _ in models.values():
            x = net[np.isfinite(net)]
            if x.size >= 2 and (sd := float(x.std(ddof=1))) > 1e-12:
                sharpes.append(float(x.mean())/sd)
    result = []
    for (universe, h, cost, delta), models in products.items():
        for model, (net, turnover) in models.items():
            comparisons = {}
            for peer in (CC, ATR):
                peer_net, peer_turnover = models[peer]
                common = np.isfinite(net) & np.isfinite(peer_net)
                comparisons[peer] = {"n_dates": int(common.sum()),
                                     "incremental_utility_bps_year": 252*10000*_mean(net[common]-peer_net[common]),
                                     "mean_turnover": p3.mean_turnover(turnover, net, peer_net),
                                     "mean_turnover_baseline": p3.mean_turnover(peer_turnover, peer_net, net)}
            result.append({"universe": universe, "horizon": h, "cost_bps": cost, "buffer": delta, "model": model,
                           "mean_turnover": p3.mean_turnover(turnover, net), "annualized_net_bps": 252*10000*_mean(net),
                           "n_dates": int(np.isfinite(net).sum()), "comparisons": comparisons,
                           "dsr": periodic_dsr(net, m, sharpes)})
    return {"n_trials": m, "n_finite_trial_sharpes": len(sharpes), "cells": result}




def _touch_zoo():
    return tuple(f"{model}+{kind}" for model in BACKBONES
                 for kind in ((DRIFT, ZERO, REFLECT, EXTREMA) if model not in (ATR, RW) else (REFLECT,)))


def _cone_zoo():
    return tuple(f"{model}+{kind}" for model in BACKBONES
                 for kind in ((FHS, GAUSS) if model not in (ATR, RW) else (GAUSS,)))


def _slice_cone(cone, row, cols):
    return p5a.FHSCones(*(values[row, :][:, cols] for values in cone))


def _mcs_member(zoo, name):
    return name in zoo["included_names"] and _finite(zoo["p_values"][name]) and zoo["p_values"][name] >= MCS_MIN


def _gate_input(row):
    return tuple(row[key] for key in ("rel_gain", "joint_rw_p", "joint_holm_p", "spa_p",
                                      "strict_margin", "confirmatory_mcs_p", "in_confirmatory_mcs"))


def _stratified_result(losses, candidate, baseline, membership, strata, horizon, leg):
    result = []
    for universe, cols in membership.items():
        for key, mask in strata.items():
            values = {name: np.where(mask, losses[name], np.nan) for name in (candidate, baseline)}
            statistics, _ = _pair(values, cols, baseline, candidate, horizon)
            result.append({"leg": leg, "horizon": horizon, "universe": universe, "stratum": key,
                           "candidate": candidate, "baseline": baseline, **statistics})
    return result


def _zoo_results(confirmatory_losses, exploratory_losses, confirmatory_names, membership, h, spec):
    result = {}
    explore_names = tuple(exploratory_losses)
    for key, columns in membership.items():
        result[key] = {
            "confirmatory": _mcs(confirmatory_losses, confirmatory_names, columns, h, spec,
                                 with_pbo=key in ("US_FULL", "ADR_DUAL")),
            "exploratory": _mcs(exploratory_losses, explore_names, columns, h, spec),
        }
    return result


def _guardrail_rows(zoo, candidate, atr_baseline, horizon, leg):
    result = []
    for universe in ("SPY", "QQQ"):
        entry = zoo[universe]["confirmatory"]
        m = entry["mean_loss"]
        result.append({"leg": leg, "candidate": candidate, "horizon": horizon, "universe": universe,
                       "mcs_p": entry["p_values"][candidate], "in_mcs": _mcs_member(entry, candidate),
                       "strict_atr_win": m[candidate] < m[atr_baseline], "mean_loss": m[candidate],
                       "mean_loss_atr": m[atr_baseline], "n_dates": entry["n_dates"]})
    return result


def _collect_comparisons(leg, comparisons, zoo, thresholds, spa_models, membership, h, spec):
    scores, shapes = [], []
    cols = membership["US_FULL"]
    primary_mcs = zoo["US_FULL"]["confirmatory"]
    means = primary_mcs["mean_loss"]
    baseline = thresholds["baseline"]
    for model in thresholds["candidates"]:
        pair, differential = _pair(comparisons, cols, baseline, model, h)
        strict = np.array([means[peer]-means[model] for peer in thresholds["strict_baselines"]])
        scores.append({"leg": leg, "horizon": h, "candidate": model, "baseline": baseline, **pair,
                       "confirmatory_mcs_p": primary_mcs["p_values"][model],
                       "exploratory_mcs_p": zoo["US_FULL"]["exploratory"]["p_values"][model],
                       "in_confirmatory_mcs": _mcs_member(primary_mcs, model),
                       "strict_margin": float(strict.min()),
                       "spa_p": _spa_p(comparisons, baseline, spa_models, cols, h, spec)})
        shapes.append(differential)
    return scores, shapes


def _finish_inference(primary, diffs, contrasts, guardrails, spec):
    if len(primary) != spec["joint_fwer_K"]:
        raise ValueError("Unexpected global confirmatory family")
    joint = _joint(primary, diffs, spec)
    local = {}
    for leg in ENDPOINTS:
        candidates = tuple(dict.fromkeys(row["candidate"] for row in primary if row["leg"] == leg))
        for model in candidates:
            indices = [i for i, row in enumerate(primary) if row["leg"] == leg and row["candidate"] == model]
            diagnostic = [primary[i].copy() for i in indices]
            local[f"{leg}:{model}"] = _joint(diagnostic, [diffs[i] for i in indices], spec)
            for i, row in zip(indices, diagnostic, strict=True):
                primary[i].update(local_holm_p=row["joint_holm_p"], local_rw_p=row["joint_rw_p"])
    for key, values in contrasts.items():
        for row, p in zip(values, p3.holm_adjust([row["dm_p"] for row in values]), strict=True):
            row["holm_p"] = p
    verdicts = {}
    for leg in ENDPOINTS:
        candidates = tuple(dict.fromkeys(row["candidate"] for row in primary if row["leg"] == leg))

        def inputs(model):
            return [_gate_input(row) for row in primary if row["leg"] == leg and row["candidate"] == model]

        def checks(model):
            return [(row["in_mcs"], row["strict_atr_win"]) for row in guardrails
                    if row["leg"] == leg and row["candidate"] == model]

        shape = [(row["rel_gain"], row["holm_p"]) for row in contrasts.get(leg, ())]
        fallback = candidates[1] if len(candidates) == 2 else None
        verdicts[leg] = promotion_verdict(leg, inputs(candidates[0]), inputs(fallback), shape,
                                          checks(candidates[0]), checks(fallback))
    return {"primary": primary, "joint_fwer": joint, "local_fwer": local, "contrasts": contrasts,
            "guardrails": guardrails, "verdicts": verdicts}


def _summarize(data, extrema, snapshots, universes, spec, *, through=CUTOFF):
    panel = p3.build_panel(data, snapshots, through, "primary")
    paths = p5a.build_excursion_targets(panel.dates, data, extrema, admission="primary")
    pools = p5b._pools(universes, panel.symbols)
    membership = {name: [panel.symbols.index(symbol) for symbol in cols] for name, cols in universes.items()}
    cut = bisect_left(panel.dates, EVAL_START)
    start = bisect_left(panel.dates, OOS_START)
    oos = slice(start-cut, None)
    pre_earnings, earnings_ok, strike = earnings_and_strike(panel.dates, panel.symbols, snapshots)
    options = spec["diagnostics"]
    regimes = p3.vrp_regimes(panel.orats["log_vrp_20d"], panel.orats["contango"], options["vrp_min_history"])
    strata = _strata(panel.dates[start:], panel.symbols, universes, regimes[start:],
                      pre_earnings[start:], earnings_ok[start:], spec)
    primary, diffs, guards, stratified = [], [], [], []
    contrasts = {"cones": [], "fhs_intrabar": []}
    cone_cal, touch_cal, forecasts, audits, zoos = {}, {}, {}, {}, {}
    config = spec["cones"]
    touch_rules = spec["touch_rules"]
    for h, path in paths.items():
        f, audits[h] = walk_forward(panel, universes, h, cadence=spec["refit_cadence_sessions"])
        forecasts[h] = {name: values[oos] for name, values in f.items()}
        sigmas = {name: _sigma(values, h) for name, values in f.items()}
        outcomes = p5b._evaluation_slice(path, cut)
        realized = outcomes["log_return"][oos]
        cones = _cone_products(outcomes, sigmas, pools, _cone_zoo())
        cone_losses = {model: p5b.cone_losses(realized, _slice_cone(cone, oos, slice(None)))
                       for model, cone in cones.items()}
        pinball = {name: metrics[config["metric"]] for name, metrics in cone_losses.items()}
        zoo = _zoo_results(pinball, pinball, config["confirmatory_mcs"], membership, h, spec)
        zoos[h] = {"cones": zoo}
        rows, values = _collect_comparisons("cones", pinball, zoo, config, config["spa_candidates"], membership, h, spec)
        primary.extend(rows)
        diffs.extend(values)
        fhs, gaussian = config["candidates"]
        winkler = {name: cone_losses[name][config["shape_metric"]] for name in (fhs, gaussian)}
        shape, _ = _pair(winkler, membership["US_FULL"], gaussian, fhs, h)
        contrasts["cones"].append({"horizon": h, **shape})
        for model in config["candidates"]:
            guards.extend(_guardrail_rows(zoo, model, config["baseline"], h, "cones"))
            stratified.extend(_stratified_result(pinball, model, config["baseline"], membership, strata, h, "cones"))
        cone_cal[h] = {name: {model: _cone_calibration(realized[:, cols], _slice_cone(cones[model], oos, cols),
                                                       _slice_cone(cones[config["baseline"]], oos, cols), h, spec)
                              for model in config["candidates"]}
                       for name, cols in membership.items()}

        touch_cal[h] = {}
        for monitor in p5b.MONITORS:
            endpoint = {"daily_close": "bgk_eod", "hl_5m": "fhs_intrabar"}.get(monitor)
            shared_events, shared_probs = _touch_products(outcomes, sigmas, pools, h, monitor, ATR, _touch_zoo())
            shared_events = shared_events[oos]
            shared_probs = {name: p[oos] for name, p in shared_probs.items()}
            scores = {name: p5b.touch_losses(shared_events, prob) for name, prob in shared_probs.items()}
            brier = {name: loss["mean_brier_8b"] for name, loss in scores.items()}
            logloss = {name: loss["mean_logloss_8b"] for name, loss in scores.items()}
            bins = options["ece_bins"]
            touch_cal[h][monitor] = {
                "barrier_sigma_source": ATR,
                "universes": {u: {model: _touch_calibration(shared_events[:, cols], prob[:, cols], bins)
                                  for model, prob in shared_probs.items()} for u, cols in membership.items()},
            }
            if endpoint is None:
                zoos[h][monitor] = {name: {"exploratory": _mcs(brier, tuple(brier), cols, h, spec),
                                          "cross_backbone_logloss": _mcs(logloss, tuple(logloss), cols, h, spec)}
                                     for name, cols in membership.items()}
                continue
            rules = spec[endpoint]
            candidate = rules["candidate"]
            baseline = touch_rules["part_a_baseline"]
            events, probs = _touch_products(outcomes, sigmas, pools, h, monitor, CC_FULL,
                                             (baseline, *rules["spa_candidates"]))
            a = {name: p5b.touch_losses(events[oos], prob[oos])["mean_logloss_8b"] for name, prob in probs.items()}
            zoo = _zoo_results(brier, brier, rules["confirmatory_mcs"], membership, h, spec)
            touch_cal[h][monitor]["same_backbone"] = {
                "barrier_sigma_source": CC_FULL,
                "universes": {u: {model: _touch_calibration(events[oos][:, cols], prob[oos][:, cols], bins)
                                  for model, prob in probs.items()} for u, cols in membership.items()},
            }
            for name, cols in membership.items():
                zoo[name]["cross_backbone_logloss"] = _mcs(logloss, tuple(logloss), cols, h, spec)
            zoos[h][endpoint] = zoo
            thresholds = {"candidates": (candidate,), "baseline": baseline, "strict_baselines": touch_rules["strict_baselines"]}
            rows, values = _collect_comparisons(endpoint, a, zoo, thresholds, rules["spa_candidates"], membership, h, spec)
            primary.extend(rows)
            diffs.extend(values)
            atr_baseline = f"{ATR}+{REFLECT}"
            guards.extend(_guardrail_rows(zoo, candidate, atr_baseline, h, endpoint))
            stratified.extend(_stratified_result(a, candidate, baseline, membership, strata, h, endpoint))
            if endpoint == "fhs_intrabar":
                contrast, _ = _pair(a, membership["US_FULL"], rules["additional_contrast"], candidate, h)
                contrasts[endpoint].append({"horizon": h, **contrast})

    report = _finish_inference(primary, diffs, contrasts, guards, spec)
    report.update(zoo=zoos, stratification=stratified, calibration={"cones": cone_cal, "touch": touch_cal},
                  refit_audit=audits, n_oos_calendar_dates=len(panel.dates)-start,
                  economics={"promotion_gate": False,
                             "variance_swaps": _swap_summary(panel, forecasts, regimes, strike, start, membership, spec),
                             "buffered_vol_targeting": _buffer_summary(panel, forecasts, start, membership, spec)})
    return report


def _code_sha():
    paths = (Path(__file__), Path(p3.__file__), Path(purged_pbo.__code__.co_filename),
             Path(newey_west_se.__code__.co_filename))
    parts = {p.resolve().relative_to(ROOT).as_posix(): hashlib.sha256(
        p.read_text(encoding="utf-8").encode(),
    ).hexdigest() for p in paths}
    parts["p5b_transitive_code"] = p5b._code_sha()
    parts["p3_transitive_code"] = p3._code_sha()
    return compute_report_sha256(parts)


def _ledger_rows(report):
    stamp = datetime.now(timezone.utc).isoformat()
    shared = {k: report[k] for k in ("experiment_id", "report_sha256", "manifest_sha256", "code_sha", "data_sha256",
                                     "holdout_access", "max_loaded_trade_date", "max_orats_effective_date")}
    yield {**shared, "event": "P5C_RUN", "recorded_at_utc": stamp, "n_primary": len(report["primary"]),
           "results_sha256": report["report_sha256"]}
    for row in report["primary"]:
        yield {**shared, "event": "P5C_PRIMARY", "recorded_at_utc": stamp, "leg": row["leg"],
               "candidate": row["candidate"], "horizon": row["horizon"], "results_sha256": compute_report_sha256(row)}
    for leg, verdict in report["verdicts"].items():
        yield {**shared, "event": "P5C_VERDICT", "recorded_at_utc": stamp, "leg": leg, "verdict": verdict,
               "results_sha256": compute_report_sha256({"leg": leg, "verdict": verdict})}


def run_oos(intraday_catalog, orats_catalog, *, manifest_path=MANIFEST, report_path=REPORT, ledger_path=LEDGER):
    report_path, ledger_path = Path(report_path), Path(ledger_path)
    if any(path.exists() or path.is_symlink() for path in (report_path, ledger_path)):
        raise FileExistsError("P5c artifacts already exist")
    if report_path.resolve() == ledger_path.resolve():
        raise ValueError("P5c report and ledger must have distinct paths")
    spec, seal = read_manifest(manifest_path)
    approved = intraday.load_universes()
    universes = {name: approved[name] for name in UNIVERSES}
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data, extrema, snapshots = _load_sources(intraday_catalog, orats_catalog, symbols, CUTOFF)
    latest = max(row.trade_date for source in (data, extrema) for rows in source.values() for row in rows)
    last_orats = max(day for kind in (snapshots.cores, snapshots.summaries, snapshots.wham) for _, day in kind)
    input_shas = p5b._source_hashes(data, extrema, snapshots)
    report = sanitize_strict_json({
        "schema_version": 1, "experiment_id": spec["experiment_id"], "holdout_access": False, "oos_access": True,
        "max_pit_date": CUTOFF.isoformat(), "max_utc_s": MAX_UTC_S,
        "forecast_first_date": OOS_START.isoformat(), "forecast_last_date": CUTOFF.isoformat(),
        "max_loaded_trade_date": latest.isoformat(), "max_orats_effective_date": last_orats.isoformat(),
        "manifest_sha256": seal, "pilot_report_sha256": PILOT_REPORT_SHA256, "pilot_ledger_sha256": PILOT_LEDGER_SHA256,
        "code_sha": _code_sha(), "input_sha256": input_shas, "data_sha256": compute_report_sha256(input_shas),
        "universes": universes, "preregistration": spec, **_summarize(data, extrema, snapshots, universes, spec),
    })
    report["report_sha256"] = compute_report_sha256(report)
    p5b._write_artifacts(report_path, ledger_path, p5b._encode_json(report, indent=2),
                         b"".join(p5b._encode_json(row) for row in _ledger_rows(report)))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", type=Path, required=True)
    parser.add_argument("--orats-catalog", type=Path, required=True)
    args = parser.parse_args()
    report = run_oos(args.intraday_catalog, args.orats_catalog)
    for leg, verdict in report["verdicts"].items():
        print(f"{leg} {verdict}")
    print(f"report_sha256={report['report_sha256']}")


if __name__ == "__main__":
    main()
