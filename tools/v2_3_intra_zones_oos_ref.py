#!/usr/bin/env python3
"""Independent P2.a reference. JSON null denotes an unavailable number."""

from decimal import Decimal, localcontext
from itertools import combinations, product
import json
import math
from pathlib import Path


D = Decimal
ZERO = D(0)


def mean(values):
    values = tuple(values)
    return sum(values, ZERO) / len(values)


def paired(rows):
    result = []
    for day in sorted({row[1] for row in rows}):
        deltas = []
        for symbol in sorted({row[0] for row in rows}):
            arms = [
                [D(str(value)) for s, d, arm, value in rows
                 if (s, d, arm) == (symbol, day, name) and value is not None]
                for name in ("REAL", "CROSS_SESSION_TRANSFER")
            ]
            if all(arms):
                deltas.append(mean(arms[0]) - mean(arms[1]))
        if deltas:
            result.append((day, mean(deltas), len(deltas)))
    return result


def hac(values, lag):
    observed = {i: D(str(x)) for i, x in enumerate(values) if x is not None}
    center = mean(observed.values())
    residual = {i: v - center for i, v in observed.items()}
    variance = sum(
        (1 - D(abs(i - j)) / (lag + 1)) * residual[i] * residual[j]
        for i, j in product(residual, repeat=2) if abs(i - j) <= lag
    ) / len(observed) ** 2
    se = variance.sqrt()
    stat = center / se
    z = D("1.959963984540054")
    return [center, se, stat, math.erfc(float(stat) / math.sqrt(2)) / 2,
            center - z * se, center + z * se]


def holm(values):
    finite = sorted((D(str(p)), j) for j, p in enumerate(values) if p is not None)
    return [None if p is None else min(D(1), max(
        p_i * (len(values) - i)
        for i, (p_i, _) in enumerate(finite[:1 + finite.index((D(str(p)), j))])
    )) for j, p in enumerate(values)]


def cscv(scores, block_count, purge, embargo, include_zero):
    n, k = len(scores), len(scores[0])
    cuts = [i * (n // block_count) + min(i, n % block_count)
            for i in range(block_count + 1)]
    logits = []
    winners = []
    counts = []
    for test_blocks in combinations(range(block_count), block_count // 2):
        train, test = [], []
        for t, row in enumerate(scores):
            if any(x is None for x in row):
                continue
            if any(cuts[b] <= t < cuts[b + 1] for b in test_blocks):
                test.append(row)
            elif all(t < cuts[b] - purge or t >= cuts[b + 1] + embargo for b in test_blocks):
                train.append(row)
        counts.append([len(train), len(test)])
        if train and test:
            train_sum = tuple(map(sum, zip(*train)))
            winner = train_sum.index(max(train_sum))
            test_sum = tuple(map(sum, zip(*test)))
            chosen = test_sum[winner]
            rank = D(1) + sum(x < chosen for x in test_sum) + D(sum(x == chosen for x in test_sum) - 1) / 2
            logits.append((rank / (k + 1 - rank)).ln())
            winners.append(winner)
    failures = sum(x < 0 or (include_zero and x == 0) for x in logits)
    return {"pbo": D(failures) / len(logits), "logits": logits, "winners": winners, "counts": counts}


def finite_sample_p(observed, distribution):
    return D(1 + sum(draw >= observed for draw in distribution)) / (len(distribution) + 1)


def sample_se(values):
    values = tuple(values)
    variance = sum((x - mean(values)) ** 2 for x in values) / (len(values) - 1)
    return (variance / len(values)).sqrt()


def bootstrap_reference(series, paths, alpha):
    """Use fixed paths and scalar calculations to isolate inference from RNG."""
    samples = [[tuple(y[i] for i in path) for path in paths] for y in series]
    means = [mean(y) for y in series]
    deltas = [[mean(y) - center for y in draws] for center, draws in zip(means, samples)]
    rw_observed = [m / sample_se(y) for m, y in zip(means, series)]
    rw_null = [[d / sample_se(y) for d, y in zip(ds, draws)] for ds, draws in zip(deltas, samples)]
    rw_order = sorted(range(len(series)), key=lambda j: -rw_observed[j])
    rw = {}
    last = ZERO
    for i, j in enumerate(rw_order):
        last = max(last, finite_sample_p(rw_observed[j], list(map(max, zip(*(rw_null[k] for k in rw_order[i:]))))))
        rw[j] = last

    lag = int(4 * (len(series[0]) / 100) ** (2 / 9))
    ses = [hac(y, lag)[1] for y in series]
    stats = [m / s for m, s in zip(means, ses)]
    threshold = -D(2 * math.log(math.log(len(series[0])))).sqrt()
    spa_draws = []
    for draw in zip(*deltas):
        spa_draws.append(max(ZERO, *((d + (m if t <= threshold else ZERO)) / s
                                      for d, m, t, s in zip(draw, means, stats, ses))))
    spa = [finite_sample_p(max(ZERO, t), spa_draws) for t in stats]

    # The confirmatory MCS uses REAL, TRANSFER and the pointwise zero benchmark.
    # Subtracting the benchmark path leaves pairwise loss differences unchanged.
    means = [means[j] for j in (0, 1, 3)]
    deltas = [deltas[j] for j in (0, 1, 3)]
    remaining = list(range(len(means)))
    inclusion = [D(1)] * len(means)
    step = ZERO
    while len(remaining) > 1:
        contrasts = {
            j: -mean(means[j] - means[k] for k in remaining) for j in remaining
        }
        null = {
            j: [-mean(deltas[j][b] - deltas[k][b] for k in remaining) for b in range(len(paths))]
            for j in remaining
        }
        scales = {j: sample_se(null[j]) * D(len(paths)).sqrt() for j in remaining}
        worst = max(remaining, key=lambda j: contrasts[j] / scales[j])
        maxima = [max(null[j][b] / scales[j] for j in remaining) for b in range(len(paths))]
        step = max(step, finite_sample_p(contrasts[worst] / scales[worst], maxima))
        inclusion[worst] = step
        remaining.remove(worst)
    return {"rw": [rw[j] for j in range(len(series))], "spa": spa, "mcs": inclusion,
            "mcs_included": [j for j, p in enumerate(inclusion) if p >= alpha]}


def real_net(rows):
    days = sorted({row[1] for row in rows})
    result = {}
    for endpoint in (2, 4):
        daily = []
        for day in days:
            groups = {}
            for symbol, d, arm, net2, net4, _, _, _ in rows:
                v = net2 if endpoint == 2 else net4
                if d == day and arm == "REAL" and v is not None:
                    groups.setdefault(symbol, []).append(D(str(v)))
            if groups:
                daily.append(mean(mean(v) for v in groups.values()))
        result[f"net_{endpoint}bps"] = mean(daily)
    for column, label in ((5, "atr"), (6, "wsd")):
        resolved = [row[column] for row in rows if row[2] == "REAL" and row[column] is not None]
        result[f"{label}_ambiguity"] = D(sum(resolved)) / len(resolved)
    cohort = {}
    for symbol, day, arm, *_, gross in rows:
        if arm == "REAL" and gross is not None:
            cohort.setdefault(day, {}).setdefault(symbol, []).append(D(str(gross)))
    for cost in (2, 4):
        result[f"raw_net_{cost}bps_mean_bps"] = mean(
            mean(mean(events) - cost for events in symbols.values()) for symbols in cohort.values()
        )
    return result


def temporal_stability(values, blocks, purge, embargo, min_dates, min_usable):
    """Enumerate held-out blocks with Decimal sums and explicit calendar offsets."""
    total = len(values)
    counts = [total // blocks + (block < total % blocks) for block in range(blocks)]
    dates = [tuple(range(sum(counts[:j]), sum(counts[:j + 1]))) for j in range(blocks)]
    observed = {i: D(str(v)) for i, v in enumerate(values) if v is not None}
    n_used = n_nonpositive = n_partitions = 0
    for indices in combinations(range(blocks), blocks // 2):
        n_partitions += 1
        hold = set().union(*(dates[i] for i in indices))
        excluded = set().union(*(range(dates[i][0] - purge, dates[i][-1] + embargo + 1) for i in indices))
        test = observed.keys() & hold
        if test and observed.keys() - excluded:
            n_used += 1
            n_nonpositive += sum(observed[i] for i in test) <= 0
    enough = len(observed) >= min_dates and n_used >= min_usable
    return {"nonpositive_fraction": D(n_nonpositive) / n_used if enough else None,
            "n_nonpositive": n_nonpositive, "n_usable": n_used, "n_partitions": n_partitions,
            "n_complete_dates": len(observed), "min_complete_dates": min_dates,
            "min_usable_partitions": min_usable}


def gaussian_upper_quantile(tail):
    """Find the quantile directly from the normal survival function."""
    left, right = 0.0, 12.0
    for _ in range(70):
        mid = (left + right) / 2
        if math.erfc(mid / math.sqrt(2)) / 2 > tail:
            left = mid
        else:
            right = mid
    return D(str((left + right) / 2))


def dsr_reference(returns, trials, min_obs, trial_sharpes=None):
    values = [D(str(v)) for v in returns if v is not None]
    sharpe_samples = [D(str(v)) for v in (() if trial_sharpes is None else trial_sharpes) if v is not None]
    n = len(values)
    result = {"dsr": None, "sharpe_observed": None, "sharpe_benchmark_sr_star": None,
              "n_obs": n, "n_trials_m": trials, "n_finite_trial_sharpes": len(sharpe_samples),
              "skewness": None, "kurtosis_pearson": None, "inside_var": None,
              "z_dsr": None, "status": "DSR_NOT_EVALUABLE"}
    if n < min_obs:
        return result

    center = mean(values)
    powers = {k: sum((v - center) ** k for v in values) for k in (2, 3, 4)}
    sd = (powers[2] / (n - 1)).sqrt()
    if sd <= D("1e-12"):
        return result

    sr = center / sd
    # Normalize the moments using the population variance of the centered returns.
    g3 = D(n).sqrt() * powers[3] / (powers[2] * powers[2].sqrt())
    g4 = n * powers[4] / (powers[2] ** 2)
    sr_star = ZERO
    if trials > 1:
        var_sr = 1 / D(n)
        if len(sharpe_samples) >= 2:
            # Sum pairwise squared distances to get sample variance independently.
            distances = sum((a - b) ** 2 for a, b in combinations(sharpe_samples, 2))
            k = len(sharpe_samples)
            var_sr = max(var_sr, distances / (k * (k - 1)))
        gamma = D("0.5772156649015329")
        sr_star = var_sr.sqrt() * (
            (1 - gamma) * gaussian_upper_quantile(1 / trials)
            + gamma * gaussian_upper_quantile(math.exp(-1) / trials)
        )
    inside = 1 - g3 * sr + (g4 - 1) * sr ** 2 / 4
    result.update(sharpe_observed=sr, sharpe_benchmark_sr_star=sr_star, skewness=g3,
                  kurtosis_pearson=g4, inside_var=inside)
    if inside > D("1e-12"):
        z = (sr - sr_star) * (D(n - 1) / inside).sqrt()
        result.update(z_dsr=z, dsr=math.erfc(-float(z) / math.sqrt(2)) / 2, status="OK")
    return result


def dsr_cases():
    normal = [0.4, -0.2, 0.1, 0.1, 0.1, 0.1] * 2
    heavy = [-0.1, 0.1] * 11 + [0.0, 3.1]
    high_sharpes = [-1.2, -0.65, -0.15, None, 0.28, 0.9, 1.1]
    low = (D(9) / D(44)).sqrt() * D(3).sqrt() - D("0.25")
    near_singular = [float(low)] * 9 + [float(low + 1)] * 3
    inputs = {
        "pearson_three": (normal, 24, None),
        "heavy_tail": (heavy, 24, [0.08, 0.09, None, 0.1]),
        "one_trial": ([None, *normal], 1, high_sharpes),
        "oos_96": (heavy, 96, high_sharpes),
        "insufficient": (normal[:9], 24, None),
        "constant": ([0.1] * 12, 24, None),
        "near_singular": (near_singular, 1, None),
    }
    return {name: {"returns": returns, "trials": trials, "trial_sharpes": pool,
                   "output": dsr_reference(returns, trials, 10, pool)}
            for name, (returns, trials, pool) in inputs.items()}


def fixture():
    rows = [
        ("A", 0, "REAL", 0.4), ("A", 0, "REAL", 0.6), ("A", 0, "CROSS_SESSION_TRANSFER", 0.2),
        ("B", 0, "REAL", 0.1), ("B", 0, "CROSS_SESSION_TRANSFER", 0.2),
        ("C", 0, "REAL", 30), ("D", 0, "CROSS_SESSION_TRANSFER", -20),
        ("A", 1, "REAL", None), ("A", 1, "CROSS_SESSION_TRANSFER", 0.3),
        ("B", 2, "REAL", -0.1), ("B", 2, "CROSS_SESSION_TRANSFER", -0.3),
    ]
    values = [0.1, None, -0.3, 0.32, None, 0.24, -0.08, 0.36, None, -0.12]
    ps = [0.02, None, 0.003, 0.02]
    scores = [[(r * (j + 2) + 2 * j * j) % 17 for j in range(5)] for r in range(23)]
    scores[7][2] = None
    ties = [[0, 0, 0] for _ in range(23)]
    net_rows = [
        ("A", 0, "REAL", 0.12, 0.08, True, False, 7), ("A", 0, "REAL", 0.22, 0.18, False, False, 11),
        ("B", 0, "REAL", 0.33, 0.29, None, True, 15), ("A", 2, "REAL", -0.5, None, False, None, -6),
        ("A", 0, "CROSS_SESSION_TRANSFER", 2, 1, True, True, 200),
    ]
    raw = [[18, 17, 13, 16, 15, 12, 20, 11], [7, 1, 5, 8, 2, 12, 3, 6],
           [-4, -1, 3, 0, -7, 1, -2, -5], [-14, -19, -10, -13, -12, -15, -9, -11]]
    paths = [[(s + t + ((s * t * t) % 7)) % 8 for t in range(8)] for s in range(1, 8)]
    stability = [([(-1, 0, 0, 1, 1, 2, -2, 3, -3, -1)[i // 26]
                   if i not in (5, 40) else None for i in range(260)], (10, 0, 22, 252, 126)),
                 ([0] * 20, (10, 0, 22, 1, 126)),
                 ([1] * 20, (10, 0, 22, 252, 126))]
    return {
        "stability": [{"input": values, "params": params, "output": temporal_stability(values, *params)}
                      for values, params in stability],
        "pairs": {"input": rows, "output": paired(rows)},
        "hac": {"input": values, "output": {lag: hac(values, lag) for lag in (0, 6)}},
        "holm": {"input": ps, "output": holm(ps)},
        "pbo": {"input": scores, "params": [4, 1, 2, True],
                "output": cscv(scores, 4, 1, 2, True)},
        "pbo_ties": {"input": ties, "params": [4, 0, 2, True],
                     "output": cscv(ties, 4, 0, 2, True)},
        "net": {"input": net_rows, "output": real_net(net_rows)},
        "dsr": dsr_cases(),
        "bootstrap": {"input": raw, "paths": paths,
                      "output": bootstrap_reference([tuple(map(D, col)) for col in raw], paths, D("0.3"))},
    }


def main():
    root = Path(__file__).resolve().parents[1]
    out = root / "fixtures/v2_3_intra_zones_oos_reference.json"
    with localcontext() as ctx:
        ctx.prec = 50
        content = json.dumps(fixture(), default=float, allow_nan=False, indent=2) + "\n"
    out.write_text(content, encoding="utf-8", newline="\n")
    print(out.relative_to(root).as_posix())


if __name__ == "__main__":
    main()
