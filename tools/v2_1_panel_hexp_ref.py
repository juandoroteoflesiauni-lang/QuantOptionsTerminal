#!/usr/bin/env python3
"""Independent P4a reference based on explicit sums, normal equations and Bartlett windows."""

from datetime import date, timedelta
import json
import math
from pathlib import Path
from statistics import NormalDist


OUT = Path(__file__).resolve().parents[1] / "fixtures/v2_1_panel_hexp_reference.json"


def window_inputs():
    dates = []
    day = date(2021, 4, 1)
    holidays = {date(2021, 4, 2), date(2021, 5, 31), date(2021, 7, 5)}
    while len(dates) < 96:
        if day.weekday() < 5 and day not in holidays:
            dates.append(day.isoformat())
        day += timedelta(days=1)
    pos, neg, overnight, intraday, total, leverage = [], [], [], [], [], []
    for i in range(len(dates)):
        missing = i in {4, 7, 10, 15, 26, 49, 61} or 34 <= i <= 46
        p = 0.0 if i in (29, 51, 73) else (i % 9 + 2) / 17000
        q = (i % 7 + 1) / 23000
        o = 0.0 if i % 6 == 0 or i == 29 else (i % 5 + 1) / 31000
        if i in (52, 77):
            p = q = o = 0.0
        pos.append(None if missing else p)
        neg.append(None if missing else q)
        overnight.append(None if missing else o)
        intraday.append(None if missing else p + q)
        total.append(None if missing else p + q + o)
        leverage.append([None, None] if missing else [-i / 193, -((i * i) % 29) / 71])
    return dict(dates=dates, pos=pos, neg=neg, overnight=overnight, intraday=intraday, total=total,
                leverage=leverage)


def smooth(history):
    """Compute each value from all available lags using independent explicit weights."""
    min_weight = 0.75 * math.fsum((21 / 22) ** age for age in range(22))
    result = []
    for t, current in enumerate(history):
        known = [(t - i, value) for i, value in enumerate(history[:t + 1]) if value is not None]
        ready = current is not None and len(known) >= 22
        ready = ready and math.fsum((21 / 22) ** age for age, _ in known) >= min_weight
        if ready:
            estimates = [current]
            for tau in (5, 22):
                weights = [(1 - 1 / tau) ** age for age, _ in known]
                estimates.append(math.fsum(weight * value for weight, (_, value) in zip(weights, known))
                                 / math.fsum(weights))
            result.append(estimates)
        else:
            result.append([None] * 3)
    return result


def bounded_features(inputs):
    def estimates(names):
        joint_rows = list(zip(*(inputs[name] for name in names)))
        common = [row if all(x is not None for x in row) else (None,) * len(names) for row in joint_rows]
        return [smooth(list(history)) for history in zip(*common)]

    pos, neg, rv = estimates(("pos", "neg", "intraday"))
    on, total_on = estimates(("overnight", "total"))
    features = []
    for i, totals in enumerate(smooth(inputs["total"])):
        logs = [math.log(value) if value is not None and value > 0 else None for value in totals]
        asym, fraction = [], []
        for k in (0, 1):
            p, n, v = pos[i][k], neg[i][k], rv[i][k]
            asym.append((n - p) / v if p is not None and n is not None and v is not None and v > 0 else None)
            o, t = on[i][k], total_on[i][k]
            fraction.append(o / t if o is not None and t is not None and t > 0 else None)
        features.append([*logs, *asym, *fraction, *inputs["leverage"][i]])
    return features


def mismatched_support_case():
    # Dyadic constants make exact comparisons of weighted and recursive results possible.
    n = 32
    inputs = dict(total=[1.0] * n, overnight=[0.25] * n, intraday=[0.5] * n, pos=[0.0] * n,
                  neg=[0.5] * n, leverage=[[0.0, -0.5] for _ in range(n)])
    inputs["total"][26], inputs["overnight"][26] = None, 0.0
    inputs["intraday"][24], inputs["pos"][24], inputs["neg"][24] = None, 0.5, 0.0
    inputs["pos"][28], inputs["neg"][28] = None, 1.0
    inputs["overnight"][29], inputs["total"][29] = None, 2.0
    return dict(inputs=inputs, expected=bounded_features(inputs))


def solve_normal_equations(design, target):
    """OLS by pivoted elimination of the normal equations, independent of SVD."""
    columns = list(zip(*design))
    matrix = [[math.fsum(a * b for a, b in zip(col, other)) for other in columns]
              + [math.fsum(a * b for a, b in zip(col, target))] for col in columns]
    for k in range(len(matrix)):
        pivot = max(range(k, len(matrix)), key=lambda i: abs(matrix[i][k]))
        matrix[k], matrix[pivot] = matrix[pivot], matrix[k]
        lead = matrix[k][k]
        matrix[k] = [value / lead for value in matrix[k]]
        for i, row in enumerate(matrix):
            if i != k:
                matrix[i] = [value - row[k] * ref for value, ref in zip(row, matrix[k])]
    return [row[-1] for row in matrix]


def pool_case(inputs):
    histories = [inputs["total"], [None if value is None else 9 * value for value in inputs["total"]]]
    training_dates = [day < "2021-07-19" for day in inputs["dates"]]
    levels = []
    raw_design, raw_target, purged, eval_x = [], [], [], []
    expected_x, expected_y, eval_design = [], [], []
    for symbol, history in enumerate(histories):
        logs = [math.log(value) for value, before in zip(history, training_dates)
                if before and value is not None and value > 0]
        level = math.fsum(logs) / len(logs)
        levels.append(level)
        x = [[level + (i % 7 - 2) / 3, level + ((2 * i + symbol) % 9 - 4) / 6,
              level + ((i * i + symbol) % 11 - 5) / 8] for i in range(16)]
        y = [math.exp(level + 0.09 * i - 0.17 * (i % 3)) for i in range(16)]
        mask = [i % 5 != 0 for i in range(16)]
        ev = [[level + a, level + b, level + c] for a, b, c in [(-0.3, 0.1, 0.7), (0.8, -0.2, 0.3)]]
        normal_x = [[value - level for value in row] for row, keep in zip(x, mask) if keep]
        normal_y = [value / math.exp(level) for value, keep in zip(y, mask) if keep]
        raw_design.append(x)
        raw_target.append(y)
        purged.append(mask)
        eval_x.append(ev)
        expected_x.append(normal_x)
        expected_y.append(normal_y)
        eval_design.append([[1.0, *(value - level for value in row)] for row in ev])
    design = [[1.0, *row] for rows in expected_x for row in rows]
    target = [math.log(y) for rows in expected_y for y in rows]
    coefficients = solve_normal_equations(design, target)
    fitted = [math.fsum(a * b for a, b in zip(coefficients, row)) for row in design]
    smear = math.fsum(math.exp(actual - predicted) for actual, predicted in zip(target, fitted)) / len(target)
    predictions = [[math.exp(level + math.fsum(a * b for a, b in zip(coefficients, row))) * smear
                    for row in rows] for level, rows in zip(levels, eval_design)]
    return dict(histories=histories, levels=levels, raw_design=raw_design, raw_target=raw_target, purged=purged,
                expected_x=expected_x, expected_y=expected_y, eval_x=eval_x, predictions=predictions)


def hac_case(lag):
    base = [0.20, 0.52, None, 0.33, 0.41, None, 0.49, 0.33, 0.37, 0.22]
    candidate = [0.16, 0.44, 0.25, 0.15, 0.36, None, 0.54, 0.26, None, 0.39]
    projected = 1070
    observed = [b - c for b, c in zip(base, candidate) if b is not None and c is not None]
    average = math.fsum(observed) / len(observed)
    padded = [b - c - average if b is not None and c is not None else 0.0 for b, c in zip(base, candidate)]
    gamma0 = math.fsum(score ** 2 for score in padded) / len(observed)
    # The Bartlett quadratic form is the sum of squared moving-window scores.
    width = lag + 1
    padded_for_windows = [0.0] * lag + padded + [0.0] * lag
    omega = math.fsum(math.fsum(padded_for_windows[i:i + width]) ** 2
                      for i in range(len(padded) + lag)) / (width * len(observed))
    avg_base = math.fsum(b for b, c in zip(base, candidate) if b is not None and c is not None) / len(observed)
    normal = NormalDist()
    expected = dict(gamma_0=gamma0, omega=omega, n_eff=projected * gamma0 / omega)
    for label, multiplicity in (("nom", 1), ("bonf2", 2), ("bonf4", 4), ("bonf8", 8)):
        z = normal.inv_cdf(1 - 0.05 / multiplicity) + normal.inv_cdf(0.80)
        expected["mde_abs_" + label] = z * math.sqrt(omega / projected)
        expected["mde_rel_" + label] = expected["mde_abs_" + label] / avg_base
    return dict(base=base, candidate=candidate, projected=projected, lag=lag, expected=expected)


def main():
    inputs = window_inputs()
    smoothed = {name: smooth(inputs[name]) for name in ("total", "intraday", "pos", "neg", "overnight")}
    fixture = {
        "inputs": inputs, "smooth": smoothed, "hexp_c": bounded_features(inputs),
        "joint_support": mismatched_support_case(),
        "pool": pool_case(inputs), "hac": [hac_case(lag) for lag in (0, 1, 2, 4)],
    }
    OUT.write_text(json.dumps(fixture, indent=2, sort_keys=True, allow_nan=False) + "\n",
                   encoding="utf-8", newline="\n")
    print(f"wrote {OUT.relative_to(OUT.parents[1]).as_posix()}")


if __name__ == "__main__":
    main()
