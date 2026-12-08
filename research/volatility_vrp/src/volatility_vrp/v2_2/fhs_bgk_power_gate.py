"""Pilot-only blind HAC power for the P5 cone and barrier comparisons."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from dataclasses import asdict
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np
from scipy.special import ndtri

from validation_harness import compute_report_sha256, sanitize_strict_json
from volatility_vrp.v2_1 import intraday_features as intraday
from volatility_vrp.v2_1.panel_hexp import POOL_BY_UNIVERSE, _Sample, _symbol_baselines, _symbol_series
from volatility_vrp.v2_1.power_gate import _guard_dates, _nyse_dates, pilot_masks
from volatility_vrp.v2_1.qlike_exp_ridge import fit_qlike_exp_ridge
from volatility_vrp.v2_2 import fhs_bgk as p5a
from volatility_vrp.v2_2 import orats_power_gate as p2


PILOT_START, PILOT_END, PILOT_SPLIT = p2.PILOT_START, p2.PILOT_END, p2.PILOT_SPLIT
EVAL_START = date(2021, 8, 19)
MIN_HISTORY = 200
RIDGE_LAMBDA = 0.01
UNIVERSES = ("US_FULL", "SPY", "QQQ", "ADR_DUAL")
FAMILIES = (2, 4, 8)
MRE_REL = {name: .020 if name == "US_FULL" else .035 for name in UNIVERSES}
MRE_FZ0_NATS = {name: .015 if name == "US_FULL" else .030 for name in UNIVERSES}
CC_FULL = "Pool_C_C_ORATS_FULL"
HEXP_FULL = "Pool_HExp_C_ORATS_FULL"
CC = "Pool_C_C"
ATR = p2.ATR14
BACKBONES = (CC_FULL, HEXP_FULL, CC, ATR)
FHS, GAUSS = "FHS_POOL", "GAUSS"
DRIFT, ZERO, REFLECT, EXTREMA = "BGK_DRIFT", "BGK_ZERO", "CONT_REFLECT", "FHS_EXTREMA_POOL"
CONE_PAIRS = (
    ((CC_FULL, FHS), (CC_FULL, GAUSS)),
    ((HEXP_FULL, FHS), (HEXP_FULL, GAUSS)),
    ((CC_FULL, FHS), (CC, FHS)),
    ((CC_FULL, FHS), (ATR, GAUSS)),
    ((HEXP_FULL, FHS), (ATR, GAUSS)),
)
TOUCH_PAIRS = (
    ((CC_FULL, DRIFT), (CC_FULL, REFLECT)),
    ((CC_FULL, ZERO), (CC_FULL, REFLECT)),
    ((CC_FULL, EXTREMA), (CC_FULL, REFLECT)),
    ((CC_FULL, EXTREMA), (CC_FULL, DRIFT)),
    ((HEXP_FULL, DRIFT), (HEXP_FULL, REFLECT)),
    ((HEXP_FULL, EXTREMA), (HEXP_FULL, REFLECT)),
    ((HEXP_FULL, EXTREMA), (HEXP_FULL, DRIFT)),
    ((CC_FULL, DRIFT), (ATR, REFLECT)),
)
CONE_METRICS = ("mean_pinball_7q", "winkler_80", "winkler_90", "fz0_left_05", "fz0_left_10")
TOUCH_METRICS = ("mean_brier_8b", "mean_logloss_8b")
MONITORS = ("daily_close", "close_5m", "hl_5m")
ROOT = Path(__file__).resolve().parents[5]
RESEARCH = ROOT / "research/volatility_vrp"
REPORT_PATH = RESEARCH / "reports/v2_2_p5b_power_gate.json"
LEDGER_PATH = RESEARCH / "ledger/v2_2_p5_pilot_ledger.jsonl"
_EXCURSIONS = ("log_return", "daily_close_max", "daily_close_min", "close_5m_max",
               "close_5m_min", "hl_5m_max", "hl_5m_min", "valid", "expected_5m_steps")
_MULTIPLIER = {k: float(ndtri(1.0 - p2.ALPHA / k) + ndtri(p2.POWER)) for k in FAMILIES}


def hac_blind_power(base, candidate, *, horizon, projected, mre, scale="relative") -> dict:
    """Pair symbols by date and publish only scale-free or native-nat power bounds."""
    base, candidate = np.asarray(base, dtype=float), np.asarray(candidate, dtype=float)
    if base.ndim != 2 or base.shape != candidate.shape:
        raise ValueError("Expected aligned (date, symbol) loss panels")
    if (isinstance(horizon, (bool, np.bool_)) or not isinstance(horizon, (int, np.integer))
            or horizon not in intraday.HORIZONS):
        raise ValueError("Invalid horizon")
    if isinstance(projected, (bool, np.bool_)) or not math.isfinite(projected) or projected <= 0:
        raise ValueError("Invalid projected session count")
    if (scale not in ("relative", "nats") or isinstance(mre, (bool, np.bool_))
            or not math.isfinite(mre) or mre <= 0):
        raise ValueError("Invalid MDE scale or smallest relevant effect")
    common = np.isfinite(base) & np.isfinite(candidate)
    counts = common.sum(axis=1)
    keep = counts > 0
    n = int(keep.sum())
    prefix = "mde_rel" if scale == "relative" else "mde_nats"
    result = {
        "n_pilot_dates": n, "n_eff": None, "corr_losses": None, "verdict": "NOT_EVALUABLE",
        "reason_code": "INSUFFICIENT_PAIRED_DATES",
        "mean_L_base": None, "gamma_0": None, "omega": None,
        **{f"{prefix}_bonf{k}": None for k in FAMILIES},
    }
    if scale == "relative":
        result.update({f"mde_abs_bonf{k}": None for k in FAMILIES})
    if n < 2:
        return result

    with np.errstate(over="ignore", invalid="ignore"):
        b = np.sum(base, axis=1, where=common)[keep] / counts[keep]
        c = np.sum(candidate, axis=1, where=common)[keep] / counts[keep]
        if np.isfinite(b).all() and np.isfinite(c).all() and np.ptp(b) > 0 and np.ptp(c) > 0:
            corr = float(np.corrcoef(b, c)[0, 1])
            result["corr_losses"] = corr if math.isfinite(corr) else None
        d = b - c
        # P2 convention: center observed dates, retain calendar gaps and divide by n.
        centered = np.zeros(len(base))
        if not (np.isfinite(d[0]) and np.all(d == d[0])):
            centered[keep] = d - d.mean()
        gamma_0 = float(centered @ centered) / n
        omega = gamma_0
        lag = min(horizon - 1, len(base) - 1)
        for ell in range(1, lag + 1):
            gamma = float(centered[ell:] @ centered[:-ell]) / n
            omega += 2.0 * (1.0 - ell / (lag + 1)) * gamma
        mean_base = float(b.mean())
    valid_omega = math.isfinite(omega) and omega > 0
    if valid_omega:
        effective = n * (gamma_0 / omega)
        result["n_eff"] = effective if math.isfinite(effective) else None
    if n < 20:
        return result
    if not valid_omega:
        result["reason_code"] = "NONPOSITIVE_HAC_VARIANCE"
        return result
    if scale == "relative" and (not math.isfinite(mean_base) or mean_base <= 0):
        result["reason_code"] = "NONPOSITIVE_BASELINE_LOSS"
        return result

    se = math.sqrt(omega / projected)
    denom = mean_base if scale == "relative" else 1.0
    bounds = {k: factor * se / denom for k, factor in _MULTIPLIER.items()}
    if not all(map(math.isfinite, bounds.values())):
        result["reason_code"] = "NONFINITE_MDE"
        return result
    result.update({f"{prefix}_bonf{k}": value for k, value in bounds.items()})
    result.update(verdict=next((f"POWERED_B{k}" for k in reversed(FAMILIES) if bounds[k] <= mre),
                               "UNDERPOWERED"), reason_code=None)
    return result


def _complete_mean(losses):
    return np.where(np.isfinite(losses).all(axis=-1), np.mean(losses, axis=-1), np.nan)


def cone_losses(realized, cones) -> dict:
    """Apply five cone losses on one realized excursion panel."""
    q = cones.quantiles
    pinball = p5a.pinball_loss(realized[..., None], q, p5a.CONE_QUANTILES)
    return {
        "mean_pinball_7q": _complete_mean(pinball),
        "winkler_80": p5a.winkler_score(realized, q[..., 1], q[..., 5], .20),
        "winkler_90": p5a.winkler_score(realized, q[..., 0], q[..., 6], .10),
        **{name: p5a.fz0_loss(realized, cones.var_left[..., i], cones.es_left[..., i], alpha)
           for i, (name, alpha) in enumerate(zip(CONE_METRICS[-2:], p5a.ES_ALPHAS, strict=True))},
    }


def touch_events(high, low, barriers) -> np.ndarray:
    """Build one shared binary target tensor for both backbones, at physical barriers."""
    high, low, barriers = map(np.asarray, (high, low, barriers))
    if high.ndim != 2 or high.shape != low.shape or barriers.shape != (*high.shape, len(p5a.BARRIER_KS)):
        raise ValueError("Expected matching excursion and physical barrier panels")
    up, down = high[..., None], low[..., None]
    valid = np.isfinite(up) & np.isfinite(down) & np.isfinite(barriers) & (barriers > 0)
    return np.concatenate((np.where(valid, up >= barriers, np.nan),
                           np.where(valid, down <= -barriers, np.nan)), axis=-1)


def touch_losses(events, probabilities) -> dict:
    """Score only rows with eight valid binary losses."""
    return {
        "mean_brier_8b": _complete_mean(p5a.brier_score(events, probabilities)),
        "mean_logloss_8b": _complete_mean(p5a.binary_log_loss(events, probabilities)),
    }


def _pools(universes, symbols):
    positions = {symbol: j for j, symbol in enumerate(symbols)}
    return {name: [positions[symbol] for symbol in universes[name]] for name in ("US_FULL", "ADR_DUAL")}


def _pilot_sigmas(data, snapshots, universes, dates, horizon):
    eval_at = dates.index(EVAL_START)
    symbols = _symbol_series(data, "primary")
    indices = {day: i for i, day in enumerate(dates)}
    columns = {ticker: i for i, ticker in enumerate(symbols)}
    samples = {}
    for ticker, symbol in symbols.items():
        target = symbol.series.targets[horizon]
        train, _ = pilot_masks(symbol.series.dates, target)
        # Forecast eligibility depends on origin features; future labels only affect scoring.
        eval_idx = np.flatnonzero([day >= EVAL_START for day in symbol.series.dates])
        calendar_idx = np.array([indices[symbol.series.dates[i]] - eval_at for i in eval_idx], dtype=int)
        samples[ticker] = _Sample(symbol, target.variance, train, eval_idx, calendar_idx)
    features = {ticker: p2.design_orats_features(
        symbol.features, p2.build_orats_features(symbol.series, snapshots, symbol=ticker),
    ) for ticker, symbol in symbols.items()}
    forecasts = {model: np.full((len(dates) - eval_at, len(symbols)), np.nan) for model in BACKBONES}
    for ticker, sample in samples.items():
        forecasts[ATR][sample.calendar_idx, columns[ticker]] = _symbol_baselines(sample)[1]
    for pool in ("US_FULL", "ADR_DUAL"):
        for model in (CC_FULL, HEXP_FULL, CC):
            centered = p2._DESIGNS[model][2]
            training = {}
            for ticker in universes[pool]:
                sample = samples[ticker]
                x, y = p2.normalize_orats_pool_training(
                    features[ticker][model], sample.target, sample.train, sample.symbol.log_level, centered,
                )
                if y.size:
                    training[ticker] = x, y
            if not training:
                continue
            xs, ys = zip(*training.values(), strict=True)
            fit = fit_qlike_exp_ridge(np.concatenate(xs), np.concatenate(ys), ridge_lambda=RIDGE_LAMBDA)
            for ticker in training:
                sample = samples[ticker]
                forecasts[model][sample.calendar_idx, columns[ticker]] = p2.predict_orats_pool_rows(
                    fit, features[ticker][model][sample.eval_idx], sample.symbol.log_level, centered,
                )
    sigmas = {}
    for model, var in forecasts.items():
        with np.errstate(over="ignore", invalid="ignore", under="ignore"):
            sigma = np.sqrt(horizon * var)
        sigmas[model] = np.where(np.isfinite(sigma) & (sigma > 0), sigma, np.nan)
    return sigmas


def _evaluation_slice(path, start):
    panel = {name: getattr(path, name)[start:] for name in _EXCURSIONS}
    ends = path.label_end_idx[start:]
    panel["label_end"] = np.where(ends >= start, ends - start, -1)
    return panel


def _fhs_cones(realized, sigma, ends, pools):
    q = np.full((*sigma.shape, len(p5a.CONE_QUANTILES)), np.nan)
    tails = np.full((4, *sigma.shape, len(p5a.ES_ALPHAS)), np.nan)
    counts = np.zeros(sigma.shape, dtype=int)
    for columns in pools.values():
        result = p5a.compute_fhs_cones(
            realized[:, columns], sigma[:, columns], ends[:, columns], min_history=MIN_HISTORY,
        )
        q[:, columns] = result.quantiles
        tails[:, :, columns] = result[1:5]
        counts[:, columns] = result.history_count
    return p5a.FHSCones(q, *tails, counts)


def fhs_touch_at_barriers(high, low, sigma, ends, barriers, *, min_history=MIN_HISTORY):
    """Evaluate causal pooled extrema at each origin's physical b/sigma thresholds."""
    high, low, sigma, ends, barriers = map(lambda x: np.asarray(x, dtype=float),
                                          (high, low, sigma, ends, barriers))
    if (sigma.ndim != 2 or any(x.shape != sigma.shape for x in (high, low, ends))
            or barriers.shape != (*sigma.shape, len(p5a.BARRIER_KS))):
        raise ValueError("Expected aligned (date, symbol) inputs and four barriers")
    if isinstance(min_history, (bool, np.bool_)) or not isinstance(min_history, (int, np.integer)) or min_history < 1:
        raise ValueError("min_history must be a positive integer")
    valid_sigma = np.isfinite(sigma) & (sigma > 0)
    with np.errstate(over="ignore", under="ignore", invalid="ignore", divide="ignore"):
        up = high / sigma
        down = -low / sigma
        levels = barriers / sigma[..., None]
    paired = (valid_sigma & np.isfinite(up) & np.isfinite(down) & np.isfinite(ends) & (ends >= 0))
    target = valid_sigma[..., None] & np.isfinite(levels) & (levels > 0)
    out = np.full((*sigma.shape, 2 * len(p5a.BARRIER_KS)), np.nan)
    valid_end, valid_up, valid_down = ends[paired], up[paired], down[paired]
    for t, threshold in enumerate(levels):
        history = valid_end < t
        n = int(history.sum())
        if n < min_history:
            continue
        values = []
        for series in (valid_up, valid_down):
            ordered = np.sort(series[history])
            hits = n - np.searchsorted(ordered, threshold, side="left")
            values.append(np.where(target[t], (hits + .5) / (n + 1), np.nan))
        out[t] = np.concatenate(values, axis=-1)
    return out


def _touch_forecast(kind, high, low, sigma, reference, ends, steps, pools):
    barriers = reference[..., None] * p5a.BARRIER_KS
    if kind != EXTREMA:
        monitoring = np.inf if kind == REFLECT else steps
        mode = "gbm" if kind == DRIFT else "zero"
        return np.concatenate([
            p5a.bgk_touch_probability(barriers, sigma[..., None], monitoring, side=side, drift_mode=mode)
            for side in ("up", "down")
        ], axis=-1)
    probs = np.full((*sigma.shape, 2 * len(p5a.BARRIER_KS)), np.nan)
    for columns in pools.values():
        inputs = high[:, columns], low[:, columns], sigma[:, columns], ends[:, columns]
        if reference is sigma:
            estimate = p5a.compute_fhs_touch_probabilities(*inputs, min_history=MIN_HISTORY)
            probs[:, columns] = np.concatenate((estimate.p_up, estimate.p_down), axis=-1)
        else:
            probs[:, columns] = fhs_touch_at_barriers(*inputs, barriers[:, columns])
    return probs


def _comparison_cells(leg, pairs, losses, horizon, projected, universes, symbols, *, monitor=None):
    columns = {ticker: i for i, ticker in enumerate(symbols)}
    for candidate, baseline in pairs:
        # For touch losses the key also identifies the single physical barrier definition.
        source = baseline[0] if leg == "touch" else None
        for universe in UNIVERSES:
            ix = [columns[ticker] for ticker in universes[universe]]
            for metric, candidate_loss in losses[candidate, source].items():
                baseline_loss = losses[baseline, source][metric]
                nats = metric in CONE_METRICS[-2:]
                mre = (MRE_FZ0_NATS if nats else MRE_REL)[universe]
                identity = {"leg": leg, "candidate": "+".join(candidate), "baseline": "+".join(baseline),
                            "metric": metric, "universe": universe, "horizon": horizon}
                if source is not None:
                    identity.update(monitor=monitor, barrier_sigma_source=source)
                yield {**identity, **hac_blind_power(
                    baseline_loss[:, ix], candidate_loss[:, ix], horizon=horizon,
                    projected=projected, mre=mre, scale="nats" if nats else "relative",
                )}


def _pilot_cells(data, extrema, snapshots, universes, projection):
    dates = _nyse_dates(PILOT_START, PILOT_END)
    paths = p5a.build_excursion_targets(dates, data, extrema, admission="primary")
    start = dates.index(EVAL_START)
    pools = _pools(universes, tuple(data))
    result = []
    for h, path in paths.items():
        outcomes = _evaluation_slice(path, start)
        ends, realized = outcomes["label_end"], outcomes["log_return"]
        sigmas = _pilot_sigmas(data, snapshots, universes, dates, h)
        projected = projection["T_oos_proj"][str(h)]
        cone = {}
        for model, kind in dict.fromkeys(entry for pair in CONE_PAIRS for entry in pair):
            sigma = sigmas[model]
            estimate = (_fhs_cones(realized, sigma, ends, pools) if kind == FHS
                        else p5a.compute_fhs_cones(realized, sigma, ends, mode="gaussian"))
            cone[(model, kind), None] = cone_losses(realized, estimate)
        result.extend(_comparison_cells("cones", CONE_PAIRS, cone, h, projected, universes, path.symbols))

        for monitor in MONITORS:
            high, low = outcomes[f"{monitor}_max"], outcomes[f"{monitor}_min"]
            steps = h if monitor == "daily_close" else outcomes["expected_5m_steps"][:, None, None]
            touches = {}
            for source in dict.fromkeys(baseline[0] for _, baseline in TOUCH_PAIRS):
                reference = sigmas[source]
                events = touch_events(high, low, reference[..., None] * p5a.BARRIER_KS)
                comparisons = (entry for pair in TOUCH_PAIRS if pair[1][0] == source for entry in pair)
                for model, kind in dict.fromkeys(comparisons):
                    prob = _touch_forecast(kind, high, low, sigmas[model], reference, ends, steps, pools)
                    touches[(model, kind), source] = touch_losses(events, prob)
            result.extend(_comparison_cells("touch", TOUCH_PAIRS, touches, h, projected,
                                            universes, path.symbols, monitor=monitor))
    assert len(result) == 584
    return result


def _guard_sessions(source):
    days = tuple(row.trade_date for rows in source.values() for row in rows)
    _guard_dates(days)
    return max(days, default=None)


def _load_pilot_sources(intraday_catalog, orats_catalog, symbols):
    data = p2.load_intraday_pilot(intraday_catalog, symbols)
    latest_intraday = _guard_sessions(data)
    extrema = p5a.load_session_extrema(intraday_catalog, symbols, through=PILOT_END)
    latest_extrema = _guard_sessions(extrema)
    snapshots = p2.load_orats_snapshots(orats_catalog, through=PILOT_END, symbols=symbols)
    p2._guard_orats(snapshots)
    latest_orats = max((effective for table in (snapshots.cores, snapshots.summaries, snapshots.wham)
                       for _, effective in table), default=None)
    dates = {
        "max_loaded_trade_date": max(filter(None, (latest_intraday, latest_extrema)), default=None),
        "max_orats_effective_date": latest_orats,
    }
    return data, extrema, snapshots, {key: day.isoformat() if day else None for key, day in dates.items()}


def _code_sha() -> str:
    paths = (Path(__file__), Path(p5a.__file__), ROOT / "research/avwap_oracle/config/pilot_universe.json")
    hashes = {path.relative_to(ROOT).as_posix(): hashlib.sha256(
        path.read_text(encoding="utf-8").encode("utf-8"),
    ).hexdigest() for path in paths}
    hashes["p2_transitive_code"] = p2._code_sha()
    return compute_report_sha256(hashes)


def _source_hashes(data, extrema, snapshots):
    extrema_rows = {ticker: [asdict(row) | {"trade_date": row.trade_date.isoformat()} for row in rows]
                    for ticker, rows in extrema.items()}
    return {**p2._pilot_data_hashes(data, snapshots), "session_extrema": compute_report_sha256(extrema_rows)}


def _encode_json(payload, *, indent=None):
    return (json.dumps(payload, sort_keys=True, allow_nan=False, indent=indent) + "\n").encode("utf-8")


def _write_artifacts(report_path, ledger_path, report_payload, ledger_payload):
    created = []
    try:
        for path, payload in ((report_path, report_payload), (ledger_path, ledger_payload)):
            with path.open("xb") as handle:
                created.append(path)
                handle.write(payload)
    except BaseException:
        for path in reversed(created):
            path.unlink()
        raise


def _ledger_rows(report):
    provenance = {key: report[key] for key in ("code_sha", "data_sha256", "report_sha256", "oos_access",
                                               "holdout_access", "max_loaded_trade_date", "max_orats_effective_date")}
    stamp = datetime.now(timezone.utc).isoformat()
    run = {**provenance, "event": "P5B_RUN", "recorded_at_utc": stamp,
           "n_cells": len(report["cells"]), "status": "COMPLETED", "results_sha256": report["report_sha256"]}
    yield run
    for cell in report["cells"]:
        cell_sha = compute_report_sha256(cell)
        yield {**cell, **provenance, "event": "P5B_CELL", "recorded_at_utc": stamp,
               "cell_sha256": cell_sha, "results_sha256": cell_sha}


def run_pilot(intraday_catalog, orats_catalog, *, report_path=REPORT_PATH, ledger_path=LEDGER_PATH):
    """Execute the fixed pilot once and write the blinded report and ledger exclusively."""
    report_path, ledger_path = Path(report_path), Path(ledger_path)
    if report_path.exists() or ledger_path.exists() or report_path.is_symlink() or ledger_path.is_symlink():
        raise FileExistsError("P5b pilot artifacts already exist")
    if report_path.resolve() == ledger_path.resolve():
        raise ValueError("P5b report and ledger must have distinct paths")
    approved = intraday.load_universes()
    universes = {name: approved[name] for name in UNIVERSES}
    symbols = (*universes["US_FULL"], *universes["ADR_DUAL"])
    data, extrema, snapshots, latest = _load_pilot_sources(intraday_catalog, orats_catalog, symbols)
    projection = p2.project_oos()
    input_shas = _source_hashes(data, extrema, snapshots)
    report = sanitize_strict_json({
        "schema_version": 1, "experiment": "v2-2/P5b", "oos_access": False, "holdout_access": False,
        **latest, "code_sha": _code_sha(), "data_sha256": compute_report_sha256(input_shas),
        "pilot_input_sha256": input_shas, "pilot_start": PILOT_START.isoformat(),
        "pilot_split": PILOT_SPLIT.isoformat(), "eval_start": EVAL_START.isoformat(), "pilot_end": PILOT_END.isoformat(),
        "admission": "primary", "ridge_lambda": RIDGE_LAMBDA, "min_fhs_history": MIN_HISTORY,
        "alpha_one_sided": p2.ALPHA, "target_power": p2.POWER, "families": FAMILIES,
        "horizons": intraday.HORIZONS, "pool_by_universe": {name: POOL_BY_UNIVERSE[name] for name in UNIVERSES},
        "universes": universes, "projection": projection, "mre_relative": MRE_REL, "mre_fz0_nats": MRE_FZ0_NATS,
        "cells": _pilot_cells(data, extrema, snapshots, universes, projection),
    })
    report["report_sha256"] = compute_report_sha256(report)
    _write_artifacts(report_path, ledger_path, _encode_json(report, indent=2),
                     b"".join(_encode_json(row) for row in _ledger_rows(report)))
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--intraday-catalog", type=Path, required=True)
    parser.add_argument("--orats-catalog", type=Path, required=True)
    args = parser.parse_args()
    report = run_pilot(args.intraday_catalog, args.orats_catalog)
    print(f"P5b: {len(report['cells'])} blind cells, {len(report['cells']) + 1} ledger rows")
    print(f"report_sha256={report['report_sha256']}")


if __name__ == "__main__":
    main()
