#!/usr/bin/env python3
"""
Oráculo independiente Python 3 stdlib para Pieza P1-5:
Unificación del Motor Web del Constructor de Opciones y Transparencia de Paridad US.

Genera `fixtures/web_options_engine_reference.json` de manera 100 % determinista
usando exclusivamente `math` (`erfc`, `exp`, `log`, `sqrt`), `json` y `pathlib`,
sin importar ni traducir código TypeScript.
"""

from __future__ import annotations

import json
import math
from pathlib import Path


LOT = 100.0
OPTION_COMMISSION_RATE = 0.0020 * 1.21
STOCK_COMMISSION_RATE = 0.0008 * 1.21


def norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def norm_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


# Nodos y pesos Gauss-Legendre de 20 puntos en [-1, 1] (Genz 2004) para N_2(a, b; rho)
_GL20_X = [
    -0.9931285991850949,
    -0.9639719272779138,
    -0.9122344282513259,
    -0.8391169718222188,
    -0.7463319064601508,
    -0.6360536807265150,
    -0.5108670019508271,
    -0.3737060887154195,
    -0.2277858511416451,
    -0.0765265211334973,
    0.0765265211334973,
    0.2277858511416451,
    0.3737060887154195,
    0.5108670019508271,
    0.6360536807265150,
    0.7463319064601508,
    0.8391169718222188,
    0.9122344282513259,
    0.9639719272779138,
    0.9931285991850949,
]

_GL20_W = [
    0.0176140071391521,
    0.0406014298003869,
    0.0626720483341091,
    0.0832767415767048,
    0.1019301198172404,
    0.1181945319615184,
    0.1316886384491766,
    0.1420961093183820,
    0.1491729864726037,
    0.1527533871307258,
    0.1527533871307258,
    0.1491729864726037,
    0.1420961093183820,
    0.1316886384491766,
    0.1181945319615184,
    0.1019301198172404,
    0.0832767415767048,
    0.0626720483341091,
    0.0406014298003869,
    0.0176140071391521,
]


def bvn_cdf(a: float, b: float, rho: float) -> float:
    """Distribución normal bivariada acumulada exacta mediante cuadratura de Genz (2004)."""
    if abs(rho) < 1e-15:
        return norm_cdf(a) * norm_cdf(b)
    if rho >= 1.0 - 1e-15:
        return norm_cdf(min(a, b))
    if rho <= -1.0 + 1e-15:
        return max(0.0, norm_cdf(a) - norm_cdf(-b))

    hk = a * b
    bvn = 0.0
    if abs(rho) < 0.925:
        hs = 0.5 * (a * a + b * b)
        asr = math.asin(rho)
        for x, w in zip(_GL20_X, _GL20_W):
            sn = math.sin(0.5 * asr * (x + 1.0))
            bvn += w * math.exp((sn * hk - hs) / (1.0 - sn * sn))
        bvn = bvn * 0.5 * asr / (2.0 * math.pi) + norm_cdf(a) * norm_cdf(b)
    else:
        if rho < 0.0:
            b_eff = -b
            hk_eff = -hk
        else:
            b_eff = b
            hk_eff = hk
        ass = (1.0 - rho) * (1.0 + rho)
        a_sqrt = math.sqrt(ass)
        bs = (a - b_eff) ** 2
        c = (4.0 - hk_eff) / 8.0
        d = (12.0 - hk_eff) / 16.0
        asr = -0.5 * (bs / ass + hk_eff)
        if asr > -100.0:
            bvn = (
                a_sqrt
                * math.exp(asr)
                * (1.0 - c * (bs - ass) * (1.0 - d * bs / 5.0) / 3.0 + c * d * ass * ass / 5.0)
            )
        if -hk_eff < 100.0:
            b_sqrt = math.sqrt(bs)
            bvn -= (
                math.exp(-0.5 * hk_eff)
                * math.sqrt(2.0 * math.pi)
                * norm_cdf(-b_sqrt / a_sqrt)
                * b_sqrt
                * (1.0 - c * bs * (1.0 - d * bs / 5.0) / 3.0)
            )
        a_half = 0.5 * a_sqrt
        for x, w in zip(_GL20_X, _GL20_W):
            xs = (a_half * (x + 1.0)) ** 2
            rs = math.sqrt(1.0 - xs)
            asr_i = -0.5 * (bs / xs + hk_eff)
            if asr_i > -100.0:
                sp = 1.0 + c * xs * (1.0 + d * xs)
                ep = math.exp(-0.5 * hk_eff * (1.0 - rs) / (1.0 + rs)) / rs
                bvn += a_half * w * math.exp(asr_i) * (ep - sp)
        bvn = -bvn / (2.0 * math.pi)
        if rho > 0.0:
            bvn += norm_cdf(-max(a, b_eff))
        else:
            bvn = -bvn
            if b_eff > a:
                bvn += norm_cdf(b_eff) - norm_cdf(a)
    return min(1.0, max(0.0, bvn))


def bsm_price_and_greeks(
    spot: float,
    strike: float,
    t_years: float,
    rate: float,
    div_yield: float,
    vol: float,
    contract_type: str,
) -> dict[str, float]:
    sq = vol * math.sqrt(t_years)
    d1 = (math.log(spot / strike) + (rate - div_yield + 0.5 * vol * vol) * t_years) / sq
    d2 = d1 - sq
    df_r = math.exp(-rate * t_years)
    df_q = math.exp(-div_yield * t_years)
    pdf_d1 = norm_pdf(d1)

    if contract_type == "call":
        price = spot * df_q * norm_cdf(d1) - strike * df_r * norm_cdf(d2)
        delta = df_q * norm_cdf(d1)
        theta_annual = (
            -(spot * df_q * pdf_d1 * vol) / (2.0 * math.sqrt(t_years))
            - rate * strike * df_r * norm_cdf(d2)
            + div_yield * spot * df_q * norm_cdf(d1)
        )
        rho = strike * t_years * df_r * norm_cdf(d2)
    else:
        price = strike * df_r * norm_cdf(-d2) - spot * df_q * norm_cdf(-d1)
        delta = -df_q * norm_cdf(-d1)
        theta_annual = (
            -(spot * df_q * pdf_d1 * vol) / (2.0 * math.sqrt(t_years))
            + rate * strike * df_r * norm_cdf(-d2)
            - div_yield * spot * df_q * norm_cdf(-d1)
        )
        rho = -strike * t_years * df_r * norm_cdf(-d2)

    gamma = (df_q * pdf_d1) / (spot * sq)
    vega = spot * df_q * pdf_d1 * math.sqrt(t_years)
    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "thetaDaily": theta_annual / 365.0,
        "vegaPer1Pct": vega / 100.0,
        "rho": rho,
    }


def _bs2002_phi(
    s: float,
    t: float,
    gamma: float,
    h: float,
    i_bound: float,
    r: float,
    b: float,
    vol: float,
) -> float:
    vol2 = vol * vol
    lam = (-r + gamma * b + 0.5 * gamma * (gamma - 1.0) * vol2) * t
    sq = vol * math.sqrt(t)
    d = -(math.log(s / h) + (b + (gamma - 0.5) * vol2) * t) / sq
    kappa = (2.0 * b) / vol2 + (2.0 * gamma - 1.0)
    term1 = math.exp(lam) * (s**gamma)
    part_a = norm_cdf(d)
    ratio = i_bound / s
    d_ref = d - (2.0 * math.log(ratio)) / sq
    part_b = (ratio**kappa) * norm_cdf(d_ref)
    return term1 * (part_a - part_b)


def _bs2002_psi(
    s: float,
    t2: float,
    gamma: float,
    h: float,
    i2: float,
    i1: float,
    t1: float,
    r: float,
    b: float,
    vol: float,
) -> float:
    vol2 = vol * vol
    sq1 = vol * math.sqrt(t1)
    sq2 = vol * math.sqrt(t2)
    rho = math.sqrt(t1 / t2)

    e1 = (math.log(s / i1) + (b + (gamma - 0.5) * vol2) * t1) / sq1
    e2 = (math.log((i2 * i2) / (s * i1)) + (b + (gamma - 0.5) * vol2) * t1) / sq1
    e3 = (math.log(s / i1) - (b + (gamma - 0.5) * vol2) * t1) / sq1
    e4 = (math.log((i2 * i2) / (s * i1)) - (b + (gamma - 0.5) * vol2) * t1) / sq1

    f1 = (math.log(s / h) + (b + (gamma - 0.5) * vol2) * t2) / sq2
    f2 = (math.log((i2 * i2) / (s * h)) + (b + (gamma - 0.5) * vol2) * t2) / sq2
    f3 = (math.log((i1 * i1) / (s * h)) + (b + (gamma - 0.5) * vol2) * t2) / sq2
    f4 = (math.log((s * i1 * i1) / (h * i2 * i2)) + (b + (gamma - 0.5) * vol2) * t2) / sq2

    lam = -r + gamma * b + 0.5 * gamma * (gamma - 1.0) * vol2
    kappa = (2.0 * b) / vol2 + (2.0 * gamma - 1.0)

    c1 = bvn_cdf(-e1, -f1, rho)
    c2 = ((i2 / s) ** kappa) * bvn_cdf(-e2, -f2, rho)
    c3 = ((i1 / s) ** kappa) * bvn_cdf(-e3, -f3, -rho)
    c4 = ((i1 / i2) ** kappa) * bvn_cdf(-e4, -f4, -rho)
    return math.exp(lam * t2) * (s**gamma) * (c1 - c2 - c3 + c4)


def _bs2002_call_core(
    s: float,
    x: float,
    t2: float,
    r: float,
    q: float,
    vol: float,
) -> float:
    b = r - q
    euro = bsm_price_and_greeks(s, x, t2, r, q, vol, "call")["price"]
    if b >= r - 1e-14:
        return euro

    vol2 = vol * vol
    beta = (0.5 - b / vol2) + math.sqrt((b / vol2 - 0.5) ** 2 + 2.0 * r / vol2)
    b_inf = (beta / (beta - 1.0)) * x
    b_zero = max(x, (r / (r - b)) * x)

    t1 = 0.5 * (math.sqrt(5.0) - 1.0) * t2
    tau1 = t2 - t1
    h1 = -(b * tau1 + 2.0 * vol * math.sqrt(tau1)) * ((x * x) / ((b_inf - b_zero) * b_zero))
    h2 = -(b * t2 + 2.0 * vol * math.sqrt(t2)) * ((x * x) / ((b_inf - b_zero) * b_zero))
    i1 = b_zero + (b_inf - b_zero) * (1.0 - math.exp(h1))
    i2 = b_zero + (b_inf - b_zero) * (1.0 - math.exp(h2))

    if s >= i2:
        return s - x

    alpha1 = (i1 - x) * (i1 ** (-beta))
    alpha2 = (i2 - x) * (i2 ** (-beta))

    val = (
        alpha2 * (s**beta)
        - alpha2 * _bs2002_phi(s, t1, beta, i2, i2, r, b, vol)
        + _bs2002_phi(s, t1, 1.0, i2, i2, r, b, vol)
        - _bs2002_phi(s, t1, 1.0, i1, i2, r, b, vol)
        - x * _bs2002_phi(s, t1, 0.0, i2, i2, r, b, vol)
        + x * _bs2002_phi(s, t1, 0.0, i1, i2, r, b, vol)
        + alpha1 * _bs2002_phi(s, t1, beta, i1, i2, r, b, vol)
        - alpha1 * _bs2002_psi(s, t2, beta, i1, i2, i1, t1, r, b, vol)
        + _bs2002_psi(s, t2, 1.0, i1, i2, i1, t1, r, b, vol)
        - _bs2002_psi(s, t2, 1.0, x, i2, i1, t1, r, b, vol)
        - x * _bs2002_psi(s, t2, 0.0, i1, i2, i1, t1, r, b, vol)
        + x * _bs2002_psi(s, t2, 0.0, x, i2, i1, t1, r, b, vol)
    )
    return max(euro, s - x, val)


def bs2002_american_price(
    spot: float,
    strike: float,
    t_years: float,
    rate: float,
    div_yield: float,
    vol: float,
    contract_type: str,
) -> float:
    if contract_type == "call":
        if rate >= 0.0 and div_yield <= 0.0:
            return bsm_price_and_greeks(spot, strike, t_years, rate, div_yield, vol, "call")["price"]
        return _bs2002_call_core(spot, strike, t_years, rate, div_yield, vol)
    else:
        if rate <= 0.0 and div_yield >= 0.0:
            return bsm_price_and_greeks(spot, strike, t_years, rate, div_yield, vol, "put")["price"]
        return _bs2002_call_core(strike, spot, t_years, div_yield, rate, vol)


def empirical_iv_percentile(iv: float | None, sample: list[float]) -> float | None:
    if iv is None or not math.isfinite(iv) or iv <= 0.0:
        return None
    valid = [x for x in sample if math.isfinite(x) and x > 0.0]
    if not valid:
        return None
    count_le = sum(1 for x in valid if x <= iv)
    return (100.0 * count_le) / len(valid)


def builder_payoff_at_expiry(legs: list[dict[str, object]], spot_t: float) -> tuple[float, float]:
    total_commission = 0.0
    for leg in legs:
        dir_sign = 1.0 if leg["side"] == "Compra" else -1.0
        leg_type = str(leg["type"])
        qty = float(leg["qty"])
        premium = float(leg["premium"])
        shares = qty if leg_type == "Subyacente" else qty * LOT
        gross = -dir_sign * premium * shares
        comm_rate = STOCK_COMMISSION_RATE if leg_type == "Subyacente" else OPTION_COMMISSION_RATE
        total_commission += abs(gross) * comm_rate

    pnl = -total_commission
    for leg in legs:
        dir_sign = 1.0 if leg["side"] == "Compra" else -1.0
        leg_type = str(leg["type"])
        qty = float(leg["qty"])
        strike = float(leg["strike"])
        premium = float(leg["premium"])
        shares = qty if leg_type == "Subyacente" else qty * LOT
        if leg_type == "Subyacente":
            val_exp = spot_t
        elif leg_type == "Call":
            val_exp = max(0.0, spot_t - strike)
        else:
            val_exp = max(0.0, strike - spot_t)
        pnl += dir_sign * (val_exp - premium) * shares
    return pnl, total_commission


def solve_exact_breakevens_and_pop(
    legs: list[dict[str, object]],
    spot: float | None,
    t_years: float | None,
    rate: float | None,
    div_yield: float | None,
    sigma: float | None,
) -> dict[str, object]:
    if not legs:
        return {"breakevens": [], "pop": None, "winningIntervals": []}

    for leg in legs:
        if leg["premium"] is None or leg["qty"] is None or leg["strike"] is None:
            return {"breakevens": [], "pop": None, "winningIntervals": []}

    strikes = sorted(
        {
            float(leg["strike"])
            for leg in legs
            if str(leg["type"]) != "Subyacente" and float(leg["strike"]) > 0.0
        }
    )
    nodes = [0.0] + strikes
    tail_slope = 0.0
    for leg in legs:
        leg_type = str(leg["type"])
        if leg_type != "Put":
            shares = float(leg["qty"]) if leg_type == "Subyacente" else float(leg["qty"]) * LOT
            tail_slope += shares if leg["side"] == "Compra" else -shares

    def pnl_fn(s_val: float) -> float:
        return builder_payoff_at_expiry(legs, s_val)[0]

    eps = 1e-12
    vals = [pnl_fn(x) for x in nodes]
    all_zero = all(abs(v) <= eps for v in vals) and abs(tail_slope) <= eps

    raw_roots: list[float] = []
    if not all_zero:
        for idx, x_i in enumerate(nodes):
            y_i = vals[idx]
            if x_i > eps and abs(y_i) <= eps:
                raw_roots.append(x_i)
            if idx + 1 < len(nodes):
                x_next = nodes[idx + 1]
                y_next = vals[idx + 1]
                if abs(y_i) > eps and abs(y_next) > eps and ((y_i < 0.0 < y_next) or (y_i > 0.0 > y_next)):
                    root = x_i - y_i * (x_next - x_i) / (y_next - y_i)
                    if root > eps:
                        raw_roots.append(root)

        x_last = nodes[-1]
        y_last = vals[-1]
        if abs(y_last) > eps and abs(tail_slope) > eps and (
            (y_last < 0.0 and tail_slope > 0.0) or (y_last > 0.0 and tail_slope < 0.0)
        ):
            root_tail = x_last - y_last / tail_slope
            if root_tail > x_last + eps:
                raw_roots.append(root_tail)

    raw_roots.sort()
    breakevens: list[float] = []
    for r_val in raw_roots:
        if not breakevens or abs(r_val - breakevens[-1]) > 1e-9:
            breakevens.append(r_val)

    # Validar parámetros lognormales bajo medida Q (drift = r - q)
    if (
        spot is None
        or t_years is None
        or rate is None
        or div_yield is None
        or sigma is None
        or spot <= 0.0
        or t_years <= 0.0
        or sigma <= 0.0
    ):
        return {"breakevens": breakevens, "pop": None, "winningIntervals": []}

    boundaries: list[float | None] = [0.0] + breakevens + [None]
    winning_intervals: list[dict[str, float | None]] = []

    def cdf_at_bound(b_val: float | None) -> float:
        if b_val is None:
            return 1.0
        if b_val <= 0.0:
            return 0.0
        sq = sigma * math.sqrt(t_years)
        z = (math.log(b_val / spot) - ((rate - div_yield) - 0.5 * sigma * sigma) * t_years) / sq
        return norm_cdf(z)

    pop_sum = 0.0
    max_node = max(nodes[-1], breakevens[-1] if breakevens else 0.0, spot)
    for j in range(len(boundaries) - 1):
        lo = boundaries[j]
        hi = boundaries[j + 1]
        lo_num = 0.0 if lo is None else lo
        if hi is not None:
            mid_s = 0.5 * (lo_num + hi)
        else:
            mid_s = max(lo_num, max_node) + max(1.0, 0.25 * max_node)
        if pnl_fn(mid_s) > eps:
            prob_seg = max(0.0, cdf_at_bound(hi) - cdf_at_bound(lo))
            pop_sum += prob_seg
            winning_intervals.append(
                {
                    "lo": lo_num,
                    "hi": hi,
                    "probability": prob_seg,
                }
            )

    pop_final = min(1.0, max(0.0, pop_sum))
    return {
        "breakevens": breakevens,
        "pop": pop_final,
        "winningIntervals": winning_intervals,
    }


def build_fixture() -> dict[str, object]:
    # 1. Casos de cola normal estándar (donde la aproximación polinómica vieja fallaba)
    norm_tail_cases = [
        {"x": x, "expectedCdf": norm_cdf(x)}
        for x in [-7.0, -6.0, -5.25, -4.0, -2.5, -1.0, 0.0, 1.0, 2.5, 4.0, 5.25, 6.0, 7.0]
    ]

    # 2. Valuación BSM con q > 0 y BS2002 americano
    pricing_specs = [
        ("EUR_CALL_ATM_Q_POS", "EUROPEAN", "call", 100.0, 100.0, 45.0, 0.045, 0.022, 0.28),
        ("EUR_PUT_ITM_Q_POS", "EUROPEAN", "put", 100.0, 112.0, 60.0, 0.045, 0.030, 0.32),
        ("EUR_CALL_EXTREME_OTM_TAIL", "EUROPEAN", "call", 100.0, 185.0, 15.0, 0.040, 0.015, 0.18),
        ("EUR_PUT_EXTREME_OTM_TAIL", "EUROPEAN", "put", 100.0, 45.0, 15.0, 0.040, 0.015, 0.20),
        ("AMR_PUT_DEEP_ITM_EARLY_EX", "AMERICAN", "put", 100.0, 135.0, 120.0, 0.055, 0.010, 0.26),
        ("AMR_CALL_HIGH_DIV_EARLY_EX", "AMERICAN", "call", 100.0, 90.0, 180.0, 0.030, 0.075, 0.24),
        ("AMR_PUT_ATM_BYMA_RATES", "AMERICAN", "put", 6400.0, 6400.0, 40.0, 0.295, 0.012, 0.54),
        ("AMR_CALL_OTM_ZERO_DIV_MERTON", "AMERICAN", "call", 595.0, 620.0, 30.0, 0.043, 0.0, 0.19),
    ]
    pricing_cases = []
    for cid, style, ct, s, k, days, r, q, vol in pricing_specs:
        t_y = days / 365.0
        euro_res = bsm_price_and_greeks(s, k, t_y, r, q, vol, ct)
        if style == "EUROPEAN":
            expected_price = euro_res["price"]
            pricing_cases.append(
                {
                    "caseId": cid,
                    "input": {
                        "exerciseStyle": style,
                        "contractType": ct,
                        "spot": s,
                        "strike": k,
                        "days": days,
                        "rate": r,
                        "dividendYield": q,
                        "volatility": vol,
                    },
                    "expected": {
                        "price": expected_price,
                        "delta": euro_res["delta"],
                        "gamma": euro_res["gamma"],
                        "thetaDaily": euro_res["thetaDaily"],
                        "vegaPer1Pct": euro_res["vegaPer1Pct"],
                        "rho": euro_res["rho"],
                    },
                }
            )
        else:
            am_price = bs2002_american_price(s, k, t_y, r, q, vol, ct)
            pricing_cases.append(
                {
                    "caseId": cid,
                    "input": {
                        "exerciseStyle": style,
                        "contractType": ct,
                        "spot": s,
                        "strike": k,
                        "days": days,
                        "rate": r,
                        "dividendYield": q,
                        "volatility": vol,
                    },
                    "expected": {
                        "price": am_price,
                        "europeanBenchmarkPrice": euro_res["price"],
                        "earlyExercisePremium": am_price - euro_res["price"],
                    },
                }
            )

    # 3. Percentil empírico exacto de IV
    iv_percentile_cases = [
        {
            "caseId": "IVP_STANDARD_DISTINCT",
            "iv": 0.28,
            "sample": [0.18, 0.22, 0.25, 0.28, 0.31, 0.35, 0.42, 0.50],
            "expected": empirical_iv_percentile(0.28, [0.18, 0.22, 0.25, 0.28, 0.31, 0.35, 0.42, 0.50]),
        },
        {
            "caseId": "IVP_WITH_DUPLICATES",
            "iv": 0.25,
            "sample": [0.20, 0.25, 0.25, 0.30, 0.40],
            "expected": empirical_iv_percentile(0.25, [0.20, 0.25, 0.25, 0.30, 0.40]),
        },
        {
            "caseId": "IVP_BELOW_MIN_ZERO",
            "iv": 0.12,
            "sample": [0.18, 0.22, 0.27, 0.33],
            "expected": empirical_iv_percentile(0.12, [0.18, 0.22, 0.27, 0.33]),
        },
        {
            "caseId": "IVP_ABOVE_MAX_HUNDRED",
            "iv": 0.65,
            "sample": [0.18, 0.22, 0.27, 0.33],
            "expected": empirical_iv_percentile(0.65, [0.18, 0.22, 0.27, 0.33]),
        },
        {
            "caseId": "IVP_EMPTY_SAMPLE_NULL",
            "iv": 0.25,
            "sample": [],
            "expected": None,
        },
        {
            "caseId": "IVP_INVALID_IV_ZERO_NULL",
            "iv": 0.0,
            "sample": [0.20, 0.25, 0.30],
            "expected": None,
        },
    ]

    # 4. Breakevens analíticos exactos y PoP multi-tramo bajo Q (r - q)
    builder_cases_specs = [
        (
            "BE_DEEP_OTM_CALL_ABOVE_185_SPOT",
            100.0,
            60.0,
            0.05,
            0.02,
            [
                {"side": "Compra", "type": "Call", "strike": 210.0, "qty": 1, "premium": 10.50, "iv": 45.0},
            ],
        ),
        (
            "BE_DEEP_OTM_PUT_BELOW_035_SPOT",
            100.0,
            60.0,
            0.05,
            0.015,
            [
                {"side": "Compra", "type": "Put", "strike": 32.0, "qty": 1, "premium": 7.20, "iv": 50.0},
            ],
        ),
        (
            "BE_IRON_CONDOR_2_BREAKEVENS",
            100.0,
            35.0,
            0.045,
            0.018,
            [
                {"side": "Compra", "type": "Put", "strike": 85.0, "qty": 1, "premium": 0.85, "iv": 26.0},
                {"side": "Venta", "type": "Put", "strike": 92.0, "qty": 1, "premium": 2.35, "iv": 24.0},
                {"side": "Venta", "type": "Call", "strike": 108.0, "qty": 1, "premium": 2.25, "iv": 22.0},
                {"side": "Compra", "type": "Call", "strike": 115.0, "qty": 1, "premium": 0.80, "iv": 23.0},
            ],
        ),
        (
            "BE_BUTTERFLY_SPREAD_2_BREAKEVENS",
            100.0,
            30.0,
            0.04,
            0.012,
            [
                {"side": "Compra", "type": "Call", "strike": 92.0, "qty": 1, "premium": 9.40, "iv": 25.0},
                {"side": "Venta", "type": "Call", "strike": 100.0, "qty": 2, "premium": 4.10, "iv": 24.0},
                {"side": "Compra", "type": "Call", "strike": 108.0, "qty": 1, "premium": 1.30, "iv": 25.0},
            ],
        ),
        (
            "BE_SHORT_STRANGLE_2_BREAKEVENS",
            100.0,
            40.0,
            0.048,
            0.020,
            [
                {"side": "Venta", "type": "Put", "strike": 90.0, "qty": 1, "premium": 2.60, "iv": 27.0},
                {"side": "Venta", "type": "Call", "strike": 110.0, "qty": 1, "premium": 2.40, "iv": 25.0},
            ],
        ),
        (
            "BE_LONG_STRANGLE_OUTER_WINGS",
            100.0,
            40.0,
            0.048,
            0.020,
            [
                {"side": "Compra", "type": "Put", "strike": 94.0, "qty": 1, "premium": 2.50, "iv": 26.0},
                {"side": "Compra", "type": "Call", "strike": 106.0, "qty": 1, "premium": 2.50, "iv": 24.0},
            ],
        ),
        (
            "BE_CALL_RATIO_LADDER_3_BREAKEVENS",
            100.0,
            45.0,
            0.05,
            0.025,
            [
                {"side": "Compra", "type": "Call", "strike": 90.0, "qty": 1, "premium": 13.00, "iv": 28.0},
                {"side": "Venta", "type": "Call", "strike": 100.0, "qty": 3, "premium": 6.00, "iv": 26.0},
                {"side": "Compra", "type": "Call", "strike": 115.0, "qty": 3, "premium": 2.70, "iv": 27.0},
            ],
        ),
        (
            "BE_MULTI_WING_4_BREAKEVENS",
            100.0,
            50.0,
            0.045,
            0.020,
            [
                {"side": "Compra", "type": "Put", "strike": 84.0, "qty": 1, "premium": 2.20, "iv": 30.0},
                {"side": "Compra", "type": "Call", "strike": 90.0, "qty": 1, "premium": 12.50, "iv": 28.0},
                {"side": "Venta", "type": "Call", "strike": 100.0, "qty": 3, "premium": 6.20, "iv": 26.0},
                {"side": "Compra", "type": "Call", "strike": 114.0, "qty": 3, "premium": 2.40, "iv": 27.0},
            ],
        ),
    ]

    builder_cases = []
    for cid, s, days, r_cont, q_cont, legs in builder_cases_specs:
        opt_ivs = [float(l["iv"]) / 100.0 for l in legs if str(l["type"]) != "Subyacente"]
        avg_sigma = sum(opt_ivs) / len(opt_ivs)
        t_years = days / 365.0
        solved = solve_exact_breakevens_and_pop(legs, s, t_years, r_cont, q_cont, avg_sigma)
        _, total_comm = builder_payoff_at_expiry(legs, s)
        builder_cases.append(
            {
                "caseId": cid,
                "input": {
                    "spot": s,
                    "days": days,
                    "rateCont": r_cont,
                    "dividendYield": q_cont,
                    "legs": legs,
                },
                "expected": {
                    "totalCommission": total_comm,
                    "effectiveSigma": avg_sigma,
                    "breakevensCount": len(solved["breakevens"]),
                    "breakevens": solved["breakevens"],
                    "pop": solved["pop"],
                    "popMeasure": "RISK_NEUTRAL_Q",
                    "winningIntervals": solved["winningIntervals"],
                },
            }
        )

    invalid_builder_cases = [
        {
            "caseId": "INVALID_NAN_RATE",
            "input": {
                "spot": 100.0,
                "days": 30.0,
                "rateCont": "NaN",
                "dividendYield": 0.01,
                "legs": [{"side": "Compra", "type": "Call", "strike": 100.0, "qty": 1, "premium": 4.0, "iv": 25.0}],
            },
            "expectedPopIsNull": True,
        },
        {
            "caseId": "INVALID_ZERO_IV",
            "input": {
                "spot": 100.0,
                "days": 30.0,
                "rateCont": 0.04,
                "dividendYield": 0.01,
                "legs": [{"side": "Compra", "type": "Call", "strike": 100.0, "qty": 1, "premium": 4.0, "iv": 0.0}],
            },
            "expectedPopIsNull": True,
        },
        {
            "caseId": "INVALID_NON_POSITIVE_T",
            "input": {
                "spot": 100.0,
                "days": 0.0,
                "rateCont": 0.04,
                "dividendYield": 0.01,
                "legs": [{"side": "Compra", "type": "Call", "strike": 100.0, "qty": 1, "premium": 4.0, "iv": 25.0}],
            },
            "expectedPopIsNull": True,
        },
        {
            "caseId": "INVALID_NEGATIVE_T",
            "input": {
                "spot": 100.0,
                "days": -5.0,
                "rateCont": 0.04,
                "dividendYield": 0.01,
                "legs": [{"side": "Compra", "type": "Call", "strike": 100.0, "qty": 1, "premium": 4.0, "iv": 25.0}],
            },
            "expectedPopIsNull": True,
        },
    ]

    return {
        "meta": {
            "schemaVersion": 1,
            "piece": "P1-5",
            "oracle": "Independent Python 3 stdlib (math.erfc + Genz GL20 BVN + exact piecewise-linear root solver)",
            "counts": {
                "normTailCases": len(norm_tail_cases),
                "pricingCases": len(pricing_cases),
                "ivPercentileCases": len(iv_percentile_cases),
                "builderCases": len(builder_cases),
                "invalidBuilderCases": len(invalid_builder_cases),
            },
        },
        "normTailCases": norm_tail_cases,
        "pricingCases": pricing_cases,
        "ivPercentileCases": iv_percentile_cases,
        "builderCases": builder_cases,
        "invalidBuilderCases": invalid_builder_cases,
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "web_options_engine_reference.json"
    data = build_fixture()
    payload = (
        json.dumps(
            data,
            allow_nan=False,
            sort_keys=True,
            indent=2,
            ensure_ascii=False,
        )
        + "\n"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(payload)


if __name__ == "__main__":
    main()
