"""Independent Python stdlib oracle for EXEC-V2-P1.

Covers:
  1. Synthetic NBBO + CALIBRATED_COB (xoshiro128**, anti-ping-pong m, adverse drift) + STRICT_NATURAL
     + ONE_SIDED_ZERO_BID Iron Condor closing + exact 0-error legFill projection.
  2. IBKR Pro Tiered fees, Dec 2026 fee holidays vs 2027 reversion, exchange profiles,
     partial-fill modification re-flooring, and SEC 31 + TAF on SPY physical assignment.
  3. IBKR-style Reg-T + FINRA 4210 Intraday Margin without double counting, LEAPS loan value,
     dynamic multipliers, binary/adjusted rejections, and American Diagonal/Calendar rules.
  4. T-1 ex-dividend early-assignment risk + independent CRR discrete-dividend binomial lattice.

Outputs fixtures/exec_v2_core_reference.json deterministically (pure LF, allow_nan=False).
"""
from __future__ import annotations

import hashlib
import json
import math
from decimal import Decimal, getcontext
from pathlib import Path
from typing import Any

getcontext().prec = 50

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "fixtures" / "exec_v2_core_reference.json"

MICROS_PER_DOLLAR = 1_000_000
MICROS_PER_CENT = 10_000
DEFAULT_COMBO_TICK = 10_000

DELTA_0 = 0.04
LOGISTIC_K = 10.0
DECAY_ALPHA = 0.45
LAMBDA_LEGS = {1: 0.00, 2: 0.03, 3: 0.09, 4: 0.15}

EXCHANGE_PROFILES = {
    "CONSERVATIVE_TAKER": 250_000,
    "PRO_RATA_NEUTRAL": 0,
    "PASSIVE_MAKER": -200_000,
}


def s_int(val: int) -> str:
    return str(val)


def mask32(x: int) -> int:
    return x & 0xFFFFFFFF


def rotl32(x: int, k: int) -> int:
    return mask32((x << k) | (x >> (32 - k)))


def splitmix32_seed(seed: int) -> list[int]:
    x = mask32(seed)
    out: list[int] = []
    for _ in range(4):
        x = mask32(x + 0x9E3779B9)
        z = x
        z = mask32((z ^ (z >> 16)) * 0x85EBCA6B)
        z = mask32((z ^ (z >> 13)) * 0xC2B2AE35)
        z = mask32(z ^ (z >> 16))
        out.append(z)
    if (out[0] | out[1] | out[2] | out[3]) == 0:
        out[0] = 0x9E3779B9
    return out


def xoshiro128ss_step(state: list[int]) -> tuple[float, int, list[int]]:
    s0, s1, s2, s3 = state
    res = mask32(rotl32(mask32(s1 * 5), 7) * 9)
    t = mask32(s1 << 9)
    s2 ^= s0
    s3 ^= s1
    s1 ^= s2
    s0 ^= s3
    s2 ^= t
    s3 = rotl32(s3, 11)
    return res / 4294967296.0, res, [mask32(s0), mask32(s1), mask32(s2), mask32(s3)]


def round_half_even_div(num: int, den: int) -> int:
    q, r = divmod(num, den)
    twice_r = 2 * r
    if twice_r > den:
        return q + 1
    if twice_r == den and (q % 2 != 0):
        return q + 1
    return q


def round_floor_tick(micros: int, tick: int) -> int:
    rem = micros % tick
    return micros - rem


def oracle_synthetic_nbbo(legs: list[dict[str, Any]], max_age_ms: int | None = None) -> dict[str, Any]:
    n = len(legs)
    if n < 1 or n > 4:
        return {"ok": False, "reason": "INVALID_LEG_COUNT"}

    p_nat = 0
    p_pass = 0
    sum_ratio_twice_mid = 0
    caps: list[int] = []
    trade_counts: list[int] = []

    for idx, leg in enumerate(legs):
        if max_age_ms is not None:
            age = leg.get("quoteAgeMs")
            if age is None or not isinstance(age, (int, float)) or not math.isfinite(age) or age < 0 or age > max_age_ms:
                return {"ok": False, "reason": "STALE_QUOTE"}
        q = leg["quoteQuality"]
        if q == "LOCKED_QUOTE":
            return {"ok": False, "reason": "LOCKED_QUOTE"}
        if q == "CROSSED_QUOTE":
            return {"ok": False, "reason": "CROSSED_QUOTE"}
        bp = leg["bidMicros"]
        ap = leg["askMicros"]
        if q == "NO_QUOTE" or bp is None or ap is None or bp < 0 or ap <= 0:
            return {"ok": False, "reason": "NO_QUOTE"}
        if bp > ap:
            return {"ok": False, "reason": "CROSSED_QUOTE"}
        if bp == ap:
            return {"ok": False, "reason": "LOCKED_QUOTE"}
        if q == "ONE_SIDED_ZERO_BID" and (bp != 0 or (leg["bidSize"] is not None and leg["bidSize"] != 0)):
            return {"ok": False, "reason": "NO_QUOTE"}
        if q == "VALID_TWO_SIDED" and bp == 0:
            return {"ok": False, "reason": "NO_QUOTE"}

        r = leg["ratioQty"]
        if leg["side"] == "buy":
            p_nat += r * ap
            p_pass += r * bp
            sz = leg["askSize"]
        else:
            p_nat -= r * bp
            p_pass -= r * ap
            sz = leg["bidSize"]

        sum_ratio_twice_mid += r * (bp + ap)
        is_zero_bid_sell = leg["side"] == "sell" and q == "ONE_SIDED_ZERO_BID"
        if not (n >= 2 and is_zero_bid_sell):
            caps.append((sz or 0) // r)
        tc = leg.get("tradeCount60s")
        if tc is None or not isinstance(tc, int) or tc < 0:
            trade_counts.append(-1)
        else:
            trade_counts.append(tc)

    w_combo = p_nat - p_pass
    p_mid = round_half_even_div(p_nat + p_pass, 2)
    denom = max(50_000.0, 0.5 * sum_ratio_twice_mid)
    w_rel = w_combo / denom
    q_avail = 0 if not caps else min(caps)
    min_tc = "NaN" if any(t < 0 for t in trade_counts) else min(trade_counts)
    return {
        "ok": True,
        "pNatMicros": s_int(p_nat),
        "pPassMicros": s_int(p_pass),
        "pMidMicros": s_int(p_mid),
        "wComboMicros": s_int(w_combo),
        "wRel": w_rel,
        "qAvail": q_avail,
        "minLegTradeCount60s": min_tc,
    }


def oracle_calibrated_cob_eval(
    nbbo: dict[str, Any],
    legs: list[dict[str, Any]],
    limit_net_debit: int,
    remaining_qty: int,
    m_attempt: int,
    nu_60: float,
    prev_mid: int | None,
    rng_state: list[int],
    combo_tick: int | None = None,
) -> dict[str, Any]:
    p_nat = int(nbbo["pNatMicros"])
    p_pass = int(nbbo["pPassMicros"])
    p_mid = int(nbbo["pMidMicros"])
    w_combo = int(nbbo["wComboMicros"])
    w_rel = float(nbbo["wRel"])
    q_avail = int(nbbo["qAvail"])
    n = len(legs)

    alpha = (1.0 if limit_net_debit >= p_nat else 0.0) if w_combo == 0 else (limit_net_debit - p_pass) / w_combo
    adverse_drift = 0.0
    if prev_mid is not None:
        pos_diff = max(0, p_mid - prev_mid)
        adverse_drift = min(0.25, pos_diff / max(10_000.0, float(w_combo)))
    alpha_eff = alpha - (DELTA_0 + adverse_drift)

    if alpha_eff <= 0.0 or q_avail <= 0 or remaining_qty <= 0:
        return {
            "filled": False,
            "pFill": 0.0,
            "alpha": alpha,
            "adverseDrift": adverse_drift,
            "alphaEff": alpha_eff,
            "x0": "NaN",
            "drawU": None,
            "nextRngState": list(rng_state),
            "fillQty": 0,
            "fillNetDebitMicros": None,
        }

    size_excess = max(0.0, (remaining_qty / q_avail) - 0.5)
    raw_x0 = (
        0.50
        + LAMBDA_LEGS[n]
        + min(0.18, 0.45 * w_rel)
        - 0.05 * min(1.0, math.log(1.0 + nu_60) / math.log(21.0))
        + 0.08 * size_excess
    )
    x0 = min(0.88, max(0.45, raw_x0))

    det_full = alpha_eff >= 1.0 and remaining_qty <= q_avail
    if det_full:
        p_fill = 1.0
        filled = True
        draw_u = None
        next_rng = list(rng_state)
    else:
        p_fill = (1.0 / (1.0 + math.exp(-LOGISTIC_K * (alpha_eff - x0)))) * math.exp(-DECAY_ALPHA * (m_attempt - 1))
        draw_u, _, next_rng = xoshiro128ss_step(rng_state)
        filled = draw_u < p_fill

    if not filled:
        return {
            "filled": False,
            "pFill": p_fill,
            "alpha": alpha,
            "adverseDrift": adverse_drift,
            "alphaEff": alpha_eff,
            "x0": x0,
            "drawU": draw_u,
            "nextRngState": next_rng,
            "fillQty": 0,
            "fillNetDebitMicros": None,
        }

    tick = combo_tick if combo_tick is not None else (DEFAULT_COMBO_TICK if n >= 2 else legs[0]["minTickMicros"])
    l_round = round_floor_tick(limit_net_debit, tick)
    fill_price = p_nat if l_round >= p_nat else l_round
    cap_qty = min(remaining_qty, q_avail)
    if alpha_eff >= x0:
        fill_qty = cap_qty
    else:
        ratio = min(1.0, max(0.25, alpha_eff / x0))
        fill_qty = max(1, min(cap_qty, math.floor(cap_qty * ratio)))

    return {
        "filled": True,
        "pFill": p_fill,
        "alpha": alpha,
        "adverseDrift": adverse_drift,
        "alphaEff": alpha_eff,
        "x0": x0,
        "drawU": draw_u,
        "nextRngState": next_rng,
        "fillQty": fill_qty,
        "fillNetDebitMicros": s_int(fill_price),
    }


def oracle_strict_natural_eval(
    nbbo: dict[str, Any],
    legs: list[dict[str, Any]],
    limit_net_debit: int,
    remaining_qty: int,
    eps_slip: int | None = None,
) -> dict[str, Any]:
    p_nat = int(nbbo["pNatMicros"])
    q_avail = int(nbbo["qAvail"])
    slip = eps_slip if eps_slip is not None else DEFAULT_COMBO_TICK * len(legs)
    threshold = p_nat + slip
    if q_avail < 1 or limit_net_debit < threshold:
        return {
            "filled": False,
            "thresholdNetDebitMicros": s_int(threshold),
            "fillQty": 0,
            "fillNetDebitMicros": None,
        }
    return {
        "filled": True,
        "thresholdNetDebitMicros": s_int(threshold),
        "fillQty": min(remaining_qty, q_avail),
        "fillNetDebitMicros": s_int(threshold),
    }


def build_cob_vectors() -> dict[str, Any]:
    rng_seed = 0x517CC1B727220A95 & 0xFFFFFFFF
    s0 = splitmix32_seed(rng_seed)
    rng_seq = []
    cur = list(s0)
    for _ in range(12):
        u, raw, nxt = xoshiro128ss_step(cur)
        rng_seq.append({"stateIn": cur, "rawUint32": raw, "u": u, "stateOut": nxt})
        cur = nxt

    def make_leg(sym: str, side: str, ratio: int, bp: int, ap: int, bs: int, asz: int, tc: int = 20, qq: str = "VALID_TWO_SIDED", tick: int = 10_000, age: int = 100) -> dict[str, Any]:
        return {
            "symbol": sym,
            "side": side,
            "ratioQty": ratio,
            "minTickMicros": tick,
            "bidMicros": bp,
            "askMicros": ap,
            "bidSize": bs,
            "askSize": asz,
            "quoteQuality": qq,
            "tradeCount60s": tc,
            "quoteAgeMs": age,
        }

    # 4 canonical CALIBRATED_COB regimes targeting 99.0% / 98.2% / 95.5% / 87.6% at L == P_nat (m=1, alpha=1.0 -> alpha_eff=0.96)
    # 1) SPY 2-leg ultra-liquid tight spread (pFill ~= 99.0% at L == P_nat)
    legs_spy_2l_liq = [
        make_leg("O:SPY261218C00600000", "buy", 1, 5_000_000, 5_050_000, 50, 50, tc=20),
        make_leg("O:SPY261218C00605000", "sell", 1, 3_000_000, 3_030_000, 50, 50, tc=20),
    ]
    # 2) SPY 2-leg normal spread, moderate volume (pFill ~= 98.2% at L == P_nat)
    legs_spy_2l_mod = [
        make_leg("O:SPY261218P00595000", "buy", 1, 2_100_000, 2_170_000, 10, 10, tc=2),
        make_leg("O:SPY261218P00600000", "sell", 1, 3_400_000, 3_460_000, 10, 10, tc=2),
    ]
    # 3) SPY 4-leg liquid (pFill ~= 95.5% at L == P_nat = -730_000)
    legs_spy_4l = [
        make_leg("O:SPY261218P00580000", "buy", 1, 1_100_000, 1_160_000, 20, 20, tc=5),
        make_leg("O:SPY261218P00585000", "sell", 1, 1_500_000, 1_560_000, 20, 20, tc=5),
        make_leg("O:SPY261218C00615000", "sell", 1, 1_400_000, 1_460_000, 20, 20, tc=5),
        make_leg("O:SPY261218C00620000", "buy", 1, 950_000, 1_010_000, 20, 20, tc=5),
    ]
    # 4) ORCL 4-leg wide/illiquid + size pressure (pFill ~= 87.6% at L == P_nat = -400_000)
    legs_orcl_4l_wide = [
        make_leg("O:ORCL261218P00170000", "buy", 1, 1_000_000, 1_200_000, 10, 10, tc=0),
        make_leg("O:ORCL261218P00175000", "sell", 1, 1_400_000, 1_600_000, 10, 10, tc=0),
        make_leg("O:ORCL261218C00195000", "sell", 1, 1_300_000, 1_500_000, 10, 10, tc=0),
        make_leg("O:ORCL261218C00200000", "buy", 1, 900_000, 1_100_000, 10, 10, tc=0),
    ]

    # 5) Closing Iron Condor where long put wing is ONE_SIDED_ZERO_BID (bp=0, bs=0, ap=0.04, as=35)
    legs_ic_zero_bid_close = [
        make_leg("O:SPY261218P00560000", "sell", 1, 0, 40_000, 0, 35, tc=1, qq="ONE_SIDED_ZERO_BID"),
        make_leg("O:SPY261218P00570000", "buy", 1, 450_000, 490_000, 15, 18, tc=15),
        make_leg("O:SPY261218C00630000", "buy", 1, 380_000, 420_000, 12, 16, tc=12),
        make_leg("O:SPY261218C00640000", "sell", 1, 40_000, 70_000, 14, 20, tc=8),
    ]

    # 6) N=1 SELL ONE_SIDED_ZERO_BID -> Q_avail = 0 strict
    legs_1l_zero_bid_sell = [
        make_leg("O:SPY261218P00540000", "sell", 1, 0, 30_000, 0, 40, tc=0, qq="ONE_SIDED_ZERO_BID"),
    ]

    # Find deterministic seed producing drawU < 0.08 so Iron Condor midpoint fill executes inside COB
    mid_fill_seed = next(
        s for s in range(1, 500)
        if xoshiro128ss_step(splitmix32_seed(s))[0] < 0.08
    )

    scenarios_raw = [
        ("cob_01_spy_2l_liquid_natural", legs_spy_2l_liq, 2_050_000, 5, 1, None, s0),
        ("cob_02_spy_2l_liquid_mid_partial", legs_spy_2l_liq, 2_010_000, 5, 1, None, splitmix32_seed(777)),
        ("cob_03_spy_2l_mod_natural", legs_spy_2l_mod, -1_230_000, 10, 1, None, s0),
        ("cob_04_spy_4l_natural", legs_spy_4l, -730_000, 15, 1, None, s0),
        ("cob_05_orcl_4l_wide_natural", legs_orcl_4l_wide, -400_000, 10, 1, None, s0),
        ("cob_06_super_aggressive_det_full", legs_spy_2l_liq, 2_060_000, 5, 1, None, s0),
        ("cob_07_adverse_drift_penalty", legs_spy_2l_mod, -1_230_000, 4, 1, -1_310_000, s0),
        ("cob_08_ic_close_one_sided_zero_bid", legs_ic_zero_bid_close, 870_000, 6, 1, None, splitmix32_seed(2026)),
        ("cob_09_single_sell_zero_bid_qavail_0", legs_1l_zero_bid_sell, -10_000, 1, 1, None, s0),
        ("cob_10_decay_m3", legs_spy_2l_mod, -1_260_000, 4, 3, None, splitmix32_seed(999)),
        ("cob_11_spy_4l_mid_intra_nbbo", legs_spy_4l, -850_000, 8, 1, None, splitmix32_seed(mid_fill_seed)),
    ]

    calibrated_cases = []
    for cid, legs, lim, q_rem, m_val, prev_mid, r_st in scenarios_raw:
        nbbo = oracle_synthetic_nbbo(legs)
        res = oracle_calibrated_cob_eval(nbbo, legs, lim, q_rem, m_val, nbbo["minLegTradeCount60s"], prev_mid, r_st)
        calibrated_cases.append({
            "id": cid,
            "legs": legs,
            "limitNetDebitMicros": s_int(lim),
            "remainingQty": q_rem,
            "attemptCount": m_val,
            "prevMidMicros": s_int(prev_mid) if prev_mid is not None else None,
            "rngStateIn": r_st,
            "expectedNbbo": nbbo,
            "expectedMatch": res,
        })

    # Anti-ping-pong m simulation sequence
    ping_pong_steps_spec = [
        ("pp_1_init", 1, 0.55),
        ("pp_2_same_rev_no_improve", 1, 0.55),
        ("pp_3_small_improve_lt_002_no_reset", 1, 0.568),
        ("pp_4_retreat_and_revisit_no_reset", 1, 0.54),
        ("pp_5_revisit_within_best_plus_002", 1, 0.575),
        ("pp_6_true_improve_gt_best_plus_002_resets", 1, 0.596),
        ("pp_7_same_after_reset_inc", 1, 0.596),
        ("pp_8_revision_bump_resets", 2, 0.50),
    ]
    ping_pong_vectors = []
    pp_rev = None
    pp_m = 0
    pp_best = -1e9
    for sid, rev, a_eff in ping_pong_steps_spec:
        if pp_rev is None or rev > pp_rev or a_eff > pp_best + 0.02:
            pp_m = 1
            pp_best = a_eff
        else:
            pp_m += 1
            pp_best = max(pp_best, a_eff)
        pp_rev = rev
        ping_pong_vectors.append({
            "id": sid,
            "revision": rev,
            "alphaEff": a_eff,
            "expectedM": pp_m,
            "expectedBestAlphaSeen": pp_best,
        })

    # STRICT_NATURAL scenarios
    nbbo_2l = oracle_synthetic_nbbo(legs_spy_2l_liq)
    strict_cases = [
        {
            "id": "strict_reject_at_nat_without_slip",
            "legs": legs_spy_2l_liq,
            "limitNetDebitMicros": nbbo_2l["pNatMicros"],
            "remainingQty": 3,
            "expected": oracle_strict_natural_eval(nbbo_2l, legs_spy_2l_liq, int(nbbo_2l["pNatMicros"]), 3),
        },
        {
            "id": "strict_fill_with_2cent_slip",
            "legs": legs_spy_2l_liq,
            "limitNetDebitMicros": s_int(int(nbbo_2l["pNatMicros"]) + 20_000),
            "remainingQty": 3,
            "expected": oracle_strict_natural_eval(nbbo_2l, legs_spy_2l_liq, int(nbbo_2l["pNatMicros"]) + 20_000, 3),
        },
    ]

    # NBBO rejections + zero-bid SELL vs BUY + unequal ratio tick cases
    nbbo_rejects = [
        {"id": "rej_locked", "legs": [make_leg("O:SPY261218C00600000", "buy", 1, 1_000_000, 1_000_000, 10, 10, qq="LOCKED_QUOTE")], "expected": {"ok": False, "reason": "LOCKED_QUOTE"}},
        {"id": "rej_crossed", "legs": [make_leg("O:SPY261218C00600000", "buy", 1, 1_050_000, 1_000_000, 10, 10, qq="CROSSED_QUOTE")], "expected": {"ok": False, "reason": "CROSSED_QUOTE"}},
        {"id": "rej_no_quote", "legs": [make_leg("O:SPY261218C00600000", "buy", 1, 1_000_000, 1_020_000, 10, 10, qq="NO_QUOTE")], "expected": {"ok": False, "reason": "NO_QUOTE"}},
        {"id": "rej_stale", "legs": [make_leg("O:SPY261218C00600000", "buy", 1, 1_000_000, 1_020_000, 10, 10, age=20_000)], "maxAgeMs": 15_000, "expected": {"ok": False, "reason": "STALE_QUOTE"}},
    ]

    return {
        "xoshiroSeed": rng_seed,
        "xoshiroInitialState": s0,
        "xoshiroSequence": rng_seq,
        "calibratedCobCases": calibrated_cases,
        "antiPingPongSequence": ping_pong_vectors,
        "strictNaturalCases": strict_cases,
        "nbboRejectCases": nbbo_rejects,
    }


def oracle_fee_leg(
    asset_class: str,
    side: str,
    qty: int,
    multiplier: int,
    price_micros: int,
    trade_date: str,
    profile: str = "PRO_RATA_NEUTRAL",
    is_index: bool = False,
    is_ex_or_assign: bool = False,
    prior_qty: int = 0,
    modified_rem: bool = False,
) -> dict[str, str]:
    occ_holiday = "2026-12-01" <= trade_date <= "2026-12-31"
    taf_holiday = "2026-10-01" <= trade_date <= "2026-12-31"

    sec31 = 0
    if side == "sell":
        num = qty * multiplier * price_micros * 206
        if num > 0:
            den = 100_000_000_000
            sec31 = ((num + den - 1) // den) * 10_000

    if asset_class == "US_EQUITY":
        shares = qty * multiplier
        taf = 0 if (taf_holiday or side != "sell") else min(9_790_000, shares * 195)
        reg = taf + sec31
        return {
            "commissionBaseMicros": "0",
            "exchangeFeeMicros": "0",
            "occFeeMicros": "0",
            "orfFeeMicros": "0",
            "catFeeMicros": "0",
            "tafFeeMicros": s_int(taf),
            "sec31FeeMicros": s_int(sec31),
            "regulatoryFeeMicros": s_int(reg),
            "totalFeeMicros": s_int(reg),
        }

    if is_ex_or_assign:
        return {k: "0" for k in (
            "commissionBaseMicros", "exchangeFeeMicros", "occFeeMicros", "orfFeeMicros",
            "catFeeMicros", "tafFeeMicros", "sec31FeeMicros", "regulatoryFeeMicros", "totalFeeMicros",
        )}

    rate = 250_000 if price_micros < 50_000 else (500_000 if price_micros < 100_000 else 650_000)
    if modified_rem or prior_qty == 0:
        comm = max(1_000_000, qty * rate)
    else:
        prev_comm = max(1_000_000, prior_qty * rate)
        next_comm = max(1_000_000, (prior_qty + qty) * rate)
        comm = max(0, next_comm - prev_comm)

    exch = qty * EXCHANGE_PROFILES[profile]
    occ = 0 if occ_holiday else qty * 25_000
    orf = qty * 15_000
    cat = qty * 300
    taf = 0 if (taf_holiday or side != "sell" or is_index) else qty * 3_290
    reg = occ + orf + cat + taf + sec31
    tot = comm + exch + reg
    return {
        "commissionBaseMicros": s_int(comm),
        "exchangeFeeMicros": s_int(exch),
        "occFeeMicros": s_int(occ),
        "orfFeeMicros": s_int(orf),
        "catFeeMicros": s_int(cat),
        "tafFeeMicros": s_int(taf),
        "sec31FeeMicros": s_int(sec31),
        "regulatoryFeeMicros": s_int(reg),
        "totalFeeMicros": s_int(tot),
    }


def build_fee_vectors() -> list[dict[str, Any]]:
    def combo_case(cid: str, qty: int, legs: list[dict[str, Any]], date: str, profile: str = "PRO_RATA_NEUTRAL") -> dict[str, Any]:
        sums = {k: 0 for k in (
            "commissionBaseMicros", "exchangeFeeMicros", "occFeeMicros", "orfFeeMicros",
            "catFeeMicros", "tafFeeMicros", "sec31FeeMicros", "regulatoryFeeMicros", "totalFeeMicros",
        )}
        floors = []
        for l in legs:
            res = oracle_fee_leg(
                "US_OPTION", l["side"], qty * l["ratioQty"], l.get("multiplier", 100),
                l["fillPriceMicros"], date, profile, l.get("isIndex", False), False,
                l.get("priorCumulativeQty", 0), l.get("isModifiedRemainderAfterPartialFill", False),
            )
            floors.append(res["commissionBaseMicros"])
            for k in sums:
                sums[k] += int(res[k])
        return {
            "id": cid,
            "kind": "combo",
            "filledOrderQty": qty,
            "legs": legs,
            "tradeDate": date,
            "exchangeProfile": profile,
            "expectedOrderFees": {**{k: s_int(v) for k, v in sums.items()}, "appliedPerLegMinFloorMicros": floors},
        }

    v_legs = [
        {"symbol": "O:SPY261218P00595000", "assetClass": "US_OPTION", "side": "buy", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 1_200_000},
        {"symbol": "O:SPY261218P00600000", "assetClass": "US_OPTION", "side": "sell", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 2_400_000},
    ]
    ic_legs = v_legs + [
        {"symbol": "O:SPY261218C00620000", "assetClass": "US_OPTION", "side": "sell", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 2_100_000},
        {"symbol": "O:SPY261218C00625000", "assetClass": "US_OPTION", "side": "buy", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 1_050_000},
    ]
    ic_mod_legs = [
        {**ic_legs[0], "priorCumulativeQty": 1, "isModifiedRemainderAfterPartialFill": True},
        {**ic_legs[1], "priorCumulativeQty": 1, "isModifiedRemainderAfterPartialFill": True},
        {**ic_legs[2], "priorCumulativeQty": 1, "isModifiedRemainderAfterPartialFill": True},
        {**ic_legs[3], "priorCumulativeQty": 1, "isModifiedRemainderAfterPartialFill": True},
    ]
    cheap_legs = [
        {"symbol": "O:SPY261218C00680000", "assetClass": "US_OPTION", "side": "buy", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 40_000},
        {"symbol": "O:SPY261218C00690000", "assetClass": "US_OPTION", "side": "sell", "ratioQty": 1, "multiplier": 100, "fillPriceMicros": 80_000},
    ]

    cases: list[dict[str, Any]] = [
        combo_case("fee_01_vert_1lot_dec2026_holiday", 1, v_legs, "2026-12-15"),
        combo_case("fee_02_vert_2lots_dec2026_holiday", 2, v_legs, "2026-12-15"),
        combo_case("fee_03_vert_1lot_jan2027_reversion", 1, v_legs, "2027-01-04"),
        combo_case("fee_04_ic_1lot_dec2026", 1, ic_legs, "2026-12-15"),
        combo_case("fee_05_ic_2lots_dec2026", 2, ic_legs, "2026-12-15"),
        combo_case("fee_06_ic_2lots_passive_maker_rebate", 2, ic_legs, "2026-12-15", "PASSIVE_MAKER"),
        combo_case("fee_07_ic_2lots_conservative_taker", 2, ic_legs, "2027-01-04", "CONSERVATIVE_TAKER"),
        combo_case("fee_08_sub5_and_5to10cent_tiers_2lots", 2, cheap_legs, "2026-12-15"),
        combo_case("fee_09_modified_remainder_refloors_1usd", 1, ic_mod_legs, "2026-12-15"),
        {
            "id": "fee_10_spx_index_no_taf_jan2027",
            "kind": "leg",
            "input": {"symbol": "O:SPX270115C06000000", "assetClass": "US_OPTION", "side": "sell", "quantity": 1, "multiplier": 100, "fillPriceMicros": "25000000", "tradeDate": "2027-01-04", "isIndex": True},
            "expected": oracle_fee_leg("US_OPTION", "sell", 1, 100, 25_000_000, "2027-01-04", "PRO_RATA_NEUTRAL", True, False),
        },
        {
            "id": "fee_11_spy694_assignment_equity_sell_dec2026_sec31_1430000",
            "kind": "leg",
            "input": {"symbol": "SPY", "assetClass": "US_EQUITY", "side": "sell", "quantity": 100, "multiplier": 1, "fillPriceMicros": "694000000", "tradeDate": "2026-12-18", "isExerciseOrAssignment": True},
            "expected": oracle_fee_leg("US_EQUITY", "sell", 100, 1, 694_000_000, "2026-12-18", "PRO_RATA_NEUTRAL", False, True),
        },
        {
            "id": "fee_12_spy694_assignment_equity_sell_jan2027_with_taf",
            "kind": "leg",
            "input": {"symbol": "SPY", "assetClass": "US_EQUITY", "side": "sell", "quantity": 100, "multiplier": 1, "fillPriceMicros": "694000000", "tradeDate": "2027-01-04", "isExerciseOrAssignment": True},
            "expected": oracle_fee_leg("US_EQUITY", "sell", 100, 1, 694_000_000, "2027-01-04", "PRO_RATA_NEUTRAL", False, True),
        },
        {
            "id": "fee_13_option_assignment_event_0n",
            "kind": "leg",
            "input": {"symbol": "O:SPY261218C00694000", "assetClass": "US_OPTION", "side": "sell", "quantity": 1, "multiplier": 100, "fillPriceMicros": "5000000", "tradeDate": "2026-12-18", "isExerciseOrAssignment": True},
            "expected": oracle_fee_leg("US_OPTION", "sell", 1, 100, 5_000_000, "2026-12-18", "PRO_RATA_NEUTRAL", False, True),
        },
        {
            "id": "fee_14_unmodified_partial_fill_2nd_lot_300k",
            "kind": "leg",
            "input": {"symbol": "O:SPY261218C00600000", "assetClass": "US_OPTION", "side": "buy", "quantity": 1, "multiplier": 100, "fillPriceMicros": "2000000", "tradeDate": "2026-12-15", "priorCumulativeQty": 1},
            "expected": oracle_fee_leg("US_OPTION", "buy", 1, 100, 2_000_000, "2026-12-15", "PRO_RATA_NEUTRAL", False, False, 1, False),
        },
    ]
    assert cases[10]["expected"]["sec31FeeMicros"] == "1430000"
    assert cases[10]["expected"]["totalFeeMicros"] == "1430000"
    return cases


def build_regt_vectors() -> list[dict[str, Any]]:
    def desc(sym: str, exp: str, otype: str, k_dol: int, mult: int = 100, style: str = "AMERICAN", std: bool = True, binary: bool = False, extra: list[Any] | None = None) -> dict[str, Any]:
        return {
            "symbol": sym,
            "assetClass": "US_OPTION",
            "underlying": "SPY",
            "expiration": exp,
            "optionType": otype,
            "strikeMicros": s_int(k_dol * MICROS_PER_DOLLAR),
            "multiplier": mult,
            "minTickMicros": "10000",
            "exerciseStyle": style,
            "settlementType": "CASH" if style == "EUROPEAN" else "PHYSICAL",
            "settlementTime": "PM",
            "isStandard": std,
            "isBinary": binary,
            "additionalUnderlyings": extra or [],
        }

    def eval_whatif(cash: int, stk_mv: int, init_req: int, maint_req: int, resv: int, allow_leaps: bool, leaps: list[dict[str, Any]], short_opt_mv: int, long_opt_mv: int | None, action: str, qty: int, legs: list[dict[str, Any]], limit_nd: int, fee: int) -> dict[str, Any]:
        leaps_loan = 0
        if allow_leaps:
            for e in leaps:
                if e["isStandard"] and not e.get("isBinary", False) and not e.get("hasAdditionalUnderlyings", False) and e["dteDays"] > 270 and e["marketValueMicros"] > 0:
                    leaps_loan += (e["marketValueMicros"] * 25) // 100
        total_long_mv = long_opt_mv if long_opt_mv is not None else sum(e["marketValueMicros"] for e in leaps if e["marketValueMicros"] > 0)
        pre_nlv = cash + stk_mv + total_long_mv + short_opt_mv
        pre_elv = cash + stk_mv + leaps_loan

        eff_legs = (
            [{**l, "side": ("sell" if l["side"] == "buy" else "buy")} for l in legs]
            if action in ("CLOSE", "REDUCE")
            else legs
        )

        for l in eff_legs:
            d = l["descriptor"]
            if d["isBinary"] or not d["isStandard"] or len(d["additionalUnderlyings"]) > 0:
                return {"ok": False, "rejectCode": "NON_STANDARD_OR_BINARY_CONTRACT", "strategyKind": "INVALID"}

        mult = eff_legs[0]["descriptor"]["multiplier"]
        scale = mult * qty
        n = len(eff_legs)
        kind = "INVALID"
        req = 0

        if n == 1:
            if eff_legs[0]["side"] != "buy":
                return {"ok": False, "rejectCode": "INVALID_ORDER_INTENT", "strategyKind": "INVALID"}
            kind = "LONG_SINGLE"
            req = 0
        elif n == 2:
            long_l = next((x for x in eff_legs if x["side"] == "buy"), None)
            short_l = next((x for x in eff_legs if x["side"] == "sell"), None)
            assert long_l and short_l
            ld, sd = long_l["descriptor"], short_l["descriptor"]
            kl, ks = int(ld["strikeMicros"]), int(sd["strikeMicros"])
            if ld["expiration"] == sd["expiration"]:
                is_deb = (ld["optionType"] == "C" and kl < ks) or (ld["optionType"] == "P" and kl > ks)
                kind = "VERTICAL_DEBIT" if is_deb else "VERTICAL_CREDIT"
                req = 0 if is_deb else abs(ks - kl) * scale
            else:
                if ld["expiration"] < sd["expiration"]:
                    return {"ok": False, "rejectCode": "INVALID_ORDER_INTENT", "strategyKind": "INVALID"}
                if ld["exerciseStyle"] != "AMERICAN" or sd["exerciseStyle"] != "AMERICAN":
                    return {"ok": False, "rejectCode": "INVALID_CONTRACT_SPEC", "strategyKind": "INVALID"}
                if kl == ks:
                    if action == "OPEN" and limit_nd < 0:
                        return {"ok": False, "rejectCode": "INVALID_ORDER_INTENT", "strategyKind": "INVALID"}
                    kind = "CALENDAR_DEBIT_AMERICAN"
                    req = 0
                else:
                    kind = "DIAGONAL_AMERICAN"
                    w = (0 if kl <= ks else kl - ks) if ld["optionType"] == "C" else (0 if kl >= ks else ks - kl)
                    req = w * scale
        elif n == 4:
            pb = [x for x in eff_legs if x["descriptor"]["optionType"] == "P" and x["side"] == "buy"][0]
            ps = [x for x in eff_legs if x["descriptor"]["optionType"] == "P" and x["side"] == "sell"][0]
            cs = [x for x in eff_legs if x["descriptor"]["optionType"] == "C" and x["side"] == "sell"][0]
            cb = [x for x in eff_legs if x["descriptor"]["optionType"] == "C" and x["side"] == "buy"][0]
            w_put = int(ps["descriptor"]["strikeMicros"]) - int(pb["descriptor"]["strikeMicros"])
            w_call = int(cb["descriptor"]["strikeMicros"]) - int(cs["descriptor"]["strikeMicros"])
            kind = "IRON_CONDOR"
            req = max(w_put, w_call) * scale

        cash_after = cash - limit_nd * scale - fee
        elv_after = cash_after + stk_mv + leaps_loan
        init_change = req if action == "OPEN" else -req
        maint_change = req if action == "OPEN" else -req
        init_after = max(0, init_req + init_change)
        maint_after = max(0, maint_req + maint_change)
        avail_after = elv_after - init_after - resv
        excess_after = elv_after - maint_after
        imd_after = max(0, -excess_after)
        ok = True
        code = None
        if action == "OPEN":
            if avail_after < 0:
                ok = False
                code = "INSUFFICIENT_BUYING_POWER"
            elif excess_after < 0:
                ok = False
                code = "INSUFFICIENT_EXCESS_LIQUIDITY"
        return {
            "ok": ok,
            "strategyKind": kind,
            "preNlvMicros": s_int(pre_nlv),
            "preElvMicros": s_int(pre_elv),
            "initMarginChangeMicros": s_int(init_change),
            "maintMarginChangeMicros": s_int(maint_change),
            "cashBalanceAfterMicros": s_int(cash_after),
            "equityWithLoanAfterMicros": s_int(elv_after),
            "availableFundsAfterMicros": s_int(avail_after),
            "excessLiquidityAfterMicros": s_int(excess_after),
            "intradayMarginDeficitAfterMicros": s_int(imd_after),
            "rejectCode": code,
        }

    raw_cases = [
        ("regt_01_long_single_zero_req", 50_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 2, [{"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "buy", "ratioQty": 1}], 5_000_000, 2_000_000),
        ("regt_02_vertical_debit_zero_req", 50_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 3, [{"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "buy", "ratioQty": 1}, {"descriptor": desc("O:SPY261218C00605000", "2026-12-18", "C", 605), "side": "sell", "ratioQty": 1}], 2_100_000, 3_900_000),
        ("regt_03_vertical_credit_no_double_count", 10_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 2, [{"descriptor": desc("O:SPY261218P00595000", "2026-12-18", "P", 595), "side": "buy", "ratioQty": 1}, {"descriptor": desc("O:SPY261218P00600000", "2026-12-18", "P", 600), "side": "sell", "ratioQty": 1}], -1_500_000, 2_600_000),
        ("regt_04_iron_condor_one_sided_max_wing", 25_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 2, [
            {"descriptor": desc("O:SPY261218P00580000", "2026-12-18", "P", 580), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00585000", "2026-12-18", "P", 585), "side": "sell", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00615000", "2026-12-18", "C", 615), "side": "sell", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00625000", "2026-12-18", "C", 625), "side": "buy", "ratioQty": 1},
        ], -2_400_000, 5_200_000),
        ("regt_05_calendar_debit_american", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPY270115C00600000", "2027-01-15", "C", 600), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "sell", "ratioQty": 1},
        ], 1_800_000, 2_000_000),
        ("regt_06_diagonal_american_call_protected_credit", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPY270115C00595000", "2027-01-15", "C", 595), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "sell", "ratioQty": 1},
        ], -300_000, 2_000_000),
        ("regt_07_diagonal_american_call_unprotected_width", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 2, [
            {"descriptor": desc("O:SPY270115C00605000", "2027-01-15", "C", 605), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "sell", "ratioQty": 1},
        ], -1_200_000, 2_600_000),
        ("regt_08_diagonal_american_put_unprotected_width", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPY270115P00592000", "2027-01-15", "P", 592), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00600000", "2026-12-18", "P", 600), "side": "sell", "ratioQty": 1},
        ], -2_000_000, 2_000_000),
        ("regt_09_reject_european_time_spread", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPX270115C06000000", "2027-01-15", "C", 6000, 100, "EUROPEAN"), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPX261218C06000000", "2026-12-18", "C", 6000, 100, "EUROPEAN"), "side": "sell", "ratioQty": 1},
        ], 1_500_000, 2_000_000),
        ("regt_10_reject_reverse_expiration_tlong_lt_tshort", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY270115C00600000", "2027-01-15", "C", 600), "side": "sell", "ratioQty": 1},
        ], 500_000, 2_000_000),
        ("regt_11_reject_binary_and_adjusted", 20_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:B1SPY261218C00600000", "2026-12-18", "C", 600, 100, "AMERICAN", True, True), "side": "buy", "ratioQty": 1},
        ], 500_000, 1_000_000),
        ("regt_12_dynamic_multiplier_10_vertical_credit", 10_000_000_000, 0, 0, 0, 0, False, [], 0, None, "OPEN", 3, [
            {"descriptor": desc("O:SPY261218P00595000", "2026-12-18", "P", 595, 10), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00600000", "2026-12-18", "P", 600, 10), "side": "sell", "ratioQty": 1},
        ], -1_400_000, 3_900_000),
        ("regt_13_allow_leaps_25pct_vs_insufficient_bp", 1_000_000_000, 0, 500_000_000, 500_000_000, 200_000_000, True, [{"marketValueMicros": 4_000_000_000, "dteDays": 365, "isStandard": True}], 0, None, "OPEN", 1, [
            {"descriptor": desc("O:SPY261218P00590000", "2026-12-18", "P", 590), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00605000", "2026-12-18", "P", 605), "side": "sell", "ratioQty": 1},
        ], -3_000_000, 2_000_000),
        ("regt_14_finra_4210_intraday_margin_deficit_close_releases", 200_000_000, 100_000_000, 500_000_000, 500_000_000, 0, False, [], 0, None, "CLOSE", 1, [
            {"descriptor": desc("O:SPY261218P00595000", "2026-12-18", "P", 595), "side": "sell", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00600000", "2026-12-18", "P", 600), "side": "buy", "ratioQty": 1},
        ], 1_000_000, 2_000_000),
        ("regt_15_close_iron_condor_releases_max_wing", 5_000_000_000, 0, 2_000_000_000, 2_000_000_000, 0, False, [], 0, None, "CLOSE", 2, [
            {"descriptor": desc("O:SPY261218P00580000", "2026-12-18", "P", 580), "side": "sell", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00585000", "2026-12-18", "P", 585), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00615000", "2026-12-18", "C", 615), "side": "buy", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218C00625000", "2026-12-18", "C", 625), "side": "sell", "ratioQty": 1},
        ], 1_000_000, 5_200_000),
        ("regt_16_close_long_single_ok_zero_req", 10_000_000_000, 0, 0, 0, 0, False, [], 0, None, "CLOSE", 2, [
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "sell", "ratioQty": 1},
        ], -5_000_000, 2_000_000),
        ("regt_17_nlv_vs_elv_short_credit", 11_500_000_000, 0, 500_000_000, 500_000_000, 0, False, [], -1_500_000_000, None, "CLOSE", 1, [
            {"descriptor": desc("O:SPY261218P00595000", "2026-12-18", "P", 595), "side": "sell", "ratioQty": 1},
            {"descriptor": desc("O:SPY261218P00600000", "2026-12-18", "P", 600), "side": "buy", "ratioQty": 1},
        ], 1_500_000, 2_000_000),
        ("regt_18_nlv_vs_elv_long_le9m", 8_000_000_000, 0, 0, 0, 0, False, [{"marketValueMicros": 2_000_000_000, "dteDays": 60, "isStandard": True}], 0, None, "CLOSE", 1, [
            {"descriptor": desc("O:SPY261218C00600000", "2026-12-18", "C", 600), "side": "sell", "ratioQty": 1},
        ], -2_000_000, 1_000_000),
    ]

    out = []
    for cid, cash, stk, ireq, mreq, resv, allow_leaps, leaps, short_mv, long_mv, act, qty, legs, lim, fee in raw_cases:
        expected = eval_whatif(cash, stk, ireq, mreq, resv, allow_leaps, leaps, short_mv, long_mv, act, qty, legs, lim, fee)
        out.append({
            "id": cid,
            "input": {
                "account": {
                    "venue": "LOCAL_SIM",
                    "accountId": "sim-1",
                    "asOfUtcMs": 1_797_000_000_000,
                    "cashBalanceMicros": s_int(cash),
                    "stockMarketValueMicros": s_int(stk),
                    "initialMarginReqMicros": s_int(ireq),
                    "maintenanceMarginReqMicros": s_int(mreq),
                    "openOrderReserveMicros": s_int(resv),
                    "allowLeaps": allow_leaps,
                    "shortOptionsMarketValueMicros": s_int(short_mv),
                    **({"longOptionsMarketValueMicros": s_int(long_mv)} if long_mv is not None else {}),
                    "longOptionsMarketValueEntries": [
                        {**e, "marketValueMicros": s_int(e["marketValueMicros"])} for e in leaps
                    ],
                },
                "action": act,
                "qty": qty,
                "legs": legs,
                "limitNetDebitMicros": s_int(lim),
                "estimatedFeeMicros": s_int(fee),
            },
            "expected": expected,
        })
    by_id = {c["id"]: c["expected"] for c in out}
    assert by_id["regt_14_finra_4210_intraday_margin_deficit_close_releases"]["strategyKind"] == "VERTICAL_CREDIT"
    assert by_id["regt_14_finra_4210_intraday_margin_deficit_close_releases"]["initMarginChangeMicros"] == "-500000000"
    assert by_id["regt_14_finra_4210_intraday_margin_deficit_close_releases"]["excessLiquidityAfterMicros"] == "198000000"
    assert by_id["regt_14_finra_4210_intraday_margin_deficit_close_releases"]["intradayMarginDeficitAfterMicros"] == "0"
    assert by_id["regt_15_close_iron_condor_releases_max_wing"]["strategyKind"] == "IRON_CONDOR"
    assert by_id["regt_15_close_iron_condor_releases_max_wing"]["initMarginChangeMicros"] == "-2000000000"
    assert by_id["regt_16_close_long_single_ok_zero_req"]["strategyKind"] == "LONG_SINGLE"
    assert by_id["regt_16_close_long_single_ok_zero_req"]["ok"] is True
    assert by_id["regt_16_close_long_single_ok_zero_req"]["initMarginChangeMicros"] == "0"
    assert by_id["regt_17_nlv_vs_elv_short_credit"]["preNlvMicros"] == "10000000000"
    assert by_id["regt_17_nlv_vs_elv_short_credit"]["preElvMicros"] == "11500000000"
    assert by_id["regt_18_nlv_vs_elv_long_le9m"]["preNlvMicros"] == "10000000000"
    assert by_id["regt_18_nlv_vs_elv_long_le9m"]["preElvMicros"] == "8000000000"
    return out


def oracle_crr_discrete(
    ctype: str,
    spot: float,
    strike: float,
    t_exp: float,
    rate: float,
    div_yield: float,
    vol: float,
    divs: list[tuple[float, float]],
    steps: int = 200,
) -> float:
    pv0 = sum(amt * math.exp(-rate * t_d) for t_d, amt in divs)
    escrowed = spot - pv0
    dt = t_exp / steps
    dx = vol * math.sqrt(dt)
    u = math.exp(dx)
    d = 1.0 / u
    growth = math.exp((rate - div_yield) * dt)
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
        pv_rem = sum(amt * math.exp(-rate * (t_d - t_i)) for t_d, amt in divs if t_d > t_i)
        for j in range(i + 1):
            hold = disc * (p_u * vals[j] + p_d * vals[j + 1])
            s_cum = escrowed * math.exp((i - 2 * j) * dx) + pv_rem
            exer = (s_cum - strike) if ctype == "call" else (strike - s_cum)
            vals[j] = exer if exer > hold else hold
    return vals[0]


def build_early_assignment_vectors() -> list[dict[str, Any]]:
    raw_cases = [
        ("ea_01_spy_k670_safe", 694.0, 670.0, 10.0 / 365.0, 1.80, 0.045, 0.20, None, None),
        ("ea_02_spy_k660_critical", 694.0, 660.0, 10.0 / 365.0, 1.80, 0.045, 0.20, None, None),
        ("ea_03_spy_k650_critical", 694.0, 650.0, 10.0 / 365.0, 1.80, 0.045, 0.20, None, None),
        ("ea_04_warn_band_explicit_quotes", 694.0, 660.0, 10.0 / 365.0, 1.80, 0.045, 0.20, 1.25, 1.15),
        ("ea_05_safe_high_put_quote", 694.0, 670.0, 10.0 / 365.0, 1.80, 0.045, 0.20, 2.50, 2.40),
        ("ea_06_invalid_negative_div_unavailable", 694.0, 670.0, 10.0 / 365.0, -0.5, 0.045, 0.20, None, None),
    ]
    out = []
    for cid, s, k, t_exp, d, r, sig, p_ask, p_mid in raw_cases:
        if s <= 0 or k <= 0 or t_exp <= 0 or d < 0 or sig <= 0:
            exp = {
                "status": "UNAVAILABLE",
                "preFilterTriggered": False,
                "putReferencePrice": "NaN",
                "strikeCarryCost": "NaN",
                "holdComparisonValue": "NaN",
                "dividendNetAdvantage": "NaN",
                "crrTheoreticalPrice": "NaN",
                "crrExtrinsicBeforeDiv": "NaN",
                "crrConfirmsEarlyExercise": False,
            }
        else:
            t_ex = min(1e-5, t_exp / 1_000.0)
            crr_call = oracle_crr_discrete("call", s, k, t_exp, r, 0.0, sig, [(t_ex, d)], 200)
            if p_ask is not None and p_mid is not None:
                p_ref = min(p_ask, p_mid)
            elif p_ask is not None:
                p_ref = p_ask
            elif p_mid is not None:
                p_ref = p_mid
            else:
                p_ref = oracle_crr_discrete("put", s - d, k, t_exp, r, 0.0, sig, [], 200)
            carry = k * (1.0 - math.exp(-r * t_exp))
            hold_val = p_ref + carry
            status = "CRITICAL_ASSIGNMENT_RISK" if hold_val < d else ("WARN" if hold_val < 1.25 * d else "SAFE")
            ext = crr_call - max(0.0, s - k)
            exp = {
                "status": status,
                "preFilterTriggered": hold_val < 1.5 * d,
                "putReferencePrice": p_ref,
                "strikeCarryCost": carry,
                "holdComparisonValue": hold_val,
                "dividendNetAdvantage": d - hold_val,
                "crrTheoreticalPrice": crr_call,
                "crrExtrinsicBeforeDiv": ext,
                "crrConfirmsEarlyExercise": (ext <= 1e-6 and s > k),
            }
        out.append({
            "id": cid,
            "input": {
                "spot": s,
                "strike": k,
                "timeToExpiryYears": t_exp,
                "dividendAmount": d,
                "riskFreeRate": r,
                "volatility": sig,
                "putAsk": p_ask,
                "putMidOrModel": p_mid,
            },
            "expected": exp,
        })
    return out


def main() -> None:
    payload = {
        "meta": {
            "piece": "EXEC-V2-P1",
            "generator": "tools/gen_exec_v2_core_reference.py",
            "tolerance": 1e-9,
            "microsErrorTolerance": "0",
            "nanEncoding": "NaN",
        },
        "cobAndNbbo": build_cob_vectors(),
        "ibkrFees": build_fee_vectors(),
        "regTMargin": build_regt_vectors(),
        "earlyAssignment": build_early_assignment_vectors(),
    }
    text = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_text(text, encoding="utf-8", newline="\n")
    digest = hashlib.sha256(FIXTURE_PATH.read_bytes()).hexdigest()
    print(f"Wrote {FIXTURE_PATH.relative_to(ROOT)} sha256={digest}")


if __name__ == "__main__":
    main()
