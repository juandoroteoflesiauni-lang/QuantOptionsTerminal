"""Preregistered, point-in-time OOS validation of the v2-1 volatility panel."""

from __future__ import annotations

import argparse
from bisect import bisect_left
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import date
import hashlib
import json
import math
from pathlib import Path

import numpy as np
from scipy.special import logsumexp, ndtr, ndtri
import yaml

from avwap_oracle.oracle.permutation import deflated_sharpe_ratio
from validation_harness import (
    HoldoutBarrierBreachError, canonical_json_dumps, compute_report_sha256, sanitize_strict_json,
)
from validation_harness.inference import (
    hansen_spa_test, model_confidence_set, newey_west_se, romano_wolf_stepdown_pvals,
)
from validation_harness.metrics import qlike_loss

from . import intraday_features as p2
from .ledger import PilotLedger
from .panel_hexp import CANDIDATES, POOL_BY_UNIVERSE, POOL_LOG_HAR, build_hexp_features, normalize_pool_training
from .power_gate import ATR14, LOG_HAR, PILOT_END, PILOT_START, RW21, _nyse_dates, calibrate_atr14, forecast_atr14
from .purged_pbo import purged_pbo
from .qlike_exp_ridge import QlikeExpRidgeFit, _design_matrix, fit_qlike_exp_ridge


ROOT = Path(__file__).resolve().parents[5]
RESEARCH = ROOT / "research/volatility_vrp"
MANIFEST = RESEARCH / "manifests/v2_1_prereg.yaml"
REPORT = RESEARCH / "reports/v2_1_p4b_oos_report.json"
LEDGER = RESEARCH / "ledger/v2_1_trial_ledger.jsonl"
MANIFEST_SHA256 = "ffa1ae9aaa717953d729547b3bf241e0104926c80ba2012a97126e217101274c"
LEDGER_PREFIX_SHA = "915f64fe9f9fee955c5a980a51f632244498cd221023a3c6317a91d63c14dbff"
PHASE = "OOS_VALIDATION_P4B"
OOS_START = date(2022, 2, 16)
CUTOFF = date(2026, 5, 27)
BASELINES = (POOL_LOG_HAR, LOG_HAR, ATR14, RW21)
UNPOOLED = ("C_A", "C_B", "C_C")
CV_MODELS = ("Pool_HExp_B", "Pool_C_C")
PRIMARY = "Pool_HExp_B"
RIDGES = (0.001, 0.01, 0.1, 1.0)


def read_manifest(path: Path = MANIFEST) -> tuple[dict, str]:
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != MANIFEST_SHA256:
        raise ValueError("P4b pre-registration SHA-256 mismatch")
    manifest = yaml.safe_load(raw)
    if (manifest["holdout_access"] is not False or manifest["max_pit_date"] != CUTOFF.isoformat()
            or manifest["max_utc_s"] != p2.MAX_UTC_S
            or manifest["max_pit_date"] != p2.MAX_TRADE_DATE.isoformat()
            or tuple(manifest["ridge_grid"]) != RIDGES):
        raise HoldoutBarrierBreachError("P4b manifest and sealed PIT cutoff disagree")
    return manifest, digest


def load_observations(
    catalog: Path | str, symbols: Sequence[str], *, through: date = CUTOFF, manifest_path: Path = MANIFEST,
) -> dict[str, tuple[p2.Observation, ...]]:
    read_manifest(manifest_path)
    if through > CUTOFF:
        raise HoldoutBarrierBreachError(f"Requested {through} beyond P4b cutoff {CUTOFF}")
    data = p2.load_intraday_observations(catalog, symbols=symbols, through=through)
    _guard_observations(data, through)
    return data


def _guard_observations(data: Mapping[str, Sequence[p2.Observation]], through: date) -> None:
    if through > CUTOFF:
        raise HoldoutBarrierBreachError(f"Requested {through} beyond P4b cutoff {CUTOFF}")
    for observations in data.values():
        for row in observations:
            if row.trade_date > through:
                raise HoldoutBarrierBreachError(f"Observation {row.trade_date} exceeds the {through} cutoff")
            if row.trade_date < PILOT_START:
                raise ValueError(f"Observation {row.trade_date} precedes the pilot")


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


def build_panel(data: Mapping[str, Sequence[p2.Observation]], through: date, admission: str) -> Panel:
    _guard_observations(data, through)
    dates = _nyse_dates(PILOT_START, through)
    index = {day: i for i, day in enumerate(dates)}
    shape = (len(dates), len(data))
    variance, close_returns, atr, rw = np.full((4, *shape), np.nan)
    features = {model: np.full((*shape, width), np.nan) for model, width
                in zip(CANDIDATES, (3, 5, 9, 3, 5, 9))}
    y = {h: np.full(shape, np.nan) for h in p2.HORIZONS}
    ends = {h: np.full(shape, -1, dtype=int) for h in p2.HORIZONS}
    for j, rows in enumerate(data.values()):
        s = p2.build_intraday_features(rows, admission=admission)
        idx = np.array([index[day] for day in s.dates], dtype=int)
        # P2 censors admitted zeros for log HAR. HExp counts them in its recursion.
        catalog = {row.trade_date: row.rv.total for row in rows if row.rv is not None}
        observed_total = np.array([catalog.get(day, math.nan) for day in s.dates], dtype=float)
        total = np.where(np.isfinite(observed_total) & (s.rv_intraday + s.overnight_sq == 0.0), 0.0, s.rv_total)
        hexp = build_hexp_features(s, total)
        for model, x in zip(CANDIDATES, (s.c_a, s.c_b, s.c_c, hexp[:, :3], hexp[:, :5], hexp)):
            features[model][idx, j] = x
        variance[idx, j], close_returns[idx, j] = s.rv_total, s.r_cc
        atr[idx, j], rw[idx, j] = s.atr14_var_proxy, s.rw21_rv
        for h, target in s.targets.items():
            good = target.valid & (target.label_end_idx < len(idx)) & (target.label_end_idx >= 0)
            y[h][idx[good], j] = target.variance[good]
            ends[h][idx[good], j] = idx[target.label_end_idx[good]]
    return Panel(dates, tuple(data), features, variance, close_returns, atr, rw, y, ends)


def _positive(x: np.ndarray) -> np.ndarray:
    return np.isfinite(x) & (x > 0.0)


def purged_train(variance: np.ndarray, label_end: np.ndarray, boundary: int) -> np.ndarray:
    origins = np.arange(len(variance))[:, None]
    return (origins < boundary) & (label_end > origins) & (label_end < boundary) & _positive(variance)


def _levels(variances: np.ndarray, boundary: int) -> np.ndarray:
    return np.array([
        np.mean(np.log(col[valid])) if np.count_nonzero(valid) >= 22 else math.nan
        for col in variances[:boundary].T
        for valid in (_positive(col),)
    ])


def inner_folds(boundary: int, horizon: int) -> tuple[tuple[int, int], ...]:
    # On the fixed NYSE grid, an origin at i resolves at i + H.
    first = 21
    end = boundary - horizon
    width = (end - first) // 4
    if width < 1:
        return ()
    return tuple((first + k * width, first + (k + 1) * width if k < 3 else end)
                 for k in range(1, 4))


def _positive_exp(eta: np.ndarray, levels: np.ndarray | float = 0.0) -> np.ndarray:
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        predicted = np.exp(eta)
        # Reject an overflow in normalized units even if the symbol's scale is tiny.
        rescaled = predicted * np.exp(levels)
    return np.where(_positive(predicted) & _positive(rescaled), rescaled, np.nan)


def predict_rows(fit: QlikeExpRidgeFit, features: np.ndarray, levels: np.ndarray | float = 0.0) -> np.ndarray:
    out = np.full(len(features), np.nan)
    if fit.reason is not None:
        return out
    row_levels = np.broadcast_to(levels, out.shape)
    x = features.copy()
    with np.errstate(invalid="ignore", over="ignore"):
        x[:, :3] -= row_levels[:, None]
        valid = np.isfinite(x).all(axis=1) & np.isfinite(row_levels)
        design = _design_matrix(x[valid], fit.feature_mean, fit.feature_std)
        # The reduction is confined to the columns of each row, including overflow.
        eta = np.sum(design * fit.beta, axis=1)
    out[valid] = _positive_exp(eta, row_levels[valid])
    return out


def _duan_rows(train_x: np.ndarray, train_y: np.ndarray, features: np.ndarray, levels: np.ndarray | float) -> np.ndarray:
    out = np.full(len(features), np.nan)
    if not len(train_y):
        return out
    varying = np.any(train_x != train_x[0], axis=0)
    x = train_x[:, varying]
    mean, sd = x.mean(axis=0), x.std(axis=0)
    if not (np.all(np.isfinite(mean)) and np.all(_positive(sd))):
        return out
    design = np.column_stack((np.ones(len(x)), (x - mean) / sd))
    try:
        beta, _, rank, _ = np.linalg.lstsq(design, np.log(train_y), rcond=None)
    except np.linalg.LinAlgError:
        return out
    if rank != design.shape[1] or not np.isfinite(beta).all():
        return out
    log_smear = logsumexp(np.log(train_y) - design @ beta) - math.log(len(train_y))
    row_levels = np.broadcast_to(levels, out.shape)
    with np.errstate(invalid="ignore", over="ignore", under="ignore"):
        centered = features - row_levels[:, None]
        valid = np.isfinite(centered).all(axis=1)
        eval_design = np.column_stack((np.ones(np.count_nonzero(valid)), (centered[valid][:, varying] - mean) / sd))
        eta = np.sum(eval_design * beta, axis=1) + log_smear
    out[valid] = _positive_exp(eta, row_levels[valid])
    return out


def _pool_train(x, y, train, levels, cols):
    members = np.array(cols, dtype=int)
    eligible, design, target = [], [], []
    for j in members:
        xx, yy = normalize_pool_training(x[:, j], y[:, j], train[:, j], levels[j])
        if yy.size:
            eligible.append(j)
            design.append(xx)
            target.append(yy)
    if not eligible:
        return np.array([], dtype=int), np.empty((0, x.shape[2])), np.empty(0)
    return np.array(eligible, dtype=int), np.concatenate(design), np.concatenate(target)


def _predict_block(fit, features, levels):
    n, m, p = features.shape
    return predict_rows(fit, features.reshape(n * m, p), np.tile(levels, n)).reshape(n, m)


def _duan_block(train_x, train_y, features, levels):
    n, m, p = features.shape
    return _duan_rows(train_x, train_y, features.reshape(n * m, p), np.tile(levels, n)).reshape(n, m)


def _pointwise_loss(y: np.ndarray, f: np.ndarray) -> np.ndarray:
    valid = _positive(y) & _positive(f)
    with np.errstate(over="ignore", under="ignore", invalid="ignore", divide="ignore"):
        ratio = np.divide(y, f, out=np.full_like(y, np.nan), where=valid)
        losses = ratio - np.log(ratio) - 1.0
    return np.where(np.isfinite(losses), losses, np.nan)


def _mean_on_common_support(arrays: Sequence[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    all_values = np.stack(arrays, axis=-1)
    keep = np.isfinite(all_values).all(axis=-1)
    counts = keep.sum(axis=1)
    sums = np.sum(all_values, axis=1, where=keep[..., None])
    return np.divide(sums, counts[:, None], out=np.full_like(sums, np.nan), where=counts[:, None] > 0), counts


def select_ridge(panel: Panel, model: str, cols: Sequence[int], horizon: int, boundary: int) -> float:
    x, y, ends = panel.features[model], panel.y[horizon], panel.label_end[horizon]
    usable_dates = []
    for start, stop in inner_folds(boundary, horizon):
        level = _levels(panel.variance, start)
        train = purged_train(y[:start], ends[:start], start)
        eligible, xx, yy = _pool_train(x[:start], y[:start], train, level, cols)
        if not eligible.size:
            continue
        eval_x = x[start:stop, eligible]
        # Scoring a whole date gives each validation date one vote, across all folds.
        actual = y[start:stop, eligible]
        forecasts = [_predict_block(fit_qlike_exp_ridge(xx, yy, ridge_lambda=lam), eval_x, level[eligible])
                     for lam in RIDGES]
        losses, counts = _mean_on_common_support([_pointwise_loss(actual, f) for f in forecasts])
        if np.any(counts):
            usable_dates.append(losses[counts > 0])
    if not usable_dates:
        return math.nan
    scores = np.concatenate(usable_dates).mean(axis=0)
    return RIDGES[len(RIDGES) - 1 - int(np.argmin(scores[::-1]))]


def config_name(model: str, ridge: float) -> str:
    return model if ridge == 0.01 else f"{model}@{ridge:g}"


def _models(primary: bool) -> tuple[str, ...]:
    if primary:
        return (*[config_name(m, r) for m in CANDIDATES for r in RIDGES],
                *[m + "_CV" for m in CV_MODELS], *UNPOOLED, *BASELINES)
    return (*CANDIDATES, *BASELINES)


def walk_forward(
    panel: Panel, universes: Mapping[str, Sequence[str]], horizon: int, *, primary: bool, cadence: int = 21,
) -> tuple[dict[str, np.ndarray], list[dict]]:
    start = bisect_left(panel.dates, OOS_START)
    shape = (len(panel.dates) - start, len(panel.symbols))
    forecasts = {model: np.full(shape, np.nan) for model in _models(primary)}
    index = {ticker: j for j, ticker in enumerate(panel.symbols)}
    pools = {pool: [index[ticker] for ticker in universes.get(pool, ()) if ticker in index]
             for pool in ("US_FULL", "ADR_DUAL")}
    y, ends = panel.y[horizon], panel.label_end[horizon]
    audit = []
    for b in range(start, len(panel.dates), cadence):
        stop = min(b + cadence, len(panel.dates))
        output = slice(b - start, stop - start)
        train = purged_train(y[:b], ends[:b], b)
        level = _levels(panel.variance, b)
        audit.append({
            "refit_date": panel.dates[b].isoformat(), "eval_through": panel.dates[stop - 1].isoformat(),
            "n_resolved": int(train.sum()),
            "max_resolved_date": panel.dates[int(np.max(ends[:b][train]))].isoformat() if np.any(train) else None,
            "cv_ridge": {}, "pool_eligible": {},
        })
        for pool, cols in pools.items():
            if not cols:
                continue
            for model, x in panel.features.items():
                eligible, xx, yy = _pool_train(x[:b], y[:b], train, level, cols)
                audit[-1]["pool_eligible"][f"{pool}:{model}"] = [panel.symbols[j] for j in eligible]
                if not eligible.size:
                    continue
                x_eval = x[b:stop, eligible]
                levels = level[eligible]
                for lam in RIDGES if primary else (0.01,):
                    fit = fit_qlike_exp_ridge(xx, yy, ridge_lambda=lam)
                    forecasts[config_name(model, lam)][output, eligible] = _predict_block(fit, x_eval, levels)
                if model == "Pool_C_A":
                    forecasts[POOL_LOG_HAR][output, eligible] = _duan_block(xx, yy, x_eval, levels)
                if primary and model in CV_MODELS:
                    lam = select_ridge(panel, model, cols, horizon, b)
                    audit[-1]["cv_ridge"][f"{pool}:{model}"] = lam
                    if math.isfinite(lam):
                        forecasts[model + "_CV"][output, eligible] = forecasts[config_name(model, lam)][output, eligible]
        for j in range(len(panel.symbols)):
            for model in UNPOOLED if primary else ("C_A",):
                x = panel.features["Pool_" + model][:, j]
                good = train[:, j] & np.isfinite(x[:b]).all(axis=1)
                if np.count_nonzero(good) < max(x.shape[1] + 10, 30):
                    continue
                if primary:
                    fit = fit_qlike_exp_ridge(x[:b][good], y[:b, j][good], ridge_lambda=0.01)
                    forecasts[model][output, j] = predict_rows(fit, x[b:stop])
                if model == "C_A":
                    forecasts[LOG_HAR][output, j] = _duan_rows(x[:b][good], y[:b, j][good], x[b:stop], 0.0)
            proxy = panel.atr[:, j]
            good = train[:, j] & _positive(proxy[:b])
            if np.count_nonzero(good) >= 30:
                scale = calibrate_atr14(proxy[:b][good], y[:b, j][good])
                forecasts[ATR14][output, j] = forecast_atr14(scale, proxy[b:stop])
        forecasts[RW21][output] = panel.rw[b:stop]
    return forecasts, audit


def holm_adjust(p_values: Sequence[float]) -> np.ndarray:
    p = np.asarray(p_values, dtype=float)
    if p.ndim != 1 or np.any(np.isfinite(p) & ((p < 0.0) | (p > 1.0))):
        raise ValueError("Holm requires a vector of p-values")
    ordered = np.argsort(np.where(np.isfinite(p), p, 1.0), kind="stable")
    adjusted = np.empty(len(p))
    adjusted[ordered] = np.minimum(
        1.0, np.maximum.accumulate(np.where(np.isfinite(p[ordered]), p[ordered], 1.0) * np.arange(len(p), 0, -1))
    )
    return np.where(np.isfinite(p), adjusted, np.nan)


def _hac_se(values: np.ndarray, max_lag: int | None) -> tuple[float, int]:
    valid = np.isfinite(values)
    observed = values[valid]
    if len(observed) < 2:
        nw = newey_west_se(observed, max_lag=max_lag)
        return nw.se, nw.max_lag
    if max_lag is None:
        max_lag = int(4 * (len(values) / 100) ** (2 / 9))
    lag = min(len(values) - 1, max_lag)
    if np.all(observed == observed[0]):
        return math.nan, lag
    if valid.all():
        nw = newey_west_se(observed, max_lag=lag)
        gamma = float(np.mean((observed - nw.mean) ** 2))
        return (nw.se if gamma > 1e-24 else math.nan), lag

    padded = np.zeros(len(values))
    padded[valid] = observed - observed.mean()
    # Use the same Bartlett kernel as the harness, normalizing by observed pairs.
    n_pairs = len(observed)
    gamma = float(padded @ padded) / n_pairs
    omega = gamma
    for offset in range(1, lag + 1):
        covariance = float(padded[offset:] @ padded[:-offset]) / n_pairs
        omega += 2.0 * (1.0 - offset / (lag + 1)) * covariance
    se = math.sqrt(omega / n_pairs) if math.isfinite(omega) and omega > 1e-24 and gamma > 1e-24 else math.nan
    return se, lag


def paired_dm(base: np.ndarray, candidate: np.ndarray, horizon: int) -> dict:
    paired = np.isfinite(base) & np.isfinite(candidate)
    b = np.where(paired, base, np.nan)
    diff = np.where(paired, base - candidate, np.nan)
    mean_base = float(np.mean(base[paired])) if np.any(paired) else math.nan
    mean_cand = float(np.mean(candidate[paired])) if np.any(paired) else math.nan
    delta = float(np.mean(diff[paired])) if np.any(paired) else math.nan
    gain = delta / mean_base if mean_base > 0 else math.nan
    result = {"qlike_base": mean_base, "qlike_candidate": mean_cand, "n_oos_dates": int(paired.sum()),
              "rel_gain": gain}
    for key, lag in (("hac", horizon - 1), ("hac_auto", None)):
        se, used_lag = _hac_se(diff, lag)
        t = delta / se if math.isfinite(se) and se > 0 else math.nan
        rel_se, _ = _hac_se((diff - gain * b) / mean_base, lag) if math.isfinite(gain) else (math.nan, used_lag)
        half_width = float(ndtri(0.975) * rel_se)
        result[key] = {"lag": used_lag, "se": se, "t": t, "p": float(ndtr(-t)),
                       "rel_ci95": [gain - half_width, gain + half_width]}
    return result


def _bootstrap_args(n: int, horizon: int, spec: dict) -> dict:
    return {"n_boot": spec["bootstrap_reps"], "avg_block_len": max(horizon, int(round(n ** (1.0 / 3.0)))),
            "horizon_floor": horizon, "seed": spec["bootstrap_seed"]}


def _active(counts: np.ndarray) -> dict:
    paired = counts[counts > 0]
    return {"min": int(paired.min()) if paired.size else None,
            "mean": float(paired.mean()) if paired.size else math.nan,
            "max": int(paired.max()) if paired.size else None}


def _primary_pair(actual, forecasts, columns, horizon):
    base = forecasts[POOL_LOG_HAR][:, columns]
    candidate = forecasts[PRIMARY][:, columns]
    y = actual[:, columns]
    common = np.isfinite(_pointwise_loss(y, base)) & np.isfinite(_pointwise_loss(y, candidate))
    n = common.sum(axis=1)
    b, c = np.full(len(y), np.nan), np.full(len(y), np.nan)
    for i in np.flatnonzero(n):
        mask = common[i]
        b[i] = qlike_loss(y[i, mask], base[i, mask])
        c[i] = qlike_loss(y[i, mask], candidate[i, mask])
    return paired_dm(b, c, horizon) | {"active_symbols": _active(n)}, b - c


def _spa(differentials: np.ndarray, args: dict) -> dict:
    varying = np.any(differentials != differentials[0], axis=0)
    if not varying.any():
        return {"p_consistent": math.nan, "reason": "DEGENERATE_LOSS_DIFFERENTIALS"}
    try:
        result = asdict(hansen_spa_test(differentials[:, varying], **args))
    except ValueError as error:
        if str(error) != "All candidate loss differentials have degenerate zero variance":
            raise
        return {"p_consistent": math.nan, "reason": "DEGENERATE_LOSS_DIFFERENTIALS"}
    result["best_model_idx"] = int(np.flatnonzero(varying)[result["best_model_idx"]])
    return result


def _zoo_cell(losses, columns, horizon, spec) -> dict:
    models = (*CANDIDATES, *UNPOOLED, *BASELINES, *[m + "_CV" for m in CV_MODELS])
    all_rows, counts = _mean_on_common_support([losses[m][:, columns] for m in models])
    x = all_rows[counts > 0]
    baselines = {m: models.index(m) for m in BASELINES}
    comparators = [i for i, model in enumerate(models) if model not in BASELINES]
    exact_pairs = {}
    for base in BASELINES:
        rows, n = _mean_on_common_support([losses[base][:, columns], losses[PRIMARY][:, columns]])
        stats = paired_dm(rows[:, 0], rows[:, 1], horizon)
        exact_pairs[base] = stats | {"active_symbols": _active(n)}
    args = _bootstrap_args(len(x), horizon, spec)
    means = dict(zip(models, x.mean(axis=0))) if len(x) else dict.fromkeys(models, math.nan)
    cell = {"n_oos_dates": len(x), "active_symbols": _active(counts), "qlike": means, "exact_pairs": exact_pairs,
            "spa_best_baseline": None, "spa_vs_pool_log_har": None, "mcs": None, "romano_wolf": {},
            "bootstrap": args, "in_mcs": False, "pass_PartB": False}
    if len(x) < 4:
        return cell
    best = min(BASELINES, key=lambda name: means[name])
    alt = x[:, comparators]
    names = [models[i] for i in comparators]
    best_spa = _spa(x[:, [baselines[best]]] - alt, args)
    pool_spa = best_spa if best == POOL_LOG_HAR else _spa(x[:, [baselines[POOL_LOG_HAR]]] - alt, args)
    mcs = model_confidence_set(x, alpha=spec["inference"]["mcs_alpha"], model_names=models, **args)
    in_mcs = PRIMARY in mcs.included_names and mcs.p_values[PRIMARY] >= spec["inference"]["mcs_alpha"]
    cell.update(
        spa_best_baseline=best_spa | {"baseline": best},
        spa_vs_pool_log_har=pool_spa,
        mcs=asdict(mcs),
        in_mcs=in_mcs,
        romano_wolf={base: asdict(romano_wolf_stepdown_pvals(x[:, [baselines[base]]] - alt, names=names, **args))
                     for base in (POOL_LOG_HAR, LOG_HAR, ATR14)},
        pass_PartB=in_mcs and all(means[PRIMARY] < means[base] for base in spec["promotion"]["part_b"]["baselines"]),
    )
    return cell


def vol_targeting(forecast: np.ndarray, next_log_returns: np.ndarray, cost_bps: float) -> dict[str, np.ndarray]:
    f = np.asarray(forecast, dtype=float)
    actual = np.asarray(next_log_returns, dtype=float)
    if f.shape != actual.shape or f.ndim not in (1, 2) or cost_bps < 0 or not math.isfinite(cost_bps):
        raise ValueError("Expected aligned exposure origins, next-session returns and nonnegative cost")
    good = _positive(f)
    weight = np.zeros_like(f)
    weight[good] = np.clip(0.10 / (math.sqrt(252) * np.sqrt(f[good])), 0.0, 2.0)
    previous = np.zeros_like(f)
    previous[1:] = weight[:-1]
    turnover = np.abs(weight - previous)
    with np.errstate(over="ignore", invalid="ignore"):
        gross = np.where(weight == 0.0, 0.0, weight * np.expm1(actual))
    net = gross - cost_bps * 1e-4 * turnover
    return {"weight": weight, "turnover": turnover, "net": np.where(np.isfinite(net), net, np.nan),
            "abstained": ~good}


def periodic_dsr(returns: np.ndarray, n_trials: int, trial_sharpes: Sequence[float]) -> dict:
    return asdict(deflated_sharpe_ratio(returns, n_trials_m=n_trials, trial_sharpes=tuple(trial_sharpes)))


def _economic_returns(panel, start, forecasts, universes, horizon, spec):
    idx = {ticker: j for j, ticker in enumerate(panel.symbols)}
    close = panel.close_log_returns
    future = close[start + 1:]
    products = {}
    for name in spec["economic_diagnostics"]["universes"]:
        columns = [idx[s] for s in universes[name]]
        returns = future[:, columns]
        for cost in (spec["cost_bps_primary"], spec["cost_bps_sensitivity"]):
            for model, pred in forecasts.items():
                f = pred[:-1, columns]
                stats = vol_targeting(f, returns, cost)
                net = stats["net"].mean(axis=1)
                products[name, horizon, cost, model] = (
                    net, float(stats["turnover"].mean()), int(stats["abstained"].sum()), f.size,
                )
    return products


def _economic_summary(products, spec) -> dict:
    sharpes = []
    for net, _, _, _ in products.values():
        valid = net[np.isfinite(net)]
        if len(valid) >= 2:
            sd = float(valid.std(ddof=1))
            if sd > 1e-12:
                sharpes.append(float(valid.mean()) / sd)
    n_trials = len(products)
    cells = []
    for (universe, h, cost, model), (net, turnover, abstained, origins) in products.items():
        dsr = periodic_dsr(net, n_trials, sharpes)
        utility = {}
        for comparator in (ATR14, POOL_LOG_HAR):
            base = products[universe, h, cost, comparator][0]
            keep = np.isfinite(net) & np.isfinite(base)
            utility[comparator] = float(252 * 10000 * np.mean(net[keep] - base[keep])) if keep.any() else math.nan
        finite = net[np.isfinite(net)]
        cells.append({"universe": universe, "horizon": h, "cost_bps": cost, "model": model,
                      "n_dates": len(finite), "n_origins": origins, "n_abstentions": abstained,
                      "mean_daily_turnover": turnover, "annualized_net_bps": float(252 * 10000 * finite.mean())
                      if finite.size else math.nan, "incremental_utility_bps_year": utility, "dsr": dsr,
                      "dsr_meets_reference": dsr["dsr"] is not None and
                      dsr["dsr"] >= spec["promotion"]["part_d"]["dsr_informational_cutoff"]})
    return {"n_trials": n_trials, "n_finite_trial_sharpes": len(sharpes), "cells": cells}


def promotion_decision(cells: Sequence[dict], pbo_by_h: dict[int, dict], spec: dict) -> tuple[str, list[dict]]:
    pbo_max = spec["promotion"]["part_c"]["pbo_cutoff"]
    reject_cutoff = spec["promotion"]["reject_pbo_ceiling"]
    evaluated = []
    for c in cells:
        pbo = pbo_by_h[c["horizon"]]["pbo"]
        passes_c = pbo < pbo_max
        evaluated.append(c | {"pbo_us_full": pbo, "pass_PartC": passes_c,
                              "pass_cell": c["pass_PartA"] and c["pass_PartB"] and passes_c})
    cells = evaluated
    core = [c for c in cells if c["universe"] == "US_FULL"]
    checks = [c for c in cells if c["universe"] in ("SPY", "QQQ")]
    if len(core) == 2 and all(c["pass_cell"] for c in core) and len(checks) == 4 and (
        sum(c["pass_PartB"] for c in checks) >= 2 and all(c["in_mcs"] for c in checks)
    ):
        return "PROMOTE_CANDIDATE", evaluated
    if not any(c["pass_PartA"] and c["pass_PartB"] and c["pbo_us_full"] <= reject_cutoff for c in cells):
        return "REJECT_ARCHIVE", evaluated
    return "MIXED", evaluated


def _summarize(data, universes, spec):
    primary, joint_series, zoo, sensitivity, pbo, economic, trials, audits = [], [], [], [], {}, {}, [], {}
    family = spec["primary_family"]
    admissions = (spec["admission_primary"], *spec["admission_sensitivities"])
    for mode in admissions:
        is_primary = mode == spec["admission_primary"]
        panel = build_panel(data, CUTOFF, mode)
        start = bisect_left(panel.dates, OOS_START)
        positions = {ticker: j for j, ticker in enumerate(panel.symbols)}
        for h in spec["horizons"]:
            predictions, refits = walk_forward(panel, universes, h, primary=is_primary, cadence=spec["refit_cadence_sessions"])
            audits[f"{mode}:H={h}"] = refits
            # The final H forecast origins have no label available in this vintage.
            actual = panel.y[h][start:-h]
            scored = {m: f[:-h] for m, f in predictions.items()}
            losses = {m: _pointwise_loss(actual, f) for m, f in scored.items()}
            if is_primary:
                economic.update(_economic_returns(panel, start, predictions, universes, h, spec))
            for universe in POOL_BY_UNIVERSE:
                columns = [positions[s] for s in universes[universe]]
                label = {"admission": mode, "horizon": h, "universe": universe}
                model_order = list(losses)
                common, common_counts = _mean_on_common_support([losses[m][:, columns] for m in model_order])
                ref = {m: float(common[common_counts > 0, i].mean()) if np.any(common_counts) else math.nan
                       for i, m in enumerate(model_order)}
                trials.append(label | {"n_dates": int(np.count_nonzero(common_counts)), "qlike": ref})
                if not is_primary:
                    sensitivity.append(trials[-1])
                    continue
                cell = _zoo_cell(losses, columns, h, spec)
                if universe not in family["universes"]:
                    cell["pass_PartB"] = None
                zoo.append(label | cell)
                if universe == spec["promotion"]["part_c"]["universe"]:
                    configs = [config_name(model, ridge) for model in CANDIDATES for ridge in RIDGES]
                    rows, _ = _mean_on_common_support([losses[m][:, columns] for m in configs])
                    pbo[h] = purged_pbo(-rows, n_blocks=spec["cscv_blocks"], purge=h - 1,
                                        embargo=spec["embargo_sessions"]) | {"configs": configs}
                if universe in family["universes"]:
                    pair, difference = _primary_pair(actual, scored, columns, h)
                    spa = cell["spa_vs_pool_log_har"]
                    primary.append(label | pair | {
                        "mre": spec["mre"][universe][POOL_LOG_HAR],
                        "p_spa": spa["p_consistent"] if spa else math.nan,
                        "pass_PartB": cell["pass_PartB"], "in_mcs": cell["in_mcs"],
                    })
                    joint_series.append(difference)

    length = max(map(len, joint_series))
    joint = np.column_stack([np.pad(series, (0, length - len(series)), constant_values=np.nan)
                             for series in joint_series])
    joint = joint[np.isfinite(joint).all(axis=1)]
    if len(primary) != family["K"]:
        raise ValueError("Unexpected primary multiplicity family")
    labels = [f"{c['universe']}:H={c['horizon']}" for c in primary]
    args = _bootstrap_args(len(joint), max(spec["horizons"]), spec)
    rw = romano_wolf_stepdown_pvals(joint, names=labels, **args) if len(joint) >= 3 else None
    holm = holm_adjust([c["hac"]["p"] for c in primary])
    for c, name, p in zip(primary, labels, holm):
        c["p_holm"] = p
        c["p_rw"] = rw.adjusted_p_values[name] if rw else math.nan
        c["pass_PartA"] = c["rel_gain"] >= c["mre"] and c["p_rw"] <= 0.05 and p <= 0.05 and c["p_spa"] <= 0.05
    verdict, primary = promotion_decision(primary, pbo, spec)
    return {"primary": primary, "primary_rw_joint": {"n_dates": len(joint), "bootstrap": args,
            "result": asdict(rw) if rw else None}, "zoo": zoo, "admission_sensitivity": sensitivity,
            "pbo": pbo, "economics": _economic_summary(economic, spec),
            "refit_audit": audits, "verdict": verdict}, trials


def _code_sha() -> str:
    files = (
        "research/volatility_vrp/src/volatility_vrp/v2_1/oos_validation.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/purged_pbo.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/intraday_features.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/ledger.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/panel_hexp.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/power_gate.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/qlike_exp_ridge.py",
        "research/validation_harness/src/validation_harness/inference.py",
        "research/validation_harness/src/validation_harness/metrics.py",
        "research/validation_harness/src/validation_harness/causal.py",
        "research/validation_harness/src/validation_harness/manifest.py",
        "research/structural_context/src/structural_context/volatility_estimators.py",
        "research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py",
        "research/avwap_oracle/src/avwap_oracle/oracle/permutation.py",
    )
    return compute_report_sha256({p: hashlib.sha256((ROOT / p).read_text(encoding="utf-8").encode()).hexdigest()
                                  for p in files})


class OosLedger(PilotLedger):
    def _append(self, record: Mapping) -> None:
        super()._append(dict(record, fold_id="EXPANDING_NYSE_21", seed=self.seed))


def _check_ledger_prefix(path: Path) -> None:
    lines = path.read_bytes().splitlines(keepends=True)
    if len(lines) < 3784 or hashlib.sha256(b"".join(lines[:3784])).hexdigest() != LEDGER_PREFIX_SHA:
        raise ValueError("P4a ledger prefix does not match cc917a8")
    runs = {}
    for line in lines[3784:]:
        entry = json.loads(line)
        if entry.get("phase") == PHASE and entry.get("family_id") == "P4B_RUN":
            runs[entry["trial_id"]] = entry
    if any(event["event"] != "END" or event["status"] != "ERROR" for event in runs.values()):
        raise ValueError("P4b ledger already contains an active or completed run")


def run_oos(
    catalog: Path | str, *, manifest_path: Path = MANIFEST, report_path: Path = REPORT, ledger_path: Path = LEDGER,
) -> dict:
    spec, seal = read_manifest(manifest_path)
    _check_ledger_prefix(ledger_path)
    universes = p2.load_universes()
    data = load_observations(catalog, (*universes["US_FULL"], *universes["ADR_DUAL"]), manifest_path=manifest_path)
    data_hash = hashlib.sha256()
    for symbol, series in data.items():
        for row in series:
            data_hash.update(canonical_json_dumps({"symbol": symbol, **asdict(row), "trade_date": row.trade_date.isoformat()})
                             .encode() + b"\n")
    ledger = OosLedger(ledger_path, manifest_sha256=seal, code_sha=_code_sha(), data_sha256=data_hash.hexdigest())
    ledger.provenance.update(phase=PHASE, oos_access=True)
    ledger.seed = spec["bootstrap_seed"]
    _check_ledger_prefix(ledger_path)
    with ledger.trial(family_id="P4B_RUN", config_id="SEALED_P4B_MANIFEST") as run:
        stats, trials = _summarize(data, universes, spec)
        payload = sanitize_strict_json({
            "schema_version": 1, **ledger.provenance, "config": spec, "universes": universes, **stats,
            "max_loaded_trade_date": max(row.trade_date for rows in data.values() for row in rows).isoformat(),
            "forecast_first_date": OOS_START.isoformat(), "forecast_last_date": CUTOFF.isoformat(),
            "observations_by_symbol": {symbol: len(rows) for symbol, rows in data.items()},
        })
        report = payload | {"report_sha256": compute_report_sha256(payload)}
        encoded = json.dumps(report, indent=2, sort_keys=True, allow_nan=False) + "\n"
        for cell in trials:
            for model, qlike in cell["qlike"].items():
                with ledger.trial(family_id="P4B_OOS_MODEL", config_id=cell["admission"], universe=cell["universe"],
                                  horizon=cell["horizon"], model=model, parent_trial_id=run.trial_id) as trial:
                    trial.result = {"mean_qlike": qlike, "n_dates": cell["n_dates"]}
        for cell in stats["primary"]:
            with ledger.trial(family_id="P4B_PRIMARY_K6", config_id="primary", universe=cell["universe"],
                              horizon=cell["horizon"], model=PRIMARY, baseline=POOL_LOG_HAR,
                              parent_trial_id=run.trial_id) as trial:
                trial.result = cell
        report_path.write_text(encoded, encoding="utf-8", newline="\n")
        run.result = payload
        run.status = stats["verdict"]
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, required=True)
    args = parser.parse_args()
    report = run_oos(args.catalog)
    print(f"P4b OOS report: {report['report_sha256']} ({report['verdict']})")


if __name__ == "__main__":
    main()
