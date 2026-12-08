"""Preregistered ORATS-VRP-V2 validation with the final holdout sealed."""

from __future__ import annotations

import argparse
from bisect import bisect_left
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import date, datetime, timezone
import hashlib
import json
import math
from pathlib import Path
from uuid import uuid4

import numpy as np
import yaml

from validation_harness import HoldoutBarrierBreachError, compute_report_sha256, sanitize_strict_json
from validation_harness.inference import model_confidence_set, romano_wolf_stepdown_pvals
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.ledger import PilotLedger
from volatility_vrp.v2_1.oos_validation import (
    _active, _bootstrap_args, _duan_block, _duan_rows, _guard_observations, _levels, _mean_on_common_support,
    _pointwise_loss, _positive_exp, _spa, config_name, holm_adjust as _holm_adjust, inner_folds, paired_dm,
    periodic_dsr, purged_train,
    vol_targeting as _symbol_vol_targeting,
)
from volatility_vrp.v2_1.panel_hexp import POOL_BY_UNIVERSE, POOL_LOG_HAR, build_hexp_features
from volatility_vrp.v2_1.power_gate import ATR14, LOG_HAR, PILOT_START, RW21, _nyse_dates, calibrate_atr14, forecast_atr14
from volatility_vrp.v2_1.purged_pbo import purged_pbo
from volatility_vrp.v2_1.qlike_exp_ridge import QlikeExpRidgeFit, _design_matrix, fit_qlike_exp_ridge
from volatility_vrp.v2_2.orats_features import (
    OratsSnapshots, build_orats_features, classify_vrp_v2_regimes, compute_forecast_log_vrp, load_orats_snapshots,
)
from volatility_vrp.v2_2.orats_power_gate import (
    LEDGER_PATH as PILOT_LEDGER, REPORT_PATH as PILOT_REPORT, _DESIGNS, _code_sha as _dependency_sha,
    _pilot_data_hashes, design_orats_features, normalize_orats_pool_training,
)


ROOT = Path(__file__).resolve().parents[5]
RESEARCH = ROOT / "research/volatility_vrp"
MANIFEST = RESEARCH / "manifests/v2_2_prereg.yaml"
REPORT = RESEARCH / "reports/v2_2_p3_oos_report.json"
LEDGER = RESEARCH / "ledger/v2_2_p3_oos_ledger.jsonl"
MANIFEST_SHA256 = "6b9dceba1c46309951a107c0efbcbf116d6c354f31aebf75b3c653ab7fad6d3c"
PILOT_REPORT_SHA256 = "9a497ebbcfb6e4d560460badac11407e5c8953ad95830a1bbe16bcd8d86e71a9"
PILOT_LEDGER_SHA256 = "1c694d0306cdfcbc1a90884c13ab5b2f4e904a1d5099e42702a9310e27e57b5f"
CUTOFF = intraday.MAX_TRADE_DATE
MAX_UTC_S = intraday.MAX_UTC_S
OOS_START = date(2022, 2, 16)
WHAM_START = date(2023, 1, 4)
RIDGES = (0.001, 0.01, 0.1, 1.0)
PRIMARY = "Pool_C_C_ORATS_IV"
PRIMARY_BASE = "Pool_C_C"
BASELINES = (POOL_LOG_HAR, LOG_HAR, ATR14, RW21)
CV_MODELS = ("Pool_C_C", "Pool_C_C_ORATS_IV", "Pool_HExp_C", "Pool_HExp_C_ORATS_IV")
ZOO = (*_DESIGNS, *(name + "_CV" for name in CV_MODELS), *BASELINES)
POOLED_CONFIGS = tuple(config_name(model, ridge) for model in _DESIGNS for ridge in RIDGES)
_ORATS_FIELDS = (
    "or_iv_xern_20d_dec", "contango", "log_vrp_20d", "wham_iv_d5_252", "wham_iv_exmacro_d5_252",
    "log_vrp_5d_wham_exmacro", "log_vrp_5d_wham_raw", "wham_implied_vs_hv_d5",
    "wham_implied_vs_realized_d5", "wham_contango10d",
)
_REGIMES = ("STRESS_INVERTED", "COMPRESSED_VRP", "NEUTRAL_VRP", "ELEVATED_VRP")


def _lf_bytes(path: Path) -> bytes:
    raw = path.read_bytes()
    if b"\r" in raw or not raw.endswith(b"\n"):
        raise ValueError(f"Expected LF artifact: {path.name}")
    return raw


def _reject_json_constant(value):
    raise ValueError(f"Non-JSON numeric constant in P2 report: {value}")


def _unique_object(items):
    parsed = dict(items)
    if len(parsed) != len(items):
        raise ValueError("Duplicate JSON field in P2 report")
    return parsed


def read_manifest(path: Path = MANIFEST, *, pilot_report: Path = PILOT_REPORT,
                  pilot_ledger: Path = PILOT_LEDGER) -> tuple[dict, str]:
    raw = _lf_bytes(path)
    digest = hashlib.sha256(raw).hexdigest()
    if digest != MANIFEST_SHA256:
        raise ValueError("P3 pre-registration SHA-256 mismatch")
    spec = yaml.safe_load(raw)
    if (spec["holdout_access"] is not False or spec["max_pit_date"] != CUTOFF.isoformat()
            or spec["max_utc_s"] != MAX_UTC_S or spec["ridge_grid"] != list(RIDGES)):
        raise HoldoutBarrierBreachError("P3 manifest and sealed PIT contract disagree")
    pilot = json.loads(_lf_bytes(pilot_report), parse_constant=_reject_json_constant, object_pairs_hook=_unique_object)
    if (pilot.pop("report_sha256", None) != PILOT_REPORT_SHA256 or compute_report_sha256(pilot) != PILOT_REPORT_SHA256
            or pilot["holdout_access"] is not False or pilot["oos_access"] is not False):
        raise ValueError("P2 report seal mismatch")
    ledger_raw = _lf_bytes(pilot_ledger)
    if hashlib.sha256(ledger_raw).hexdigest() != PILOT_LEDGER_SHA256 or ledger_raw.count(b"\n") != 1981:
        raise ValueError("P2 ledger seal mismatch")
    return spec, digest


def _check_cutoff(through: date) -> None:
    if through > CUTOFF:
        raise HoldoutBarrierBreachError(f"Requested {through} beyond P3 cutoff {CUTOFF}")


def _guard_sources(data, snapshots, through: date) -> None:
    _check_cutoff(through)
    _guard_observations(data, through)
    for table in (snapshots.cores, snapshots.summaries, snapshots.wham):
        for (_, effective), row in table.items():
            if not row.source_trade_date < effective <= through:
                raise HoldoutBarrierBreachError(f"ORATS vintage exceeds or contradicts P3 cutoff {through}")


def _load_sealed_inputs(intraday_catalog, orats_catalog, symbols, through):
    data = intraday.load_intraday_observations(intraday_catalog, symbols=symbols, through=through)
    snapshots = load_orats_snapshots(orats_catalog, symbols=symbols, through=through)
    _guard_sources(data, snapshots, through)
    return data, snapshots


def load_observations(intraday_catalog, orats_catalog, symbols: Sequence[str], *, through: date = CUTOFF):
    _check_cutoff(through)
    read_manifest()
    return _load_sealed_inputs(intraday_catalog, orats_catalog, symbols, through)


@dataclass(frozen=True)
class Panel:
    dates: tuple[date, ...]
    symbols: tuple[str, ...]
    features: Mapping[str, np.ndarray]
    variance: np.ndarray
    close_log_returns: np.ndarray
    atr: np.ndarray
    rw: np.ndarray
    y: Mapping[int, np.ndarray]
    label_end: Mapping[int, np.ndarray]
    orats: Mapping[str, np.ndarray]
    wham_present: np.ndarray


def build_panel(data, snapshots: OratsSnapshots, through: date, admission: str) -> Panel:
    _guard_sources(data, snapshots, through)
    dates = _nyse_dates(PILOT_START, through)
    positions = {day: i for i, day in enumerate(dates)}
    shape = len(dates), len(data)
    variance, close_returns, atr, rw = np.full((4, *shape), np.nan)
    features = {name: np.full((*shape, 9 + len(extra)), np.nan) for name, (_, extra, _) in _DESIGNS.items()}
    features["Pool_C_A"] = np.full((*shape, 3), np.nan)
    orats = {key: np.full(shape, np.nan) for key in _ORATS_FIELDS}
    wham_present = np.zeros(shape, dtype=bool)
    y = {h: np.full(shape, np.nan) for h in intraday.HORIZONS}
    ends = {h: np.full(shape, -1, dtype=int) for h in intraday.HORIZONS}
    for j, (ticker, observations) in enumerate(data.items()):
        series = intraday.build_intraday_features(observations, admission=admission)
        idx = np.array([positions[day] for day in series.dates], dtype=int)
        total = {row.trade_date: row.rv.total for row in observations if row.rv is not None}
        observed = np.array([total.get(day, math.nan) for day in series.dates])
        finite_zero = np.isfinite(observed) & (series.rv_intraday + series.overnight_sq == 0.0)
        hexp = build_hexp_features(series, np.where(finite_zero, 0.0, series.rv_total))
        metrics = build_orats_features(series, snapshots, symbol=ticker)
        for model, x in design_orats_features({"Pool_HExp_C": hexp, "Pool_C_C": series.c_c}, metrics).items():
            features[model][idx, j] = x
        features["Pool_C_A"][idx, j] = series.c_a
        variance[idx, j], close_returns[idx, j] = series.rv_total, series.r_cc
        atr[idx, j], rw[idx, j] = series.atr14_var_proxy, series.rw21_rv
        for name in _ORATS_FIELDS[:-2]:
            orats[name][idx, j] = getattr(metrics, name)
        for day in series.dates:
            wham = snapshots.wham.get((ticker, day))
            if wham is not None:
                i = positions[day]
                wham_present[i, j] = True
                orats["wham_implied_vs_realized_d5"][i, j] = wham.impliedVsRealized_d5
                orats["wham_contango10d"][i, j] = wham.contango10d
        for h, target in series.targets.items():
            good = target.valid & (target.label_end_idx >= 0) & (target.label_end_idx < len(idx))
            y[h][idx[good], j] = target.variance[good]
            ends[h][idx[good], j] = idx[target.label_end_idx[good]]
    return Panel(dates, tuple(data), features, variance, close_returns, atr, rw, y, ends, orats, wham_present)


def _positive(x):
    return np.isfinite(x) & (x > 0)


def _pool_train(x, y, train, levels, members, centered_cols):
    eligible, design, target = [], [], []
    for j in members:
        xx, yy = normalize_orats_pool_training(x[:, j], y[:, j], train[:, j], levels[j], centered_cols)
        if yy.size:
            eligible.append(j)
            design.append(xx)
            target.append(yy)
    if not eligible:
        return [], np.empty((0, x.shape[-1])), np.empty(0)
    return eligible, np.concatenate(design), np.concatenate(target)


def predict_orats_block(fit: QlikeExpRidgeFit, features, levels, centered_cols):
    out = np.full(features.shape[:2], np.nan)
    if fit.reason is not None:
        return out
    x = features.copy()
    with np.errstate(over="ignore", invalid="ignore"):
        x[..., tuple(centered_cols)] -= levels[None, :, None]
        row_levels = np.broadcast_to(levels, out.shape)
        valid = np.isfinite(x).all(axis=2) & np.isfinite(row_levels)
        design = _design_matrix(x[valid], fit.feature_mean, fit.feature_std)
        # Each matmul is a one-row prediction, identical to P2's isolated dot products.
        eta = (design[:, None, :] @ fit.beta).ravel()
    out[valid] = _positive_exp(eta, row_levels[valid])
    return out


def select_ridge(panel: Panel, model: str, members: Sequence[int], horizon: int, boundary: int,
                 ridges: Sequence[float] = RIDGES) -> float:
    x, y, ends = panel.features[model], panel.y[horizon], panel.label_end[horizon]
    centered = _DESIGNS[model][2]
    usable_dates = []
    for start, stop in inner_folds(boundary, horizon):
        levels = _levels(panel.variance, start)
        train = purged_train(y[:start], ends[:start], start)
        eligible, xx, yy = _pool_train(x[:start], y[:start], train, levels, members, centered)
        if not eligible:
            continue
        actual = np.where(ends[start:stop, eligible] < boundary, y[start:stop, eligible], np.nan)
        evaluation = x[start:stop, eligible]
        losses = [_pointwise_loss(actual, predict_orats_block(fit_qlike_exp_ridge(xx, yy, ridge_lambda=ridge),
                                                              evaluation, levels[eligible], centered))
                  for ridge in ridges]
        rows, counts = _mean_on_common_support(losses)
        if counts.any():
            usable_dates.append(rows[counts > 0])
    if not usable_dates:
        return math.nan
    scores = np.concatenate(usable_dates).mean(axis=0)
    return largest_best_ridge(ridges, scores)


def largest_best_ridge(ridges: Sequence[float], scores: Sequence[float]) -> float:
    finite = [(score, ridge) for ridge, score in zip(ridges, scores, strict=True) if math.isfinite(score)]
    return min(finite, key=lambda pair: (pair[0], -pair[1]))[1] if finite else math.nan


def walk_forward(panel: Panel, universes, horizon: int, *, primary: bool, cadence: int = 21):
    start = bisect_left(panel.dates, OOS_START)
    shape = len(panel.dates) - start, len(panel.symbols)
    models = (*POOLED_CONFIGS, *(name + "_CV" for name in CV_MODELS)) if primary else tuple(_DESIGNS)
    forecast = {model: np.full(shape, np.nan) for model in (*models, *BASELINES)}
    positions = {ticker: j for j, ticker in enumerate(panel.symbols)}
    pools = {pool: [positions[t] for t in universes.get(pool, ()) if t in positions] for pool in ("US_FULL", "ADR_DUAL")}
    y, ends = panel.y[horizon], panel.label_end[horizon]
    audit = []
    har = panel.features["Pool_C_A"]
    for boundary in range(start, len(panel.dates), cadence):
        stop = min(boundary + cadence, len(panel.dates))
        origin = slice(boundary, stop)
        output = slice(boundary - start, stop - start)
        train = purged_train(y[:boundary], ends[:boundary], boundary)
        levels = _levels(panel.variance, boundary)
        resolved = ends[:boundary][train]
        refit = {"refit_date": panel.dates[boundary].isoformat(), "eval_through": panel.dates[stop - 1].isoformat(),
                 "n_resolved": int(train.sum()), "max_resolved_date": panel.dates[resolved.max()].isoformat()
                 if resolved.size else None, "cv_ridge": {}, "pool_eligible": {}}
        audit.append(refit)
        for pool, members in pools.items():
            if not members:
                continue
            eligible, xx, yy = _pool_train(har[:boundary], y[:boundary], train, levels, members, (0, 1, 2))
            if eligible:
                forecast[POOL_LOG_HAR][output, eligible] = _duan_block(xx, yy, har[origin, eligible], levels[eligible])
            for model, (_, _, centered) in _DESIGNS.items():
                x = panel.features[model]
                eligible, xx, yy = _pool_train(x[:boundary], y[:boundary], train, levels, members, centered)
                refit["pool_eligible"][f"{pool}:{model}"] = [panel.symbols[j] for j in eligible]
                if not eligible:
                    continue
                for lam in RIDGES if primary else (0.01,):
                    fit = fit_qlike_exp_ridge(xx, yy, ridge_lambda=lam)
                    forecast[config_name(model, lam)][output, eligible] = predict_orats_block(
                        fit, x[origin, eligible], levels[eligible], centered,
                    )
                if primary and model in CV_MODELS:
                    lam = select_ridge(panel, model, members, horizon, boundary)
                    refit["cv_ridge"][f"{pool}:{model}"] = lam
                    if math.isfinite(lam):
                        forecast[model + "_CV"][output, eligible] = forecast[config_name(model, lam)][output, eligible]
        for j in range(len(panel.symbols)):
            x = har[:, j]
            good = train[:, j] & np.isfinite(x[:boundary]).all(axis=1)
            if np.count_nonzero(good) >= 30:
                forecast[LOG_HAR][output, j] = _duan_rows(x[:boundary][good], y[:boundary, j][good], x[origin], 0.0)
            proxy = panel.atr[:, j]
            good = train[:, j] & _positive(proxy[:boundary])
            if np.count_nonzero(good) >= 30:
                scale = calibrate_atr14(proxy[:boundary][good], y[:boundary, j][good])
                forecast[ATR14][output, j] = forecast_atr14(scale, proxy[origin])
        forecast[RW21][output] = panel.rw[origin]
    return forecast, audit


def holm_adjust(p_values: Sequence[float]) -> np.ndarray:
    p = np.asarray(p_values, dtype=float)
    if p.ndim != 1 or np.isinf(p).any() or np.any((p < 0) | (p > 1)):
        raise ValueError("Holm requires p-values in [0, 1] or NaN")
    return _holm_adjust(p)


def vol_targeting(forecast: np.ndarray, next_log_returns: np.ndarray, cost_bps: float):
    return _symbol_vol_targeting(forecast, next_log_returns, cost_bps)


def mean_turnover(turnover: np.ndarray, net: np.ndarray, comparator_net: np.ndarray | None = None) -> float:
    valid = np.isfinite(net)
    if comparator_net is not None:
        valid &= np.isfinite(comparator_net)
    return float(np.mean(turnover[valid])) if valid.any() else math.nan


def _mean(values):
    values = np.asarray(values)
    return float(values.mean()) if values.size else math.nan


def _economic_products(panel, first, forecast, columns, cost):
    future = panel.close_log_returns[first + 1:, columns]
    products = {}
    for model, prediction in forecast.items():
        sleeve = vol_targeting(prediction[:-1, columns], future, cost)
        products[model] = (sleeve["net"].mean(axis=1), sleeve["turnover"].mean(axis=1),
                           int(sleeve["abstained"].sum()), sleeve["net"].size)
    return products


def _economic_summary(products, spec):
    sharpes = []
    for group in products.values():
        for net, *_ in group.values():
            valid = net[np.isfinite(net)]
            if valid.size >= 2 and (sd := float(valid.std(ddof=1))) > 1e-12:
                sharpes.append(float(valid.mean()) / sd)
    n_trials = sum(map(len, products.values()))
    part_d = spec["promotion"]["part_d"]
    cells = []
    for (universe, horizon, cost), forecasts in products.items():
        for model, (net, turnover, abstentions, origins) in forecasts.items():
            economics = {}
            for comparator in (PRIMARY_BASE, POOL_LOG_HAR, ATR14):
                base, base_turnover, *_ = forecasts[comparator]
                keep = np.isfinite(net) & np.isfinite(base)
                utility = 252 * 10000 * _mean(net[keep] - base[keep])
                economics[comparator] = {
                    "n_dates": int(keep.sum()), "incremental_utility_bps_year": utility,
                    "utility_meets_reference": utility >= part_d["utility_informational_cutoff"] if math.isfinite(utility) else None,
                    "mean_turnover_candidate": mean_turnover(turnover, net, base),
                    "mean_turnover_baseline": mean_turnover(base_turnover, base, net),
                }
            finite = net[np.isfinite(net)]
            dsr = periodic_dsr(net, n_trials, sharpes)
            cells.append({"universe": universe, "horizon": horizon, "cost_bps": cost, "model": model,
                          "n_dates": len(finite), "n_origins": origins, "n_abstentions": abstentions,
                          "mean_turnover": mean_turnover(turnover, net), "annualized_net_bps": 252 * 10000 * _mean(finite),
                          "comparisons": economics, "dsr": dsr,
                          "dsr_meets_reference": dsr["dsr"] is not None and dsr["dsr"] >= part_d["dsr_informational_cutoff"]})
    return {"n_trials": n_trials, "n_finite_trial_sharpes": len(sharpes), "cells": cells}


def _paired_models(losses, columns, horizon, base, candidate):
    pair, counts = _mean_on_common_support([losses[model][:, columns] for model in (base, candidate)])
    return paired_dm(pair[:, 0], pair[:, 1], horizon) | {"active_symbols": _active(counts)}, pair[:, 0] - pair[:, 1]


def _zoo_cell(losses, columns, horizon, spec):
    exact = {}
    for candidate, baselines in ((PRIMARY, (PRIMARY_BASE, POOL_LOG_HAR, ATR14, RW21)),
                                 (PRIMARY_BASE, (POOL_LOG_HAR, ATR14)), ("Pool_HExp_C", (POOL_LOG_HAR, ATR14))):
        exact[candidate] = {base: _paired_models(losses, columns, horizon, base, candidate)[0] for base in baselines}
    common, counts = _mean_on_common_support([losses[model][:, columns] for model in ZOO])
    values = common[counts > 0]
    means = {name: _mean(values[:, i]) for i, name in enumerate(ZOO)}
    args = _bootstrap_args(len(values), horizon, spec)
    result = {"n_oos_dates": len(values), "active_symbols": _active(counts), "qlike": means, "exact_pairs": exact,
              "bootstrap": args, "spa": {}, "mcs": None, "mcs_p": math.nan, "in_mcs": False, "romano_wolf": {}}
    if len(values) < 4:
        return result
    candidates = tuple(model for model in ZOO if model not in BASELINES)
    best = min(BASELINES, key=means.__getitem__)

    def differences(base, models):
        return values[:, [ZOO.index(base)]] - values[:, [ZOO.index(model) for model in models]]

    for label, base, models in (("vs_pool_c_c", PRIMARY_BASE, tuple(m for m in candidates if "_ORATS_" in m)),
                                ("vs_pool_log_har", POOL_LOG_HAR, candidates), ("vs_best_baseline", best, candidates)):
        result["spa"][label] = {"baseline": base, "models": models, **_spa(differences(base, models), args)}
    alpha = spec["promotion"]["part_b"]["mcs_min_p"]
    mcs = model_confidence_set(values, alpha=alpha, model_names=ZOO, **args)
    p = mcs.p_values[PRIMARY]
    result.update(mcs=asdict(mcs), mcs_p=p, in_mcs=PRIMARY in mcs.included_names and p >= alpha)
    for base in (PRIMARY_BASE, POOL_LOG_HAR, ATR14):
        models = tuple(model for model in candidates if model != base)
        result["romano_wolf"][base] = asdict(romano_wolf_stepdown_pvals(differences(base, models), names=models, **args))
    return result


def _part_b(cell, spec):
    candidate = cell["qlike"][PRIMARY]
    rules = spec["promotion"]["part_b"]
    return cell["in_mcs"] and cell["mcs_p"] >= rules["mcs_min_p"] and all(
        candidate < cell["qlike"][base] - rules["strict_margin"] for base in rules["baselines"]
    )


def promotion_verdict(primary: Sequence[dict], guardrails: Sequence[dict], spec: dict) -> tuple[str, list[dict]]:
    rules = spec["promotion"]
    part_a = rules["part_a"]
    cells = []
    for row in primary:
        passed_a = row["rel_gain"] >= part_a["min_rel_gain"] and all(
            row[field] <= part_a["max_p"] for field in ("p_rw", "p_holm", "p_spa")
        )
        passed_b = _part_b(row, spec)
        passed_c = row["pbo"] < rules["part_c"]["pbo_cutoff"]
        cells.append(row | {"pass_PartA": passed_a, "pass_PartB": passed_b, "pass_PartC": passed_c,
                            "pass_cell": passed_a and passed_b and passed_c})
    guard = rules["guardrails"]
    expected_guards = {(name, horizon) for name in guard["universes"] for horizon in guard["horizons"]}
    exact_guards = len(guardrails) == len(expected_guards) and {(g["universe"], g["horizon"]) for g in guardrails} == expected_guards
    required = set(spec["primary_family"]["horizons"])
    exact_primary = len(cells) == spec["primary_family"]["K"] and {c["horizon"] for c in cells} == required
    if (exact_primary and all(c["pass_cell"] for c in cells) and exact_guards
            and sum(g["in_mcs"] and g["mcs_p"] >= rules["part_b"]["mcs_min_p"] for g in guardrails) == guard["mcs_required"]
            and sum(g["qlike"][PRIMARY] < g["qlike"][ATR14] for g in guardrails) >= guard["atr14_strict_wins_required"]):
        return "PROMOTE_ORATS_CANDIDATE", cells
    if not any(c["pass_PartA"] and c["pass_PartB"] and c["pbo"] <= rules["reject_pbo_ceiling"] for c in cells):
        return "REJECT_ORATS_KEEP_PURE_RV", cells
    return "MIXED", cells


def _distribution(values):
    finite = values[np.isfinite(values)]
    quantiles = np.quantile(finite, (0.05, 0.25, 0.50, 0.75, 0.95)) if finite.size else [math.nan] * 5
    return {"n_finite": finite.size, "mean": _mean(finite), **dict(zip(("p05", "p25", "p50", "p75", "p95"), quantiles))}


def vrp_regimes(premium, contango, min_history: int = 40):
    labels = np.full(premium.shape, "UNAVAILABLE", dtype="<U15")
    for j in range(premium.shape[1]):
        labels[:, j] = classify_vrp_v2_regimes(premium[:, j], contango[:, j], min_history=min_history).regime
    return labels


def _regime_summary(values, labels):
    evaluated = int(np.count_nonzero(labels != "UNAVAILABLE"))
    counts = {regime: int(np.count_nonzero(labels == regime)) for regime in _REGIMES}
    return {"n_symbol_dates": labels.size, "n_evaluated": evaluated, "n_unavailable": labels.size - evaluated,
            "rate_unavailable": 1 - evaluated / labels.size if labels.size else math.nan,
            "regimes": {name: {"count": count, "rate": count / evaluated if evaluated else math.nan}
                        for name, count in counts.items()}, **_distribution(values)}


def _vrp_by_universe(values, labels, positions, universes):
    result = {}
    for name, members in universes.items():
        cols = [positions[symbol] for symbol in members]
        result[name] = _regime_summary(values[:, cols], labels[:, cols])
    return result


def wham_daily_variance(iv_252: np.ndarray) -> np.ndarray:
    with np.errstate(over="ignore", invalid="ignore"):
        variance = np.square(iv_252 / math.sqrt(252.0))
    return np.where(_positive(iv_252) & _positive(variance), variance, np.nan)


def _wham_diagnostics(panel, predictions, start, positions, spec):
    first = bisect_left(panel.dates, WHAM_START)
    span = slice(first, None)
    wham_models = ("WHAM_EXMACRO", "WHAM_RAW")
    orats = panel.orats
    alt_contango = {"wham_contango10d": orats["wham_contango10d"], "summaries_contango": orats["contango"]}
    premiums = dict(zip(wham_models, (orats["log_vrp_5d_wham_exmacro"], orats["log_vrp_5d_wham_raw"])))
    relevant = [positions[name] for name in spec["vrp_diagnostics"]["wham_symbols"]]
    minimum = spec["vrp_diagnostics"]["min_history"]
    labels = {model: {name: vrp_regimes(values[:, relevant], contango[:, relevant], minimum)
                      for name, contango in alt_contango.items()} for model, values in premiums.items()}
    actual = panel.y[5][span, :][:, relevant]
    forecasts = {
        **{name: wham_daily_variance(orats[field][span, :][:, relevant]) for name, field in zip(
            wham_models, ("wham_iv_exmacro_d5_252", "wham_iv_d5_252"), strict=True)},
        **{name: predictions[name][first - start:, :][:, relevant] for name in (PRIMARY_BASE, PRIMARY, ATR14)},
    }
    losses = {name: _pointwise_loss(actual, values) for name, values in forecasts.items()}
    parity = np.abs(orats["wham_implied_vs_hv_d5"][span, :][:, relevant]
                    - orats["wham_implied_vs_realized_d5"][span, :][:, relevant])
    present = panel.wham_present[span, :][:, relevant]
    names = spec["vrp_diagnostics"]["wham_symbols"]
    result = {}
    for name, cols in [(name, [j]) for j, name in enumerate(names)] + [("WHAM_3ETF", list(range(len(names))))]:
        active_dates = np.flatnonzero(present[:, cols].any(axis=1))
        difference = parity[:, cols]
        difference = difference[np.isfinite(difference)]
        summary = {}
        for model, values in premiums.items():
            v = values[span, :][:, relevant][:, cols]
            summary[model] = _distribution(v) | {"by_contango": {
                key: _regime_summary(v, labels[model][key][span, :][:, cols]) for key in alt_contango
            }}
        n = np.isfinite(np.stack([values[:, cols] for values in losses.values()])).all(axis=0)
        counts = n.sum(axis=1)
        keep = counts > 0

        def per_date(values):
            return _mean(np.sum(values, axis=1, where=n)[keep] / counts[keep])

        realized = per_date(actual[:, cols])
        result[name] = {
            "effective_date_min": panel.dates[first + active_dates[0]].isoformat() if active_dates.size else None,
            "effective_date_max": panel.dates[first + active_dates[-1]].isoformat() if active_dates.size else None,
            "n_wham_effective": int(present[:, cols].sum()), "n_finite_exmacro": summary["WHAM_EXMACRO"]["n_finite"],
            "n_finite_raw": summary["WHAM_RAW"]["n_finite"], "log_vrp": summary,
            "ratio_abs_error": {"n": len(difference), "median": float(np.median(difference)) if difference.size else math.nan,
                                "max": float(np.max(difference)) if difference.size else math.nan},
            "calibration": {"n_dates": int(keep.sum()), "n_symbol_dates": int(counts.sum()), "mean_realized_daily": realized,
                            "models": {m: {"mean_qlike": per_date(losses[m][:, cols]),
                                           "mean_bias_daily": per_date(f[:, cols] - actual[:, cols]),
                                           "relative_bias": per_date(f[:, cols] - actual[:, cols]) / realized
                                           if realized > 0 else math.nan} for m, f in forecasts.items()}},
        }
    return result


def _summarize(data, snapshots, universes, spec):
    primary, joint_columns, zoo, sensitivities = [], [], [], []
    pbo = {name: {} for name in ("US_FULL", "ADR_DUAL")}
    economics, audits = {}, {}
    diagnostics = {"forecast_based": {}}
    min_history = spec["vrp_diagnostics"]["min_history"]
    modes = (spec["admission_primary"], *spec["admission_sensitivities"])
    for admission in modes:
        is_primary = admission == spec["admission_primary"]
        panel = build_panel(data, snapshots, CUTOFF, admission)
        start = bisect_left(panel.dates, OOS_START)
        positions = {symbol: j for j, symbol in enumerate(panel.symbols)}
        contango = panel.orats["contango"]
        if is_primary:
            trailing = panel.orats["log_vrp_20d"]
            diagnostics["trailing_20d"] = _vrp_by_universe(trailing[start:], vrp_regimes(trailing, contango, min_history)[start:],
                                                               positions, universes)
        for h in spec["horizons"]:
            predicted, audit = walk_forward(panel, universes, h, primary=is_primary, cadence=spec["refit_cadence_sessions"])
            audits[f"{admission}:H={h}"] = audit
            y = panel.y[h][start:-h]
            losses = {name: _pointwise_loss(y, f[:-h]) for name, f in predicted.items()}
            if is_primary:
                diagnostics["forecast_based"][h] = {}
                for model in (PRIMARY, PRIMARY_BASE):
                    log_vrp = compute_forecast_log_vrp(panel.orats["or_iv_xern_20d_dec"][start:], predicted[model])
                    labels = vrp_regimes(log_vrp, contango[start:], min_history)
                    diagnostics["forecast_based"][h][model] = _vrp_by_universe(log_vrp, labels, positions, universes)
                if h == 5:
                    diagnostics["wham_5d"] = _wham_diagnostics(panel, predicted, start, positions, spec)
            for universe, members in universes.items():
                columns = [positions[symbol] for symbol in members]
                identity = {"admission": admission, "universe": universe, "horizon": h}
                if not is_primary:
                    names = tuple(losses)
                    values, counts = _mean_on_common_support([losses[name][:, columns] for name in names])
                    sensitivities.append(identity | {"n_oos_dates": int(np.count_nonzero(counts)),
                        "active_symbols": _active(counts), "qlike": {name: _mean(values[counts > 0, i])
                                                                   for i, name in enumerate(names)}})
                    continue
                cell = identity | _zoo_cell(losses, columns, h, spec)
                zoo.append(cell)
                for cost in (spec["cost_bps_primary"], spec["cost_bps_sensitivity"]):
                    economics[universe, h, cost] = _economic_products(panel, start, predicted, columns, cost)
                if universe in pbo:
                    rows, _ = _mean_on_common_support([losses[name][:, columns] for name in POOLED_CONFIGS])
                    pbo[universe][h] = purged_pbo(-rows, n_blocks=spec["cscv_blocks"], purge=h - 1,
                                                  embargo=spec["embargo_sessions"]) | {"configs": POOLED_CONFIGS}
                if universe in spec["primary_family"]["universes"]:
                    comparison, diffs = _paired_models(losses, columns, h, PRIMARY_BASE, PRIMARY)
                    primary.append(identity | comparison | {
                        "candidate": PRIMARY, "baseline": PRIMARY_BASE, "ridge": spec["ridge_primary"],
                        "p_spa": cell["spa"].get("vs_pool_c_c", {}).get("p_consistent", math.nan),
                        "mcs_p": cell["mcs_p"], "in_mcs": cell["in_mcs"], "qlike": cell["qlike"],
                        "pbo": pbo["US_FULL"][h]["pbo"],
                    })
                    joint_columns.append(diffs)
    if len(primary) != spec["primary_family"]["K"]:
        raise ValueError("Unexpected primary family multiplicity")
    joint = np.full((max(map(len, joint_columns)), len(primary)), np.nan)
    for j, values in enumerate(joint_columns):
        joint[:len(values), j] = values
    joint = joint[np.isfinite(joint).all(axis=1)]
    args = _bootstrap_args(len(joint), max(spec["horizons"]), spec)
    labels = [f"{row['universe']}:H={row['horizon']}" for row in primary]
    rw = romano_wolf_stepdown_pvals(joint, names=labels, **args) if len(joint) >= 4 else None
    holm = holm_adjust([row["hac"]["p"] for row in primary])
    for row, label, p in zip(primary, labels, holm, strict=True):
        row.update(p_holm=p, p_rw=rw.adjusted_p_values[label] if rw else math.nan)
    guardrails = [cell for cell in zoo if cell["universe"] in spec["promotion"]["guardrails"]["universes"]]
    verdict, primary = promotion_verdict(primary, guardrails, spec)
    return {"primary": primary, "primary_rw_joint": {"n_dates": len(joint), "bootstrap": args,
            "result": asdict(rw) if rw else None}, "zoo": zoo, "admission_sensitivity": sensitivities,
            "pbo": pbo, "economics": _economic_summary(economics, spec), "refit_audit": audits,
            "vrp_diagnostics": diagnostics, "verdict": verdict}


def _code_sha() -> str:
    paths = (
        Path(__file__), Path(intraday.__file__).with_name("oos_validation.py"),
        Path(intraday.__file__).with_name("purged_pbo.py"),
        ROOT / "research/avwap_oracle/src/avwap_oracle/oracle/permutation.py",
    )
    sources = {path.resolve().relative_to(ROOT).as_posix(): hashlib.sha256(path.read_text(encoding="utf-8").encode()).hexdigest()
               for path in paths}
    return compute_report_sha256({"p2_dependencies": _dependency_sha(), "p3_sources": sources})


def _append_oos_ledger(ledger, report):
    parent = uuid4().hex
    common = {**ledger.provenance, "recorded_at_utc": datetime.now(timezone.utc).isoformat(),
              "fold_id": "EXPANDING_NYSE_21", "seed": report["config"]["bootstrap_seed"]}
    ledger._append(common | {"event": "P3_RUN", "trial_id": parent, "parent_trial_id": None, "verdict": report["verdict"],
                             "results_sha256": report["report_sha256"]})
    for kind in ("primary", "zoo", "admission_sensitivity"):
        for cell in report[kind]:
            if kind == "primary":
                items = [(cell["candidate"], cell)]
            else:
                items = [(name, {"mean_qlike": value, "n_dates": cell["n_oos_dates"]})
                         for name, value in cell["qlike"].items()]
            for model, payload in items:
                ledger._append(common | {"event": "P3_EVALUATION", "trial_id": uuid4().hex, "parent_trial_id": parent,
                                         "family_id": kind, "universe": cell["universe"], "horizon": cell["horizon"],
                                         "admission": cell["admission"], "model": model,
                                         "results_sha256": compute_report_sha256(payload)})


def run_oos(intraday_catalog, orats_catalog, *, manifest_path: Path = MANIFEST, report_path: Path = REPORT,
            ledger_path: Path = LEDGER):
    if report_path.exists() or ledger_path.exists():
        raise FileExistsError("P3 OOS artifacts already exist")
    spec, digest = read_manifest(manifest_path)
    approved = intraday.load_universes()
    universes = {name: approved[name] for name in POOL_BY_UNIVERSE}
    symbols = tuple(dict.fromkeys(symbol for names in universes.values() for symbol in names))
    data, snapshots = _load_sealed_inputs(intraday_catalog, orats_catalog, symbols, CUTOFF)
    hashes = _pilot_data_hashes(data, snapshots)
    ledger = PilotLedger(ledger_path, manifest_sha256=digest, code_sha=_code_sha(), data_sha256=compute_report_sha256(hashes))
    ledger.provenance.update(phase="OOS_VALIDATION_V2_2_P3", oos_access=True, holdout_access=False,
                             pilot_report_sha256=PILOT_REPORT_SHA256, pilot_ledger_sha256=PILOT_LEDGER_SHA256)
    report = sanitize_strict_json({
        "schema_version": 1, **ledger.provenance, "config": spec, "universes": universes, "pit_data_sha256": hashes,
        "max_loaded_trade_date": max(row.trade_date for rows in data.values() for row in rows).isoformat(),
        "max_orats_effective_date": max(effective for source in (snapshots.cores, snapshots.summaries, snapshots.wham)
                                        for _, effective in source).isoformat(),
        "forecast_first_date": OOS_START.isoformat(), "forecast_last_date": CUTOFF.isoformat(),
        **_summarize(data, snapshots, universes, spec),
    })
    report["report_sha256"] = compute_report_sha256(report)
    encoded = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    with ledger_path.open("xb"):
        pass
    report_created = False
    try:
        _append_oos_ledger(ledger, report)
        with report_path.open("x", encoding="utf-8", newline="\n") as handle:
            report_created = True
            handle.write(encoded)
    except BaseException:
        ledger_path.unlink()
        if report_created:
            report_path.unlink()
        raise
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", required=True, type=Path)
    parser.add_argument("--orats-catalog", required=True, type=Path)
    args = parser.parse_args()
    report = run_oos(args.intraday_catalog, args.orats_catalog)
    print(f"P3 OOS report: {report['report_sha256']} ({report['verdict']})")


if __name__ == "__main__":
    main()
