#!/usr/bin/env python3
"""
Independent mathematical oracle for P0-2:
- ARS TNA (ACT/365) -> continuous (ACT/365) conversion preserving native tenor.
- USD SOFR overnight & simple (ACT/360) -> continuous (ACT/365) conversion.
- Golden Vector GV-08 (escrowed spot, European BS + 400-step American CRR) and GV-08-T1 (BYMA T+1 -> T+0).
- Independent Bjerksund-Stensland (2002) two-stage American boundary formula using
  24-point Gauss-Legendre quadrature on Plackett's bivariate normal PDE identity.
- ARS curve benchmark fallback matrix, American no-arbitrage bounds, deep ITM put
  European-regression detector, and spot/CCL scenario repricing vectors.

Uses ONLY Python's standard library (`json`, `math`, `pathlib`) with `allow_nan=False`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any, Callable

DAYS_ACT365 = 365.0
DAYS_ACT360 = 360.0
SECONDS_PER_DAY = 86_400
SECONDS_PER_YEAR_365 = 31_536_000.0

# 24-point Gauss-Legendre nodes & weights on [-1, 1] (computed to IEEE-754 float64 precision
# via Legendre polynomial Newton refinement at module load — pure stdlib, zero external tables).
def _gauss_legendre_nodes_weights(n: int) -> list[tuple[float, float]]:
    pairs: list[tuple[float, float]] = []
    m = (n + 1) // 2
    for i in range(1, m + 1):
        z = math.cos(math.pi * (i - 0.25) / (n + 0.5))
        for _ in range(60):
            p0 = 1.0
            p1 = z
            for k in range(2, n + 1):
                p2 = ((2 * k - 1) * z * p1 - (k - 1) * p0) / k
                p0, p1 = p1, p2
            dp = n * (z * p1 - p0) / (z * z - 1.0)
            dz = p1 / dp
            z -= dz
            if abs(dz) <= 1e-16:
                break
        w = 2.0 / ((1.0 - z * z) * dp * dp)
        pairs.append((-z, w))
        if abs(z) > 1e-15:
            pairs.append((z, w))
    pairs.sort(key=lambda item: item[0])
    return pairs


GL24 = _gauss_legendre_nodes_weights(24)


def std_norm_cdf(x: float) -> float:
    """Standard normal CDF Phi(x) via complementary error function."""
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def std_norm_pdf(x: float) -> float:
    """Standard normal PDF phi(x)."""
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def bvn_cdf_plackett(a: float, b: float, rho: float) -> float:
    """
    Independent bivariate standard normal CDF M(a, b; rho) derived from Plackett's (1954)
    differential identity integrated in polar correlation angle theta = arcsin(r):
      M(a, b; rho) = Phi(a)*Phi(b) + (1 / (2*pi)) * int_0^{arcsin(rho)}
                     exp(-(a^2 - 2*a*b*sin(theta) + b^2) / (2*cos^2(theta))) d(theta)
    """
    if rho == 0.0:
        return std_norm_cdf(a) * std_norm_cdf(b)
    if rho >= 1.0:
        return std_norm_cdf(min(a, b))
    if rho <= -1.0:
        return max(0.0, std_norm_cdf(a) - std_norm_cdf(-b))

    theta_max = math.asin(max(-1.0, min(1.0, rho)))
    half_span = 0.5 * theta_max
    mid = 0.5 * theta_max
    integral = 0.0
    a2_plus_b2 = a * a + b * b
    two_ab = 2.0 * a * b
    for node, weight in GL24:
        theta = mid + half_span * node
        sin_t = math.sin(theta)
        cos_sq = max(1e-30, math.cos(theta) ** 2)
        exponent = -(a2_plus_b2 - two_ab * sin_t) / (2.0 * cos_sq)
        if exponent > -740.0:
            integral += weight * math.exp(exponent)
    val = std_norm_cdf(a) * std_norm_cdf(b) + (half_span * integral) / (2.0 * math.pi)
    return max(0.0, min(1.0, val))


# ---------------------------------------------------------------------------
# Rate conversions
# ---------------------------------------------------------------------------

def tna_to_continuous_act365(tna_decimal: float, calendar_days: float) -> float | None:
    if not (math.isfinite(tna_decimal) and math.isfinite(calendar_days)) or calendar_days <= 0.0:
        return None
    accrual = tna_decimal * (calendar_days / DAYS_ACT365)
    if not math.isfinite(accrual) or accrual <= -1.0:
        return None
    if tna_decimal == 0.0:
        return 0.0
    out = math.log1p(accrual) * (DAYS_ACT365 / calendar_days)
    return out if math.isfinite(out) else None


def usd_act360_to_continuous_act365(rate_decimal: float, calendar_days: float = 1.0) -> float | None:
    if not (math.isfinite(rate_decimal) and math.isfinite(calendar_days)) or calendar_days <= 0.0:
        return None
    accrual = rate_decimal * (calendar_days / DAYS_ACT360)
    if not math.isfinite(accrual) or accrual <= -1.0:
        return None
    if rate_decimal == 0.0:
        return 0.0
    out = math.log1p(accrual) * (DAYS_ACT365 / calendar_days)
    return out if math.isfinite(out) else None


def usd_overnight_act360_to_continuous_act365(rate_decimal: float) -> float | None:
    return usd_act360_to_continuous_act365(rate_decimal, 1.0)


def interpolate_linear_curve(nodes: list[tuple[float, float]], horizon_days: float) -> float | None:
    clean = sorted((d, r) for d, r in nodes if math.isfinite(d) and d > 0.0 and math.isfinite(r))
    if not clean or not math.isfinite(horizon_days) or horizon_days < 0.0:
        return None
    if horizon_days <= clean[0][0]:
        return clean[0][1]
    if horizon_days >= clean[-1][0]:
        return clean[-1][1]
    for idx in range(1, len(clean)):
        d0, r0 = clean[idx - 1]
        d1, r1 = clean[idx]
        if horizon_days <= d1:
            if d1 <= d0:
                return r0
            w = (horizon_days - d0) / (d1 - d0)
            return r0 * (1.0 - w) + r1 * w
    return None


# ---------------------------------------------------------------------------
# Option pricing models (European BS, CRR American, Bjerksund-Stensland 2002)
# ---------------------------------------------------------------------------

def price_european_bs(
    spot: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    sigma: float,
    contract_type: str,
) -> float:
    sqrt_t = math.sqrt(tau)
    sig_rt = sigma * sqrt_t
    d1 = (math.log(spot / strike) + (rate - div_yield + 0.5 * sigma * sigma) * tau) / sig_rt
    d2 = d1 - sig_rt
    disc_s = spot * math.exp(-div_yield * tau)
    disc_k = strike * math.exp(-rate * tau)
    if contract_type == "call":
        return disc_s * std_norm_cdf(d1) - disc_k * std_norm_cdf(d2)
    if contract_type == "put":
        return disc_k * std_norm_cdf(-d2) - disc_s * std_norm_cdf(-d1)
    raise ValueError(f"Unsupported contract_type: {contract_type}")


def greeks_european_bs(
    spot: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    sigma: float,
    contract_type: str,
) -> dict[str, float]:
    sqrt_t = math.sqrt(tau)
    sig_rt = sigma * sqrt_t
    d1 = (math.log(spot / strike) + (rate - div_yield + 0.5 * sigma * sigma) * tau) / sig_rt
    exp_qt = math.exp(-div_yield * tau)
    pdf_d1 = std_norm_pdf(d1)
    delta = exp_qt * std_norm_cdf(d1) if contract_type == "call" else exp_qt * (std_norm_cdf(d1) - 1.0)
    gamma = (exp_qt * pdf_d1) / (spot * sig_rt)
    return {"delta": delta, "gamma": gamma}


def price_american_crr_escrowed(
    spot_escrowed: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    sigma: float,
    steps: int,
    contract_type: str,
) -> float:
    """
    Standard Cox-Ross-Rubinstein binomial lattice built directly on `spot_escrowed`
    with early exercise checked at every node and without re-adding discrete dividends.
    """
    dt = tau / steps
    u = math.exp(sigma * math.sqrt(dt))
    d = 1.0 / u
    growth = math.exp((rate - div_yield) * dt)
    p = (growth - d) / (u - d)
    if not (0.0 < p < 1.0):
        raise ValueError(f"Risk-neutral probability out of (0,1): p={p}")
    q_prob = 1.0 - p
    disc = math.exp(-rate * dt)
    is_call = contract_type == "call"

    vals = [0.0] * (steps + 1)
    for j in range(steps + 1):
        s_node = spot_escrowed * (u ** (steps - 2 * j))
        payoff = (s_node - strike) if is_call else (strike - s_node)
        vals[j] = payoff if payoff > 0.0 else 0.0

    for i in range(steps - 1, -1, -1):
        for j in range(i + 1):
            hold = disc * (p * vals[j] + q_prob * vals[j + 1])
            s_node = spot_escrowed * (u ** (i - 2 * j))
            exercise = (s_node - strike) if is_call else (strike - s_node)
            vals[j] = exercise if exercise > hold else hold

    return vals[0]


def _safe_exp(log_val: float) -> float:
    if log_val <= -745.0:
        return 0.0
    if log_val >= 709.0:
        return float("inf")
    return math.exp(log_val)


def _bs2002_phi(
    s: float,
    tau: float,
    gamma: float,
    h: float,
    barrier_i: float,
    r: float,
    b: float,
    sigma: float,
    log_scale_base: float,
) -> float:
    sigma_sq = sigma * sigma
    lam = -r + gamma * b + 0.5 * gamma * (gamma - 1.0) * sigma_sq
    kappa = (2.0 * b) / sigma_sq + (2.0 * gamma - 1.0)
    sig_rt = sigma * math.sqrt(tau)
    d1 = -(math.log(s / h) + (b + (gamma - 0.5) * sigma_sq) * tau) / sig_rt
    d2 = d1 - (2.0 * math.log(barrier_i / s)) / sig_rt
    log_pref = lam * tau + log_scale_base
    t1 = _safe_exp(log_pref) * std_norm_cdf(d1)
    t2_cdf = std_norm_cdf(d2)
    t2 = _safe_exp(log_pref + kappa * math.log(barrier_i / s)) * t2_cdf if t2_cdf > 0.0 else 0.0
    return t1 - t2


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
    sigma: float,
    log_scale_base: float,
) -> float:
    sigma_sq = sigma * sigma
    lam = -r + gamma * b + 0.5 * gamma * (gamma - 1.0) * sigma_sq
    kappa = (2.0 * b) / sigma_sq + (2.0 * gamma - 1.0)
    drift = b + (gamma - 0.5) * sigma_sq
    rt1 = sigma * math.sqrt(t1)
    rt2 = sigma * math.sqrt(t2)
    rho = math.sqrt(t1 / t2)

    e1 = (math.log(s / i1) + drift * t1) / rt1
    e2 = (math.log((i2 * i2) / (s * i1)) + drift * t1) / rt1
    e3 = (math.log(s / i1) - drift * t1) / rt1
    e4 = (math.log((i2 * i2) / (s * i1)) - drift * t1) / rt1

    f1 = (math.log(s / h) + drift * t2) / rt2
    f2 = (math.log((i2 * i2) / (s * h)) + drift * t2) / rt2
    f3 = (math.log((i1 * i1) / (s * h)) + drift * t2) / rt2
    f4 = (math.log((s * i1 * i1) / (h * i2 * i2)) + drift * t2) / rt2

    log_pref = lam * t2 + log_scale_base
    c1 = bvn_cdf_plackett(-e1, -f1, rho)
    c2 = bvn_cdf_plackett(-e2, -f2, rho)
    c3 = bvn_cdf_plackett(-e3, -f3, -rho)
    c4 = bvn_cdf_plackett(-e4, -f4, -rho)

    m1 = _safe_exp(log_pref) * c1 if c1 > 0.0 else 0.0
    m2 = _safe_exp(log_pref + kappa * math.log(i2 / s)) * c2 if c2 > 0.0 else 0.0
    m3 = _safe_exp(log_pref + kappa * math.log(i1 / s)) * c3 if c3 > 0.0 else 0.0
    m4 = _safe_exp(log_pref + kappa * math.log(i1 / i2)) * c4 if c4 > 0.0 else 0.0
    return m1 - m2 - m3 + m4


def _monotonic_boundary_growth(b: float, sigma: float, tau: float) -> float:
    """Supremum over u in [0, sqrt(tau)] of quadratic b*u^2 + 2*sigma*u so boundary I(tau) >= B0."""
    if b < 0.0 and math.sqrt(tau) > (-sigma / b):
        return -(sigma * sigma) / b
    return b * tau + 2.0 * sigma * math.sqrt(tau)


def _bs2002_call_with_carry(
    s: float,
    x: float,
    tau: float,
    r: float,
    b: float,
    sigma: float,
) -> float:
    """
    Bjerksund & Stensland (2002), Review of Derivatives Research 5, 235-260:
    Two-step exercise boundary approximation for an American call with rate `r` and cost-of-carry `b`.
    """
    euro = price_european_bs(s, x, tau, r, r - b, sigma, "call")
    intrinsic = max(0.0, s - x)
    if b >= r:
        return max(euro, intrinsic)

    sigma_sq = sigma * sigma
    c0 = 0.5 - b / sigma_sq
    disc = c0 * c0 + (2.0 * r) / sigma_sq
    beta = (c0 + math.sqrt(disc)) if c0 >= 0.0 else ((2.0 * r) / sigma_sq) / (-c0 + math.sqrt(disc))
    if beta <= 1.0:
        return max(euro, intrinsic)

    div_q = r - b
    b_zero = max(x, (r / div_q) * x)
    span = (x / (beta - 1.0)) if r <= div_q else ((beta / (beta - 1.0) - r / div_q) * x)
    if span <= 1e-12 * x:
        return max(euro, intrinsic)

    t1 = 0.5 * (math.sqrt(5.0) - 1.0) * tau
    h2 = -_monotonic_boundary_growth(b, sigma, tau) * (x * x) / (span * b_zero)
    h1 = -_monotonic_boundary_growth(b, sigma, tau - t1) * (x * x) / (span * b_zero)
    i2 = b_zero + span * (-math.expm1(h2))
    i1 = b_zero + span * (-math.expm1(h1))

    if s >= i2:
        return max(euro, s - x)

    log_s = math.log(s)
    log_s_over_i2_beta = beta * math.log(s / i2)
    log_s_over_i1_beta = beta * math.log(s / i1)

    val = (
        (i2 - x) * _safe_exp(log_s_over_i2_beta)
        - (i2 - x) * _bs2002_phi(s, t1, beta, i2, i2, r, b, sigma, log_s_over_i2_beta)
        + _bs2002_phi(s, t1, 1.0, i2, i2, r, b, sigma, log_s)
        - _bs2002_phi(s, t1, 1.0, i1, i2, r, b, sigma, log_s)
        - x * _bs2002_phi(s, t1, 0.0, i2, i2, r, b, sigma, 0.0)
        + x * _bs2002_phi(s, t1, 0.0, i1, i2, r, b, sigma, 0.0)
        + (i1 - x) * _bs2002_phi(s, t1, beta, i1, i2, r, b, sigma, log_s_over_i1_beta)
        - (i1 - x) * _bs2002_psi(s, tau, beta, i1, i2, i1, t1, r, b, sigma, log_s_over_i1_beta)
        + _bs2002_psi(s, tau, 1.0, i1, i2, i1, t1, r, b, sigma, log_s)
        - _bs2002_psi(s, tau, 1.0, x, i2, i1, t1, r, b, sigma, log_s)
        - x * _bs2002_psi(s, tau, 0.0, i1, i2, i1, t1, r, b, sigma, 0.0)
        + x * _bs2002_psi(s, tau, 0.0, x, i2, i1, t1, r, b, sigma, 0.0)
    )
    return max(val, euro, intrinsic)


def price_american_bs2002(
    spot: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    sigma: float,
    contract_type: str,
) -> float:
    carry = rate - div_yield
    if contract_type == "call":
        if rate >= 0.0 and div_yield <= 0.0:
            return price_european_bs(spot, strike, tau, rate, div_yield, sigma, "call")
        return _bs2002_call_with_carry(spot, strike, tau, rate, carry, sigma)
    if contract_type == "put":
        if rate <= 0.0 and div_yield >= 0.0:
            return price_european_bs(spot, strike, tau, rate, div_yield, sigma, "put")
        # Bjerksund-Stensland Put-Call transformation: P(S, X, T, r, b, sigma) = C(X, S, T, r - b, -b, sigma)
        return _bs2002_call_with_carry(strike, spot, tau, div_yield, -carry, sigma)
    raise ValueError(f"Unsupported contract_type: {contract_type}")


def greeks_american_bs2002_fd(
    spot: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    sigma: float,
    contract_type: str,
    rel_step: float = 1e-4,
) -> dict[str, float]:
    h = spot * rel_step
    p0 = price_american_bs2002(spot, strike, tau, rate, div_yield, sigma, contract_type)
    p_up = price_american_bs2002(spot + h, strike, tau, rate, div_yield, sigma, contract_type)
    p_dn = price_american_bs2002(spot - h, strike, tau, rate, div_yield, sigma, contract_type)
    return {
        "price": p0,
        "delta": (p_up - p_dn) / (2.0 * h),
        "gamma": (p_up - 2.0 * p0 + p_dn) / (h * h),
    }


def american_arbitrage_bounds(
    spot_adjusted: float,
    strike: float,
    tau: float,
    rate: float,
    div_yield: float,
    contract_type: str,
) -> dict[str, float]:
    disc_s = spot_adjusted * math.exp(-div_yield * tau)
    disc_k = strike * math.exp(-rate * tau)
    if contract_type == "call":
        intrinsic = max(0.0, spot_adjusted - strike)
        euro_floor = max(0.0, disc_s - disc_k)
        upper = spot_adjusted
    else:
        intrinsic = max(0.0, strike - spot_adjusted)
        euro_floor = max(0.0, disc_k - disc_s)
        upper = strike
    return {
        "intrinsic": intrinsic,
        "europeanFloor": euro_floor,
        "lower": max(intrinsic, euro_floor),
        "upper": upper,
    }


def solve_iv_safeguarded(
    pricer: Callable[[float], float],
    target_price: float,
    vol_low: float = 1e-6,
    vol_high: float = 9.99,
    price_tol: float = 1e-12,
    vol_tol: float = 1e-14,
    max_iter: int = 200,
) -> float:
    """
    Independent safeguarded secant-bisection root solver for monotonically increasing option price(sigma).
    """
    lo = vol_low
    hi = vol_high
    f_lo = pricer(lo) - target_price
    f_hi = pricer(hi) - target_price
    if abs(f_lo) <= price_tol:
        return lo
    if abs(f_hi) <= price_tol:
        return hi
    if f_lo > 0.0 or f_hi < 0.0:
        raise ValueError(f"Target price {target_price} not bracketed: f({lo})={f_lo}, f({hi})={f_hi}")

    x_prev = lo
    f_prev = f_lo
    x_curr = 0.5 * (lo + hi)
    for _ in range(max_iter):
        f_curr = pricer(x_curr) - target_price
        if abs(f_curr) <= price_tol or 0.5 * (hi - lo) <= vol_tol:
            return x_curr
        if f_curr < 0.0:
            lo = x_curr
            f_lo = f_curr
        else:
            hi = x_curr
            f_hi = f_curr

        denom = f_curr - f_prev
        if abs(denom) > 1e-18:
            cand = x_curr - f_curr * (x_curr - x_prev) / denom
        else:
            cand = 0.5 * (lo + hi)
        margin = 0.05 * (hi - lo)
        if not (lo + margin < cand < hi - margin):
            cand = 0.5 * (lo + hi)
        x_prev, f_prev = x_curr, f_curr
        x_curr = cand
    return 0.5 * (lo + hi)


# ---------------------------------------------------------------------------
# Builders for fixture sections
# ---------------------------------------------------------------------------

def build_gv08_and_gv08_t1() -> tuple[dict[str, Any], dict[str, Any]]:
    s0 = 6000.0
    k = 6200.0
    days = 30
    tna_dec = 0.6375
    div_amount = 120.0
    div_day = 15
    market_price = 385.0
    crr_steps = 400

    golden_rc = 0.621359780229
    golden_iv_bs = 0.578576163214
    golden_iv_crr400 = 0.578612748767

    r_c = tna_to_continuous_act365(tna_dec, days)
    assert r_c is not None
    tau = days / DAYS_ACT365
    tau_div = div_day / DAYS_ACT365
    pv_div = div_amount * math.exp(-r_c * tau_div)
    s_escrowed = s0 - pv_div

    iv_bs = solve_iv_safeguarded(
        lambda sig: price_european_bs(s_escrowed, k, tau, r_c, 0.0, sig, "call"),
        market_price,
    )
    min_crr_vol = abs(r_c) * math.sqrt(tau / crr_steps) * (1.0 + 1e-6) + 1e-9
    iv_crr400 = solve_iv_safeguarded(
        lambda sig: price_american_crr_escrowed(s_escrowed, k, tau, r_c, 0.0, sig, crr_steps, "call"),
        market_price,
        vol_low=max(1e-6, min_crr_vol),
    )
    iv_bs2002 = solve_iv_safeguarded(
        lambda sig: price_american_bs2002(s_escrowed, k, tau, r_c, 0.0, sig, "call"),
        market_price,
    )

    err_rc = abs(r_c - golden_rc)
    err_bs = abs(iv_bs - golden_iv_bs)
    err_crr = abs(iv_crr400 - golden_iv_crr400)
    if err_rc > 1e-9 or err_bs > 1e-9 or err_crr > 1e-7:
        raise RuntimeError(
            f"GV-08 oracle check failed: err_rc={err_rc}, err_bs={err_bs}, err_crr={err_crr}"
        )

    gv08 = {
        "id": "GV-08",
        "convention": "ESCROWED_SPOT_NO_EXTRA_T1_DISCOUNT",
        "inputs": {
            "contractType": "call",
            "S0": s0,
            "K": k,
            "calendarDays": days,
            "tnaDecimal": tna_dec,
            "discreteDividend": div_amount,
            "dividendDay": div_day,
            "marketPrice": market_price,
            "timeBasis": "ACT/365",
            "crrSteps": crr_steps,
        },
        "goldenTargets": {
            "r_c_exact": golden_rc,
            "IV_BS_escrowed": golden_iv_bs,
            "IV_CRR400_Am": golden_iv_crr400,
        },
        "tolerances": {
            "r_c_exact": 1e-9,
            "IV_BS_escrowed": 1e-9,
            "IV_CRR400_Am": 1e-7,
        },
        "oracleComputed": {
            "r_c": r_c,
            "pvDividend": pv_div,
            "spotEscrowed": s_escrowed,
            "IV_BS_escrowed": iv_bs,
            "IV_CRR400_Am": iv_crr400,
            "IV_BS2002_escrowed": iv_bs2002,
            "reconstructedPriceBs": price_european_bs(s_escrowed, k, tau, r_c, 0.0, iv_bs, "call"),
            "reconstructedPriceCrr400": price_american_crr_escrowed(
                s_escrowed, k, tau, r_c, 0.0, iv_crr400, crr_steps, "call"
            ),
            "reconstructedPriceBs2002": price_american_bs2002(s_escrowed, k, tau, r_c, 0.0, iv_bs2002, "call"),
            "absDiffFromGolden": {
                "r_c_exact": err_rc,
                "IV_BS_escrowed": err_bs,
                "IV_CRR400_Am": err_crr,
            },
        },
    }

    # GV-08-T1: S0 = 6000.0 interpreted explicitly as BYMA 24h (T+1) spot, t_1 = 1/365, flat curve r_1 = r_T = r_c.
    # Deterministic UTC timestamps: 2026-11-18 18:30:00 UTC (Wed) -> 2026-12-18 18:30:00 UTC (Fri, 30.0d),
    # dividend ex/pay at 2026-12-03 18:30:00 UTC (+15.0d).
    as_of_utc_sec = 1795026600  # 2026-11-18T18:30:00Z
    expiry_utc_sec = as_of_utc_sec + 30 * SECONDS_PER_DAY  # 2026-12-18T18:30:00Z
    div_utc_sec = as_of_utc_sec + 15 * SECONDS_PER_DAY  # 2026-12-03T18:30:00Z

    t1_years = 1.0 / DAYS_ACT365
    s_adj_t1 = s0 * math.exp(-r_c * t1_years) - pv_div

    # Sub-case 1: pure flat rate r_T = r_c (deltaExDays = 0)
    fwd_flat = s_adj_t1 * math.exp(r_c * tau)
    iv_t1_bs = solve_iv_safeguarded(
        lambda sig: price_european_bs(s_adj_t1, k, tau, r_c, 0.0, sig, "call"),
        market_price,
    )
    iv_t1_crr400 = solve_iv_safeguarded(
        lambda sig: price_american_crr_escrowed(s_adj_t1, k, tau, r_c, 0.0, sig, crr_steps, "call"),
        market_price,
        vol_low=max(1e-6, min_crr_vol),
    )
    iv_t1_bs2002 = solve_iv_safeguarded(
        lambda sig: price_american_bs2002(s_adj_t1, k, tau, r_c, 0.0, sig, "call"),
        market_price,
    )

    # Sub-case 2: BYMA standard T+1 exercise delivery at expiry (deltaAr1Days = 1, deltaExDays = 1 -> tSettle = 31/365)
    t_settle_ex1 = (days + 1) / DAYS_ACT365
    r_eff_ex1 = r_c * (t_settle_ex1 / tau)
    fwd_ex1 = s_adj_t1 * math.exp(r_eff_ex1 * tau)
    iv_t1_ex1_bs2002 = solve_iv_safeguarded(
        lambda sig: price_american_bs2002(s_adj_t1, k, tau, r_eff_ex1, 0.0, sig, "call"),
        market_price,
    )
    bounds_ex1 = american_arbitrage_bounds(s_adj_t1, k, tau, r_eff_ex1, 0.0, "call")

    gv08_t1 = {
        "id": "GV-08-T1",
        "convention": "BYMA_SPOT_T1_TO_OPTION_T0",
        "inputs": {
            "contractType": "call",
            "spot24hArs": s0,
            "K": k,
            "asOfUtcSec": as_of_utc_sec,
            "expiryDateKey": "2026-12-18",
            "expiry1530UtcSec": expiry_utc_sec,
            "calendarDays": days,
            "deltaAr1Days": 1,
            "t1Years": t1_years,
            "tnaDecimal": tna_dec,
            "flatContinuousRate": r_c,
            "dividendAmountArs": div_amount,
            "dividendExUtcSec": div_utc_sec,
            "dividendPayUtcSec": div_utc_sec,
            "marketPrice": market_price,
            "crrSteps": crr_steps,
        },
        "expected": {
            "r1Continuous": r_c,
            "pvDividendsArs": pv_div,
            "adjustedSpotArs": s_adj_t1,
            "flatExpirySettlement": {
                "deltaExDays": 0,
                "rEff": r_c,
                "forwardArs": fwd_flat,
                "IV_BS_adjusted": iv_t1_bs,
                "IV_CRR400_Am_adjusted": iv_t1_crr400,
                "IV_BS2002_Am_adjusted": iv_t1_bs2002,
                "reconstructedPriceBs2002": price_american_bs2002(
                    s_adj_t1, k, tau, r_c, 0.0, iv_t1_bs2002, "call"
                ),
            },
            "bymaExerciseT1Settlement": {
                "deltaExDays": 1,
                "tSettleYears": t_settle_ex1,
                "rEff": r_eff_ex1,
                "forwardArs": fwd_ex1,
                "lowerBoundArs": bounds_ex1["lower"],
                "upperBoundArs": bounds_ex1["upper"],
                "IV_BS2002_Am": iv_t1_ex1_bs2002,
                "reconstructedPriceBs2002": price_american_bs2002(
                    s_adj_t1, k, tau, r_eff_ex1, 0.0, iv_t1_ex1_bs2002, "call"
                ),
            },
        },
    }
    return gv08, gv08_t1


def build_ars_rate_cases() -> dict[str, Any]:
    cartesian: list[dict[str, Any]] = []
    for tna in (0.40, 0.6375, 1.00):
        for tenor in (1, 30, 60):
            rc = tna_to_continuous_act365(tna, tenor)
            assert rc is not None
            buggy_tea = math.log1p(tna)
            abs_diff = abs(rc - buggy_tea)
            diff_bps = (rc - buggy_tea) * 10_000.0
            cartesian.append(
                {
                    "id": f"ars_tna_{tna:.4f}_{tenor}d",
                    "tnaDecimal": tna,
                    "nativeTenorDays": tenor,
                    "continuousRateAct365": rc,
                    "buggyLog1pTnaDiagnostic": buggy_tea,
                    "absDiffVsBuggy": abs_diff,
                    "diffBpsVsBuggy": diff_bps,
                }
            )

    edge_valid: list[dict[str, Any]] = []
    for case_id, tna, tenor in (
        ("ars_zero_1d", 0.0, 1),
        ("ars_zero_30d", 0.0, 30),
        ("ars_negative_valid_30d", -0.05, 30),
        ("ars_negative_valid_1d", -0.25, 1),
        ("ars_near_zero_pos_1d", 1e-12, 1),
        ("ars_near_zero_neg_1d", -1e-12, 1),
        ("ars_near_zero_pos_30d", 1e-15, 30),
    ):
        rc = tna_to_continuous_act365(tna, tenor)
        assert rc is not None
        gross_period = 1.0 + tna * (tenor / DAYS_ACT365)
        reconstructed_gross = math.exp(rc * (tenor / DAYS_ACT365))
        edge_valid.append(
            {
                "id": case_id,
                "tnaDecimal": tna,
                "nativeTenorDays": tenor,
                "continuousRateAct365": rc,
                "expectedGrossPeriodFactor": gross_period,
                "reconstructedGrossPeriodFactor": reconstructed_gross,
            }
        )

    invalid_cases = [
        {
            "id": "ars_zero_tenor",
            "tnaInput": 0.40,
            "tenorInput": 0,
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_POSITIVE_TENOR",
        },
        {
            "id": "ars_negative_tenor",
            "tnaInput": 0.40,
            "tenorInput": -30,
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_POSITIVE_TENOR",
        },
        {
            "id": "ars_non_finite_tenor_inf",
            "tnaInput": 0.40,
            "tenorInput": "Infinity",
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_TENOR",
        },
        {
            "id": "ars_non_finite_tenor_nan",
            "tnaInput": 0.40,
            "tenorInput": "NaN",
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_TENOR",
        },
        {
            "id": "ars_non_finite_tna_nan",
            "tnaInput": "NaN",
            "tenorInput": 30,
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_RATE",
        },
        {
            "id": "ars_non_finite_tna_pos_inf",
            "tnaInput": "Infinity",
            "tenorInput": 30,
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_RATE",
        },
        {
            "id": "ars_log_domain_boundary_1d",
            "tnaInput": -365.0,
            "tenorInput": 1,
            "expectedContinuousRate": None,
            "classification": "INVALID_LOG_DOMAIN",
        },
        {
            "id": "ars_log_domain_below_minus_one_30d",
            "tnaInput": -15.0,
            "tenorInput": 30,
            "expectedContinuousRate": None,
            "classification": "INVALID_LOG_DOMAIN",
        },
    ]

    return {
        "cartesian": cartesian,
        "edgeValid": edge_valid,
        "invalid": invalid_cases,
    }


def build_usd_rate_cases() -> dict[str, Any]:
    overnight_valid: list[dict[str, Any]] = []
    for case_id, rate in (
        ("sofr_0045", 0.045),
        ("sofr_0053", 0.053),
        ("sofr_zero", 0.0),
        ("sofr_negative_valid", -0.005),
        ("sofr_tiny_positive", 1e-12),
    ):
        rc = usd_overnight_act360_to_continuous_act365(rate)
        assert rc is not None
        # 1 calendar day accrual on ACT/360 equals exp(r_c_ACT365 * (1 / 365))
        daily_factor_act360 = 1.0 + rate / DAYS_ACT360
        daily_factor_cont = math.exp(rc / DAYS_ACT365)
        annual_365_factor = daily_factor_act360 ** 365.0
        overnight_valid.append(
            {
                "id": case_id,
                "rateDecimalAct360": rate,
                "continuousRateAct365": rc,
                "dailyFactorAct360": daily_factor_act360,
                "dailyFactorFromContinuous": daily_factor_cont,
                "annual365CompoundedFactor": annual_365_factor,
                "buggyAnnualLog1pDiagnostic": math.log1p(rate),
            }
        )

    simple_tenor_valid: list[dict[str, Any]] = []
    for rate in (0.045, 0.053):
        for days in (30, 90, 180):
            rc = usd_act360_to_continuous_act365(rate, days)
            assert rc is not None
            horizon_factor = 1.0 + rate * (days / DAYS_ACT360)
            simple_tenor_valid.append(
                {
                    "id": f"usd_simple_{rate:.3f}_{days}d",
                    "rateDecimalAct360": rate,
                    "calendarDays": days,
                    "continuousRateAct365": rc,
                    "horizonFactorAct360": horizon_factor,
                    "reconstructedHorizonFactor": math.exp(rc * (days / DAYS_ACT365)),
                }
            )

    invalid_cases = [
        {
            "id": "sofr_nan",
            "rateInput": "NaN",
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_RATE",
        },
        {
            "id": "sofr_pos_inf",
            "rateInput": "Infinity",
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_RATE",
        },
        {
            "id": "sofr_neg_inf",
            "rateInput": "-Infinity",
            "expectedContinuousRate": None,
            "classification": "INVALID_NON_FINITE_RATE",
        },
        {
            "id": "sofr_domain_boundary_minus_360",
            "rateInput": -360.0,
            "expectedContinuousRate": None,
            "classification": "INVALID_LOG_DOMAIN",
        },
        {
            "id": "sofr_domain_below_minus_360",
            "rateInput": -400.0,
            "expectedContinuousRate": None,
            "classification": "INVALID_LOG_DOMAIN",
        },
    ]

    return {
        "overnightValid": overnight_valid,
        "simpleTenorValid": simple_tenor_valid,
        "invalid": invalid_cases,
    }


def build_benchmark_fallback_cases() -> list[dict[str, Any]]:
    def rc(tna_pct: float, days: int) -> float:
        val = tna_to_continuous_act365(tna_pct / 100.0, days)
        assert val is not None
        return val

    return [
        {
            "id": "caucion_1d_available",
            "description": "Caución overnight 1d disponible -> nodo 1d convertido con plazo nativo 1d",
            "inputs": {
                "caucion1d": {"tnaPct": 42.0, "days": 1},
                "tamarTnaPct": 45.0,
                "badlarTnaPct": 39.0,
                "plazoFijoTnaPct": 38.0,
                "lecap": {"tnaPct": 41.0, "days": 60},
                "optionsRateTnaPct": 39.0,
                "pollutedOptionsContinuousRate": math.log1p(0.39),
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 1, "continuousRateAnnual": rc(42.0, 1), "isFallback": False},
                "node30d": {"days": 30, "nativeTenorDays": 30, "continuousRateAnnual": rc(39.0, 30), "isFallback": False},
                "node60d": {"days": 60, "nativeTenorDays": 60, "continuousRateAnnual": rc(41.0, 60), "isFallback": False},
            },
        },
        {
            "id": "caucion_1d_absent_fallback_tamar_30d",
            "description": "Caución 1d ausente y fallback TAMAR 30d disponible -> nodo 1d convertido con 30d (nunca 1d)",
            "inputs": {
                "caucion1d": None,
                "tamarTnaPct": 45.0,
                "badlarTnaPct": None,
                "plazoFijoTnaPct": None,
                "lecap": None,
                "optionsRateTnaPct": 45.0,
                "pollutedOptionsContinuousRate": math.log1p(0.45),
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 30, "continuousRateAnnual": rc(45.0, 30), "isFallback": True},
                "forbiddenWrong1dConversion": rc(45.0, 1),
                "node60d": {"days": 60, "nativeTenorDays": 30, "continuousRateAnnual": rc(45.0, 30), "isFallback": True},
                "forbiddenWrong60dConversion": rc(45.0, 60),
            },
        },
        {
            "id": "caucion_1d_absent_fallback_options_rate_tna_30d",
            "description": "Caución 1d/TAMAR/BADLAR ausentes y options.rateTna (30d) disponible -> reconstruye con 30d, ignora options.continuousRate contaminada",
            "inputs": {
                "caucion1d": None,
                "tamarTnaPct": None,
                "badlarTnaPct": None,
                "plazoFijoTnaPct": None,
                "lecap": None,
                "optionsRateTnaPct": 40.0,
                "pollutedOptionsContinuousRate": math.log1p(0.40),
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 30, "continuousRateAnnual": rc(40.0, 30), "isFallback": True},
                "forbiddenWrong1dConversion": rc(40.0, 1),
                "forbiddenPollutedTeaRate": math.log1p(0.40),
            },
        },
        {
            "id": "lecap_absent_fallback_pf_30d",
            "description": "Lecap ausente y fallback PF 30d disponible -> nodo 60d convertido con 30d (nunca 60d)",
            "inputs": {
                "caucion1d": {"tnaPct": 42.0, "days": 1},
                "tamarTnaPct": None,
                "badlarTnaPct": None,
                "plazoFijoTnaPct": 38.0,
                "lecap": None,
                "optionsRateTnaPct": 38.0,
                "pollutedOptionsContinuousRate": None,
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 1, "continuousRateAnnual": rc(42.0, 1), "isFallback": False},
                "node60d": {"days": 60, "nativeTenorDays": 30, "continuousRateAnnual": rc(38.0, 30), "isFallback": True},
                "forbiddenWrong60dConversion": rc(38.0, 60),
            },
        },
        {
            "id": "lecap_absent_fallback_caucion_1d",
            "description": "Lecap y PF ausentes y fallback caución 1d disponible -> nodo 60d convertido con 1d (nunca 60d)",
            "inputs": {
                "caucion1d": {"tnaPct": 42.0, "days": 1},
                "tamarTnaPct": None,
                "badlarTnaPct": None,
                "plazoFijoTnaPct": None,
                "lecap": None,
                "optionsRateTnaPct": None,
                "pollutedOptionsContinuousRate": None,
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 1, "continuousRateAnnual": rc(42.0, 1), "isFallback": False},
                "node60d": {"days": 60, "nativeTenorDays": 1, "continuousRateAnnual": rc(42.0, 1), "isFallback": True},
                "forbiddenWrong60dConversion": rc(42.0, 60),
            },
        },
        {
            "id": "lecap_absent_fallback_monitoring_badlar_30d",
            "description": "Lecap/PF/caución ausentes y fallback BADLAR monitoreo 30d -> nodo 60d convertido con 30d (nunca 60d)",
            "inputs": {
                "caucion1d": None,
                "tamarTnaPct": None,
                "badlarTnaPct": None,
                "monitoringBadlarTnaPct": 39.5,
                "plazoFijoTnaPct": None,
                "lecap": None,
                "optionsRateTnaPct": None,
                "pollutedOptionsContinuousRate": None,
            },
            "expected": {
                "node60d": {"days": 60, "nativeTenorDays": 30, "continuousRateAnnual": rc(39.5, 30), "isFallback": True},
                "forbiddenWrong60dConversion": rc(39.5, 60),
            },
        },
        {
            "id": "all_valid_sources_absent",
            "description": "Todas las fuentes válidas ausentes -> curva vacía, NaN en core y null en DTO (nunca 0)",
            "inputs": {
                "caucion1d": None,
                "tamarTnaPct": None,
                "badlarTnaPct": None,
                "plazoFijoTnaPct": None,
                "lecap": None,
                "optionsRateTnaPct": None,
                "pollutedOptionsContinuousRate": 0.3364722366212129,
            },
            "expected": {
                "curveLength": 0,
                "interpolated30dCoreIsNaN": True,
                "dtoContinuousRate": None,
            },
        },
        {
            "id": "genuine_zero_rate_observed",
            "description": "Fuente genuinamente igual a cero -> tasa continua exactamente 0 preservada",
            "inputs": {
                "caucion1d": {"tnaPct": 0.0, "days": 1},
                "tamarTnaPct": None,
                "badlarTnaPct": 0.0,
                "plazoFijoTnaPct": 0.0,
                "lecap": {"tnaPct": 0.0, "days": 60},
                "optionsRateTnaPct": 0.0,
                "pollutedOptionsContinuousRate": None,
            },
            "expected": {
                "node1d": {"days": 1, "nativeTenorDays": 1, "continuousRateAnnual": 0.0, "isFallback": False},
                "node30d": {"days": 30, "nativeTenorDays": 30, "continuousRateAnnual": 0.0, "isFallback": False},
                "node60d": {"days": 60, "nativeTenorDays": 60, "continuousRateAnnual": 0.0, "isFallback": False},
            },
        },
    ]


def build_american_pricing_and_repricing_cases() -> dict[str, Any]:
    r_high = tna_to_continuous_act365(0.6375, 30)
    r_vhigh = tna_to_continuous_act365(1.00, 30)
    assert r_high is not None and r_vhigh is not None

    # 1) Independent BS2002 validation cases (calls with q > 0 and puts with r > 0 where early exercise is active)
    bs2002_cases: list[dict[str, Any]] = []
    for cid, ctype, s, k, days, r, q, sig in (
        ("bs2002_put_atm_ars_high", "put", 6000.0, 6000.0, 45, r_high, 0.0, 0.52),
        ("bs2002_put_itm_ars_high", "put", 6000.0, 6800.0, 60, r_high, 0.0, 0.55),
        ("bs2002_put_otm_ars_vhigh", "put", 6000.0, 5400.0, 30, r_vhigh, 0.0, 0.60),
        ("bs2002_call_div_yield_active", "call", 6000.0, 5600.0, 90, 0.08, 0.14, 0.35),
        ("bs2002_call_no_div_merton", "call", 6000.0, 6200.0, 30, r_high, 0.0, 0.50),
    ):
        tau = days / DAYS_ACT365
        am_px = price_american_bs2002(s, k, tau, r, q, sig, ctype)
        eu_px = price_european_bs(s, k, tau, r, q, sig, ctype)
        crr_px = price_american_crr_escrowed(s, k, tau, r, q, sig, 1200, ctype)
        bounds = american_arbitrage_bounds(s, k, tau, r, q, ctype)
        inverted_iv = solve_iv_safeguarded(
            lambda v: price_american_bs2002(s, k, tau, r, q, v, ctype),
            am_px,
        )
        greeks = greeks_american_bs2002_fd(s, k, tau, r, q, sig, ctype)
        bs2002_cases.append(
            {
                "id": cid,
                "contractType": ctype,
                "spot": s,
                "strike": k,
                "days": days,
                "timeToExpiry": tau,
                "rate": r,
                "dividendYield": q,
                "volatility": sig,
                "americanBs2002Price": am_px,
                "europeanBsPrice": eu_px,
                "earlyExercisePremium": am_px - eu_px,
                "crr1200DiagnosticPrice": crr_px,
                "invertedIvBs2002": inverted_iv,
                "deltaFd": greeks["delta"],
                "gammaFd": greeks["gamma"],
                "bounds": bounds,
            }
        )

    # 2) Representative ITM/ATM/OTM Calls & Puts + Deep ITM Put European-regression detector
    # Deep ITM put: S=6000, K=6800, T=60/365, r=0.621359780229, q=0, sigma=0.58:
    # Immediate intrinsic = 800.0; European BSM put is ~672 ARS (well below intrinsic due to high ARS rate!),
    # while American BS2002 put is ~840+ ARS (>800 interior with material vega, >150 ARS above European BSM!).
    deep_s = 6000.0
    deep_k = 6800.0
    deep_tau = 60.0 / DAYS_ACT365
    deep_sig = 0.58
    deep_am = price_american_bs2002(deep_s, deep_k, deep_tau, r_high, 0.0, deep_sig, "put")
    deep_eu = price_european_bs(deep_s, deep_k, deep_tau, r_high, 0.0, deep_sig, "put")
    deep_crr = price_american_crr_escrowed(deep_s, deep_k, deep_tau, r_high, 0.0, deep_sig, 800, "put")
    deep_am_iv = solve_iv_safeguarded(
        lambda v: price_american_bs2002(deep_s, deep_k, deep_tau, r_high, 0.0, v, "put"),
        deep_am,
    )
    deep_am_g = greeks_american_bs2002_fd(deep_s, deep_k, deep_tau, r_high, 0.0, deep_sig, "put")
    deep_eu_g = greeks_european_bs(deep_s, deep_k, deep_tau, r_high, 0.0, deep_sig, "put")
    assert deep_am > (deep_k - deep_s) + 15.0, f"Expected strictly interior American put > intrinsic, got {deep_am}"
    assert (deep_am - deep_eu) > 150.0, f"Expected material early exercise premium > 150 ARS, got {deep_am - deep_eu}"

    deep_itm_put_detector = {
        "id": "deep_itm_put_ars_early_exercise",
        "contractType": "put",
        "tickerByma": "GFGV6800FE",
        "spot": deep_s,
        "strike": deep_k,
        "days": 60,
        "timeToExpiry": deep_tau,
        "rateCont": r_high,
        "dividendYield": 0.0,
        "volatility": deep_sig,
        "immediateIntrinsic": deep_k - deep_s,
        "americanBs2002Price": deep_am,
        "europeanBsmPrice": deep_eu,
        "crr800Price": deep_crr,
        "invertedIvBs2002": deep_am_iv,
        "americanMinusEuropeanArs": deep_am - deep_eu,
        "americanDelta": deep_am_g["delta"],
        "europeanDelta": deep_eu_g["delta"],
        "americanGamma": deep_am_g["gamma"],
        "europeanGamma": deep_eu_g["gamma"],
    }

    # 3) Scenario repricing (Spot & CCL shocks, keeping base IV fixed, American vs European comparison)
    # Includes ITM/ATM/OTM calls and ITM/ATM/OTM puts under ADR+CCL move (prevSpot = 6000 -> projectedSpot = 6360 and 5640)
    adr_prev = 50.0
    ccl_prev = 1200.0  # S_prev = (50 * 1200) / 10 = 6000.0
    adr_shocked = 48.0
    ccl_shocked = 1175.0  # S_proj = (48 * 1175) / 10 = 5640.0
    prev_spot = (adr_prev * ccl_prev) / 10.0
    proj_spot = (adr_shocked * ccl_shocked) / 10.0
    dt_years = 1.0 / DAYS_ACT365
    tau0 = 45.0 / DAYS_ACT365
    tau1 = tau0 - dt_years

    scenario_cases: list[dict[str, Any]] = []
    for ticker, ctype, strike, iv in (
        ("GFGC5600DI", "call", 5600.0, 0.56),
        ("GFGC6000DI", "call", 6000.0, 0.52),
        ("GFGC6600DI", "call", 6600.0, 0.49),
        ("GFGV5600DI", "put", 5600.0, 0.54),
        ("GFGV6000DI", "put", 6000.0, 0.53),
        ("GFGV7200DI", "put", 7200.0, 0.58),
    ):
        am0 = price_american_bs2002(prev_spot, strike, tau0, r_high, 0.0, iv, ctype)
        am1 = price_american_bs2002(proj_spot, strike, tau1, r_high, 0.0, iv, ctype)
        am_g0 = greeks_american_bs2002_fd(prev_spot, strike, tau0, r_high, 0.0, iv, ctype)
        eu0 = price_european_bs(prev_spot, strike, tau0, r_high, 0.0, iv, ctype)
        eu1 = price_european_bs(proj_spot, strike, tau1, r_high, 0.0, iv, ctype)
        prev_close = round(am0, 4)
        fair_open_am = max(0.0, prev_close + (am1 - am0))
        delta_pct_am = ((fair_open_am - prev_close) / prev_close) * 100.0
        fair_open_eu_wrong = max(0.0, prev_close + (eu1 - eu0))
        scenario_cases.append(
            {
                "tickerByma": ticker,
                "contractType": ctype,
                "adrPrevUsd": adr_prev,
                "cclPrev": ccl_prev,
                "adrProjectedUsd": adr_shocked,
                "cclProjected": ccl_shocked,
                "prevSpotArs": prev_spot,
                "projectedSpotArs": proj_spot,
                "strikeArs": strike,
                "timeToExpiryYears": tau0,
                "dtYears": dt_years,
                "iv": iv,
                "rateCont": r_high,
                "prevCloseArs": prev_close,
                "expectedAmerican": {
                    "modelFairPrevArs": am0,
                    "modelFairProjectedArs": am1,
                    "fairOpenArs": fair_open_am,
                    "deltaRepricePct": delta_pct_am,
                    "deltaAtClose": am_g0["delta"],
                    "gammaAtClose": am_g0["gamma"],
                },
                "diagnosticEuropeanWrong": {
                    "euFairPrevArs": eu0,
                    "euFairProjectedArs": eu1,
                    "fairOpenArsWrong": fair_open_eu_wrong,
                    "fairOpenDiffAmMinusEuArs": fair_open_am - fair_open_eu_wrong,
                },
            }
        )

    # 4) Arbitrage bound & missing-parameter rejection cases
    # Note: for Put K=7200, S=6000, T=60/365, r=0.62136:
    # European floor = K*exp(-r*T) - S = 7200*0.902899 - 6000 = 500.87 ARS,
    # while American immediate intrinsic = 7200 - 6000 = 1200.0 ARS!
    # A market price of 950.0 ARS satisfies the European floor (>500.87) yet VIOLATES the American lower bound (<1200.0)!
    put_bounds = american_arbitrage_bounds(6000.0, 7200.0, 60.0 / DAYS_ACT365, r_high, 0.0, "put")
    call_bounds = american_arbitrage_bounds(6000.0, 5500.0, 30.0 / DAYS_ACT365, r_high, 0.0, "call")

    invalid_and_arbitrage_cases = [
        {
            "id": "put_between_european_floor_and_american_intrinsic",
            "contractType": "put",
            "spot": 6000.0,
            "strike": 7200.0,
            "days": 60,
            "rate": r_high,
            "marketPrice": 950.0,
            "bounds": put_bounds,
            "expectedCoreIv": None,
            "expectedStatus": "BELOW_INTRINSIC",
            "expectedReason": "BELOW_IMMEDIATE_INTRINSIC",
        },
        {
            "id": "call_below_discounted_parity_floor",
            "contractType": "call",
            "spot": 6000.0,
            "strike": 5500.0,
            "days": 30,
            "rate": r_high,
            "marketPrice": 600.0,
            "bounds": call_bounds,
            "expectedCoreIv": None,
            "expectedStatus": "BELOW_INTRINSIC",
            "expectedReason": "BELOW_DISCOUNTED_PARITY_FLOOR",
        },
        {
            "id": "call_above_upper_bound_spot",
            "contractType": "call",
            "spot": 6000.0,
            "strike": 5500.0,
            "days": 30,
            "rate": r_high,
            "marketPrice": 6050.0,
            "bounds": call_bounds,
            "expectedCoreIv": None,
            "expectedStatus": "ABOVE_UPPER_BOUND",
            "expectedReason": "EXCEEDS_AMERICAN_UPPER_BOUND",
        },
        {
            "id": "put_above_upper_bound_strike",
            "contractType": "put",
            "spot": 6000.0,
            "strike": 7200.0,
            "days": 60,
            "rate": r_high,
            "marketPrice": 7205.0,
            "bounds": put_bounds,
            "expectedCoreIv": None,
            "expectedStatus": "ABOVE_UPPER_BOUND",
            "expectedReason": "EXCEEDS_AMERICAN_UPPER_BOUND",
        },
        {
            "id": "missing_rate_nan",
            "contractType": "call",
            "spot": 6000.0,
            "strike": 6200.0,
            "days": 30,
            "rate": None,
            "marketPrice": 385.0,
            "bounds": None,
            "expectedCoreIv": None,
            "expectedStatus": "INVALID_INPUT",
            "expectedReason": "INVALID_DOMAIN",
        },
        {
            "id": "repricing_missing_iv",
            "contractType": "put",
            "spot": 6000.0,
            "strike": 6000.0,
            "days": 30,
            "rate": r_high,
            "iv": None,
            "expectedFairOpenArs": None,
            "expectedStatus": "INVALID_MISSING_IV",
            "expectedReason": "MISSING_OR_NON_POSITIVE_IV",
        },
        {
            "id": "repricing_missing_rate",
            "contractType": "put",
            "spot": 6000.0,
            "strike": 6000.0,
            "days": 30,
            "rate": None,
            "iv": 0.52,
            "expectedFairOpenArs": None,
            "expectedStatus": "INVALID_MISSING_RATE",
            "expectedReason": "MISSING_OR_NON_FINITE_RATE",
        },
    ]

    # 5) Synthetic USD futures CIP curve reference cases (Section 4.3)
    r_ars_tamar_30d = tna_to_continuous_act365(0.345, 30)
    r_ars_tpm_1d = tna_to_continuous_act365(0.33, 1)
    r_usd_sofr = usd_overnight_act360_to_continuous_act365(0.039)
    assert r_ars_tamar_30d is not None and r_ars_tpm_1d is not None and r_usd_sofr is not None
    cip_cases = [
        {
            "id": "cip_tamar_30d_sofr_act360",
            "spotA3500": 1005.5,
            "arsRateTnaPct": 34.5,
            "arsNativeTenorDays": 30,
            "arsRateSource": "BCRA TAMAR",
            "usdRatePct": 3.9,
            "usdRateSource": "NY Fed SOFR",
            "rArsContinuousAct365": r_ars_tamar_30d,
            "rUsdContinuousAct365": r_usd_sofr,
            "sampleHorizonDays": 46,
            "expectedForwardAtSampleDays": 1005.5 * math.exp((r_ars_tamar_30d - r_usd_sofr) * (46.0 / DAYS_ACT365)),
            "buggyForwardWithUsdLog1p": 1005.5
            * math.exp((r_ars_tamar_30d - math.log1p(0.039)) * (46.0 / DAYS_ACT365)),
        },
        {
            "id": "cip_tpm_1d_sofr_act360",
            "spotA3500": 1005.5,
            "arsRateTnaPct": 33.0,
            "arsNativeTenorDays": 1,
            "arsRateSource": "BCRA TPM",
            "usdRatePct": 3.9,
            "usdRateSource": "NY Fed SOFR",
            "rArsContinuousAct365": r_ars_tpm_1d,
            "rUsdContinuousAct365": r_usd_sofr,
            "sampleHorizonDays": 46,
            "expectedForwardAtSampleDays": 1005.5 * math.exp((r_ars_tpm_1d - r_usd_sofr) * (46.0 / DAYS_ACT365)),
        },
        {
            "id": "cip_zero_rates_valid",
            "spotA3500": 1000.0,
            "arsRateTnaPct": 0.0,
            "arsNativeTenorDays": 30,
            "arsRateSource": "BCRA TAMAR",
            "usdRatePct": 0.0,
            "usdRateSource": "NY Fed SOFR",
            "rArsContinuousAct365": 0.0,
            "rUsdContinuousAct365": 0.0,
            "sampleHorizonDays": 30,
            "expectedForwardAtSampleDays": 1000.0,
        },
    ]

    return {
        "bs2002Validation": bs2002_cases,
        "deepItmPutDetector": deep_itm_put_detector,
        "scenarioRepricing": scenario_cases,
        "invalidAndArbitrage": invalid_and_arbitrage_cases,
        "syntheticUsdFuturesCip": cip_cases,
    }


def build_fixture() -> dict[str, Any]:
    gv08, gv08_t1 = build_gv08_and_gv08_t1()
    ars_rates = build_ars_rate_cases()
    usd_rates = build_usd_rate_cases()
    benchmark_fallbacks = build_benchmark_fallback_cases()
    pricing = build_american_pricing_and_repricing_cases()

    return {
        "schemaVersion": "1.0.0",
        "piece": "P0-2",
        "metadata": {
            "generator": "tools/gen_byma_rates_pricing_fixture.py",
            "pythonStdlibOnly": True,
            "allowNanJson": False,
            "conventions": {
                "arsTnaBasis": "ACT/365",
                "usdOvernightSofrBasis": "ACT/360",
                "continuousTargetBasis": "ACT/365",
                "bymaStockSettlement": "T+1 (24hs)",
                "bymaOptionSettlement": "T+0",
                "exerciseStyle": "AMERICAN",
                "gv08DividendModel": "ESCROWED_SPOT_NO_REINTRODUCED_DISCRETE_DIV",
            },
            "crrSteps": 400,
            "solver": {
                "algorithm": "safeguarded_secant_bisection",
                "volatilityDomain": [1e-6, 9.99],
                "priceResidualTolerance": 1e-12,
                "volatilityBracketTolerance": 1e-14,
                "maxIterations": 200,
            },
            "predefinedTolerances": {
                "ratesAbsTol": 1e-9,
                "gv08RcExactAbsTol": 1e-9,
                "gv08IvBsEscrowedAbsTol": 1e-9,
                "gv08IvCrr400AmAbsTol": 1e-7,
                "bs2002PriceRelTol": 1e-6,
                "bs2002PriceAbsFloorTol": 5e-4,
                "bs2002IvAbsTol": 1e-6,
                "bs2002GreeksFdRelTol": 1e-5,
                "roundTripPriceAbsTol": 1e-7,
                "cipForwardAbsTol": 1e-9,
            },
        },
        "gv08": gv08,
        "gv08T1": gv08_t1,
        "arsRates": ars_rates,
        "usdRates": usd_rates,
        "benchmarkFallbacks": benchmark_fallbacks,
        "americanPricing": pricing,
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "byma_rates_pricing_reference.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = build_fixture()
    serialized = json.dumps(payload, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    out_path.write_text(serialized, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
