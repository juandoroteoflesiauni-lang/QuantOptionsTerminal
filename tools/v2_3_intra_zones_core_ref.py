#!/usr/bin/env python3
"""Independent P1 fixture. JSON null represents NaN (or unknown ambiguity)."""

from datetime import date, timedelta
from decimal import ROUND_FLOOR, Decimal, localcontext
from math import erfc, fsum, floor, isfinite, log, sqrt
import json
from pathlib import Path


def direct_moments(groups):
    if any(w is None or not isfinite(w) or w < 0 for w, _, _ in groups):
        return [None] * 4
    nonempty = [(w, p, ss) for w, p, ss in groups if w > 0]
    if not nonempty or any(p is None or ss is None or not all(map(isfinite, (p, ss))) or ss < 0 for _, p, ss in nonempty):
        return [None] * 4
    with localcontext() as ctx:
        ctx.prec = 60
        vals = [tuple(Decimal(str(x)) for x in g) for g in nonempty]
        weight = sum(w for w, _, _ in vals)
        mean = sum(w * p for w, p, _ in vals) / weight
        spread = sum(ss + w * (p - mean) ** 2 for w, p, ss in vals)
        return list(map(float, (weight, mean, spread, (spread / weight).sqrt())))


def gaussian_profile(rows, width):
    # Integrate every bin against every distribution using the complementary CDF.
    domains = []
    for vw, volume, m2 in rows:
        sd = sqrt(m2 / volume)
        domains.append((vw, volume, sd, vw - 5 * sd, vw + 5 * sd))
    low = min(floor(a / width) for _, _, _, a, _ in domains)
    high = max(floor(b / width) for _, _, _, _, b in domains)
    mass = {}
    for k in range(low, high + 1):
        vals = []
        for vw, volume, sd, left, right in domains:
            if sd == 0:
                if floor(vw / width) == k:
                    vals.append(volume)
                continue
            lo, hi = max(left, k * width), min(right, (k + 1) * width)
            if lo < hi:
                def tail(x):
                    return erfc((x - vw) / (sqrt(2) * sd)) / 2
                vals.append(volume * (tail(lo) - tail(hi)) / (tail(left) - tail(right)))
        mass[k] = fsum(vals)
    lo = min(k for k, v in mass.items() if v > 0)
    hi = max(k for k, v in mass.items() if v > 0)
    indexes = list(range(lo, hi + 1))
    top = max(indexes, key=mass.get)
    area = [top]
    while fsum(mass[k] for k in area) < 0.7 * fsum(mass.values()):
        neighbors = [k for k in (min(area) - 1, max(area) + 1) if lo <= k <= hi]
        area.append(max(neighbors, key=mass.get))

    def reflect(k):
        if lo == hi:
            return lo
        while k < lo or k > hi:
            k = 2 * lo - k if k < lo else 2 * hi - k
        return k

    sm = {k: fsum(mass[reflect(k + d)] * w for d, w in enumerate((1, 2, 3, 2, 1), -2)) / 9
          for k in indexes}

    def prominence(k, sign):
        base = sign * sm[k]
        edges = []
        for side in (-1, 1):
            flank = [base]
            j = k + side
            while lo <= j <= hi and sign * sm[j] <= base:
                flank.append(sign * sm[j])
                j += side
            edges.append(min(flank))
        return base - max(edges)

    nodes = []
    for sign in (1, -1):
        picks = []
        for k in indexes[1:-1]:
            if sign * sm[k - 1] >= sign * sm[k]:
                continue
            right = next((j for j in range(k + 1, hi + 1) if sm[j] != sm[k]), None)
            if right is not None and sign * sm[right] < sign * sm[k]:
                p = (k + right - 1) // 2
                if prominence(p, sign) >= 0.15 * sm[top]:
                    picks.append((p + 0.5) * width)
        nodes.append(picks)
    return dict(bins=[[k, mass[k]] for k in indexes], volume=fsum(row[1] for row in rows),
                poc=(top + .5) * width, vah=(max(area) + 1) * width, val=min(area) * width,
                hvn=nodes[0], lvn=nodes[1])


def history_fixture():
    # Short artificial sessions isolate missing interior buckets and sample counts.
    history = []
    for i in range(24):
        a, b = 100 + i / 8, 101 - i / 16
        values = [[0, 100, a], [1, a, b], [2, b, 99 + i / 10]]
        history.append([v for v in values if v[0] != 1 or i not in (1, 7)])
    expected = []
    for end in range(len(history)):
        row = []
        for k in range(3):
            returns = []
            for session in history[:end]:
                values = {b: (o, c) for b, o, c in session}
                if k in values and (k == 0 or k - 1 in values):
                    start = values[k][0] if k == 0 else values[k - 1][1]
                    returns.append(log(values[k][1] / start))
            row.append(sqrt(fsum(v * v for v in returns) / len(returns)) if len(returns) >= 20 else None)
        expected.append(row)
    daily = [[103 + i / 4, 98 + (i % 4) / 2, 100 + i / 20] for i in range(23)]
    tr = [h - l if i == 0 else max(h, daily[i - 1][2]) - min(l, daily[i - 1][2])
          for i, (h, l, _) in enumerate(daily)]
    atr = []
    for end in range(len(tr)):
        if end < 14:
            atr.append(None)
        else:
            decay = 13 / 14
            atr.append(fsum(tr[:14]) / 14 * decay ** (end - 14)
                       + fsum(tr[i] * decay ** (end - i - 1) / 14 for i in range(14, end)))
    return dict(history=history, wsd=expected, daily=daily, atr=atr,
                horizon=[[23, 0, 2, sqrt(fsum(v*v for v in expected[23][1:]))], [21, 0, 2, None],
                         [23, 1, 2, None]])


def levels_fixture():
    prior = [[101, 98, 100, 100, 10, 99.5, 2], [103, 100, 102, 102, 20, 102, 0],
             [104, 101, 103, 103, 9, 103, 1], [103, 100, 101, 101, 10, 101.5, 3]]
    today = [[106, 104, 105, 105, 15, 105, 6], [106, 102, 103, 105, 20, 103.5, 12],
             [105, 101, 104, 104, 23, 104, 1], [107, 100, 105, 104, 8, 104, 5]]
    before = [[100, 95, 99, 96, 22, 97, 4], [104, 95, 102, 101, 5, 102, 3],
              [105, 101, 104, 104, 32, 103, 5], [105, 99, 100, 102, 15, 102, 0]]

    def direct(rows):
        return direct_moments([(v, p, m2) for _, _, _, _, v, p, m2 in rows])

    return dict(prior=prior, today=today, before=before, expected={
        "SESSION_VWAP": direct(today[:3]), "PRIOR_SESSION_AVWAP": direct(prior + today[:3]),
        "WEEK_AVWAP": direct(prior + today[:3]), "MONTH_AVWAP": direct(before + prior + today[:3]),
        "pdh_pdl": [104, 98], "orb5": [106, 104], "orb15": [106, 101], "gap": [101, 105],
    })


def outcomes_fixture():
    case = [
        ("ambiguous", [[2, 101, 103, 98, 101], [3, 101, 104, 100, 103], [4, 103, 104, 101, 102]], 1, -1, True),
        ("target_below", [[2, 99, 101, 97, 99], [3, 99, 101, 98, 100], [4, 100, 101, 99, 99]], -1, 1, False),
        ("stop_first", [[2, 100, 101, 97, 99], [3, 99, 103, 99, 102], [4, 102, 103, 100, 101]], 1, -1, False),
        ("wsd_ambiguous", [[2, 100, 103, 97, 100], [3, 100, 101, 99, 100], [4, 100, 101, 99, 100]], 1, -1, True),
        ("unhit", [[2, 100, 101, 99, 100], [3, 100, 101, 99, 100], [4, 100, 101, 99, 100]], 1, 0, False),
        ("missing_after_hit", [[2, 100, 103, 99, 101], [4, 101, 103, 99, 100]], 1, None, None),
        ("early_end", [[2, 100, 103, 99, 101], [3, 101, 102, 98, 99]], 1, None, None),
    ]
    wsd_multiplier = Decimal("1.5")
    entry, bucket_wsd = Decimal(100), Decimal(".02")
    distance = wsd_multiplier * entry * bucket_wsd

    def wsd_barrier(bars, side):
        if {row[0] for row in bars} != {2, 3, 4}:
            return [None, None]
        first = next(((high >= entry + distance, low <= entry - distance)
                      for _, _, high, low, _ in bars if high >= entry + distance or low <= entry - distance), None)
        if first is None:
            return [0, False]
        up, down = first
        return [-1 if up and down else side if up else -side, up and down]

    results = []
    for name, bars, side, stop, ambiguous in case:
        change = (bars[-1][-1] / 100 - 1) * side if stop is not None else None
        bounce = [change / .03, (change - .0002) / .03, (change - .0004) / .03] if change is not None else [None] * 3
        results.append(dict(name=name, bars=bars, direction=side, expected=[*bounce, stop, ambiguous],
                            wsd_expected=wsd_barrier(bars, side)))
    return dict(cases=results, wsd_barrier_multiplier=float(wsd_multiplier),
                wsd_bucket=float(bucket_wsd), disjoint_touch_buckets=[1, 5], touch_band=[98, 99])


def placebo_fixture():
    start = date(2021, 1, 15)
    dates = [(start + timedelta(days=i)).isoformat() for i in range(4)]
    real = [(dates[0], 1.0), (dates[0], 3.0), (dates[1], 13.0),
            (dates[2], None), (dates[3], None)]
    control = [(dates[0], 1.0), (dates[1], 10.0), (dates[1], 8.0), (dates[2], 8.0)]
    expected = []
    for d in dates:
        a = [v for day, v in real if day == d and v is not None]
        b = [v for day, v in control if day == d and v is not None]
        if a and b:
            expected.append([d, fsum(a) / len(a) - fsum(b) / len(b)])
    levels = [96, 97, 98, 104, 99.8, 105]
    donor = [78, 80, 82, 86]
    mirrors = {200 - x for x in levels if abs(x - 100) * 8 >= 18}
    transfers = {float(Decimal(100) + Decimal(x - 80) * Decimal("1.5")) for x in donor}
    safe = lambda x: min(abs(x - level) for level in levels) > .3
    # Sign and magnitude are those of the donor gap; the recipient's previous
    # close sets its origin. Use exact fractions for the recovered price levels.
    gap = dict(prior_close=96, donor_fill=76, donor_open=80, donor_atr=4, opening=100, atr=6)
    shift = Decimal(gap["donor_open"] - gap["donor_fill"]) / Decimal(gap["donor_atr"]) * gap["atr"]
    gap["expected"] = {"GAP_EDGE": float(gap["prior_close"] + shift), "GAP_FILL": float(gap["opening"] - shift)}
    return dict(real=real, control=control, expected=expected, real_levels=levels, gap_transfer=gap,
                mirror=sorted(filter(safe, mirrors)), donor=donor, donor_open=80, donor_atr=4,
                transfer=sorted(filter(safe, transfers)), destination_open=100, destination_atr=6)


def build_fixture():
    invalids = [[0, None, None, 0, None, None], [None, 10, 0, 3, 12, 0],
                [5, 10, -1, 3, 12, 0], [5, None, 1, 3, 12, 0]]
    valid = [[4, 102, 6, 7, 106, 10], [0, None, None, 12, 14, 1],
             [1, 10000, .2, .01, 10002, .001], [7, 42, 0, 10, 42, 0]]
    moments = [[xs, direct_moments((xs[:3], xs[3:]))] for xs in valid + invalids]
    rows = [[101, 100, 0], [111, 120, 0.3], [102, 42, 0.5], [115, 40, 0], [103, 21, 0]]
    # Symmetry around an exact bin edge partitions an arbitrarily narrow Gaussian in half.
    edge = dict(rows=[[100, 1, 1e-34]], width=1, bins=[[99, .5], [100, .5]])
    edge_moments = {"single_sigma": 1e200, "small_population_cross_m2": 1e100}
    reopen, point = Decimal(200), Decimal("200.015")
    step = reopen / 2000
    poc = ((point / step).to_integral_value(rounding=ROUND_FLOOR) + Decimal(".5")) * step
    return dict(holdout_access=False, oos_access=False, max_pit_date="2026-05-27",
                post_split_profile=dict(open=float(reopen), point=float(point), poc=float(poc)),
                edge_profile=edge, edge_moments=edge_moments,
                moments=moments, split=dict(raw=[10, 50, 20], factor=4, adjusted=[2.5, 200, 80],
                previous=200, ratio=4, previous_in_today=50, unsafe=None),
                history=history_fixture(), profile=dict(rows=rows, width=1, expected=gaussian_profile(rows, 1)),
                levels=levels_fixture(), outcomes=outcomes_fixture(), placebos=placebo_fixture())


if __name__ == "__main__":
    fixture = Path(__file__).resolve().parents[1] / "fixtures/v2_3_intra_zones_core_reference.json"
    fixture.write_text(json.dumps(build_fixture(), allow_nan=False, indent=2, sort_keys=True) + "\n",
                       encoding="utf-8", newline="\n")
    print("Generated fixtures/v2_3_intra_zones_core_reference.json")
