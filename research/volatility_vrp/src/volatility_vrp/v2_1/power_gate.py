"""P3a prospective power from a purged pilot, with no access to later observations."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from bisect import bisect_left
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass
from datetime import date, timedelta
from pathlib import Path

import numpy as np
from scipy.special import logsumexp, ndtri

from avwap_oracle.math_core.nyse_calendar import get_session_bounds
from validation_harness import HoldoutBarrierBreachError, compute_report_sha256, sanitize_strict_json
from validation_harness.inference import newey_west_se
from validation_harness.metrics import qlike_loss

from . import intraday_features as intraday
from .ledger import PHASE, PilotLedger
from .qlike_exp_ridge import fit_qlike_exp_ridge


PILOT_START = date(2021, 1, 15)
PILOT_END = date(2022, 1, 13)
PILOT_SPLIT = date(2021, 7, 19)
EMBARGO = 22
RIDGE = 0.01
ALPHA = 0.05
POWER = 0.80
PRIMARY_FAMILY_SIZE = 8
ADMISSIONS = ("primary", "full_minutes", "exclude_early_close")
CANDIDATES = ("C_A", "C_B", "C_C")
ATR14, LOG_HAR, RW21 = "BaselineATR14", "Log-HAR+Duan", "RW21"
BASELINES = (ATR14, LOG_HAR, RW21)
CHAMPIONS = {"SPY": ATR14, "QQQ": ATR14, "ADR_DUAL": ATR14, "US_FULL": LOG_HAR}
MRE = {symbol: {ATR14: 0.050, LOG_HAR: 0.035} for symbol in ("SPY", "QQQ", "ADR_DUAL")}
MRE["US_FULL"] = {ATR14: 0.035, LOG_HAR: 0.020}

_REPO = Path(__file__).resolve().parents[5]
_RESEARCH = _REPO / "research/volatility_vrp"
REPORT_PATH = _RESEARCH / "reports/v2_1_p3a_power_gate.json"
LEDGER_PATH = _RESEARCH / "ledger/v2_1_trial_ledger.jsonl"


def _nyse_dates(start: date, end: date) -> tuple[date, ...]:
    return tuple(day for i in range((end - start).days + 1)
                 if get_session_bounds(day := start + timedelta(days=i)) is not None)


def project_oos() -> dict:
    """Count only approved calendar dates, without querying any market-data source."""
    sessions = _nyse_dates(PILOT_END + timedelta(days=1), intraday.MAX_TRADE_DATE)
    after_embargo = sessions[EMBARGO:]
    return {
        "source": "nyse_calendar.py", "end_date": intraday.MAX_TRADE_DATE.isoformat(),
        "sessions_after_pilot": len(sessions), "embargo_sessions": EMBARGO,
        "sessions_after_embargo": len(after_embargo), "oos_start_date": after_embargo[0].isoformat(),
        "T_oos_proj": {str(h): len(after_embargo) - h for h in intraday.HORIZONS},
    }


def _guard_dates(dates: Sequence[date]) -> None:
    for day in dates:
        if day > intraday.MAX_TRADE_DATE:
            raise HoldoutBarrierBreachError(f"Observation {day} exceeds the sealed cutoff")
        if day > PILOT_END:
            raise HoldoutBarrierBreachError(f"Observation {day} exceeds the pilot cutoff {PILOT_END}")
        if day < PILOT_START:
            raise ValueError(f"Observation {day} predates the fixed pilot")


def load_pilot(catalog: Path | str, symbols: Sequence[str]) -> dict[str, tuple[intraday.Observation, ...]]:
    data = intraday.load_intraday_observations(catalog, symbols=symbols, through=PILOT_END)
    for rows in data.values():
        _guard_dates(tuple(row.trade_date for row in rows))
    return data


def pilot_masks(dates: Sequence[date], target: intraday.Targets) -> tuple[np.ndarray, np.ndarray]:
    """Select only positive targets resolved before their relevant date boundary."""
    _guard_dates(dates)
    if any(a >= b for a, b in zip(dates, dates[1:])):
        raise ValueError("Pilot dates must be strictly increasing")
    n = len(dates)
    idx = np.arange(n)
    boundary = bisect_left(dates, PILOT_SPLIT)
    end = target.label_end_idx
    valid = (target.valid & (end > idx) & (end < n)
             & np.isfinite(target.variance) & (target.variance > 0))
    return valid & (idx < boundary) & (end < boundary), valid & (idx >= boundary)


def _positive(values: np.ndarray) -> np.ndarray:
    return np.isfinite(values) & (values > 0)


def calibrate_atr14(proxy: np.ndarray, target: np.ndarray) -> float:
    x, y = np.asarray(proxy, dtype=float), np.asarray(target, dtype=float)
    if x.ndim != 1 or x.shape != y.shape or not x.size or not np.all(_positive(x) & _positive(y)):
        return math.nan
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        scale = float(np.mean(y / x))
    return scale if math.isfinite(scale) and scale > 0 else math.nan


def forecast_atr14(scale: float, proxy: np.ndarray) -> np.ndarray:
    x = np.asarray(proxy, dtype=float)
    with np.errstate(over="ignore", under="ignore", invalid="ignore"):
        prediction = scale * x
    return np.where(_positive(x) & _positive(prediction) & (scale > 0), prediction, np.nan)


def forecast_log_har_duan(train_x: np.ndarray, train_y: np.ndarray, eval_x: np.ndarray) -> np.ndarray:
    x = np.asarray(train_x, dtype=float)
    y = np.asarray(train_y, dtype=float)
    ev = np.asarray(eval_x, dtype=float)
    if x.ndim != 2 or x.shape[1] != 3 or y.shape != (x.shape[0],) or ev.ndim != 2 or ev.shape[1] != 3:
        raise ValueError("Log-HAR+Duan requires exactly the three C_A columns")
    out = np.full(len(ev), np.nan)
    if not len(y) or not np.all(np.isfinite(x)) or not np.all(_positive(y)):
        return out
    # Exact constant columns have zero exposure, including in evaluation.
    varying = np.any(x != x[0], axis=0)
    with np.errstate(over="ignore", under="ignore", invalid="ignore", divide="ignore"):
        mean, std = x[:, varying].mean(axis=0), x[:, varying].std(axis=0)
        if not np.all(np.isfinite(mean)) or not np.all(_positive(std)):
            return out
        z = np.log(y)
        design = np.column_stack((np.ones(len(y)), (x[:, varying] - mean) / std))
        if not np.all(np.isfinite(design)):
            return out
        try:
            beta, _, rank, _ = np.linalg.lstsq(design, z, rcond=None)
        except np.linalg.LinAlgError:
            return out
        if rank != design.shape[1] or not np.all(np.isfinite(beta)):
            return out
        log_smear = logsumexp(z - design @ beta) - math.log(len(y))
        usable = np.isfinite(ev).all(axis=1)
        ev_design = np.column_stack((np.ones(int(usable.sum())), (ev[usable][:, varying] - mean) / std))
        forecast = np.exp(ev_design @ beta + log_smear)
    out[usable] = np.where(_positive(forecast), forecast, np.nan)
    return out


def point_losses(target: np.ndarray, forecast: np.ndarray) -> np.ndarray:
    y, f = np.asarray(target, dtype=float), np.asarray(forecast, dtype=float)
    if y.ndim != 1 or y.shape != f.shape:
        raise ValueError("Point loss inputs must be aligned vectors")
    paired = _positive(y) & _positive(f)
    losses = np.full(len(y), np.nan)
    with np.errstate(over="ignore", under="ignore", divide="ignore", invalid="ignore"):
        losses[paired] = [qlike_loss([r], [v]) for r, v in zip(y[paired], f[paired])]
    return losses


@dataclass(frozen=True)
class PairedDates:
    base: np.ndarray
    candidate: np.ndarray
    active_symbols: np.ndarray
    n_empty_dates: int


def paired_dates(base: np.ndarray, candidate: np.ndarray) -> PairedDates:
    """Aggregate equal-symbol losses within each date on one shared finite mask."""
    b, c = np.asarray(base, dtype=float), np.asarray(candidate, dtype=float)
    if b.ndim != 2 or b.shape != c.shape:
        raise ValueError("Both loss panels must have shape (dates, symbols)")
    common = np.isfinite(b) & np.isfinite(c)
    count = common.sum(axis=1)
    keep = count > 0
    n = count[keep]
    return PairedDates(np.sum(np.where(common, b, 0.0), axis=1)[keep] / n,
                       np.sum(np.where(common, c, 0.0), axis=1)[keep] / n,
                       n, int((~keep).sum()))


def hac_power(pairs: PairedDates, *, projected: int, max_lag: int | None, mre: float | None) -> dict:
    if projected <= 0:
        raise ValueError("T_oos_proj must be positive")
    delta = pairs.base - pairs.candidate
    nw = newey_west_se(delta, max_lag=max_lag)
    omega = nw.long_run_variance
    gamma_0 = float(np.mean((delta - nw.mean) ** 2)) if delta.size else math.nan
    # Exact constant differences have zero variance even if their mean rounds.
    if delta.size >= 2 and math.isfinite(delta[0]) and np.all(delta == delta[0]):
        omega = gamma_0 = 0.0
    mean_base = float(np.mean(pairs.base)) if delta.size else math.nan
    result = {"lag": nw.max_lag, "omega": omega, "gamma_0": gamma_0,
              "n_eff": math.nan, "mde_abs_nom": math.nan, "mde_abs_bonf8": math.nan,
              "mde_rel_nom": math.nan, "mde_rel_bonf8": math.nan,
              "verdict": "INVALID", "reason_code": None}
    if delta.size < 2:
        result["reason_code"] = "INSUFFICIENT_PAIRED_DATES"
    elif not math.isfinite(mean_base) or mean_base <= 0:
        result["reason_code"] = "NONPOSITIVE_BASELINE_LOSS"
    elif not math.isfinite(omega) or omega <= 0:
        result["reason_code"] = "NONPOSITIVE_HAC_VARIANCE"
    else:
        sigma_mean = math.sqrt(omega / projected)
        nominal = float((ndtri(1.0 - ALPHA) + ndtri(POWER)) * sigma_mean)
        bonf8 = float((ndtri(1.0 - ALPHA / PRIMARY_FAMILY_SIZE) + ndtri(POWER)) * sigma_mean)
        rel_nominal, rel_bonf8 = nominal / mean_base, bonf8 / mean_base
        if mre is None:
            verdict = "DESCRIPTIVE"
        elif rel_bonf8 <= mre:
            verdict = "POWERED"
        elif rel_nominal <= mre:
            verdict = "NOMINAL_ONLY"
        else:
            verdict = "UNDERPOWERED"
        result.update(n_eff=projected * (gamma_0 / omega), mde_abs_nom=nominal, mde_abs_bonf8=bonf8,
                      mde_rel_nom=rel_nominal, mde_rel_bonf8=rel_bonf8, verdict=verdict)
    return result


def _symbol_losses(series: intraday.IntradayFeatures, horizon: int) -> dict[str, np.ndarray]:
    target = series.targets[horizon]
    train, evaluate = pilot_masks(series.dates, target)
    matrices = {"C_A": series.c_a, "C_B": series.c_b, "C_C": series.c_c,
                ATR14: series.atr14_var_proxy[:, None], LOG_HAR: series.c_a}
    result = {}
    for model, x in matrices.items():
        usable = np.isfinite(x).all(axis=1) if model != ATR14 else _positive(x[:, 0])
        train_rows, eval_rows = train & usable, evaluate & usable
        forecast = np.full(len(x), np.nan)
        if train_rows.sum() >= max(x.shape[1] + 10, 30) and eval_rows.any():
            y_train = target.variance[train_rows]
            if model == ATR14:
                scale = calibrate_atr14(x[train_rows, 0], y_train)
                forecast[eval_rows] = forecast_atr14(scale, x[eval_rows, 0])
            elif model == LOG_HAR:
                forecast[eval_rows] = forecast_log_har_duan(x[train_rows], y_train, x[eval_rows])
            else:
                fitted = fit_qlike_exp_ridge(x[train_rows], y_train, ridge_lambda=RIDGE)
                forecast[eval_rows] = fitted.predict(x[eval_rows]).variance
        result[model] = point_losses(target.variance, forecast)
    rw = np.where(evaluate & _positive(series.rw21_rv), series.rw21_rv, np.nan)
    result[RW21] = point_losses(target.variance, rw)
    return result


def _panels(data: Mapping[str, Sequence[intraday.Observation]], dates: tuple[date, ...], mode: intraday.AdmissionMode):
    eval_days = tuple(day for day in dates if day >= PILOT_SPLIT)
    position = {day: i for i, day in enumerate(eval_days)}
    panels = {h: {model: np.full((len(eval_days) - h, len(data)), np.nan)
                  for model in (*CANDIDATES, *BASELINES)} for h in intraday.HORIZONS}
    for j, rows in enumerate(data.values()):
        series = intraday.build_intraday_features(rows, admission=mode)
        for h, panel in panels.items():
            indices = [(i, position[day]) for i, day in enumerate(series.dates)
                       if day in position and position[day] < len(eval_days) - h]
            if indices:
                origin_rows, date_rows = zip(*indices)
                for model, losses in _symbol_losses(series, h).items():
                    panel[model][list(date_rows), j] = losses[list(origin_rows)]
    return panels


def _config() -> dict:
    return {
        "experiment": "v2-1/P3a", "phase": PHASE, "oos_access": False, "holdout_access": False,
        "pilot": {"start": PILOT_START.isoformat(), "end": PILOT_END.isoformat(),
                  "split": PILOT_SPLIT.isoformat(), "train_resolution": "strictly_before_split"},
        "ridge_lambda": RIDGE, "alpha_one_sided": ALPHA, "target_power": POWER,
        "primary_family_size": PRIMARY_FAMILY_SIZE, "horizons": intraday.HORIZONS,
        "champions": CHAMPIONS, "mre": MRE, "admission_modes": ADMISSIONS,
        "candidates": CANDIDATES, "baselines": BASELINES,
        "fit_unit": "symbol", "min_train": "max(p+10,30); RW21 has no fit",
        "date_aggregation": "equal_weight_on_common_symbols",
        "empty_dates": "pilot_eval_calendar_excluding_H_boundary_origins",
        "hac_time_index": "nonempty_paired_dates_in_calendar_order",
        "projection": project_oos(),
    }


def _code_sha() -> str:
    paths = (
        "research/volatility_vrp/src/volatility_vrp/v2_1/power_gate.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/ledger.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/intraday_features.py",
        "research/volatility_vrp/src/volatility_vrp/v2_1/qlike_exp_ridge.py",
        "research/avwap_oracle/src/avwap_oracle/math_core/nyse_calendar.py",
        "research/structural_context/src/structural_context/volatility_estimators.py",
        "research/validation_harness/src/validation_harness/metrics.py",
        "research/validation_harness/src/validation_harness/inference.py",
    )
    source_sha = {name: hashlib.sha256((_REPO / name).read_text(encoding="utf-8").encode()).hexdigest()
                  for name in paths}
    return compute_report_sha256(source_sha)


def _build_report(data, universes, config, provenance, ledger: PilotLedger, parent_trial_id: str) -> dict:
    dates = _nyse_dates(PILOT_START, PILOT_END)
    symbol_columns = {symbol: j for j, symbol in enumerate(data)}
    primary, secondary = [], []
    for mode in ADMISSIONS:
        panels = _panels(data, dates, mode)
        for universe, symbols in universes.items():
            if not symbols:
                continue
            columns = [symbol_columns[symbol] for symbol in symbols]
            for h, panel in panels.items():
                projected = config["projection"]["T_oos_proj"][str(h)]
                for model in CANDIDATES:
                    for baseline in BASELINES:
                        is_primary = mode == "primary" and model == "C_C" and baseline == CHAMPIONS.get(universe)
                        family = "PRIMARY_8" if is_primary else "SECONDARY"
                        with ledger.trial(family_id=family, config_id=mode, universe=universe, horizon=h,
                                          model=model, baseline=baseline, parent_trial_id=parent_trial_id) as trial:
                            mre = MRE.get(universe, {}).get(baseline)
                            paired = paired_dates(panel[baseline][:, columns], panel[model][:, columns])
                            b, c, n = paired.base, paired.candidate, paired.active_symbols
                            corr = (float(np.corrcoef(b, c)[0, 1])
                                    if len(b) > 1 and np.any(b != b[0]) and np.any(c != c[0]) else math.nan)
                            fixed = hac_power(paired, projected=projected, max_lag=h - 1, mre=mre)
                            cell = {
                                "universe": universe, "horizon": h, "model": model, "baseline": baseline,
                                "admission": mode, "mre": mre, "T_oos_proj": projected,
                                "n_eval_dates": len(n), "n_empty_dates": paired.n_empty_dates,
                                "active_symbols": {"min": int(n.min()), "mean": float(n.mean()), "max": int(n.max())}
                                if n.size else {"min": None, "mean": None, "max": None},
                                "mean_L_base": float(b.mean()) if n.size else math.nan,
                                "mean_L_cand": float(c.mean()) if n.size else math.nan,
                                "mean_delta": float((b - c).mean()) if n.size else math.nan,
                                "corr_losses": corr, "hac": fixed,
                                "hac_auto": hac_power(paired, projected=projected, max_lag=None, mre=mre),
                            }
                            trial.result, trial.status, trial.reason_code = cell, fixed["verdict"], fixed["reason_code"]
                            (primary if is_primary else secondary).append(cell)
    if len(primary) != PRIMARY_FAMILY_SIZE:
        raise ValueError("Unexpected size of the frozen primary family")
    report = {
        "schema_version": 1, **provenance, "config": config, "universes": universes,
        "pilot_session_count": len(dates),
        "pilot_observations_by_symbol": {symbol: len(rows) for symbol, rows in data.items()},
        "primary_cells": primary, "secondary_cells": secondary,
    }
    return {**report, "report_sha256": compute_report_sha256(report)}


def run_pilot(catalog: Path | str, *, report_path: Path = REPORT_PATH, ledger_path: Path = LEDGER_PATH) -> dict:
    universes = intraday.load_universes()
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data = load_pilot(catalog, symbols)
    config = _config()
    manifest_sha = compute_report_sha256({**config, "universes": universes})
    data_sha = compute_report_sha256({
        symbol: [{**asdict(row), "trade_date": row.trade_date.isoformat()} for row in observations]
        for symbol, observations in data.items()
    })
    code_sha = _code_sha()
    ledger = PilotLedger(ledger_path, manifest_sha256=manifest_sha, code_sha=code_sha, data_sha256=data_sha)
    with ledger.trial(family_id="P3A_RUN", config_id="FROZEN_PILOT") as run:
        result = _build_report(data, universes, config, ledger.provenance, ledger, run.trial_id)
        clean = sanitize_strict_json(result)
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(clean, sort_keys=True, indent=2, allow_nan=False) + "\n",
                               encoding="utf-8", newline="\n")
        run.result = {key: value for key, value in clean.items() if key != "report_sha256"}
    return clean


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=os.environ.get("QOT_V2_1_PILOT_CATALOG"))
    args = parser.parse_args()
    if args.catalog is None:
        parser.error("--catalog or QOT_V2_1_PILOT_CATALOG is required")
    report = run_pilot(args.catalog)
    print(f"P3a pilot report: {report['report_sha256']}")


if __name__ == "__main__":
    main()
