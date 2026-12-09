#!/usr/bin/env python3
"""Independent standard-library reference for the P5b blind power gate."""

import json
import math
from pathlib import Path
from statistics import NormalDist, fmean

FAMILIES = (2, 4, 8)
QUANTILES = (.05, .10, .25, .50, .75, .90, .95)
KS = (.5, 1., 1.5, 2.)
BETA = .5825971579390107


def paired_calendar(base, candidate):
    paired = {}
    for t, (base_row, candidate_row) in enumerate(zip(base, candidate, strict=True)):
        present = [(b, c) for b, c in zip(base_row, candidate_row, strict=True)
                   if b is not None and c is not None]
        if present:
            paired[t] = fmean(b for b, _ in present), fmean(c for _, c in present)
    return paired


def hac_reference(base, candidate, horizon, projected, scale):
    pair = paired_calendar(base, candidate)
    n = len(pair)
    if n < 2:
        return n, None, None, None, fmean(b for b, _ in pair.values()) if n else None
    b_mean = fmean(b for b, _ in pair.values())
    c_mean = fmean(c for _, c in pair.values())
    cov = math.fsum((b - b_mean) * (c - c_mean) for b, c in pair.values())
    ss_b = math.fsum((b - b_mean) ** 2 for b, _ in pair.values())
    ss_c = math.fsum((c - c_mean) ** 2 for _, c in pair.values())
    corr = cov / math.sqrt(ss_b * ss_c) if ss_b and ss_c else None
    differences = {t: b - c for t, (b, c) in pair.items()}
    mean_delta = fmean(differences.values())
    centered = {t: value - mean_delta for t, value in differences.items()}
    zero = math.fsum(value ** 2 for value in centered.values())
    lag = min(horizon - 1, len(base) - 1)
    # Enumerate pairs by actual exchange-date positions, retaining missing dates as gaps.
    cross = [
        2 * (1 - (t1 - t0) / (lag + 1)) * centered[t0] * centered[t1]
        for t1 in centered for t0 in centered if 0 < t1 - t0 <= lag
    ]
    omega = math.fsum([zero, *cross]) / n
    n_eff = zero / omega if omega > 0 else None
    if n < 20 or omega <= 0 or (scale == "relative" and b_mean <= 0):
        return n, n_eff, corr, None, b_mean
    normal = NormalDist()
    denom = b_mean if scale == "relative" else 1.0
    bounds = {k: (normal.inv_cdf(1 - .05 / k) + normal.inv_cdf(.80)) * math.sqrt(omega / projected) / denom
              for k in FAMILIES}
    return n, n_eff, corr, bounds, b_mean


def blind_case(base, candidate, horizon, projected, scale, mre=None, *, boundary=None):
    n, n_eff, corr, bounds, mean = hac_reference(base, candidate, horizon, projected, scale)
    if boundary == "b8":
        mre = 1.01 * bounds[8]
    elif boundary == "b4":
        mre = fmean((bounds[4], bounds[8]))
    elif boundary == "b2":
        mre = fmean((bounds[2], bounds[4]))
    elif boundary == "under":
        mre = .99 * bounds[2]
    if bounds is not None:
        verdict = next((f"POWERED_B{k}" for k in (8, 4, 2) if bounds[k] <= mre), "UNDERPOWERED")
        reason = None
    else:
        verdict = "NOT_EVALUABLE"
        reason = ("INSUFFICIENT_PAIRED_DATES" if n < 20 else "NONPOSITIVE_HAC_VARIANCE" if n_eff is None
                  else "NONPOSITIVE_BASELINE_LOSS")
    prefix = "mde_rel" if scale == "relative" else "mde_nats"
    values = {f"{prefix}_bonf{k}": bounds[k] if bounds else None for k in FAMILIES}
    if scale == "relative":
        values.update({f"mde_abs_bonf{k}": None for k in FAMILIES})
    return {
        "base": base, "candidate": candidate, "horizon": horizon, "projected": projected, "scale": scale, "mre": mre,
        "expected": {
            **values, "n_pilot_dates": n, "n_eff": n_eff, "corr_losses": corr,
            "verdict": verdict, "reason_code": reason, "mean_L_base": None, "gamma_0": None, "omega": None,
        },
    }


def cone_reference(y, qs, v, e):
    pinball = [a * (y - x) if y >= x else (1 - a) * (x - y)
               for x, a in zip(qs, QUANTILES, strict=True) if x is not None]
    def winkler(lo, hi, a):
        if lo is None or hi is None:
            return None
        breach = lo - y if y < lo else y - hi if y > hi else 0.0
        return (hi - lo) + breach * (2 / a)
    def fz0(var, es, alpha):
        if var is None or es is None or not es <= var < 0:
            return None
        penalty = (var - y) / (-es * alpha) if y <= var else 0
        return math.log(-es) + var / es - 1 + penalty
    return (fmean(pinball) if len(pinball) == 7 else None, winkler(qs[1], qs[5], .2),
            winkler(qs[0], qs[6], .1), fz0(v[0], e[0], .05), fz0(v[1], e[1], .1))


def _reflected(barrier, sigma):
    return math.erfc(barrier / (sigma * math.sqrt(2)))


def _bgk_gbm(barrier, sigma, steps, upward):
    normal = NormalDist()
    distance = barrier + BETA * sigma / math.sqrt(steps)
    mu = (-.5 if upward else .5) * sigma ** 2
    return normal.cdf((mu - distance) / sigma) + math.exp(2 * mu * distance / sigma ** 2) * normal.cdf(
        (-mu - distance) / sigma,
    )


def barrier_fixture():
    highs = [[.04, .09], [.16, .22], [.07, .32], [.30, .04], [.12, .18], [.09, None], [.3, .08]]
    lows = [[-.12, -.20], [-.39, -.15], [-.21, -.04], [-.01, -.18], [-.10, -.16], [-.32, None], [-.12, -.04]]
    sig_base = [[.10, .14], [.07, .19], [.10, .08], [.14, .18], [.17, .19], [.15, .09], [.12, .11]]
    sig_cand = [[.17, .08], [.19, .12], [.11, .15], [.09, .11], [.08, .23], [.35, .11], [.14, .17]]
    ends = [[1, 1], [3, 2], [4, 5], [5, 4], [6, 6], [-1, -1], [-1, -1]]
    steps = [2, 5, 42, 120, 156, 354, 390]
    minimum = 3
    result = {}
    for name in ("barrier", "events", "wrong_events", "candidate_probability", "baseline_probability",
                 "fhs_probability", "candidate_brier", "candidate_logloss", "baseline_brier", "baseline_logloss"):
        result[name] = [[] for _ in highs]
    for t, (high, low, baserow, candrow) in enumerate(zip(highs, lows, sig_base, sig_cand, strict=True)):
        resolved = [(highs[s][j] / sig_cand[s][j], -lows[s][j] / sig_cand[s][j])
                    for s in range(len(highs)) for j in range(2)
                    if 0 <= ends[s][j] < t and highs[s][j] is not None and lows[s][j] is not None]
        for x, y, b, c in zip(high, low, baserow, candrow, strict=True):
            physical = [k * b for k in KS]
            events = ([None] * 8 if x is None or y is None else
                      [int(x >= value) for value in physical] + [int(y <= -value) for value in physical])
            wrong = ([None] * 8 if x is None or y is None else
                     [int(x >= k * c) for k in KS] + [int(y <= -k * c) for k in KS])
            candidate = [_bgk_gbm(barrier, c, steps[t], side) for side in (True, False) for barrier in physical]
            baseline = [_reflected(barrier, b) for barrier in physical] * 2
            fhs = ([(sum(row[side] >= barrier / c for row in resolved) + .5) / (len(resolved) + 1)
                    for side in range(2) for barrier in physical] if len(resolved) >= minimum else [None] * 8)
            result["barrier"][t].append(physical)
            result["events"][t].append(events)
            result["wrong_events"][t].append(wrong)
            result["candidate_probability"][t].append(candidate)
            result["baseline_probability"][t].append(baseline)
            result["fhs_probability"][t].append(fhs)
            for label, probs in (("candidate", candidate), ("baseline", baseline)):
                brier = [((y - p) ** 2) for y, p in zip(events, probs, strict=True) if y is not None]
                logloss = [(-math.log(p) if y else -math.log1p(-p))
                           for y, p in zip(events, probs, strict=True) if y is not None]
                result[f"{label}_brier"][t].append(fmean(brier) if len(brier) == 8 else None)
                result[f"{label}_logloss"][t].append(fmean(logloss) if len(logloss) == 8 else None)
    return {"high": highs, "low": lows, "sigma_base": sig_base, "sigma_cand": sig_cand, "ends": ends,
            "steps": steps, "min_history": minimum, "expected": result}


def fixture():
    base, cand = [], []
    for t in range(31):
        center = 1.5 + (t % 7) * .17
        b = [center, center / 2, center * 1.8]
        c = [scale * value for scale, value in zip((.91, 1.1, .97), b, strict=True)]
        if t % 3 == 0:
            c[1] = None
        if t % 6 == 1:
            b[2] = None
        if t in (3, 12, 19, 23):
            c = [None] * 3
        base.append(b)
        cand.append(c)
    log_base = [[None if v is None else v - 4 for v in row] for row in base]
    log_cand = [[None if v is None else v - 4 for v in row] for row in cand]
    cases = [blind_case(b, c, h, 250 + h, scale, boundary=boundary)
             for h in (2, 5) for b, c, scale in ((base, cand, "relative"), (log_base, log_cand, "nats"))
             for boundary in ("b8", "b4", "b2", "under")]
    cases.extend((
        blind_case(base[:15], cand[:15], 2, 250, "relative", .02),
        blind_case(base, base, 5, 250, "relative", .02),
        blind_case(log_base, log_cand, 2, 250, "relative", .02),
        blind_case([[None]] * 25, [[None]] * 25, 5, 250, "nats", .03),
    ))
    cone_rows = [
        (-.30, [-.20, -.15, -.10, 0., .10, .15, .20], [-.20, -.15], [-.4, -.28]),
        (.10, [-.11, -.08, None, .02, .06, .09, .12], [-.11, -.08], [-.08, -.10]),
        (.35, [-.24, -.19, -.12, -.01, .12, .19, .24], [0., -.19], [-.10, -.20]),
        (.014, [-.24, -.19, -.12, -.01, .12, None, .24], [-.24, -.19], [-.26, None]),
    ]
    cones = [{"y": y, "qs": q, "var": v, "es": e, "expected": cone_reference(y, q, v, e)}
             for y, q, v, e in cone_rows]
    return {"hac": cases, "cones": cones, "touch": barrier_fixture()}


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_fhs_bgk_power_gate_reference.json"
    path.write_text(json.dumps(fixture(), sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n",
                    encoding="utf-8", newline="\n")
    print(f"Generated {path.name}")
