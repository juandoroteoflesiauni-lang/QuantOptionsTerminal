#!/usr/bin/env python3
"""Independent scalar reference for P5d-a. JSON null denotes missing."""

from itertools import accumulate
import json
import math
from pathlib import Path


LIMIT = 1e6
Q = (.05, .10, .25, .50, .75, .90, .95)
A = (.05, .10)


def clean(x, positive=False):
    if x is None or not math.isfinite(x) or abs(x) > LIMIT or (positive and x <= 0.):
        return None
    return x


def earnings(iv, ex):
    iv, ex = clean(iv, True), clean(ex, True)
    if iv is None or ex is None:
        return None
    return math.asinh(max(0., math.log(iv / ex) * 2))


def empirical_atoms(values, masses, quantiles, alphas):
    combined = {}
    for x, mass in zip(values, masses, strict=True):
        combined.setdefault(x, []).append(mass)
    support = [(x, math.fsum(combined[x])) for x in sorted(combined)]
    total = math.fsum(weight for _, weight in support)
    cumulative = [min(raw / total, 1.) for raw in accumulate(weight for _, weight in support)]
    cumulative[-1] = 1.

    def crossing(probability):
        return next(i for i, mass in enumerate(cumulative) if mass >= probability)

    def quantile(probability):
        return support[crossing(probability)][0]

    def es(alpha):
        i = crossing(alpha)
        threshold = support[i][0]
        previous = math.fsum(weight for _, weight in support[:i]) / total
        active = [(value, weight / total) for value, weight in support[:i] if weight / total > 0.]
        remainder = max(0., alpha - previous)
        if remainder > 0.:
            active.append((threshold, remainder))
        scale = max((abs(value) for value, _ in active), default=0.)
        if not scale:
            return 0.
        integral = math.fsum((mass / alpha) * (value / scale) for value, mass in active)
        return min(threshold, integral * scale)

    return [quantile(q) for q in quantiles], [quantile(q) for q in alphas], [es(q) for q in alphas]


def weights_of(times, origin, halflife):
    if halflife == "inf":
        return [1.] * len(times)
    return [math.exp(-math.log(2.) * (origin - 1 - end) / halflife) for end in times]


def kish(weights):
    if not weights:
        return 0.
    return math.fsum(weights) ** 2 / math.fsum(w*w for w in weights)


def panels(log_returns, high, low, sigmas, ends, barriers, halflife, minimum, min_neff):
    n, cols = len(sigmas), len(sigmas[0])
    levels = len(barriers[0][0])
    result = {key: [] for key in ("quantiles", "var_left", "es_left", "var_right_reflected",
                                  "es_right_reflected", "history_count", "effective_history", "touch")}
    for t in range(n):
        innovations, extrema = [], []
        for origin in range(n):
            for j in range(cols):
                sigma = sigmas[origin][j]
                end = ends[origin][j]
                if sigma is None or sigma <= 0 or end is None or not 0 <= end < t:
                    continue
                r, u, d = log_returns[origin][j], high[origin][j], low[origin][j]
                if r is not None:
                    innovations.append((end, r / sigma))
                if u is not None and d is not None:
                    extrema.append((end, u / sigma, -d / sigma))
        w = weights_of([r[0] for r in innovations], t, halflife)
        w_extrema = weights_of([r[0] for r in extrema], t, halflife)
        n_eff, n_eff_extrema = kish(w), kish(w_extrema)
        standardized = None
        if len(w) >= minimum and n_eff >= min_neff:
            z = [r[1] for r in innovations]
            q, v, e = empirical_atoms(z, w, Q, A)
            _, rv, re = empirical_atoms([-x for x in z], w, Q, A)
            standardized = (q, v, e, rv, re)
        this = {key: [] for key in result}
        for j, sigma in enumerate(sigmas[t]):
            good = sigma is not None and sigma > 0.
            for i, key in enumerate(tuple(result)[:5]):
                this[key].append([value * sigma for value in standardized[i]] if good and standardized
                                 else [None] * (len(Q) if i == 0 else len(A)))
            this["history_count"].append(len(w))
            this["effective_history"].append(n_eff)
            touch = []
            for side in (1, 2):
                for b in barriers[t][j]:
                    if not good or b is None or b <= 0 or len(w_extrema) < minimum or n_eff_extrema < min_neff:
                        touch.append(None)
                    else:
                        hit = math.fsum(weight for row, weight in zip(extrema, w_extrema, strict=True)
                                        if row[side] >= b / sigma)
                        mass = hit / math.fsum(w_extrema)
                        touch.append((mass*n_eff_extrema + .5)/(n_eff_extrema + 1))
            assert len(touch) == 2 * levels
            this["touch"].append(touch)
        for name in result:
            result[name].append(this[name])
    return result


def fixture():
    raw = [3.4028234663852886e40, -3.40e36, 0., -LIMIT, LIMIT, math.nextafter(LIMIT, math.inf),
           1e-200, -3., None]
    # These synthetic IV pairs exercise the feature magnitudes of the CERN and SPLK spikes.
    iv = [.01*math.exp(math.sinh(2.66)/2), .001*math.exp(math.sinh(4.24)/2), 0., .1, .2, 3.402823466e40, .3]
    ex = [.01, .001, .25, .2, .2, .1, None]
    simple = []
    for values, weights, qs, alphas in [
        ([-3., -1., 2., 3.], [1., 1., 1., 1.], (.25, .5, .75), (.375, .5)),
        ([-2., -2., 1., 4.], [1., 2., 3., 2.], (.125, .375, .875), (.25, .625)),
        ([-1.7e308, -1.6e308, 1e308, 1.7e308], [4., 2., 2., 1.], (.1, .8), (.5, .75)),
    ]:
        simple.append({"values": values, "weights": weights, "quantiles": qs, "alphas": alphas,
                       "expected": empirical_atoms(values, weights, qs, alphas)})
    returns = [[-.35, .25], [-.1, .2], [.11, .3], [None, -.14], [-.8, .02],
               [-.29,.32], [.24,-.26], [.46,.04], [.03,-.11], [-.1,.07]]
    high = [[x+.15, y+.24] if x is not None else [None, y+.24] for x, y in returns]
    low = [[x-.32 if x is not None else -.5, y-.23] for x, y in returns]
    sigmas = [[.4,.41],[.11,.14],[.24,.2],[.5,.15],[.33,.07],[0,.14],
              [.41,None],[.31,.21],[.24,.2],[.15,.17]]
    ends = [[1,1],[2,3],[3,3],[5,4],[6,5],[7,7],[8,9],[9,9],[-1,-1],[-1,-1]]
    barriers = [[[.01, .1, .2, .7], [.07, .2, .4, .6]] for _ in ends]
    barriers[6][0][1] = 0.
    barriers[7][1][2] = None
    args = [returns, high, low, sigmas, ends, barriers]
    cases = [{"halflife": h, "min_history": minimum, "min_neff": n_eff,
              "expected": panels(*args, h, minimum, n_eff)}
             for h, minimum, n_eff in ((126., 3, 3.), (2., 3, 4.), ("inf", 3, 3.))]
    small_tails = [
        {"values": x, "weights": w, "alpha": alpha, "expected_es": empirical_atoms(x, w, (.5,), (alpha,))[2][0]}
        for x, w, alpha in (
            ([-1e-199, 0.], [1e-199, 1.], 2e-199),
            ([-1e-160, 0.], [1e-160, 1.], 2e-160),
            ([-1e308, 1e-200], [1e-320, 1e20], .5),
        )
    ]
    return {"small_tails": small_tails, "sanitizer": {"raw": raw, "summary": [clean(x) for x in raw],
                          "positive_iv": [clean(x, True) for x in raw]},
            "earnings": {"iv": iv, "ex": ex, "expected": [earnings(a,b) for a,b in zip(iv,ex,strict=True)]},
            "steps": simple, "panels": {"args": args, "cases": cases}}


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_fhs_bgk_refined_pilot_reference.json"
    path.write_text(json.dumps(fixture(), sort_keys=True, separators=(",", ":"), allow_nan=False)+"\n",
                    encoding="utf-8", newline="\n")
    print(f"Generated {path.name}")
