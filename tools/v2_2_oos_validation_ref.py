"""Independent standard-library fixtures for P3 statistical and causal boundaries."""

import json
import math
from pathlib import Path
from statistics import NormalDist


def holm(values):
    if any(value in ("+inf", "-inf") for value in values):
        return {"error": "ValueError"}
    finite = sorted((value, index) for index, value in enumerate(values) if value is not None)
    answer = [None] * len(values)
    previous = 0.0
    for rank, (value, index) in enumerate(finite):
        previous = min(1.0, max(previous, (len(values) - rank) * value))
        answer[index] = previous
    return answer


def vol_path(variance, next_log_returns, bps):
    weight, turnover, net = [], [], []
    previous = 0.0
    for forecast, log_return in zip(variance, next_log_returns, strict=True):
        exposure = min(2.0, 0.1 / math.sqrt(forecast * 252)) if forecast and forecast > 0 else 0.0
        change = abs(exposure - previous)
        cost = change * bps / 10000
        weight.append(exposure)
        turnover.append(change)
        net.append(exposure * math.expm1(log_return) - cost if log_return is not None
                   else (None if exposure else -cost))
        previous = exposure
    return {"weight": weight, "turnover": turnover, "net": net,
            "abstained": [not value or value <= 0 for value in variance]}


def mean(values):
    return math.fsum(values) / len(values)


def bartlett_se(scores, lag):
    observed = [score for score in scores if score is not None]
    center = mean(observed)
    padded = [0.0 if score is None else score - center for score in scores]
    # Expanding the symmetric Bartlett quadratic form avoids the production autocovariance loop.
    quadratic = math.fsum(
        a * b * (1 - abs(i - j) / (lag + 1)) for i, a in enumerate(padded)
        for j, b in enumerate(padded) if abs(i - j) <= lag
    )
    return math.sqrt(quadratic) / len(observed)


def paired_dm(base, candidate, horizon):
    paired = [(b, c) if b is not None and c is not None else None for b, c in zip(base, candidate, strict=True)]
    usable = [value for value in paired if value is not None]
    b_avg, c_avg = (mean(axis) for axis in zip(*usable, strict=True))
    delta = b_avg - c_avg
    gain = delta / b_avg
    difference = [b - c if pair is not None else None for pair in paired for b, c in [pair or (0, 0)]]
    influence = [(b - c - gain * b) / b_avg if pair is not None else None
                 for pair in paired for b, c in [pair or (0, 0)]]
    result = {"qlike_base": b_avg, "qlike_candidate": c_avg, "n_oos_dates": len(usable), "rel_gain": gain}
    for mode, lag in (("hac", horizon - 1), ("hac_auto", int(4 * (len(base) / 100) ** (2 / 9)))):
        se = bartlett_se(difference, lag)
        t = delta / se
        half_width = NormalDist().inv_cdf(0.975) * bartlett_se(influence, lag)
        result[mode] = {"lag": lag, "se": se, "t": t, "p": math.erfc(t / math.sqrt(2)) / 2,
                        "rel_ci95": [gain - half_width, gain + half_width]}
    return result


def fixture():
    holm_samples = ([0.02, None, 0.01, 0.90], [0.25, 0.25, 0.7], [None, None], [0.05, "+inf"], ["-inf"])
    ridge_cases = [([0.001, 0.01, 0.1, 1.0], [1.0, 0.8, 0.8, 0.9], 0.1),
                   ([1.0, 0.1, 0.001, 0.01], [0.9, 0.8, 1.0, 0.8], 0.1), ([0.01], [None], None)]
    variances = ([0.0001, 1e-7, 0.0008, None, 0.0002, 0.0, 0.0001, None],
                 [None, 0.0002, None, 0.0001, 0.0002, 0.0002, 0.0001, None])
    returns = [0.005, None, 0.002, None, -0.01, 0.0, 0.005, None]
    vol = [vol_path(variance, returns, cost) for variance, cost in zip(variances, (4.0, 2.0), strict=True)]
    standalone = [mean([t for t, net in zip(path["turnover"], path["net"], strict=True) if net is not None]) for path in vol]
    common = [i for i in range(len(returns)) if all(path["net"][i] is not None for path in vol)]
    paired = [mean([path["turnover"][i] for i in common]) for path in vol]
    b = [0.13, 0.19, None, 0.32, 0.22, 0.07, 0.11, 0.12, 0.13, 0.14, 0.09, 0.30]
    c = [0.10, 0.29, 0.14, 0.15, 0.23, 0.10, None, 0.12, 0.26, 0.11, 0.08, 0.18]
    promote, reject, mixed = "PROMOTE_ORATS_CANDIDATE", "REJECT_ORATS_KEEP_PURE_RV", "MIXED"
    cases = [({}, promote), ({"rel_gain": math.nextafter(0.020, 0.0)}, reject),
             ({"p_rw": math.nextafter(0.05, 1.0)}, reject), ({"p_holm": math.nextafter(0.05, 1.0)}, reject),
             ({"p_spa": math.nextafter(0.05, 1.0)}, reject), ({"mcs_p": math.nextafter(0.10, 0.0)}, reject),
             ({"pbo": math.nextafter(0.30, 0.0)}, promote), ({"pbo": 0.30}, mixed), ({"pbo": 0.50}, mixed),
             ({"pbo": math.nextafter(0.50, 1.0)}, reject), ({"tie_with_rw21": True}, reject),
             ({"guard_wins": 1}, mixed), ({"guard_mcs": 3}, mixed), ({"fail_second_horizon": True}, mixed)]
    wham_iv = [0.1809, 0.2, 0.1, None, -0.02, 0.0]
    # Reference quotes are on a 365-day calendar basis. The implementation receives 252-day IVs.
    trading_iv = [None if iv is None else iv * math.sqrt(252 / 365) for iv in wham_iv]
    return {
        "holm": [{"input": case, "expected": holm(case)} for case in holm_samples],
        "ridge": [{"ridges": r, "scores": s, "expected": expected} for r, s, expected in ridge_cases],
        "vol_targeting": {"forecasts": variances, "next_log_returns": returns, "cost_bps": [4.0, 2.0],
                          "expected": vol, "standalone_turnover": standalone, "paired_turnover": paired},
        "dm": {"base": b, "candidate": c, "horizon": 5, "expected": paired_dm(b, c, 5)},
        "promotion": [{"changes": case, "expected": expected} for case, expected in cases],
        "wham": {"iv_252": trading_iv, "expected": [iv**2 / 365 if iv and iv > 0 else None for iv in wham_iv]},
    }


if __name__ == "__main__":
    path = Path(__file__).resolve().parents[1] / "fixtures/v2_2_oos_validation_reference.json"
    path.write_text(json.dumps(fixture(), indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
