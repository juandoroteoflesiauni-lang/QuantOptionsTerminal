"""Generate independent NYSE-grid feature and target fixtures with Python's stdlib."""

from __future__ import annotations

import json
import math
from datetime import date, timedelta
from pathlib import Path
from statistics import mean


EARLY = "2021-11-26"
SPLIT = "2021-11-10"
UNVERIFIED = "2021-12-15"
GAP = "2021-12-10"
MISSING_BUCKET = "2021-12-07"
ZERO = "2021-11-18"
UP_ONLY = "2022-01-31"
OVERNIGHT_ONLY = "2022-02-01"
MODES = ("primary", "full_minutes", "exclude_early_close")


def fixture_sessions():
    # The dates and holidays here are test inputs for this three-month example.
    closed = {"2021-11-25", "2021-12-24", "2022-01-17"}
    start = date(2021, 10, 4)
    return [day.isoformat() for offset in range(121)
            if (day := start + timedelta(days=offset)).weekday() < 5 and day.isoformat() not in closed]


def make_fixture_observations(days):
    result = {}
    prior_close = None
    factor = 1.0
    for i, day in enumerate(days):
        if day == GAP:
            prior_close = None
            continue
        ratio = 2.0 if day == SPLIT else 1.0
        factor *= ratio
        status = "SAFE_VERIFIED" if ratio == 2.0 else "NO_SPLIT"
        if day == UNVERIFIED:
            ratio, status = None, "UNVERIFIED_SPLIT"
        expected = 42 if day == EARLY else 78
        gap = 0 if day in (ZERO, SPLIT) else 0.002 * (i % 7 - 3)
        if day == OVERNIGHT_ONLY:
            gap = 0.004
        opening = 100.0 / factor if prior_close is None else prior_close * (1 + gap) / (ratio or 1.0)
        close = opening
        bars = []
        for k in range(expected):
            price = close
            if day in (ZERO, OVERNIGHT_ONLY):
                change = 0.0
            elif day == UP_ONLY:
                change = 0.0002
            elif day == "2021-10-20":
                change = -0.0002
            else:
                change = 0.00009 * ((i + 3 * k) % 11 - 5)
            close = price * (1 + change)
            if day == MISSING_BUCKET and k == 11:
                continue
            high = max(price, close) * (1.0 if day == ZERO else 1.0001)
            low = min(price, close) * (1.0 if day == ZERO else 0.9999)
            minutes = 4 if day == "2021-11-17" and k == 7 else 5
            bars.append([k, price, high, low, close, float(80 + i + k), minutes])

        quality = len(bars) == expected
        overnight = prior_close is not None and ratio is not None
        # Record catalog values from the raw tape. The feature oracle below uses
        # adjusted prices and evaluates histories separately from this tape builder.
        marks = [bars[0][1], *(bar[4] for bar in bars)]
        variance = math.fsum(math.log(b / a)**2 for a, b in zip(marks, marks[1:])) if quality else None
        overnight_sq = math.log(opening * ratio / prior_close)**2 if overnight else None
        rv_total = variance + overnight_sq if variance is not None and overnight_sq is not None else None
        result[day] = {
            "factor": factor, "ratio": ratio, "status": status, "bars": bars,
            "rv": [quality, quality and all(bar[6] == 5 for bar in bars), day == EARLY,
                   overnight, variance, overnight_sq, rv_total],
        }
        prior_close = bars[-1][4]
    return result


def oracle(days, observations, mode):
    rv, positives, negatives, intraday, overnight, close_returns = [], [], [], [], [], []
    adjusted_closes, atr_proxy, range_history, admission = [], [], [], []
    for i, day in enumerate(days):
        row = observations.get(day)
        usable = row is not None and row["status"] in ("NO_SPLIT", "SAFE_VERIFIED")
        previous_close = adjusted_closes[-1] if i else None
        previous_row = observations.get(days[i - 1]) if i else None
        atr_variance = None
        if usable:
            bars, factor = row["bars"], row["factor"]
            high = max(bar[2] * factor for bar in bars)
            low = min(bar[3] * factor for bar in bars)
            adjusted_close = bars[-1][4] * factor
            width = high - low if previous_close is None else max(high, previous_close) - min(low, previous_close)
            range_history.append(width)
            if len(range_history) >= 14:
                recent = range_history[14:]
                decay = 13 / 14
                weighted_seed = mean(range_history[:14]) * decay**len(recent)
                weighted_tail = math.fsum(tr * decay**lag / 14 for lag, tr in enumerate(reversed(recent)))
                atr_variance = ((weighted_seed + weighted_tail) / adjusted_close)**2
        else:
            adjusted_close = None
            range_history.clear()
        adjusted_closes.append(adjusted_close)
        atr_proxy.append(atr_variance)

        admit = (usable and row["rv"][0] and (mode != "full_minutes" or row["rv"][1])
                 and (mode != "exclude_early_close" or day != EARLY))
        admission.append(admit)
        rs_up = rs_down = rth = on_sq = total = cc = None
        if admit:
            bars = row["bars"]
            edges = [bars[0][1], *[bar[4] for bar in bars]]
            increments = [math.log(price) - math.log(prev) for prev, price in zip(edges, edges[1:])]
            rs_up = math.fsum(step**2 for step in increments if step > 0)
            rs_down = math.fsum(step**2 for step in increments if step < 0)
            rth = rs_up + rs_down
            if row["rv"][3] and previous_row is not None:
                previous_mark = previous_row["bars"][-1][4] * previous_row["factor"]
                gap = math.log(edges[0] * row["factor"]) - math.log(previous_mark)
                on_sq = gap**2
                cc = math.log(adjusted_close) - math.log(previous_mark)
                if row["rv"][6] is not None:
                    total = rth + on_sq
        rv.append(total)
        positives.append(rs_up)
        negatives.append(rs_down)
        intraday.append(rth)
        overnight.append(on_sq)
        close_returns.append(cc)

    positive_rv = [v if v is not None and v > 0 else None for v in rv]

    def trailing(series, i, width, aggregate=mean):
        subset = series[max(0, i + 1 - width):i + 1]
        return aggregate(subset) if len(subset) == width and None not in subset else None

    def log_value(value):
        return math.log(value) if value is not None and value > 0 else None

    def ratio(value, denominator):
        return value / denominator if value is not None and denominator is not None and denominator > 0 else None

    def downside(value, denominator):
        return ratio(min(0, value), math.sqrt(denominator)) if value is not None and denominator is not None else None

    asymmetry = [n - p if n is not None else None for p, n in zip(positives, negatives)]
    features = []
    for i, total in enumerate(positive_rv):
        week = trailing(positive_rv, i, 5)
        features.append([
            log_value(total), log_value(week), log_value(trailing(positive_rv, i, 22)),
            ratio(asymmetry[i], intraday[i]), ratio(trailing(asymmetry, i, 5), trailing(intraday, i, 5)),
            ratio(overnight[i], total), ratio(trailing(overnight, i, 5), week),
            downside(close_returns[i], total),
            downside(trailing(close_returns, i, 5, math.fsum), trailing(positive_rv, i, 5, math.fsum)),
        ])

    targets = {}
    for horizon in (2, 5):
        series = []
        for i in range(len(days)):
            future = rv[i + 1:i + 1 + horizon]
            if len(future) < horizon:
                reason = "CENSORED_BOUNDARY_CUTOFF"
            elif None in future:
                reason = "CENSORED_INELIGIBLE_FUTURE_SESSION"
            elif min(future) <= 0:
                reason = "CENSORED_NONPOSITIVE_TARGET"
            else:
                reason = None
            value = mean(future) if reason is None else None
            series.append([value, reason is None, i + horizon, reason])
        targets[str(horizon)] = series

    return {
        "admitted": admission, "c_c": features, "rs_pos": positives, "rs_neg": negatives,
        "atr14_var_proxy": atr_proxy, "rw21_rv": [trailing(positive_rv, i, 21) for i in range(len(days))],
        "targets": targets,
    }


def main():
    days = fixture_sessions()
    observations = make_fixture_observations(days)
    expected = {mode: oracle(days, observations, mode) for mode in MODES}
    compact = {"allow_nan": False, "separators": (",", ":")}
    chunks = [
        '{\n  "dates": ' + json.dumps(days, **compact),
        '  "observations": {\n' + ',\n'.join(
            f'    {json.dumps(day)}: {json.dumps(row, **compact)}' for day, row in observations.items()
        ) + '\n  }',
        '  "expected": {\n' + ',\n'.join(
            f'    {json.dumps(mode)}: {json.dumps(values, **compact)}' for mode, values in expected.items()
        ) + '\n  }\n}\n',
    ]
    output = Path(__file__).resolve().parents[1] / "fixtures" / "v2_1_intraday_features_reference.json"
    output.write_text(',\n'.join(chunks), encoding="utf-8", newline="\n")
    print(f"Generated {len(days)} NYSE sessions and {len(MODES)} admission modes in fixtures/{output.name}")


if __name__ == "__main__":
    main()
