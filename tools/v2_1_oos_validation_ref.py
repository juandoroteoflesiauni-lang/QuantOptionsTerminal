#!/usr/bin/env python3
"""Independent stdlib reference for purged CSCV and P4b statistical diagnostics."""

from itertools import combinations
import json
import math
from pathlib import Path
from statistics import NormalDist, mean, stdev, variance


OUT = Path(__file__).resolve().parents[1] / "fixtures/v2_1_oos_validation_reference.json"


def cscv_case(size, blocks, purge, embargo):
    scores = [[((t * (m + 5) + 13 * m) % 29) / 13 + t * m / 277 for m in range(4)] for t in range(size)]
    scores[1][1] = None
    bounds = [0]
    for i in range(blocks):
        bounds.append(bounds[-1] + size // blocks + (i < size % blocks))
    partitions = []
    for oos_blocks in combinations(range(blocks), blocks // 2):
        oos = {t for k in oos_blocks for t in range(bounds[k], bounds[k + 1])}
        forbidden_is = oos | {
            t for t in range(size) for k in oos_blocks
            if bounds[k] - purge <= t < bounds[k] or bounds[k + 1] <= t < bounds[k + 1] + embargo
        }
        permitted = sorted(set(range(size)) - forbidden_is)
        train = [j for j in permitted if None not in scores[j]]
        evaluate = [j for j in sorted(oos) if None not in scores[j]]
        result = dict(oos_blocks=oos_blocks, raw_is=permitted, raw_oos=sorted(oos), paired_is=train, paired_oos=evaluate)
        if train and evaluate:
            train_scores = [mean(scores[i][j] for i in train) for j in range(4)]
            eval_scores = [mean(scores[i][j] for i in evaluate) for j in range(4)]
            winner = max(range(4), key=train_scores.__getitem__)
            chosen = eval_scores[winner]
            rank = 1 + sum(x < chosen for x in eval_scores) + (sum(x == chosen for x in eval_scores) - 1) / 2
            logit = math.log(rank / (5 - rank))
            result.update(winner=winner, rank=rank, logit=logit, degradation=train_scores[winner] - chosen)
        partitions.append(result)
    usable = [p for p in partitions if "logit" in p]
    return dict(scores=scores, blocks=blocks, purge=purge, embargo=embargo, partitions=partitions,
                pbo=mean(p["logit"] <= 0 for p in usable), pbo_strict=mean(p["logit"] < 0 for p in usable))


def economic_case(cost):
    forecast = [0.0001, 0.000001, None, 0.001, 0.003, 0.001, 0.001, None]
    log_returns = [0.02, -0.015, None, 0.005, -0.04, None, 0.003, None]
    weight = [0 if f is None else min(2.0, 0.10 / (252 * f) ** 0.5) for f in forecast]
    turnover = [abs(z - q) for q, z in zip([0.0] + weight[:-1], weight)]
    net = [None if r is None and w else (math.exp(r) - 1) * w - cost / 10000 * t if w else -cost / 10000 * t
           for r, w, t in zip(log_returns, weight, turnover)]
    return dict(cost=cost, forecast=forecast, log_returns=log_returns, weight=weight, turnover=turnover, net=net)


def dsr_case():
    daily = [0.0012 + ((i * 19 % 17) - 8) * 0.002 + (0.009 if i % 9 == 0 else 0) for i in range(52)]
    controlled = [0.09, 0.01, -0.03, 0.15, -0.29, 0.4, -0.05]
    count = len(controlled)
    normal = NormalDist()
    gamma = 0.5772156649015329
    sd = stdev(daily)
    location = mean(daily)
    rms = mean((u - location) ** 2 for u in daily) ** 0.5
    skew, kurt = (mean(((u - location) / rms) ** k for u in daily) for k in (3, 4))
    sr = location / sd
    optimistic = max(variance(controlled), 1 / len(daily)) ** 0.5 * (
        (1 - gamma) * normal.inv_cdf(1 - 1 / count) + gamma * normal.inv_cdf(1 - math.exp(-1) / count)
    )
    score = normal.cdf((sr - optimistic) * math.sqrt((len(daily) - 1) / (1 - skew * sr + (kurt - 1) * sr ** 2 / 4)))
    return dict(daily=daily, n_trials=count, trial_sharpes=controlled, dsr=score, sharpe_observed=sr,
                sharpe_benchmark_sr_star=optimistic, kurtosis_pearson=kurt, skewness=skew)


def holm_case(values):
    order = sorted(range(len(values)), key=values.__getitem__)
    expected = [None] * len(values)
    for i, index in enumerate(order):
        expected[index] = min(1, max((len(values) - j) * values[order[j]] for j in range(i + 1)))
    return dict(values=values, expected=expected)


def dm_case():
    base = [0.2, 0.5, None, 0.7, 0.4, None, 0.9, 0.6, 0.55, 0.8]
    cand = [0.16, 0.46, 0.2, 0.25, 0.4, None, 0.7, 0.8, 0.3, 0.7]
    support = [i for i in range(len(base)) if base[i] is not None and cand[i] is not None]
    gains = {i: base[i] - cand[i] for i in support}
    mean_base, mean_delta = mean(base[i] for i in support), mean(gains.values())
    g = mean_delta / mean_base

    def stderr(series, lag):
        center = mean(series.values())
        scores = {i: value - center for i, value in series.items()}
        # Sum the Bartlett quadratic form over pairs of observed calendar dates.
        variance = math.fsum(x * y * (1 - abs(i - j) / (lag + 1)) for i, x in scores.items()
                             for j, y in scores.items() if abs(i - j) <= lag)
        return math.sqrt(variance) / len(scores)

    expected = {}
    normal = NormalDist()
    influence = {i: (gains[i] - g * base[i]) / mean_base for i in support}
    for label, lag in (("hac", 1), ("hac_auto", 2)):
        se = stderr(gains, lag)
        w = normal.inv_cdf(0.975) * stderr(influence, lag)
        expected[label] = dict(se=se, p=normal.cdf(-mean_delta / se), rel_ci95=[g - w, g + w], lag=lag)
    return dict(base=base, candidate=cand, rel_gain=g, expected=expected)


def main():
    payload = {
        "cscv": [cscv_case(26, 4, 1, 3), cscv_case(43, 6, 4, 3)],
        "vol_targeting": [economic_case(cost) for cost in (4.0, 2.0)],
        "dsr": dsr_case(), "holm": [holm_case([0.01, 0.002, 0.02, 0.013, 0.04, 0.002])],
        "dm": dm_case(),
    }
    OUT.write_text(json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote {OUT.relative_to(OUT.parents[1]).as_posix()}")


if __name__ == "__main__":
    main()
