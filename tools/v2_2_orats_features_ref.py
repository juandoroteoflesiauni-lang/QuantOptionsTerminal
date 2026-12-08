"""Generate the independent stdlib reference for ORATS-VRP-V2 P1."""

import json
import math
from pathlib import Path


def finite(value):
    number = float(value) if value is not None else math.nan
    return number if math.isfinite(number) else math.nan


def positive(value):
    number = finite(value)
    return number if number > 0 else math.nan


def asinh(value):
    magnitude = abs(value)
    # Rationalize sqrt(1+x*x)-1 before adding it to |x| inside log1p.
    return math.copysign(math.log1p(magnitude + magnitude**2 / (math.hypot(1, magnitude) + 1)), value)


def realized_window(rv, end, width):
    start = end + 1 - width
    if start < 0:
        return math.nan
    observations = [positive(rv[j]) for j in range(start, end + 1)]
    return sum(observations) / width


def log_premium(iv, rv, basis):
    # Convert the IV to daily volatility and compare it to daily realized volatility.
    daily_iv = positive(iv) / math.sqrt(basis)
    return math.log(daily_iv / math.sqrt(positive(rv))) * 2


def feature_reference(inputs):
    rows = []
    rv = inputs["rv_total"]
    for i in range(len(rv)):
        cores = inputs["cores"].get(str(i), {})
        summaries = inputs["summaries"].get(str(i), {})
        wham = inputs["wham"].get(str(i), {})
        iv = positive(cores.get("or_iv_xern_20d_dec"))
        raw_iv = positive(wham.get("iv_d5"))
        exmacro_iv = positive(wham.get("ivExMacro_d5"))
        raw_trading_iv = raw_iv / math.sqrt(365) * math.sqrt(252)
        exmacro_trading_iv = exmacro_iv / math.sqrt(365) * math.sqrt(252)
        rv20 = realized_window(rv, i, 20)
        rv5 = realized_window(rv, i, 5)
        row = {
            "or_iv_xern_20d_dec": iv,
            "ln_iv_xern_20d_daily": math.log(iv**2 / 252),
            "rv_20d_mean": rv20,
            "rv_5d_mean": rv5,
            "log_vrp_20d": log_premium(iv, rv20, 252),
            "wham_iv_d5_252": raw_trading_iv,
            "wham_iv_exmacro_d5_252": exmacro_trading_iv,
            "log_vrp_5d_wham_exmacro": log_premium(exmacro_iv, rv5, 365),
            "log_vrp_5d_wham_raw": log_premium(raw_iv, rv5, 365),
            "wham_implied_vs_hv_d5": raw_trading_iv / positive(wham.get("hv_d5")),
        }
        for name in ("contango", "r_slp_30", "skewing"):
            value = finite(summaries.get(name))
            row[name] = value
            row[f"asinh_{name}"] = asinh(value)
        rows.append(row)
    return {key: [row[key] for row in rows] for key in rows[0]}


def r7(ordered, fraction):
    rank = 1 + fraction * (len(ordered) - 1)
    lower = math.floor(rank)
    upper = math.ceil(rank)
    if lower == upper:
        return ordered[lower - 1]
    return (upper - rank) * ordered[lower - 1] + (rank - lower) * ordered[upper - 1]


def regime_reference(case):
    result = {name: [] for name in ("p25", "p75", "zscore", "regime", "history_count")}
    prior = []
    for raw_premium, raw_contango in zip(case["log_vrp"], case["contango"], strict=True):
        premium, contango = finite(raw_premium), finite(raw_contango)
        ordered = sorted(value for value in prior if math.isfinite(value))
        count = len(ordered)
        low = high = zscore = math.nan
        regime = "UNAVAILABLE"
        if count >= case["min_history"]:
            low, high = r7(ordered, 0.25), r7(ordered, 0.75)
            if math.isfinite(premium) and ordered[0] != ordered[-1]:
                magnitude = max(abs(ordered[0]), abs(ordered[-1]))
                normalized = [value / magnitude for value in ordered]
                mean = math.fsum(normalized) / count
                population_variance = math.fsum((value - mean)**2 for value in normalized) / count
                zscore = (premium / magnitude - mean) / math.sqrt(population_variance)
            if math.isfinite(premium) and math.isfinite(contango):
                if premium < 0 and contango < 0:
                    regime = "STRESS_INVERTED"
                elif premium < low:
                    regime = "COMPRESSED_VRP"
                elif premium > high:
                    regime = "ELEVATED_VRP"
                else:
                    regime = "NEUTRAL_VRP"
        for key, value in zip(result, (low, high, zscore, regime, count), strict=True):
            result[key].append(value)
        prior.append(premium)
        if case["history_window"] is not None and len(prior) > case["history_window"]:
            prior.pop(0)
    return result


def fixture():
    rv = [0.00002 + (i % 7) * 0.000003 for i in range(63)]
    for index, invalid in ((28, None), (35, 0.0), (41, "-inf")):
        rv[index] = invalid
    inputs = {
        "rv_total": rv,
        "cores": {str(i): {"or_iv_xern_20d_dec": value} for i, value in (
            (0, 0.138), (18, 0.16), (19, 0.18), (20, -0.0662), (21, 0.0),
            (22, "+inf"), (23, 0.29), (25, None), (26, "-inf"), (27, 0.18), (28, 0.2),
            (60, 0.19), (61, 0.19),
        )},
        "summaries": {
            "0": {"contango": -30.70, "r_slp_30": 1.0e-10, "skewing": 0.0},
            "19": {"contango": 29.41, "r_slp_30": -2.6, "skewing": 1.3},
            "20": {"contango": 0.0, "r_slp_30": "+inf", "skewing": "-inf"},
            "22": {"contango": None, "r_slp_30": -0.25, "skewing": 0.325},
            "27": {"contango": -0.4, "r_slp_30": "-inf", "skewing": 1.73},
        },
        "wham": {str(i): dict(zip(("iv_d5", "ivExMacro_d5", "hv_d5", "impliedVsRealized_d5"),
                                  values, strict=True)) for i, values in (
            (3, (0.13, 0.12, 0.10, 1.08)),
            (4, (0.1809, 0.142, 0.1755, 0.86)),
            (5, (0.181, 0.14, 0.0, None)),
            (19, (0.18, 0.16, 0.13, 1.15)),
            (20, (-0.11, 0.14, -0.14, None)),
            (21, (0.22, 0.0, 0.13, None)),
            (22, ("+inf", "-inf", 0.17, None)),
            (23, (0.16, 0.18, "+inf", None)),
            (27, (0.16, 0.15, 0.21, 0.63)),
            (28, (0.18, 0.155, 0.22, 0.68)),
            (32, (0.187, 0.152, 0.22, 0.71)),
            (33, (0.20, 0.155, 0.19, 0.87)),
            (37, (0.145, 0.12, 0.22, 0.55)),
            (46, (0.14, 0.121, 0.117, 0.99)),
        )},
    }
    premiums = [-1.0, -1.0, -1.0, -3.0, -4.0, 2.0, None, "+inf", -0.5, -0.75, 3.0, "-inf", 0.3]
    contango = [-0.5, -0.5, 0.0, 0.0, -0.01, 0.3, 0.0, 0.0, None, "+inf", 0.0, 0.3, "-inf"]
    cases = {
        "expanding": dict(log_vrp=premiums, contango=contango, min_history=2, history_window=None),
        "rolling": dict(log_vrp=premiums, contango=contango, min_history=2, history_window=4),
        "constant_decimal": dict(log_vrp=[0.1] * 8 + [0.2], contango=[0.0] * 9,
                                 min_history=8, history_window=None),
        "quartile_ties": dict(log_vrp=[0.0, 4.0, 1.0, 2.5], contango=[0.0] * 4,
                              min_history=2, history_window=2),
        "wide_finite_history": dict(log_vrp=[-1.6e308, 1.6e308, 0, 1.6e308], contango=[0.0] * 4,
                                    min_history=2, history_window=None),
        "tiny_finite_history": dict(log_vrp=[-1e-200, 1e-200, 1e-200], contango=[0.0] * 3,
                                    min_history=2, history_window=None),
    }
    forecast = [
        {"iv": iv, "rv": daily, "basis": basis, "value": log_premium(iv, daily, basis)}
        for iv, daily, basis in ((0.25, 0.00015, 252), (0.1809, 0.0001, 365), (0.6, 0.0007, 360),
                                 (-0.0662, 0.00015, 252), (0.0, 0.00015, 252), ("+inf", 0.1, 252),
                                 (0.18, 0, 365), (0.18, -0.01, 365), (0.18, "-inf", 365),
                                 (None, 0.00015, 252), (0.18, None, 252))
    ]
    return {
        "features": {"inputs": inputs, "expected": feature_reference(inputs)},
        "forecast": forecast,
        "regimes": {name: {"inputs": case, "expected": regime_reference(case)} for name, case in cases.items()},
    }


def json_safe(value):
    if isinstance(value, dict):
        return {key: json_safe(item) for key, item in value.items()}
    if isinstance(value, list):
        return [json_safe(item) for item in value]
    return None if isinstance(value, float) and not math.isfinite(value) else value


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_orats_features_reference.json"
    content = json.dumps(json_safe(fixture()), allow_nan=False, sort_keys=True, indent=2) + "\n"
    path.write_text(content, encoding="utf-8", newline="\n")
