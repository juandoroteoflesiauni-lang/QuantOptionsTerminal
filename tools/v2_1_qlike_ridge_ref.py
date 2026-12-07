"""Generate QLIKE ridge fixtures using a high-precision profiled intercept."""

from __future__ import annotations

import json
from pathlib import Path

import mpmath as mp


def reference(features, target, penalty, predict_features):
    """Solve slope score equations after eliminating the intercept analytically."""
    n = len(target)
    p = len(features[0])
    zero = mp.mpf(0)
    means, scales, standardized_columns = [], [], []
    for column in zip(*features):
        raw = list(map(mp.mpf, column))
        center = mp.fsum(raw) / n
        centered = [value - center for value in raw]
        scale = mp.sqrt(mp.fsum(value**2 for value in centered) / n)
        means.append(center)
        scales.append(scale)
        standardized_columns.append([value / scale if scale else zero for value in centered])
    rows = list(zip(*standardized_columns)) if p else [()] * n
    y = list(map(mp.mpf, target))
    ridge = mp.mpf(penalty)

    def weights(slopes):
        return [value * mp.exp(-mp.fdot(row, slopes)) for row, value in zip(rows, y)]

    def profiled_score(*slopes):
        tilted = weights(slopes)
        total = mp.fsum(tilted)
        return [2 * ridge * slope - mp.fdot(tilted, column) / total
                for slope, column in zip(slopes, standardized_columns)]

    slopes = tuple(mp.findroot(profiled_score, (zero,) * p, tol=mp.mpf("1e-65"))) if p else ()
    intercept = mp.log(mp.fsum(weights(slopes)) / n)

    def forecast(row):
        z = [(mp.mpf(value) - center) / scale if scale else zero
             for value, center, scale in zip(row, means, scales)]
        return float(mp.exp(intercept + mp.fdot(z, slopes)))

    return {
        "beta": [float(value) for value in (intercept, *slopes)],
        "feature_mean": list(map(float, means)),
        "feature_std": list(map(float, scales)),
        "fitted_variance": [forecast(row) for row in features],
        "predicted_variance": [forecast(row) for row in predict_features],
    }


def fixture_cases():
    sweeps = [
        [-3.0, 1.0, 2.0, -1.0, 0.0], [1.0, 0.5, -1.0, 2.0, 3.0],
        [0.0, -2.0, 4.0, 1.0, -2.0], [3.0, 1.0, -2.0, 0.0, 4.0],
        [2.0, 4.0, 1.0, -3.0, 1.0], [-2.0, 2.0, 0.0, 4.0, 2.0],
        [4.0, -3.0, 3.0, -2.0, -3.0], [-1.0, 3.0, -4.0, 3.0, -4.0],
    ]
    y = [0.27, 0.39, 0.91, 1.3, 0.48, 0.15, 0.74, 0.22]
    cases = []
    for p in range(6):
        features = [row[:p] for row in sweeps]
        prediction = [[0.5, -1.5, 1.0, 2.5, -2.5][:p], [1.0] * p]
        cases.append((f"p{p}", features, y, 0.01, prediction, None))

    collinear = [[row[0], -2 * row[0], 7.0] for row in sweeps]
    extremes = [[row[0] * 1e200, row[1] * 1e-200] for row in sweeps]
    partially_zero = [0.0, 0.01, 0.0, 0.0, 0.08, 0.0, 4.2, 0.0]
    cases.extend([
        ("collinear_and_constant", collinear, y, 0.02, [[3.0, -6.0, 40.0]], None),
        ("partial_zeros", [row[:2] for row in sweeps], partially_zero, 0.01, [[3.0, -2.0]], None),
        ("extreme_feature_units", extremes, y, 0.01, [[1e200, -2e-200]], None),
        ("tiny_target_units", [row[:2] for row in sweeps], [v * 1e-240 for v in y], 0.01,
         [[1.0, -2.0]], None),
        ("negative_target", [[1.0], [2.0]], [0.4, -0.1], 0.01, [[3.0]], "INVALID_TARGET"),
    ])
    return cases


def main():
    cases = []
    with mp.workdps(80):
        for name, features, target, penalty, prediction, reason in fixture_cases():
            expected = {"reason": reason}
            if reason is None:
                expected.update(reference(features, target, penalty, prediction))
            cases.append({
                "name": name,
                "features": features,
                "target": target,
                "ridge_lambda": penalty,
                "predict_features": prediction,
                "expected": expected,
            })
    path = Path(__file__).resolve().parents[1] / "fixtures" / "v2_1_qlike_ridge_reference.json"
    payload = {"generator": "profiled intercept, mpmath 80 decimal digits", "cases": cases}
    path.write_text(json.dumps(payload, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
    print(f"Generated {len(cases)} cases in fixtures/{path.name}")


if __name__ == "__main__":
    main()
