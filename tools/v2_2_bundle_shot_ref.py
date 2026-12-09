"""Independent scalar reference for bundle decisions, inference alignment and economics."""

from itertools import product
import json
import math
from pathlib import Path
import statistics
import sys


def states(leg):
    minimum = dict(vol_forecast=.020, bgk_eod=.050, cones=.005)[leg]
    base = dict(rel_gain=minimum, dm_p=.03, joint_rw_p=.05, joint_holm_p=.05,
                spa_p=.05, confirmatory_mcs_p=.10, strict_margin=.001,
                in_confirmatory_mcs=True, tail_calibration_gate=True)
    cases = {
        "strict": ("S", {}),
        "rw": ("E", {"joint_rw_p": math.nextafter(.05, 1)}),
        "holm": ("E", {"joint_holm_p": .06}),
        "spa": ("E", {"spa_p": .06}),
        "gain": ("F", {"rel_gain": math.nextafter(minimum, 0)}),
        "margin": ("F", {"strict_margin": 0}),
        "membership": ("F", {"in_confirmatory_mcs": False, "confirmatory_mcs_p": .09}),
        "missing_a": ("U", {"dm_p": None}),
        "missing_b": ("U", {"strict_margin": None}),
        "missing_joint_rw": ("U", {"joint_rw_p": None}),
        "missing_membership": ("U", {"in_confirmatory_mcs": None}),
    }
    if leg == "cones":
        cases.update(tail=("F", {"tail_calibration_gate": False}),
                     missing_tail=("U", {"tail_calibration_gate": None}))
    return {key: (state, base | changes) for key, (state, changes) in cases.items()}


def decision(leg, a, b, guards, vol):
    count = (a, b).count
    suffix = leg.upper()
    if count("U") or guards == "U":
        return "NOT_EVALUABLE_" + suffix
    if count("S") == 2 and guards == "P":
        return "PROMOTE_CONES_GAUSS_UNCONDITIONAL" if leg == "cones" else "PROMOTE_" + suffix
    good = count("S") + (count("E") if leg == "cones" else 0)
    if leg == "cones" and good == 2 and guards == "P" and vol:
        return "PROMOTE_CONES_GAUSS_CONDITIONAL"
    return ("REJECT_" if good == 0 else "MIXED_") + suffix


def tail(hits, counts, violations):
    if None in (*hits, *counts, *violations) or not all(counts):
        return None
    low, high = hits
    return (not any(violations) and .005 <= low <= .10 and .90 <= high <= .995
            and .82 <= high - low <= .97)


def swap(forecast, actual, strike, regime, cost, wham):
    if forecast is None or forecast <= 0 or strike <= 0 or regime == "UNAVAILABLE":
        return [None, None]
    k = strike / math.sqrt(365 if wham else 252)
    position = -1. if regime != "STRESS_INVERTED" and forecast < k * k else 0.
    if actual is None or actual < 0:
        return [position, None]
    return [position, (k * k - actual) * math.sqrt(252) / (2 * k) - cost if position else 0.]


def buffered(forecasts, returns, bps, buffer):
    result = {key: [] for key in ("weight", "net", "turnover", "abstained")}
    previous = 0.
    for forecast, actual in zip(forecasts, returns, strict=True):
        desired = min(2., math.sqrt(.01 / (252 * forecast))) if forecast and forecast > 0 else 0.
        keep = desired and previous and previous * (1 - buffer) <= desired <= previous * (1 + buffer)
        weight = previous if keep else desired
        change = abs(weight - previous)
        result["weight"].append(weight)
        result["turnover"].append(change if actual is not None else None)
        result["net"].append(weight * math.expm1(actual) - change * bps / 10000 if actual is not None else None)
        result["abstained"].append(desired == 0.)
        previous = weight
    return result


def rw(table, names, paths):
    def tstat(sample, center):
        return (statistics.mean(sample) - center) * math.sqrt(len(sample)) / statistics.stdev(sample)
    columns = dict(zip(names, zip(*table, strict=True), strict=True))
    order = sorted(names, key=lambda name: (-tstat(columns[name], 0.), name))
    result = {}
    previous = 0.
    for index, name in enumerate(order):
        maxima = []
        for path in paths:
            values = []
            for peer in order[index:]:
                sample = [columns[peer][i] for i in path]
                if len(set(sample)) > 1:
                    values.append(tstat(sample, statistics.mean(columns[peer])))
            if values:
                maxima.append(max(values))
        p_value = (1 + sum(p >= tstat(columns[name], 0.) for p in maxima)) / (1 + len(maxima))
        result[name] = previous = max(previous, p_value)
    return result


def swap_statistics(positions, net, horizon):
    # Evaluate the Bartlett kernel across all pairs on the original date grid.
    daily = {day: 100 * statistics.mean(x for x in values if x is not None) / horizon
             for day, values in enumerate(net) if any(x is not None for x in values)}
    mean = statistics.mean(daily.values())
    n = len(daily)
    variance = math.fsum((x - mean) * (y - mean) * (1 - abs(t - u) / horizon)
                         for t, x in daily.items() for u, y in daily.items()
                         if abs(t - u) < horizon) / n**2
    se = math.sqrt(variance)
    active = [100 * value for positions_row, net_row in zip(positions, net, strict=True)
              for position, value in zip(positions_row, net_row, strict=True) if position and value is not None]
    active_mean = statistics.mean(active)
    return {
        "n_dates": n, "mean_net_vol_points": mean, "hac_lag": horizon - 1, "hac_se": se,
        "portfolio_t_stat": mean / se, "n_active": len(active), "active_only_mean_vol_points": active_mean,
        "active_only_iid_t_stat": active_mean * math.sqrt(len(active)) / statistics.stdev(active),
        "win_rate": sum(value > 0 for value in active) / len(active),
    }


def fixture():
    legs = {}
    for leg in ("vol_forecast", "bgk_eod", "cones"):
        cases = states(leg)
        legs[leg] = {"cells": {key: value[1] for key, value in cases.items()},
                     "truth": [[a, b, g, v, decision(leg, cases[a][0], cases[b][0], g, v)]
                               for a, b, g, v in product(cases, cases, "PFU", (False, True))]}
    tail_inputs = [[[low, high], counts, violations] for low, high, counts, violations in (
        (.05, .95, [1]*4, [0]*4), (.005, .90, [1]*4, [0]*4), (.02, .99, [1]*4, [0]*4),
        (.10, .92, [1]*4, [0]*4), (.10, math.nextafter(math.nextafter(.92, 0), 0), [1]*4, [0]*4),
        (.01, .99, [1]*4, [0]*4), (math.nextafter(.10, 1), .95, [1]*4, [0]*4),
        (.05, math.nextafter(.90, 0), [1]*4, [0]*4),
        (math.nextafter(.005, 0), .95, [1]*4, [0]*4), (.05, math.nextafter(.995, 1), [1]*4, [0]*4),
        (.04, .94, [1]*4, [0, 1, 0, 0]), (.04, .94, [0, 1, 1, 1], [0]*4), (None, .94, [1]*4, [0]*4),
    )]
    swap_inputs = [
        [.0001, .0002, .25, "NEUTRAL_VRP", .02, False], [.0002, 0., .25, "STRESS_INVERTED", .01, False],
        [.0002, .0001, .25, "UNAVAILABLE", 0., False], [.0001, .0002, .25, "ELEVATED_VRP", .02, True],
        [.001, .0002, .25, "COMPRESSED_VRP", .01, False], [.0001, None, .25, "NEUTRAL_VRP", .02, False],
        [None, .0002, .25, "NEUTRAL_VRP", .02, False], [.0001, -.0002, .25, "NEUTRAL_VRP", .02, False],
    ]
    buffer_inputs = [[.00004, .000043, None, None, .000001, .000001, .000051, 0.],
                     [.01, -.04, .02, None, -.03, None, .02, .03], 10., .1]
    tie_inputs = [[1.6253968253968253e-05, 1.2957563977972142e-05, .00004], [.01, .02, .03], 4., .12]
    swap_stats_inputs = [[[-1, 0], [None, None], [-1, -1], [0, -1], [-1, -1]],
                         [[.024, 0.], [None, None], [-.012, .03], [0., -.006], [.018, .006]], 3]
    upper = .5 * math.erfc(2 / math.sqrt(2))
    table = [[2., 2., None], [1., 0., None], [3., 1., 2.], [0., None, 0.],
             [2., 3., None], [None, 0., None], [4., 1., 4.]]
    complete = [[a, b] for a, b, _ in table if a is not None and b is not None]
    names = ["vol", "cones"]
    paths = [[0, 0, 3, 4, 4], [3, 4, 4, 1, 3], [4, 4, 4, 3, 2], [1, 1, 2, 2, 0], [3, 1, 0, 4, 2]]
    return {"missing_encoding": "null", "verdicts": legs,
            "tails": [[row, tail(*row)] for row in tail_inputs],
            "swaps": [[row, swap(*row)] for row in swap_inputs],
            "buffer": {"inputs": buffer_inputs, "expected": buffered(*buffer_inputs)},
            "buffer_12": {"inputs": tie_inputs, "expected": buffered(*tie_inputs)},
            "cone_tail": {"t_stat": 2., "p_excess_hits": upper, "p_deficit_hits": 1 - upper},
            "swap_statistics": {"inputs": swap_stats_inputs, "expected": swap_statistics(*swap_stats_inputs)},
            "rw": {"table": table, "usable": [True, True, False], "names": names + ["missing"],
                   "complete": complete, "paths": paths, "p_adjusted": rw(complete, names, paths)}}


if __name__ == "__main__":
    destination = (Path(sys.argv[1]) if len(sys.argv) > 1 else
                   Path(__file__).resolve().parents[1] / "fixtures/v2_2_bundle_shot_reference.json")
    with destination.open("w", encoding="utf-8", newline="\n") as stream:
        json.dump(fixture(), stream, allow_nan=False, sort_keys=True, separators=(",", ":"))
        stream.write("\n")
