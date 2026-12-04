"""Pure F3-12 event study: no execution rules, targets, stops, I/O or data access.

s defines a zone at its close, t=s+1 detects touch, E=close[t]. Outcomes
start at t+1 and resolve at t+H. Public results are strict-JSON DTOs; undefined
statistics become null only at that boundary. Statistical tests come from DR-7.
"""
from __future__ import annotations

import math
from dataclasses import asdict, replace
from itertools import combinations
from typing import Any, Mapping, Sequence

import numpy as np
from validation_harness.inference import (
    bh_fdr_adjust, hansen_spa_test, model_confidence_set, prospective_power_and_mde,
    romano_wolf_stepdown_pvals,
)
from validation_harness.manifest import sanitize_strict_json
from validation_harness.placebos import (
    SpatialZone, compute_union_spatial_coverage, generate_matched_zone_placebos,
    synchronized_circular_shift_null,
)
from validation_harness.splits import generate_nested_walkforward_splits

from structural_context.kde_confluence import build_kde_confluence_zones
from structural_context.structural_zones import (
    Bar, CandidateLevel, PILLARS, ZoneInterval, valid_scale, validate_inputs,
)

METRICS = ("bounce_flag", "breakout_flag", "MFE_norm", "MAE_norm")
# Each hypothesis asks whether this reaction is larger than its control.
# Excess breakout/MAE is evidence of penetration, never a trading authorization.
BENEFIT_SIGN = {metric: 1 for metric in METRICS}


def extract_zone_touch_events(
    bars: Sequence[Bar], zones: Sequence[Sequence[ZoneInterval]], vol_scale: Sequence[float], *,
    touch_buffer_mult: float = 0.0, cooldown: int = 0, non_overlap_bars: int = 15,
    eligible_signal_indices: Sequence[int] | None = None,
) -> list[dict[str, Any]]:
    validate_inputs(bars, vol_scale)
    if len(zones) != len(bars):
        raise ValueError("zones/bars length mismatch")
    if (not math.isfinite(touch_buffer_mult) or touch_buffer_mult < 0
            or cooldown < 0 or non_overlap_bars < 0):
        raise ValueError("Invalid event configuration")
    allowed = None if eligible_signal_indices is None else set(eligible_signal_indices)
    events = []
    blocked_until = -1
    for s in range(len(bars) - 1):
        t = s + 1
        if t <= blocked_until or not valid_scale(vol_scale[s]) or (allowed is not None and s not in allowed):
            continue
        buffer = touch_buffer_mult * vol_scale[s]
        for z in sorted(zones[s], key=lambda z: (abs(z.center - bars[s]["close"]), z.low, z.high)):
            if z.bar_idx > s:
                raise ValueError("Future zone used by event detector")
            low, high = z.low - buffer, z.high + buffer
            direction = 1 if bars[s]["close"] > high else (-1 if bars[s]["close"] < low else 0)
            if direction and bars[t]["low"] <= high and bars[t]["high"] >= low:
                events.append({"signal_idx": s, "touch_idx": t, "entry_price": bars[t]["close"],
                               "vol_scale": float(vol_scale[s]), "direction": direction,
                               "approach": "FROM_ABOVE" if direction == 1 else "FROM_BELOW",
                               "zone_low": z.low, "zone_high": z.high,
                               "pillars_present": list(z.pillars_present)})
                blocked_until = t + non_overlap_bars + cooldown
                break
    return sanitize_strict_json(events)


def compute_zone_reaction_metrics(
    bars: Sequence[Bar], events: Sequence[Mapping[str, Any]], vol_scale: Sequence[float], *,
    horizons: Sequence[int] = (1, 2, 5, 10, 15),
    allowed_outcome_indices: Sequence[int] | None = None,
    embargoed_indices: Sequence[int] = (),
) -> list[dict[str, Any]]:
    validate_inputs(bars, vol_scale)
    if not horizons or any(not isinstance(h, int) or h < 1 for h in horizons):
        raise ValueError("Positive integer horizons required")
    allowed = None if allowed_outcome_indices is None else set(allowed_outcome_indices)
    embargo = set(embargoed_indices)
    result = []
    for event in events:
        s, t = event["signal_idx"], event["touch_idx"]
        if t != s + 1 or not 0 <= s < t < len(bars):
            raise ValueError("Invalid event time")
        v, entry, d = vol_scale[s], event["entry_price"], event["direction"]
        if not valid_scale(v) or d not in (-1, 1) or entry != bars[t]["close"]:
            raise ValueError("Invalid event reference")
        for h in sorted(set(horizons)):
            end = t + h
            if end >= len(bars):
                continue
            # Purging checks the entire information interval, not just its endpoint.
            interval = set(range(s, end + 1))
            if interval.intersection(embargo) or (allowed is not None and not interval.issubset(allowed)):
                continue
            future = bars[t + 1:end + 1]
            favorable = [d * (b["high" if d == 1 else "low"] - entry) / v for b in future]
            adverse = [-d * (b["low" if d == 1 else "high"] - entry) / v for b in future]
            final = bars[end]["close"]
            bounce = (d * (final - entry) > 0 and
                      (final > event["zone_high"] if d == 1 else final < event["zone_low"]))
            tail = bars[end - min(2, h) + 1:end + 1]
            breakout = all(b["close"] < event["zone_low"] if d == 1 else
                           b["close"] > event["zone_high"] for b in tail)
            result.append({**dict(event), "horizon": h, "resolve_idx": end,
                           "bounce_flag": bool(bounce), "breakout_flag": bool(breakout),
                           "breakout_confirmation_bars": min(2, h),
                           "MFE_norm": max(0.0, max(favorable)), "MAE_norm": max(0.0, max(adverse)),
                           "net_reaction_norm": d * (final - entry) / v})
    return sanitize_strict_json(result)


def _matched_placebos(
    zones: Sequence[ZoneInterval], *, spot: float, scale: float,
    reference_range: tuple[float, float], n_replicas: int, max_attempts: int,
    seed: int, distance_atr_tol: float,
) -> tuple[list[list[ZoneInterval]], dict[str, Any]]:
    """Bounded rejection sampler using DR-7 proposals, never widened tolerances.

    Attempts are geometric only: no future OHLC/outcome enters acceptance. Budget
    exhaustion is distinguished from provable per-component infeasibility.
    """
    coverage = compute_union_spatial_coverage(
        [SpatialZone(str(i), z.low, z.high) for i, z in enumerate(zones)], price_range=reference_range)
    lo, hi = reference_range
    components = [SpatialZone(str(i), max(a, lo), min(b, hi))
                  for i, (a, b) in enumerate(coverage.union_intervals) if min(b, hi) > max(a, lo)]
    target = coverage.coverage_fraction
    accepted: list[list[ZoneInterval]] = []
    diagnostics: dict[str, Any] = {"target_coverage": target, "attempts": 0, "valid_replicas": 0,
                                   "unmatched_rate": 0.0, "reason": "OK", "parity_errors": []}
    if not components:
        diagnostics["valid_replicas"] = n_replicas
        return [[] for _ in range(n_replicas)], diagnostics
    for attempt in range(max_attempts):
        # Distinct, stable seeds; no dependence on process hash or outcome.
        derived = int(np.random.SeedSequence([seed, attempt]).generate_state(1)[0])
        proposal = generate_matched_zone_placebos(
            components, spot=spot, atr=scale, search_bounds=reference_range,
            min_separation_atr=0.25, distance_atr_tol=distance_atr_tol,
            max_unmatched_rate=0.15, n_placebos_per_zone=1, seed=derived)
        diagnostics["attempts"] = attempt + 1
        diagnostics["unmatched_rate"] = proposal.unmatched_rate
        if proposal.unmatched_zones:
            # Feasibility for each component is seed-independent in DR-7.
            diagnostics["reason"] = ("EXCESSIVE_UNMATCHED_PLACEBO_RATE" if proposal.inconclusive
                                       else "INCOMPLETE_UNION_MATCH")
            break
        spatial = [SpatialZone(p.placebo_id, p.price_low, p.price_high) for p in proposal.placebos]
        pcov = compute_union_spatial_coverage(spatial, price_range=reference_range)
        error = abs(pcov.coverage_fraction - target)
        # Also reject overlap even when tiny relative to a very large reference.
        if error > 1e-9 or abs(pcov.raw_width_sum - pcov.union_width) > 1e-9:
            continue
        row = [ZoneInterval(p.price_low, p.price_high, (p.price_low + p.price_high) / 2,
                            0.0, (), 0.0, zones[0].bar_idx) for p in proposal.placebos]
        accepted.append(row)
        diagnostics["parity_errors"].append(error)
        if len(accepted) == n_replicas:
            break
    diagnostics["valid_replicas"] = len(accepted)
    if len(accepted) < n_replicas and diagnostics["reason"] == "OK":
        diagnostics["reason"] = "GEOMETRIC_ATTEMPT_BUDGET_EXHAUSTED"
    return accepted, diagnostics


def _daily_arrays(
    bars: Sequence[Bar], zones: Sequence[Sequence[ZoneInterval]], vol_scale: Sequence[float],
    horizons: Sequence[int], *, cooldown: int, touch_buffer_mult: float,
    eligible: Sequence[int] | None, outcome_indices: Sequence[int] | None, embargo: Sequence[int],
) -> tuple[dict[int, np.ndarray], list[dict[str, Any]]]:
    events = extract_zone_touch_events(bars, zones, vol_scale, cooldown=cooldown,
                                       non_overlap_bars=max(horizons), touch_buffer_mult=touch_buffer_mult,
                                       eligible_signal_indices=eligible)
    rows = compute_zone_reaction_metrics(bars, events, vol_scale, horizons=horizons,
                                        allowed_outcome_indices=outcome_indices, embargoed_indices=embargo)
    arrays = {h: np.zeros((len(bars), 1 + len(METRICS))) for h in horizons}
    for row in rows:
        arrays[row["horizon"]][row["signal_idx"]] = [1.0] + [float(row[m]) for m in METRICS]
    return arrays, rows


def _contrast(a: np.ndarray, b: np.ndarray, metric_idx: int) -> tuple[np.ndarray, float, float, float]:
    """Calendar-aligned influence contrast for two conditional event means.

    Zeros mean no event, not a fabricated reaction. The contrast mean equals
    mean_real - mean_control; its centered values account for differing touches.
    """
    na, nb = float(a[:, 0].sum()), float(b[:, 0].sum())
    if na == 0 or nb == 0:
        return np.full(len(a), math.nan), math.nan, math.nan, math.nan
    ma, mb = float(a[:, metric_idx].sum() / na), float(b[:, metric_idx].sum() / nb)
    n = len(a)
    influence = n / na * (a[:, metric_idx] - ma * a[:, 0]) - n / nb * (b[:, metric_idx] - mb * b[:, 0])
    return influence + ma - mb, ma - mb, ma, mb


def _apply_inference(
    reports: Mapping[str, dict[str, Any]], contrasts: Mapping[str, np.ndarray], *,
    alpha: float, n_boot: int, horizon_floor: int, seed: int,
) -> dict[str, Any]:
    names = sorted(contrasts)
    eligible = [name for name in names if len(contrasts[name]) >= 4 and np.all(np.isfinite(contrasts[name]))
                and float(np.std(contrasts[name], ddof=1)) > 1e-12]
    summary: dict[str, Any] = {"family_size": len(names), "tested_family_size": len(eligible)}
    raw: dict[str, float | None] = {name: None for name in names}
    rw_values: dict[str, float | None] = {name: None for name in names}
    if eligible:
        matrix = np.column_stack([contrasts[name] for name in eligible])
        rw = romano_wolf_stepdown_pvals(matrix, names=eligible, n_boot=n_boot,
                                        horizon_floor=horizon_floor, seed=seed)
        raw.update(rw.raw_p_values)
        rw_values.update(rw.adjusted_p_values)
        summary["romano_wolf"] = asdict(rw)
        try:
            summary["spa"] = asdict(hansen_spa_test(matrix, n_boot=n_boot,
                                                   horizon_floor=horizon_floor, seed=seed))
        except ValueError as error:
            if str(error) != "All candidate loss differentials have degenerate zero variance":
                raise
            summary["spa"] = {"status": "INCONCLUSIVE", "reason": "DEGENERATE_LONG_RUN_VARIANCE"}
        # Loss = negative benefit contrast; benchmark has zero incremental benefit.
        summary["mcs"] = asdict(model_confidence_set(
            np.column_stack([np.zeros(len(matrix)), -matrix]),
            model_names=["MATCHED_BENCHMARK"] + eligible, alpha=alpha,
            n_boot=n_boot, horizon_floor=horizon_floor, seed=seed))
    bh = bh_fdr_adjust([raw[n] for n in names], alpha=alpha)
    summary["fdr"] = asdict(bh)
    q = dict(zip(names, bh.q_values))
    for report_name, report in reports.items():
        for key, result in report["comparisons"].items():
            name = f"{report_name}/{key}"
            result["p_rw"] = rw_values[name]
            result["q_bh"] = q[name]
            p = rw_values[name]
            # RW already corrects the JOINT family, including circular contrasts.
            # The empirical calendar test is an additional guard, not a second
            # Bonferroni correction (which would unnecessarily destroy power).
            empirical = result.get("circular_p")
            if result["reason"] != "OK" or p is None or not math.isfinite(p):
                result["verdict"] = "INCONCLUSIVE"
            else:
                shift_ok = empirical is not None and math.isfinite(empirical) and empirical <= alpha
                result["verdict"] = ("REJECT_NULL" if result["effect"] > 0 and p <= alpha
                                      and (result["control"] != "CIRCULAR_SHIFT" or shift_ok)
                                      else "DO_NOT_REJECT")
        paired_rejection = any(
            x["control"] == "MATCHED_PLACEBO" and x["verdict"] == "REJECT_NULL"
            and report["comparisons"][key.replace("MATCHED_PLACEBO", "CIRCULAR_SHIFT")]["verdict"] == "REJECT_NULL"
            for key, x in report["comparisons"].items())
        report["verdict"] = ("REJECT_NULL" if paired_rejection else
                              "INCONCLUSIVE" if not report["comparisons"] or any(
                                  x["verdict"] == "INCONCLUSIVE" for x in report["comparisons"].values())
                              else "DO_NOT_REJECT")
    return summary


def _evaluate(
    bars: Sequence[Bar], zones: Sequence[Sequence[ZoneInterval]], vol_scale: Sequence[float], *,
    mre: float, sigma_ex_ante: float, effective_n_multiplier: float = 1.0,
    horizons: Sequence[int] = (1, 2, 5, 10, 15), metrics: Sequence[str] = METRICS,
    n_replicas: int = 8, max_placebo_attempts: int = 256, reference_mult: float = 5.0,
    distance_atr_tol: float = 0.50, n_shifts: int = 199, min_shift: int | None = None,
    cooldown: int = 0, touch_buffer_mult: float = 0.0,
    eligible_signal_indices: Sequence[int] | None = None,
    allowed_outcome_indices: Sequence[int] | None = None, embargoed_indices: Sequence[int] = (),
    embargo_periods: int = 0, alpha: float = 0.05, seed: int = 42,
    family_size: int | None = None,
) -> tuple[dict[str, Any], dict[str, np.ndarray]]:
    validate_inputs(bars, vol_scale)
    horizons = tuple(sorted(set(horizons)))
    if (not horizons or any(not isinstance(h, int) or h < 1 for h in horizons)
            or len(zones) != len(bars) or not metrics or not set(metrics).issubset(METRICS)
            or n_replicas < 1 or max_placebo_attempts < n_replicas or n_shifts < 1
            or not math.isfinite(reference_mult) or reference_mult <= 0 or embargo_periods < 0):
        raise ValueError("Invalid evaluation configuration")
    # Validate ex-ante power inputs even when the event sample is empty.
    prospective_power_and_mde(n_obs=2, sigma=sigma_ex_ante, mre=mre, alpha=alpha,
                              effective_n_multiplier=effective_n_multiplier)
    kwargs = dict(cooldown=cooldown, touch_buffer_mult=touch_buffer_mult,
                  eligible=eligible_signal_indices, outcome_indices=allowed_outcome_indices,
                  embargo=embargoed_indices)
    # Canonicalize real geometry too: real/control event selection sees the same union.
    canonical: list[list[ZoneInterval]] = []
    placebo_calendars: list[list[list[ZoneInterval]]] = [[[] for _ in bars] for _ in range(n_replicas)]
    diagnostics = []
    geometry_ok = True
    eligible_set = None if eligible_signal_indices is None else set(eligible_signal_indices)
    for s, row in enumerate(zones):
        if any(z.bar_idx > s for z in row):
            raise ValueError("Future zone in study")
        if not row or not valid_scale(vol_scale[s]):
            canonical.append([])
            continue
        spot, v = bars[s]["close"], vol_scale[s]
        ref = (spot - reference_mult * v, spot + reference_mult * v)
        union = compute_union_spatial_coverage([SpatialZone(str(i), z.low, z.high)
                                                for i, z in enumerate(row)], price_range=ref)
        real = [ZoneInterval(max(a, ref[0]), min(b, ref[1]), (max(a, ref[0]) + min(b, ref[1])) / 2,
                             0.0, tuple(sorted({p for z in row if z.low <= b and z.high >= a
                                                for p in z.pillars_present})), 0.0, s)
                for a, b in union.union_intervals if min(b, ref[1]) > max(a, ref[0])]
        canonical.append(real)
        if ((eligible_set is not None and s not in eligible_set)
                or s + 1 + min(horizons) >= len(bars)):
            # Keep the signal calendar for the null, but do not require a
            # matched geometry for dates outside this study's evaluable sample.
            continue
        replicas, diag = _matched_placebos(real, spot=spot, scale=v, reference_range=ref,
                                            n_replicas=n_replicas, max_attempts=max_placebo_attempts,
                                            seed=int(np.random.SeedSequence([seed, s]).generate_state(1)[0]),
                                            distance_atr_tol=distance_atr_tol)
        diagnostics.append({"signal_idx": s, **diag})
        if len(replicas) != n_replicas:
            geometry_ok = False
        else:
            for r, replica in enumerate(replicas):
                placebo_calendars[r][s] = replica
    real_arrays, rows = _daily_arrays(bars, canonical, vol_scale, horizons, **kwargs)
    placebo_arrays = [_daily_arrays(bars, cal, vol_scale, horizons, **kwargs)[0] for cal in placebo_calendars]
    control = {h: np.mean([a[h] for a in placebo_arrays], axis=0) for h in horizons}
    shift_cache: dict[int, dict[int, np.ndarray]] = {0: real_arrays}
    shift_min = max(max(horizons) + embargo_periods, 1, 0 if min_shift is None else min_shift)
    circular: dict[tuple[int, str], Any] = {}
    n = len(bars)

    def shifted_arrays(shift: int) -> dict[int, np.ndarray]:
        if shift not in shift_cache:
            shifted = []
            for target in range(n):
                source = (target - shift) % n
                if not valid_scale(vol_scale[target]):
                    shifted.append([])
                    continue
                # Shift the actual zone signal, not a newly re-anchored level at
                # today's spot. Re-anchoring would preserve a planted barrier's
                # distance even after its calendar association was destroyed.
                shifted.append([replace(z, bar_idx=target) for z in canonical[source]])
            shift_cache[shift] = _daily_arrays(bars, shifted, vol_scale, horizons, **kwargs)[0]
        return shift_cache[shift]

    if n >= 2 * shift_min and n > 0:
        for h in horizons:
            for metric in metrics:
                idx = METRICS.index(metric) + 1
                sign = BENEFIT_SIGN[metric]
                def statistic(signals: np.ndarray, outcomes: np.ndarray) -> float:
                    # Signals encode source-calendar identities. DR-7 rolls the full calendar.
                    shift = (int(outcomes[0, 0]) - int(signals[0, 0])) % n
                    a = shifted_arrays(shift)[h]
                    # Calendar yield retains no-touch dates. Its zero on a
                    # no-event calendar is an exact sum, not an imputed mean.
                    # Conditional reaction means are tested separately by RW.
                    return sign * float(np.mean(a[:, idx]))
                observed_count = real_arrays[h][:, 0].sum()
                if observed_count:
                    circular[h, metric] = synchronized_circular_shift_null(
                        np.arange(n), np.arange(n), statistic, n_shifts=n_shifts,
                        min_shift=shift_min, seed=seed, alternative="greater")
    draws = next(iter(circular.values())).shifts_used if circular else ()
    shifted_only = [shift_cache[shift] for shift in draws]
    shift_mean = {h: np.mean([a[h] for a in shifted_only], axis=0) if shifted_only
                   else np.full_like(real_arrays[h], math.nan) for h in horizons}
    report: dict[str, Any] = {"comparisons": {}, "geometry": diagnostics,
                              "events": rows, "used_sealed_holdout": False,
                              "is_holdout_consumed": False, "entry_reference": "CLOSE_OF_TOUCH_BAR",
                              "circular_shift_coordinates": "ABSOLUTE_PRICE_ZONE_CALENDAR",
                              "circular_statistic": "REACTION_SUM_PER_CALENDAR_BAR",
                              "seed": seed}
    contrasts = {}
    hypotheses = family_size if family_size is not None else len(horizons) * len(metrics) * 2
    for h in horizons:
        for metric in metrics:
            idx, sign = METRICS.index(metric) + 1, BENEFIT_SIGN[metric]
            for label, benchmark in (("MATCHED_PLACEBO", control[h]), ("CIRCULAR_SHIFT", shift_mean[h])):
                key = f"H{h}/{metric}/{label}"
                daily, effect, mean_real, mean_control = _contrast(real_arrays[h], benchmark, idx)
                contrasts[key] = sign * daily
                # Replicas reuse dates. Count unique control dates, never the
                # average events in one replica or the sum across simulations.
                unique_controls = int(np.count_nonzero(benchmark[:, 0] > 0))
                count = min(float(real_arrays[h][:, 0].sum()), unique_controls)
                reason = "OK"
                power = None
                if not geometry_ok:
                    reason = "INVALID_MATCHED_GEOMETRY"
                elif not math.isfinite(count) or count < 4 or n < 4:
                    reason = "INSUFFICIENT_SAMPLE"
                else:
                    power = prospective_power_and_mde(
                        n_obs=int(count), sigma=sigma_ex_ante, mre=mre, alpha=alpha,
                        n_hypotheses=hypotheses, effective_n_multiplier=effective_n_multiplier)
                    if power.underpowered_block:
                        reason = "UNDERPOWERED"
                    elif not np.all(np.isfinite(daily)) or float(np.std(daily, ddof=1)) <= 1e-12:
                        reason = "DEGENERATE_VARIANCE"
                cs = circular.get((h, metric))
                if label == "CIRCULAR_SHIFT" and (cs is None or not math.isfinite(cs.p_value)):
                    reason = "INSUFFICIENT_CIRCULAR_NULL"
                report["comparisons"][key] = {
                    "horizon": h, "metric": metric, "control": label, "effect": sign * effect,
                    "mean_real": mean_real, "mean_control": mean_control,
                    "reaction_type": "REJECTION" if metric in ("bounce_flag", "MFE_norm") else "PENETRATION",
                    "n_real": int(real_arrays[h][:, 0].sum()),
                    "n_control_mean": float(benchmark[:, 0].sum()),
                    "n_control_unique_dates": unique_controls, "reason": reason,
                    "power": None if power is None else asdict(power),
                    "circular_p": cs.p_value if label == "CIRCULAR_SHIFT" and cs is not None else None,
                    "circular_null": asdict(cs) if label == "CIRCULAR_SHIFT" and cs is not None else None}
    return report, contrasts


def evaluate_zones_against_placebos(
    bars: Sequence[Bar], zones: Sequence[Sequence[ZoneInterval]], vol_scale: Sequence[float], *,
    mre: float, sigma_ex_ante: float, n_boot: int = 999, **kwargs: Any,
) -> dict[str, Any]:
    report, contrasts = _evaluate(bars, zones, vol_scale, mre=mre, sigma_ex_ante=sigma_ex_ante, **kwargs)
    inference = _apply_inference({"FULL": report}, {f"FULL/{k}": v for k, v in contrasts.items()},
                                  alpha=kwargs.get("alpha", 0.05), n_boot=n_boot,
                                  horizon_floor=max(kwargs.get("horizons", (1, 2, 5, 10, 15))),
                                  seed=kwargs.get("seed", 42))
    return sanitize_strict_json({**report, "inference": inference})


def run_ablation_and_regime_study(
    bars: Sequence[Bar], candidates: Sequence[Sequence[CandidateLevel]], vol_scale: Sequence[float], *,
    mre: float, sigma_ex_ante: float, regimes: Sequence[str] | None = None,
    kde_kwargs: Mapping[str, Any] | None = None, n_boot: int = 999,
    walkforward: Mapping[str, Any] | None = None, **evaluation_kwargs: Any,
) -> dict[str, Any]:
    validate_inputs(bars, vol_scale)
    if len(candidates) != len(bars) or (regimes is not None and len(regimes) != len(bars)):
        raise ValueError("Ablation input length mismatch")
    present = [p for p in PILLARS if any(c.pillar == p for row in candidates for c in row)]
    subsets = list(dict.fromkeys([(p,) for p in present]
                                + list(combinations(present, 2)) + [tuple(present)])) if present else []
    masks: dict[str, Sequence[int] | None] = {"ALL": None}
    if regimes is not None:
        if any(not isinstance(r, str) or r == "ALL" for r in regimes):
            raise ValueError("Regimes must be causal string labels distinct from ALL")
        masks.update({r: [i for i, value in enumerate(regimes) if value == r] for r in sorted(set(regimes))})
    folds = None
    if walkforward is not None:
        horizon = max(evaluation_kwargs.get("horizons", (1, 2, 5, 10, 15)))
        folds = generate_nested_walkforward_splits(
            list(range(len(bars))), [s + 1 + horizon for s in range(len(bars))], **dict(walkforward))
        evaluation_kwargs = {**evaluation_kwargs,
                             "eligible_signal_indices": sorted({i for f in folds for i in f.test_indices}),
                             "allowed_outcome_indices": sorted({i for f in folds for i in f.test_indices}),
                             "embargoed_indices": sorted({i for f in folds for i in f.embargoed_indices})}
    reports, contrasts = {}, {}
    horizons = evaluation_kwargs.get("horizons", (1, 2, 5, 10, 15))
    metrics = evaluation_kwargs.get("metrics", METRICS)
    family_size = max(1, len(subsets) * len(masks) * len(horizons) * len(metrics) * 2)
    for subset in subsets:
        zones = build_kde_confluence_zones(candidates, vol_scale, pillars=subset, **dict(kde_kwargs or {}))
        for regime, mask in masks.items():
            key = f"{'+'.join(subset)}@{regime}"
            args = dict(evaluation_kwargs)
            if mask is not None:
                eligible = args.get("eligible_signal_indices")
                args["eligible_signal_indices"] = sorted(set(mask) if eligible is None else set(mask).intersection(eligible))
            report, daily = _evaluate(bars, zones, vol_scale, mre=mre, sigma_ex_ante=sigma_ex_ante,
                                      family_size=family_size, **args)
            reports[key] = report
            contrasts.update({f"{key}/{name}": value for name, value in daily.items()})
    inference = _apply_inference(reports, contrasts, alpha=evaluation_kwargs.get("alpha", 0.05),
                                  n_boot=n_boot, horizon_floor=max(horizons),
                                  seed=evaluation_kwargs.get("seed", 42))
    return sanitize_strict_json({"studies": reports, "inference": inference,
                                 "verdict": "EVALUATED" if reports else "INCONCLUSIVE",
                                 "walkforward_folds": None if folds is None else [asdict(f) for f in folds],
                                 "used_sealed_holdout": False, "is_holdout_consumed": False})
