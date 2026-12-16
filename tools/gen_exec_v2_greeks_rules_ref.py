"""Independent Python stdlib oracle for EXEC-V2-P3.

Covers:
  1. ORATS `updatedAt` parsing (ISO-8601 UTC/offset vs space-separated `"YYYY-MM-DD HH:MM:SS"` UTC vs invalid naive `T`).
  2. ORATS `/live/strikes/options` Call/Put OCC split detection on same-(expirDate, strike) collisions.
  3. Sub-second portfolio Greeks (European BSM analytical calculus, American BS2002 central FD,
     American discrete-dividend CRR lattice central FD, US equity spot, beta-weighted SPY delta,
     and honest NaN propagation when IV or beta is absent).
  4. Trailing Take-Profit exact Micros HWM state machine (`OFFSET` vs `PCT_BPS` integer truncation,
     XOR config rejection) and Spot Trigger Schmitt hysteresis + debounce state machine.

Outputs `fixtures/exec_v2_greeks_rules_reference.json` deterministically (pure LF).
"""
from __future__ import annotations

import hashlib
import json
import math
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "fixtures" / "exec_v2_greeks_rules_reference.json"

MICROS_PER_DOLLAR = 1_000_000

ISO_TZ_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$"
)
SPACE_UTC_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$"
)
OCC_RE = re.compile(r"^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")


# ---------------------------------------------------------------------------
# 1. ORATS timestamp & OCC Call/Put collision oracle
# ---------------------------------------------------------------------------

def oracle_parse_orats_updated_at(raw: str | None) -> int | None:
    if raw is None or not isinstance(raw, str):
        return None
    s = raw.strip()
    if s == "":
        return None
    m_space = SPACE_UTC_RE.match(s)
    if m_space is not None:
        iso = (
            f"{m_space.group(1)}-{m_space.group(2)}-{m_space.group(3)}"
            f"T{m_space.group(4)}:{m_space.group(5)}:{m_space.group(6)}"
            + (f".{m_space.group(7)}" if m_space.group(7) else "")
            + "+00:00"
        )
        try:
            dt = datetime.fromisoformat(iso)
            sec = int(dt.timestamp())
            return sec if sec > 0 else None
        except ValueError:
            return None

    m_iso = ISO_TZ_RE.match(s)
    if m_iso is not None:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        try:
            dt = datetime.fromisoformat(iso)
            sec = int(dt.astimezone(timezone.utc).timestamp())
            return sec if sec > 0 else None
        except ValueError:
            return None

    return None


def oracle_split_occ_for_orats(occ_list: list[str]) -> dict[str, Any]:
    cleaned = [c.strip().upper().removeprefix("O:") for c in occ_list if c.strip()]
    seen: set[str] = set()
    unique: list[str] = []
    for sym in cleaned:
        if sym not in seen:
            seen.add(sym)
            unique.append(sym)

    by_strike_exp: dict[tuple[str, str, int], set[str]] = {}
    parsed_meta: dict[str, tuple[str, str, str, int]] = {}
    for sym in unique:
        m = OCC_RE.match(sym)
        if m is None:
            continue
        root = m.group(1)
        exp = f"20{m.group(2)}-{m.group(3)}-{m.group(4)}"
        cp = m.group(5)
        strike_milli = int(m.group(6))
        parsed_meta[sym] = (root, exp, cp, strike_milli)
        by_strike_exp.setdefault((root, exp, strike_milli), set()).add(cp)

    has_collision = any({"C", "P"}.issubset(sides) for sides in by_strike_exp.values())
    if not has_collision:
        return {
            "splitCollisionDetected": False,
            "requestsIssued": 1 if unique else 0,
            "batches": [unique] if unique else [],
        }

    calls = [s for s in unique if parsed_meta.get(s, ("", "", "?", 0))[2] == "C"]
    puts = [s for s in unique if parsed_meta.get(s, ("", "", "?", 0))[2] == "P"]
    batches = [b for b in (calls, puts) if len(b) > 0]
    return {
        "splitCollisionDetected": True,
        "requestsIssued": len(batches),
        "batches": batches,
    }


# ---------------------------------------------------------------------------
# 2. Portfolio Greeks independent mathematical oracle
# ---------------------------------------------------------------------------

def _gl_nodes_weights(n: int) -> list[tuple[float, float]]:
    pairs: list[tuple[float, float]] = []
    m = (n + 1) // 2
    for i in range(1, m + 1):
        z = math.cos(math.pi * (i - 0.25) / (n + 0.5))
        for _ in range(12):
            p1, p2 = 1.0, 0.0
            for j in range(1, n + 1):
                p3 = p2
                p2 = p1
                p1 = ((2.0 * j - 1.0) * z * p2 - (j - 1.0) * p3) / j
            pp = n * (z * p1 - p2) / (z * z - 1.0)
            z1 = z
            z = z1 - p1 / pp
            if abs(z - z1) < 1e-15:
                break
        w = 2.0 / ((1.0 - z * z) * pp * pp)
        pairs.append((-z, w))
        if abs(z) > 1e-15:
            pairs.append((z, w))
    pairs.sort(key=lambda t: t[0])
    return pairs


GL_QUAD = _gl_nodes_weights(64)


def norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def norm_pdf(x: float) -> float:
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def bvn_cdf(a: float, b: float, rho: float) -> float:
    if rho == 0.0:
        return norm_cdf(a) * norm_cdf(b)
    if rho >= 1.0:
        return norm_cdf(min(a, b))
    if rho <= -1.0:
        return max(0.0, norm_cdf(a) - norm_cdf(-b))
    theta_max = math.asin(max(-1.0, min(1.0, rho)))
    half = 0.5 * theta_max
    integ = 0.0
    a2_b2 = a * a + b * b
    ab2 = 2.0 * a * b
    for node, weight in GL_QUAD:
        th = half + half * node
        cos_sq = max(1e-30, math.cos(th) ** 2)
        expo = -(a2_b2 - ab2 * math.sin(th)) / (2.0 * cos_sq)
        if expo > -740.0:
            integ += weight * math.exp(expo)
    return max(0.0, min(1.0, norm_cdf(a) * norm_cdf(b) + (half * integ) / (2.0 * math.pi)))


def safe_exp(val: float) -> float:
    if val <= -745.0:
        return 0.0
    if val >= 709.0:
        return float("inf")
    return math.exp(val)


def bsm_analytical_greeks(
    spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str
) -> dict[str, float]:
    rt = math.sqrt(tau)
    sig_rt = vol * rt
    d1 = (math.log(spot / strike) + (rate - div_q + 0.5 * vol * vol) * tau) / sig_rt
    d2 = d1 - sig_rt
    exp_qt = math.exp(-div_q * tau)
    exp_rt = math.exp(-rate * tau)
    pdf_d1 = norm_pdf(d1)

    if ctype == "call":
        nd1 = norm_cdf(d1)
        nd2 = norm_cdf(d2)
        price = spot * exp_qt * nd1 - strike * exp_rt * nd2
        delta = exp_qt * nd1
        theta = -(spot * exp_qt * pdf_d1 * vol) / (2.0 * rt) - rate * strike * exp_rt * nd2 + div_q * spot * exp_qt * nd1
        rho = strike * tau * exp_rt * nd2
        charm_common = (2.0 * (rate - div_q) * tau - d2 * sig_rt) / (2.0 * tau * sig_rt)
        charm = div_q * exp_qt * nd1 - exp_qt * pdf_d1 * charm_common
    else:
        n_neg_d1 = norm_cdf(-d1)
        n_neg_d2 = norm_cdf(-d2)
        price = strike * exp_rt * n_neg_d2 - spot * exp_qt * n_neg_d1
        delta = exp_qt * (norm_cdf(d1) - 1.0)
        theta = -(spot * exp_qt * pdf_d1 * vol) / (2.0 * rt) + rate * strike * exp_rt * n_neg_d2 - div_q * spot * exp_qt * n_neg_d1
        rho = -strike * tau * exp_rt * n_neg_d2
        charm_common = (2.0 * (rate - div_q) * tau - d2 * sig_rt) / (2.0 * tau * sig_rt)
        charm = -div_q * exp_qt * n_neg_d1 - exp_qt * pdf_d1 * charm_common

    gamma = (exp_qt * pdf_d1) / (spot * sig_rt)
    vega = spot * exp_qt * pdf_d1 * rt
    vanna = -exp_qt * pdf_d1 * (d2 / vol)
    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "thetaDaily": theta / 365.0,
        "vega": vega,
        "vegaPer1Pct": vega / 100.0,
        "rho": rho,
        "vanna": vanna,
        "charm": charm,
    }


def _bs2002_phi(s: float, tau: float, gamma: float, h: float, b_i: float, r: float, b: float, vol: float, log_base: float) -> float:
    v2 = vol * vol
    lam = -r + gamma * b + 0.5 * gamma * (gamma - 1.0) * v2
    kappa = (2.0 * b) / v2 + (2.0 * gamma - 1.0)
    sig_rt = vol * math.sqrt(tau)
    d1 = -(math.log(s / h) + (b + (gamma - 0.5) * v2) * tau) / sig_rt
    d2 = d1 - (2.0 * math.log(b_i / s)) / sig_rt
    lp = lam * tau + log_base
    t1 = safe_exp(lp) * norm_cdf(d1)
    cdf2 = norm_cdf(d2)
    t2 = safe_exp(lp + kappa * math.log(b_i / s)) * cdf2 if cdf2 > 0.0 else 0.0
    return t1 - t2


def _bs2002_psi(s: float, t2: float, gamma: float, h: float, i2: float, i1: float, t1: float, r: float, b: float, vol: float, log_base: float) -> float:
    v2 = vol * vol
    lam = -r + gamma * b + 0.5 * gamma * (gamma - 1.0) * v2
    kappa = (2.0 * b) / v2 + (2.0 * gamma - 1.0)
    drift = b + (gamma - 0.5) * v2
    rt1 = vol * math.sqrt(t1)
    rt2 = vol * math.sqrt(t2)
    rho = math.sqrt(t1 / t2)
    e1 = (math.log(s / i1) + drift * t1) / rt1
    e2 = (math.log((i2 * i2) / (s * i1)) + drift * t1) / rt1
    e3 = (math.log(s / i1) - drift * t1) / rt1
    e4 = (math.log((i2 * i2) / (s * i1)) - drift * t1) / rt1
    f1 = (math.log(s / h) + drift * t2) / rt2
    f2 = (math.log((i2 * i2) / (s * h)) + drift * t2) / rt2
    f3 = (math.log((i1 * i1) / (s * h)) + drift * t2) / rt2
    f4 = (math.log((s * i1 * i1) / (h * i2 * i2)) + drift * t2) / rt2
    lp = lam * t2 + log_base
    c1 = bvn_cdf(-e1, -f1, rho)
    c2 = bvn_cdf(-e2, -f2, rho)
    c3 = bvn_cdf(-e3, -f3, -rho)
    c4 = bvn_cdf(-e4, -f4, -rho)
    m1 = safe_exp(lp) * c1 if c1 > 0.0 else 0.0
    m2 = safe_exp(lp + kappa * math.log(i2 / s)) * c2 if c2 > 0.0 else 0.0
    m3 = safe_exp(lp + kappa * math.log(i1 / s)) * c3 if c3 > 0.0 else 0.0
    m4 = safe_exp(lp + kappa * math.log(i1 / i2)) * c4 if c4 > 0.0 else 0.0
    return m1 - m2 - m3 + m4


def _bs2002_call(s: float, x: float, tau: float, r: float, b: float, vol: float) -> float:
    euro = bsm_analytical_greeks(s, x, tau, r, r - b, vol, "call")["price"]
    intrinsic = max(0.0, s - x)
    if b >= r:
        return max(euro, intrinsic)
    v2 = vol * vol
    c0 = 0.5 - b / v2
    disc = c0 * c0 + (2.0 * r) / v2
    beta = (c0 + math.sqrt(disc)) if c0 >= 0.0 else ((2.0 * r) / v2) / (-c0 + math.sqrt(disc))
    if beta <= 1.0:
        return max(euro, intrinsic)
    div_q = r - b
    b_zero = max(x, (r / div_q) * x)
    span = (x / (beta - 1.0)) if r <= div_q else ((beta / (beta - 1.0) - r / div_q) * x)
    if span <= 1e-12 * x:
        return max(euro, intrinsic)
    t1 = 0.5 * (math.sqrt(5.0) - 1.0) * tau
    g_tau = -(vol * vol) / b if (b < 0.0 and math.sqrt(tau) > (-vol / b)) else (b * tau + 2.0 * vol * math.sqrt(tau))
    dt1 = tau - t1
    g_dt1 = -(vol * vol) / b if (b < 0.0 and math.sqrt(dt1) > (-vol / b)) else (b * dt1 + 2.0 * vol * math.sqrt(dt1))
    i2 = b_zero + span * (-math.expm1(-g_tau * (x * x) / (span * b_zero)))
    i1 = b_zero + span * (-math.expm1(-g_dt1 * (x * x) / (span * b_zero)))
    if s >= i2:
        return max(euro, s - x)
    ls = math.log(s)
    l2b = beta * math.log(s / i2)
    l1b = beta * math.log(s / i1)
    val = (
        (i2 - x) * safe_exp(l2b)
        - (i2 - x) * _bs2002_phi(s, t1, beta, i2, i2, r, b, vol, l2b)
        + _bs2002_phi(s, t1, 1.0, i2, i2, r, b, vol, ls)
        - _bs2002_phi(s, t1, 1.0, i1, i2, r, b, vol, ls)
        - x * _bs2002_phi(s, t1, 0.0, i2, i2, r, b, vol, 0.0)
        + x * _bs2002_phi(s, t1, 0.0, i1, i2, r, b, vol, 0.0)
        + (i1 - x) * _bs2002_phi(s, t1, beta, i1, i2, r, b, vol, l1b)
        - (i1 - x) * _bs2002_psi(s, tau, beta, i1, i2, i1, t1, r, b, vol, l1b)
        + _bs2002_psi(s, tau, 1.0, i1, i2, i1, t1, r, b, vol, ls)
        - _bs2002_psi(s, tau, 1.0, x, i2, i1, t1, r, b, vol, ls)
        - x * _bs2002_psi(s, tau, 0.0, i1, i2, i1, t1, r, b, vol, 0.0)
        + x * _bs2002_psi(s, tau, 0.0, x, i2, i1, t1, r, b, vol, 0.0)
    )
    return max(val, euro, intrinsic)


def price_bs2002(spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str) -> float:
    b = rate - div_q
    if ctype == "call":
        if rate >= 0.0 and div_q <= 0.0:
            return bsm_analytical_greeks(spot, strike, tau, rate, div_q, vol, "call")["price"]
        return _bs2002_call(spot, strike, tau, rate, b, vol)
    if rate <= 0.0 and div_q >= 0.0:
        return bsm_analytical_greeks(spot, strike, tau, rate, div_q, vol, "put")["price"]
    return _bs2002_call(strike, spot, tau, div_q, -b, vol)


def american_bs2002_fd_greeks(
    spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str
) -> dict[str, float]:
    if (ctype == "call" and rate >= 0.0 and div_q <= 0.0) or (ctype == "put" and rate <= 0.0 and div_q >= 0.0):
        return bsm_analytical_greeks(spot, strike, tau, rate, div_q, vol, ctype)
    ds = (
        min(spot * 0.005, max(spot * 0.0005, 0.1 * spot * vol * math.sqrt(max(tau, 1e-6))))
        if tau <= 7.0 / 365.0
        else spot * 1e-4
    )
    dv = min(vol * 1e-4, 0.25 * vol)
    dt = min(1e-4, 0.25 * tau)
    dr = 1e-4

    def p(s: float, t: float, r: float, v: float) -> float:
        return price_bs2002(s, strike, t, r, div_q, v, ctype)

    price = p(spot, tau, rate, vol)
    v_up_s = p(spot + ds, tau, rate, vol)
    v_dn_s = p(spot - ds, tau, rate, vol)
    delta = (v_up_s - v_dn_s) / (2.0 * ds)
    gamma = (v_up_s - 2.0 * price + v_dn_s) / (ds * ds)

    v_up_t = p(spot, tau + dt, rate, vol)
    v_dn_t = p(spot, tau - dt, rate, vol)
    theta = (v_dn_t - v_up_t) / (2.0 * dt)
    theta_daily = theta / 365.0

    v_up_v = p(spot, tau, rate, vol + dv)
    v_dn_v = p(spot, tau, rate, vol - dv)
    vega = (v_up_v - v_dn_v) / (2.0 * dv)

    if ctype == "call" and rate - dr < 0.0:
        v_1r = p(spot, tau, rate + dr, vol)
        v_2r = p(spot, tau, rate + 2.0 * dr, vol)
        rho = (-3.0 * price + 4.0 * v_1r - v_2r) / (2.0 * dr)
    else:
        rho = (p(spot, tau, rate + dr, vol) - p(spot, tau, rate - dr, vol)) / (2.0 * dr)

    vanna = (
        p(spot + ds, tau, rate, vol + dv)
        - p(spot + ds, tau, rate, vol - dv)
        - p(spot - ds, tau, rate, vol + dv)
        + p(spot - ds, tau, rate, vol - dv)
    ) / (4.0 * ds * dv)

    d_up_t = (p(spot + ds, tau + dt, rate, vol) - p(spot - ds, tau + dt, rate, vol)) / (2.0 * ds)
    d_dn_t = (p(spot + ds, tau - dt, rate, vol) - p(spot - ds, tau - dt, rate, vol)) / (2.0 * ds)
    charm = (d_dn_t - d_up_t) / (2.0 * dt)

    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "thetaDaily": theta_daily,
        "vega": vega,
        "vegaPer1Pct": vega / 100.0,
        "rho": rho,
        "vanna": vanna,
        "charm": charm,
    }


def crr_discrete_price(
    ctype: str, spot: float, strike: float, t_exp: float, rate: float, div_q: float, vol: float, divs: list[tuple[float, float]], steps: int = 200
) -> float:
    pv0 = sum(amt * math.exp(-rate * td) for td, amt in divs)
    escrowed = spot - pv0
    dt = t_exp / steps
    dx = vol * math.sqrt(dt)
    u = math.exp(dx)
    d = 1.0 / u
    growth = math.exp((rate - div_q) * dt)
    disc = math.exp(-rate * dt)
    p_u = (growth - d) / (u - d)
    p_d = 1.0 - p_u

    vals = [0.0] * (steps + 1)
    for j in range(steps + 1):
        s_node = escrowed * math.exp((steps - 2 * j) * dx)
        payoff = (s_node - strike) if ctype == "call" else (strike - s_node)
        vals[j] = payoff if payoff > 0.0 else 0.0

    for i in range(steps - 1, -1, -1):
        t_i = i * dt
        pv_rem = sum(amt * math.exp(-rate * (td - t_i)) for td, amt in divs if td > t_i)
        for j in range(i + 1):
            hold = disc * (p_u * vals[j] + p_d * vals[j + 1])
            s_cum = escrowed * math.exp((i - 2 * j) * dx) + pv_rem
            exer = (s_cum - strike) if ctype == "call" else (strike - s_cum)
            vals[j] = exer if exer > hold else hold
    return vals[0]


def american_crr_discrete_fd_greeks(
    spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str, divs: list[tuple[float, float]], steps: int = 200
) -> dict[str, float]:
    ds = (
        min(spot * 0.005, max(spot * 0.0005, 0.1 * spot * vol * math.sqrt(max(tau, 1e-6))))
        if tau <= 7.0 / 365.0
        else spot * 1e-4
    )
    dv = min(vol * 1e-4, 0.25 * vol)
    active_divs = [(td, amt) for td, amt in divs if 0.0 < td <= tau]
    min_div_time = min((td for td, _ in active_divs), default=float("inf"))
    use_backward = min_div_time <= 1e-7
    if use_backward:
        dt = min(1e-4, 0.25 * tau)
    elif math.isfinite(min_div_time):
        dt = min(1e-4, 0.25 * tau, 0.5 * min_div_time)
    else:
        dt = min(1e-4, 0.25 * tau)
    dr = 1e-4

    def p(s: float, dt_rem: float, r: float, v: float) -> float:
        t_eval = tau + dt_rem
        shifted = active_divs if dt_rem == 0.0 else [(min(t_eval, td + dt_rem), amt) for td, amt in active_divs]
        return crr_discrete_price(ctype, s, strike, t_eval, r, div_q, v, shifted, steps)

    price = p(spot, 0.0, rate, vol)
    v_up_s = p(spot + ds, 0.0, rate, vol)
    v_dn_s = p(spot - ds, 0.0, rate, vol)
    delta = (v_up_s - v_dn_s) / (2.0 * ds)
    gamma = (v_up_s - 2.0 * price + v_dn_s) / (ds * ds)

    v_up_t = p(spot, dt, rate, vol)
    if use_backward:
        theta = (price - v_up_t) / dt
    else:
        v_dn_t = p(spot, -dt, rate, vol)
        theta = (v_dn_t - v_up_t) / (2.0 * dt)
    theta_daily = theta / 365.0

    v_up_v = p(spot, 0.0, rate, vol + dv)
    v_dn_v = p(spot, 0.0, rate, vol - dv)
    vega = (v_up_v - v_dn_v) / (2.0 * dv)
    rho = (p(spot, 0.0, rate + dr, vol) - p(spot, 0.0, rate - dr, vol)) / (2.0 * dr)

    vanna = (
        p(spot + ds, 0.0, rate, vol + dv)
        - p(spot + ds, 0.0, rate, vol - dv)
        - p(spot - ds, 0.0, rate, vol + dv)
        + p(spot - ds, 0.0, rate, vol - dv)
    ) / (4.0 * ds * dv)

    d_up_t = (p(spot + ds, dt, rate, vol) - p(spot - ds, dt, rate, vol)) / (2.0 * ds)
    if use_backward:
        charm = (delta - d_up_t) / dt
    else:
        d_dn_t = (p(spot + ds, -dt, rate, vol) - p(spot - ds, -dt, rate, vol)) / (2.0 * ds)
        charm = (d_dn_t - d_up_t) / (2.0 * dt)

    return {
        "price": price,
        "delta": delta,
        "gamma": gamma,
        "theta": theta,
        "thetaDaily": theta_daily,
        "vega": vega,
        "vegaPer1Pct": vega / 100.0,
        "rho": rho,
        "vanna": vanna,
        "charm": charm,
    }


def oracle_portfolio_greeks(spy_spot: float | None, positions: list[dict[str, Any]]) -> dict[str, Any]:
    total_legs = len(positions)
    covered = 0
    has_unavail = False
    has_missing_beta = False

    sum_delta = 0.0
    sum_beta_delta = 0.0
    sum_gamma_1pct = 0.0
    sum_theta_day = 0.0
    sum_vega_1pt = 0.0
    sum_vanna_1pt = 0.0
    sum_charm_day = 0.0
    pos_out: list[dict[str, Any]] = []

    for pos in positions:
        spot = pos.get("spot")
        qty = pos["signedQty"]
        mult = pos["multiplier"]
        beta = pos.get("betaToSpy")

        if pos["assetClass"] == "US_EQUITY":
            covered += 1
            ds = qty * mult
            bw = (spot / spy_spot) * beta * ds if (spy_spot is not None and spy_spot > 0 and beta is not None) else None
            sum_delta += ds
            if bw is None:
                has_missing_beta = True
            else:
                sum_beta_delta += bw
            pos_out.append({
                "id": pos["id"],
                "status": "OK",
                "model": "EQUITY_SPOT",
                "deltaShares": ds,
                "spyBetaWeightedDelta": bw,
                "gammaDollarsPer1Pct": 0.0,
                "thetaDollarsPerDay": 0.0,
                "vegaDollarsPer1VolPt": 0.0,
                "vannaDollarsPer1VolPt": 0.0,
                "charmDollarsPerDay": 0.0,
            })
            continue

        iv = pos.get("iv")
        tau = pos.get("timeToExpiryYears")
        rate = pos.get("rate")
        div_q = pos.get("dividendYield")
        strike = pos.get("strike")
        ctype = pos.get("optionType")
        if (
            spot is None or spot <= 0
            or strike is None or strike <= 0
            or tau is None or tau <= 0
            or iv is None or iv <= 0
            or rate is None or div_q is None or div_q < 0
            or ctype not in ("call", "put")
        ):
            has_unavail = True
            pos_out.append({"id": pos["id"], "status": "UNAVAILABLE", "model": "UNAVAILABLE"})
            continue

        raw_divs = [(d["time"], d["amount"]) for d in pos.get("discreteDividends", []) if 0 < d["time"] <= tau and d["amount"] > 0]
        style = pos.get("exerciseStyle", "AMERICAN")
        if style == "EUROPEAN":
            ug = bsm_analytical_greeks(spot, strike, tau, rate, div_q, iv, ctype)
            model = "BSM_EUROPEAN"
        elif len(raw_divs) > 0:
            ug = american_crr_discrete_fd_greeks(spot, strike, tau, rate, div_q, iv, ctype, raw_divs, pos.get("crrSteps", 200))
            model = "AMERICAN_CRR_DISCRETE_FD"
        else:
            ug = american_bs2002_fd_greeks(spot, strike, tau, rate, div_q, iv, ctype)
            model = "AMERICAN_BS2002_FD"

        scale = qty * mult
        ds = scale * ug["delta"]
        bw = (spot / spy_spot) * beta * ds if (spy_spot is not None and spy_spot > 0 and beta is not None) else None
        g1 = scale * ug["gamma"] * spot * spot * 0.01
        td = scale * ug["thetaDaily"]
        v1 = scale * ug["vegaPer1Pct"]
        va1 = scale * ug["vanna"] * spot * 0.01
        chd = scale * (ug["charm"] / 365.0) * spot

        covered += 1
        sum_delta += ds
        sum_gamma_1pct += g1
        sum_theta_day += td
        sum_vega_1pt += v1
        sum_vanna_1pt += va1
        sum_charm_day += chd
        if bw is None:
            has_missing_beta = True
        else:
            sum_beta_delta += bw

        pos_out.append({
            "id": pos["id"],
            "status": "OK",
            "model": model,
            "deltaShares": ds,
            "spyBetaWeightedDelta": bw,
            "gammaDollarsPer1Pct": g1,
            "thetaDollarsPerDay": td,
            "vegaDollarsPer1VolPt": v1,
            "vannaDollarsPer1VolPt": va1,
            "charmDollarsPerDay": chd,
        })

    return {
        "coveredLegs": covered,
        "totalLegs": total_legs,
        "netDeltaShares": None if has_unavail else sum_delta,
        "spyBetaWeightedDelta": None if (has_unavail or has_missing_beta) else sum_beta_delta,
        "netGammaDollarsPer1Pct": None if has_unavail else sum_gamma_1pct,
        "netThetaDollarsPerDay": None if has_unavail else sum_theta_day,
        "netVegaDollarsPer1VolPt": None if has_unavail else sum_vega_1pt,
        "netVannaDollarsPer1VolPt": None if has_unavail else sum_vanna_1pt,
        "netCharmDollarsPerDay": None if has_unavail else sum_charm_day,
        "positions": pos_out,
    }


# ---------------------------------------------------------------------------
# 3. Trailing TP + Spot Trigger state machines
# ---------------------------------------------------------------------------

def oracle_trailing_step(
    open_net_debit: int,
    close_net_debit: int,
    prev_hwm: int | None,
    prev_armed: bool,
    activation: int,
    offset_micros: int | None,
    pct_bps: int | None,
) -> dict[str, Any]:
    pnl_unit = -(open_net_debit + close_net_debit)
    has_off = offset_micros is not None
    has_pct = pct_bps is not None
    if activation < 0 or (has_off == has_pct) or (has_off and offset_micros <= 0) or (has_pct and (pct_bps <= 0 or pct_bps >= 10_000)):
        return {
            "ok": False,
            "errorCode": "INVALID_TRAILING_CONFIG",
            "pnlUnitMicros": str(pnl_unit),
            "armed": prev_armed,
            "hwmMicros": None if prev_hwm is None else str(prev_hwm),
            "trailMicros": "0",
            "stopLevelMicros": None,
            "triggered": False,
        }
    armed = prev_armed or (pnl_unit >= activation)
    hwm = prev_hwm
    if armed and (hwm is None or pnl_unit > hwm):
        hwm = pnl_unit

    trail = 0
    if armed and hwm is not None:
        if offset_micros is not None:
            trail = offset_micros
        elif pct_bps is not None and hwm > 0:
            trail = (hwm * pct_bps) // 10_000

    stop = (hwm - trail) if (armed and hwm is not None and trail > 0) else None
    triggered = bool(armed and stop is not None and trail > 0 and pnl_unit <= stop)
    return {
        "ok": True,
        "errorCode": None,
        "pnlUnitMicros": str(pnl_unit),
        "armed": armed,
        "hwmMicros": None if hwm is None else str(hwm),
        "trailMicros": str(trail),
        "stopLevelMicros": None if stop is None else str(stop),
        "triggered": triggered,
    }


def oracle_spot_step(
    direction: str,
    level_micros: int,
    hysteresis_bps: int,
    debounce_ms: int,
    spot_micros: int | None,
    now_ms: int,
    prev_since: int | None,
) -> dict[str, Any]:
    if level_micros <= 0 or hysteresis_bps < 0 or hysteresis_bps >= 10_000 or debounce_ms < 0:
        return {"ok": False, "errorCode": "INVALID_SPOT_TRIGGER_CONFIG", "triggered": False}
    band = (level_micros * hysteresis_bps) // 10_000
    entry_thresh = level_micros + band if direction == "ABOVE" else level_micros - band
    if spot_micros is None or spot_micros <= 0:
        return {
            "ok": False,
            "errorCode": "UNAVAILABLE_SPOT",
            "entryThresholdMicros": str(entry_thresh),
            "conditionMet": False,
            "conditionSinceMs": None,
            "elapsedMs": 0,
            "triggered": False,
        }

    if direction == "ABOVE":
        crossed_entry = spot_micros > entry_thresh if hysteresis_bps == 0 else spot_micros >= entry_thresh
        remains_beyond = spot_micros > level_micros
    else:
        crossed_entry = spot_micros < entry_thresh if hysteresis_bps == 0 else spot_micros <= entry_thresh
        remains_beyond = spot_micros < level_micros

    if prev_since is None:
        if not crossed_entry:
            return {
                "ok": True,
                "errorCode": None,
                "entryThresholdMicros": str(entry_thresh),
                "conditionMet": False,
                "conditionSinceMs": None,
                "elapsedMs": 0,
                "triggered": False,
            }
        return {
            "ok": True,
            "errorCode": None,
            "entryThresholdMicros": str(entry_thresh),
            "conditionMet": True,
            "conditionSinceMs": now_ms,
            "elapsedMs": 0,
            "triggered": debounce_ms == 0,
        }

    if not remains_beyond:
        return {
            "ok": True,
            "errorCode": None,
            "entryThresholdMicros": str(entry_thresh),
            "conditionMet": False,
            "conditionSinceMs": None,
            "elapsedMs": 0,
            "triggered": False,
        }

    since = prev_since if now_ms >= prev_since else now_ms
    elapsed = max(0, now_ms - since)
    return {
        "ok": True,
        "errorCode": None,
        "entryThresholdMicros": str(entry_thresh),
        "conditionMet": True,
        "conditionSinceMs": since,
        "elapsedMs": elapsed,
        "triggered": elapsed >= debounce_ms,
    }


def build_reference() -> dict[str, Any]:
    ts_inputs = [
        "2026-06-15T14:32:10Z",
        "2026-06-15T14:32:10.750Z",
        "2026-06-15T10:32:10-04:00",
        "2026-06-15 14:32:10",
        "2026-06-15 14:32:10.500",
        "2026-11-20T18:00:00",
        "2026-02-30 10:00:00",
        "not-a-timestamp",
        "",
    ]
    orats_timestamps = [{"input": s, "expectedUtcSec": oracle_parse_orats_updated_at(s)} for s in ts_inputs]

    split_inputs = [
        ("straddle_same_strike", ["SPY260717C00690000", "SPY260717P00690000"]),
        ("iron_butterfly_collision", ["O:SPY260717P00685000", "O:SPY260717P00690000", "O:SPY260717C00690000", "O:SPY260717C00695000"]),
        ("disjoint_iron_condor", ["SPY260717P00680000", "SPY260717P00685000", "SPY260717C00695000", "SPY260717C00700000"]),
    ]
    orats_splits = [{"id": cid, "inputOccs": occs, **oracle_split_occ_for_orats(occs)} for cid, occs in split_inputs]

    # Portfolio Greeks scenarios
    mixed_positions = [
        {
            "id": "xsp_euro_short_put",
            "assetClass": "US_OPTION",
            "symbol": "XSP260717P00690000",
            "underlying": "XSP",
            "signedQty": -2,
            "multiplier": 100,
            "spot": 692.5,
            "betaToSpy": 1.0,
            "strike": 690.0,
            "timeToExpiryYears": 30.0 / 365.0,
            "rate": 0.045,
            "dividendYield": 0.013,
            "iv": 0.175,
            "optionType": "put",
            "exerciseStyle": "EUROPEAN",
        },
        {
            "id": "spy_amer_crr_div_call",
            "assetClass": "US_OPTION",
            "symbol": "SPY260717C00685000",
            "underlying": "SPY",
            "signedQty": 3,
            "multiplier": 100,
            "spot": 694.0,
            "betaToSpy": 1.0,
            "strike": 685.0,
            "timeToExpiryYears": 20.0 / 365.0,
            "rate": 0.045,
            "dividendYield": 0.0,
            "iv": 0.19,
            "optionType": "call",
            "exerciseStyle": "AMERICAN",
            "discreteDividends": [{"time": 5.0 / 365.0, "amount": 1.80}],
            "crrSteps": 200,
        },
        {
            "id": "orcl_amer_bs2002_put",
            "assetClass": "US_OPTION",
            "symbol": "ORCL260717P00180000",
            "underlying": "ORCL",
            "signedQty": -4,
            "multiplier": 100,
            "spot": 185.0,
            "betaToSpy": 1.18,
            "strike": 180.0,
            "timeToExpiryYears": 45.0 / 365.0,
            "rate": 0.045,
            "dividendYield": 0.015,
            "iv": 0.30,
            "optionType": "put",
            "exerciseStyle": "AMERICAN",
        },
        {
            "id": "spy_assigned_shares",
            "assetClass": "US_EQUITY",
            "symbol": "SPY",
            "underlying": "SPY",
            "signedQty": 100,
            "multiplier": 1,
            "spot": 694.0,
            "betaToSpy": 1.0,
        },
    ]
    missing_beta_positions = [
        mixed_positions[1],
        {**mixed_positions[2], "id": "orcl_missing_beta", "betaToSpy": None},
    ]
    missing_iv_positions = [
        mixed_positions[0],
        {**mixed_positions[2], "id": "orcl_missing_iv", "iv": None},
    ]
    boundary_div_positions = [
        {
            "id": "spy_opex_div_at_expiry",
            "assetClass": "US_OPTION",
            "symbol": "SPY260717C00690000",
            "underlying": "SPY",
            "signedQty": 1,
            "multiplier": 100,
            "spot": 694.0,
            "betaToSpy": 1.0,
            "strike": 690.0,
            "timeToExpiryYears": 10.0 / 365.0,
            "rate": 0.045,
            "dividendYield": 0.0,
            "iv": 0.20,
            "optionType": "call",
            "exerciseStyle": "AMERICAN",
            "discreteDividends": [{"time": 10.0 / 365.0, "amount": 1.80}],
            "crrSteps": 200,
        },
        {
            "id": "spy_imminent_div_near_zero",
            "assetClass": "US_OPTION",
            "symbol": "SPY260717P00695000",
            "underlying": "SPY",
            "signedQty": -1,
            "multiplier": 100,
            "spot": 694.0,
            "betaToSpy": 1.0,
            "strike": 695.0,
            "timeToExpiryYears": 10.0 / 365.0,
            "rate": 0.045,
            "dividendYield": 0.0,
            "iv": 0.20,
            "optionType": "put",
            "exerciseStyle": "AMERICAN",
            "discreteDividends": [{"time": 5e-8, "amount": 1.80}],
            "crrSteps": 200,
        },
    ]
    greeks_cases = [
        {
            "id": "greeks_01_mixed_complete",
            "spySpot": 694.0,
            "positions": mixed_positions,
            "expected": oracle_portfolio_greeks(694.0, mixed_positions),
        },
        {
            "id": "greeks_02_missing_beta_honest_nan",
            "spySpot": 694.0,
            "positions": missing_beta_positions,
            "expected": oracle_portfolio_greeks(694.0, missing_beta_positions),
        },
        {
            "id": "greeks_03_missing_iv_unavailable_honest",
            "spySpot": 694.0,
            "positions": missing_iv_positions,
            "expected": oracle_portfolio_greeks(694.0, missing_iv_positions),
        },
        {
            "id": "greeks_04_crr_boundary_and_near_zero_div",
            "spySpot": 694.0,
            "positions": boundary_div_positions,
            "expected": oracle_portfolio_greeks(694.0, boundary_div_positions),
        },
    ]

    # Trailing TP cases
    def run_trailing_seq(open_d: int, activation: int, offset: int | None, pct_bps: int | None, closes: list[int]) -> list[dict[str, Any]]:
        hwm: int | None = None
        armed = False
        steps_out = []
        for c in closes:
            res = oracle_trailing_step(open_d, c, hwm, armed, activation, offset, pct_bps)
            steps_out.append({"closeNetDebitMicros": str(c), **res})
            hwm = None if res["hwmMicros"] is None else int(res["hwmMicros"])
            armed = bool(res["armed"])
        return steps_out

    trailing_cases = [
        {
            "id": "trail_01_offset_credit_hwm_and_trigger",
            "openNetDebitMicros": "-2000000",
            "activationProfitMicros": "1",
            "trailingOffsetMicros": "300000",
            "trailingPctBps": None,
            "steps": run_trailing_seq(-2_000_000, 1, 300_000, None, [2_100_000, 2_000_000, 1_400_000, 900_000, 1_100_000, 1_200_000]),
        },
        {
            "id": "trail_02_pct_bps_integer_truncation",
            "openNetDebitMicros": "-2500000",
            "activationProfitMicros": "500000",
            "trailingOffsetMicros": None,
            "trailingPctBps": 2500,
            "steps": run_trailing_seq(-2_500_000, 500_000, None, 2500, [2_100_000, 1_900_000, 1_400_003, 1_675_002, 1_675_003]),
        },
        {
            "id": "trail_03_debit_spread_positive",
            "openNetDebitMicros": "1500000",
            "activationProfitMicros": "1",
            "trailingOffsetMicros": "250000",
            "trailingPctBps": None,
            "steps": run_trailing_seq(1_500_000, 1, 250_000, None, [-1_400_000, -2_000_000, -2_500_000, -2_300_000, -2_250_000]),
        },
    ]

    trailing_xor_rejections = [
        {"id": "xor_both_set", "trailingOffsetMicros": "200000", "trailingPctBps": 2000, "activationProfitMicros": "1", **oracle_trailing_step(-1_000_000, 500_000, None, False, 1, 200_000, 2000)},
        {"id": "xor_neither_set", "trailingOffsetMicros": None, "trailingPctBps": None, "activationProfitMicros": "1", **oracle_trailing_step(-1_000_000, 500_000, None, False, 1, None, None)},
        {"id": "xor_zero_offset", "trailingOffsetMicros": "0", "trailingPctBps": None, "activationProfitMicros": "1", **oracle_trailing_step(-1_000_000, 500_000, None, False, 1, 0, None)},
        {"id": "xor_pct_10000", "trailingOffsetMicros": None, "trailingPctBps": 10_000, "activationProfitMicros": "1", **oracle_trailing_step(-1_000_000, 500_000, None, False, 1, None, 10_000)},
    ]

    def run_spot_seq(direction: str, level: int, hyst: int, deb: int, ticks: list[tuple[int | None, int]]) -> list[dict[str, Any]]:
        prev_since: int | None = None
        out = []
        for s_m, now_m in ticks:
            res = oracle_spot_step(direction, level, hyst, deb, s_m, now_m, prev_since)
            out.append({"spotMicros": None if s_m is None else str(s_m), "nowUtcMs": now_m, **res})
            prev_since = res.get("conditionSinceMs")
        return out

    spot_cases = [
        {
            "id": "spot_01_above_wick_rejected_then_sustained",
            "direction": "ABOVE",
            "levelMicros": "690000000",
            "hysteresisBps": 25,
            "debounceMs": 1500,
            "steps": run_spot_seq(
                "ABOVE",
                690_000_000,
                25,
                1500,
                [
                    (691_000_000, 1000),  # inside hysteresis band [690, 691.725] -> NOT armed
                    (692_000_000, 1100),  # crosses entry -> armed at 1100
                    (689_900_000, 1400),  # 1-tick wick collapses back below level -> reset
                    (691_800_000, 2000),  # breaks entry again -> armed at 2000
                    (690_500_000, 2800),  # stays strictly > 690.00 -> still armed (elapsed=800)
                    (690_200_000, 3500),  # elapsed=1500 >= 1500 -> TRIGGERED
                ],
            ),
        },
        {
            "id": "spot_02_below_sustained",
            "direction": "BELOW",
            "levelMicros": "685000000",
            "hysteresisBps": 15,
            "debounceMs": 1000,
            "steps": run_spot_seq(
                "BELOW",
                685_000_000,
                15,
                1000,
                [
                    (684_500_000, 100),
                    (683_900_000, 200),
                    (684_800_000, 900),
                    (684_900_000, 1200),
                ],
            ),
        },
        {
            "id": "spot_03_zero_debounce_instant",
            "direction": "ABOVE",
            "levelMicros": "500000000",
            "hysteresisBps": 0,
            "debounceMs": 0,
            "steps": run_spot_seq(
                "ABOVE",
                500_000_000,
                0,
                0,
                [(500_000_000, 100), (500_010_000, 110)],
            ),
        },
    ]

    return {
        "piece": "EXEC-V2-P3",
        "oratsTimestamps": orats_timestamps,
        "oratsCallPutSplits": orats_splits,
        "portfolioGreeks": greeks_cases,
        "trailingTp": trailing_cases,
        "trailingXorRejections": trailing_xor_rejections,
        "spotTriggers": spot_cases,
    }


def main() -> None:
    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = build_reference()
    raw = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
    FIXTURE_PATH.write_bytes(raw.encode("utf-8"))
    digest = hashlib.sha256(FIXTURE_PATH.read_bytes()).hexdigest()
    print(f"Wrote {FIXTURE_PATH} ({len(raw)} bytes, sha256={digest})")


if __name__ == "__main__":
    main()
