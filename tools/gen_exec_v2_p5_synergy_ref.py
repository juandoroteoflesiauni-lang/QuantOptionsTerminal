#!/usr/bin/env python3
"""
Independent stdlib Python reference oracle for EXEC-V2-P5:
  - Physical Net-EV & PoP evaluator (v2-2 physical measure ln(S_T/S_0) ~ N(-0.5*sigma_P^2, sigma_P^2)
    vs market Q, IBKR Pro Tiered fees + fee holidays, COB p_fill >= 0.75 entry slippage)
  - US Opportunity Radar 44-symbol playbook classification, quarantine & USD 10k account fit

Generates deterministic, pure-LF JSON at fixtures/exec_v2_p5_synergy_reference.json.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "fixtures" / "exec_v2_p5_synergy_reference.json"

MICROS_PER_DOLLAR = 1_000_000
DEFAULT_OPRA_TICK = 10_000
TRADING_DAYS_PER_YEAR = 252
CALENDAR_DAYS_PER_YEAR = 365
BGK_BETA1 = 0.5825971579390107
COB_LATENCY_DELTA_0 = 0.04
COB_LOGISTIC_K = 10.0
LAMBDA_LEGS = {1: 0.0, 2: 0.03, 3: 0.09, 4: 0.15}
ONE_DOLLAR_ETFS = {"SPY", "QQQ", "IWM", "DIA", "XLF", "XLK"}


def norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


def bsm_zero_rate_price(spot: float, strike: float, vol_sqrt_t: float, opt_type: str) -> float:
    d1 = (math.log(spot / strike) + 0.5 * vol_sqrt_t * vol_sqrt_t) / vol_sqrt_t
    d2 = d1 - vol_sqrt_t
    if opt_type == "C":
        return max(0.0, spot * norm_cdf(d1) - strike * norm_cdf(d2))
    return max(0.0, strike * norm_cdf(-d2) - spot * norm_cdf(-d1))


def prob_above(spot: float, barrier: float, drift_term: float, sigma_sqrt_t: float) -> float:
    if barrier <= 0.0:
        return 1.0
    d2 = (math.log(spot / barrier) + drift_term - 0.5 * sigma_sqrt_t * sigma_sqrt_t) / sigma_sqrt_t
    return norm_cdf(d2)


def prob_below(spot: float, barrier: float, drift_term: float, sigma_sqrt_t: float) -> float:
    if barrier <= 0.0:
        return 0.0
    d2 = (math.log(spot / barrier) + drift_term - 0.5 * sigma_sqrt_t * sigma_sqrt_t) / sigma_sqrt_t
    return norm_cdf(-d2)


def bgk_eod_touch(spot: float, barrier: float, horizon_sigma: float, steps: int) -> float | None:
    if spot <= 0.0 or barrier <= 0.0 or horizon_sigma <= 0.0 or steps < 1 or barrier == spot:
        return None
    dist = abs(math.log(barrier / spot))
    x = dist / horizon_sigma + BGK_BETA1 / math.sqrt(steps)
    return math.erfc(x / math.sqrt(2.0))


def fee_schedule_for_date(trade_date: str) -> dict[str, int]:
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


def compute_option_leg_fee(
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


def project_legs_intra_nbbo(legs_nbbo: list[dict[str, Any]], target_exec: int, combo_tick: int) -> list[int]:
    n = len(legs_nbbo)
    p_pass = sum((1 if l["side"] == "buy" else -1) * l["ratioQty"] * (l["bid_m"] if l["side"] == "buy" else l["ask_m"]) for l in legs_nbbo)
    p_nat = sum((1 if l["side"] == "buy" else -1) * l["ratioQty"] * (l["ask_m"] if l["side"] == "buy" else l["bid_m"]) for l in legs_nbbo)
    w_combo = p_nat - p_pass
    alpha_fill = max(0.0, min(1.0, (target_exec - p_pass) / w_combo)) if w_combo > 0 else 1.0
    ticks = [l.get("minTickMicros", DEFAULT_OPRA_TICK) for l in legs_nbbo]
    eff_ticks = [combo_tick if (n >= 2 and combo_tick == DEFAULT_OPRA_TICK and DEFAULT_OPRA_TICK % t == 0) else t for t in ticks]
    prices: list[int] = []
    for i, l in enumerate(legs_nbbo):
        t = eff_ticks[i]
        if l["side"] == "buy":
            raw = l["bid_m"] + alpha_fill * (l["ask_m"] - l["bid_m"])
        else:
            raw = l["ask_m"] - alpha_fill * (l["ask_m"] - l["bid_m"])
        rounded = int(math.floor(raw / t + 0.5)) * t
        prices.append(max(l["bid_m"], min(l["ask_m"], rounded)))

    def net_val() -> int:
        return sum((1 if l["side"] == "buy" else -1) * l["ratioQty"] * prices[i] for i, l in enumerate(legs_nbbo))

    residual = target_exec - net_val()
    signed_steps = [(1 if l["side"] == "buy" else -1) * l["ratioQty"] * eff_ticks[i] for i, l in enumerate(legs_nbbo)]
    guard = 0
    while residual != 0 and guard < 64:
        guard += 1
        moved = False
        abs_now = abs(residual)
        for i, l in enumerate(legs_nbbo):
            s_step = signed_steps[i]
            t = eff_ticks[i]
            if s_step == 0:
                continue
            sign_dir = (1 if s_step > 0 else -1) if residual > 0 else (-1 if s_step > 0 else 1)
            cand = prices[i] + sign_dir * t
            if cand < l["bid_m"] or cand > l["ask_m"]:
                continue
            next_res = residual - sign_dir * s_step
            if abs(next_res) < abs_now:
                prices[i] = cand
                residual = next_res
                moved = True
                if residual == 0:
                    break
        if not moved:
            break
    if residual == 0:
        return prices
    # fallback to rounded mid
    return [((l["bid_m"] + l["ask_m"]) // 2 // eff_ticks[i]) * eff_ticks[i] for i, l in enumerate(legs_nbbo)]


def oracle_eval_net_edge(case: dict[str, Any]) -> dict[str, Any]:
    legs = case["legs"]
    n = len(legs)
    spot = float(case["spot"])
    qty = int(case.get("qty", 1))
    mult = int(case.get("multiplier", 100))
    trade_date = case["tradeDate"]
    exch_prof = case.get("exchangeProfile", "PRO_RATA_NEUTRAL")
    rate = float(case.get("rate", 0.0))
    div_yield = float(case.get("dividendYield", 0.0))
    combo_tick = DEFAULT_OPRA_TICK if n >= 2 else int(legs[0].get("minTickMicros", DEFAULT_OPRA_TICK))

    nbbo_legs = []
    min_dte = min(l["dte"] for l in legs)
    nu60_vals = [l.get("tradeCount60s") for l in legs]
    has_all_nu60 = all(v is not None and isinstance(v, int) and v >= 0 for v in nu60_vals)
    cob_assumed = "LIVE_WS_NU60" if has_all_nu60 else "CONSERVATIVE_ZERO_NU60"
    nu60 = min(nu60_vals) if has_all_nu60 else 0

    cap_candidates = []
    has_missing_l1_size = False
    has_explicit_zero_size = False
    min_explicit_cap = None
    p_nat = 0
    p_pass = 0
    sum_2mid = 0
    for l in legs:
        bm = round(l["bid"] * MICROS_PER_DOLLAR)
        am = round(l["ask"] * MICROS_PER_DOLLAR)
        qual = l.get("quoteQuality") or ("ONE_SIDED_ZERO_BID" if bm == 0 and am > 0 else "VALID_TWO_SIDED")
        r = int(l["ratioQty"])
        if l["side"] == "buy":
            p_nat += r * am
            p_pass += r * bm
            raw_exec_sz = l["askSize"]
        else:
            p_nat -= r * bm
            p_pass -= r * am
            raw_exec_sz = l["bidSize"]
        exec_sz = raw_exec_sz if raw_exec_sz is not None else 0
        sum_2mid += r * (bm + am)
        if not (n >= 2 and l["side"] == "sell" and qual == "ONE_SIDED_ZERO_BID"):
            cap_candidates.append(exec_sz // r)
            if raw_exec_sz is None:
                has_missing_l1_size = True
            else:
                leg_cap = exec_sz // r
                if raw_exec_sz == 0 or leg_cap <= 0:
                    has_explicit_zero_size = True
                else:
                    min_explicit_cap = leg_cap if min_explicit_cap is None else min(min_explicit_cap, leg_cap)
        nbbo_legs.append({**l, "bid_m": bm, "ask_m": am, "quoteQuality": qual})

    w_combo = p_nat - p_pass
    # Round p_pass + p_nat over 2 with NEAREST_HALF_EVEN for pair sum divided by 2:
    s_nat_pass = p_nat + p_pass
    # roundToTickMicros(x, 2, 'NEAREST_HALF_EVEN') / 2 in TS:
    rem = abs(s_nat_pass) % 2
    q_half = abs(s_nat_pass) // 2
    if rem == 1 and q_half % 2 == 1:
        q_half += 1
    p_mid = -q_half if s_nat_pass < 0 else q_half
    mid_denom = max(50_000.0, 0.5 * float(sum_2mid))
    w_rel = float(w_combo) / mid_denom
    q_avail = min(cap_candidates) if cap_candidates else 0
    if not has_explicit_zero_size and has_missing_l1_size:
        effective_q_avail = qty if min_explicit_cap is None else min(qty, min_explicit_cap)
    else:
        effective_q_avail = q_avail

    target_exec = p_nat
    if w_combo > 0 and effective_q_avail > 0:
        raw_x0 = (
            0.5
            + LAMBDA_LEGS[n]
            + min(0.18, 0.45 * w_rel)
            - 0.05 * min(1.0, math.log(1.0 + nu60) / math.log(21.0))
            + 0.08 * max(0.0, qty / effective_q_avail - 0.5)
        )
        x0 = max(0.45, min(0.88, raw_x0))
        alpha_target = min(1.0 + COB_LATENCY_DELTA_0, x0 + COB_LATENCY_DELTA_0 + math.log(3.0) / COB_LOGISTIC_K)
        raw_target = float(p_pass) + alpha_target * float(w_combo)
        ceiled = int(math.ceil(raw_target / float(combo_tick))) * combo_tick
        target_exec = min(p_nat, ceiled)

    slip_per_share = max(0, target_exec - p_mid)
    expected_slippage = slip_per_share * mult * qty

    leg_fee_prices = project_legs_intra_nbbo(nbbo_legs, target_exec, combo_tick)
    entry_fees = sum(
        compute_option_leg_fee(
            l["side"], qty * l["ratioQty"], mult, leg_fee_prices[i], trade_date, exch_prof, bool(l.get("isIndex", False))
        )
        for i, l in enumerate(legs)
    )
    exit_fees = sum(
        compute_option_leg_fee(
            "sell" if l["side"] == "buy" else "buy",
            qty * l["ratioQty"],
            mult,
            leg_fee_prices[i],
            trade_date,
            exch_prof,
            bool(l.get("isIndex", False)),
        )
        for i, l in enumerate(legs)
    )
    rt_fees = entry_fees + exit_fees
    rt1 = sum(
        compute_option_leg_fee(l["side"], l["ratioQty"], mult, leg_fee_prices[i], trade_date, exch_prof, bool(l.get("isIndex", False)))
        + compute_option_leg_fee("sell" if l["side"] == "buy" else "buy", l["ratioQty"], mult, leg_fee_prices[i], trade_date, exch_prof, bool(l.get("isIndex", False)))
        for i, l in enumerate(legs)
    )
    rt2 = sum(
        compute_option_leg_fee(l["side"], 2 * l["ratioQty"], mult, leg_fee_prices[i], trade_date, exch_prof, bool(l.get("isIndex", False)))
        + compute_option_leg_fee("sell" if l["side"] == "buy" else "buy", 2 * l["ratioQty"], mult, leg_fee_prices[i], trade_date, exch_prof, bool(l.get("isIndex", False)))
        for i, l in enumerate(legs)
    )

    ref_net = int(case["limitNetDebitMicros"]) if case.get("limitNetDebitMicros") is not None else p_mid
    kind = case["strategyKind"]
    if kind in ("LONG_SINGLE", "VERTICAL_DEBIT", "CALENDAR_DEBIT"):
        max_risk_lot = max(0, ref_net) * mult
    elif kind == "VERTICAL_CREDIT":
        s_leg = next(l for l in legs if l["side"] == "sell")
        b_leg = next(l for l in legs if l["side"] == "buy")
        w_m = round(abs(s_leg["strike"] - b_leg["strike"]) * s_leg["ratioQty"] * MICROS_PER_DOLLAR)
        max_risk_lot = max(0, w_m + ref_net) * mult
    else:  # IRON_CONDOR
        lp = next(l for l in legs if l["contractType"] == "P" and l["side"] == "buy")
        sp = next(l for l in legs if l["contractType"] == "P" and l["side"] == "sell")
        sc = next(l for l in legs if l["contractType"] == "C" and l["side"] == "sell")
        lc = next(l for l in legs if l["contractType"] == "C" and l["side"] == "buy")
        w_m = max(
            round((sp["strike"] - lp["strike"]) * sp["ratioQty"] * MICROS_PER_DOLLAR),
            round((lc["strike"] - sc["strike"]) * sc["ratioQty"] * MICROS_PER_DOLLAR),
        )
        max_risk_lot = max(0, w_m + ref_net) * mult

    max_risk_budget = round(float(case.get("accountBudgetUsd", 10_000.0)) * float(case.get("maxRiskPctOfAccount", 0.15)) * MICROS_PER_DOLLAR)
    fee_drag = (float(rt1) / float(-ref_net * mult)) * 100.0 if ref_net < 0 else None
    fee_drag_2 = (float(rt2) / float(-ref_net * mult * 2)) * 100.0 if ref_net < 0 else None
    fits_budget = max_risk_lot <= max_risk_budget
    if not fits_budget:
        rec_lots = 0
    elif fee_drag is not None and fee_drag > 12.0 and max_risk_lot * 2 <= max_risk_budget:
        rec_lots = 2
    else:
        rec_lots = 1

    v22 = case.get("v22")
    horizon_match = "UNAVAILABLE"
    sigma_p: float | None = None
    bgk_touch: float | None = None
    v22_regime = "UNAVAILABLE"
    if v22:
        h2_stale = bool(v22.get("h2StalenessFlag", False))
        h5_stale = bool(v22.get("h5StalenessFlag", False))
        h2_var = v22.get("h2DailyVariance")
        h5_var = v22.get("h5DailyVariance")
        if h5_var is None and v22.get("annualizedVol5d") is not None:
            h5_var = (v22["annualizedVol5d"] ** 2) / TRADING_DAYS_PER_YEAR
        est_sessions = max(1, int(math.floor((min_dte * TRADING_DAYS_PER_YEAR) / float(CALENDAR_DAYS_PER_YEAR) + 0.5)))
        v22_regime = v22.get("regimeLabel") or "UNAVAILABLE"
        if est_sessions == 2 and not h2_stale and h2_var is not None and h2_var > 0:
            horizon_match = "EXACT_2D"
            sigma_p = math.sqrt(h2_var * TRADING_DAYS_PER_YEAR * (min_dte / CALENDAR_DAYS_PER_YEAR))
            sigma_2d = math.sqrt(2.0 * h2_var)
            bgk_touch = bgk_eod_touch(spot, spot * math.exp(sigma_2d), sigma_2d, 2)
        elif not h5_stale and h5_var is not None and h5_var > 0:
            sigma_5d = math.sqrt(5.0 * h5_var)
            bgk_touch = bgk_eod_touch(spot, spot * math.exp(sigma_5d), sigma_5d, 5)
            horizon_match = "EXACT_5D" if est_sessions == 5 else "TIME_SCALED_FROM_5D"
            sigma_p = math.sqrt(h5_var * TRADING_DAYS_PER_YEAR * (min_dte / CALENDAR_DAYS_PER_YEAR))
        if horizon_match == "UNAVAILABLE":
            v22_regime = "UNAVAILABLE"

    if kind == "CALENDAR_DEBIT":
        return {
            "id": case["id"],
            "horizonMatch": horizon_match,
            "cobActivityAssumed": cob_assumed,
            "v22Regime": v22_regime,
            "sigmaP": sigma_p,
            "bgkZeroEodTouch": bgk_touch,
            "popPhysicalP": None,
            "popRiskNeutralQ": None,
            "edgePopDiff": None,
            "pPassMicros": p_pass,
            "pMidMicros": p_mid,
            "pNatMicros": p_nat,
            "targetExecPriceMicros": target_exec,
            "entryFeesMicros": entry_fees,
            "exitFeesMicros": exit_fees,
            "roundTripFeesMicros": rt_fees,
            "expectedSlippageMicros": expected_slippage,
            "evGrossPhysicalMicros": None,
            "evNetPhysicalMicros": None,
            "maxRiskPerLotMicros": max_risk_lot,
            "feeDragPctOfCredit": fee_drag,
            "feeDragPctOfCredit2Lots": fee_drag_2,
            "recommendedMinLotsForFeeEfficiency": rec_lots,
            "fitsAccountBudget": fits_budget,
        }

    def calc_pop(drift_term: float, sigma_fn: Any) -> float | None:
        ref_sh = ref_net / float(MICROS_PER_DOLLAR)
        if kind == "LONG_SINGLE":
            l0 = legs[0]
            s = sigma_fn(l0)
            if s is None or s <= 0:
                return None
            deb = ref_sh / l0["ratioQty"]
            if l0["contractType"] == "C":
                return prob_above(spot, l0["strike"] + deb, drift_term, s)
            be = l0["strike"] - deb
            return 0.0 if be <= 0 else prob_below(spot, be, drift_term, s)
        if kind == "VERTICAL_CREDIT":
            s_leg = next(l for l in legs if l["side"] == "sell")
            b_leg = next(l for l in legs if l["side"] == "buy")
            s = sigma_fn(s_leg)
            if s is None or s <= 0:
                return None
            cr = -ref_sh / s_leg["ratioQty"]
            w = abs(s_leg["strike"] - b_leg["strike"])
            if cr <= 0:
                return 0.0
            if cr >= w:
                return 1.0
            if s_leg["contractType"] == "P":
                return prob_above(spot, s_leg["strike"] - cr, drift_term, s)
            return prob_below(spot, s_leg["strike"] + cr, drift_term, s)
        if kind == "VERTICAL_DEBIT":
            b_leg = next(l for l in legs if l["side"] == "buy")
            s_leg = next(l for l in legs if l["side"] == "sell")
            s = sigma_fn(b_leg)
            if s is None or s <= 0:
                return None
            deb = ref_sh / b_leg["ratioQty"]
            w = abs(s_leg["strike"] - b_leg["strike"])
            if deb <= 0:
                return 1.0
            if deb >= w:
                return 0.0
            if b_leg["contractType"] == "C":
                return prob_above(spot, b_leg["strike"] + deb, drift_term, s)
            return prob_below(spot, b_leg["strike"] - deb, drift_term, s)
        if kind == "IRON_CONDOR":
            lp = next(l for l in legs if l["contractType"] == "P" and l["side"] == "buy")
            sp = next(l for l in legs if l["contractType"] == "P" and l["side"] == "sell")
            sc = next(l for l in legs if l["contractType"] == "C" and l["side"] == "sell")
            lc = next(l for l in legs if l["contractType"] == "C" and l["side"] == "buy")
            sp_iv = sigma_fn(sp)
            sc_iv = sigma_fn(sc)
            if sp_iv is None or sc_iv is None or sp_iv <= 0 or sc_iv <= 0:
                return None
            cr = -ref_sh / sp["ratioQty"]
            if cr <= 0:
                return 0.0
            b_low = sp["strike"] - cr
            b_high = sc["strike"] + cr
            if b_low >= b_high:
                return 0.0
            p_low = 0.0 if (cr >= (sp["strike"] - lp["strike"]) or b_low <= 0) else prob_below(spot, b_low, drift_term, sp_iv)
            p_high = 1.0 if cr >= (lc["strike"] - sc["strike"]) else prob_below(spot, b_high, drift_term, sc_iv)
            return max(0.0, min(1.0, p_high - p_low))
        return None

    pop_p = None
    ev_gross = None
    ev_net = None
    if sigma_p is not None and horizon_match != "UNAVAILABLE":
        pop_p = calc_pop(0.0, lambda _l: sigma_p)
        exp_term_usd = sum(
            (1 if l["side"] == "buy" else -1) * l["ratioQty"] * bsm_zero_rate_price(spot, float(l["strike"]), sigma_p, l["contractType"])
            for l in legs
        )
        exp_term_micros = round(exp_term_usd * mult * MICROS_PER_DOLLAR) * qty
        ev_gross = exp_term_micros - p_mid * mult * qty
        ev_net = ev_gross - expected_slippage - rt_fees

    mkt_iv_atm = case.get("marketIvAtm")
    q_drift = (rate - div_yield) * (min_dte / float(CALENDAR_DAYS_PER_YEAR))

    def sigma_q_fn(l: dict[str, Any]) -> float | None:
        iv = l.get("iv") if (l.get("iv") is not None and l["iv"] > 0) else mkt_iv_atm
        if iv is None or iv <= 0:
            return None
        return float(iv) * math.sqrt(float(l["dte"]) / float(CALENDAR_DAYS_PER_YEAR))

    pop_q = calc_pop(q_drift, sigma_q_fn)
    edge_diff = (pop_p - pop_q) if (pop_p is not None and pop_q is not None) else None

    return {
        "id": case["id"],
        "horizonMatch": horizon_match,
        "cobActivityAssumed": cob_assumed,
        "v22Regime": v22_regime,
        "sigmaP": sigma_p,
        "bgkZeroEodTouch": bgk_touch,
        "popPhysicalP": pop_p,
        "popRiskNeutralQ": pop_q,
        "edgePopDiff": edge_diff,
        "pPassMicros": p_pass,
        "pMidMicros": p_mid,
        "pNatMicros": p_nat,
        "targetExecPriceMicros": target_exec,
        "entryFeesMicros": entry_fees,
        "exitFeesMicros": exit_fees,
        "roundTripFeesMicros": rt_fees,
        "expectedSlippageMicros": expected_slippage,
        "evGrossPhysicalMicros": ev_gross,
        "evNetPhysicalMicros": ev_net,
        "maxRiskPerLotMicros": max_risk_lot,
        "feeDragPctOfCredit": fee_drag,
        "feeDragPctOfCredit2Lots": fee_drag_2,
        "recommendedMinLotsForFeeEfficiency": rec_lots,
        "fitsAccountBudget": fits_budget,
    }


def oracle_eval_radar(row: dict[str, Any]) -> dict[str, Any]:
    sym = row["symbol"].strip().upper()
    core = row.get("oratsCore")
    iv_rank = row.get("oratsIvRank")
    v22 = row.get("v22")

    raw_spot = row.get("spot")
    core_spot = core.get("stockPrice") if core else None
    if raw_spot is not None and math.isfinite(raw_spot) and raw_spot > 0:
        spot = float(raw_spot)
        spot_source = row["spotSource"]
    elif core_spot is not None and math.isfinite(core_spot) and core_spot > 0:
        spot = float(core_spot)
        spot_source = "ORATS_CORES"
    else:
        spot = None
        spot_source = "UNAVAILABLE"

    raw_contango = core.get("contango") if core else None
    term_contango = (
        float(raw_contango)
        if raw_contango is not None and math.isfinite(raw_contango) and abs(raw_contango) <= 1e6
        else None
    )

    ex_ern_iv = core.get("exErnIv30d") if core else None
    iv30 = core.get("iv30d") if core else None
    iv10 = core.get("iv10d") if core else None
    mkt_w = core.get("mktWidthVol") if core else None
    days_ern = core.get("daysToNextErn") if core else None

    v22_ok = bool(
        v22
        and v22.get("status") not in (None, "UNAVAILABLE", "PRE_HOLDOUT_ABSTAIN")
        and not v22.get("h5StalenessFlag")
    )
    v22_vol = float(v22["h5AnnualizedVol"]) if v22_ok and v22.get("h5AnnualizedVol") and v22["h5AnnualizedVol"] > 0 else None
    v22_reg = v22.get("regimeLabel") or "UNAVAILABLE" if v22_ok else "UNAVAILABLE"

    vrp_net = (ex_ern_iv - v22_vol) * 100.0 if (ex_ern_iv is not None and v22_vol is not None) else None
    ern_jump = (iv10 - ex_ern_iv) * 100.0 if (iv10 is not None and ex_ern_iv is not None) else None

    days_ex_div = None
    if row.get("todayEtDate") and core and core.get("divDate"):
        d0 = dt.date.fromisoformat(row["todayEtDate"])
        d1 = dt.date.fromisoformat(core["divDate"])
        days_ex_div = (d1 - d0).days

    if spot is None or mkt_w is None or mkt_w < 0:
        fit = "UNAVAILABLE"
        est_w = None
        est_r = None
    else:
        est_w = 1 if (sym in ONE_DOLLAR_ETFS or spot <= 200) else (5 if spot <= 600 else (10 if spot <= 1200 else 20))
        est_r = est_w * 100
        if mkt_w > 0.08 or est_r > 1500:
            fit = "TOO_WIDE_OR_ILLIQUID"
        elif mkt_w <= 0.03 and est_r <= 500:
            fit = "FIT"
        else:
            fit = "TIGHT"

    if v22_reg == "STRESS_INVERTED" or (term_contango is not None and term_contango < -0.05):
        playbook = "STRESS_INVERTED"
    elif days_ern is not None and 0 <= days_ern <= 7:
        playbook = "EVENT_VOL"
    elif mkt_w is not None and 0 <= mkt_w <= 0.08 and fit in ("FIT", "TIGHT"):
        if v22_reg == "ELEVATED_VRP":
            playbook = "SHORT_VRP_DEFINED"
        elif v22_reg == "COMPRESSED_VRP":
            playbook = "LONG_CONVEXITY"
        else:
            playbook = "NEUTRAL_WAIT"
    else:
        playbook = "NEUTRAL_WAIT"

    return {
        "symbol": sym,
        "spot": spot,
        "spotSource": spot_source,
        "vrpNetPts": vrp_net,
        "vrpRegimeV22": v22_reg,
        "v22AnnualizedVol5d": v22_vol,
        "earningsJumpPts": ern_jump,
        "termContango": term_contango,
        "daysToExDiv": days_ex_div,
        "ivRank1y": iv_rank.get("ivRank1y") if iv_rank else None,
        "estMinSpreadWidthUsd": est_w,
        "estMinSpreadRiskUsd": est_r,
        "accountFit10k": fit,
        "playbook": playbook,
    }


def main() -> None:
    # Fair mid prices for sigma=0.20, T=30/365, S=580:
    # Bull Put 560/570 at exact zero-rate BSM sigma=0.20
    sig30_20 = 0.20 * math.sqrt(30.0 / 365.0)
    fair_p560 = bsm_zero_rate_price(580.0, 560.0, sig30_20, "P")
    fair_p570 = bsm_zero_rate_price(580.0, 570.0, sig30_20, "P")
    v22_var_20 = (0.20 ** 2) / TRADING_DAYS_PER_YEAR

    net_cases = [
        {
            "id": "net_01_neutral_vol_zero_pop_diff",
            "strategyKind": "VERTICAL_CREDIT",
            "spot": 580.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "rate": 0.0,
            "dividendYield": 0.0,
            "marketIvAtm": 0.20,
            "v22": {
                "h5DailyVariance": v22_var_20,
                "h5StalenessFlag": False,
                "regimeLabel": "NEUTRAL_VRP",
            },
            "legs": [
                {
                    "symbol": "SPY270115P00560000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 560.0,
                    "expiration": "2027-01-15",
                    "dte": 30,
                    "bid": round(fair_p560 - 0.05, 6),
                    "ask": round(fair_p560 + 0.05, 6),
                    "bidSize": 25,
                    "askSize": 25,
                    "tradeCount60s": 10,
                },
                {
                    "symbol": "SPY270115P00570000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 570.0,
                    "expiration": "2027-01-15",
                    "dte": 30,
                    "bid": round(fair_p570 - 0.05, 6),
                    "ask": round(fair_p570 + 0.05, 6),
                    "bidSize": 25,
                    "askSize": 25,
                    "tradeCount60s": 10,
                },
            ],
        },
        {
            "id": "net_02_elevated_vrp_2_lot_fee_efficiency",
            "strategyKind": "VERTICAL_CREDIT",
            "spot": 190.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "CONSERVATIVE_TAKER",
            "rate": 0.0,
            "dividendYield": 0.0,
            "marketIvAtm": 0.36,
            "limitNetDebitMicros": -300_000,
            "v22": {
                "h5DailyVariance": (0.22 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "NVDA270115P00178000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 178.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.15,
                    "ask": 1.25,
                    "bidSize": 40,
                    "askSize": 40,
                    "iv": 0.37,
                },
                {
                    "symbol": "NVDA270115P00180000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 180.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.45,
                    "ask": 1.55,
                    "bidSize": 40,
                    "askSize": 40,
                    "iv": 0.36,
                },
            ],
        },
        {
            "id": "net_03_exact_2d_cone_bear_call_zero_bid_wing",
            "strategyKind": "VERTICAL_CREDIT",
            "spot": 600.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-16",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.28,
            "v22": {
                "h2DailyVariance": (0.17 ** 2) / TRADING_DAYS_PER_YEAR,
                "h2StalenessFlag": False,
                "h5DailyVariance": (0.19 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "SPY261219C00605000",
                    "contractType": "C",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 605.0,
                    "expiration": "2026-12-19",
                    "dte": 3,
                    "bid": 0.42,
                    "ask": 0.46,
                    "bidSize": 60,
                    "askSize": 60,
                    "iv": 0.28,
                    "tradeCount60s": 12,
                },
                {
                    "symbol": "SPY261219C00610000",
                    "contractType": "C",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 610.0,
                    "expiration": "2026-12-19",
                    "dte": 3,
                    "bid": 0.0,
                    "ask": 0.04,
                    "bidSize": 0,
                    "askSize": 80,
                    "quoteQuality": "ONE_SIDED_ZERO_BID",
                    "iv": 0.31,
                    "tradeCount60s": 3,
                },
            ],
        },
        {
            "id": "net_04_iron_condor_5d_exact_2027_statutory_fees",
            "strategyKind": "IRON_CONDOR",
            "spot": 500.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2027-02-12",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.32,
            "v22": {
                "h5DailyVariance": (0.20 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "QQQ270219P00480000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 480.0,
                    "expiration": "2027-02-19",
                    "dte": 7,
                    "bid": 0.30,
                    "ask": 0.34,
                    "bidSize": 50,
                    "askSize": 50,
                    "iv": 0.34,
                },
                {
                    "symbol": "QQQ270219P00485000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 485.0,
                    "expiration": "2027-02-19",
                    "dte": 7,
                    "bid": 0.80,
                    "ask": 0.86,
                    "bidSize": 50,
                    "askSize": 50,
                    "iv": 0.33,
                },
                {
                    "symbol": "QQQ270219C00515000",
                    "contractType": "C",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 515.0,
                    "expiration": "2027-02-19",
                    "dte": 7,
                    "bid": 0.72,
                    "ask": 0.78,
                    "bidSize": 50,
                    "askSize": 50,
                    "iv": 0.31,
                },
                {
                    "symbol": "QQQ270219C00520000",
                    "contractType": "C",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 520.0,
                    "expiration": "2027-02-19",
                    "dte": 7,
                    "bid": 0.26,
                    "ask": 0.30,
                    "bidSize": 50,
                    "askSize": 50,
                    "iv": 0.30,
                },
            ],
        },
        {
            "id": "net_05_long_single_call_cheap_vol",
            "strategyKind": "LONG_SINGLE",
            "spot": 220.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PASSIVE_MAKER",
            "marketIvAtm": 0.19,
            "v22": {
                "annualizedVol5d": 0.30,
                "h5StalenessFlag": False,
                "regimeLabel": "COMPRESSED_VRP",
            },
            "legs": [
                {
                    "symbol": "AAPL270115C00225000",
                    "contractType": "C",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 225.0,
                    "expiration": "2027-01-15",
                    "dte": 21,
                    "bid": 2.40,
                    "ask": 2.50,
                    "bidSize": 30,
                    "askSize": 30,
                    "iv": 0.19,
                    "tradeCount60s": 20,
                }
            ],
        },
        {
            "id": "net_06_calendar_debit_honest_unavailable_ev_pop",
            "strategyKind": "CALENDAR_DEBIT",
            "spot": 410.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.25,
            "backLegIvAtFrontExpiry": None,
            "v22": {
                "h5DailyVariance": (0.20 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "COMPRESSED_VRP",
            },
            "legs": [
                {
                    "symbol": "MSFT270115C00415000",
                    "contractType": "C",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 415.0,
                    "expiration": "2027-01-15",
                    "dte": 10,
                    "bid": 4.10,
                    "ask": 4.20,
                    "bidSize": 15,
                    "askSize": 15,
                    "iv": 0.24,
                },
                {
                    "symbol": "MSFT270219C00415000",
                    "contractType": "C",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 415.0,
                    "expiration": "2027-02-19",
                    "dte": 45,
                    "bid": 8.40,
                    "ask": 8.56,
                    "bidSize": 15,
                    "askSize": 15,
                    "iv": 0.26,
                },
            ],
        },
        {
            "id": "net_07_stale_v22_honest_unavailable",
            "strategyKind": "VERTICAL_DEBIT",
            "spot": 100.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.25,
            "v22": {
                "h5DailyVariance": (0.20 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": True,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "AMD270115P00105000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 105.0,
                    "expiration": "2027-01-15",
                    "dte": 15,
                    "bid": 6.10,
                    "ask": 6.20,
                    "bidSize": 20,
                    "askSize": 20,
                    "iv": 0.26,
                },
                {
                    "symbol": "AMD270115P00100000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 100.0,
                    "expiration": "2027-01-15",
                    "dte": 15,
                    "bid": 2.80,
                    "ask": 2.90,
                    "bidSize": 20,
                    "askSize": 20,
                    "iv": 0.25,
                },
            ],
        },
        {
            "id": "net_08_missing_l1_size_activates_cob",
            "strategyKind": "VERTICAL_CREDIT",
            "spot": 190.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.32,
            "v22": {
                "h5DailyVariance": (0.22 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "NVDA270115P00175000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 175.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.00,
                    "ask": 1.20,
                    "bidSize": None,
                    "askSize": None,
                    "iv": 0.34,
                },
                {
                    "symbol": "NVDA270115P00180000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 180.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.40,
                    "ask": 1.60,
                    "bidSize": None,
                    "askSize": None,
                    "iv": 0.33,
                },
            ],
        },
        {
            "id": "net_09_explicit_zero_size_blocks_cob",
            "strategyKind": "VERTICAL_CREDIT",
            "spot": 190.0,
            "multiplier": 100,
            "qty": 1,
            "tradeDate": "2026-12-10",
            "exchangeProfile": "PRO_RATA_NEUTRAL",
            "marketIvAtm": 0.32,
            "v22": {
                "h5DailyVariance": (0.22 ** 2) / TRADING_DAYS_PER_YEAR,
                "h5StalenessFlag": False,
                "regimeLabel": "ELEVATED_VRP",
            },
            "legs": [
                {
                    "symbol": "NVDA270115P00175000",
                    "contractType": "P",
                    "side": "buy",
                    "ratioQty": 1,
                    "strike": 175.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.00,
                    "ask": 1.20,
                    "bidSize": 20,
                    "askSize": 20,
                    "iv": 0.34,
                },
                {
                    "symbol": "NVDA270115P00180000",
                    "contractType": "P",
                    "side": "sell",
                    "ratioQty": 1,
                    "strike": 180.0,
                    "expiration": "2027-01-15",
                    "dte": 14,
                    "bid": 1.40,
                    "ask": 1.60,
                    "bidSize": 0,
                    "askSize": 20,
                    "iv": 0.33,
                },
            ],
        },
    ]

    radar_cases = [
        {
            "symbol": "SPY",
            "spot": 685.20,
            "spotSource": "MASSIVE_WS",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.195, "exErnIv30d": 0.192, "iv10d": 0.188,
                "contango": 0.04, "mktWidthVol": 0.012, "daysToNextErn": 999,
                "earnDate": None, "divDate": "2026-12-19", "divAmt": 1.78, "nextDiv": 1.78,
                "betaToSpy": 1.0, "riskFree30": 0.043, "yieldRate": 0.012, "stockPrice": 684.90,
            },
            "oratsIvRank": {"iv": 0.195, "ivRank1m": 62.5, "ivPct1m": 64.0, "ivRank1y": 71.2, "ivPct1y": 74.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.141, "h5StalenessFlag": False},
        },
        {
            "symbol": "QQQ",
            "spot": 592.40,
            "spotSource": "MASSIVE_REST",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.175, "exErnIv30d": 0.172, "iv10d": 0.169,
                "contango": 0.02, "mktWidthVol": 0.015, "daysToNextErn": 25,
                "earnDate": None, "divDate": "2026-12-22", "divAmt": 0.68, "nextDiv": 0.68,
                "betaToSpy": 1.18, "riskFree30": 0.043, "yieldRate": 0.005, "stockPrice": 592.0,
            },
            "oratsIvRank": {"iv": 0.175, "ivRank1m": 18.0, "ivPct1m": 19.0, "ivRank1y": 21.0, "ivPct1y": 22.0},
            "v22": {"status": "VALID", "regimeLabel": "COMPRESSED_VRP", "h5AnnualizedVol": 0.215, "h5StalenessFlag": False},
        },
        {
            "symbol": "NVDA",
            "spot": 185.0,
            "spotSource": "MASSIVE_WS",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.56, "exErnIv30d": 0.44, "iv10d": 0.68,
                "contango": -0.02, "mktWidthVol": 0.022, "daysToNextErn": 3,
                "earnDate": "2026-12-21", "divDate": None, "divAmt": 0.01, "nextDiv": 0.0,
                "betaToSpy": 1.72, "riskFree30": 0.043, "yieldRate": 0.001, "stockPrice": 184.5,
            },
            "oratsIvRank": {"iv": 0.56, "ivRank1m": 88.0, "ivPct1m": 90.0, "ivRank1y": 79.0, "ivPct1y": 82.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.35, "h5StalenessFlag": False},
        },
        {
            "symbol": "COST",
            "spot": 940.0,
            "spotSource": "MASSIVE_PANEL",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.27, "exErnIv30d": 0.26, "iv10d": 0.25,
                "contango": 0.03, "mktWidthVol": 0.024, "daysToNextErn": 40,
                "earnDate": "2027-01-27", "divDate": None, "divAmt": 1.16, "nextDiv": 0.0,
                "betaToSpy": 0.88, "riskFree30": 0.043, "yieldRate": 0.005, "stockPrice": 939.5,
            },
            "oratsIvRank": {"iv": 0.27, "ivRank1m": 60.0, "ivPct1m": 62.0, "ivRank1y": 65.0, "ivPct1y": 68.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.19, "h5StalenessFlag": False},
        },
        {
            "symbol": "BKNG",
            "spot": 4850.0,
            "spotSource": "ORATS_CORES",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.31, "exErnIv30d": 0.30, "iv10d": 0.29,
                "contango": 0.03, "mktWidthVol": 0.025, "daysToNextErn": 45,
                "earnDate": "2027-02-01", "divDate": None, "divAmt": 8.75, "nextDiv": 0.0,
                "betaToSpy": 1.12, "riskFree30": 0.043, "yieldRate": 0.007, "stockPrice": 4850.0,
            },
            "oratsIvRank": {"iv": 0.31, "ivRank1m": 52.0, "ivPct1m": 50.0, "ivRank1y": 54.0, "ivPct1y": 51.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.22, "h5StalenessFlag": False},
        },
        {
            "symbol": "IWM",
            "spot": None,
            "spotSource": "UNAVAILABLE",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.24, "exErnIv30d": 0.24, "iv10d": 0.23,
                "contango": -1_000_000_000.0, "mktWidthVol": 0.018, "daysToNextErn": 999,
                "earnDate": None, "divDate": "2026-12-23", "divAmt": 0.90, "nextDiv": 0.90,
                "betaToSpy": 1.15, "riskFree30": 0.043, "yieldRate": 0.013, "stockPrice": 228.40,
            },
            "oratsIvRank": {"iv": 0.24, "ivRank1m": 55.0, "ivPct1m": 55.0, "ivRank1y": 58.0, "ivPct1y": 58.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.18, "h5StalenessFlag": False},
        },
        {
            "symbol": "META",
            "spot": 612.0,
            "spotSource": "MASSIVE_WS",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.42, "exErnIv30d": 0.41, "iv10d": 0.48,
                "contango": -0.09, "mktWidthVol": 0.035, "daysToNextErn": 20,
                "earnDate": "2027-01-29", "divDate": None, "divAmt": 0.50, "nextDiv": 0.0,
                "betaToSpy": 1.32, "riskFree30": 0.043, "yieldRate": 0.003, "stockPrice": 611.0,
            },
            "oratsIvRank": {"iv": 0.42, "ivRank1m": 82.0, "ivPct1m": 80.0, "ivRank1y": 78.0, "ivPct1y": 77.0},
            "v22": {"status": "VALID", "regimeLabel": "NEUTRAL_VRP", "h5AnnualizedVol": 0.34, "h5StalenessFlag": False},
        },
        {
            "symbol": "AMD",
            "spot": 148.0,
            "spotSource": "MASSIVE_WS",
            "todayEtDate": "2026-12-18",
            "oratsCore": {
                "iv30d": 0.48, "exErnIv30d": 0.46, "iv10d": 0.47,
                "contango": 0.01, "mktWidthVol": 0.095, "daysToNextErn": 32,
                "earnDate": "2027-01-20", "divDate": None, "divAmt": 0.0, "nextDiv": 0.0,
                "betaToSpy": 1.65, "riskFree30": 0.043, "yieldRate": 0.0, "stockPrice": 147.8,
            },
            "oratsIvRank": {"iv": 0.48, "ivRank1m": 67.0, "ivPct1m": 66.0, "ivRank1y": 64.0, "ivPct1y": 63.0},
            "v22": {"status": "VALID", "regimeLabel": "ELEVATED_VRP", "h5AnnualizedVol": 0.36, "h5StalenessFlag": False},
        },
    ]

    out = {
        "schemaVersion": "exec-v2-p5-synergy-ref-v1",
        "netEdgeCases": [{"input": c, "expected": oracle_eval_net_edge(c)} for c in net_cases],
        "radarCases": [{"input": r, "expected": oracle_eval_radar(r)} for r in radar_cases],
    }

    serialized = json.dumps(out, indent=2, sort_keys=False, allow_nan=False) + "\n"
    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_bytes(serialized.encode("utf-8"))
    sha = hashlib.sha256(FIXTURE_PATH.read_bytes()).hexdigest()
    print(f"Wrote {FIXTURE_PATH.name} ({len(serialized)} bytes), sha256={sha}")


if __name__ == "__main__":
    main()
