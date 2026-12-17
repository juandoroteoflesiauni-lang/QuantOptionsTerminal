#!/usr/bin/env python3
"""
Independent Python 3.12 stdlib reference oracle for EXEC-V3-P1:
  1. riskGate extensions:
     - computeReduceComboQty (exact K-of-N partial reduction vs full CLOSE)
     - evaluateDefinedRisk action="ROLL" (2..4 legs, leg-by-leg open/close intent,
       even 0n net limit, post-roll naked wing guard, marginal buying power & risk cap)
  2. strategyViabilityRanker:
     - Hard OPRA quote-quality, relative spread (<= 25%), IBKR fee-drag (<= 20%),
       and Reg-T / risk-budget filters; 1-lot vs 2-lot IBKR minimum optimization;
       physical v2-2 net-return-on-risk ranking vs honest NaN degradation (Calendar / no v2-2).
  3. regimeTpSlEngine:
     - Regime-calibrated TP/SL in exact Micros across Credit (0-2 DTE Pin, Negative Gamma,
       Positive Gamma, Neutral), Debit Vertical, and 1-Leg Long Convexity + Earnings Gap Hazard;
     - Triple equivalence (Close Net Debit <-> Net USD after IBKR RT fees <-> Capture/ROI %);
     - Implied T+0 Spot solver (downside & upside roots on BSM / American BS2002 smile).
  4. strategyRollEngine:
     - Atomic <= 4-leg BAG roll planner (ROLL_OUT, ROLL_UNTESTED_SIDE, ROLL_STRIKE_DEFEND)
       and 8-leg Iron Condor split into ATOMIC_WING_PAIR (2x4 legs) + SEQUENTIAL_CLOSE_OPEN,
       with exact IBKR roll fees and marginal risk comparison.
  5. portfolioStressMatrix & thetaHarvestScanner:
     - Multi-asset SPY beta x IV shock matrix with honest missing-beta NaN totals
       (never inventing beta=1.0), American/European/Equity revaluation, FINRA 4210
       post-shock Excess Liquidity & Intraday Margin Deficit, SPY vertical hedge sizing,
       and Theta/Remaining-Risk harvest scanner.

Generates pure-LF deterministic JSON (`allow_nan=False`, `"NaN"` sentinel for IEEE-754 NaN)
at `fixtures/exec_v3_workstation_reference.json`.
"""

from __future__ import annotations

import argparse
from collections import Counter
from decimal import Decimal, ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_EVEN
from fractions import Fraction
import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "fixtures" / "exec_v3_workstation_reference.json"

MICROS = 1_000_000
DEC_MICROS = Decimal(MICROS)
DEFAULT_TICK = 10_000
TRADING_DAYS = 252
CALENDAR_DAYS = 365
COB_DELTA_0 = 0.04
COB_K = 10.0
COB_LAMBDA = {1: 0.0, 2: 0.03, 3: 0.09, 4: 0.15}
BGK_BETA1 = 0.5825971579390107

COMPACT_OCC_RE = re.compile(r"^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")
PADDED_OCC_RE = re.compile(r"^([A-Z]{1,6}) {0,5}(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")


def encode_float(val: float) -> float | str:
    if math.isnan(val):
        return "NaN"
    if not math.isfinite(val):
        raise ValueError(f"Unexpected non-finite float: {val}")
    return val


def norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def _gl_quad(n: int) -> list[tuple[float, float]]:
    out: list[tuple[float, float]] = []
    m = (n + 1) // 2
    for i in range(1, m + 1):
        z = math.cos(math.pi * (i - 0.25) / (n + 0.5))
        for _ in range(14):
            p1, p2 = 1.0, 0.0
            for j in range(1, n + 1):
                p3 = p2
                p2 = p1
                p1 = ((2.0 * j - 1.0) * z * p2 - (j - 1.0) * p3) / j
            pp = n * (z * p1 - p2) / (z * z - 1.0)
            z_prev = z
            z = z_prev - p1 / pp
            if abs(z - z_prev) < 1e-15:
                break
        w = 2.0 / ((1.0 - z * z) * pp * pp)
        out.append((-z, w))
        if abs(z) > 1e-15:
            out.append((z, w))
    out.sort(key=lambda pair: pair[0])
    return out


GL_32 = _gl_quad(32)


def bvn_cdf_independent(a: float, b: float, rho: float) -> float:
    if rho == 0.0:
        return norm_cdf(a) * norm_cdf(b)
    if rho >= 1.0:
        return norm_cdf(min(a, b))
    if rho <= -1.0:
        return max(0.0, norm_cdf(a) - norm_cdf(-b))
    theta_max = math.asin(max(-1.0, min(1.0, rho)))
    half = 0.5 * theta_max
    acc = 0.0
    a2_b2 = a * a + b * b
    ab2 = 2.0 * a * b
    for node, weight in GL_32:
        th = half + half * node
        cos2 = max(1e-30, math.cos(th) ** 2)
        expo = -(a2_b2 - ab2 * math.sin(th)) / (2.0 * cos2)
        if expo > -740.0:
            acc += weight * math.exp(expo)
    return max(0.0, min(1.0, norm_cdf(a) * norm_cdf(b) + (half * acc) / (2.0 * math.pi)))


def safe_exp(x: float) -> float:
    if x <= -745.0:
        return 0.0
    if x >= 709.0:
        return float("inf")
    return math.exp(x)


def bsm_price_independent(
    spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str
) -> float:
    if tau <= 1e-12:
        return max(0.0, spot - strike) if ctype == "call" else max(0.0, strike - spot)
    sig_rt = vol * math.sqrt(tau)
    d1 = (math.log(spot / strike) + (rate - div_q + 0.5 * vol * vol) * tau) / sig_rt
    d2 = d1 - sig_rt
    df_q = math.exp(-div_q * tau)
    df_r = math.exp(-rate * tau)
    if ctype == "call":
        return max(0.0, spot * df_q * norm_cdf(d1) - strike * df_r * norm_cdf(d2))
    return max(0.0, strike * df_r * norm_cdf(-d2) - spot * df_q * norm_cdf(-d1))


def _bs2002_phi(
    s: float, tau: float, gamma: float, h: float, b_i: float, r: float, b: float, vol: float, log_base: float
) -> float:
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
    log_base: float,
) -> float:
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
    c1 = bvn_cdf_independent(-e1, -f1, rho)
    c2 = bvn_cdf_independent(-e2, -f2, rho)
    c3 = bvn_cdf_independent(-e3, -f3, -rho)
    c4 = bvn_cdf_independent(-e4, -f4, -rho)
    m1 = safe_exp(lp) * c1 if c1 > 0.0 else 0.0
    m2 = safe_exp(lp + kappa * math.log(i2 / s)) * c2 if c2 > 0.0 else 0.0
    m3 = safe_exp(lp + kappa * math.log(i1 / s)) * c3 if c3 > 0.0 else 0.0
    m4 = safe_exp(lp + kappa * math.log(i1 / i2)) * c4 if c4 > 0.0 else 0.0
    return m1 - m2 - m3 + m4


def _bs2002_call_core(s: float, x: float, tau: float, r: float, b: float, vol: float) -> float:
    euro = bsm_price_independent(s, x, tau, r, r - b, vol, "call")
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
    g_tau = -(v2) / b if (b < 0.0 and math.sqrt(tau) > (-vol / b)) else (b * tau + 2.0 * vol * math.sqrt(tau))
    dt1 = tau - t1
    g_dt1 = -(v2) / b if (b < 0.0 and math.sqrt(dt1) > (-vol / b)) else (b * dt1 + 2.0 * vol * math.sqrt(dt1))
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


def american_bs2002_price(
    spot: float, strike: float, tau: float, rate: float, div_q: float, vol: float, ctype: str
) -> float:
    if tau <= 1e-12:
        return max(0.0, spot - strike) if ctype == "call" else max(0.0, strike - spot)
    b = rate - div_q
    if ctype == "call":
        if rate >= 0.0 and div_q <= 0.0:
            return bsm_price_independent(spot, strike, tau, rate, div_q, vol, "call")
        return _bs2002_call_core(spot, strike, tau, rate, b, vol)
    if rate <= 0.0 and div_q >= 0.0:
        return bsm_price_independent(spot, strike, tau, rate, div_q, vol, "put")
    return _bs2002_call_core(strike, spot, tau, div_q, -b, vol)


def parse_occ(raw: str) -> dict[str, Any] | None:
    if not isinstance(raw, str):
        return None
    m = COMPACT_OCC_RE.match(raw)
    if m is None:
        if len(raw) == 21:
            m2 = PADDED_OCC_RE.match(raw)
            if m2 and len(m2.group(1)) <= 6 and raw[:6] == m2.group(1).ljust(6):
                m = m2
    if m is None:
        return None
    root, yy, mm, dd, cp, strike_milli = m.groups()
    expiration = f"20{yy}-{mm}-{dd}"
    strike_micros = int(strike_milli) * 1_000
    if strike_micros <= 0:
        return None
    compact = f"{root}{yy}{mm}{dd}{cp}{strike_milli}"
    return {
        "underlying": root,
        "expiration": expiration,
        "optionType": cp,
        "strikeMicros": strike_micros,
        "compactSymbol": compact,
    }


def round_tick_micros(val: int, tick: int, mode: str) -> int:
    d = Decimal(val) / Decimal(tick)
    pol = {"FLOOR": ROUND_FLOOR, "CEIL": ROUND_CEILING, "NEAREST_HALF_EVEN": ROUND_HALF_EVEN}[mode]
    return int(d.to_integral_value(rounding=pol)) * tick


def fee_schedule_for_date(trade_date: str) -> dict[str, Any]:
    occ_holiday = "2026-12-01" <= trade_date <= "2026-12-31"
    taf_holiday = "2026-10-01" <= trade_date <= "2026-12-31"
    return {
        "occ": 0 if occ_holiday else 25_000,
        "orf": 15_000,
        "cat": 300,
        "taf_opt_sell": 0 if taf_holiday else 3_290,
        "sec_num": 206,
        "sec_den": 100_000_000_000,
        "min_leg": 1_000_000,
        "exch_rates": {
            "CONSERVATIVE_TAKER": 250_000,
            "PRO_RATA_NEUTRAL": 0,
            "PASSIVE_MAKER": -200_000,
        },
    }


def ibkr_leg_fee(
    side: str,
    qty: int,
    multiplier: int,
    fill_price_micros: int,
    trade_date: str,
    exchange_profile: str = "PRO_RATA_NEUTRAL",
    is_index: bool = False,
) -> int:
    sched = fee_schedule_for_date(trade_date)
    if fill_price_micros < 50_000:
        rate = 250_000
    elif fill_price_micros < 100_000:
        rate = 500_000
    else:
        rate = 650_000
    comm = max(sched["min_leg"], qty * rate)
    exch = qty * sched["exch_rates"][exchange_profile]
    occ = qty * sched["occ"]
    orf = qty * sched["orf"]
    cat = qty * sched["cat"]
    taf = qty * sched["taf_opt_sell"] if (side == "sell" and not is_index) else 0
    sec31 = 0
    if side == "sell":
        raw_num = qty * multiplier * fill_price_micros * sched["sec_num"]
        if raw_num > 0:
            cents = (raw_num + sched["sec_den"] - 1) // sched["sec_den"]
            sec31 = cents * 10_000
    return comm + exch + occ + orf + cat + taf + sec31


def ibkr_combo_fee(
    order_qty: int,
    legs: list[dict[str, Any]],
    trade_date: str,
    exchange_profile: str = "PRO_RATA_NEUTRAL",
) -> int:
    total = 0
    for leg in legs:
        total += ibkr_leg_fee(
            side=leg["side"],
            qty=order_qty * int(leg["ratioQty"]),
            multiplier=int(leg.get("multiplier", 100)),
            fill_price_micros=int(leg["fillPriceMicros"]),
            trade_date=trade_date,
            exchange_profile=exchange_profile,
            is_index=bool(leg.get("isIndex", False)),
        )
    return total


# ---------------------------------------------------------------------------
# 1. RiskGate: computeReduceComboQty + evaluateDefinedRisk(action="ROLL")
# ---------------------------------------------------------------------------

def oracle_reduce_combo_qty(open_qty: int, reduce_lots: int) -> dict[str, Any]:
    if not isinstance(open_qty, int) or open_qty < 1 or not isinstance(reduce_lots, int) or reduce_lots < 1:
        return {"ok": False, "reason": "INVALID_ORDER_QTY"}
    if reduce_lots > open_qty:
        return {"ok": False, "reason": "REDUCE_EXCEEDS_OPEN_QTY"}
    return {
        "ok": True,
        "qty": reduce_lots,
        "resolvedAction": "CLOSE" if reduce_lots == open_qty else "REDUCE",
        "remainingQty": open_qty - reduce_lots,
    }


def _reduce_breakeven(num: int, den: int) -> dict[str, str]:
    if den < 0:
        num = -num
        den = -den
    g = math.gcd(abs(num), abs(den))
    return {"numeratorMicros": str(num // g), "denominator": str(den // g)}


def _eval_expiration_payoff(positions: list[tuple[dict[str, Any], int]], entry_cash_micros: int) -> dict[str, Any] | None:
    if not positions:
        return {
            "maxLossMicros": str(max(0, -entry_cash_micros) * 100),
            "maxProfitMicros": str(max(0, entry_cash_micros) * 100),
            "breakevens": [],
            "zeroPayoffIntervals": [],
        }
    strikes = sorted({0, *(opt["strikeMicros"] for opt, _ in positions)})
    nodes = [*strikes, strikes[-1] + MICROS]
    call_slope = sum(qty for opt, qty in positions if opt["optionType"] == "C")
    if call_slope < 0:
        return None
    roots: list[tuple[int, int]] = []
    intervals: list[list[int | None]] = []
    low = 0
    high = 0
    prev: tuple[int, int] | None = None
    for spot in nodes:
        val = entry_cash_micros
        for opt, qty in positions:
            diff = (spot - opt["strikeMicros"]) if opt["optionType"] == "C" else (opt["strikeMicros"] - spot)
            if diff > 0:
                val += diff * qty
        low = min(low, val)
        high = max(high, val)
        if val == 0:
            roots.append((spot, 1))
        if prev is not None:
            p_spot, p_val = prev
            if p_val == 0 and val == 0:
                if intervals and intervals[-1][1] == p_spot:
                    intervals[-1][1] = spot
                else:
                    intervals.append([p_spot, spot])
            elif p_val * val < 0:
                chg = val - p_val
                roots.append((p_spot * chg - p_val * (spot - p_spot), chg))
        prev = (spot, val)
    if prev is not None:
        p_spot, p_val = prev
        if call_slope > 0 and p_val < 0:
            roots.append((p_spot * call_slope - p_val, call_slope))
        elif call_slope == 0 and p_val == 0:
            if intervals and intervals[-1][1] == p_spot:
                intervals[-1][1] = None
            else:
                intervals.append([p_spot, None])
    reduced = [_reduce_breakeven(n, d) for n, d in roots]
    filtered: list[dict[str, str]] = []
    for item in reduced:
        n_i = int(item["numeratorMicros"])
        d_i = int(item["denominator"])
        inside = False
        for frm, to in intervals:
            assert frm is not None
            if n_i >= frm * d_i and (to is None or n_i <= to * d_i):
                inside = True
                break
        if not inside:
            filtered.append(item)
    return {
        "maxLossMicros": str(-low * 100),
        "maxProfitMicros": str(high * 100) if call_slope == 0 else None,
        "breakevens": filtered,
        "zeroPayoffIntervals": [
            {"fromMicros": str(frm), "toMicros": None if to is None else str(to)}
            for frm, to in intervals
        ],
    }


def oracle_evaluate_roll_risk(order: dict[str, Any]) -> dict[str, Any]:
    qty = order["qty"]
    if not isinstance(qty, int) or qty < 1:
        return {"ok": False, "reason": "INVALID_ORDER_QTY"}
    legs_in = order["legs"]
    if not (2 <= len(legs_in) <= 4):
        return {"ok": False, "reason": "INVALID_LEG_COUNT"}
    if order["action"] != "ROLL":
        return {"ok": False, "reason": "INVALID_ORDER_ACTION"}
    if order["priceType"] not in ("DEBIT", "CREDIT"):
        return {"ok": False, "reason": "INVALID_PRICE_TYPE"}
    if not (order.get("strategyId") or "").strip():
        return {"ok": False, "reason": "CLOSE_REQUIRES_STRATEGY_ID"}
    limit_abs = int(order["limitPriceAbsMicros"])
    if limit_abs < 0:
        return {"ok": False, "reason": "INVALID_LIMIT_PRICE"}

    holdings: dict[str, tuple[dict[str, Any], int]] = {}
    for sym, s_qty in order["openPositionsBySymbol"]:
        parsed = parse_occ(sym)
        if parsed is None or not isinstance(s_qty, int):
            return {"ok": False, "reason": "INVALID_OPEN_POSITION"}
        c_sym = parsed["compactSymbol"]
        prev_q = holdings[c_sym][1] if c_sym in holdings else 0
        holdings[c_sym] = (parsed, prev_q + s_qty)

    changes: dict[str, tuple[dict[str, Any], int]] = {}
    resolved_legs: list[dict[str, Any]] = []
    underlyings: set[str] = set()
    closing_count = 0
    opening_count = 0
    opened_expiries: set[str] = set()
    touched_expiries: set[str] = set()

    for leg in legs_in:
        parsed = parse_occ(leg["symbol"])
        if parsed is None:
            return {"ok": False, "reason": "INVALID_OCC_SYMBOL"}
        c_sym = parsed["compactSymbol"]
        if c_sym in changes:
            return {"ok": False, "reason": "DUPLICATE_OCC_SYMBOL"}
        r_qty = leg["ratioQty"]
        if not isinstance(r_qty, int) or r_qty < 1:
            return {"ok": False, "reason": "INVALID_RATIO_QTY"}
        if leg["side"] not in ("buy", "sell"):
            return {"ok": False, "reason": "INVALID_LEG_SIDE"}
        if parsed["expiration"] < order["todayEt"]:
            return {"ok": False, "reason": "EXPIRED_OPTION_LEG"}

        underlyings.add(parsed["underlying"])
        touched_expiries.add(parsed["expiration"])
        held = holdings[c_sym][1] if c_sym in holdings else 0
        contracts = qty * r_qty
        buys = leg["side"] == "buy"
        delta = contracts if buys else -contracts

        is_opposing = (held < 0) if buys else (held > 0)
        if is_opposing:
            if (delta > -held) if buys else (-delta > held):
                return {"ok": False, "reason": "CROSSING_ZERO_FORBIDDEN"}
            intent = "buy_to_close" if buys else "sell_to_close"
            closing_count += 1
        else:
            intent = "buy_to_open" if buys else "sell_to_open"
            opening_count += 1
            opened_expiries.add(parsed["expiration"])

        changes[c_sym] = (parsed, delta)
        resolved_legs.append({
            "symbol": c_sym,
            "side": leg["side"],
            "ratioQty": r_qty,
            "positionIntent": intent,
        })

    if len(underlyings) != 1:
        return {"ok": False, "reason": "MIXED_OPEN_UNDERLYING_OR_EXPIRATION"}
    if closing_count < 1 or opening_count < 1:
        return {"ok": False, "reason": "INVALID_ROLL_STRUCTURE"}

    underlying = next(iter(underlyings))

    # Build before & after maps on this underlying
    before_map: dict[str, tuple[dict[str, Any], int]] = {
        s: (opt, q) for s, (opt, q) in holdings.items() if opt["underlying"] == underlying and q != 0
    }
    after_map: dict[str, tuple[dict[str, Any], int]] = {}
    for sym in set(before_map.keys()) | set(changes.keys()):
        opt = before_map[sym][0] if sym in before_map else changes[sym][0]
        q_before = before_map[sym][1] if sym in before_map else 0
        q_delta = changes[sym][1] if sym in changes else 0
        q_after = q_before + q_delta
        if q_after != 0:
            after_map[sym] = (opt, q_after)

    # Check post-order naked exposure across every touched (expiration, optionType)
    def bucket(opt: dict[str, Any]) -> tuple[str, str]:
        return (opt["expiration"], opt["optionType"])

    touched_buckets = {bucket(opt) for opt, _ in changes.values()}
    opened_buckets = {
        bucket(changes[leg["symbol"]][0])
        for leg in resolved_legs
        if leg["positionIntent"].endswith("_to_open")
    }

    for exp, otype in touched_buckets:
        b_long = sum(q for opt, q in before_map.values() if bucket(opt) == (exp, otype) and q > 0)
        b_short = sum(-q for opt, q in before_map.values() if bucket(opt) == (exp, otype) and q < 0)
        a_long = sum(q for opt, q in after_map.values() if bucket(opt) == (exp, otype) and q > 0)
        a_short = sum(-q for opt, q in after_map.values() if bucket(opt) == (exp, otype) and q < 0)
        uncovered_after = a_short - a_long
        if (exp, otype) in opened_buckets and uncovered_after > 0:
            return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}
        if uncovered_after > 0:
            if otype == "C" or uncovered_after > (b_short - b_long) or a_long < b_long:
                return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}

    equity = int(order["equityMicros"])
    bp = int(order["buyingPowerMicros"])
    try:
        risk_cap = int((Decimal(str(order["maxRiskPerTradePct"])) * DEC_MICROS).to_integral_value())
    except Exception:
        return {"ok": False, "reason": "INVALID_ACCOUNT_RISK_INPUT"}
    if equity <= 0 or risk_cap < 0:
        return {"ok": False, "reason": "INVALID_ACCOUNT_RISK_INPUT"}

    # Intrinsic collateral before vs after across touched expiries
    collateral_before = 0
    collateral_after = 0
    opened_collateral_after = 0
    for exp in sorted(touched_expiries):
        b_pos = [(opt, q) for opt, q in before_map.values() if opt["expiration"] == exp]
        a_pos = [(opt, q) for opt, q in after_map.values() if opt["expiration"] == exp]
        p_b = _eval_expiration_payoff(b_pos, 0)
        p_a = _eval_expiration_payoff(a_pos, 0)
        if p_a is None:
            return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}
        collateral_before += 0 if p_b is None else int(p_b["maxLossMicros"])
        collateral_after += int(p_a["maxLossMicros"])
        if exp in opened_expiries:
            opened_collateral_after += int(p_a["maxLossMicros"])

    premium_per_share = limit_abs * qty
    net_roll_cash_per_share = premium_per_share if order["priceType"] == "CREDIT" else -premium_per_share
    net_roll_cash_total = net_roll_cash_per_share * 100

    marginal_bp_consumed = max(0, (collateral_after - collateral_before) - net_roll_cash_total)
    post_roll_risk = max(0, opened_collateral_after - net_roll_cash_total)

    if len(opened_expiries) == 1:
        target_exp = next(iter(opened_expiries))
        opened_exp_after = [(opt, q) for opt, q in after_map.values() if opt["expiration"] == target_exp]
        payoff = _eval_expiration_payoff(opened_exp_after, net_roll_cash_per_share)
        if payoff is None:
            return {"ok": False, "reason": "NAKED_SHORT_OR_UNPROTECTED_WING"}
    else:
        payoff = {
            "maxLossMicros": str(post_roll_risk),
            "profitIndeterminate": True,
            "maxProfitMicros": None,
            "breakevens": [],
            "zeroPayoffIntervals": [],
        }

    if marginal_bp_consumed > bp:
        return {"ok": False, "reason": "INSUFFICIENT_BUYING_POWER"}
    if post_roll_risk * 100 * MICROS > risk_cap * equity:
        return {"ok": False, "reason": "MAX_RISK_PCT_EXCEEDED"}

    bp_after = bp - marginal_bp_consumed
    risk_pct = float(Fraction(post_roll_risk * 100, equity))
    warnings: list[str] = []
    if bp_after * 10 < equity:
        warnings.append("LOW_BP_BUFFER_LT_10PCT")
    if post_roll_risk * 100 > 2 * equity:
        warnings.append("RISK_ABOVE_2PCT_WARN")

    return {
        "ok": True,
        "resolvedLegs": resolved_legs,
        "payoff": payoff,
        "buyingPowerAfterMicros": str(bp_after),
        "riskPctOfEquity": risk_pct,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 2. Regime TP / SL Engine + Triple Equivalence + Implied T+0 Spot
# ---------------------------------------------------------------------------

def _t0_combo_pnl_usd(
    spot_eval: float,
    legs: list[dict[str, Any]],
    rate: float,
    div_q: float,
    model: str,
    qty: int,
    multiplier: int,
) -> float:
    entry_debit_unit = sum(float(l["quantity"]) * float(l["entryPrice"]) for l in legs)
    val_unit = 0.0
    for leg in legs:
        tau = float(leg["timeToExpiry"])
        strike = float(leg["strike"])
        iv = max(0.005, float(leg["iv"]))
        ctype = leg["contractType"]
        if model == "american":
            p = american_bs2002_price(spot_eval, strike, tau, rate, div_q, iv, ctype)
        else:
            p = bsm_price_independent(spot_eval, strike, tau, rate, div_q, iv, ctype)
        val_unit += float(leg["quantity"]) * p
    return (val_unit - entry_debit_unit) * qty * multiplier


def _solve_implied_spot_t0_side(
    s0: float,
    target_gross_pnl_usd: float,
    side: str,
    legs: list[dict[str, Any]],
    rate: float,
    div_q: float,
    model: str,
    qty: int,
    multiplier: int,
) -> float:
    def f(s: float) -> float:
        return _t0_combo_pnl_usd(s, legs, rate, div_q, model, qty, multiplier) - target_gross_pnl_usd

    strikes = [float(l["strike"]) for l in legs]
    if side == "LOW":
        s_min = max(0.01, min([s0 * 0.25, *[k * 0.5 for k in strikes]]))
        grid = [s0 * ((s_min / s0) ** (i / 60.0)) for i in range(61)]
        for k in strikes:
            if s_min < k < s0:
                grid.append(k)
        # Sort descending from s0 down to s_min so we find root closest to s0
        nodes = sorted(set(grid), reverse=True)
    else:
        s_max = max([s0 * 2.5, *[k * 1.5 for k in strikes]])
        grid = [s0 * ((s_max / s0) ** (i / 60.0)) for i in range(61)]
        for k in strikes:
            if s0 < k < s_max:
                grid.append(k)
        # Sort ascending from s0 up to s_max so we find root closest to s0
        nodes = sorted(set(grid))

    prev_s = nodes[0]
    prev_f = f(prev_s)
    if abs(prev_f) <= 1e-9:
        return prev_s
    for cur_s in nodes[1:]:
        cur_f = f(cur_s)
        if abs(cur_f) <= 1e-9:
            return cur_s
        if (prev_f < 0.0 and cur_f > 0.0) or (prev_f > 0.0 and cur_f < 0.0):
            lo_s, hi_s = (prev_s, cur_s) if prev_s < cur_s else (cur_s, prev_s)
            lo_f = f(lo_s)
            for _ in range(64):
                mid_s = 0.5 * (lo_s + hi_s)
                mid_f = f(mid_s)
                if abs(mid_f) <= 1e-11:
                    return mid_s
                if (lo_f < 0.0 and mid_f > 0.0) or (lo_f > 0.0 and mid_f < 0.0):
                    hi_s = mid_s
                else:
                    lo_s = mid_s
                    lo_f = mid_f
            return 0.5 * (lo_s + hi_s)
        prev_s, prev_f = cur_s, cur_f
    return float("nan")


def oracle_regime_tp_sl(inp: dict[str, Any]) -> dict[str, Any]:
    family = inp["strategyFamily"]
    open_debit = int(inp["openNetDebitMicros"])
    width_raw = inp.get("widthPerUnitMicros")
    width = None if width_raw is None else int(width_raw)
    qty = int(inp["qty"])
    mult = int(inp.get("multiplier", 100))
    tick = int(inp.get("comboTickMicros", DEFAULT_TICK))
    dte = float(inp["dteDays"])
    rt_fees = int(inp["roundTripFeesMicros"])
    spread = int(inp["comboSpreadMicros"])
    gamma_reg = inp["gammaRegime"]
    v22_reg = inp.get("v22Regime", "UNAVAILABLE")
    dte_ern = inp.get("daysToEarnings")
    is_event_thesis = bool(inp.get("isEventVolThesis", False))

    scale = qty * mult
    warnings: list[str] = []
    event_hazard = (
        dte_ern is not None
        and math.isfinite(float(dte_ern))
        and 0.0 <= float(dte_ern) <= dte
        and not is_event_thesis
    )

    if family in ("CREDIT_SPREAD", "IRON_CONDOR"):
        if open_debit >= 0 or width is None or width <= -open_debit:
            return {"ok": False, "reason": "INVALID_CREDIT_STRUCTURE"}
        credit_u = -open_debit
        max_loss_u = width - credit_u
        if dte <= 2.0:
            bucket = "CREDIT_PIN_RISK_0_2DTE"
            tp_bps, sl_bps = 3500, 12500
            trig_mode, tf = "TICK_SPOT", None
            rec_kind, t_act_bps, t_cb_bps = "BRACKET", 2500, 1000
            warnings.append("PIN_RISK_TIME_EXIT_1530_ET")
        elif gamma_reg == "NEGATIVE":
            bucket = "CREDIT_NEGATIVE_GAMMA"
            tp_bps, sl_bps = 4000, 13000
            trig_mode, tf = "TICK_SPOT", None
            rec_kind, t_act_bps, t_cb_bps = "BRACKET", 3000, 1000
        elif gamma_reg == "POSITIVE" and dte >= 5.0:
            bucket = "CREDIT_POSITIVE_GAMMA"
            tp_bps = 5500 if v22_reg == "ELEVATED_VRP" else 5000
            sl_bps = 17500
            trig_mode, tf = "BAR_CLOSE", "15m"
            rec_kind, t_act_bps, t_cb_bps = "BRACKET", 4500, 1200
        else:
            bucket = "CREDIT_NEUTRAL_BASELINE"
            tp_bps, sl_bps = 5000, 15500
            trig_mode, tf = "BAR_CLOSE", "15m"
            rec_kind, t_act_bps, t_cb_bps = "BRACKET", 4000, 1200

        if event_hazard:
            warnings.append("EVENT_GAP_HAZARD")
            tp_bps = max(2000, (tp_bps * 75) // 100)

        raw_tp_u = (credit_u * tp_bps) // 10_000
        min_profit_total = rt_fees + spread * scale + tick * scale
        min_profit_u = (min_profit_total + scale - 1) // scale
        max_feasible_u = credit_u - tick if credit_u > tick else credit_u
        if min_profit_u > max_feasible_u:
            warnings.append("TP_CONSUMED_BY_FRICTION")
            eff_tp_u = max_feasible_u
        else:
            eff_tp_u = max(raw_tp_u, min_profit_u)

        tp_close_debit = round_tick_micros(credit_u - eff_tp_u, tick, "FLOOR")
        if credit_u > tick and tp_close_debit < tick:
            tp_close_debit = tick

        raw_sl_u = (credit_u * sl_bps) // 10_000
        max_sl_u = max_loss_u - tick if max_loss_u > tick else max_loss_u
        eff_sl_u = min(raw_sl_u, max_sl_u)
        sl_close_debit = round_tick_micros(credit_u + eff_sl_u, tick, "CEIL")
        if width > tick and sl_close_debit > width - tick:
            sl_close_debit = width - tick

        trail_act_u = (credit_u * t_act_bps) // 10_000
        close_price_type = "DEBIT"

    elif family == "DEBIT_VERTICAL":
        if open_debit <= 0 or width is None or width <= open_debit:
            return {"ok": False, "reason": "INVALID_DEBIT_VERTICAL"}
        debit_u = open_debit
        if dte <= 2.0:
            bucket = "DEBIT_PIN_WINDOW_0_2DTE"
            tp_bps, sl_bps = 6500, 4000
            trig_mode, tf = "TICK_SPOT", None
            warnings.append("PIN_RISK_TIME_EXIT_1530_ET")
        elif gamma_reg == "NEGATIVE":
            bucket = "DEBIT_NEGATIVE_GAMMA_TREND"
            tp_bps, sl_bps = 9000, 4000
            trig_mode, tf = "TICK_SPOT", None
        elif gamma_reg == "POSITIVE":
            bucket = "DEBIT_POSITIVE_GAMMA_MEAN_REV"
            tp_bps, sl_bps = 6500, 4500
            trig_mode, tf = "BAR_CLOSE", "15m"
        else:
            bucket = "DEBIT_NEUTRAL_BASELINE"
            tp_bps, sl_bps = 8000, 4500
            trig_mode, tf = "BAR_CLOSE", "15m"

        rec_kind, t_act_bps, t_cb_bps = "BRACKET", 4500, 1500
        if event_hazard:
            warnings.append("EVENT_GAP_HAZARD")
            tp_bps = max(3000, (tp_bps * 75) // 100)

        raw_tp_u = (debit_u * tp_bps) // 10_000
        min_profit_total = rt_fees + spread * scale + tick * scale
        min_profit_u = (min_profit_total + scale - 1) // scale
        max_profit_u = width - debit_u
        max_feasible_u = max_profit_u - tick if max_profit_u > tick else max_profit_u
        if min_profit_u > max_feasible_u:
            warnings.append("TP_CONSUMED_BY_FRICTION")
            eff_tp_u = max_feasible_u
        else:
            eff_tp_u = max(raw_tp_u, min_profit_u)

        tp_credit_abs = round_tick_micros(debit_u + eff_tp_u, tick, "CEIL")
        if width > tick and tp_credit_abs > width - tick:
            tp_credit_abs = width - tick
        tp_close_debit = -tp_credit_abs

        raw_sl_u = (debit_u * sl_bps) // 10_000
        max_sl_u = debit_u - tick if debit_u > tick else debit_u
        eff_sl_u = min(raw_sl_u, max_sl_u)
        sl_credit_abs = round_tick_micros(debit_u - eff_sl_u, tick, "FLOOR")
        if debit_u > tick and sl_credit_abs < tick:
            sl_credit_abs = tick
        sl_close_debit = -sl_credit_abs
        trail_act_u = (debit_u * t_act_bps) // 10_000
        close_price_type = "CREDIT"

    elif family in ("LONG_SINGLE", "TIME_SPREAD"):
        if open_debit <= 0:
            return {"ok": False, "reason": "INVALID_DEBIT_STRUCTURE"}
        debit_u = open_debit
        bucket = "LONG_CONVEXITY_TRAILING" if family == "LONG_SINGLE" else "TIME_SPREAD_DEBIT"
        tp_bps, sl_bps = 7500, 3200
        trig_mode, tf = "TICK_SPOT", None
        rec_kind, t_act_bps, t_cb_bps = "TRAILING_TP", 3500, 1500
        if dte <= 3.0:
            warnings.append("THETA_HALF_LIFE_HAZARD")
        if event_hazard:
            warnings.append("EVENT_GAP_HAZARD")
            tp_bps = max(3000, (tp_bps * 75) // 100)

        raw_tp_u = (debit_u * tp_bps) // 10_000
        min_profit_total = rt_fees + spread * scale + tick * scale
        min_profit_u = (min_profit_total + scale - 1) // scale
        eff_tp_u = max(raw_tp_u, min_profit_u)
        tp_credit_abs = round_tick_micros(debit_u + eff_tp_u, tick, "CEIL")
        tp_close_debit = -tp_credit_abs

        raw_sl_u = (debit_u * sl_bps) // 10_000
        max_sl_u = debit_u - tick if debit_u > tick else debit_u
        eff_sl_u = min(raw_sl_u, max_sl_u)
        sl_credit_abs = round_tick_micros(debit_u - eff_sl_u, tick, "FLOOR")
        if debit_u > tick and sl_credit_abs < tick:
            sl_credit_abs = tick
        sl_close_debit = -sl_credit_abs
        trail_act_u = (debit_u * t_act_bps) // 10_000
        close_price_type = "CREDIT"
    else:
        return {"ok": False, "reason": "UNSUPPORTED_STRATEGY_FAMILY"}

    tp_gross_total = -(open_debit + tp_close_debit) * scale
    tp_net_total = tp_gross_total - rt_fees
    sl_gross_total = -(open_debit + sl_close_debit) * scale
    sl_net_total = sl_gross_total - rt_fees

    basis_abs_total = abs(open_debit) * scale
    tp_pct = (tp_gross_total / basis_abs_total) * 100.0 if basis_abs_total > 0 else float("nan")
    sl_pct = (-sl_gross_total / basis_abs_total) * 100.0 if basis_abs_total > 0 else float("nan")
    rr_net = (tp_net_total / (-sl_net_total)) if (tp_net_total > 0 and sl_net_total < 0) else float("nan")

    tp_spot_low = float("nan")
    tp_spot_high = float("nan")
    sl_spot_low = float("nan")
    sl_spot_high = float("nan")
    t0 = inp.get("t0Pricing")
    if t0 is not None:
        s0 = float(t0["spot"])
        r = float(t0["rate"])
        q = float(t0["dividendYield"])
        mdl = t0.get("model", "american")
        t0_legs = t0["legs"]
        tp_gross_usd = tp_gross_total / MICROS
        sl_gross_usd = sl_gross_total / MICROS
        tp_spot_low = _solve_implied_spot_t0_side(s0, tp_gross_usd, "LOW", t0_legs, r, q, mdl, qty, mult)
        tp_spot_high = _solve_implied_spot_t0_side(s0, tp_gross_usd, "HIGH", t0_legs, r, q, mdl, qty, mult)
        sl_spot_low = _solve_implied_spot_t0_side(s0, sl_gross_usd, "LOW", t0_legs, r, q, mdl, qty, mult)
        sl_spot_high = _solve_implied_spot_t0_side(s0, sl_gross_usd, "HIGH", t0_legs, r, q, mdl, qty, mult)

    return {
        "ok": True,
        "regimeBucket": bucket,
        "recommendedRuleKind": rec_kind,
        "triggerMode": trig_mode,
        "barTimeframe": tf,
        "debounceMs": 2500 if trig_mode == "TICK_SPOT" else 0,
        "hysteresisBps": 15 if trig_mode == "TICK_SPOT" else 0,
        "closePriceType": close_price_type,
        "tpCloseNetDebitMicros": str(tp_close_debit),
        "tpClosePriceAbsMicros": str(abs(tp_close_debit)),
        "tpGrossPnlMicros": str(tp_gross_total),
        "tpNetPnlMicros": str(tp_net_total),
        "tpCaptureOrRoiPct": encode_float(tp_pct),
        "slCloseNetDebitMicros": str(sl_close_debit),
        "slClosePriceAbsMicros": str(abs(sl_close_debit)),
        "slGrossPnlMicros": str(sl_gross_total),
        "slNetPnlMicros": str(sl_net_total),
        "slLossPctOfBasis": encode_float(sl_pct),
        "netRewardToRiskRatio": encode_float(rr_net),
        "trailingActivationProfitUnitMicros": str(trail_act_u),
        "trailingPctBps": t_cb_bps,
        "impliedSpotT0": {
            "tpSpotLow": encode_float(tp_spot_low),
            "tpSpotHigh": encode_float(tp_spot_high),
            "slSpotLow": encode_float(sl_spot_low),
            "slSpotHigh": encode_float(sl_spot_high),
        },
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# 3. Portfolio Stress Matrix, SPY Hedge & Theta Harvest Scanner
# ---------------------------------------------------------------------------

def _eval_stress_position_unit_price(pos: dict[str, Any], spot_eval: float, iv_shift_pts: float, min_iv: float) -> float:
    if pos["assetClass"] == "US_EQUITY":
        return spot_eval
    tau = float(pos["timeToExpiryYears"])
    strike = float(pos["strike"])
    ctype = pos["optionType"]
    if tau <= 1e-12:
        return max(0.0, spot_eval - strike) if ctype == "call" else max(0.0, strike - spot_eval)
    iv_base = pos.get("iv")
    if iv_base is None or not math.isfinite(float(iv_base)) or float(iv_base) <= 0.0:
        return float("nan")
    iv_eff = max(min_iv, float(iv_base) + iv_shift_pts / 100.0)
    rate = float(pos.get("rate", 0.0))
    div_q = float(pos.get("dividendYield", 0.0))
    if pos.get("exerciseStyle", "AMERICAN") == "AMERICAN":
        return american_bs2002_price(spot_eval, strike, tau, rate, div_q, iv_eff, ctype)
    return bsm_price_independent(spot_eval, strike, tau, rate, div_q, iv_eff, ctype)


def oracle_portfolio_stress_matrix(inp: dict[str, Any]) -> dict[str, Any]:
    muted = set(inp.get("mutedPositionIds", []))
    active = [p for p in inp["positions"] if p["id"] not in muted]
    if inp.get("draftPosition") is not None:
        active.append(inp["draftPosition"])

    spy_shocks = [float(x) for x in inp.get("spySpotShocksPct", [-0.05, -0.03, -0.01, 0.0, 0.01, 0.03, 0.05])]
    iv_shocks = [float(x) for x in inp.get("ivShocksPts", [-5.0, 0.0, 5.0, 10.0])]
    min_iv = float(inp.get("minIv", 0.005))

    account = inp["account"]
    cash_micros = int(account["cashBalanceMicros"])
    maint_req_micros = int(account["maintenanceMarginReqMicros"])
    allow_leaps = bool(account.get("allowLeaps", False))

    if not active:
        empty_cells = []
        for s_sh in spy_shocks:
            for v_sh in iv_shocks:
                el = cash_micros - maint_req_micros
                imd = -el if el < 0 else 0
                empty_cells.append({
                    "spyShockPct": s_sh,
                    "ivShockPts": v_sh,
                    "totalPnlUsd": 0.0,
                    "coveredPnlUsd": 0.0,
                    "excessLiquidityPostShockMicros": str(el),
                    "intradayMarginDeficitMicros": str(imd),
                    "finra4210DeficitActive": el < 0,
                })
        return {
            "coverageStatus": "EMPTY",
            "activePositionsCount": 0,
            "coveredPositionsCount": 0,
            "missingBetaSymbols": [],
            "missingIvSymbols": [],
            "worstTotalPnlUsd": 0.0,
            "cells": empty_cells,
        }

    missing_beta: list[str] = []
    missing_iv: list[str] = []
    base_prices: dict[str, float] = {}
    for pos in active:
        u = pos["underlying"].strip().upper()
        beta = 1.0 if u == "SPY" else pos.get("betaToSpy")
        if beta is None or not math.isfinite(float(beta)):
            if pos["symbol"] not in missing_beta:
                missing_beta.append(pos["symbol"])
        bp = _eval_stress_position_unit_price(pos, float(pos["spot"]), 0.0, min_iv)
        if math.isnan(bp):
            if pos["symbol"] not in missing_iv:
                missing_iv.append(pos["symbol"])
        base_prices[pos["id"]] = bp

    has_missing_iv = len(missing_iv) > 0
    has_missing_beta = len(missing_beta) > 0
    covered_count = sum(
        1
        for pos in active
        if not math.isnan(base_prices[pos["id"]])
        and (pos["underlying"].strip().upper() == "SPY" or (pos.get("betaToSpy") is not None and math.isfinite(float(pos["betaToSpy"]))))
    )
    cov_status = "COMPLETE" if covered_count == len(active) else "PARTIAL"

    cells: list[dict[str, Any]] = []
    worst_pnl = float("inf")
    any_nan_total = False

    for s_sh in spy_shocks:
        for v_sh in iv_shocks:
            covered_pnl = 0.0
            cell_complete = True
            stock_mv_micros = 0
            loan_micros = 0

            for pos in active:
                u = pos["underlying"].strip().upper()
                s0 = float(pos["spot"])
                s_qty = int(pos["signedQty"])
                mult = int(pos["multiplier"])
                bp = base_prices[pos["id"]]
                if math.isnan(bp):
                    cell_complete = False
                    continue

                raw_beta = 1.0 if u == "SPY" else pos.get("betaToSpy")
                beta_ok = raw_beta is not None and math.isfinite(float(raw_beta))
                if not beta_ok and s_sh != 0.0:
                    cell_complete = False
                    continue

                eff_beta = 1.0 if not beta_ok else float(raw_beta)
                shocked_spot = s0 * max(0.01, 1.0 + eff_beta * s_sh)
                sp = _eval_stress_position_unit_price(pos, shocked_spot, v_sh, min_iv)
                if math.isnan(sp):
                    cell_complete = False
                    continue

                pnl_pos = (sp - bp) * s_qty * mult
                if beta_ok:
                    covered_pnl += pnl_pos

                mv_pos_micros = int(round(sp * s_qty * mult * MICROS))
                if pos["assetClass"] == "US_EQUITY":
                    stock_mv_micros += mv_pos_micros
                elif (
                    allow_leaps
                    and s_qty > 0
                    and bool(pos.get("isStandard", True))
                    and float(pos.get("timeToExpiryYears", 0.0)) * 365.0 > 270.0
                    and mv_pos_micros > 0
                ):
                    loan_micros += (mv_pos_micros * 25) // 100

            total_pnl = (covered_pnl if not has_missing_beta else (
                sum(
                    (_eval_stress_position_unit_price(p, float(p["spot"]), v_sh, min_iv) - base_prices[p["id"]])
                    * int(p["signedQty"])
                    * int(p["multiplier"])
                    for p in active
                ) if (s_sh == 0.0 and not has_missing_iv) else float("nan")
            )) if cell_complete else float("nan")

            if math.isnan(total_pnl):
                any_nan_total = True
            else:
                worst_pnl = min(worst_pnl, total_pnl)

            elv_after = cash_micros + stock_mv_micros + loan_micros
            el_after = elv_after - maint_req_micros
            imd_after = -el_after if el_after < 0 else 0

            cells.append({
                "spyShockPct": s_sh,
                "ivShockPts": v_sh,
                "totalPnlUsd": encode_float(total_pnl),
                "coveredPnlUsd": encode_float(covered_pnl),
                "excessLiquidityPostShockMicros": str(el_after),
                "intradayMarginDeficitMicros": str(imd_after),
                "finra4210DeficitActive": el_after < 0,
            })

    return {
        "coverageStatus": cov_status,
        "activePositionsCount": len(active),
        "coveredPositionsCount": covered_count,
        "missingBetaSymbols": missing_beta,
        "missingIvSymbols": missing_iv,
        "worstTotalPnlUsd": encode_float(float("nan") if any_nan_total else worst_pnl),
        "cells": cells,
    }


def oracle_spy_beta_hedge(inp: dict[str, Any]) -> dict[str, Any]:
    beta_delta = float(inp["spyBetaWeightedDelta"])
    candidate_delta = float(inp["hedgeSpreadDeltaSharesPerLot"])
    max_lots = int(inp.get("maxHedgeLots", 50))
    if not math.isfinite(beta_delta) or not math.isfinite(candidate_delta) or candidate_delta == 0.0 or max_lots < 1:
        return {"ok": False, "hedgeLots": 0, "residualBetaDelta": encode_float(float("nan"))}
    # We want beta_delta + lots * candidate_delta ~ 0, requiring opposite sign
    raw_lots = -beta_delta / candidate_delta
    if raw_lots <= 0.5:
        return {"ok": True, "hedgeLots": 0, "residualBetaDelta": encode_float(beta_delta)}
    lots = min(max_lots, int(Decimal(str(raw_lots)).to_integral_value(rounding=ROUND_HALF_EVEN)))
    residual = beta_delta + lots * candidate_delta
    return {
        "ok": True,
        "hedgeLots": lots,
        "residualBetaDelta": encode_float(residual),
    }


def oracle_theta_harvest(combos: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for c in combos:
        entry_credit_u = int(c["entryCreditPerUnitMicros"])
        close_debit_u = int(c["currentCloseDebitPerUnitMicros"])
        width_u = int(c["widthPerUnitMicros"])
        qty = int(c["openQty"])
        mult = int(c.get("multiplier", 100))
        entry_dte = float(c["entryDteDays"])
        rem_dte = float(c["remainingDteDays"])
        theta_daily_usd = float(c["netThetaDailyUsd"])
        exit_fees = int(c["estimatedExitFeesMicros"])

        scale = qty * mult
        max_gain = entry_credit_u * scale
        max_loss_initial = (width_u - entry_credit_u) * scale
        unrealized = (entry_credit_u - close_debit_u) * scale
        rem_gain_gross = close_debit_u * scale
        rem_gain_net = rem_gain_gross - exit_fees
        rem_risk = max_loss_initial + unrealized

        cap_pct = (unrealized / max_gain) * 100.0 if max_gain > 0 else float("nan")
        dte_elapsed_pct = (
            max(0.0, min(100.0, ((entry_dte - rem_dte) / entry_dte) * 100.0))
            if entry_dte > 0.0
            else 100.0
        )
        rem_gain_to_risk = (rem_gain_net / rem_risk) if rem_risk > 0 else float("nan")
        theta_per_1k_risk = (
            (theta_daily_usd / (rem_risk / MICROS)) * 1000.0
            if (rem_risk > 0 and math.isfinite(theta_daily_usd))
            else float("nan")
        )

        signal = "HOLD"
        reason = "ACTIVE_CARRY"
        if cap_pct >= 70.0 and rem_gain_to_risk < 0.15:
            signal = "HARVEST_NOW"
            reason = "CAPTURED_70PCT_LOW_REMAINING_ASYMMETRY"
        elif cap_pct >= 50.0 and cap_pct >= dte_elapsed_pct + 25.0 and rem_gain_to_risk < 0.12:
            signal = "HARVEST_NOW"
            reason = "AHEAD_OF_DECAY_SCHEDULE"
        elif unrealized > exit_fees and rem_gain_gross <= (exit_fees * 5) // 2:
            signal = "HARVEST_NOW"
            reason = "REMAINING_GAIN_NEAR_EXIT_FRICTION"
        elif cap_pct >= 50.0:
            signal = "WATCH_HARVEST"
            reason = "APPROACHING_HARVEST_ZONE"

        out.append({
            "strategyId": c["strategyId"],
            "creditCapturedPct": encode_float(cap_pct),
            "dteElapsedPct": encode_float(dte_elapsed_pct),
            "remainingNetGainMicros": str(rem_gain_net),
            "remainingRiskMicros": str(rem_risk),
            "remainingGainToRiskRatio": encode_float(rem_gain_to_risk),
            "dailyThetaPer1kRemainingRiskUsd": encode_float(theta_per_1k_risk),
            "signal": signal,
            "reason": reason,
        })
    return out


# ---------------------------------------------------------------------------
# 2b. Triple Equivalence Converter (convertTpSlTarget)
# ---------------------------------------------------------------------------

def oracle_convert_tp_sl_target(inp: dict[str, Any]) -> dict[str, Any]:
    mode = inp["mode"]
    open_debit = int(inp["openNetDebitMicros"])
    qty = int(inp["qty"])
    mult = int(inp.get("multiplier", 100))
    tick = int(inp.get("comboTickMicros", DEFAULT_TICK))
    rt_fees = int(inp["roundTripFeesMicros"])
    if open_debit == 0 or qty < 1 or mult < 1 or tick <= 0 or rt_fees < 0:
        return {"ok": False, "reason": "INVALID_CONVERSION_INPUT"}

    scale = qty * mult
    basis_total = abs(open_debit) * scale

    if mode == "BY_CLOSE_NET_DEBIT":
        val_m = int(inp["valueMicros"])
        close_debit = round_tick_micros(val_m, tick, "NEAREST_HALF_EVEN")
    elif mode == "BY_TARGET_NET_PNL_USD":
        val_m = int(inp["valueMicros"])
        desired_gross_total = val_m + rt_fees
        gross_unit = int((Decimal(desired_gross_total) / Decimal(scale)).to_integral_value(rounding=ROUND_HALF_EVEN))
        close_debit = round_tick_micros(-(open_debit + gross_unit), tick, "NEAREST_HALF_EVEN")
    elif mode == "BY_CAPTURE_OR_ROI_PCT":
        pct = float(inp["pctValue"])
        bps = int((Decimal(str(pct)) * Decimal(100)).to_integral_value(rounding=ROUND_HALF_EVEN))
        gross_unit = int((Decimal(abs(open_debit) * bps) / Decimal(10_000)).to_integral_value(rounding=ROUND_HALF_EVEN))
        close_debit = round_tick_micros(-(open_debit + gross_unit), tick, "NEAREST_HALF_EVEN")
    else:
        return {"ok": False, "reason": "INVALID_CONVERSION_MODE"}

    close_type = "DEBIT" if close_debit > 0 else ("CREDIT" if close_debit < 0 else "EVEN")
    gross_total = -(open_debit + close_debit) * scale
    net_total = gross_total - rt_fees
    cap_pct = (gross_total / basis_total) * 100.0
    net_roi_pct = (net_total / basis_total) * 100.0
    return {
        "ok": True,
        "closePriceType": close_type,
        "closeNetDebitMicros": str(close_debit),
        "closePriceAbsMicros": str(abs(close_debit)),
        "grossPnlMicros": str(gross_total),
        "netPnlMicros": str(net_total),
        "captureOrRoiPct": encode_float(cap_pct),
        "netRoiOnBasisPct": encode_float(net_roi_pct),
    }


# ---------------------------------------------------------------------------
# 4. Strategy Viability Candidate & Strategy Roll Transition Oracles
# ---------------------------------------------------------------------------

def _synthetic_nbbo_exact(legs: list[dict[str, Any]]) -> dict[str, Any] | None:
    bad_qualities = {"LOCKED_QUOTE", "CROSSED_QUOTE", "NO_QUOTE", "STALE_QUOTE"}
    n = len(legs)
    if not (1 <= n <= 4):
        return None
    p_pass = 0
    p_nat = 0
    sum_twice_mid = 0
    caps: list[int] = []
    out_legs: list[dict[str, Any]] = []
    min_tc = None
    all_tc = True

    for leg in legs:
        bid_m = int(round(float(leg["bid"]) * MICROS))
        ask_m = int(round(float(leg["ask"]) * MICROS))
        bs = leg.get("bidSize")
        aks = leg.get("askSize")
        q = leg.get("quoteQuality")
        if q is None:
            if bid_m == 0 and ask_m > 0:
                q = "ONE_SIDED_ZERO_BID"
            elif bid_m > 0 and bid_m == ask_m:
                q = "LOCKED_QUOTE"
            elif bid_m > ask_m:
                q = "CROSSED_QUOTE"
            elif bid_m > 0 and ask_m > 0:
                q = "VALID_TWO_SIDED"
            else:
                q = "NO_QUOTE"
        if q in bad_qualities or bid_m < 0 or ask_m <= 0 or bid_m >= ask_m:
            return None
        r = int(leg["ratioQty"])
        if leg["side"] == "buy":
            p_pass += r * bid_m
            p_nat += r * ask_m
            exec_sz = 0 if aks is None else int(aks)
        else:
            p_pass -= r * ask_m
            p_nat -= r * bid_m
            exec_sz = 0 if bs is None else int(bs)
        sum_twice_mid += r * (bid_m + ask_m)
        skip_cap = n >= 2 and leg["side"] == "sell" and q == "ONE_SIDED_ZERO_BID"
        if not skip_cap:
            caps.append(exec_sz // r)
        tc = leg.get("tradeCount60s")
        if tc is None or not isinstance(tc, int) or tc < 0:
            all_tc = False
        else:
            min_tc = tc if min_tc is None else min(min_tc, tc)
        out_legs.append({
            **leg,
            "bidMicros": bid_m,
            "askMicros": ask_m,
            "quoteQuality": q,
            "skippedFromZeroBidCap": skip_cap,
            "minTickMicros": int(leg.get("minTickMicros", DEFAULT_TICK)),
        })

    w = p_nat - p_pass
    p_mid = round_tick_micros(p_nat + p_pass, 2, "NEAREST_HALF_EVEN") // 2
    denom = max(50_000.0, 0.5 * float(sum_twice_mid))
    w_rel = float(w) / denom
    q_avail = 0 if not caps else min(caps)
    return {
        "pPass": p_pass,
        "pMid": p_mid,
        "pNat": p_nat,
        "wCombo": w,
        "wRel": w_rel,
        "qAvail": q_avail,
        "nu60": min_tc if (all_tc and min_tc is not None) else 0,
        "legs": out_legs,
    }


def _cob_x0(leg_count: int, w_rel: float, nu60: int, qty: int, q_avail: int) -> float:
    lam = COB_LAMBDA[leg_count]
    size_excess = max(0.0, qty / q_avail - 0.5)
    raw = (
        0.5
        + lam
        + min(0.18, 0.45 * w_rel)
        - 0.05 * min(1.0, math.log(1.0 + nu60) / math.log(21.0))
        + 0.08 * size_excess
    )
    return max(0.45, min(0.88, raw))


def _project_leg_fills_simple(nbbo: dict[str, Any], target_exec: int, tick: int = DEFAULT_TICK) -> list[int]:
    legs = nbbo["legs"]
    n = len(legs)
    p_pass = nbbo["pPass"]
    p_nat = nbbo["pNat"]
    w = nbbo["wCombo"]
    intra = (p_pass <= target_exec <= p_nat) and w > 0
    prices: list[int] = []
    signs: list[int] = []
    ratios: list[int] = []
    for leg in legs:
        l_tick = tick if (n >= 2 and tick == DEFAULT_TICK) else int(leg["minTickMicros"])
        s = 1 if leg["side"] == "buy" else -1
        r = int(leg["ratioQty"])
        signs.append(s)
        ratios.append(r)
        if intra:
            sp = leg["askMicros"] - leg["bidMicros"]
            alpha_num = target_exec - p_pass
            delta = (alpha_num * sp * 2 + w) // (2 * w)
            raw_t = (leg["bidMicros"] + delta) if leg["side"] == "buy" else (leg["askMicros"] - delta)
            snapped = round_tick_micros(raw_t, l_tick, "NEAREST_HALF_EVEN")
            clamped = max(leg["bidMicros"], min(leg["askMicros"], snapped))
            prices.append(clamped)
        else:
            anchor = leg["askMicros"] if leg["side"] == "buy" else leg["bidMicros"]
            prices.append(round_tick_micros(anchor, l_tick, "FLOOR"))

    cur = sum(signs[i] * ratios[i] * prices[i] for i in range(n))
    rem = target_exec - cur
    step_idx = 0
    while rem != 0 and step_idx < 500:
        moved = False
        for i in range(n):
            l_tick = tick if (n >= 2 and tick == DEFAULT_TICK) else int(legs[i]["minTickMicros"])
            signed_step = signs[i] * ratios[i] * l_tick
            if rem > 0 and signed_step > 0 and signed_step <= rem:
                cand = prices[i] + l_tick
                if not intra or cand <= legs[i]["askMicros"]:
                    prices[i] = cand
                    rem -= signed_step
                    moved = True
                    break
            elif rem < 0 and signed_step < 0 and signed_step >= rem:
                cand = prices[i] + l_tick
                if not intra or cand <= legs[i]["askMicros"]:
                    prices[i] = cand
                    rem -= signed_step
                    moved = True
                    break
            elif rem > 0 and signed_step < 0 and -signed_step <= rem and prices[i] >= l_tick:
                cand = prices[i] - l_tick
                if not intra or cand >= legs[i]["bidMicros"]:
                    prices[i] = cand
                    rem += signed_step
                    moved = True
                    break
            elif rem < 0 and signed_step > 0 and -signed_step >= rem and prices[i] >= l_tick:
                cand = prices[i] - l_tick
                if not intra or cand >= legs[i]["bidMicros"]:
                    prices[i] = cand
                    rem += signed_step
                    moved = True
                    break
        if not moved:
            # Relax NBBO clamp if still residual
            for i in range(n):
                l_tick = tick if (n >= 2 and tick == DEFAULT_TICK) else int(legs[i]["minTickMicros"])
                signed_step = signs[i] * ratios[i] * l_tick
                if rem > 0 and signed_step > 0 and signed_step <= rem:
                    prices[i] += l_tick
                    rem -= signed_step
                    moved = True
                    break
                if rem < 0 and signed_step < 0 and signed_step >= rem:
                    prices[i] += l_tick
                    rem -= signed_step
                    moved = True
                    break
        if not moved:
            break
        step_idx += 1
    return prices


def oracle_roll_transition(inp: dict[str, Any]) -> dict[str, Any]:
    cur_legs = inp["currentLegs"]
    tgt_legs = inp["targetOpenLegs"]
    qty = int(inp["openQty"])
    mult = int(inp.get("multiplier", 100))
    trade_date = inp["tradeDate"]
    exch_prof = inp.get("exchangeProfile", "PRO_RATA_NEUTRAL")

    cur_by_sym = {parse_occ(l["symbol"])["compactSymbol"]: l for l in cur_legs}
    tgt_by_sym = {parse_occ(l["symbol"])["compactSymbol"]: l for l in tgt_legs}

    transition_legs: list[dict[str, Any]] = []
    for sym, cl in cur_by_sym.items():
        tl = tgt_by_sym.get(sym)
        if tl is not None and tl["side"] == cl["side"] and int(tl["ratioQty"]) == int(cl["ratioQty"]):
            continue
        inv_side = "buy" if cl["side"] == "sell" else "sell"
        transition_legs.append({**cl, "symbol": sym, "side": inv_side, "intent": f"{inv_side}_to_close"})

    for sym, tl in tgt_by_sym.items():
        cl = cur_by_sym.get(sym)
        if cl is not None and cl["side"] == tl["side"] and int(cl["ratioQty"]) == int(tl["ratioQty"]):
            continue
        transition_legs.append({**tl, "symbol": sym, "intent": f"{tl['side']}_to_open"})

    open_pos = [
        [sym, qty * int(cl["ratioQty"]) * (1 if cl["side"] == "buy" else -1)]
        for sym, cl in cur_by_sym.items()
    ]

    if len(transition_legs) <= 4:
        nbbo = _synthetic_nbbo_exact(transition_legs)
        if nbbo is None:
            return {"ok": False, "reason": "INVALID_ROLL_QUOTES"}
        p_mid = nbbo["pMid"]
        price_type = "CREDIT" if p_mid <= 0 else "DEBIT"
        limit_abs = abs(p_mid)
        risk_res = oracle_evaluate_roll_risk({
            "action": "ROLL",
            "strategyId": inp["strategyId"],
            "qty": qty,
            "priceType": price_type,
            "limitPriceAbsMicros": str(limit_abs),
            "todayEt": trade_date,
            "buyingPowerMicros": str(inp["buyingPowerMicros"]),
            "equityMicros": str(inp["equityMicros"]),
            "maxRiskPerTradePct": str(inp["maxRiskPerTradePct"]),
            "openPositionsBySymbol": open_pos,
            "legs": [{"symbol": l["symbol"], "side": l["side"], "ratioQty": int(l["ratioQty"])} for l in transition_legs],
        })
        if not risk_res["ok"]:
            return {"ok": False, "reason": risk_res["reason"]}

        fee_specs = [
            {
                "side": l["side"],
                "ratioQty": int(l["ratioQty"]),
                "multiplier": mult,
                "fillPriceMicros": round_tick_micros(
                    (int(round(float(l["bid"]) * MICROS)) + int(round(float(l["ask"]) * MICROS))) // 2,
                    DEFAULT_TICK,
                    "NEAREST_HALF_EVEN",
                ),
            }
            for l in transition_legs
        ]
        roll_fees = ibkr_combo_fee(qty, fee_specs, trade_date, exch_prof)
        net_cash = -p_mid * qty * mult
        net_after_fees = net_cash - roll_fees
        return {
            "ok": True,
            "executionMode": "ATOMIC_SINGLE_BAG",
            "packetCount": 1,
            "transitionLegCount": len(transition_legs),
            "netRollDebitPerUnitMicros": str(p_mid),
            "priceType": price_type,
            "limitPriceAbsMicros": str(limit_abs),
            "netRollCashFlowMicros": str(net_cash),
            "rollFeesMicros": str(roll_fees),
            "netRollAfterFeesMicros": str(net_after_fees),
            "postRollMaxLossMicros": risk_res["payoff"]["maxLossMicros"],
            "buyingPowerAfterMicros": risk_res["buyingPowerAfterMicros"],
        }

    # 8-leg Iron Condor full roll -> ATOMIC_WING_PAIR (Put wing 4 legs + Call wing 4 legs)
    put_trans = [l for l in transition_legs if parse_occ(l["symbol"])["optionType"] == "P"]
    call_trans = [l for l in transition_legs if parse_occ(l["symbol"])["optionType"] == "C"]
    if len(put_trans) != 4 or len(call_trans) != 4:
        return {"ok": False, "reason": "EXCEEDS_COB_4LEG_LIMIT"}

    nbbo_put = _synthetic_nbbo_exact(put_trans)
    nbbo_call = _synthetic_nbbo_exact(call_trans)
    if nbbo_put is None or nbbo_call is None:
        return {"ok": False, "reason": "INVALID_ROLL_QUOTES"}

    total_mid = nbbo_put["pMid"] + nbbo_call["pMid"]
    price_type = "CREDIT" if total_mid <= 0 else "DEBIT"
    fee_specs = [
        {
            "side": l["side"],
            "ratioQty": int(l["ratioQty"]),
            "multiplier": mult,
            "fillPriceMicros": round_tick_micros(
                (int(round(float(l["bid"]) * MICROS)) + int(round(float(l["ask"]) * MICROS))) // 2,
                DEFAULT_TICK,
                "NEAREST_HALF_EVEN",
            ),
        }
        for l in (put_trans + call_trans)
    ]
    roll_fees = ibkr_combo_fee(qty, fee_specs, trade_date, exch_prof)
    net_cash = -total_mid * qty * mult
    return {
        "ok": True,
        "executionMode": "ATOMIC_WING_PAIR",
        "packetCount": 2,
        "transitionLegCount": 8,
        "putWingNetDebitPerUnitMicros": str(nbbo_put["pMid"]),
        "callWingNetDebitPerUnitMicros": str(nbbo_call["pMid"]),
        "netRollDebitPerUnitMicros": str(total_mid),
        "priceType": price_type,
        "limitPriceAbsMicros": str(abs(total_mid)),
        "netRollCashFlowMicros": str(net_cash),
        "rollFeesMicros": str(roll_fees),
        "netRollAfterFeesMicros": str(net_cash - roll_fees),
    }



def _net_edge_independent(
    strategy_kind: str,
    legs: list[dict[str, Any]],
    spot: float,
    qty: int,
    trade_date: str,
    h5_var: float | None,
    v22_regime: str,
    account_budget_usd: float,
    max_risk_pct: float,
    multiplier: int = 100,
    target_prob: float = 0.75,
    exchange_profile: str = "PRO_RATA_NEUTRAL",
) -> dict[str, Any]:
    nbbo = _synthetic_nbbo_exact(legs)
    if nbbo is None:
        return {"ok": False, "reason": "INVALID_QUOTES"}
    min_dte = min(float(l["dte"]) for l in legs)
    tick = DEFAULT_TICK
    eff_q = nbbo["qAvail"]
    if nbbo["wCombo"] > 0 and eff_q > 0:
        x0 = _cob_x0(len(legs), nbbo["wRel"], nbbo["nu60"], qty, eff_q)
        logit = math.log(target_prob / (1.0 - target_prob))
        alpha_t = min(1.0 + COB_DELTA_0, x0 + COB_DELTA_0 + logit / COB_K)
        raw_t = float(nbbo["pPass"]) + alpha_t * float(nbbo["wCombo"])
        cand = math.ceil(raw_t / float(tick)) * tick
        target_exec = min(nbbo["pNat"], cand)
    else:
        target_exec = nbbo["pNat"]

    slip_unit = max(0, target_exec - nbbo["pMid"])
    expected_slip = slip_unit * multiplier * qty
    fill_prices = _project_leg_fills_simple(nbbo, target_exec, tick)
    entry_specs = [
        {"side": l["side"], "ratioQty": int(l["ratioQty"]), "multiplier": multiplier, "fillPriceMicros": fill_prices[i]}
        for i, l in enumerate(legs)
    ]
    exit_specs = [
        {"side": "sell" if s["side"] == "buy" else "buy", "ratioQty": s["ratioQty"], "multiplier": multiplier, "fillPriceMicros": s["fillPriceMicros"]}
        for s in entry_specs
    ]
    rt_fees = ibkr_combo_fee(qty, entry_specs, trade_date, exchange_profile) + ibkr_combo_fee(qty, exit_specs, trade_date, exchange_profile)
    rt_1 = ibkr_combo_fee(1, entry_specs, trade_date, exchange_profile) + ibkr_combo_fee(1, exit_specs, trade_date, exchange_profile)
    rt_2 = ibkr_combo_fee(2, entry_specs, trade_date, exchange_profile) + ibkr_combo_fee(2, exit_specs, trade_date, exchange_profile)

    ref_debit = nbbo["pMid"]
    if strategy_kind in ("LONG_SINGLE", "VERTICAL_DEBIT", "CALENDAR_DEBIT"):
        max_risk_lot = max(0, ref_debit) * multiplier
    elif strategy_kind == "VERTICAL_CREDIT":
        buy_l = next(l for l in legs if l["side"] == "buy")
        sell_l = next(l for l in legs if l["side"] == "sell")
        w_m = int(round(abs(float(buy_l["strike"]) - float(sell_l["strike"])) * int(sell_l["ratioQty"]) * MICROS))
        max_risk_lot = max(0, w_m + ref_debit) * multiplier
    else:
        puts = [l for l in legs if l["contractType"] == "P"]
        calls = [l for l in legs if l["contractType"] == "C"]
        lp = next(l for l in puts if l["side"] == "buy")
        sp = next(l for l in puts if l["side"] == "sell")
        sc = next(l for l in calls if l["side"] == "sell")
        lc = next(l for l in calls if l["side"] == "buy")
        pw = int(round((float(sp["strike"]) - float(lp["strike"])) * int(sp["ratioQty"]) * MICROS))
        cw = int(round((float(lc["strike"]) - float(sc["strike"])) * int(sc["ratioQty"]) * MICROS))
        max_risk_lot = max(0, max(pw, cw) + ref_debit) * multiplier

    max_allowed = int(round(account_budget_usd * max_risk_pct * MICROS))
    fits = max_risk_lot <= max_allowed
    fee_drag_1 = (rt_1 / (-ref_debit * multiplier)) * 100.0 if ref_debit < 0 else float("nan")
    fee_drag_2 = (rt_2 / (-ref_debit * multiplier * 2)) * 100.0 if ref_debit < 0 else float("nan")
    fee_warn = math.isfinite(fee_drag_1) and fee_drag_1 > 12.0
    rec_min_lots = 0 if not fits else (2 if (fee_warn and max_risk_lot * 2 <= max_allowed) else 1)

    if strategy_kind == "CALENDAR_DEBIT" or h5_var is None or h5_var <= 0:
        return {
            "ok": True,
            "nbbo": nbbo,
            "targetExecPriceMicros": target_exec,
            "roundTripFeesMicros": rt_fees,
            "maxRiskPerLotMicros": max_risk_lot,
            "recommendedMinLots": rec_min_lots,
            "feeDrag1": fee_drag_1,
            "feeDrag2": fee_drag_2,
            "evNetPhysicalMicros": None,
            "netReturnOnRiskPct": float("nan"),
        }

    sigma_p = math.sqrt(h5_var * TRADING_DAYS * (min_dte / CALENDAR_DAYS))
    exp_term_per_share = 0.0
    for leg in legs:
        ctype = "call" if leg["contractType"] == "C" else "put"
        fair = bsm_price_independent(spot, float(leg["strike"]), 1.0, 0.0, 0.0, sigma_p, ctype)
        sgn = 1.0 if leg["side"] == "buy" else -1.0
        exp_term_per_share += sgn * int(leg["ratioQty"]) * fair
    exp_term_lot_m = int(round(exp_term_per_share * multiplier * MICROS))
    ev_gross = exp_term_lot_m * qty - nbbo["pMid"] * multiplier * qty
    ev_net = ev_gross - expected_slip - rt_fees
    net_ror = (ev_net / (max_risk_lot * qty)) * 100.0 if max_risk_lot > 0 else float("nan")
    return {
        "ok": True,
        "nbbo": nbbo,
        "targetExecPriceMicros": target_exec,
        "roundTripFeesMicros": rt_fees,
        "maxRiskPerLotMicros": max_risk_lot,
        "recommendedMinLots": rec_min_lots,
        "feeDrag1": fee_drag_1,
        "feeDrag2": fee_drag_2,
        "evNetPhysicalMicros": ev_net,
        "netReturnOnRiskPct": net_ror,
        "v22Regime": v22_regime,
    }


def oracle_viable_candidate(inp: dict[str, Any]) -> dict[str, Any]:
    legs = inp["legs"]
    nbbo = _synthetic_nbbo_exact(legs)
    if nbbo is None:
        return {"viable": False, "rejectReason": "INVALID_OR_ILLIQUID_QUOTES"}
    if nbbo["qAvail"] < 1:
        return {"viable": False, "rejectReason": "ZERO_EXECUTABLE_DEPTH"}

    abs_mid = abs(nbbo["pMid"])
    max_rel_spread = float(inp.get("maxRelSpreadOfMid", 0.25))
    rel_spread = (nbbo["wCombo"] / abs_mid) if abs_mid > 0 else float("inf")
    if rel_spread > max_rel_spread:
        return {"viable": False, "rejectReason": "WIDE_RELATIVE_SPREAD"}

    spot = float(inp["spot"])
    trade_date = inp["tradeDate"]
    h5_var = inp.get("h5DailyVariance")
    v22_reg = inp.get("v22Regime", "UNAVAILABLE")
    nlv_usd = float(inp["nlvUsd"])
    avail_usd = float(inp.get("availableFundsUsd", nlv_usd))
    max_risk_pct = float(inp.get("maxRiskPctOfNlv", 0.15))
    max_fee_drag_pct = float(inp.get("maxFeeDragPct", 20.0))
    mult = int(inp.get("multiplier", 100))
    kind = inp["netEdgeKind"]

    budget_micros = min(int(round(avail_usd * MICROS)), int(round(nlv_usd * max_risk_pct * MICROS)))
    eval1 = _net_edge_independent(kind, legs, spot, 1, trade_date, h5_var, v22_reg, nlv_usd, max_risk_pct, mult)
    if not eval1["ok"] or eval1["maxRiskPerLotMicros"] <= 0 or eval1["maxRiskPerLotMicros"] > budget_micros:
        return {"viable": False, "rejectReason": "EXCEEDS_ACCOUNT_RISK_BUDGET"}

    max_feasible = min(int(inp.get("maxLotsPerOrder", 10)), nbbo["qAvail"], budget_micros // eval1["maxRiskPerLotMicros"])
    opt_lots = 2 if (eval1["recommendedMinLots"] == 2 and max_feasible >= 2) else 1
    eval_opt = (
        eval1
        if opt_lots == 1
        else _net_edge_independent(kind, legs, spot, opt_lots, trade_date, h5_var, v22_reg, nlv_usd, max_risk_pct, mult)
    )

    ref_debit = nbbo["pMid"]
    fee_drag_opt = (
        (eval_opt["roundTripFeesMicros"] / (-ref_debit * mult * opt_lots)) * 100.0
        if ref_debit < 0
        else float("nan")
    )
    if ref_debit < 0 and math.isfinite(fee_drag_opt) and fee_drag_opt > max_fee_drag_pct:
        return {"viable": False, "rejectReason": "EXCESSIVE_IBKR_FEE_DRAG"}

    has_phys = eval_opt["evNetPhysicalMicros"] is not None and math.isfinite(eval_opt["netReturnOnRiskPct"])
    basis = "PHYSICAL_NET_EV_ON_RISK" if has_phys else "STRUCTURAL_LIQUIDITY_FALLBACK"
    struct_score = (1.0 - min(1.0, rel_spread)) * (
        max(0.0, 1.0 - fee_drag_opt / 100.0) if math.isfinite(fee_drag_opt) else 0.85
    )

    return {
        "viable": True,
        "rejectReason": None,
        "rankingBasis": basis,
        "optimalLots": opt_lots,
        "pMidMicros": str(nbbo["pMid"]),
        "wComboMicros": str(nbbo["wCombo"]),
        "relSpreadOfMid": encode_float(rel_spread),
        "targetExecPriceMicros": str(eval_opt["targetExecPriceMicros"]),
        "roundTripFeesMicros": str(eval_opt["roundTripFeesMicros"]),
        "maxRiskTotalMicros": str(eval_opt["maxRiskPerLotMicros"] * opt_lots),
        "feeDragPct": encode_float(fee_drag_opt),
        "evNetPhysicalMicros": None if eval_opt["evNetPhysicalMicros"] is None else str(eval_opt["evNetPhysicalMicros"]),
        "netReturnOnRiskPct": encode_float(eval_opt["netReturnOnRiskPct"]),
        "structuralScore": encode_float(struct_score),
    }


def build_vectors() -> dict[str, Any]:
    # 1. Reduce combo qty vectors
    reduce_vectors = []
    for open_q, red_q in [(4, 1), (4, 2), (4, 3), (4, 4), (4, 5), (4, 0), (0, 1), (1, 1)]:
        reduce_vectors.append({
            "id": f"open_{open_q}_reduce_{red_q}",
            "input": {"openComboQty": open_q, "reduceLots": red_q},
            "expected": oracle_reduce_combo_qty(open_q, red_q),
        })

    # 2. RiskGate action="ROLL" vectors
    nvda_open = [["NVDA261218P00114000", -2], ["NVDA261218P00110000", 2]]
    gld_condor_open = [
        ["GLD261218P00185000", 2],
        ["GLD261218P00190000", -2],
        ["GLD261218C00205000", -2],
        ["GLD261218C00210000", 2],
    ]
    spy_long_open = [["SPY261218C00600000", 1]]

    roll_cases = [
        {
            "id": "vertical_credit_roll_out_for_credit",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 2,
                "priceType": "CREDIT",
                "limitPriceAbsMicros": "350000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "2000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA261218P00114000", "side": "buy", "ratioQty": 1},
                    {"symbol": "NVDA261218P00110000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00114000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00110000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "vertical_roll_widen_for_even_zero_limit",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 2,
                "priceType": "DEBIT",
                "limitPriceAbsMicros": "0",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "500000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA261218P00114000", "side": "buy", "ratioQty": 1},
                    {"symbol": "NVDA261218P00110000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00113000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00108000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "condor_roll_untested_put_wing_atomic_4leg",
            "input": {
                "action": "ROLL",
                "strategyId": "gld-ic-1",
                "qty": 2,
                "priceType": "CREDIT",
                "limitPriceAbsMicros": "400000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "500000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": gld_condor_open,
                "legs": [
                    {"symbol": "GLD261218P00185000", "side": "sell", "ratioQty": 1},
                    {"symbol": "GLD261218P00190000", "side": "buy", "ratioQty": 1},
                    {"symbol": "GLD261218P00188000", "side": "buy", "ratioQty": 1},
                    {"symbol": "GLD261218P00193000", "side": "sell", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "single_leg_long_call_roll_out_debit",
            "input": {
                "action": "ROLL",
                "strategyId": "spy-lc-1",
                "qty": 1,
                "priceType": "DEBIT",
                "limitPriceAbsMicros": "1450000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "500000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": spy_long_open,
                "legs": [
                    {"symbol": "SPY261218C00600000", "side": "sell", "ratioQty": 1},
                    {"symbol": "SPY270115C00605000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "reject_roll_leaving_naked_short_wing",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 2,
                "priceType": "CREDIT",
                "limitPriceAbsMicros": "500000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "5000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA261218P00110000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00112000", "side": "sell", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "reject_roll_without_closing_leg",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 1,
                "priceType": "CREDIT",
                "limitPriceAbsMicros": "500000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "5000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA270115P00114000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00110000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "reject_roll_crossing_zero_qty",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 3,
                "priceType": "CREDIT",
                "limitPriceAbsMicros": "250000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "5000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA261218P00114000", "side": "buy", "ratioQty": 1},
                    {"symbol": "NVDA261218P00110000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00114000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00110000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
        {
            "id": "reject_roll_insufficient_marginal_bp",
            "input": {
                "action": "ROLL",
                "strategyId": "nvda-bp-1",
                "qty": 2,
                "priceType": "DEBIT",
                "limitPriceAbsMicros": "500000",
                "todayEt": "2026-12-11",
                "buyingPowerMicros": "250000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "openPositionsBySymbol": nvda_open,
                "legs": [
                    {"symbol": "NVDA261218P00114000", "side": "buy", "ratioQty": 1},
                    {"symbol": "NVDA261218P00110000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00113000", "side": "sell", "ratioQty": 1},
                    {"symbol": "NVDA270115P00108000", "side": "buy", "ratioQty": 1},
                ],
            },
        },
    ]
    roll_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_evaluate_roll_risk(c["input"])}
        for c in roll_cases
    ]

    # 3. Regime TP/SL vectors
    tpsl_cases = [
        {
            "id": "iron_condor_positive_gamma_rich_vrp_with_t0_spots",
            "input": {
                "strategyFamily": "IRON_CONDOR",
                "openNetDebitMicros": "-1800000",
                "widthPerUnitMicros": "5000000",
                "qty": 2,
                "multiplier": 100,
                "comboTickMicros": "10000",
                "dteDays": 14,
                "roundTripFeesMicros": "8320000",
                "comboSpreadMicros": "60000",
                "gammaRegime": "POSITIVE",
                "v22Regime": "ELEVATED_VRP",
                "daysToEarnings": 28,
                "isEventVolThesis": False,
                "t0Pricing": {
                    "spot": 600.0,
                    "rate": 0.045,
                    "dividendYield": 0.012,
                    "model": "european",
                    "legs": [
                        {"contractType": "put", "strike": 580.0, "quantity": 1, "iv": 0.20, "timeToExpiry": 14.0 / 365.0, "entryPrice": 0.85},
                        {"contractType": "put", "strike": 585.0, "quantity": -1, "iv": 0.19, "timeToExpiry": 14.0 / 365.0, "entryPrice": 1.75},
                        {"contractType": "call", "strike": 615.0, "quantity": -1, "iv": 0.17, "timeToExpiry": 14.0 / 365.0, "entryPrice": 1.65},
                        {"contractType": "call", "strike": 620.0, "quantity": 1, "iv": 0.165, "timeToExpiry": 14.0 / 365.0, "entryPrice": 0.75},
                    ],
                },
            },
        },
        {
            "id": "bull_put_negative_gamma_earnings_hazard",
            "input": {
                "strategyFamily": "CREDIT_SPREAD",
                "openNetDebitMicros": "-1400000",
                "widthPerUnitMicros": "5000000",
                "qty": 2,
                "multiplier": 100,
                "comboTickMicros": "10000",
                "dteDays": 10,
                "roundTripFeesMicros": "4160000",
                "comboSpreadMicros": "40000",
                "gammaRegime": "NEGATIVE",
                "v22Regime": "NEUTRAL_VRP",
                "daysToEarnings": 4,
                "isEventVolThesis": False,
                "t0Pricing": {
                    "spot": 135.0,
                    "rate": 0.045,
                    "dividendYield": 0.0,
                    "model": "american",
                    "legs": [
                        {"contractType": "put", "strike": 125.0, "quantity": 1, "iv": 0.44, "timeToExpiry": 10.0 / 365.0, "entryPrice": 1.30},
                        {"contractType": "put", "strike": 130.0, "quantity": -1, "iv": 0.42, "timeToExpiry": 10.0 / 365.0, "entryPrice": 2.70},
                    ],
                },
            },
        },
        {
            "id": "credit_1dte_pin_risk_friction_floor",
            "input": {
                "strategyFamily": "CREDIT_SPREAD",
                "openNetDebitMicros": "-250000",
                "widthPerUnitMicros": "2000000",
                "qty": 1,
                "multiplier": 100,
                "comboTickMicros": "10000",
                "dteDays": 1,
                "roundTripFeesMicros": "4080000",
                "comboSpreadMicros": "50000",
                "gammaRegime": "NEUTRAL",
                "v22Regime": "NEUTRAL_VRP",
                "daysToEarnings": None,
                "isEventVolThesis": False,
            },
        },
        {
            "id": "bull_call_debit_negative_gamma_trend_t0_spots",
            "input": {
                "strategyFamily": "DEBIT_VERTICAL",
                "openNetDebitMicros": "1900000",
                "widthPerUnitMicros": "5000000",
                "qty": 2,
                "multiplier": 100,
                "comboTickMicros": "10000",
                "dteDays": 12,
                "roundTripFeesMicros": "5360000",
                "comboSpreadMicros": "40000",
                "gammaRegime": "NEGATIVE",
                "v22Regime": "COMPRESSED_VRP",
                "daysToEarnings": None,
                "isEventVolThesis": False,
                "t0Pricing": {
                    "spot": 600.0,
                    "rate": 0.045,
                    "dividendYield": 0.012,
                    "model": "european",
                    "legs": [
                        {"contractType": "call", "strike": 600.0, "quantity": 1, "iv": 0.18, "timeToExpiry": 12.0 / 365.0, "entryPrice": 5.65},
                        {"contractType": "call", "strike": 605.0, "quantity": -1, "iv": 0.175, "timeToExpiry": 12.0 / 365.0, "entryPrice": 3.75},
                    ],
                },
            },
        },
        {
            "id": "long_single_call_short_dte_theta_hazard",
            "input": {
                "strategyFamily": "LONG_SINGLE",
                "openNetDebitMicros": "2400000",
                "widthPerUnitMicros": None,
                "qty": 1,
                "multiplier": 100,
                "comboTickMicros": "10000",
                "dteDays": 3,
                "roundTripFeesMicros": "2080000",
                "comboSpreadMicros": "30000",
                "gammaRegime": "NEGATIVE",
                "v22Regime": "COMPRESSED_VRP",
                "daysToEarnings": 2,
                "isEventVolThesis": True,
                "t0Pricing": {
                    "spot": 500.0,
                    "rate": 0.045,
                    "dividendYield": 0.0,
                    "model": "american",
                    "legs": [
                        {"contractType": "call", "strike": 505.0, "quantity": 1, "iv": 0.25, "timeToExpiry": 3.0 / 365.0, "entryPrice": 2.40},
                    ],
                },
            },
        },
    ]
    tpsl_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_regime_tp_sl(c["input"])}
        for c in tpsl_cases
    ]

    # 4. Portfolio Stress Matrix + SPY Hedge + Theta Harvest vectors
    stress_full_input = {
        "spySpotShocksPct": [-0.05, -0.03, 0.0, 0.03, 0.05],
        "ivShocksPts": [-5.0, 0.0, 5.0, 10.0],
        "mutedPositionIds": ["muted_pos"],
        "account": {
            "cashBalanceMicros": "6500000000",
            "maintenanceMarginReqMicros": "7500000000",
            "allowLeaps": False,
        },
        "positions": [
            {
                "id": "spy_shares",
                "symbol": "SPY",
                "underlying": "SPY",
                "assetClass": "US_EQUITY",
                "signedQty": 10,
                "multiplier": 1,
                "spot": 600.0,
                "betaToSpy": 1.0,
            },
            {
                "id": "nvda_short_put",
                "symbol": "NVDA261225P00130000",
                "underlying": "NVDA",
                "assetClass": "US_OPTION",
                "signedQty": -2,
                "multiplier": 100,
                "spot": 135.0,
                "betaToSpy": 1.75,
                "strike": 130.0,
                "timeToExpiryYears": 14.0 / 365.0,
                "rate": 0.045,
                "dividendYield": 0.0,
                "iv": 0.42,
                "optionType": "put",
                "exerciseStyle": "AMERICAN",
            },
            {
                "id": "nvda_long_put",
                "symbol": "NVDA261225P00125000",
                "underlying": "NVDA",
                "assetClass": "US_OPTION",
                "signedQty": 2,
                "multiplier": 100,
                "spot": 135.0,
                "betaToSpy": 1.75,
                "strike": 125.0,
                "timeToExpiryYears": 14.0 / 365.0,
                "rate": 0.045,
                "dividendYield": 0.0,
                "iv": 0.44,
                "optionType": "put",
                "exerciseStyle": "AMERICAN",
            },
            {
                "id": "muted_pos",
                "symbol": "TSLA261225C00400000",
                "underlying": "TSLA",
                "assetClass": "US_OPTION",
                "signedQty": 5,
                "multiplier": 100,
                "spot": 390.0,
                "betaToSpy": None,
                "strike": 400.0,
                "timeToExpiryYears": 14.0 / 365.0,
                "rate": 0.045,
                "dividendYield": 0.0,
                "iv": 0.55,
                "optionType": "call",
                "exerciseStyle": "AMERICAN",
            },
        ],
    }

    stress_missing_beta_input = {
        "spySpotShocksPct": [-0.03, 0.0, 0.03],
        "ivShocksPts": [0.0, 5.0],
        "mutedPositionIds": [],
        "account": {
            "cashBalanceMicros": "10000000000",
            "maintenanceMarginReqMicros": "1000000000",
            "allowLeaps": False,
        },
        "positions": [
            {
                "id": "spy_put",
                "symbol": "SPY261225P00590000",
                "underlying": "SPY",
                "assetClass": "US_OPTION",
                "signedQty": 1,
                "multiplier": 100,
                "spot": 600.0,
                "betaToSpy": None,
                "strike": 590.0,
                "timeToExpiryYears": 10.0 / 365.0,
                "rate": 0.045,
                "dividendYield": 0.012,
                "iv": 0.16,
                "optionType": "put",
                "exerciseStyle": "EUROPEAN",
            },
            {
                "id": "iren_call_no_beta",
                "symbol": "IREN261225C00015000",
                "underlying": "IREN",
                "assetClass": "US_OPTION",
                "signedQty": 2,
                "multiplier": 100,
                "spot": 14.5,
                "betaToSpy": None,
                "strike": 15.0,
                "timeToExpiryYears": 10.0 / 365.0,
                "rate": 0.045,
                "dividendYield": 0.0,
                "iv": 0.85,
                "optionType": "call",
                "exerciseStyle": "AMERICAN",
            },
        ],
    }

    stress_vectors = [
        {"id": "complete_coverage_with_muted_and_finra4210_deficit", "input": stress_full_input, "expected": oracle_portfolio_stress_matrix(stress_full_input)},
        {"id": "partial_coverage_missing_beta_honest_nan", "input": stress_missing_beta_input, "expected": oracle_portfolio_stress_matrix(stress_missing_beta_input)},
    ]

    hedge_cases = [
        {"id": "long_beta_hedged_by_bear_put_vertical", "input": {"spyBetaWeightedDelta": 62.4, "hedgeSpreadDeltaSharesPerLot": -18.5, "maxHedgeLots": 20}},
        {"id": "wrong_sign_hedge_returns_zero", "input": {"spyBetaWeightedDelta": 45.0, "hedgeSpreadDeltaSharesPerLot": 15.0, "maxHedgeLots": 20}},
        {"id": "already_neutral_within_half_lot", "input": {"spyBetaWeightedDelta": 4.0, "hedgeSpreadDeltaSharesPerLot": -20.0, "maxHedgeLots": 20}},
    ]
    hedge_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_spy_beta_hedge(c["input"])}
        for c in hedge_cases
    ]

    harvest_input = [
        {
            "strategyId": "ic_75pct_harvest",
            "entryCreditPerUnitMicros": "1600000",
            "currentCloseDebitPerUnitMicros": "350000",
            "widthPerUnitMicros": "5000000",
            "openQty": 2,
            "multiplier": 100,
            "entryDteDays": 21,
            "remainingDteDays": 9,
            "netThetaDailyUsd": 14.5,
            "estimatedExitFeesMicros": "4160000",
        },
        {
            "strategyId": "bp_ahead_of_schedule",
            "entryCreditPerUnitMicros": "1500000",
            "currentCloseDebitPerUnitMicros": "650000",
            "widthPerUnitMicros": "10000000",
            "openQty": 2,
            "multiplier": 100,
            "entryDteDays": 30,
            "remainingDteDays": 24,
            "netThetaDailyUsd": 11.0,
            "estimatedExitFeesMicros": "2080000",
        },
        {
            "strategyId": "fresh_carry_hold",
            "entryCreditPerUnitMicros": "1800000",
            "currentCloseDebitPerUnitMicros": "1550000",
            "widthPerUnitMicros": "5000000",
            "openQty": 2,
            "multiplier": 100,
            "entryDteDays": 14,
            "remainingDteDays": 12,
            "netThetaDailyUsd": 26.0,
            "estimatedExitFeesMicros": "4160000",
        },
    ]

    convert_cases = [
        {"id": "credit_by_close_net_debit", "input": {"mode": "BY_CLOSE_NET_DEBIT", "openNetDebitMicros": "-1800000", "qty": 2, "multiplier": 100, "comboTickMicros": "10000", "roundTripFeesMicros": "8320000", "valueMicros": "810000"}},
        {"id": "credit_by_target_net_pnl_usd", "input": {"mode": "BY_TARGET_NET_PNL_USD", "openNetDebitMicros": "-1800000", "qty": 2, "multiplier": 100, "comboTickMicros": "10000", "roundTripFeesMicros": "8320000", "valueMicros": "180000000"}},
        {"id": "debit_by_capture_or_roi_pct", "input": {"mode": "BY_CAPTURE_OR_ROI_PCT", "openNetDebitMicros": "1900000", "qty": 2, "multiplier": 100, "comboTickMicros": "10000", "roundTripFeesMicros": "5360000", "pctValue": 80.0}},
    ]
    convert_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_convert_tp_sl_target(c["input"])}
        for c in convert_cases
    ]

    roll_transition_cases = [
        {
            "id": "atomic_4leg_vertical_roll_out",
            "input": {
                "strategyId": "nvda-bp-1",
                "openQty": 2,
                "multiplier": 100,
                "tradeDate": "2026-12-11",
                "buyingPowerMicros": "2000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "currentLegs": [
                    {"symbol": "NVDA261218P00114000", "side": "sell", "ratioQty": 1, "bid": 1.20, "ask": 1.26, "bidSize": 25, "askSize": 25},
                    {"symbol": "NVDA261218P00110000", "side": "buy", "ratioQty": 1, "bid": 0.44, "ask": 0.48, "bidSize": 30, "askSize": 30},
                ],
                "targetOpenLegs": [
                    {"symbol": "NVDA270115P00114000", "side": "sell", "ratioQty": 1, "bid": 2.34, "ask": 2.40, "bidSize": 20, "askSize": 20},
                    {"symbol": "NVDA270115P00110000", "side": "buy", "ratioQty": 1, "bid": 1.18, "ask": 1.24, "bidSize": 20, "askSize": 20},
                ],
            },
        },
        {
            "id": "atomic_4leg_condor_untested_wing_roll",
            "input": {
                "strategyId": "gld-ic-1",
                "openQty": 2,
                "multiplier": 100,
                "tradeDate": "2026-12-11",
                "buyingPowerMicros": "2000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "currentLegs": [
                    {"symbol": "GLD261218P00185000", "side": "buy", "ratioQty": 1, "bid": 0.18, "ask": 0.22, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218P00190000", "side": "sell", "ratioQty": 1, "bid": 0.44, "ask": 0.48, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00205000", "side": "sell", "ratioQty": 1, "bid": 1.40, "ask": 1.46, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00210000", "side": "buy", "ratioQty": 1, "bid": 0.50, "ask": 0.56, "bidSize": 30, "askSize": 30},
                ],
                "targetOpenLegs": [
                    {"symbol": "GLD261218P00188000", "side": "buy", "ratioQty": 1, "bid": 0.34, "ask": 0.38, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218P00193000", "side": "sell", "ratioQty": 1, "bid": 0.94, "ask": 0.98, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00205000", "side": "sell", "ratioQty": 1, "bid": 1.40, "ask": 1.46, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00210000", "side": "buy", "ratioQty": 1, "bid": 0.50, "ask": 0.56, "bidSize": 30, "askSize": 30},
                ],
            },
        },
        {
            "id": "eight_leg_condor_full_roll_split_wing_pair",
            "input": {
                "strategyId": "gld-ic-1",
                "openQty": 2,
                "multiplier": 100,
                "tradeDate": "2026-12-11",
                "buyingPowerMicros": "2000000000",
                "equityMicros": "10000000000",
                "maxRiskPerTradePct": "15",
                "currentLegs": [
                    {"symbol": "GLD261218P00185000", "side": "buy", "ratioQty": 1, "bid": 0.20, "ask": 0.24, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218P00190000", "side": "sell", "ratioQty": 1, "bid": 0.58, "ask": 0.62, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00205000", "side": "sell", "ratioQty": 1, "bid": 0.64, "ask": 0.68, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD261218C00210000", "side": "buy", "ratioQty": 1, "bid": 0.22, "ask": 0.26, "bidSize": 30, "askSize": 30},
                ],
                "targetOpenLegs": [
                    {"symbol": "GLD270115P00185000", "side": "buy", "ratioQty": 1, "bid": 0.62, "ask": 0.66, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD270115P00190000", "side": "sell", "ratioQty": 1, "bid": 1.38, "ask": 1.44, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD270115C00205000", "side": "sell", "ratioQty": 1, "bid": 1.42, "ask": 1.48, "bidSize": 30, "askSize": 30},
                    {"symbol": "GLD270115C00210000", "side": "buy", "ratioQty": 1, "bid": 0.68, "ask": 0.72, "bidSize": 30, "askSize": 30},
                ],
            },
        },
    ]
    roll_transition_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_roll_transition(c["input"])}
        for c in roll_transition_cases
    ]

    viable_cases = [
        {
            "id": "rich_vrp_iron_condor_scales_to_2_lots_for_ibkr_fee_efficiency",
            "input": {
                "netEdgeKind": "IRON_CONDOR",
                "spot": 600.0,
                "tradeDate": "2026-12-11",
                "h5DailyVariance": (0.12 ** 2) / 252.0,
                "v22Regime": "ELEVATED_VRP",
                "nlvUsd": 10000.0,
                "availableFundsUsd": 8500.0,
                "maxRiskPctOfNlv": 0.15,
                "legs": [
                    {"symbol": "SPY261218P00580000", "contractType": "P", "side": "buy", "ratioQty": 1, "strike": 580.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.34, "ask": 0.36, "bidSize": 40, "askSize": 40, "iv": 0.19, "tradeCount60s": 12},
                    {"symbol": "SPY261218P00585000", "contractType": "P", "side": "sell", "ratioQty": 1, "strike": 585.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.66, "ask": 0.68, "bidSize": 40, "askSize": 40, "iv": 0.18, "tradeCount60s": 15},
                    {"symbol": "SPY261218C00615000", "contractType": "C", "side": "sell", "ratioQty": 1, "strike": 615.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.62, "ask": 0.64, "bidSize": 40, "askSize": 40, "iv": 0.17, "tradeCount60s": 14},
                    {"symbol": "SPY261218C00620000", "contractType": "C", "side": "buy", "ratioQty": 1, "strike": 620.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.30, "ask": 0.32, "bidSize": 40, "askSize": 40, "iv": 0.165, "tradeCount60s": 11},
                ],
            },
        },
        {
            "id": "calendar_debit_honest_nan_physical_ev",
            "input": {
                "netEdgeKind": "CALENDAR_DEBIT",
                "spot": 600.0,
                "tradeDate": "2026-12-11",
                "h5DailyVariance": (0.13 ** 2) / 252.0,
                "v22Regime": "NEUTRAL_VRP",
                "nlvUsd": 10000.0,
                "availableFundsUsd": 8500.0,
                "maxRiskPctOfNlv": 0.15,
                "legs": [
                    {"symbol": "SPY261218C00600000", "contractType": "C", "side": "sell", "ratioQty": 1, "strike": 600.0, "expiration": "2026-12-18", "dte": 7, "bid": 3.40, "ask": 3.46, "bidSize": 50, "askSize": 50, "iv": 0.15, "tradeCount60s": 25},
                    {"symbol": "SPY270115C00600000", "contractType": "C", "side": "buy", "ratioQty": 1, "strike": 600.0, "expiration": "2027-01-15", "dte": 35, "bid": 7.10, "ask": 7.20, "bidSize": 50, "askSize": 50, "iv": 0.165, "tradeCount60s": 20},
                ],
            },
        },
        {
            "id": "reject_locked_quote_leg",
            "input": {
                "netEdgeKind": "VERTICAL_CREDIT",
                "spot": 600.0,
                "tradeDate": "2026-12-11",
                "h5DailyVariance": (0.13 ** 2) / 252.0,
                "v22Regime": "ELEVATED_VRP",
                "nlvUsd": 10000.0,
                "availableFundsUsd": 8500.0,
                "maxRiskPctOfNlv": 0.15,
                "legs": [
                    {"symbol": "SPY261218P00590000", "contractType": "P", "side": "sell", "ratioQty": 1, "strike": 590.0, "expiration": "2026-12-18", "dte": 7, "bid": 1.20, "ask": 1.20, "bidSize": 20, "askSize": 20, "quoteQuality": "LOCKED_QUOTE"},
                    {"symbol": "SPY261218P00585000", "contractType": "P", "side": "buy", "ratioQty": 1, "strike": 585.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.60, "ask": 0.64, "bidSize": 20, "askSize": 20},
                ],
            },
        },
        {
            "id": "reject_wide_relative_spread_above_25pct",
            "input": {
                "netEdgeKind": "VERTICAL_CREDIT",
                "spot": 600.0,
                "tradeDate": "2026-12-11",
                "h5DailyVariance": (0.13 ** 2) / 252.0,
                "v22Regime": "ELEVATED_VRP",
                "nlvUsd": 10000.0,
                "availableFundsUsd": 8500.0,
                "maxRiskPctOfNlv": 0.15,
                "legs": [
                    {"symbol": "SPY261218P00590000", "contractType": "P", "side": "sell", "ratioQty": 1, "strike": 590.0, "expiration": "2026-12-18", "dte": 7, "bid": 1.00, "ask": 1.30, "bidSize": 20, "askSize": 20},
                    {"symbol": "SPY261218P00585000", "contractType": "P", "side": "buy", "ratioQty": 1, "strike": 585.0, "expiration": "2026-12-18", "dte": 7, "bid": 0.40, "ask": 0.60, "bidSize": 20, "askSize": 20},
                ],
            },
        },
    ]
    viable_vectors = [
        {"id": c["id"], "input": c["input"], "expected": oracle_viable_candidate(c["input"])}
        for c in viable_cases
    ]

    return {
        "schemaVersion": "exec_v3_workstation_v1",
        "reduceComboQty": reduce_vectors,
        "riskGateRoll": roll_vectors,
        "regimeTpSl": tpsl_vectors,
        "convertTpSl": convert_vectors,
        "rollTransitions": roll_transition_vectors,
        "viableCandidates": viable_vectors,
        "portfolioStress": stress_vectors,
        "spyBetaHedge": hedge_vectors,
        "thetaHarvest": {
            "input": harvest_input,
            "expected": oracle_theta_harvest(harvest_input),
        },
    }


def render_fixture(payload: dict[str, Any]) -> bytes:
    return (json.dumps(payload, sort_keys=True, indent=2, allow_nan=False) + "\n").encode("utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    payload = build_vectors()
    rendered = render_fixture(payload)
    digest = hashlib.sha256(rendered).hexdigest()

    if args.check:
        if not FIXTURE_PATH.is_file() or FIXTURE_PATH.read_bytes() != rendered or b"\r" in rendered:
            parser.exit(1, "Fixture differs from canonical LF reference.\n")
        print(f"Verified {FIXTURE_PATH.name} (sha256={digest}, byte-exact LF)")
    else:
        FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE_PATH.write_bytes(rendered)
        print(f"Generated {FIXTURE_PATH.name} (sha256={digest}, {len(rendered)} bytes)")


if __name__ == "__main__":
    main()
