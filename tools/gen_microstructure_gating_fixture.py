#!/usr/bin/env python3
"""
Pieza F2-1 — Oráculo independiente en Python 3 stdlib para:
  - GV-01: L1 OFI (Cont, Kukanov & Stoikov 2014), Queue Imbalance y WMid + antisimetría.
  - GV-02: Clasificador Lee-Ready estricto + CVD con V_unclass y bug binario IEEE-754.
  - GV-03: Price-Aligned Boundary-Safe MLOFI (K <= 5) vs. fallo de conteo fantasma por ranking.
  - GV-04: WOBI por distancia económica en bps (normal vs. ilíquido + invarianza a reescalado).
  - GV-05: Walk-the-Book Execution Cost (equity full, equity partial, opción mult=100, quote fading,
           lado SELL + alerta de concentración L1 > 0.70, escalera de monotonicidad en Q).
  - Políticas de máquina de salud de 7 estados (TTL, warmup, lag y matriz de gating/gobernanza).

Restricciones estrictas:
  - Solo biblioteca estándar de Python (`fractions`, `json`, `math`, `pathlib`, `typing`).
  - Cero red, cero reloj del sistema, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

from fractions import Fraction
import json
import math
from pathlib import Path
from typing import Any


def py_safe_price_cmp(a: float, b: float, tick: float = 0.01) -> int:
    eps = max(1e-9, 1e-4 * tick)
    diff = a - b
    if abs(diff) <= eps:
        return 0
    return 1 if diff > 0.0 else -1


def oracle_l1_ofi_step(
    prev_q: dict[str, float],
    curr_q: dict[str, float],
    tick: float = 0.01,
) -> float | None:
    for q in (prev_q, curr_q):
        bp, bs, ap, asz = q["bidPrice"], q["bidSize"], q["askPrice"], q["askSize"]
        if bp <= 0.0 or ap <= 0.0 or bs < 0.0 or asz < 0.0:
            return None
        if py_safe_price_cmp(bp, ap, tick) >= 0:
            return None

    bid_cmp = py_safe_price_cmp(curr_q["bidPrice"], prev_q["bidPrice"], tick)
    if bid_cmp > 0:
        e_bid = curr_q["bidSize"]
    elif bid_cmp == 0:
        e_bid = curr_q["bidSize"] - prev_q["bidSize"]
    else:
        e_bid = -prev_q["bidSize"]

    ask_cmp = py_safe_price_cmp(curr_q["askPrice"], prev_q["askPrice"], tick)
    if ask_cmp > 0:
        e_ask = -prev_q["askSize"]
    elif ask_cmp == 0:
        e_ask = curr_q["askSize"] - prev_q["askSize"]
    else:
        e_ask = curr_q["askSize"]

    return float(e_bid - e_ask)


def oracle_wmid(q: dict[str, float], tick: float = 0.01) -> float | None:
    bp, bs, ap, asz = q["bidPrice"], q["bidSize"], q["askPrice"], q["askSize"]
    if bp <= 0.0 or ap <= 0.0 or bs < 0.0 or asz < 0.0 or (bs + asz) <= 0.0:
        return None
    if py_safe_price_cmp(bp, ap, tick) >= 0:
        return None
    num = Fraction(str(ap)) * Fraction(str(bs)) + Fraction(str(bp)) * Fraction(str(asz))
    den = Fraction(str(bs)) + Fraction(str(asz))
    return float(num / den)


def oracle_queue_imbalance(q: dict[str, float], tick: float = 0.01) -> float | None:
    bp, bs, ap, asz = q["bidPrice"], q["bidSize"], q["askPrice"], q["askSize"]
    if bp <= 0.0 or ap <= 0.0 or bs < 0.0 or asz < 0.0 or (bs + asz) <= 0.0:
        return None
    if py_safe_price_cmp(bp, ap, tick) >= 0:
        return None
    num = Fraction(str(bs)) - Fraction(str(asz))
    den = Fraction(str(bs)) + Fraction(str(asz))
    return float(num / den)


def build_gv01() -> dict[str, Any]:
    tick = 0.01
    quotes = [
        {"label": "t0", "bidPrice": 50.00, "bidSize": 400.0, "askPrice": 50.02, "askSize": 600.0},
        {"label": "t1", "bidPrice": 50.00, "bidSize": 700.0, "askPrice": 50.02, "askSize": 600.0},
        {"label": "t2", "bidPrice": 50.01, "bidSize": 200.0, "askPrice": 50.02, "askSize": 600.0},
        {"label": "t3", "bidPrice": 50.01, "bidSize": 200.0, "askPrice": 50.03, "askSize": 500.0},
        {"label": "t4", "bidPrice": 50.00, "bidSize": 300.0, "askPrice": 50.03, "askSize": 500.0},
        {"label": "t5", "bidPrice": 50.00, "bidSize": 300.0, "askPrice": 50.02, "askSize": 400.0},
        {"label": "t6_locked", "bidPrice": 50.02, "bidSize": 300.0, "askPrice": 50.02, "askSize": 400.0},
        {"label": "t7_crossed", "bidPrice": 50.03, "bidSize": 300.0, "askPrice": 50.02, "askSize": 400.0},
    ]

    ofi_steps: list[float | None] = [None]
    for idx in range(1, len(quotes)):
        ofi_steps.append(oracle_l1_ofi_step(quotes[idx - 1], quotes[idx], tick))

    cum_ofi_t5 = sum(val for val in ofi_steps[1:6] if val is not None)
    wmid_steps = [oracle_wmid(q, tick) for q in quotes]
    qi_steps = [oracle_queue_imbalance(q, tick) for q in quotes]

    # Reflexión exacta bid <-> ask alrededor de M = 50.00 para probar antisimetría
    mirror_m = 50.0
    reflected_quotes = [
        {
            "label": q["label"],
            "bidPrice": round(2.0 * mirror_m - q["askPrice"], 10),
            "bidSize": q["askSize"],
            "askPrice": round(2.0 * mirror_m - q["bidPrice"], 10),
            "askSize": q["bidSize"],
        }
        for q in quotes
    ]
    reflected_ofi_steps: list[float | None] = [None]
    for idx in range(1, len(reflected_quotes)):
        reflected_ofi_steps.append(
            oracle_l1_ofi_step(reflected_quotes[idx - 1], reflected_quotes[idx], tick)
        )
    reflected_cum_ofi_t5 = sum(val for val in reflected_ofi_steps[1:6] if val is not None)
    reflected_wmid_steps = [oracle_wmid(q, tick) for q in reflected_quotes]
    reflected_qi_steps = [oracle_queue_imbalance(q, tick) for q in reflected_quotes]

    return {
        "tick": tick,
        "quotes": quotes,
        "expected": {
            "ofiSteps": ofi_steps,
            "cumOfiThroughT5": float(cum_ofi_t5),
            "wmidSteps": wmid_steps,
            "wmidT1": wmid_steps[1],
            "queueImbalanceSteps": qi_steps,
        },
        "antisymmetry": {
            "mirrorMid": mirror_m,
            "reflectedQuotes": reflected_quotes,
            "expectedOfiSteps": reflected_ofi_steps,
            "expectedCumOfiThroughT5": float(reflected_cum_ofi_t5),
            "expectedWmidSteps": reflected_wmid_steps,
            "expectedQueueImbalanceSteps": reflected_qi_steps,
        },
    }


def oracle_classify_lee_ready_strict(
    trade_price: float,
    bid_price: float,
    ask_price: float,
    prev_trade_price: float | None,
    quote_healthy: bool,
    is_cancel_or_correction: bool = False,
    tick: float = 0.01,
) -> int:
    if (not quote_healthy) or is_cancel_or_correction:
        return 0
    if trade_price <= 0.0 or bid_price <= 0.0 or ask_price <= 0.0:
        return 0
    if py_safe_price_cmp(bid_price, ask_price, tick) >= 0:
        return 0
    mid = 0.5 * (bid_price + ask_price)
    quote_cmp = py_safe_price_cmp(trade_price, mid, tick)
    if quote_cmp > 0:
        return 1
    if quote_cmp < 0:
        return -1
    if prev_trade_price is None or prev_trade_price <= 0.0:
        return 0
    return py_safe_price_cmp(trade_price, prev_trade_price, tick)


def run_cvd_sequence(trades: list[dict[str, Any]], tick: float = 0.01) -> dict[str, Any]:
    v_buy = Fraction(0)
    v_sell = Fraction(0)
    v_unclass = Fraction(0)
    prev_px: float | None = None
    signs: list[int] = []

    for tr in trades:
        sign = oracle_classify_lee_ready_strict(
            trade_price=tr["tradePrice"],
            bid_price=tr["bidPrice"],
            ask_price=tr["askPrice"],
            prev_trade_price=prev_px,
            quote_healthy=tr["quoteHealthy"],
            is_cancel_or_correction=tr.get("isCancelOrCorrection", False),
            tick=tick,
        )
        signs.append(sign)
        sz = Fraction(str(tr["tradeSize"]))
        if sign == 1:
            v_buy += sz
        elif sign == -1:
            v_sell += sz
        else:
            v_unclass += sz

        if not tr["quoteHealthy"]:
            prev_px = None
        elif not tr.get("isCancelOrCorrection", False) and tr["tradePrice"] > 0.0:
            prev_px = tr["tradePrice"]

    total_vol = v_buy + v_sell + v_unclass
    cvd = v_buy - v_sell
    unclass_share = float(v_unclass / total_vol) if total_vol > 0 else None
    return {
        "signs": signs,
        "vBuy": float(v_buy),
        "vSell": float(v_sell),
        "vUnclass": float(v_unclass),
        "totalVolume": float(total_vol),
        "cvd": float(cvd),
        "unclassifiedShare": unclass_share,
    }


def build_gv02() -> dict[str, Any]:
    tick = 0.01
    raw_ieee754_mid = 0.5 * (50.00 + 50.02)

    base_trades = [
        {"tradePrice": 50.02, "tradeSize": 100.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": False},
        {"tradePrice": 50.01, "tradeSize": 250.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": False},
        {"tradePrice": 50.01, "tradeSize": 150.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": False},
        {"tradePrice": 50.00, "tradeSize": 300.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": False},
        {"tradePrice": 50.02, "tradeSize": 200.0, "bidPrice": 50.02, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": False},
    ]

    with_cancel = base_trades + [
        {"tradePrice": 50.02, "tradeSize": 250.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": True, "isCancelOrCorrection": True},
    ]

    with_unhealthy = base_trades + [
        {"tradePrice": 50.02, "tradeSize": 100.0, "bidPrice": 50.00, "askPrice": 50.02, "quoteHealthy": False, "isCancelOrCorrection": False},
    ]

    return {
        "tick": tick,
        "ieee754MidDiagnostic": {
            "bid": 50.00,
            "ask": 50.02,
            "naiveMid": raw_ieee754_mid,
            "naiveMidStrictlyGreaterThan5001": raw_ieee754_mid > 50.01,
            "safeCmp5001VsNaiveMid": py_safe_price_cmp(50.01, raw_ieee754_mid, tick),
        },
        "trades": base_trades,
        "expected": run_cvd_sequence(base_trades, tick),
        "cancelCorrectionScenario": {
            "trades": with_cancel,
            "expected": run_cvd_sequence(with_cancel, tick),
        },
        "unhealthyQuoteScenario": {
            "trades": with_unhealthy,
            "expected": run_cvd_sequence(with_unhealthy, tick),
        },
    }


def oracle_price_aligned_mlofi(
    prev_bids: list[dict[str, float]],
    prev_asks: list[dict[str, float]],
    curr_bids: list[dict[str, float]],
    curr_asks: list[dict[str, float]],
    tick: float = 0.01,
) -> dict[str, float]:
    pb_map: dict[Fraction, Fraction] = {}
    for lvl in prev_bids:
        p = Fraction(str(lvl["price"]))
        pb_map[p] = pb_map.get(p, Fraction(0)) + Fraction(str(lvl["size"]))

    cb_map: dict[Fraction, Fraction] = {}
    for lvl in curr_bids:
        p = Fraction(str(lvl["price"]))
        cb_map[p] = cb_map.get(p, Fraction(0)) + Fraction(str(lvl["size"]))

    pa_map: dict[Fraction, Fraction] = {}
    for lvl in prev_asks:
        p = Fraction(str(lvl["price"]))
        pa_map[p] = pa_map.get(p, Fraction(0)) + Fraction(str(lvl["size"]))

    ca_map: dict[Fraction, Fraction] = {}
    for lvl in curr_asks:
        p = Fraction(str(lvl["price"]))
        ca_map[p] = ca_map.get(p, Fraction(0)) + Fraction(str(lvl["size"]))

    bid_floor = max(min(pb_map.keys()), min(cb_map.keys()))
    ask_ceil = min(max(pa_map.keys()), max(ca_map.keys()))

    delta_bid = Fraction(0)
    for p in set(pb_map.keys()) | set(cb_map.keys()):
        if p >= bid_floor:
            delta_bid += cb_map.get(p, Fraction(0)) - pb_map.get(p, Fraction(0))

    delta_ask = Fraction(0)
    for p in set(pa_map.keys()) | set(ca_map.keys()):
        if p <= ask_ceil:
            delta_ask += ca_map.get(p, Fraction(0)) - pa_map.get(p, Fraction(0))

    # Diagnóstico explícito del sesgo por ranking (el bug de -3900 que DEBE rechazarse)
    pb_sorted = sorted(prev_bids, key=lambda x: x["price"], reverse=True)
    cb_sorted = sorted(curr_bids, key=lambda x: x["price"], reverse=True)
    pa_sorted = sorted(prev_asks, key=lambda x: x["price"])
    ca_sorted = sorted(curr_asks, key=lambda x: x["price"])
    buggy_rank_mlofi = 0.0
    for k in range(min(len(pb_sorted), len(cb_sorted), len(pa_sorted), len(ca_sorted))):
        b_cmp = py_safe_price_cmp(cb_sorted[k]["price"], pb_sorted[k]["price"], tick)
        eb = cb_sorted[k]["size"] if b_cmp > 0 else (cb_sorted[k]["size"] - pb_sorted[k]["size"] if b_cmp == 0 else -pb_sorted[k]["size"])
        a_cmp = py_safe_price_cmp(ca_sorted[k]["price"], pa_sorted[k]["price"], tick)
        ea = -pa_sorted[k]["size"] if a_cmp > 0 else (ca_sorted[k]["size"] - pa_sorted[k]["size"] if a_cmp == 0 else ca_sorted[k]["size"])
        buggy_rank_mlofi += eb - ea

    return {
        "bidFloor": float(bid_floor),
        "askCeil": float(ask_ceil),
        "deltaBid": float(delta_bid),
        "deltaAsk": float(delta_ask),
        "mlofiAligned": float(delta_bid - delta_ask),
        "rejectedNaiveRankMlofi": float(buggy_rank_mlofi),
    }


def build_gv03() -> dict[str, Any]:
    t0_bids = [
        {"price": 6000.0, "size": 1000.0},
        {"price": 5995.0, "size": 500.0},
        {"price": 5990.0, "size": 800.0},
        {"price": 5985.0, "size": 400.0},
        {"price": 5980.0, "size": 1200.0},
    ]
    t1_bids = [
        {"price": 5995.0, "size": 500.0},
        {"price": 5990.0, "size": 800.0},
        {"price": 5985.0, "size": 400.0},
        {"price": 5980.0, "size": 1200.0},
        {"price": 5975.0, "size": 600.0},
    ]
    t1_bids_huge_l5 = [
        {"price": 5995.0, "size": 500.0},
        {"price": 5990.0, "size": 800.0},
        {"price": 5985.0, "size": 400.0},
        {"price": 5980.0, "size": 1200.0},
        {"price": 5975.0, "size": 999999.0},
    ]
    asks = [
        {"price": 6010.0, "size": 700.0},
        {"price": 6015.0, "size": 900.0},
        {"price": 6020.0, "size": 600.0},
        {"price": 6025.0, "size": 500.0},
        {"price": 6030.0, "size": 1000.0},
    ]
    asks_top_wiped = [
        {"price": 6015.0, "size": 900.0},
        {"price": 6020.0, "size": 600.0},
        {"price": 6025.0, "size": 500.0},
        {"price": 6030.0, "size": 1000.0},
        {"price": 6035.0, "size": 900.0},
    ]

    return {
        "tick": 0.01,
        "t0Bids": t0_bids,
        "t1Bids": t1_bids,
        "asks": asks,
        "expected": oracle_price_aligned_mlofi(t0_bids, asks, t1_bids, asks),
        "l5BoundaryInvariance": {
            "t1BidsHugeL5": t1_bids_huge_l5,
            "expected": oracle_price_aligned_mlofi(t0_bids, asks, t1_bids_huge_l5, asks),
        },
        "askWipeScenario": {
            "t1AsksWiped": asks_top_wiped,
            "expected": oracle_price_aligned_mlofi(t0_bids, asks, t0_bids, asks_top_wiped),
        },
    }


def oracle_wobi_economic_distance(
    bids: list[dict[str, float]],
    asks: list[dict[str, float]],
    lambda_bps: float = 0.05,
) -> dict[str, float]:
    best_bid = max(lvl["price"] for lvl in bids)
    best_ask = min(lvl["price"] for lvl in asks)
    mid = 0.5 * (best_bid + best_ask)

    w_bid = 0.0
    for lvl in bids:
        dist_bps = (abs(lvl["price"] - mid) / mid) * 10_000.0
        w_bid += lvl["size"] * math.exp(-lambda_bps * dist_bps)

    w_ask = 0.0
    for lvl in asks:
        dist_bps = (abs(lvl["price"] - mid) / mid) * 10_000.0
        w_ask += lvl["size"] * math.exp(-lambda_bps * dist_bps)

    wobi_dist = (w_bid - w_ask) / (w_bid + w_ask)
    return {
        "mid": mid,
        "wBid": w_bid,
        "wAsk": w_ask,
        "wobiDist": wobi_dist,
    }


def build_gv04() -> dict[str, Any]:
    bids = [
        {"price": 6000.0, "size": 1000.0},
        {"price": 5995.0, "size": 500.0},
        {"price": 5990.0, "size": 800.0},
        {"price": 5985.0, "size": 400.0},
        {"price": 5980.0, "size": 1200.0},
    ]
    asks_normal = [
        {"price": 6010.0, "size": 700.0},
        {"price": 6015.0, "size": 900.0},
        {"price": 6020.0, "size": 600.0},
        {"price": 6025.0, "size": 500.0},
        {"price": 6030.0, "size": 1000.0},
    ]
    asks_illiquid = [
        {"price": 6010.0, "size": 700.0},
        {"price": 6100.0, "size": 900.0},
        {"price": 6150.0, "size": 600.0},
        {"price": 6200.0, "size": 500.0},
        {"price": 6300.0, "size": 1000.0},
    ]
    lambda_bps = 0.05

    return {
        "lambdaBps": lambda_bps,
        "bids": bids,
        "asksNormal": asks_normal,
        "asksIlliquid": asks_illiquid,
        "expectedNormal": oracle_wobi_economic_distance(bids, asks_normal, lambda_bps),
        "expectedIlliquid": oracle_wobi_economic_distance(bids, asks_illiquid, lambda_bps),
        "rescaleFactors": [0.01, 2.5, 1000.0],
    }


def oracle_walk_the_book(
    side: str,
    bids: list[dict[str, float]],
    asks: list[dict[str, float]],
    target_qty: float,
    contract_multiplier: float,
    fee_bps: float,
    arrival_mid_override: float | None = None,
    max_levels: int = 5,
) -> dict[str, Any]:
    sorted_bids = sorted(bids, key=lambda x: x["price"], reverse=True)[:max_levels]
    sorted_asks = sorted(asks, key=lambda x: x["price"])[:max_levels]
    best_bid = Fraction(str(sorted_bids[0]["price"]))
    best_ask = Fraction(str(sorted_asks[0]["price"]))
    arrival_mid = (
        Fraction(str(arrival_mid_override))
        if arrival_mid_override is not None
        else (best_bid + best_ask) / Fraction(2)
    )

    consumed = sorted_asks if side == "BUY" else sorted_bids
    total_visible_depth = sum(Fraction(str(lvl["size"])) for lvl in consumed)
    l1_conc = Fraction(str(consumed[0]["size"])) / total_visible_depth

    remaining = Fraction(str(target_qty))
    executed = Fraction(0)
    price_qty_sum = Fraction(0)
    for lvl in consumed:
        if remaining <= 0:
            break
        lvl_sz = Fraction(str(lvl["size"]))
        if lvl_sz <= 0:
            continue
        take = min(remaining, lvl_sz)
        executed += take
        price_qty_sum += take * Fraction(str(lvl["price"]))
        remaining -= take

    target_frac = Fraction(str(target_qty))
    mult_frac = Fraction(str(contract_multiplier))
    fee_frac = Fraction(str(fee_bps))

    coverage = executed / target_frac
    executable_full = executed >= target_frac
    is_partial_lower_bound = not executable_full
    vwap = price_qty_sum / executed
    notional = price_qty_sum * mult_frac
    signed_diff = (vwap - arrival_mid) if side == "BUY" else (arrival_mid - vwap)
    slippage_bps = (signed_diff / arrival_mid) * Fraction(10_000)
    total_cost_bps = slippage_bps + fee_frac

    return {
        "executedQty": float(executed),
        "coverage": float(coverage),
        "executableFull": executable_full,
        "vwapPrice": float(vwap),
        "arrivalMidPrice": float(arrival_mid),
        "notionalValue": float(notional),
        "visibleSlippageBps": float(slippage_bps),
        "totalCostBps": float(total_cost_bps),
        "level1ConcentrationRatio": float(l1_conc),
        "isPartialLowerBound": is_partial_lower_bound,
        "highLevel1ConcentrationAlert": float(l1_conc) > 0.70,
    }


def build_gv05() -> dict[str, Any]:
    ggal_bids = [
        {"price": 6000.0, "size": 1000.0},
        {"price": 5995.0, "size": 500.0},
        {"price": 5990.0, "size": 800.0},
        {"price": 5985.0, "size": 400.0},
        {"price": 5980.0, "size": 1200.0},
    ]
    ggal_asks = [
        {"price": 6010.0, "size": 700.0},
        {"price": 6015.0, "size": 900.0},
        {"price": 6020.0, "size": 600.0},
        {"price": 6025.0, "size": 500.0},
        {"price": 6030.0, "size": 1000.0},
    ]
    ggal_asks_faded = ggal_asks[1:]

    opt_bids = [
        {"price": 240.0, "size": 20.0},
        {"price": 235.0, "size": 30.0},
        {"price": 225.0, "size": 50.0},
        {"price": 215.0, "size": 40.0},
        {"price": 200.0, "size": 60.0},
    ]
    opt_asks = [
        {"price": 250.0, "size": 20.0},
        {"price": 255.0, "size": 30.0},
        {"price": 265.0, "size": 50.0},
        {"price": 275.0, "size": 40.0},
        {"price": 290.0, "size": 60.0},
    ]

    conc_bids = [
        {"price": 6000.0, "size": 1600.0},
        {"price": 5995.0, "size": 200.0},
        {"price": 5990.0, "size": 200.0},
    ]
    conc_asks = [
        {"price": 6010.0, "size": 700.0},
        {"price": 6015.0, "size": 900.0},
        {"price": 6020.0, "size": 600.0},
    ]

    case_a = oracle_walk_the_book("BUY", ggal_bids, ggal_asks, 1500.0, 1.0, 60.5)
    case_b = oracle_walk_the_book("BUY", ggal_bids, ggal_asks, 5000.0, 1.0, 60.5)
    case_c = oracle_walk_the_book("BUY", opt_bids, opt_asks, 80.0, 100.0, 80.0)
    case_d = oracle_walk_the_book(
        "BUY",
        ggal_bids,
        ggal_asks_faded,
        1500.0,
        1.0,
        60.5,
        arrival_mid_override=6005.0,
    )
    case_e = oracle_walk_the_book("SELL", conc_bids, conc_asks, 1200.0, 1.0, 60.5)

    ladder_qtys = [100.0, 700.0, 1000.0, 1500.0, 2200.0, 3700.0]
    ladder = [
        {
            "targetQty": q,
            "expected": oracle_walk_the_book("BUY", ggal_bids, ggal_asks, q, 1.0, 60.5),
        }
        for q in ladder_qtys
    ]

    return {
        "caseA_ggalEquityFull": {
            "input": {
                "side": "BUY",
                "bids": ggal_bids,
                "asks": ggal_asks,
                "targetQty": 1500.0,
                "contractMultiplier": 1.0,
                "feeBps": 60.5,
            },
            "expected": case_a,
        },
        "caseB_ggalEquityPartial": {
            "input": {
                "side": "BUY",
                "bids": ggal_bids,
                "asks": ggal_asks,
                "targetQty": 5000.0,
                "contractMultiplier": 1.0,
                "feeBps": 60.5,
            },
            "expected": case_b,
        },
        "caseC_ggalOptionFull": {
            "input": {
                "side": "BUY",
                "bids": opt_bids,
                "asks": opt_asks,
                "targetQty": 80.0,
                "contractMultiplier": 100.0,
                "feeBps": 80.0,
            },
            "expected": case_c,
        },
        "caseD_quoteFadingStress": {
            "input": {
                "side": "BUY",
                "bids": ggal_bids,
                "asks": ggal_asks_faded,
                "targetQty": 1500.0,
                "contractMultiplier": 1.0,
                "feeBps": 60.5,
                "arrivalMidPrice": 6005.0,
            },
            "expected": case_d,
            "slippageDeltaVsCaseABps": case_d["visibleSlippageBps"] - case_a["visibleSlippageBps"],
        },
        "caseE_sellSideHighL1Concentration": {
            "input": {
                "side": "SELL",
                "bids": conc_bids,
                "asks": conc_asks,
                "targetQty": 1200.0,
                "contractMultiplier": 1.0,
                "feeBps": 60.5,
            },
            "expected": case_e,
        },
        "monotonicityLadder": ladder,
    }


def build_feed_policy_reference() -> dict[str, Any]:
    return {
        "warmupPolicies": [
            {"providerId": "TRADIER_WS", "universeId": "US_FULL", "minWarmupMs": 30_000, "minValidUpdates": 20, "maxLagMs": 1_500},
            {"providerId": "TRADIER_WS", "universeId": "ADR_DUAL", "minWarmupMs": 30_000, "minValidUpdates": 20, "maxLagMs": 1_500},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "BYMA_LITE", "minWarmupMs": 60_000, "minValidUpdates": 5, "maxLagMs": 2_500},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "BYMA_OPTIONS", "minWarmupMs": 60_000, "minValidUpdates": 5, "maxLagMs": 2_500},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "GGAL_SPECIALIST", "minWarmupMs": 60_000, "minValidUpdates": 5, "maxLagMs": 2_500},
        ],
        "ttlByUniverseMs": [
            {"providerId": "TRADIER_WS", "universeId": "US_FULL", "instrumentKind": "EQUITY", "ttlMs": 5_000},
            {"providerId": "TRADIER_WS", "universeId": "ADR_DUAL", "instrumentKind": "EQUITY", "ttlMs": 15_000},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "BYMA_LITE", "instrumentKind": "EQUITY", "ttlMs": 30_000},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "GGAL_SPECIALIST", "instrumentKind": "EQUITY", "ttlMs": 30_000},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "BYMA_OPTIONS", "instrumentKind": "OPTION", "ttlMs": 60_000},
            {"providerId": "PRIMARY_XOMS_WS", "universeId": "GGAL_SPECIALIST", "instrumentKind": "OPTION", "ttlMs": 60_000},
            {"providerId": "DATA912_REST", "universeId": "BYMA_LITE", "instrumentKind": "EQUITY", "ttlMs": 25_000},
            {"providerId": "DATA912_REST", "universeId": "BYMA_OPTIONS", "instrumentKind": "OPTION", "ttlMs": 25_000},
        ],
        "lockedOrCrossedPersistenceLimitMs": 2_000,
        "bymaL2MinDepthLevels": 3,
        "governance": {
            "experimentalMetrics": [
                "us_l1_ofi_tradier",
                "us_l1_wmid",
                "us_l1_leeready_cvd",
                "byma_l2_multilevel_ofi_xoms",
                "byma_l2_wobi_dist",
            ],
            "preTradeControls": {
                "feed_health_state": "PRODUCTION",
                "bbo_spread_state": "CONTEXT_ONLY",
                "byma_l2_walk_the_book_cost": "PRODUCTION",
            },
        },
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "microstructure_gating_reference.json"

    payload_obj = {
        "meta": {
            "schemaVersion": 1,
            "piece": "F2-1",
            "oracle": "Independent Python 3 stdlib (fractions + math)",
            "tolerance": 1e-9,
            "goldenVectors": ["GV-01", "GV-02", "GV-03", "GV-04", "GV-05"],
        },
        "gv01": build_gv01(),
        "gv02": build_gv02(),
        "gv03": build_gv03(),
        "gv04": build_gv04(),
        "gv05": build_gv05(),
        "feedPolicy": build_feed_policy_reference(),
    }

    serialized = (
        json.dumps(
            payload_obj,
            allow_nan=False,
            sort_keys=True,
            indent=2,
            ensure_ascii=False,
        )
        + "\n"
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(serialized)


if __name__ == "__main__":
    main()
