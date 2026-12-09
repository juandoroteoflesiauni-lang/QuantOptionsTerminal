"""Independent stdlib reference for the v2-2 runtime bridge using artificial bars only."""
import argparse
from datetime import date
import hashlib
import json
import math
from pathlib import Path
from statistics import NormalDist, quantiles

FIRST = 1779912000
PRODUCTION = 1795554000
DAY = 86_400
QUANTILE_GRID = (0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95)
FIELDS = ("rv5mIntraday", "bv5m", "rOvernightSq", "rv5mTotal", "jump5m",
          "closeReturn", "rsPlus", "rsMinus")
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/v22_runtime_bridge_reference.json"
FROZEN_FIXTURE = FIXTURE.with_name("v2_2_promoted_ts_reference.json")


def data(closes=None):
    # Artificial exchange with a four-bucket day and one shorter session.
    if closes is None:
        closes = [FIRST - DAY * back for back in reversed(range(64))]
        closes.extend([FIRST + DAY, PRODUCTION])
    calendar, bars, daily, orats = [], [], [], []
    for i, end in enumerate(closes):
        moves = (0.37, -0.23, 0.18, -0.31) if i != 10 else (0.37, -0.23)
        start = end - 300 * len(moves)
        calendar.append({"open": start, "close": end})
        opened = 100 + i * 0.07 + (-1) ** i * 0.39
        prices = [opened] + [opened + move * (1 + 0.12 * (i % 8)) for move in moves]
        for j, (left, right) in enumerate(zip(prices, prices[1:])):
            bars.append([start + j * 300, left, right])
        bars.append([end, prices[-1], prices[-1] * 2])  # extended, outside RTH
        daily.append([(start // DAY) * DAY, prices[0], prices[-1]])
        orats.append({
            "effectiveAtUtcSec": start,
            "orIvXern20dDec": 0.31 + 0.007 * (i % 10) if i < 63 else 0.8,
            "contango": 0.022, "rSlp30": -0.018, "skewing": 0.047,
        })
    return calendar, bars, daily, orats


def rollup(calendar, bars, daily):
    """Build each complete session's price ladder and then evaluate its moments."""
    by_date = {time // DAY: close for time, _, close in daily}
    by_time = {time: (opened, close) for time, opened, close in bars}
    answer = []
    for i, session in enumerate(calendar):
        grid = range(session["open"], session["close"], 300)
        if not all(time in by_time for time in grid):
            answer.append(dict.fromkeys(FIELDS))
            continue
        opened = by_time[grid.start][0]
        prices = [opened] + [by_time[time][1] for time in grid]
        returns = [math.log(right / left) for left, right in zip(prices, prices[1:])]
        rv = math.fsum(r * r for r in returns)
        pair_count = len(returns) - 1
        bv = math.pi * len(returns) * math.fsum(
            abs(left * right) for left, right in zip(returns, returns[1:])
        ) / (2 * pair_count)
        prior = by_date.get(calendar[i - 1]["open"] // DAY) if i else None
        overnight = math.log(opened / prior) ** 2 if prior else None
        answer.append(dict(zip(FIELDS, [
            rv, bv, overnight, rv + overnight if overnight is not None else None,
            max(rv - bv, 0), math.log(prices[-1] / prior) if prior else None,
            math.fsum(r * r for r in returns if r > 0),
            math.fsum(r * r for r in returns if r < 0),
        ])))
    return answer


def premiums(rows, orats):
    result = []
    for end in range(1, len(rows) + 1):
        tail = [row["rv5mTotal"] for row in rows[max(0, end - 20):end]]
        iv = orats[end - 1]["orIvXern20dDec"]
        if len(tail) != 20 or not 0 < iv <= 1e6 or any(x is None or x <= 0 for x in tail):
            result.append(None)
        else:
            result.append(math.log((iv * iv / 252) / (math.fsum(tail) / 20)))
    return result


def regime(series, contango):
    history = [value for value in series[:-1] if value is not None]
    current = series[-1]
    if len(history) < 40 or current is None or abs(contango) > 1e6:
        return "UNAVAILABLE"
    low, _, high = quantiles(history, n=4, method="inclusive")
    if current < 0 and contango < 0:
        return "STRESS_INVERTED"
    if current < low:
        return "COMPRESSED_VRP"
    if current > high:
        return "ELEVATED_VRP"
    return "NEUTRAL_VRP"


def predictor_vector(history, summary):
    rv = [row["rv5mTotal"] for row in history[-22:]]
    last = history[-1]
    tail = history[-5:]

    def asymmetry(row):
        return row["rsMinus"] - row["rsPlus"]

    return [
        math.log(rv[-1]),
        math.log(math.fsum(rv[-5:]) / 5),
        math.log(math.fsum(rv) / 22),
        asymmetry(last) / last["rv5mIntraday"],
        math.fsum(map(asymmetry, tail)) / math.fsum(row["rv5mIntraday"] for row in tail),
        last["rOvernightSq"] / rv[-1],
        math.fsum(row["rOvernightSq"] for row in tail) / math.fsum(rv[-5:]),
        min(last["closeReturn"], 0) / math.sqrt(rv[-1]),
        min(math.fsum(row["closeReturn"] for row in tail), 0) / math.sqrt(math.fsum(rv[-5:])),
        2 * math.log(summary["orIvXern20dDec"] / math.sqrt(252)),
        *(math.asinh(summary[field]) for field in ("contango", "rSlp30", "skewing")),
    ]


def horizon_forecast(snapshot, vector, level):
    """Independent log-domain inference from fixed calibration constants."""
    centered = frozenset(snapshot["centeredCols"])
    terms = []
    for i, (feature, mean, scale, beta) in enumerate(zip(
        vector, snapshot["featureMean"], snapshot["featureStd"], snapshot["beta"][1:], strict=True
    )):
        shift = level if i in centered else 0.0
        terms.append(beta * (feature - mean - shift) / scale if scale else 0.0)
    daily = math.exp(math.fsum([snapshot["beta"][0], level, *terms]))
    horizon = snapshot["horizon"]
    sigma = math.sqrt(daily * horizon)
    spot = 100.0
    normal = NormalDist()
    points = []
    for probability in QUANTILE_GRID:
        log_return = normal.inv_cdf(probability) * sigma
        points.append({"probability": probability, "log_return": log_return, "price": spot * math.exp(log_return)})
    barrier_distance = math.log(spot * math.exp(sigma) / spot)
    bgk = math.erfc((barrier_distance / sigma + 0.5825971579390107 / math.sqrt(horizon)) / math.sqrt(2))
    return {"dailyVarianceForecast": daily, "horizonSigma": sigma, "annualizedVol": math.sqrt(252 * daily),
            "gauss": points, "bgk": bgk}


def forecast_pair(snapshots, vintage, vector, level):
    return {horizon: horizon_forecast(params, vector, level) for horizon, params in snapshots[vintage].items()}


def vrp_regime_vectors(rows, orats, snapshots, level):
    past = [value for value in premiums(rows, orats)[:-1] if value is not None]
    lower, middle, upper = quantiles(past, n=4, method="inclusive")
    rv20 = math.fsum(row["rv5mTotal"] for row in rows[-20:]) / 20
    scenarios = {
        "ELEVATED_VRP": (upper + 0.8, 0.022, len(rows)),
        "NEUTRAL_VRP": (middle, 0.022, len(rows)),
        "COMPRESSED_VRP": (lower - 0.8, 0.022, len(rows)),
        "STRESS_INVERTED": (min(-0.4, lower), -0.022, len(rows)),
        "UNAVAILABLE": (middle, 0.022, 39),
    }
    result = []
    for expected, (premium, contango, depth) in scenarios.items():
        iv = math.sqrt(math.exp(premium) * 252 * rv20)
        last = {**orats[-1], "orIvXern20dDec": iv, "contango": contango}
        history = [*orats[-depth:-1], last]
        log_vrp = premiums(rows[-depth:], history)
        label = regime(log_vrp, contango)
        if label != expected:
            raise ValueError(f"VRP fixture missed {expected}: {label}")
        vector = predictor_vector(rows, last)
        result.append({"iv": iv, "contango": contango, "depth": depth, "expectedRegime": label,
                       "featureVector": vector,
                       "forecasts": forecast_pair(snapshots, "V22_PRODUCTION_2026_11_24", vector, level)})
    return result


def evaluate_cases(calendar, rows, orats, snapshots):
    definitions = {
        "abstain": (FIRST - 1, "US_INDEX", 1, False, False, False),
        "firstVintage": (FIRST, "US_INDEX", 1, False, False, False),
        "lastPreProduction": (PRODUCTION - 1, "US_INDEX", 1, False, False, False),
        "production": (PRODUCTION, "US_INDEX", 1, False, False, False),
        "byma": (FIRST - 1, "BYMA_LITE", 1, False, False, False),
        "short": (FIRST, "US_INDEX", 1, False, False, True),
        "missingOrats": (PRODUCTION, "US_INDEX", 1, False, True, False),
        "staleFlag": (PRODUCTION, "US_INDEX", 1, True, False, False),
        "staleAge": (PRODUCTION, "US_INDEX", 2, False, False, False),
    }
    result = {}
    for name, (when, universe, age, stale, missing, short) in definitions.items():
        vintage, level, label = None, None, "UNAVAILABLE"
        vector = None
        if universe == "BYMA_LITE":
            status, reason, badge = "NOT_SUPPORTED", "BYMA_LITE", "NOT_SUPPORTED"
        elif when < FIRST:
            status, reason, badge = "PRE_HOLDOUT_ABSTAIN", "BEFORE_FIRST_VINTAGE", "ABSTAIN"
        else:
            cutoff = PRODUCTION if when >= PRODUCTION else FIRST
            vintage = "V22_PRODUCTION_2026_11_24" if cutoff == PRODUCTION else "V22_PRE_HOLDOUT_2026_05_28"
            count = sum(day["close"] <= when for day in calendar)
            frozen = [
                math.log(row["rv5mTotal"]) for day, row in zip(calendar, rows)
                if day["close"] <= cutoff and row["rv5mTotal"] is not None
            ]
            if not short:
                level = math.fsum(frozen) / len(frozen)
            if short or len(frozen) < 22:
                status, reason, badge = "INSUFFICIENT_HISTORY", "MISSING_RV_HISTORY", "INSUFFICIENT"
            elif stale or age > 1:
                status, reason, badge = "DEGRADED", "STALE_ORATS", "STALE"
            else:
                label = regime(premiums(rows[:count], orats[:count]), orats[count - 1]["contango"])
                status, reason, badge = (
                    ("DEGRADED", "MISSING_ORATS_FEATURES", "UNAVAILABLE") if missing else ("VALID", "OK", "VALID")
                )
        if status == "VALID":
            vector = predictor_vector(rows[:count], orats[count - 1])
        result[name] = {
            "featureVector": vector,
            "forecasts": forecast_pair(snapshots, vintage, vector, level) if vector is not None else None,
            "input": {"asOfUtc": when, "universe": universe, "ivAgeSessions": age,
                      "stalenessFlag": stale, "missing": missing, "short": short},
            "expected": {"status": status, "reasonCode": reason, "vintageKey": vintage,
                         "symbolLogVarLevel": level, "regimeLabel": label,
                         "stalenessFlag": status != "VALID", "sampleQualityBadge": badge},
        }
    return result


def single_horizon_overflow(rows, orats):
    """Find a level making just one frozen prediction exceed binary64 range."""
    frozen = json.loads(FROZEN_FIXTURE.read_bytes())["seed"]["snapshots"]["V22_PRODUCTION_2026_11_24"]
    extreme_iv = 1e-240
    vector = predictor_vector(rows, {**orats[-1], "orIvXern20dDec": extreme_iv})

    def available(snapshot, level):
        centered = frozenset(snapshot["centeredCols"])
        terms = [
            coefficient * ((x - (level if i in centered else 0) - mean) / scale if scale else 0)
            for i, (x, mean, scale, coefficient) in enumerate(zip(
                vector, snapshot["featureMean"], snapshot["featureStd"], snapshot["beta"][1:], strict=True
            ))
        ]
        try:
            variance = math.exp(math.fsum([snapshot["beta"][0], *terms])) * math.exp(level)
        except OverflowError:
            return False
        scaled = variance * snapshot["horizon"]
        return math.isfinite(scaled) and scaled > 0

    for level in range(-20, 200, 10):
        valid_horizons = [int(h) for h, snapshot in frozen.items() if available(snapshot, level)]
        if len(valid_horizons) == 1:
            return {"level": level, "orIvXern20dDec": extreme_iv, "featureVector": vector,
                    "finiteHorizon": valid_horizons[0],
                    "status": "UNAVAILABLE", "reasonCode": "NON_FINITE_FORECAST", "h2": None, "h5": None}
    raise ValueError("The synthetic fixture must isolate a one-horizon range error")


def post_calibration(snapshots, level):
    epoch = date(1970, 1, 1)
    close = (date(2027, 3, 15) - epoch).days * DAY + 20 * 3600
    times = [close - DAY * back for back in reversed(range(66))]
    calendar, bars, daily, orats = data(times)
    rows = rollup(calendar, bars, daily)
    label = regime(premiums(rows, orats), orats[-1]["contango"])
    vector = predictor_vector(rows, orats[-1])
    return {
        "asOfUtc": close, "calendar": calendar, "bars": bars, "dailyBars": daily, "oratsHistory": orats,
        "knownSymbol": "QQQ", "unsupportedSymbol": "OUTSIDE_US_FULL",
        "knownStatus": "VALID", "unsupportedStatus": "NOT_SUPPORTED",
        "unsupportedReason": "SYMBOL_LEVEL_UNAVAILABLE", "regimeLabel": label,
        "overflow": single_horizon_overflow(rows, orats), "level": level,
        "forecasts": forecast_pair(snapshots, "V22_PRODUCTION_2026_11_24", vector, level),
        "regimes": vrp_regime_vectors(rows, orats, snapshots, level),
    }


def render():
    from gen_v22_symbol_levels import read_frozen

    snapshots = json.loads(FROZEN_FIXTURE.read_bytes())["seed"]["snapshots"]
    level = read_frozen()["V22_PRODUCTION_SYMBOL_LEVELS"]["QQQ"]
    calendar, bars, daily, orats = data()
    rows = rollup(calendar, bars, daily)
    missing_bar = calendar[8]["open"] + 300
    missing_session = calendar[9]
    daily_gap = missing_session["open"] // DAY
    incomplete = [
        row for row in bars
        if row[0] != missing_bar and not missing_session["open"] <= row[0] < missing_session["close"]
    ]
    gap_rows = rollup(calendar, incomplete, [row for row in daily if row[0] // DAY != daily_gap])
    bgk_by_horizon = {
        str(horizon): math.erfc((1 + 0.5825971579390107 / math.sqrt(horizon)) / math.sqrt(2))
        for horizon in (2, 5)
    }
    return {
        "calendar": calendar, "bars": bars, "dailyBars": daily, "oratsHistory": orats,
        "rollup": rows, "gapRollup": gap_rows, "missingBar": missing_bar, "missingSession": missing_session,
        "logVrp": premiums(rows, orats), "cases": evaluate_cases(calendar, rows, orats, snapshots),
        "bgk1Sigma": bgk_by_horizon, "zeroDto": abs(-0.0), "quantiles": QUANTILE_GRID,
        "postCalibration": post_calibration(snapshots, level),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--out", type=Path, default=FIXTURE)
    args = parser.parse_args()
    fixture = render()
    raw = (json.dumps(fixture, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n").encode()
    if args.check:
        if raw != args.out.read_bytes():
            raise SystemExit("FAIL: v2-2 runtime bridge fixture differs byte for byte")
    else:
        args.out.write_bytes(raw)
    print(f"PASS: {len(fixture['cases'])} runtime cases; {len(fixture['postCalibration']['regimes'])} VRP regimes; "
          f"strict JSON LF; sha256={hashlib.sha256(raw).hexdigest()}")


if __name__ == "__main__":
    main()
