"""Generate independent standard-library references for the ORATS-VRP pilot gate."""

import json
import math
from pathlib import Path
from statistics import NormalDist


FAMILIES = {"nom": 1, "bonf2": 2, "bonf4": 4, "bonf8": 8}
REGIMES = ("STRESS_INVERTED", "COMPRESSED_VRP", "NEUTRAL_VRP", "ELEVATED_VRP")


def finite(value):
    return value is not None and math.isfinite(value)


def mean(values):
    return math.fsum(values) / len(values)


def center(row, level, columns):
    return [None if not finite(value) else value - level if j in columns else value
            for j, value in enumerate(row)]


def hac(pairs, horizon, projected, mre):
    min_lag = min(max(len(pairs) - 1, 0), horizon)
    valid = [index for index, pair in enumerate(pairs) if pair is not None]
    count = len(valid)
    result = {
        "lag": min_lag, "gamma_0": None, "omega": None, "n_eff": None, "mre": mre,
        "verdict": "INVALID", "reason_code": "INSUFFICIENT_PAIRED_DATES", "le_mre": dict.fromkeys(FAMILIES),
        **{f"mde_{unit}_{family}": None for unit in ("abs", "rel") for family in FAMILIES},
    }
    if count < 2:
        return result
    differences = {index: pairs[index][0] - pairs[index][1] for index in valid}
    shift = mean(list(differences.values()))
    terms = {index: difference - shift for index, difference in differences.items()}
    gamma = math.fsum(term**2 for term in terms.values()) / count
    weighted = [2 * (min_lag + 1 - gap) * val * terms.get(i + gap, 0.0) / (min_lag + 1)
                for i, val in terms.items() for gap in range(1, min_lag + 1)]
    omega = gamma + math.fsum(weighted) / count
    result.update(gamma_0=gamma, omega=omega)
    base = mean([pairs[i][0] for i in valid])
    if min(gamma, omega) <= 1e-24:
        result["reason_code"] = "DEGENERATE_HAC_VARIANCE"
        return result
    if base <= 0.0:
        result["reason_code"] = "NONPOSITIVE_BASELINE_LOSS"
        return result
    normal = NormalDist()
    result.update(n_eff=projected * gamma / omega, reason_code=None)
    for name, multiplicity in FAMILIES.items():
        critical = normal.inv_cdf(1 - 0.05 / multiplicity) + normal.inv_cdf(0.8)
        bound = critical * math.sqrt(omega / projected)
        result[f"mde_abs_{name}"] = bound
        result[f"mde_rel_{name}"] = bound / base
        result["le_mre"][name] = bound / base <= mre if mre is not None else None
    if mre is None:
        result["verdict"] = "DESCRIPTIVE"
    else:
        ladder = (("bonf8", "POWERED_B8"), ("bonf4", "POWERED_B4"), ("bonf2", "POWERED_B2"), ("nom", "NOMINAL_ONLY"))
        result["verdict"] = next((label for key, label in ladder if result["le_mre"][key]), "UNDERPOWERED")
    return result


def paired_cell(base, candidate, horizon, projected, mre):
    pairs, counts = [], []
    for b_row, c_row in zip(base, candidate, strict=True):
        values = [(b, c) for b, c in zip(b_row, c_row, strict=True) if finite(b) and finite(c)]
        if values:
            bs, cs = zip(*values, strict=True)
            pairs.append((mean(bs), mean(cs)))
            counts.append(len(values))
        else:
            pairs.append(None)
    good = [value for value in pairs if value is not None]
    mean_base, correlation = (mean([value[0] for value in good]) if good else None), None
    if len(good) > 1:
        mean_candidate = mean([value[1] for value in good])
        xb = [value[0] - mean_base for value in good]
        xc = [value[1] - mean_candidate for value in good]
        scale = math.hypot(*xb) * math.hypot(*xc)
        if scale:
            correlation = math.fsum(x * y for x, y in zip(xb, xc, strict=True)) / scale
    automatic_lag = int(4 * (len(base) / 100) ** (2 / 9))
    return {
        "n_eval_dates": len(base), "n_paired_dates": len(good), "n_empty_dates": len(base) - len(good),
        "active_symbols": {"min": min(counts), "mean": mean(counts), "max": max(counts)}
        if counts else dict.fromkeys(("min", "mean", "max")),
        "mean_L_base": mean_base, "corr_losses": correlation, "mre": mre,
        "hac": hac(pairs, horizon - 1, projected, mre), "hac_auto": hac(pairs, automatic_lag, projected, mre),
    }


def classify(premium, contango):
    classes = []
    for i, (p, c) in enumerate(zip(premium, contango, strict=True)):
        history = sorted(value for value in premium[:i] if finite(value))
        if len(history) < 40 or not (finite(p) and finite(c)):
            label = "UNAVAILABLE"
        elif p < 0 and c < 0:
            label = "STRESS_INVERTED"
        else:
            quartiles = []
            for q in (0.25, 0.75):
                rank = (len(history) - 1) * q
                fraction = rank % 1
                quartiles.append((1 - fraction) * history[math.floor(rank)] + fraction * history[math.ceil(rank)])
            label = "COMPRESSED_VRP" if p < quartiles[0] else "ELEVATED_VRP" if p > quartiles[1] else "NEUTRAL_VRP"
        classes.append(label)
    return classes


def summarize(inputs, universes):
    result = {}
    classes = {symbol: classify(*values) for symbol, values in inputs.items()}
    for name, members in universes.items():
        labels = [label for symbol in members for label in classes[symbol]]
        paired = [(p, c) for symbol in members for p, c in zip(*inputs[symbol], strict=True) if finite(p) and finite(c)]
        evaluated = sum(label != "UNAVAILABLE" for label in labels)
        def rate(count):
            return count / len(paired) if paired else None
        result[name] = {
            "n_symbol_dates": len(labels), "n_finite_log_vrp_20d": sum(finite(p) for s in members for p in inputs[s][0]),
            "n_evaluated": evaluated, "n_unavailable": len(labels) - evaluated, "n_finite_pairs": len(paired),
            "regimes": {label: {"count": labels.count(label), "rate": labels.count(label) / evaluated if evaluated else None}
                        for label in REGIMES},
            "rate_log_vrp_20d_negative": rate(sum(p < 0 for p, _ in paired)),
            "rate_contango_negative": rate(sum(c < 0 for _, c in paired)),
            "rate_both_negative": rate(sum(p < 0 and c < 0 for p, c in paired)),
        }
    return result


def fixture():
    level, columns = math.log(2.5), [0, 1, 2, 9]
    features = [[(i + 2 * j) / 13 for j in range(13)] for i in range(14)]
    features[4][9] = None
    target = [(i + 1) / 3 for i in range(14)]
    target[2] = 0.0
    train = [i != 12 for i in range(14)]
    centered = [center(row, level, columns) for row in features]
    kept = [(row, y) for row, y, accepted in zip(centered, target, train, strict=True)
            if accepted and all(map(finite, row)) and y > 0]
    prediction_features = [features[0], features[4], [800.0] * 13, features[-1]]
    forecasts = []
    for row in prediction_features:
        shifted = center(row, level, columns)
        try:
            forecast = math.exp(0.2 + shifted[9]) * math.exp(level) if all(map(finite, shifted)) else None
        except OverflowError:
            forecast = None
        forecasts.append(forecast)
    base = [[2.1, None, 8.0], [1.7, 2.1, 0.6], [None, None, None], [1.4, 1.2, None],
            [None, 4.1, 0.2], [2.9, 3.1, None], [1.9, 1.7, 0.5], [2.4, 1.1, 1.3],
            [None, 2.5, None], [0.1, 1.3, 2.8]]
    candidate = [[2.2, 1.6, None], [2.4, 1.6, 0.7], [0.1, None, 1.7], [1.1, 0.9, None],
                 [0.9, 2.5, 0.5], [None, 3.2, None], [1.9, 2.5, 0.9], [1.6, 2.3, None],
                 [0.1, None, 0.2], [0.7, 1.0, 1.4]]
    bounds = paired_cell(base, candidate, 5, 1067, None)["hac"]
    n, b2, b4, b8 = (bounds[f"mde_rel_{k}"] for k in ("nom", "bonf2", "bonf4", "bonf8"))
    pairs = [(base, candidate, m) for m in (None, n / 2, (n + b2) / 2, (b2 + b4) / 2, (b4 + b8) / 2, 2 * b8)]
    pairs += [([[1.0], [None]], [[1.1], [2.0]], 0.02), (base, base, 0.03)]
    vrp_inputs = {"A": ([i % 3 - 1 for i in range(42)] + [-2, -3, 2, 0, None, -4, 3],
                       [0.5] * 42 + [-1, 0, 0, 0, 1, None, 1]),
                  "B": ([-1] * 40 + [1, -1, -1, -1], [0] * 40 + [0, -1, 0, None]),
                  "C": ([None, -1], [-1, 1]), "D": ([None], [1])}
    universes = {"A": ["A"], "AB": ["A", "B"], "C": ["C"], "D": ["D"]}
    return {
        "normalization": {"inputs": {"features": features, "target": target, "train": train, "log_level": level,
                                      "centered_cols": columns, "prediction_features": prediction_features},
                          "expected": {"centered": centered, "train_x": [x for x, _ in kept],
                                       "train_y": [y / math.exp(level) for _, y in kept], "prediction": forecasts}},
        "cells": [{"inputs": {"base": b, "candidate": c, "horizon": 5, "projected": 1067, "mre": mre},
                   "expected": paired_cell(b, c, 5, 1067, mre)} for b, c, mre in pairs],
        "summary": {"inputs": vrp_inputs, "universes": universes, "expected": summarize(vrp_inputs, universes)},
    }


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_orats_power_gate_reference.json"
    path.write_text(json.dumps(fixture(), sort_keys=True, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
