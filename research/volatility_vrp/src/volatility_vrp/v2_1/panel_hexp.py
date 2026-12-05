"""P4a blind power gate for pilot-only pooled QLIKE and HExp forecasts."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path

import numpy as np
from scipy.special import ndtri

from validation_harness import compute_report_sha256, sanitize_strict_json

from . import intraday_features as intraday
from .ledger import PilotLedger
from .power_gate import (
    ADMISSIONS,
    ALPHA,
    ATR14,
    CHAMPIONS,
    LOG_HAR,
    MRE,
    PILOT_END,
    PILOT_SPLIT,
    PILOT_START,
    POWER,
    _guard_dates,
    _nyse_dates,
    calibrate_atr14,
    forecast_atr14,
    forecast_log_har_duan,
    load_pilot,
    pilot_masks,
    point_losses,
    project_oos,
)
from .qlike_exp_ridge import QlikeExpRidgeFit, fit_qlike_exp_ridge


PHASE = "PILOT_POWER_GATE_P4A"
DECAYS = (0.0, 0.8, 21.0 / 22.0)
MIN_LEVEL = 22
MIN_POOL_TRAIN = 10
MIN_DEN_22 = 0.75 * (1.0 - DECAYS[2] ** 22) / (1.0 - DECAYS[2])
RIDGES = (0.01, 0.1, 1.0)
CANDIDATES = ("Pool_C_A", "Pool_C_B", "Pool_C_C", "Pool_HExp_A", "Pool_HExp_B", "Pool_HExp_C")
POOL_LOG_HAR = "Pool_Log-HAR+Duan"
BASELINES = (LOG_HAR, POOL_LOG_HAR, ATR14)
FAMILY_SIZES = {"nom": 1, "bonf2": 2, "bonf4": 4, "bonf8": 8}
POOL_BY_UNIVERSE = {
    "US_FULL": "US_FULL", "SPY": "US_FULL", "QQQ": "US_FULL", "US_INDEX": "US_FULL",
    "ADR_DUAL": "ADR_DUAL",
}
POOL_NAMES = {"US_FULL": "Pool_US", "ADR_DUAL": "Pool_ADR"}

_REPO = Path(__file__).resolve().parents[5]
_RESEARCH = _REPO / "research/volatility_vrp"
REPORT_PATH = _RESEARCH / "reports/v2_1_p4a_power_gate.json"
LEDGER_PATH = _RESEARCH / "ledger/v2_1_trial_ledger.jsonl"


def _positive(values: np.ndarray) -> np.ndarray:
    return np.isfinite(values) & (values > 0.0)


def hexp_smooth(values: np.ndarray) -> np.ndarray:
    """Return three exponential averages on the original NYSE session grid."""
    z = np.asarray(values, dtype=float)
    if z.ndim != 1:
        raise ValueError("HExp requires a vector on the NYSE grid")
    decay = np.asarray(DECAYS)
    numerators, denominators = np.zeros(3), np.zeros(3)
    out = np.full((len(z), 3), np.nan)
    valid_count = 0
    for i, value in enumerate(z):
        numerators *= decay
        denominators *= decay
        numerators[0] = 0.0
        if not math.isfinite(value):
            continue
        numerators += value
        denominators += 1.0
        valid_count += 1
        if valid_count >= MIN_LEVEL and denominators[2] >= MIN_DEN_22:
            with np.errstate(invalid="ignore", divide="ignore"):
                means = numerators / denominators
            out[i] = np.where(np.isfinite(means) & (denominators > 0.0), means, np.nan)
    return out


def _bounded_ratio(numerator: np.ndarray, denominator: np.ndarray, lower: float) -> np.ndarray:
    valid = np.isfinite(numerator) & _positive(denominator)
    with np.errstate(over="ignore", invalid="ignore"):
        ratio = np.divide(numerator, denominator, out=np.full_like(numerator, np.nan), where=valid)
    # Reconciled components can differ by floating-point rounding.
    tolerance = 16.0 * np.finfo(float).eps
    in_range = (ratio >= lower - tolerance) & (ratio <= 1.0 + tolerance)
    return np.where(in_range, np.clip(ratio, lower, 1.0), np.nan)


def build_hexp_features(series: intraday.IntradayFeatures, rv_total: np.ndarray) -> np.ndarray:
    """Assemble HExp_C. Its first three and five columns are HExp_A and HExp_B."""
    total = hexp_smooth(rv_total)
    intraday_ok = np.isfinite(series.rv_intraday) & np.isfinite(series.rs_neg) & np.isfinite(series.rs_pos)
    intraday_rv = hexp_smooth(np.where(intraday_ok, series.rv_intraday, np.nan))[:, :2]
    neg = hexp_smooth(np.where(intraday_ok, series.rs_neg, np.nan))[:, :2]
    pos = hexp_smooth(np.where(intraday_ok, series.rs_pos, np.nan))[:, :2]
    on_ok = np.isfinite(rv_total) & np.isfinite(series.overnight_sq)
    overnight = hexp_smooth(np.where(on_ok, series.overnight_sq, np.nan))[:, :2]
    total_on = hexp_smooth(np.where(on_ok, rv_total, np.nan))[:, :2]
    logs = np.log(total, out=np.full_like(total, np.nan), where=_positive(total))
    return np.column_stack((
        logs, _bounded_ratio(neg - pos, intraday_rv, -1.0),
        _bounded_ratio(overnight, total_on, 0.0), series.c_c[:, 7:9],
    ))


def training_log_level(dates: Sequence[date], rv_total: np.ndarray) -> float:
    """Estimate the symbol level from positive realized variances before the split."""
    _guard_dates(dates)
    variance = np.asarray(rv_total, dtype=float)
    if variance.shape != (len(dates),) or any(a >= b for a, b in zip(dates, dates[1:])):
        raise ValueError("Level inputs must share a strictly increasing session grid")
    train = variance[np.asarray([day < PILOT_SPLIT for day in dates], dtype=bool) & _positive(variance)]
    return float(np.mean(np.log(train))) if train.size >= MIN_LEVEL else math.nan


def _center_features(features: np.ndarray, log_level: float | np.ndarray) -> np.ndarray:
    centered = np.array(features, dtype=float, copy=True)
    with np.errstate(over="ignore", invalid="ignore"):
        centered[:, :3] -= np.asarray(log_level)[..., None]
    return centered


def normalize_pool_training(
    features: np.ndarray, target: np.ndarray, train: np.ndarray, log_level: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Return eligible purged training rows in common variance units."""
    if not math.isfinite(log_level):
        return np.empty((0, features.shape[1])), np.empty(0)
    rows = train & np.isfinite(features).all(axis=1) & _positive(target)
    x = _center_features(features[rows], log_level)
    with np.errstate(over="ignore", under="ignore", divide="ignore", invalid="ignore"):
        y = target[rows] / np.exp(log_level)
    valid = np.isfinite(x).all(axis=1) & _positive(y)
    if np.count_nonzero(valid) < MIN_POOL_TRAIN:
        return x[:0], y[:0]
    return x[valid], y[valid]


def _rescale(prediction: np.ndarray, log_level: float | np.ndarray) -> np.ndarray:
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        variance = prediction * np.exp(log_level)
    return np.where(_positive(variance), variance, np.nan)


def predict_pool_rows(fit: QlikeExpRidgeFit, features: np.ndarray, log_level: float) -> np.ndarray:
    """Limit an unrepresentable prediction to the affected evaluation row."""
    out = np.full(len(features), np.nan)
    if fit.reason is not None or not math.isfinite(log_level):
        return out
    x = _center_features(features, log_level)
    for i in np.flatnonzero(np.isfinite(x).all(axis=1)):
        out[i] = fit.predict(x[i:i + 1]).variance[0]
    return _rescale(out, log_level)


def forecast_pooled_duan(
    train_x: np.ndarray, train_y: np.ndarray, eval_x: np.ndarray, log_level: float | np.ndarray,
) -> np.ndarray:
    """Fit Duan on normalized C_A rows and forecast in each evaluation symbol's units."""
    pred = forecast_log_har_duan(train_x, train_y, _center_features(eval_x, log_level))
    return _rescale(pred, log_level)


def blind_hac_power(
    base: np.ndarray, candidate: np.ndarray, *, projected: int, max_lag: int | None, mre: float | None,
) -> dict:
    """Zero-pad the Bartlett scores on the calendar and normalize by observed pairs."""
    b, c = np.asarray(base, dtype=float), np.asarray(candidate, dtype=float)
    if b.ndim != 1 or b.shape != c.shape or projected <= 0 or (max_lag is not None and max_lag < 0):
        raise ValueError("Expected aligned calendar losses, positive projection, and nonnegative lag")
    paired = np.isfinite(b) & np.isfinite(c)
    n_dates = len(b)
    n_pairs = int(paired.sum())
    if max_lag is None:
        max_lag = int(math.floor(4.0 * (n_dates / 100.0) ** (2.0 / 9.0)))
    lag = min(max(0, n_dates - 1), max_lag)
    result = {
        "lag": lag, "gamma_0": math.nan, "omega": math.nan, "n_eff": math.nan,
        "mre": mre, "verdict": "INVALID", "reason_code": "INSUFFICIENT_PAIRED_DATES",
        "le_mre": dict.fromkeys(FAMILY_SIZES),
        **{f"mde_{unit}_{family}": math.nan for unit in ("abs", "rel") for family in FAMILY_SIZES},
    }
    if n_pairs < 2:
        return result

    b, c = b[paired], c[paired]
    with np.errstate(over="ignore", invalid="ignore", under="ignore"):
        diff = b - c
        centered = np.zeros(n_dates)
        if not (math.isfinite(diff[0]) and np.all(diff == diff[0])):
            centered[paired] = diff - np.mean(diff)
        gamma_0 = float(centered @ centered) / n_pairs
        omega = gamma_0
        for ell in range(1, lag + 1):
            gamma = float(centered[ell:] @ centered[:-ell]) / n_pairs
            omega += 2.0 * (1.0 - ell / (lag + 1)) * gamma
        mean_base = float(np.mean(b))
    result.update(gamma_0=gamma_0, omega=omega)
    se = math.sqrt(omega / n_pairs) if omega > 0.0 else math.nan
    if not math.isfinite(se) or omega <= 1e-24 or gamma_0 <= 1e-24:
        result["reason_code"] = "DEGENERATE_HAC_VARIANCE"
    elif not math.isfinite(mean_base) or mean_base <= 0.0:
        result["reason_code"] = "NONPOSITIVE_BASELINE_LOSS"
    else:
        sigma_mean = math.sqrt(omega / projected)
        absolute_bounds = {
            family: float((ndtri(1.0 - ALPHA / multiplicity) + ndtri(POWER)) * sigma_mean)
            for family, multiplicity in FAMILY_SIZES.items()
        }
        relative_bounds = {family: bound / mean_base for family, bound in absolute_bounds.items()}
        if any(not math.isfinite(bound) for bound in relative_bounds.values()):
            result["reason_code"] = "NONFINITE_RELATIVE_MDE"
            return result
        result.update(n_eff=projected * (gamma_0 / omega), reason_code=None)
        for family, relative in relative_bounds.items():
            result[f"mde_abs_{family}"] = absolute_bounds[family]
            result[f"mde_rel_{family}"] = relative
            result["le_mre"][family] = None if mre is None else relative <= mre
        thresholds = result["le_mre"]
        if mre is None:
            result["verdict"] = "DESCRIPTIVE"
        elif thresholds["bonf8"]:
            result["verdict"] = "POWERED_B8"
        elif thresholds["bonf4"]:
            result["verdict"] = "POWERED_B4"
        elif thresholds["bonf2"]:
            result["verdict"] = "POWERED_B2"
        elif thresholds["nom"]:
            result["verdict"] = "NOMINAL_ONLY"
        else:
            result["verdict"] = "UNDERPOWERED"
    return result


@dataclass(frozen=True)
class _Symbol:
    series: intraday.IntradayFeatures
    log_level: float
    features: Mapping[str, np.ndarray]


@dataclass(frozen=True)
class _Sample:
    symbol: _Symbol
    target: np.ndarray
    train: np.ndarray
    eval_idx: np.ndarray
    calendar_idx: np.ndarray


def _symbol_series(
    data: Mapping[str, Sequence[intraday.Observation]], mode: intraday.AdmissionMode,
) -> dict[str, _Symbol]:
    symbols = {}
    for ticker, rows in data.items():
        _guard_dates(tuple(row.trade_date for row in rows))
        series = intraday.build_intraday_features(rows, admission=mode)
        by_date = {row.trade_date: row.rv.total for row in rows if row.rv is not None}
        catalog_total = np.array([by_date.get(day, math.nan) for day in series.dates], dtype=float)
        reconciled = np.isfinite(series.rv_intraday) & np.isfinite(series.overnight_sq)
        catalog_total = np.where(reconciled, catalog_total, np.nan)
        # P2 censors zeros for its log features. HExp counts admitted finite zeros.
        total = np.where(np.isfinite(catalog_total) & (series.rv_intraday + series.overnight_sq == 0.0),
                         0.0, series.rv_total)
        hexp = build_hexp_features(series, total)
        features = dict(zip(CANDIDATES, (series.c_a, series.c_b, series.c_c, hexp[:, :3], hexp[:, :5], hexp)))
        symbols[ticker] = _Symbol(series, training_log_level(series.dates, series.rv_total), features)
    return symbols


def _sample(symbol: _Symbol, horizon: int, calendar_idx: Mapping[date, int]) -> _Sample:
    target = symbol.series.targets[horizon]
    train, evaluate = pilot_masks(symbol.series.dates, target)
    indices = np.flatnonzero(evaluate)
    positions = np.array([calendar_idx[symbol.series.dates[i]] for i in indices], dtype=int)
    return _Sample(symbol, target.variance, train, indices, positions)


def _symbol_baselines(sample: _Sample) -> tuple[np.ndarray, np.ndarray]:
    series, y = sample.symbol.series, sample.target
    idx = sample.eval_idx
    har_train = sample.train & np.isfinite(series.c_a).all(axis=1)
    atr_train = sample.train & _positive(series.atr14_var_proxy)
    # Preserve the per-symbol calibration thresholds in P3a.
    har = np.full(len(idx), np.nan)
    atr = np.full(len(idx), np.nan)
    if np.count_nonzero(har_train) >= 30:
        har = forecast_log_har_duan(series.c_a[har_train], y[har_train], series.c_a[idx])
    if np.count_nonzero(atr_train) >= 30:
        scale = calibrate_atr14(series.atr14_var_proxy[atr_train], y[atr_train])
        atr = forecast_atr14(scale, series.atr14_var_proxy[idx])
    return har, atr


def _pool_training(samples: Mapping[str, _Sample], members: Sequence[str], feature: str):
    eligible = {}
    for ticker in members:
        sample = samples[ticker]
        x = sample.symbol.features[feature]
        xy = normalize_pool_training(x, sample.target, sample.train, sample.symbol.log_level)
        if xy[1].size:
            eligible[ticker] = xy
    if not eligible:
        return eligible, np.empty((0, samples[members[0]].symbol.features[feature].shape[1])), np.empty(0)
    x_parts, y_parts = zip(*eligible.values())
    return eligible, np.concatenate(x_parts), np.concatenate(y_parts)


def _loss_panels(samples: Mapping[str, _Sample], universes, n_dates: int):
    columns = {ticker: i for i, ticker in enumerate(samples)}
    baselines = {model: np.full((n_dates, len(columns)), np.nan) for model in BASELINES}
    forecasts = {lam: {model: np.full((n_dates, len(columns)), np.nan) for model in CANDIDATES}
                 for lam in RIDGES}
    counts = {}
    for ticker, sample in samples.items():
        for model, pred in zip((LOG_HAR, ATR14), _symbol_baselines(sample)):
            baselines[model][sample.calendar_idx, columns[ticker]] = point_losses(sample.target[sample.eval_idx], pred)

    for pool in POOL_NAMES:
        for model in CANDIDATES:
            eligible, train_x, train_y = _pool_training(samples, universes[pool], model)
            counts[pool, model] = (len(eligible), len(train_y))
            if not eligible:
                continue
            fits = {lam: fit_qlike_exp_ridge(train_x, train_y, ridge_lambda=lam) for lam in RIDGES}
            for ticker in eligible:
                sample = samples[ticker]
                x = sample.symbol.features[model][sample.eval_idx]
                y = sample.target[sample.eval_idx]
                level = sample.symbol.log_level
                col = columns[ticker]
                for lam, fit in fits.items():
                    pred = predict_pool_rows(fit, x, level)
                    forecasts[lam][model][sample.calendar_idx, col] = point_losses(y, pred)
            if model == "Pool_C_A":
                pool_samples = [samples[ticker] for ticker in eligible]
                sizes = [len(sample.eval_idx) for sample in pool_samples]
                x_eval = np.concatenate([s.symbol.features[model][s.eval_idx] for s in pool_samples])
                levels = np.repeat([s.symbol.log_level for s in pool_samples], sizes)
                predictions = forecast_pooled_duan(train_x, train_y, x_eval, levels)
                for ticker, sample, pred in zip(
                    eligible, pool_samples, np.split(predictions, np.cumsum(sizes)[:-1]),
                ):
                    baselines[POOL_LOG_HAR][sample.calendar_idx, columns[ticker]] = point_losses(
                        sample.target[sample.eval_idx], pred,
                    )
    return baselines, forecasts, counts


def _paired_cell(base: np.ndarray, candidate: np.ndarray, *, horizon: int, projected: int, mre: float | None):
    common = np.isfinite(base) & np.isfinite(candidate)
    count = common.sum(axis=1)
    keep = count > 0
    active = count[keep]
    b, c = np.full(len(count), np.nan), np.full(len(count), np.nan)
    b[keep] = np.sum(base, axis=1, where=common)[keep] / active
    c[keep] = np.sum(candidate, axis=1, where=common)[keep] / active
    corr = math.nan
    if len(active) > 1 and np.any(b[keep] != b[keep][0]) and np.any(c[keep] != c[keep][0]):
        corr = float(np.corrcoef(b[keep], c[keep])[0, 1])
    return {
        "n_eval_dates": len(count), "n_paired_dates": len(active), "n_empty_dates": int((~keep).sum()),
        "active_symbols": {"min": int(active.min()), "mean": float(active.mean()), "max": int(active.max())}
        if active.size else {"min": None, "mean": None, "max": None},
        "mean_L_base": float(b[keep].mean()) if active.size else math.nan,
        "corr_losses": corr, "mre": mre,
        "hac": blind_hac_power(b, c, projected=projected, max_lag=horizon - 1, mre=mre),
        "hac_auto": blind_hac_power(b, c, projected=projected, max_lag=None, mre=mre),
    }


def _config() -> dict:
    return {
        "experiment": "v2-1/P4a", "phase": PHASE, "oos_access": False, "holdout_access": False,
        "pilot": {"start": PILOT_START.isoformat(), "end": PILOT_END.isoformat(),
                  "split": PILOT_SPLIT.isoformat(), "train_resolution": "strictly_before_split"},
        "ridge_lambdas": RIDGES, "primary_ridge_lambda": RIDGES[0], "alpha_one_sided": ALPHA,
        "target_power": POWER, "family_sizes": FAMILY_SIZES, "horizons": intraday.HORIZONS,
        "champions": CHAMPIONS, "mre": MRE, "admission_modes": ADMISSIONS,
        "candidates": CANDIDATES, "baselines": BASELINES,
        "pool_by_universe": POOL_BY_UNIVERSE, "pool_names": POOL_NAMES,
        "min_level_sessions": MIN_LEVEL, "min_purged_pool_rows_per_symbol": MIN_POOL_TRAIN,
        "hexp_decay": DECAYS, "hexp_min_den_22": MIN_DEN_22,
        "date_aggregation": "equal_weight_on_common_symbols",
        "hac_time_index": "pilot_eval_calendar_centered_paired_scores_zero_padded",
        "hac_variance_denominator": "observed_paired_dates",
        "projection": project_oos(),
    }


def _code_sha() -> str:
    paths = (
        "research/volatility_vrp/src/volatility_vrp/v2_1/panel_hexp.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/power_gate.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/ledger.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/intraday_features.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/qlike_exp_ridge.py",
        "research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py",
        "research/structural_context/src/structural_context/volatility_estimators.py",
        "research/validation_harness/src/validation_harness/metrics.py",
        "research/validation_harness/src/validation_harness/inference.py",
        "research/validation_harness/src/validation_harness/manifest.py",
        "research/validation_harness/src/validation_harness/causal.py",
    )
    hashes = {name: hashlib.sha256((_REPO / name).read_text(encoding="utf-8").encode()).hexdigest()
              for name in paths}
    return compute_report_sha256(hashes)


def _build_cells(data, universes, config, ledger: PilotLedger, run_id: str) -> list[dict]:
    eval_dates = _nyse_dates(PILOT_SPLIT, PILOT_END)
    columns = {ticker: j for j, ticker in enumerate(data)}
    cells = []
    for mode in ADMISSIONS:
        series = _symbol_series(data, mode)
        for horizon in intraday.HORIZONS:
            dates = eval_dates[:-horizon]
            by_date = {day: i for i, day in enumerate(dates)}
            samples = {ticker: _sample(s, horizon, by_date) for ticker, s in series.items()}
            baselines, forecasts, counts = _loss_panels(samples, universes, len(dates))
            projected = config["projection"]["T_oos_proj"][str(horizon)]
            for universe, pool in POOL_BY_UNIVERSE.items():
                idx = [columns[ticker] for ticker in universes[universe]]
                for lam, models in forecasts.items():
                    for model, candidate in models.items():
                        n_train_symbols, n_pool_train = counts[pool, model]
                        for baseline, base in baselines.items():
                            mre = MRE.get(universe, {}).get(baseline)
                            with ledger.trial(
                                family_id="P4A_BLIND_POWER", config_id=f"{mode}:ridge={lam}",
                                universe=universe, horizon=horizon, model=model, baseline=baseline,
                                parent_trial_id=run_id,
                            ) as trial:
                                cell = {
                                    "universe": universe, "pool": POOL_NAMES[pool], "horizon": horizon,
                                    "model": model, "baseline": baseline, "admission": mode, "ridge_lambda": lam,
                                    "T_oos_proj": projected, "n_train_symbols": n_train_symbols,
                                    "n_pool_train": n_pool_train,
                                    **_paired_cell(base[:, idx], candidate[:, idx], horizon=horizon,
                                                   projected=projected, mre=mre),
                                }
                                trial.result = cell
                                trial.status = cell["hac"]["verdict"]
                                trial.reason_code = cell["hac"]["reason_code"]
                                cells.append(cell)
    return cells


def run_pilot(catalog: Path | str, *, report_path: Path = REPORT_PATH, ledger_path: Path = LEDGER_PATH) -> dict:
    """Run the blind pilot and append the run and cell digests to the existing ledger."""
    universes = intraday.load_universes()
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data = load_pilot(catalog, symbols)
    config = _config()
    ledger = PilotLedger(
        ledger_path, manifest_sha256=compute_report_sha256({**config, "universes": universes}),
        code_sha=_code_sha(), data_sha256=compute_report_sha256({
            ticker: [{**asdict(row), "trade_date": row.trade_date.isoformat()} for row in rows]
            for ticker, rows in data.items()
        }),
    )
    ledger.provenance.update(phase=PHASE)
    with ledger.trial(family_id="P4A_RUN", config_id="FROZEN_PILOT") as run:
        cells = _build_cells(data, universes, config, ledger, run.trial_id)
        report = sanitize_strict_json({
            "schema_version": 1, **ledger.provenance, "config": config, "universes": universes,
            "pilot_observations_by_symbol": {ticker: len(rows) for ticker, rows in data.items()},
            "cells": cells,
        })
        result = {**report, "report_sha256": compute_report_sha256(report)}
        encoded = json.dumps(result, sort_keys=True, indent=2, allow_nan=False) + "\n"
        report_path.write_text(encoded, encoding="utf-8", newline="\n")
        run.result = report
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, required=True)
    args = parser.parse_args()
    report = run_pilot(args.catalog)
    print(f"P4a blind pilot report: {report['report_sha256']}")


if __name__ == "__main__":
    main()
