#!/usr/bin/env python3
"""Independent P5c scalar oracle. JSON null represents an unavailable value."""

import json
import math
from itertools import product
from pathlib import Path
from statistics import NormalDist, fmean


def gate_reference(leg, fhs, gauss, shape, fhs_guards, gauss_guards):
    def accepts(rows, guards, shapes):
        for (gain, rw, holm, spa, strict, p_mcs, in_mcs), shape_ok in zip(rows, shapes, strict=True):
            if (None in (gain, rw, holm, spa, strict, p_mcs) or gain < .02 or max(rw, holm, spa) > .05
                    or strict <= 0 or p_mcs < .1 or not in_mcs or not shape_ok):
                return False
        return len(guards) == 4 and all(m for m, _ in guards) and sum(w for _, w in guards) >= 2

    def pass_rows(rows, checks):
        return [None if None in row else bool(row[0] >= .02 and max(row[1:4]) <= .05
                and row[4] > 0 and row[5] >= .10 and row[6] and extra)
                for row, extra in zip(rows, checks, strict=True)]

    shape_ok = [gain is not None and p is not None and gain > 0 and p <= .05 for gain, p in shape]
    if leg == "cones":
        if accepts(fhs, fhs_guards, shape_ok):
            return "PROMOTE_CONES_FHS"
        if accepts(gauss, gauss_guards, [True, True]):
            return "PROMOTE_CONES_GAUSS_FALLBACK"
        passes = pass_rows(fhs, [True, True]) + pass_rows(gauss, [True, True])
        return "MIXED_CONES" if any(passes) else "REJECT_CONES"
    checks = shape_ok if leg == "fhs_intrabar" else [True, True]
    suffix = "FHS_TOUCH_INTRABAR" if leg == "fhs_intrabar" else "BGK_EOD"
    if accepts(fhs, fhs_guards, checks):
        return "PROMOTE_" + suffix
    passes = pass_rows(fhs, checks)
    if leg == "fhs_intrabar":
        passes = [None if None in contrast else p for p, contrast in zip(passes, shape, strict=True)]
    return ("REJECT_" if passes == [False, False] else "MIXED_") + suffix


def buffered(forecasts, actual, buffer, cost):
    gross, turnover, weights, net = [], [], [], []
    weight = 0.
    for variance, following in zip(forecasts, actual, strict=True):
        target = min(2., .1 / math.sqrt(252 * variance)) if variance is not None and variance > 0 else 0.
        chosen = (weight if target and weight and abs(target - weight) <= buffer * weight else target)
        value = 0. if chosen == 0 else None if following is None else chosen * math.expm1(following)
        charge = abs(chosen - weight)
        weights.append(chosen)
        turnover.append(charge)
        gross.append(value)
        net.append(None if value is None else value - cost * .0001 * charge)
        weight = chosen
    return {"weight": weights, "turnover": turnover, "net": net}


def swap(f, y, strike, regime, rule, cost, wham):
    if strike is None or strike <= 0:
        return None, None
    k = (strike / math.sqrt(365)) * math.sqrt(252) if wham else strike
    direction = None if f is None or f <= 0 else (1 if 252*f > k*k else -1 if 252*f < k*k else 0)
    if rule == "UNCONDITIONAL_SHORT":
        position = -1
    elif direction is None:
        position = None
    elif rule == "FORECAST_SIGNED":
        position = direction
    else:
        position = -int(direction < 0 and regime != "STRESS_INVERTED")
    if position is None or y is None or y < 0:
        return position, None
    return position, position * (252*y - k**2) / (2*k) - abs(position)*cost


def hac(xs, lag):
    mean = fmean(xs)
    centered = [v - mean for v in xs]
    size = len(xs)
    lag = min(lag, size-1)
    cov = [math.fsum(centered[i]*centered[i-j] for i in range(j, size))/size for j in range(lag+1)]
    return cov[0] + math.fsum(2*(1-j/(lag+1))*cov[j] for j in range(1,lag+1))


def calibration(xs, horizon):
    omega = hac(xs, horizon-1)
    sigma = math.sqrt(omega)
    t = fmean(xs)*math.sqrt(len(xs))/sigma
    normal = NormalDist()
    runs = [0., 0.]
    peak = [0., 0.]
    first = None
    for i, value in enumerate(xs):
        for j, sign in enumerate((1., -1.)):
            runs[j] = max(0., runs[j]+sign*value/sigma-.5)
            peak[j] = max(peak[j], runs[j])
        if first is None and max(runs) > 5:
            first = i
    return {"mean": fmean(xs), "sigma_hac": sigma, "t_stat": t, "p_underestimate": normal.cdf(t),
            "p_two_sided": 2*normal.cdf(-abs(t)), "first_alarm_index": first,
            "max_pos_cusum": peak[0], "max_neg_cusum": peak[1]}


def fixture():
    win = (.02, .05, .05, .05, .001, .10, True)
    fail = (.019, .05, .05, .05, .001, .10, True)
    guards = [(True, True)]*2+[(True, False)]*2
    comparisons = [(1e-6, .05)]*2
    verdicts = []
    for leg in ("cones", "bgk_eod", "fhs_intrabar"):
        cases = [
            ([win]*2, [win]*2, comparisons, guards, guards),
            ([fail]*2, [win]*2, comparisons, guards, guards),
            ([fail]*2, [fail]*2, comparisons, guards, guards),
            ([fail, win], [fail]*2, comparisons, guards, guards),
            ([win]*2, [fail]*2, comparisons, [(True, True)]*3+[(False, False)], guards),
            ([win]*2, [fail]*2, comparisons, [(True, True)]+[(True, False)]*3, guards),
            ([(None, *win[1:]), fail], [fail]*2, comparisons, guards, guards),
        ]
        for col, value in enumerate(win[:-1]):
            for side in (-math.inf, math.inf):
                row = list(win)
                row[col] = math.nextafter(0. if col == 4 else value, side)
                cases.append(([row, win], [fail]*2, comparisons, guards, guards))
        for contrast in ((0., .05), (math.nextafter(0., math.inf), .05),
                         (.001, math.nextafter(.05, math.inf)), (None, .05)):
            cases.append(([win]*2, [fail]*2, [contrast, comparisons[1]], guards, guards))
        for args in cases:
            verdicts.append({"leg": leg, "args": args, "expected": gate_reference(leg, *args)})
    f = [.0001, .00011, .00014, None, .0001, .0015, .00000001, 0., .0002]
    r = [.01, -.01, None, None, .0, .04, -.03, None, .02]
    buffers = [{"forecast": f, "actual": r, "delta": d, "cost": c, "expected": buffered(f,r,d,c)}
               for d, c in product((0., .12, .15), (4., 2.))]
    swaps = []
    for rule, cost, wham in product(("VRP_SHORT_GATED", "FORECAST_SIGNED", "UNCONDITIONAL_SHORT"),
                                    (0.,.01,.02,.04,.08), (True, False)):
        for f, y, k, regime in ((.0001,.0004,.3,"NEUTRAL_VRP"),(.001,.0001,.2,"STRESS_INVERTED"),
                                (.0001,.0002,.2,"STRESS_INVERTED"),(.001,None,.25,"UNAVAILABLE"),(.0001,.0002,.25,"UNAVAILABLE"),
                                (None,.0001,.2,"NEUTRAL_VRP"),(.0002,.0002,None,"NEUTRAL_VRP")):
            swaps.append({"args": (f,y,k,regime,rule,cost,wham), "expected": swap(f,y,k,regime,rule,cost,wham)})
    values = [-1., -.3, -.8, .1, -.5, -.1, -.2, .4, .1, -.3]
    cals = [{"values": [sign*x for x in values], "horizon": h,
             "expected": calibration([sign*x for x in values],h)} for sign,h in product((-1,1),(2,5))]
    return {"verdicts": verdicts, "buffer": buffers, "swap": swaps, "calibration": cals}


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_fhs_bgk_oos_reference.json"
    path.write_text(json.dumps(fixture(), sort_keys=True, separators=(",", ":"), allow_nan=False)+"\n",
                    encoding="utf-8", newline="\n")
    print(f"Generated {path.name}")
