"""Generate independent pilot power fixtures with only Python's standard library."""

from __future__ import annotations

import json
import math
from pathlib import Path
from statistics import NormalDist, mean


def gaussian_solve(matrix, rhs):
    rows = [list(row) + [value] for row, value in zip(matrix, rhs)]
    n = len(rows)
    for i in range(n):
        pivot = max(range(i, n), key=lambda k: abs(rows[k][i]))
        rows[i], rows[pivot] = rows[pivot], rows[i]
        divisor = rows[i][i]
        if divisor == 0:
            raise ValueError("Singular reference system")
        rows[i] = [value / divisor for value in rows[i]]
        for j in range(i + 1, n):
            coefficient = rows[j][i]
            rows[j] = [v - coefficient * w for v, w in zip(rows[j], rows[i])]
    betas = [0.0] * n
    for i in reversed(range(n)):
        betas[i] = rows[i][-1] - math.fsum(rows[i][j] * betas[j] for j in range(i + 1, n))
    return betas


def oracle_log_har(train, targets, evaluation):
    # Work in raw regressor units and solve the 4x4 normal equations via pivoting.
    # Centering and rescaling the nonconstant regressors span the same OLS space.
    design = [(1.0, *row) for row in train]
    columns = list(zip(*design))
    logs = [math.log(value) for value in targets]
    products = [[math.fsum(a * b for a, b in zip(x, z)) for z in columns] for x in columns]
    rhs = [math.fsum(a * b for a, b in zip(x, logs)) for x in columns]
    beta = gaussian_solve(products, rhs)

    def prediction(row):
        return math.fsum(a * b for a, b in zip(beta, row))

    smear = mean(math.exp(z - prediction(row)) for row, z in zip(design, logs))
    return [smear * math.exp(prediction((1.0, *row))) for row in evaluation]


def oracle_loss(y, prediction):
    if y is None or prediction is None or y <= 0 or prediction <= 0:
        return None
    return math.fsum((y / prediction, -1.0, math.log(prediction / y)))


def panel_oracle(targets, baseline, candidate):
    base_losses = [[oracle_loss(y, f) for y, f in zip(row, pred)] for row, pred in zip(targets, baseline)]
    candidate_losses = [[oracle_loss(y, f) for y, f in zip(row, pred)] for row, pred in zip(targets, candidate)]
    dates, daily_base, daily_candidate, active = 0, [], [], []
    for base, cand in zip(base_losses, candidate_losses):
        common = [(b, c) for b, c in zip(base, cand) if b is not None and c is not None]
        dates += 1
        if common:
            b, c = zip(*common)
            daily_base.append(mean(b))
            daily_candidate.append(mean(c))
            active.append(len(common))
    return {
        "point_base": base_losses, "point_candidate": candidate_losses, "daily_base": daily_base,
        "daily_candidate": daily_candidate, "active_symbols": active, "n_empty_dates": dates - len(active),
    }


def oracle_hac(base, candidate, lag, projected):
    delta = [b - c for b, c in zip(base, candidate)]
    center = mean(delta)
    residual = [d - center for d in delta]
    gamma = [math.fsum(x * z for x, z in zip(residual, residual[k:])) / len(delta)
             for k in range(lag + 1)]
    omega = gamma[0] + math.fsum(2 * (lag + 1 - k) * gamma[k] / (lag + 1) for k in range(1, lag + 1))
    quantiles = NormalDist()
    factor = math.sqrt(omega / projected)
    absolute = {name: factor * (quantiles.inv_cdf(p) + quantiles.inv_cdf(0.80))
                for name, p in (("nom", 0.95), ("bonf8", 1 - 0.05 / 8))}
    relative = {name: value / mean(base) for name, value in absolute.items()}
    cases = [
        {"mre": 1.1 * relative["bonf8"], "verdict": "POWERED"},
        {"mre": mean(relative.values()), "verdict": "NOMINAL_ONLY"},
        {"mre": 0.9 * relative["nom"], "verdict": "UNDERPOWERED"},
    ]
    return {"lag": lag, "projected": projected, "gamma_0": gamma[0], "omega": omega,
            "n_eff": projected * gamma[0] / omega, "cases": cases,
            **{f"mde_abs_{name}": value for name, value in absolute.items()},
            **{f"mde_rel_{name}": value for name, value in relative.items()}}


def fixture():
    proxy = [0.0001, 0.00032, 0.00021, 0.0005]
    atr_y = [0.00012, 0.00068, 0.00042, 0.00052]
    atr_eval = [0.0001, 0.0, None, 0.0004]
    c_hat = mean(y / x for x, y in zip(proxy, atr_y))
    har_x = [[-10, -8, -7], [-9, -9, -8], [-11, -10, -7], [-7, -8, -9],
             [-10, -11, -8], [-8, -7, -8], [-8, -9, -10], [-11, -7, -7]]
    har_y = [0.00012, 0.00024, 0.00007, 0.0004, 0.00011, 0.00022, 0.00015, 0.00017]
    har_eval = [[-9, -10, -8], [-9, -9, -9], [-12, -7, -7]]
    y = [[2, 1.2, 0.4], [1, 2, 0], [1, 1, None], [2.4, 1, 2], [1.1, 2.5, 1.2],
         [1.6, None, 0.7], [1, 0.3, 1.6], [0.9, 2.0, 1.2]]
    b = [[1.1, 0.9, 1.0], [2.2, 0.4, 0.9], [None, 1, 1.1], [1.6, 0, 3.2],
         [None, 1.5, 3.1], [2.5, 1, 2], [1.2, 0.7, 4.2], [1.5, 1.4, 0.5]]
    c = [[1.4, 1.1, 0.8], [None, 1.9, 1.2], [1.1, None, 2], [1.7, 1.4, 2.1],
         [2.6, 1.9, 1.1], [1.6, 0, 0.9], [0.5, 0.6, 2.0], [2.3, 2.4, 0.95]]
    paired = panel_oracle(y, b, c)
    return {
        "atr14": {"train_x": proxy, "train_y": atr_y, "eval_x": atr_eval, "scale": c_hat,
                  "forecast": [c_hat * x if x is not None and x > 0 else None for x in atr_eval]},
        "log_har_duan": {"train_x": har_x, "train_y": har_y, "eval_x": har_eval,
                         "forecast": oracle_log_har(har_x, har_y, har_eval)},
        "panel": {"target": y, "baseline": b, "candidate": c, **paired},
        "hac": [oracle_hac(paired["daily_base"], paired["daily_candidate"], lag, projected)
                for lag, projected in ((0, 1070), (1, 1070), (4, 1067))],
    }


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_1_power_gate_reference.json"
    path.write_text(json.dumps(fixture(), indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
    print(f"Generated baseline, paired panel and 3 HAC cases in fixtures/{path.name}")
