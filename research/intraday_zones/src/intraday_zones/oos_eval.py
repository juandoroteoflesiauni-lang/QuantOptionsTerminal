"""Pure v2-3 event extraction and preregistered whole-date inference."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, localcontext
from math import erfc, exp, fsum, isfinite, log, nan, sqrt

import numpy as np
from scipy.special import ndtri
from scipy.stats import rankdata

from validation_harness.inference import (
    model_confidence_set,
    newey_west_se,
    romano_wolf_stepdown_pvals,
    whole_date_stationary_bootstrap,
)
from volatility_vrp.v2_1.purged_pbo import cscv_partitions

from .events import HORIZONS, UNRESOLVED_EVENT, EventOutcome, detect_touches, evaluate_events
from .levels import AVWAP, GAP, ORB, PD, VP, build_levels
from .moments import to_common_session
from .pit import BAR_S, REGULAR_BUCKETS, Session, ordered_sessions
from .placebos import MIRROR, TRANSFER, build_placebo_levels
from .wsd import compute_causal_atr14_common, compute_causal_wsd


PRIMARY_FAMILIES = (VP, AVWAP, PD, ORB)
MIRROR_FAMILIES = (VP, PD)
REAL = "REAL"
ZERO_NULL = "ZERO_NULL"
ENDPOINT = "r_bounce_wsd"
NET_COSTS_BPS = (2, 4)


@dataclass(frozen=True, slots=True)
class EventRecord:
    symbol: str
    trade_date: date
    market_index: int
    family: str
    arm: str
    horizon: int
    bucket: int
    available_at_utc_s: int
    early_close: bool
    outcome: EventOutcome
    raw_return_bps: float = nan


@dataclass(frozen=True, slots=True)
class DateContrast:
    trade_date: date
    delta: float
    n_symbols: int


@dataclass(frozen=True, slots=True)
class DmResult:
    mean_delta_wsd: float
    se_hac: float
    t_stat: float
    p_dm_hac: float
    ci95_lower: float
    ci95_upper: float
    n_dates: int
    max_lag: int


@dataclass(frozen=True, slots=True)
class Bootstrap:
    bootstrap_reps: int = 2000
    avg_block_len: float = 10
    horizon_floor: int = 5
    seed: int = 20260527

    def arguments(self) -> dict[str, int | float]:
        if self.bootstrap_reps < 2:
            raise ValueError("at least two bootstrap replicates are required")
        return {"n_boot": self.bootstrap_reps, "avg_block_len": self.avg_block_len,
                "horizon_floor": self.horizon_floor, "seed": self.seed}


def score_symbol(sessions: Sequence[Session]) -> tuple[EventRecord, ...]:
    """Evaluate completed labels against levels observable on each touch bar."""
    common = tuple(map(to_common_session, sessions))
    atr = compute_causal_atr14_common(common)
    wsd = compute_causal_wsd(common)
    books = build_levels(common, atr)
    by_market_index = {session.market_index: i for i, session in enumerate(common)}
    out = []
    for i, (prior, session) in enumerate(ordered_sessions(common)):
        book = books[i]
        donor_i = by_market_index.get(session.market_index - 21)
        donor_args = {} if donor_i is None else {
            "donor": common[donor_i], "donor_atr": atr[donor_i], "donor_levels": books[donor_i],
        }
        arms = (
            (REAL, book),
            (TRANSFER, build_placebo_levels(session, book, atr[i], TRANSFER, prior=prior, **donor_args)),
            (MIRROR, build_placebo_levels(session, book, atr[i], MIRROR)),
        )
        bars_by_bucket = {bar.bucket_id: bar for bar in session.bars}
        for h in HORIZONS:
            for name, levels in arms:
                touches = detect_touches(session, levels, h)
                outcomes = evaluate_events(session, touches, h, wsd[i], atr[i])
                for touch, outcome in zip(touches, outcomes, strict=True):
                    if outcome is UNRESOLVED_EVENT:
                        continue
                    terminal = bars_by_bucket[touch.bucket + h]
                    raw_bps = 10_000 * (touch.direction * (terminal.close - touch.entry_price) / touch.entry_price)
                    out.append(EventRecord(
                        session.symbol, session.trade_date, session.market_index, touch.zone.family,
                        name, h, touch.bucket, terminal.time + BAR_S,
                        session.expected_bars != REGULAR_BUCKETS, outcome, raw_bps,
                    ))
    return tuple(out)


def score_sessions(
    by_symbol: Mapping[str, Sequence[Session]], *, workers: int = 1,
) -> tuple[EventRecord, ...]:
    """Score symbols independently and collect in lexical symbol order."""
    if workers < 1:
        raise ValueError("workers must be positive")
    sequences = tuple(tuple(by_symbol[symbol]) for symbol in sorted(by_symbol))
    if workers == 1 or len(sequences) < 2:
        return tuple(row for group in map(score_symbol, sequences) for row in group)
    with ProcessPoolExecutor(max_workers=min(workers, len(sequences))) as pool:
        return tuple(row for group in pool.map(score_symbol, sequences) for row in group)


def block_of_bucket(bucket: int, minutes: int = 130) -> int:
    """Zero-based RTH wall-clock block of the touch's five-minute bucket."""
    if minutes not in (65, 130) or not 0 <= bucket < REGULAR_BUCKETS:
        raise ValueError("expected an RTH bucket and a 65- or 130-minute block")
    return bucket // (minutes // 5)


def _endpoint(row: EventRecord, endpoint: str) -> float:
    if endpoint == "atr.value":
        return row.outcome.atr.value
    if endpoint == "wsd.value":
        return row.outcome.wsd.value
    if endpoint == "raw_return_bps":
        return row.raw_return_bps
    return getattr(row.outcome, endpoint)


def _mean(values: Sequence[float]) -> float:
    n = len(values)
    return fsum(v / n for v in values) if n else nan


def _daily_arms(
    records: Sequence[EventRecord], arms: tuple[str, ...], endpoint: str,
) -> dict[date, list[tuple[float, ...]]]:
    within: dict[tuple[date, str], dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    for row in records:
        if row.arm in arms and isfinite(value := _endpoint(row, endpoint)):
            within[row.trade_date, row.symbol][row.arm].append(value)

    daily: dict[date, list[tuple[float, ...]]] = defaultdict(list)
    for (day, _), observed in sorted(within.items()):
        if all(arm in observed for arm in arms):
            daily[day].append(tuple(_mean(observed[arm]) for arm in arms))
    return dict(daily)


def paired_daily(
    records: Sequence[EventRecord], placebo: str = TRANSFER, endpoint: str = ENDPOINT,
) -> tuple[DateContrast, ...]:
    """Match finite arm means within each symbol and date before equal symbol weighting."""
    daily = _daily_arms(records, (REAL, placebo), endpoint)
    return tuple(DateContrast(day, _mean([real - control for real, control in pairs]), len(pairs))
                 for day, pairs in daily.items())


def dm_hac(deltas: Sequence[float], max_lag: int = 0) -> DmResult:
    """One-sided paired DM and identity delta-method interval for the additive WSD gain."""
    values = np.asarray(deltas, dtype=np.float64)
    if values.ndim != 1 or max_lag < 0 or np.isinf(values).any():
        raise ValueError("expected a daily vector with NaN gaps and a nonnegative lag")
    observed = np.isfinite(values)
    n = int(observed.sum())
    lag = min(max_lag, max(0, len(values) - 1))
    mean = float(values[observed].mean()) if n else nan
    if n < 2:
        return DmResult(mean, nan, nan, nan, nan, nan, n, lag)

    # Padding centered gaps preserves NYSE lags. Normalize by the observed pair count.
    influence = np.zeros_like(values)
    influence[observed] = values[observed] - mean
    total = float(influence @ influence)
    for h in range(1, lag + 1):
        total += 2 * (1 - h / (lag + 1)) * float(influence[h:] @ influence[:-h])
    if not isfinite(total) or total <= 1e-24:
        return DmResult(mean, nan, nan, nan, nan, nan, n, lag)
    se = sqrt(total) / n
    stat = mean / se
    margin = 1.959963984540054 * se
    return DmResult(mean, se, stat, erfc(stat / sqrt(2)) / 2, mean - margin, mean + margin, n, lag)


def holm_adjust(p_values: Sequence[float]) -> np.ndarray:
    """Holm adjusted probabilities with the original family size, including missing cells."""
    p = np.asarray(p_values, dtype=np.float64)
    if p.ndim != 1 or np.isinf(p).any() or ((p < 0) | (p > 1)).any():
        raise ValueError("expected p-values in [0, 1] or NaN")
    order = np.argsort(p, kind="stable")[:np.count_nonzero(np.isfinite(p))]
    out = np.full(p.shape, nan, dtype=np.float64)
    out[order] = np.minimum(1.0, np.maximum.accumulate(p[order] * (p.size - np.arange(order.size))))
    return out


def spa_family_pvalues(complete: np.ndarray, bootstrap: Bootstrap = Bootstrap()) -> np.ndarray:
    """Hansen consistent recentering with the joint maximum as each family's null."""
    mat = np.asarray(complete, dtype=np.float64)
    if mat.ndim != 2 or not np.isfinite(mat).all():
        raise ValueError("SPA expects finite whole-date rows")
    n, k = mat.shape
    result = np.full(k, nan, dtype=np.float64)
    if n < 4 or k == 0:
        return result
    variance = np.array([newey_west_se(mat[:, j]).long_run_variance for j in range(k)])
    valid = np.isfinite(variance) & (variance > 1e-24)
    if not valid.any():
        return result
    scores = mat[:, valid]
    means = np.mean(scores, axis=0)
    se = np.sqrt(variance[valid] / n)
    observed = means / se
    c = -sqrt(2 * log(log(n)))
    recenter = np.where(observed <= c, means, 0.0)
    paths = whole_date_stationary_bootstrap(n, **bootstrap.arguments()).indices
    # Resample the same origins for all hypotheses, one column at a time.
    null_columns = [(scores[:, j][paths].mean(axis=1) - means[j] + recenter[j]) / se[j]
                    for j in range(scores.shape[1])]
    null_max = np.maximum(0.0, np.max(null_columns, axis=0))
    result[valid] = (1 + np.sum(null_max[:, None] >= np.maximum(0.0, observed), axis=0)) / (len(paths) + 1)
    return result


def joint_pvalues(
    daily_deltas: np.ndarray, names: Sequence[str], bootstrap: Bootstrap = Bootstrap(),
) -> tuple[dict[str, float], dict[str, float], int]:
    """Romano–Wolf and Hansen SPA on the intersection of whole-date support."""
    matrix = np.asarray(daily_deltas, dtype=np.float64)
    if matrix.ndim != 2 or matrix.shape[1] != len(names) or not len(names) or len(set(names)) != len(names):
        raise ValueError("expected one column per distinct hypothesis")
    if np.isinf(matrix).any():
        raise ValueError("expected finite contrasts or NaN gaps")
    complete = matrix[np.isfinite(matrix).all(axis=1)]
    rw = dict.fromkeys(names, nan)
    if len(complete) >= 3:
        rw = romano_wolf_stepdown_pvals(complete, names=names, **bootstrap.arguments()).adjusted_p_values
    spa = dict(zip(names, map(float, spa_family_pvalues(complete, bootstrap)), strict=True))
    return rw, spa, len(complete)


def family_mcs(
    records: Sequence[EventRecord], family: str, bootstrap: Bootstrap = Bootstrap(),
    *, alpha: float = 0.10, min_margin: float = 0.0,
) -> dict:
    """Run one HLN set on the exact Part A symbol-date support."""
    arms = (REAL, TRANSFER)
    daily = _daily_arms([row for row in records if row.family == family], arms, ENDPOINT)
    names = (*arms, ZERO_NULL)
    if len(daily) < 4:
        return {"n_dates": len(daily), "included": (), "strict_margin": nan,
                "p_values": dict.fromkeys(names, nan), "eliminates_all_comparators": False, "pass": False}
    scores = np.array([[_mean(column) for column in zip(*values, strict=True)]
                       for values in daily.values()], dtype=np.float64)
    scores = np.column_stack((scores, np.zeros(len(scores), dtype=np.float64)))
    margins = np.mean(scores[:, [0]] - scores[:, 1:], axis=0)
    strict_margin = float(np.min(margins))
    result = model_confidence_set(-scores, alpha=alpha, model_names=names, **bootstrap.arguments())
    included = result.included_names
    return {"n_dates": len(daily), "included": included,
            "strict_margin": strict_margin, "p_values": result.p_values,
            "eliminates_all_comparators": included == (REAL,),
            "pass": (REAL in included and TRANSFER not in included and ZERO_NULL not in included
                     and strict_margin > min_margin)}


def purged_pbo(
    scores: np.ndarray, *, S: int = 10, purge: int = 0, embargo: int = 22,
    include_zero_logits: bool = True, min_complete_dates: int = 1, min_usable_partitions: int = 1,
) -> dict:
    """Rank the IS winner by OOS mean after fixed-calendar purge and embargo."""
    mat = np.asarray(scores, dtype=np.float64)
    if mat.ndim != 2 or mat.shape[1] < 2 or np.isinf(mat).any() or S < 2 or S % 2 or min(purge, embargo) < 0:
        raise ValueError("expected aligned configurations, even S and nonnegative exclusion lengths")
    if min(min_complete_dates, min_usable_partitions) < 1:
        raise ValueError("PBO support minima must be positive")
    complete = np.isfinite(mat).all(axis=1)
    n_complete = int(complete.sum())
    partitions = []
    logits = []
    if len(mat) >= S:
        for blocks, train, test in cscv_partitions(len(mat), S, purge, embargo):
            train, test = train[complete[train]], test[complete[test]]
            item = {"oos_blocks": blocks, "n_is": len(train), "n_oos": len(test)}
            if len(train) and len(test):
                winner = int(np.argmax(np.mean(mat[train], axis=0)))
                rank = float(rankdata(np.mean(mat[test], axis=0), method="average")[winner])
                logit = log(rank / (mat.shape[1] + 1 - rank))
                logits.append(logit)
                item.update(winner=winner, logit=logit)
            partitions.append(item)
    count = sum(x < 0 or (include_zero_logits and x == 0) for x in logits)
    usable = n_complete >= min_complete_dates and len(logits) >= min_usable_partitions
    return {"pbo": count / len(logits) if usable else nan, "partitions": partitions,
            "n_partitions": len(partitions), "n_usable": len(logits),
            "n_complete_dates": n_complete, "n_configs": mat.shape[1],
            "min_complete_dates": min_complete_dates, "min_usable_partitions": min_usable_partitions}


def cscv_nonpositive_fraction(
    deltas: Sequence[float], *, S: int = 10, purge: int = 0, embargo: int = 22,
    min_complete_dates: int = 252, min_usable_partitions: int = 126,
) -> dict:
    """Count nonpositive held-out means for a fixed family on the NYSE session grid."""
    values = np.asarray(deltas, dtype=np.float64)
    if (values.ndim != 1 or np.isinf(values).any() or S < 2 or S % 2
            or min(purge, embargo) < 0 or min(min_complete_dates, min_usable_partitions) < 1):
        raise ValueError("invalid CSCV series or partition configuration")
    finite = np.isfinite(values)
    n_finite = int(finite.sum())
    n_partitions = n_usable = n_nonpositive = 0
    if len(values) >= S:
        for _, train, test in cscv_partitions(len(values), S, purge, embargo):
            n_partitions += 1
            held_out = values[test[finite[test]]]
            if finite[train].any() and len(held_out):
                n_usable += 1
                n_nonpositive += fsum(held_out) <= 0.0
    supported = n_finite >= min_complete_dates and n_usable >= min_usable_partitions
    return {"nonpositive_fraction": n_nonpositive / n_usable if supported else nan,
            "n_nonpositive": n_nonpositive, "n_partitions": n_partitions, "n_usable": n_usable,
            "n_complete_dates": n_finite, "min_complete_dates": min_complete_dates,
            "min_usable_partitions": min_usable_partitions}


def daily_real_net(records: Sequence[EventRecord], cost_bps: int) -> tuple[float, ...]:
    """Mean per symbol-day, then equal-weight the active REAL symbols on each date."""
    if cost_bps not in NET_COSTS_BPS:
        raise ValueError("expected a preregistered round-trip cost")
    daily = _daily_arms(records, (REAL,), f"r_bounce_net_{cost_bps}bps")
    return tuple(_mean([symbol[0] for symbol in values]) for values in daily.values())


@dataclass(frozen=True, slots=True)
class DsrResult:
    dsr: float
    sharpe_observed: float
    sharpe_benchmark_sr_star: float
    n_obs: int
    n_trials_m: int
    n_finite_trial_sharpes: int
    skewness: float
    kurtosis_pearson: float
    inside_var: float
    z_dsr: float
    status: str


def _finite_vector(values: Sequence[float]) -> np.ndarray:
    arr = np.asarray(values, dtype=np.float64)
    if arr.ndim != 1:
        raise ValueError("expected a one-dimensional vector")
    return arr[np.isfinite(arr)]


def _mean_sd_sharpe(finite: np.ndarray) -> tuple[float, float, float]:
    if len(finite) < 2:
        return nan, nan, nan
    center = float(finite.mean())
    sd = float(finite.std(ddof=1))
    return center, sd, center / sd if isfinite(sd) and sd > 1e-12 else nan


def _near_singular_dsr_variance(values: np.ndarray) -> float:
    """Evaluate the squared Sharpe influence with guard digits near singularity."""
    with localcontext() as context:
        context.prec = 60
        sample = tuple(Decimal(str(float(value))) for value in values)
        n = len(sample)
        center = sum(sample) / n
        centered = tuple(value - center for value in sample)
        squares = sum(value * value for value in centered)
        population_sd = (squares / n).sqrt()
        half_sharpe = center / (2 * (squares / (n - 1)).sqrt())
        standardized = (value / population_sd for value in centered)
        influence = (z - half_sharpe * (z * z - 1) for z in standardized)
        return float(sum(value * value for value in influence) / n)


def deflated_sharpe_ratio(
    daily_net_returns: Sequence[float], *, n_trials_m: int,
    trial_sharpes: Sequence[float] | None = None, min_obs: int = 10,
) -> DsrResult:
    """Bailey–López de Prado DSR on finite periodic returns with Pearson kurtosis."""
    if n_trials_m < 1 or min_obs < 2:
        raise ValueError("DSR requires at least one trial and two observations")
    values = _finite_vector(daily_net_returns)
    trials = _finite_vector(() if trial_sharpes is None else trial_sharpes)
    n, m, n_finite = len(values), n_trials_m, len(trials)
    unavailable = "DSR_NOT_EVALUABLE"
    if n < min_obs:
        return DsrResult(nan, nan, nan, n, m, n_finite, nan, nan, nan, nan, unavailable)
    center, sd, sr_hat = _mean_sd_sharpe(values)
    if not isfinite(sr_hat):
        return DsrResult(nan, nan, nan, n, m, n_finite, nan, nan, nan, nan, unavailable)

    standardized = (values - center) / (sd * sqrt((n - 1) / n))
    skew = float(np.mean(standardized ** 3))
    kurt_pearson = float(np.mean(standardized ** 4))
    sr_star = 0.0
    if m > 1:
        var_sr = 1 / n
        if n_finite >= 2:
            sample_var = float(trials.var(ddof=1))
            var_sr = max(var_sr, sample_var) if isfinite(sample_var) else nan
        gamma = 0.5772156649015329
        z1 = -float(ndtri(1 / m))
        z2 = -float(ndtri(exp(-1) / m))
        sr_star = sqrt(var_sr) * ((1 - gamma) * z1 + gamma * z2)

    inside_var = 1 - skew * sr_hat + (kurt_pearson - 1) / 4 * sr_hat * sr_hat
    if abs(inside_var) <= 1e-12:
        inside_var = _near_singular_dsr_variance(values)
    if not isfinite(inside_var):
        inside_var = nan
    if not isfinite(inside_var) or inside_var <= 1e-12 or not isfinite(sr_star):
        return DsrResult(nan, sr_hat, sr_star, n, m, n_finite, skew, kurt_pearson, inside_var, nan, unavailable)

    z_dsr = (sr_hat - sr_star) * sqrt((n - 1) / inside_var)
    dsr = 0.5 * erfc(-z_dsr / sqrt(2))
    return DsrResult(dsr, sr_hat, sr_star, n, m, n_finite, skew, kurt_pearson, inside_var, z_dsr, "OK")


def real_net(
    records: Sequence[EventRecord], *, ambiguity_threshold: float = 0.05,
    dsr_informational_cutoff: float = 0.95, dsr_min_obs: int = 10,
    n_trials_m: int = 24, trial_sharpes: Sequence[float] | None = None,
) -> dict:
    """Summarize REAL net returns, DSR, and resolved barrier ambiguity."""
    result = {"promotion_gate": False, "ambiguity_policy": "STOP-FIRST"}
    raw = _daily_arms(records, (REAL,), "raw_return_bps")
    raw_mean_bps = _mean([_mean([symbol[0] for symbol in values]) for values in raw.values()])
    for cost in NET_COSTS_BPS:
        result[f"raw_net_{cost}bps_mean_bps"] = raw_mean_bps - cost
        daily = daily_real_net(records, cost)
        dsr = deflated_sharpe_ratio(daily, n_trials_m=n_trials_m, trial_sharpes=trial_sharpes, min_obs=dsr_min_obs)
        result[f"net_{cost}bps"] = _mean(daily)
        result[f"n_dates_{cost}bps"] = len(daily)
        result[f"dsr_{cost}bps"] = dsr.dsr
        result[f"dsr_stats_{cost}bps"] = dsr
    primary_dsr = result["dsr_2bps"]
    result["dsr_meets_reference"] = primary_dsr >= dsr_informational_cutoff if isfinite(primary_dsr) else None
    for endpoint in ("atr", "wsd"):
        resolved = [flag for row in records if row.arm == REAL
                    if (flag := getattr(row.outcome, endpoint).is_ambiguous) is not None]
        rate = sum(resolved) / len(resolved) if resolved else nan
        result[f"{endpoint}_ambiguity"] = rate
        result[f"{endpoint}_resolved"] = len(resolved)
        result[f"{endpoint}_ambiguity_lt_threshold"] = rate < ambiguity_threshold if resolved else None
    return result


def _grid(records, dates, *, placebo=TRANSFER, endpoint=ENDPOINT) -> np.ndarray:
    daily = {row.trade_date: row.delta for row in paired_daily(records, placebo, endpoint)}
    return np.array([daily.get(day, nan) for day in dates], dtype=np.float64)


def _index(records, dates) -> dict[tuple[str, int], list[EventRecord]]:
    keys = set(dates)
    groups = defaultdict(list)
    for row in records:
        if row.trade_date in keys:
            groups[row.family, row.horizon].append(row)
    return groups


def _trial_sharpes(groups, *, min_obs: int = 10) -> tuple[float, ...]:
    sharpe_values = []
    for family in PRIMARY_FAMILIES:
        for horizon in HORIZONS:
            records = groups.get((family, horizon), ())
            for cost in NET_COSTS_BPS:
                series = _finite_vector(daily_real_net(records, cost))
                if len(series) < min_obs:
                    continue
                _, _, sharpe = _mean_sd_sharpe(series)
                if isfinite(sharpe):
                    sharpe_values.append(sharpe)
    return tuple(sharpe_values)


def panel_trial_sharpes(
    records: Sequence[EventRecord], calendar: Sequence[date], *, min_obs: int = 10,
) -> tuple[float, ...]:
    """Collect finite periodic Sharpes with enough observations from one 24-trial panel."""
    return _trial_sharpes(_index(records, calendar), min_obs=min_obs)


def _contrasts(
    groups, dates, keys, bootstrap, *, endpoint=ENDPOINT, placebo=TRANSFER,
    hac_lag=0, sensitivity_lag=6,
) -> dict:
    matrix = np.column_stack([_grid(groups.get(key, ()), dates, placebo=placebo, endpoint=endpoint)
                              for key in keys])
    labels = tuple(f"{family}:{horizon}" for family, horizon in keys)
    dm = [dm_hac(matrix[:, i], hac_lag) for i in range(matrix.shape[1])]
    holm = holm_adjust([item.p_dm_hac for item in dm])
    rw, spa, n_joint = joint_pvalues(matrix, labels, bootstrap)
    rows = {}
    for i, label in enumerate(labels):
        rows[label] = {
            "dm": dm[i], "dm_sensitivity": dm_hac(matrix[:, i], sensitivity_lag),
            "p_holm": float(holm[i]), "p_rw": rw[label], "p_spa": spa[label],
        }
    return {"n_joint_dates": n_joint, "cells": rows}


@dataclass(frozen=True, slots=True)
class Gates:
    horizon: int = 6
    mre: float = 0.035
    excess_alpha: float = 0.05
    hac_lag: int = 0
    sensitivity_lag: int = 6
    mcs_alpha: float = 0.10
    min_margin: float = 0.0
    max_nonpositive_fraction: float = 0.10
    pbo_blocks: int = 10
    purge: int = 0
    embargo: int = 22
    include_zero_logits: bool = True
    require_cscv_gate: bool = True
    min_complete_dates: int = 252
    min_usable_partitions: int = 126
    ambiguity_threshold: float = 0.05
    dsr_informational_cutoff: float = 0.95
    dsr_min_obs: int = 10
    dsr_n_trials_panel: int = 24


def _pbo_summary(columns, configs, gates: Gates) -> dict:
    result = purged_pbo(np.column_stack(columns), S=gates.pbo_blocks, purge=gates.purge,
                        embargo=gates.embargo, include_zero_logits=gates.include_zero_logits,
                        min_complete_dates=gates.min_complete_dates,
                        min_usable_partitions=gates.min_usable_partitions)
    del result["partitions"]
    return {**result, "configurations": configs}


def evaluate_panel(
    records: Sequence[EventRecord], calendar: Sequence[date],
    *, bootstrap: Bootstrap = Bootstrap(), gates: Gates = Gates(),
    n_trials_m: int | None = None, trial_sharpes: Sequence[float] | None = None,
) -> dict:
    """Evaluate the four primary parts on a fixed NYSE date grid."""
    dates = tuple(calendar)
    if dates != tuple(sorted(set(dates))):
        raise ValueError("calendar must be strictly increasing")
    groups = _index(records, dates)
    sharpe_pool = (_trial_sharpes(groups, min_obs=gates.dsr_min_obs) if trial_sharpes is None
                   else _finite_vector(trial_sharpes))
    trial_count = gates.dsr_n_trials_panel if n_trials_m is None else n_trials_m
    keys = tuple((f, gates.horizon) for f in PRIMARY_FAMILIES)
    contrasts = _contrasts(groups, dates, keys, bootstrap, hac_lag=gates.hac_lag,
                           sensitivity_lag=gates.sensitivity_lag)
    global_config = tuple((f, h) for f in PRIMARY_FAMILIES for h in HORIZONS)
    global_pbo = _pbo_summary([_grid(groups.get(key, ()), dates) for key in global_config],
                              global_config, gates)
    report = {}
    for family, h in keys:
        primary = groups.get((family, h), ())
        a = contrasts["cells"][f"{family}:{h}"]
        metrics = a["dm"]
        probabilities = (metrics.p_dm_hac, a["p_holm"], a["p_rw"], a["p_spa"])
        part_a = {"dm": metrics, "dm_sensitivity": a["dm_sensitivity"],
                  "p_dm_hac": probabilities[0], "p_holm_k4": probabilities[1],
                  "p_rw_k4": probabilities[2], "p_spa_k4": probabilities[3],
                  "pass": metrics.mean_delta_wsd >= gates.mre
                  and all(isfinite(p) and p <= gates.excess_alpha for p in probabilities)}
        part_b = family_mcs(primary, family, bootstrap, alpha=gates.mcs_alpha, min_margin=gates.min_margin)
        config = tuple((horizon, block) for horizon in HORIZONS for block in range(3))
        columns = [_grid([row for row in groups.get((family, horizon), ())
                          if block_of_bucket(row.bucket) == block], dates) for horizon, block in config]
        local_pbo = _pbo_summary(columns, config, gates)
        stability = cscv_nonpositive_fraction(
            _grid(primary, dates), S=gates.pbo_blocks, purge=gates.purge, embargo=gates.embargo,
            min_complete_dates=gates.min_complete_dates, min_usable_partitions=gates.min_usable_partitions,
        )
        fraction = stability["nonpositive_fraction"]
        stability_pass = isfinite(fraction) and fraction < gates.max_nonpositive_fraction
        part_c = {"temporal_stability": stability, "required": gates.require_cscv_gate,
                  "pass": stability_pass if gates.require_cscv_gate else None}
        part_d = real_net(primary, ambiguity_threshold=gates.ambiguity_threshold,
                          n_trials_m=trial_count, trial_sharpes=sharpe_pool,
                          dsr_informational_cutoff=gates.dsr_informational_cutoff,
                          dsr_min_obs=gates.dsr_min_obs)
        report[family] = {"part_a": part_a, "part_b": part_b, "part_c": part_c, "part_d": part_d,
                          "intra_family_pbo": local_pbo,
                          "all_parts_pass": (part_a["pass"] and part_b["pass"]
                                             and (not gates.require_cscv_gate or stability_pass))}
    return {"n_calendar_dates": len(dates), "n_joint_dates_k4": contrasts["n_joint_dates"],
            "dsr_trial_pool": {"n_trials_m": trial_count, "n_finite_trial_sharpes": len(sharpe_pool)},
            "global_pbo": global_pbo, "families": report}


def split_neighbor_keys(by_symbol: Mapping[str, Sequence[Session]]) -> frozenset[tuple[str, int]]:
    """Mark the split session and the adjacent NYSE sessions for the same symbol."""
    return frozenset((symbol, session.market_index + offset)
                     for symbol, sessions in by_symbol.items() for session in sessions
                     if session.split_status == "SAFE_VERIFIED" for offset in (-1, 0, 1))


def evaluate_sensitivities(
    records: Sequence[EventRecord], calendar: Sequence[date], *, bootstrap: Bootstrap = Bootstrap(),
    excluded_split_keys: frozenset[tuple[str, int]] = frozenset(),
    survivors: frozenset[str] | None = None,
) -> dict:
    """Non-gating horizon, placebo, endpoint, session, and universe cuts."""
    dates = tuple(calendar)
    groups = _index(records, dates)
    primary_keys = tuple((f, 6) for f in PRIMARY_FAMILIES)
    alt_keys = tuple((f, h) for h in (3, 12) for f in PRIMARY_FAMILIES)
    by_horizon = _contrasts(groups, dates, alt_keys, bootstrap)
    mirror_keys = tuple((f, 6) for f in MIRROR_FAMILIES)
    mirror = _contrasts(groups, dates, mirror_keys, bootstrap, placebo=MIRROR)
    barriers = {endpoint: _contrasts(groups, dates, primary_keys, bootstrap, endpoint=endpoint)
                for endpoint in ("atr.value", "wsd.value")}
    gap = groups.get((GAP, 6), ())
    transfer_dates = len(_daily_arms(gap, (TRANSFER,), ENDPOINT))
    gap_comparisons = {arm: dm_hac(_grid(gap, dates, placebo=arm)) for arm in (TRANSFER, MIRROR)}

    def descriptive(subset: Callable[[EventRecord], bool], grid: tuple[date, ...] = dates) -> dict:
        return {f: dm_hac(_grid([row for row in groups.get((f, h), ()) if subset(row)], grid))
                for f, h in primary_keys}

    blocks = {str(minutes): {str(block): descriptive(lambda row: block_of_bucket(row.bucket, minutes) == block)
                        for block in range(390 // minutes)} for minutes in (130, 65)}
    regimes = {}
    for name, first, last in (("2022", 2022, 2022), ("2023-2024", 2023, 2024), ("2025-2026", 2025, 2026)):
        grid = tuple(day for day in dates if first <= day.year <= last)
        eligible = set(grid)
        regimes[name] = descriptive(lambda row: row.trade_date in eligible, grid)

    result = {"horizons": by_horizon, "mirror_replication": mirror, "barriers": barriers, "blocks": blocks,
              "regimes": regimes, "exclude_early_close": descriptive(lambda row: not row.early_close),
              "exclude_verified_split_neighbors": descriptive(
                  lambda row: (row.symbol, row.market_index) not in excluded_split_keys),
              "overnight_gap": {"contrasts": gap_comparisons, "transfer_dates": transfer_dates,
                                "transfer_date_density": transfer_dates / len(dates) if dates else nan}}
    if survivors is not None:
        result["survivorship"] = {
            "all": descriptive(lambda _: True),
            "survivors": descriptive(lambda row: row.symbol in survivors),
        }
    return result
