#!/usr/bin/env python3
"""Independent standard-library reference for v2-2 P5a."""

from __future__ import annotations

import json
import math
from pathlib import Path
from statistics import NormalDist


QS = (.05, .10, .25, .50, .75, .90, .95)
ALPHAS = (.05, .10)
KS = (.5, 1., 1.5, 2.)
BETA = .5825971579390107


def type7(sample, probability):
    ordered = sorted(sample)
    position = (len(ordered) - 1) * probability
    lower = math.floor(position)
    upper = math.ceil(position)
    weight = position - lower
    return ordered[lower] + weight * (ordered[upper] - ordered[lower])


def standardize(value, sigma):
    if value is None or sigma is None or sigma <= 0:
        return None
    return value / sigma


def tail_moments(sample, alpha):
    threshold = type7(sample, alpha)
    tail = [x for x in sample if x <= threshold]
    return threshold, math.fsum(tail) / len(tail)


def history_reference(returns, high, low, sigma, ends, mode, minimum):
    result = {key: [] for key in (
        "quantiles", "var_left", "es_left", "var_right_reflected", "es_right_reflected",
        "history_count", "p_up", "p_down", "touch_history_count",
    )}
    indices = range(len(sigma[0]))
    for t, vols in enumerate(sigma):
        row = {key: [] for key in result}
        for j, vol in enumerate(vols):
            values, upper, lower = [], [], []
            columns = indices if mode == "pool" else (j,)
            for s, row_sigma in enumerate(sigma):
                for k in columns:
                    end = ends[s][k]
                    if end is None or not 0 <= end < t:
                        continue
                    residual = standardize(returns[s][k], row_sigma[k])
                    if residual is not None:
                        values.append(residual)
                    u = standardize(high[s][k], row_sigma[k])
                    l = standardize(low[s][k], row_sigma[k])
                    if u is not None and l is not None:
                        upper.append(u)
                        lower.append(-l)
            row["history_count"].append(0 if mode == "gaussian" else len(values))
            row["touch_history_count"].append(len(upper))
            vol_ok = vol is not None and vol > 0
            if vol_ok and mode == "gaussian":
                normal = NormalDist()
                q = [vol * normal.inv_cdf(p) for p in QS]
                v = [vol * normal.inv_cdf(a) for a in ALPHAS]
                e = [-vol * normal.pdf(normal.inv_cdf(a)) / a for a in ALPHAS]
                left_v, left_e, right_v, right_e = v, e, v, e
            elif vol_ok and len(values) >= minimum:
                q = [vol * type7(values, p) for p in QS]
                left = [tail_moments(values, a) for a in ALPHAS]
                right = [tail_moments([-x for x in values], a) for a in ALPHAS]
                left_v = [vol * va for va, _ in left]
                left_e = [vol * es for _, es in left]
                right_v = [vol * va for va, _ in right]
                right_e = [vol * es for _, es in right]
            else:
                q = [None] * len(QS)
                left_v, left_e, right_v, right_e = [[None] * len(ALPHAS) for _ in range(4)]
            for key, value in zip(
                ("quantiles", "var_left", "es_left", "var_right_reflected", "es_right_reflected"),
                (q, left_v, left_e, right_v, right_e), strict=True,
            ):
                row[key].append(value)
            for name, extrema in (("p_up", upper), ("p_down", lower)):
                probabilities = [None] * len(KS)
                if vol_ok and len(extrema) >= minimum:
                    probabilities = [
                        (sum(observed >= barrier for observed in extrema) + .5) / (len(extrema) + 1)
                        for barrier in KS
                    ]
                row[name].append(probabilities)
        for key, entries in row.items():
            result[key].append(entries)
    return result


def normal_survival(x):
    return math.erfc(x / math.sqrt(2)) / 2


def log_mills_asymptotic(x):
    """Factor the normal density out of the Gaussian upper-tail expansion."""
    inv2 = 1 / x ** 2
    total = term = 1.0
    for odd in range(1, 100, 2):
        term *= -odd * inv2
        total += term
        if abs(term) < 1e-18:
            break
    return math.log(total) - math.log(x) - .5 * math.log(2 * math.pi)


def first_passage(barrier, sigma, steps, side, drift):
    if barrier is None or sigma is None or barrier <= 0 or sigma <= 0 or steps == "missing":
        return None
    if steps != "continuous" and steps < 1:
        return None
    effective = barrier
    if steps != "continuous":
        effective += BETA * sigma / math.sqrt(steps)
    normalized = effective / sigma
    if drift == "zero":
        return 2 * normal_survival(normalized)
    mu = (sigma ** 2 / 2) * (1 if side == "down" else -1)
    low = (effective - mu) / sigma
    high = (effective + mu) / sigma
    if high > 26:
        log_second = -.5 * low ** 2 + log_mills_asymptotic(high)
    else:
        log_second = (2 * effective * mu / sigma ** 2) + math.log(normal_survival(high))
    return normal_survival(low) + math.exp(log_second)


def scoring(name, numbers):
    if any(value is None for value in numbers):
        return None
    if name == "pinball_loss":
        y, q, a = numbers
        if 0 < a < 1:
            return a * (y - q) if y >= q else (1 - a) * (q - y)
    elif name == "winkler_score":
        y, lo, hi, a = numbers
        if lo <= hi and 0 < a < 1:
            width = hi - lo
            if y > hi:
                return width + (y - hi) * (2 / a)
            if y < lo:
                return width + (lo - y) * (2 / a)
            return width
    elif name in ("fz0_loss", "acerbi_szekely_z2"):
        y, v, e, a = numbers
        if e <= v < 0 and 0 < a < 1:
            if name == "fz0_loss":
                return math.log(-e) + v / e - 1 - ((v - y) / (a * e) if y <= v else 0)
            return 1 - (y / (a * e) if y <= v else 0)
    else:
        y, p = numbers
        if y in (0, 1) and 0 <= p <= 1:
            if name == "brier_score":
                return (p - y) ** 2
            if 0 < p < 1:
                return -math.log(p) if y else -math.log1p(-p)
    return None


def calibration(events, probabilities, bins):
    accepted = [(y, p) for y, p in zip(events, probabilities, strict=True)
                if y in (0, 1) and p is not None and 0 <= p <= 1]
    if not accepted:
        return None
    weighted_errors = []
    for index in range(bins):
        lower = index / bins
        upper = (index + 1) / bins
        bucket = [(y, p) for y, p in accepted if lower <= p and (p < upper or p == upper == 1)]
        if bucket:
            observed = math.fsum(y for y, _ in bucket) / len(bucket)
            predicted = math.fsum(p for _, p in bucket) / len(bucket)
            weighted_errors.append(len(bucket) * abs(observed - predicted))
    return math.fsum(weighted_errors) / len(accepted)


def excursion_reference(dates, scheduled_widths, inputs, admission, horizon):
    expected = {name: [] for name in (
        "log_return", "daily_close_max", "daily_close_min", "close_5m_max", "close_5m_min",
        "hl_5m_max", "hl_5m_min", "valid", "label_end_idx", "expected_5m_steps",
    )}
    for t in range(len(dates)):
        expected["expected_5m_steps"].append(sum(scheduled_widths[t + 1:t + horizon + 1]))
        for field in expected:
            if field != "expected_5m_steps":
                expected[field].append([])
        for rows in inputs.values():
            group = rows[t:t + horizon + 1]
            valid = len(group) == horizon + 1 and all(
                day is not None and day["admitted"] and day["split"] != "UNVERIFIED_SPLIT"
                and (admission != "full_minutes" or day["has_minutes"])
                and (admission != "exclude_early_close" or scheduled_widths[t + k] == 78)
                for k, day in enumerate(group)
            )
            expected["valid"][-1].append(valid)
            expected["label_end_idx"][-1].append(t + horizon if valid else -1)
            excursions = [None] * 7
            if valid:
                base = group[0]["closes"][-1] * group[0]["factor"]
                path = []
                for day in group[1:]:
                    closes = [math.log(p * day["factor"] / base) for p in day["closes"]]
                    high = math.log(day["high"] * day["factor"] / base)
                    low = math.log(day["low"] * day["factor"] / base)
                    path.append((closes[-1], max(closes), min(closes), high, low))
                excursions = [
                    path[-1][0], max(row[0] for row in path), min(row[0] for row in path),
                    max(row[1] for row in path), min(row[2] for row in path),
                    max(row[3] for row in path), min(row[4] for row in path),
                ]
            for key, value in zip(tuple(expected)[:7], excursions, strict=True):
                expected[key][-1].append(value)
    return expected


def fixture():
    dates = ["2021-11-22", "2021-11-23", "2021-11-24", "2021-11-26",
             "2021-11-29", "2021-11-30", "2021-12-01", "2021-12-02"]
    widths = [78, 78, 78, 42, 78, 78, 78, 78, 78, 78, 78, 78, 78]
    paths = {}
    for symbol in ("ALPHA", "GAMMA", "ZETA"):
        days = []
        for i in range(len(dates)):
            if symbol == "GAMMA" and i >= 6:
                days.append(None)
                continue
            level = 100 + (i if symbol != "ZETA" else -i)
            factor = 1 if i < 4 else 2
            closes = [(level + 2) / factor, (level - 1) / factor, level / factor]
            days.append({"factor": factor, "closes": closes, "high": (level + 4) / factor,
                         "low": (level - 3) / factor, "admitted": symbol != "GAMMA" or i != 2,
                         "has_minutes": i != 3,
                         "split": ("UNVERIFIED_SPLIT" if symbol == "ZETA" and i == 5
                                   else "SAFE_VERIFIED" if i == 4 else "NO_SPLIT")})
        paths[symbol] = days
    examples = {"dates": dates, "inputs": paths, "widths": widths}
    examples["expected"] = {
        name: {str(h): excursion_reference(dates, widths, paths, name, h) for h in (2, 5)}
        for name in ("primary", "full_minutes", "exclude_early_close")
    }
    # Ties at the alpha thresholds, late resolutions, mixed warm-up, and missing volatility.
    returns = [[-.2, .1, .1], [.3, -.25, None], [-.2, .42, .2], [0., .2, -.15],
               [-.6, .45, .35], [.2, -.04, -.1], [.16, .15, .02], [.5, -.3, -.4],
               [-.2, None, .8], [1., .41, -.45], [1.3, -.3, 1.2], [.4, 0., .25]]
    sigma = [[.1, .2, .1], [.2, .1, .3], [.1, .2, .15], [.15, 0., .2],
             [.25, .22, .2], [.2, .05, .1], [None, .2, .2], [.4, .15, .25],
             [.22, .2, .35], [.1, .14, -1.], [.2, .15, .2], [.15, .2, .25]]
    ends = [[2, 3, 4], [3, 3, 5], [4, 6, 5], [5, 5, 6], [6, 8, 6], [7, -1, 8],
            [8, 9, 10], [9, None, 10], [10, 11, 12], [11, 12, -1], [12, 13, 14], [-1, -1, -1]]
    high = [[None if x is None else x + .3 for x in row] for row in returns]
    low = [[-.28 if x is None else x - .4 for x in row] for row in returns]
    low[0][1] = None
    history = {"returns": returns, "sigma": sigma, "label_end": ends, "max": high, "min": low, "minimum": 3,
               "expected": {mode: history_reference(returns, high, low, sigma, ends, mode, 3)
                            for mode in ("pool", "symbol", "gaussian")}}
    barrier_inputs = [(3e-5, .01, 2), (.03, .2, 5), (.08, .17, 42), (.01, .4, "continuous"),
                      (3., .2, 390), (8., .1, 1), (500., .01, 156), (500., 1e-6, "continuous"),
                      (.3, 4., "continuous"), (1024., 64., "continuous"), (1., 50., 78),
                      (None, .1, 2), (1., 0., 2), (0., 1., 2), (1., 1., 0), (1., 1., "missing")]
    barriers = [
        {"barrier": b, "sigma": s, "steps": n, "side": side, "drift_mode": drift,
         "expected": first_passage(b, s, n, side, drift)}
        for b, s, n in barrier_inputs for side in ("up", "down") for drift in ("zero", "gbm")
    ]
    risk = [(-.3, -.1, -.2, .1), (-.1, -.1, -.2, .1), (.02, -.1, -.2, .1),
            (-.3, -.1, -.1, .5), (-.3, -.1, 0., .1), (-.3, 0., -.2, .1), (-.3, -.2, -.1, .1),
            (-.3, -.1, .2, .1), (-.3, -.1, -.2, 0.), (-.3, -.1, -.2, 1.), (None, -.1, -.2, .1)]
    events = [(0, 0.), (1, 0.), (0, 1.), (1, 1.), (1, .3), (0, .9), (0, 1e-18), (2, .3),
              (0, -.1), (1, 1.1), (None, .4), (0, None)]
    scores = {
        "pinball_loss": [(1, .4, .9), (-2, -.5, .1), (.3, .3, .5), (-2, -.5, 0), (None, -.5, .1)],
        "winkler_score": [(1, -.2, .8, .2), (-1, -.3, .7, .5), (.1, -.3, .7, .1),
                          (.5, .5, .5, .2), (2, 1, 0, .1), (1, 0, 2, 1), (1, None, 2, .1)],
        "fz0_loss": risk, "acerbi_szekely_z2": risk, "brier_score": events, "binary_log_loss": events,
    }
    bins = [([1, 0, 1, 0, 1, 1, 1, 2, 0, None], [0., .1, .2, .3, .9, 1., .17, .2, -.1, .2], 10),
            ([1, 0], [.1, .4], 1), ([2, None], [.1, .4], 10), ([0, 1], [0., 1.], 10)]
    return {
        "excursions": examples, "history": history, "bgk": barriers,
        "scores": {name: [{"args": args, "expected": scoring(name, args)} for args in inputs]
                   for name, inputs in scores.items()},
        "ece": [{"events": ys, "probabilities": ps, "bins": n, "expected": calibration(ys, ps, n)}
                for ys, ps, n in bins],
    }


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_fhs_bgk_reference.json"
    document = json.dumps(fixture(), sort_keys=True, separators=(",", ":"), allow_nan=False)
    path.write_text(document + "\n", encoding="utf-8", newline="\n")
    print(f"Generated {path.name}")
