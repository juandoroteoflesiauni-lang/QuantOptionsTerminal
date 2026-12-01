#!/usr/bin/env python3
"""
Pieza F2-7 — Oraculo independiente en Python 3 stdlib para el Guardrail Pre-Trade Nivel 1:
  - Walk-the-Book L2 (subyacente mult=1 + opcion BYMA foco mult=100) sin extrapolar niveles.
  - Benchmark CCL Leave-One-Out (mediana ponderada, cotas ejecutables, MAD y outlier > 3 sigma).
  - Compuerta de Iliquidez BYMA_LITE (60 ruedas, sigmaTimeScaled, Yang-Zhang, FHT, Amihud, ADV20).
  - Maquina determinista de overallStatus (CLEAR / CAUTION / BLOCKED / UNAVAILABLE).

Restricciones estrictas:
  - Solo libreria estandar de Python (`argparse`, `hashlib`, `json`, `math`, `pathlib`, `statistics`, `typing`).
  - Cero red, cero reloj del sistema, cero invocacion de codigo TypeScript.
  - Serializacion determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import statistics
from typing import Any

MAD_SCALE = 1.4826
TRADING_DAYS_PER_YEAR = 252.0
MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800
NORMAL_DIST = statistics.NormalDist()


def dedupe_str(seq: list[str]) -> list[str]:
    out: list[str] = []
    for item in seq:
        if item not in out:
            out.append(item)
    return out


def safe_price_cmp(a: float, b: float, tick: float = 0.01) -> int:
    eff_tick = tick if (math.isfinite(tick) and tick > 0.0) else 0.01
    eps = max(1e-9, 1e-4 * eff_tick)
    diff = a - b
    if abs(diff) <= eps:
        return 0
    return 1 if diff > 0.0 else -1


def empty_wtb_side_dto() -> dict[str, Any]:
    return {
        "targetQty": None,
        "executedQty": None,
        "coverage": None,
        "executableFull": False,
        "isPartialLowerBound": False,
        "vwapPrice": None,
        "arrivalMidPrice": None,
        "notionalValue": None,
        "visibleSlippageBps": None,
        "totalCostBps": None,
        "level1ConcentrationRatio": None,
        "level1ConcentrationAlert": False,
    }


def oracle_wtb_side(
    side: str,
    bids: list[dict[str, float]],
    asks: list[dict[str, float]],
    target_qty: float,
    multiplier: float,
    fee_bps: float,
    max_levels: int = 5,
) -> dict[str, Any]:
    norm_bids = sorted([x for x in bids if x["size"] > 0.0], key=lambda x: -x["price"])[:max_levels]
    norm_asks = sorted([x for x in asks if x["size"] > 0.0], key=lambda x: x["price"])[:max_levels]
    arrival_mid = 0.5 * (norm_bids[0]["price"] + norm_asks[0]["price"])
    levels = norm_asks if side == "BUY" else norm_bids

    total_depth = sum(lvl["size"] for lvl in levels)
    l1_conc = levels[0]["size"] / total_depth
    l1_alert = l1_conc > 0.70

    rem = target_qty
    exec_qty = 0.0
    pq_sum = 0.0
    for lvl in levels:
        if rem <= 0.0:
            break
        take = min(rem, lvl["size"])
        exec_qty += take
        pq_sum += take * lvl["price"]
        rem -= take

    coverage = exec_qty / target_qty
    exec_full = exec_qty >= target_qty
    is_partial = not exec_full
    vwap = pq_sum / exec_qty
    notional = pq_sum * multiplier
    signed_diff = (vwap - arrival_mid) if side == "BUY" else (arrival_mid - vwap)
    slip_bps = (signed_diff / arrival_mid) * 10_000.0
    total_cost_bps = slip_bps + fee_bps

    return {
        "targetQty": target_qty,
        "executedQty": exec_qty,
        "coverage": coverage,
        "executableFull": exec_full,
        "isPartialLowerBound": is_partial,
        "vwapPrice": vwap,
        "arrivalMidPrice": arrival_mid,
        "notionalValue": notional,
        "visibleSlippageBps": slip_bps,
        "totalCostBps": total_cost_bps,
        "level1ConcentrationRatio": l1_conc,
        "level1ConcentrationAlert": l1_alert,
    }


def has_positive_depth(bids: list[dict[str, float]], asks: list[dict[str, float]]) -> tuple[bool, float, float]:
    pos_bids = [b for b in bids if b["price"] > 0.0 and b["size"] > 0.0]
    pos_asks = [a for a in asks if a["price"] > 0.0 and a["size"] > 0.0]
    if not pos_bids or not pos_asks:
        return (False, math.nan, math.nan)
    return (True, max(b["price"] for b in pos_bids), min(a["price"] for a in pos_asks))


def oracle_eval_wtb_block(wtb_in: dict[str, Any] | None) -> dict[str, Any]:
    if wtb_in is None:
        return {
            "available": False,
            "sourceProvider": "NONE",
            "feedState": "DISCONNECTED",
            "status": "DISABLED_UNSUPPORTED",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": None,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": ["NO_BOOK_DATA"],
        }

    src = wtb_in["sourceProvider"]
    feed_state = wtb_in["feedState"]
    eq_qty = float(wtb_in.get("equityTargetQty", 1000.0))
    eq_fee = float(wtb_in.get("equityFeeBps", 5.0))
    tick = float(wtb_in.get("tick", 0.01))
    opt_in = wtb_in.get("optionBook")
    opt_sym_hint = opt_in["contractSymbol"] if opt_in is not None else None

    if feed_state in ("STALE", "DISCONNECTED"):
        reasons = ["FEED_NOT_HEALTHY"]
        if src == "DATA912_REST":
            reasons.append("POLLING_OR_DELAYED_SOURCE")
        return {
            "available": False,
            "sourceProvider": src,
            "feedState": feed_state,
            "status": "ABSTAIN",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": opt_sym_hint,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": dedupe_str(reasons),
        }

    if src == "NONE":
        reasons = ["NO_BOOK_DATA"]
        if feed_state != "HEALTHY":
            reasons.append("FEED_NOT_HEALTHY")
        return {
            "available": False,
            "sourceProvider": src,
            "feedState": feed_state,
            "status": "DISABLED_UNSUPPORTED",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": None,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": dedupe_str(reasons),
        }

    if src == "DATA912_REST":
        reasons = ["POLLING_OR_DELAYED_SOURCE", "INSUFFICIENT_DEPTH_COVERAGE"]
        if feed_state != "HEALTHY":
            reasons.append("FEED_NOT_HEALTHY")
        return {
            "available": False,
            "sourceProvider": src,
            "feedState": feed_state,
            "status": "DISABLED_UNSUPPORTED",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": opt_sym_hint,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": dedupe_str(reasons),
        }

    ok_depth, best_bid, best_ask = has_positive_depth(wtb_in["bids"], wtb_in["asks"])
    if not ok_depth:
        reasons = ["INSUFFICIENT_DEPTH_COVERAGE"]
        if feed_state == "DEGRADED":
            reasons.append("FEED_NOT_HEALTHY")
        return {
            "available": False,
            "sourceProvider": src,
            "feedState": feed_state,
            "status": "DISABLED_UNSUPPORTED",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": opt_sym_hint,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": dedupe_str(reasons),
        }

    if safe_price_cmp(best_bid, best_ask, tick) >= 0:
        return {
            "available": False,
            "sourceProvider": src,
            "feedState": feed_state,
            "status": "ABSTAIN",
            "equityTargetQty": None,
            "equityFeeBps": None,
            "buy": empty_wtb_side_dto(),
            "sell": empty_wtb_side_dto(),
            "optionContractSymbol": opt_sym_hint,
            "optionTargetLots": None,
            "optionFeeBps": None,
            "optionContractMultiplier": None,
            "optionBuy": None,
            "optionSell": None,
            "reasonCodes": ["LOCKED_OR_CROSSED_BOOK"],
        }

    buy = oracle_wtb_side("BUY", wtb_in["bids"], wtb_in["asks"], eq_qty, 1.0, eq_fee)
    sell = oracle_wtb_side("SELL", wtb_in["bids"], wtb_in["asks"], eq_qty, 1.0, eq_fee)

    opt_symbol: str | None = None
    opt_lots: float | None = None
    opt_fee: float | None = None
    opt_mult: float | None = None
    opt_buy: dict[str, Any] | None = None
    opt_sell: dict[str, Any] | None = None

    if opt_in is not None:
        opt_ok, opt_bb, opt_ba = has_positive_depth(opt_in["bids"], opt_in["asks"])
        opt_tick = float(opt_in.get("tick", 0.01))
        if opt_ok and safe_price_cmp(opt_bb, opt_ba, opt_tick) < 0:
            opt_symbol = opt_in["contractSymbol"]
            opt_lots = float(opt_in.get("targetLots", 10.0))
            opt_fee = float(opt_in.get("feeBps", 20.0))
            opt_mult = float(opt_in.get("contractMultiplier", 100.0))
            opt_buy = oracle_wtb_side("BUY", opt_in["bids"], opt_in["asks"], opt_lots, opt_mult, opt_fee)
            opt_sell = oracle_wtb_side("SELL", opt_in["bids"], opt_in["asks"], opt_lots, opt_mult, opt_fee)

    sides = [buy, sell] + ([opt_buy, opt_sell] if opt_buy is not None and opt_sell is not None else [])
    reasons: list[str] = []
    if feed_state == "DEGRADED":
        reasons.append("FEED_NOT_HEALTHY")
    if any((not s["executableFull"]) and s["coverage"] < 0.50 for s in sides):
        reasons.append("CRITICAL_DEPTH_LT_50PCT")
    if any(s["isPartialLowerBound"] for s in sides):
        reasons.append("PARTIAL_DEPTH_LOWER_BOUND")
    if any(s["level1ConcentrationAlert"] for s in sides):
        reasons.append("LEVEL1_CONCENTRATION_HIGH")
    if not reasons:
        reasons.append("OK")

    status = "DEGRADED" if (feed_state == "DEGRADED" or any(s["isPartialLowerBound"] for s in sides)) else "VALID"
    return {
        "available": True,
        "sourceProvider": src,
        "feedState": feed_state,
        "status": status,
        "equityTargetQty": eq_qty,
        "equityFeeBps": eq_fee,
        "buy": buy,
        "sell": sell,
        "optionContractSymbol": opt_symbol,
        "optionTargetLots": opt_lots,
        "optionFeeBps": opt_fee,
        "optionContractMultiplier": opt_mult,
        "optionBuy": opt_buy,
        "optionSell": opt_sell,
        "reasonCodes": dedupe_str(reasons),
    }


def py_weighted_median(entries: list[tuple[float, float, str]]) -> float:
    total_w = sum(w for _, w, _ in entries)
    ordered = sorted(entries, key=lambda x: (x[0], x[2]))
    cw = 0.0
    for val, w, _ in ordered:
        cw += w / total_w
        if cw >= 0.5 - 1e-15:
            return val
    return ordered[-1][0]


def oracle_eval_ccl_dto(
    pairs: list[dict[str, Any]],
    as_of_utc_ms: float | None,
    target_symbol: str | None,
) -> dict[str, Any]:
    if as_of_utc_ms is None or not math.isfinite(as_of_utc_ms):
        return {
            "asOfUtcMs": None,
            "targetSymbolExcluded": target_symbol,
            "basketSizeEligible": 0,
            "basketSizeValid": 0,
            "status": "INVALID",
            "weightedMedianCclMid": None,
            "cclExecutableBuyUsd": None,
            "cclExecutableSellUsd": None,
            "madArs": None,
            "robustSigmaArs": None,
            "maxPairSyncLagMs": None,
            "outlierSymbolsExcluded": [],
            "targetImpliedCcl": None,
            "targetLogBasisBps": None,
            "targetIsOutlier": False,
            "reasonCodes": ["INSUFFICIENT_CCL_BASKET_COVERAGE"],
        }

    candidates = [p for p in pairs if target_symbol is None or p["symbol"] != target_symbol]
    valid: list[dict[str, Any]] = []
    for p in candidates:
        if not p["feedHealthy"] or p["isExCorporateAction"]:
            continue
        if p["syncLagMs"] < 0.0 or p["syncLagMs"] > 15_000.0:
            continue
        sp_ars = ((p["priceArsAsk"] - p["priceArsBid"]) / p["priceArsMid"]) * 1e4
        sp_usd = ((p["priceUsdAsk"] - p["priceUsdBid"]) / p["priceUsdMid"]) * 1e4
        if sp_ars + sp_usd > 150.0 + 1e-12:
            continue
        valid.append(
            {
                "symbol": p["symbol"],
                "cclMid": (p["priceArsMid"] * p["conversionRatio"]) / p["priceUsdMid"],
                "cclExecBuyUsd": (p["priceArsAsk"] * p["conversionRatio"]) / p["priceUsdBid"],
                "cclExecSellUsd": (p["priceArsBid"] * p["conversionRatio"]) / p["priceUsdAsk"],
                "weight": p["weight"],
                "syncLagMs": p["syncLagMs"],
            }
        )

    valid.sort(key=lambda x: x["symbol"])
    if len(valid) < 3:
        reasons = ["INSUFFICIENT_CCL_BASKET_COVERAGE"]
        if len(valid) == 0:
            reasons.append("ALL_PAIRS_FILTERED_OUT")
        return {
            "asOfUtcMs": as_of_utc_ms,
            "targetSymbolExcluded": target_symbol,
            "basketSizeEligible": len(candidates),
            "basketSizeValid": len(valid),
            "status": "INVALID",
            "weightedMedianCclMid": None,
            "cclExecutableBuyUsd": None,
            "cclExecutableSellUsd": None,
            "madArs": None,
            "robustSigmaArs": None,
            "maxPairSyncLagMs": None,
            "outlierSymbolsExcluded": [],
            "targetImpliedCcl": None,
            "targetLogBasisBps": None,
            "targetIsOutlier": False,
            "reasonCodes": reasons,
        }

    raw_w = [x["weight"] for x in valid]
    tot_w = sum(raw_w)
    norm_w = [w / tot_w for w in raw_w]

    wmed_mid = py_weighted_median([(valid[i]["cclMid"], norm_w[i], valid[i]["symbol"]) for i in range(len(valid))])
    wmed_buy = py_weighted_median([(valid[i]["cclExecBuyUsd"], norm_w[i], valid[i]["symbol"]) for i in range(len(valid))])
    wmed_sell = py_weighted_median([(valid[i]["cclExecSellUsd"], norm_w[i], valid[i]["symbol"]) for i in range(len(valid))])

    mids = [x["cclMid"] for x in valid]
    med = float(statistics.median(mids))
    mad = float(statistics.median([abs(m - med) for m in mids]))
    rob_sigma = MAD_SCALE * mad
    max_lag = max(x["syncLagMs"] for x in valid)
    outliers = sorted([x["symbol"] for x in valid if rob_sigma > 0.0 and abs(x["cclMid"] - wmed_mid) > 3.0 * rob_sigma])

    target_ccl: float | None = None
    target_basis_bps: float | None = None
    target_outlier = False
    reasons: list[str] = []
    if target_symbol is not None:
        matched = [p for p in pairs if p["symbol"] == target_symbol]
        if matched and matched[0]["feedHealthy"] and not matched[0]["isExCorporateAction"]:
            tp = matched[0]
            target_ccl = (tp["priceArsMid"] * tp["conversionRatio"]) / tp["priceUsdMid"]
            target_basis_bps = math.log(target_ccl / wmed_mid) * 1e4
            target_outlier = rob_sigma > 0.0 and abs(target_ccl - wmed_mid) > 3.0 * rob_sigma
            if target_outlier:
                reasons.append("TARGET_OUTLIER_DETECTED")
        else:
            reasons.append("TARGET_PAIR_MISSING_OR_INVALID")

    status = "VALID" if len(valid) >= 4 else "DEGRADED"
    if status == "DEGRADED":
        reasons.append("INSUFFICIENT_CCL_BASKET_COVERAGE")
    if not reasons:
        reasons.append("OK")

    return {
        "asOfUtcMs": as_of_utc_ms,
        "targetSymbolExcluded": target_symbol,
        "basketSizeEligible": len(candidates),
        "basketSizeValid": len(valid),
        "status": status,
        "weightedMedianCclMid": wmed_mid,
        "cclExecutableBuyUsd": wmed_buy,
        "cclExecutableSellUsd": wmed_sell,
        "madArs": mad,
        "robustSigmaArs": rob_sigma,
        "maxPairSyncLagMs": max_lag,
        "outlierSymbolsExcluded": outliers,
        "targetImpliedCcl": target_ccl,
        "targetLogBasisBps": target_basis_bps,
        "targetIsOutlier": target_outlier,
        "reasonCodes": dedupe_str(reasons),
    }


def oracle_yang_zhang(bars: list[dict[str, float]]) -> tuple[float, float]:
    n = len(bars) - 1
    o = [math.log(bars[i]["open"] / bars[i - 1]["close"]) for i in range(1, len(bars))]
    c = [math.log(bars[i]["close"] / bars[i]["open"]) for i in range(1, len(bars))]
    rs = [
        math.log(bars[i]["high"] / bars[i]["close"]) * math.log(bars[i]["high"] / bars[i]["open"])
        + math.log(bars[i]["low"] / bars[i]["close"]) * math.log(bars[i]["low"] / bars[i]["open"])
        for i in range(1, len(bars))
    ]
    k = 0.34 / (1.34 + (n + 1.0) / (n - 1.0))
    yz_var = statistics.variance(o) + k * statistics.variance(c) + (1.0 - k) * (sum(rs) / n)
    yz_daily = math.sqrt(yz_var)
    return (yz_daily, yz_daily * math.sqrt(TRADING_DAYS_PER_YEAR))


def oracle_abdi_ranaldo(bars: list[dict[str, float]]) -> float:
    m = [0.5 * (math.log(b["high"]) + math.log(b["low"])) for b in bars]
    c = [math.log(b["close"]) for b in bars]
    vals = [2.0 * math.sqrt(max(0.0, (c[t] - m[t]) * (c[t] - m[t + 1]))) for t in range(len(bars) - 1)]
    return float(statistics.mean(vals))


def oracle_corwin_schultz(bars: list[dict[str, float]]) -> float:
    denom = 3.0 - 2.0 * math.sqrt(2.0)
    vals: list[float] = []
    for i in range(1, len(bars)):
        h0, l0, c0 = bars[i - 1]["high"], bars[i - 1]["low"], bars[i - 1]["close"]
        h1, l1 = bars[i]["high"], bars[i]["low"]
        if c0 < l1:
            sh = l1 - c0
            h1 -= sh
            l1 -= sh
        elif c0 > h1:
            sh = c0 - h1
            h1 += sh
            l1 += sh
        beta = math.log(h0 / l0) ** 2 + math.log(h1 / l1) ** 2
        gamma = math.log(max(h0, h1) / min(l0, l1)) ** 2
        alpha = (math.sqrt(2.0 * beta) - math.sqrt(beta)) / denom - math.sqrt(gamma / denom)
        ea = math.exp(alpha)
        vals.append(max(0.0, (2.0 * (ea - 1.0)) / (1.0 + ea)))
    return float(statistics.mean(vals))


def oracle_edge(bars: list[dict[str, float]]) -> float:
    n = len(bars)
    o = [math.log(b["open"]) for b in bars]
    h = [math.log(b["high"]) for b in bars]
    l = [math.log(b["low"]) for b in bars]
    c = [math.log(b["close"]) for b in bars]
    m = [0.5 * (h[i] + l[i]) for i in range(n)]
    k = n - 1
    tau = [1.0 if (h[i] != l[i] or l[i] != c[i - 1]) else 0.0 for i in range(1, n)]
    pt = sum(tau) / k
    po = sum(tau[j] * ((1.0 if o[j + 1] != h[j + 1] else 0.0) + (1.0 if o[j + 1] != l[j + 1] else 0.0)) for j in range(k)) / k
    pc = sum(tau[j] * ((1.0 if c[j] != h[j] else 0.0) + (1.0 if c[j] != l[j] else 0.0)) for j in range(k)) / k
    r1 = [m[i] - o[i] for i in range(1, n)]
    r2 = [o[i] - m[i - 1] for i in range(1, n)]
    r3 = [m[i] - c[i - 1] for i in range(1, n)]
    r4 = [c[i - 1] - m[i - 1] for i in range(1, n)]
    r5 = [o[i] - c[i - 1] for i in range(1, n)]
    m1, m3, m5 = sum(r1) / k, sum(r3) / k, sum(r5) / k
    d1 = [r1[j] - (m1 / pt) * tau[j] for j in range(k)]
    d3 = [r3[j] - (m3 / pt) * tau[j] for j in range(k)]
    d5 = [r5[j] - (m5 / pt) * tau[j] for j in range(k)]
    x1 = [d1[j] * r2[j] + d3[j] * r4[j] for j in range(k)]
    x2 = [d1[j] * r5[j] + d5[j] * r4[j] for j in range(k)]
    e1, e2 = sum(x1) / k, sum(x2) / k
    v1 = sum((x - e1) ** 2 for x in x1) / k
    v2 = sum((x - e2) ** 2 for x in x2) / k
    w1 = v2 / (v1 + v2) if (v1 + v2) > 0.0 else 0.5
    w2 = v1 / (v1 + v2) if (v1 + v2) > 0.0 else 0.5
    return math.sqrt(max(0.0, (-8.0 / (po + pc)) * (w1 * e1 + w2 * e2)))


def oracle_eval_byma_gate_dto(bars: list[dict[str, Any]]) -> dict[str, Any]:
    official = [b for b in bars if b["isOfficialTradingDay"]]
    win = official[-60:] if len(official) > 60 else official
    if len(win) == 0:
        return {
            "windowSessions": 0,
            "tradedDaysCount": 0,
            "tradedDaysFraction": None,
            "missingCalendarBarsCount": 0,
            "zeroReturnTradedDaysFraction": None,
            "sigmaTimeScaledDaily": None,
            "sigmaTimeScaledAnnual": None,
            "yangZhangDaily": None,
            "yangZhangAnnual": None,
            "yangZhangEligible": False,
            "fhtSpreadBps": None,
            "amihudUsdPer1M": None,
            "abdiRanaldoSpread": None,
            "corwinSchultzSpread": None,
            "edgeSpread": None,
            "adv20Usd": None,
            "gateStatus": "ABSTAIN",
            "historicalVolumeProfileStatus": "NO_INTRADAY_HISTORY",
            "historicalVolumeProfile": None,
            "reasonCodes": ["INSUFFICIENT_OBSERVATIONS", "ILLIQUID_GATED"],
        }

    traded_ohlc = [
        {"open": b["open"], "high": b["high"], "low": b["low"], "close": b["close"]}
        for b in win
        if (not b["isMissingBar"]) and b["notionalVolumeArs"] > 0.0
    ]
    traded_cnt = len(traded_ohlc)
    traded_frac = traded_cnt / len(win)

    recent = win[-20:] if len(win) > 20 else win
    missing_cnt = sum(1 for b in recent if b["isMissingBar"])
    adv_vals = [b["notionalVolumeArs"] / b["cclRate"] for b in recent if not b["isMissingBar"]]
    adv20_usd = float(statistics.mean(adv_vals))

    traded_ret_obs = 0
    zero_ret_obs = 0
    nz_rets: list[float] = []
    prev_close: float | None = None
    for b in win:
        if b["isMissingBar"]:
            prev_close = None
            continue
        if prev_close is not None and b["notionalVolumeArs"] > 0.0:
            traded_ret_obs += 1
            if abs(b["close"] - prev_close) <= 1e-12 * max(1.0, prev_close):
                zero_ret_obs += 1
            else:
                nz_rets.append(math.log(b["close"] / prev_close))
        prev_close = b["close"]

    z_frac = zero_ret_obs / traded_ret_obs
    sigma_nz = float(statistics.stdev(nz_rets))
    fht_bps = 2.0 * sigma_nz * NORMAL_DIST.inv_cdf(0.5 * (1.0 + z_frac)) * 1e4
    if fht_bps == -0.0:
        fht_bps = 0.0

    # Time-scaled vol
    traded_idx = [(idx, b["close"]) for idx, b in enumerate(win) if (not b["isMissingBar"]) and b["notionalVolumeArs"] > 0.0]
    ts_rets = [math.log(traded_idx[k][1] / traded_idx[k - 1][1]) for k in range(1, len(traded_idx))]
    ts_dts = [traded_idx[k][0] - traded_idx[k - 1][0] for k in range(1, len(traded_idx))]
    mu_hat = sum(ts_rets) / sum(ts_dts)
    var_dt = sum(((ts_rets[k] - mu_hat * ts_dts[k]) ** 2) / ts_dts[k] for k in range(len(ts_rets))) / (len(ts_rets) - 1)
    ts_daily = math.sqrt(var_dt)
    ts_annual = ts_daily * math.sqrt(TRADING_DAYS_PER_YEAR)

    # Amihud
    ami_ratios: list[float] = []
    p_cl: float | None = None
    for b in win:
        if b["isMissingBar"]:
            p_cl = None
            continue
        if p_cl is not None and b["notionalVolumeArs"] > 0.0:
            vol_m = (b["notionalVolumeArs"] / b["cclRate"]) / 1e6
            ami_ratios.append(abs(b["close"] / p_cl - 1.0) / vol_m)
        p_cl = b["close"]
    amihud = float(statistics.mean(ami_ratios))

    reasons: list[str] = []
    sub_statuses: list[str] = []

    if traded_frac < 0.60:
        sub_statuses.append("ABSTAIN")
        reasons.extend(["LOW_TRADED_DAYS_FRACTION", "ILLIQUID_GATED"])
    elif traded_frac < 0.85:
        sub_statuses.append("DEGRADED")
        reasons.append("LOW_TRADED_DAYS_FRACTION")
    else:
        sub_statuses.append("ENABLED")

    if fht_bps > 350.0:
        sub_statuses.append("ABSTAIN")
        reasons.extend(["HIGH_FHT_SPREAD", "ILLIQUID_GATED"])
    elif fht_bps > 150.0:
        sub_statuses.append("DEGRADED")
        reasons.append("HIGH_FHT_SPREAD")
    else:
        sub_statuses.append("ENABLED")

    if adv20_usd < 25_000.0:
        sub_statuses.append("ABSTAIN")
        reasons.extend(["LOW_ADV20_USD", "ILLIQUID_GATED"])
    elif adv20_usd < 100_000.0:
        sub_statuses.append("DEGRADED")
        reasons.append("LOW_ADV20_USD")
    else:
        sub_statuses.append("ENABLED")

    if missing_cnt > 2:
        sub_statuses.append("ABSTAIN")
        reasons.append("MISSING_CALENDAR_BARS")
    elif missing_cnt > 0:
        sub_statuses.append("DEGRADED")
        reasons.append("MISSING_CALENDAR_BARS")
    else:
        sub_statuses.append("ENABLED")

    gate_status = (
        "ABSTAIN" if "ABSTAIN" in sub_statuses else ("DEGRADED" if "DEGRADED" in sub_statuses else "ENABLED")
    )
    yz_eligible = gate_status == "ENABLED"

    yz_daily: float | None = None
    yz_annual: float | None = None
    ar_sp: float | None = None
    cs_sp: float | None = None
    ed_sp: float | None = None
    out_ts_daily: float | None = ts_daily
    out_ts_annual: float | None = ts_annual

    if yz_eligible:
        yz_daily, yz_annual = oracle_yang_zhang(traded_ohlc)
        ar_sp = oracle_abdi_ranaldo(traded_ohlc)
        cs_sp = oracle_corwin_schultz(traded_ohlc)
        ed_sp = oracle_edge(traded_ohlc)
    elif gate_status == "DEGRADED":
        reasons.append("YANG_ZHANG_BLOCKED_BY_GATE")
    else:
        out_ts_daily = None
        out_ts_annual = None
        reasons.append("YANG_ZHANG_BLOCKED_BY_GATE")

    if not reasons:
        reasons.append("OK")

    return {
        "windowSessions": len(win),
        "tradedDaysCount": traded_cnt,
        "tradedDaysFraction": traded_frac,
        "missingCalendarBarsCount": missing_cnt,
        "zeroReturnTradedDaysFraction": z_frac,
        "sigmaTimeScaledDaily": out_ts_daily,
        "sigmaTimeScaledAnnual": out_ts_annual,
        "yangZhangDaily": yz_daily,
        "yangZhangAnnual": yz_annual,
        "yangZhangEligible": yz_eligible,
        "fhtSpreadBps": fht_bps,
        "amihudUsdPer1M": amihud,
        "abdiRanaldoSpread": ar_sp,
        "corwinSchultzSpread": cs_sp,
        "edgeSpread": ed_sp,
        "adv20Usd": adv20_usd,
        "gateStatus": gate_status,
        "historicalVolumeProfileStatus": "NO_INTRADAY_HISTORY",
        "historicalVolumeProfile": None,
        "reasonCodes": dedupe_str(reasons),
    }


def oracle_eval_guardrail(bridge_in: dict[str, Any]) -> dict[str, Any]:
    raw_sec = bridge_in["asOfUtcSec"]
    valid_sec = raw_sec if (isinstance(raw_sec, int) and 0 <= raw_sec <= MAX_PLAUSIBLE_UTC_SEC) else None
    symbol = bridge_in["symbol"].strip().upper()
    profile = bridge_in["marketProfile"]
    ccl_target = (
        bridge_in["cclTargetSymbol"]
        if "cclTargetSymbol" in bridge_in
        else (symbol if profile == "GGAL_SPECIALIST" else None)
    )
    has_adr = (
        bridge_in["hasAdr"]
        if "hasAdr" in bridge_in
        else (profile == "GGAL_SPECIALIST" or ccl_target is not None)
    )

    wtb_in = bridge_in.get("walkTheBook")
    wtb_has_ev = wtb_in is not None and (
        wtb_in["sourceProvider"] != "NONE"
        or len(wtb_in["bids"]) > 0
        or len(wtb_in["asks"]) > 0
        or wtb_in["feedState"] in ("STALE", "DISCONNECTED")
    )
    ccl_pairs = bridge_in.get("cclBasketPairs") or []
    ccl_has_ev = len(ccl_pairs) > 0
    gate_bars = bridge_in.get("bymaLiteBars") or []
    gate_has_ev = len(gate_bars) > 0

    wtb_dto = oracle_eval_wtb_block(wtb_in)
    ccl_ms = float(valid_sec * 1000) if (ccl_has_ev and valid_sec is not None) else None
    ccl_dto = oracle_eval_ccl_dto(ccl_pairs, ccl_ms, ccl_target)
    gate_dto = oracle_eval_byma_gate_dto(gate_bars)

    gov = {
        "level": "LEVEL_1_PRE_TRADE",
        "executionAuthorized": False,
        "containsExperimentalSignals": False,
    }

    if not wtb_has_ev and not ccl_has_ev and not gate_has_ev:
        return {
            "asOfUtcSec": valid_sec,
            "timestampUnit": "UTC_SECONDS",
            "symbol": symbol,
            "marketProfile": profile,
            "hasAdr": has_adr,
            "overallStatus": "UNAVAILABLE",
            "reasonCodes": ["ALL_BLOCKS_UNAVAILABLE"],
            "walkTheBook": wtb_dto,
            "cclLoo": ccl_dto,
            "bymaLiteGate": gate_dto,
            "governance": gov,
        }

    req_bimon = profile == "GGAL_SPECIALIST" or has_adr
    reasons: list[str] = []
    blocked = False
    caution = False

    if wtb_has_ev and wtb_dto["feedState"] in ("STALE", "DISCONNECTED"):
        blocked = True
        reasons.append("FEED_STALE_OR_DISCONNECTED")
    if wtb_has_ev and "LOCKED_OR_CROSSED_BOOK" in wtb_dto["reasonCodes"]:
        blocked = True
        reasons.append("FEED_STALE_OR_DISCONNECTED")

    if gate_dto["gateStatus"] == "ABSTAIN":
        blocked = True
        reasons.append("BYMA_LITE_GATE_ABSTAIN")

    if wtb_dto["status"] in ("VALID", "DEGRADED"):
        eq_crit = (
            (not wtb_dto["buy"]["executableFull"] and wtb_dto["buy"]["coverage"] < 0.50)
            or (not wtb_dto["sell"]["executableFull"] and wtb_dto["sell"]["coverage"] < 0.50)
        )
        if eq_crit:
            blocked = True
            reasons.append("WTB_CRITICAL_COVERAGE_LT_50PCT")

    if ccl_dto["status"] == "INVALID" and req_bimon:
        blocked = True
        reasons.append("CCL_LOO_INVALID_FOR_BIMONETARY")

    if wtb_dto["status"] in ("DEGRADED", "DISABLED_UNSUPPORTED"):
        caution = True
        reasons.append("WTB_DEGRADED_OR_UNSUPPORTED")

    eval_sides: list[dict[str, Any]] = []
    if wtb_dto["status"] in ("VALID", "DEGRADED"):
        eval_sides.extend([wtb_dto["buy"], wtb_dto["sell"]])
        if wtb_dto["optionBuy"] is not None:
            eval_sides.append(wtb_dto["optionBuy"])
        if wtb_dto["optionSell"] is not None:
            eval_sides.append(wtb_dto["optionSell"])

    if any(s["isPartialLowerBound"] for s in eval_sides):
        caution = True
        reasons.append("WTB_PARTIAL_LOWER_BOUND")
    if any(s["level1ConcentrationAlert"] for s in eval_sides):
        caution = True
        reasons.append("WTB_LEVEL1_CONCENTRATION_GT_70PCT")

    if ccl_dto["status"] == "DEGRADED" or ((not req_bimon) and ccl_dto["status"] == "INVALID"):
        caution = True
        reasons.append("CCL_LOO_DEGRADED")
    if ccl_dto["targetIsOutlier"]:
        caution = True
        reasons.append("CCL_TARGET_OUTLIER_GT_3SIGMA")

    if gate_dto["gateStatus"] == "DEGRADED":
        caution = True
        reasons.append("BYMA_LITE_GATE_DEGRADED")

    if blocked:
        overall = "BLOCKED"
    elif caution:
        overall = "CAUTION"
    else:
        overall = "CLEAR"
        reasons.append("OK")

    return {
        "asOfUtcSec": valid_sec,
        "timestampUnit": "UTC_SECONDS",
        "symbol": symbol,
        "marketProfile": profile,
        "hasAdr": has_adr,
        "overallStatus": overall,
        "reasonCodes": dedupe_str(reasons),
        "walkTheBook": wtb_dto,
        "cclLoo": ccl_dto,
        "bymaLiteGate": gate_dto,
        "governance": gov,
    }


def make_pair(
    symbol: str,
    ccl_target: float,
    weight: float,
    conversion_ratio: float,
    usd_mid: float,
    ars_mid_override: float | None = None,
    half_spread_bps_leg: float = 20.0,
    sync_lag_ms: float = 800.0,
) -> dict[str, Any]:
    ars_mid = ars_mid_override if ars_mid_override is not None else (ccl_target * usd_mid) / conversion_ratio
    frac = half_spread_bps_leg / 1e4
    return {
        "symbol": symbol,
        "priceArsBid": ars_mid * (1.0 - frac),
        "priceArsAsk": ars_mid * (1.0 + frac),
        "priceArsMid": ars_mid,
        "priceUsdBid": usd_mid * (1.0 - frac),
        "priceUsdAsk": usd_mid * (1.0 + frac),
        "priceUsdMid": usd_mid,
        "conversionRatio": conversion_ratio,
        "weight": weight,
        "syncLagMs": sync_lag_ms,
        "feedHealthy": True,
        "isExCorporateAction": False,
    }


def make_60_bars(mode: str) -> list[dict[str, Any]]:
    bars: list[dict[str, Any]] = []
    pattern = [
        0.015, -0.018, 0.021, -0.012, 0.019, -0.022, 0.014, -0.016, 0.025, -0.019,
        0.011, -0.014, 0.017, -0.020, 0.013, -0.015, 0.022, -0.018, 0.016, -0.011,
    ]
    price = 1000.0
    ccl = 1200.0
    for i in range(60):
        date_iso = f"2025-0{(i // 20) + 1:d}-{(i % 20) + 1:02d}"
        ret = pattern[i % len(pattern)]
        if mode == "ENABLED":
            o_px = price * (1.0 + 0.25 * ret)
            c_px = price * math.exp(ret)
            h_px = max(o_px, c_px) * 1.012
            l_px = min(o_px, c_px) * 0.988
            bars.append(
                {
                    "dateIso": date_iso,
                    "open": round(o_px, 6),
                    "high": round(h_px, 6),
                    "low": round(l_px, 6),
                    "close": round(c_px, 6),
                    "notionalVolumeArs": 240_000_000.0,
                    "cclRate": ccl,
                    "isOfficialTradingDay": True,
                    "isMissingBar": False,
                }
            )
            price = round(c_px, 6)
        elif mode == "DEGRADED_75PCT":
            if (i % 4) == 2:
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": price,
                        "high": price,
                        "low": price,
                        "close": price,
                        "notionalVolumeArs": 0.0,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
            else:
                o_px = price * (1.0 + 0.20 * ret)
                c_px = price * math.exp(ret)
                h_px = max(o_px, c_px) * 1.015
                l_px = min(o_px, c_px) * 0.985
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": round(o_px, 6),
                        "high": round(h_px, 6),
                        "low": round(l_px, 6),
                        "close": round(c_px, 6),
                        "notionalVolumeArs": 96_000_000.0,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
                price = round(c_px, 6)
        elif mode == "ABSTAIN_ILLIQUID":
            if (i % 2) == 1:
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": price,
                        "high": price,
                        "low": price,
                        "close": price,
                        "notionalVolumeArs": 0.0,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
            else:
                is_zero_ret = (i % 4) == 0 and i > 0
                c_px = price if is_zero_ret else round(price * math.exp(ret), 6)
                o_px = price
                h_px = max(o_px, c_px) * 1.01
                l_px = min(o_px, c_px) * 0.99
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": round(o_px, 6),
                        "high": round(h_px, 6),
                        "low": round(l_px, 6),
                        "close": c_px,
                        "notionalVolumeArs": 28_800_000.0,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
                price = c_px
    return bars


def build_cases() -> dict[str, Any]:
    as_of_sec = 1_764_345_600

    clean_basket = [
        make_pair("GGAL", 1210.0, 10.0, 10.0, 50.0, sync_lag_ms=400.0),
        make_pair("YPFD", 1205.0, 8.0, 1.0, 30.0, sync_lag_ms=600.0),
        make_pair("PAMP", 1200.0, 5.0, 25.0, 60.0, sync_lag_ms=900.0),
        make_pair("BMA", 1220.0, 4.0, 10.0, 70.0, sync_lag_ms=1100.0),
        make_pair("CEPU", 1212.0, 3.0, 10.0, 14.0, sync_lag_ms=1000.0),
        make_pair("SUPV", 1229.166667, 1.5, 5.0, 12.0, ars_mid_override=2950.0, sync_lag_ms=1400.0),
    ]

    bbar_outlier_basket = [
        make_pair("GGAL", 1210.0, 10.0, 10.0, 50.0, sync_lag_ms=400.0),
        make_pair("YPFD", 1205.0, 8.0, 1.0, 30.0, sync_lag_ms=600.0),
        make_pair("PAMP", 1200.0, 5.0, 25.0, 60.0, sync_lag_ms=900.0),
        make_pair("BMA", 1220.0, 4.0, 10.0, 70.0, sync_lag_ms=1100.0),
        make_pair("BBAR", 1110.0, 2.0, 3.0, 12.0, sync_lag_ms=1200.0),
        make_pair("SUPV", 1229.166667, 1.5, 5.0, 12.0, ars_mid_override=2950.0, sync_lag_ms=1400.0),
    ]

    bars_enabled = make_60_bars("ENABLED")
    bars_degraded = make_60_bars("DEGRADED_75PCT")
    bars_abstain = make_60_bars("ABSTAIN_ILLIQUID")

    deep_eq_bids = [
        {"price": 6048.0, "size": 500.0},
        {"price": 6046.0, "size": 450.0},
        {"price": 6044.0, "size": 400.0},
        {"price": 6042.0, "size": 350.0},
        {"price": 6040.0, "size": 300.0},
    ]
    deep_eq_asks = [
        {"price": 6052.0, "size": 500.0},
        {"price": 6054.0, "size": 450.0},
        {"price": 6056.0, "size": 400.0},
        {"price": 6058.0, "size": 350.0},
        {"price": 6060.0, "size": 300.0},
    ]
    deep_opt_bids = [
        {"price": 412.0, "size": 10.0},
        {"price": 410.0, "size": 10.0},
        {"price": 408.0, "size": 8.0},
        {"price": 406.0, "size": 7.0},
        {"price": 404.0, "size": 5.0},
    ]
    deep_opt_asks = [
        {"price": 416.0, "size": 10.0},
        {"price": 418.0, "size": 10.0},
        {"price": 420.0, "size": 8.0},
        {"price": 422.0, "size": 7.0},
        {"price": 424.0, "size": 5.0},
    ]

    raw_cases: dict[str, dict[str, Any]] = {
        "case1_ggalSpecialistClear": {
            "asOfUtcSec": as_of_sec,
            "symbol": "GGAL",
            "marketProfile": "GGAL_SPECIALIST",
            "hasAdr": True,
            "cclTargetSymbol": "GGAL",
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "HEALTHY",
                "bids": deep_eq_bids,
                "asks": deep_eq_asks,
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
                "optionBook": {
                    "contractSymbol": "GFGC6000DI",
                    "bids": deep_opt_bids,
                    "asks": deep_opt_asks,
                    "targetLots": 10,
                    "feeBps": 20.0,
                    "contractMultiplier": 100,
                },
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_enabled,
        },
        "case2_ggalSpecialistCautionL1ConcAndPartial74": {
            "asOfUtcSec": as_of_sec,
            "symbol": "GGAL",
            "marketProfile": "GGAL_SPECIALIST",
            "hasAdr": True,
            "cclTargetSymbol": "GGAL",
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "HEALTHY",
                "bids": [
                    {"price": 6048.0, "size": 750.0},
                    {"price": 6046.0, "size": 100.0},
                    {"price": 6044.0, "size": 60.0},
                    {"price": 6042.0, "size": 50.0},
                    {"price": 6040.0, "size": 40.0},
                ],
                "asks": [
                    {"price": 6052.0, "size": 590.0},
                    {"price": 6054.0, "size": 50.0},
                    {"price": 6056.0, "size": 40.0},
                    {"price": 6058.0, "size": 30.0},
                    {"price": 6060.0, "size": 30.0},
                ],
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_enabled,
        },
        "case3a_ggalSpecialistBlockedCriticalCoverageLt50": {
            "asOfUtcSec": as_of_sec,
            "symbol": "GGAL",
            "marketProfile": "GGAL_SPECIALIST",
            "hasAdr": True,
            "cclTargetSymbol": "GGAL",
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "HEALTHY",
                "bids": deep_eq_bids,
                "asks": [
                    {"price": 6052.0, "size": 150.0},
                    {"price": 6054.0, "size": 100.0},
                    {"price": 6056.0, "size": 70.0},
                    {"price": 6058.0, "size": 40.0},
                    {"price": 6060.0, "size": 20.0},
                ],
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_enabled,
        },
        "case3b_ggalSpecialistBlockedStaleFeed": {
            "asOfUtcSec": as_of_sec,
            "symbol": "GGAL",
            "marketProfile": "GGAL_SPECIALIST",
            "hasAdr": True,
            "cclTargetSymbol": "GGAL",
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "STALE",
                "bids": deep_eq_bids,
                "asks": deep_eq_asks,
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_enabled,
        },
        "case4_bymaFullCautionBbarOutlierAndData912Rest": {
            "asOfUtcSec": as_of_sec,
            "symbol": "BBAR",
            "marketProfile": "BYMA_FULL",
            "hasAdr": True,
            "cclTargetSymbol": "BBAR",
            "walkTheBook": {
                "sourceProvider": "DATA912_REST",
                "feedState": "HEALTHY",
                "bids": [],
                "asks": [],
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": bbar_outlier_basket,
            "bymaLiteBars": bars_enabled,
        },
        "case5_bymaLiteCautionDegraded75PctDays": {
            "asOfUtcSec": as_of_sec,
            "symbol": "SEMI",
            "marketProfile": "BYMA_LITE",
            "hasAdr": False,
            "cclTargetSymbol": None,
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "HEALTHY",
                "bids": deep_eq_bids,
                "asks": deep_eq_asks,
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_degraded,
        },
        "case6_bymaLiteBlockedAbstainIlliquid": {
            "asOfUtcSec": as_of_sec,
            "symbol": "INVJ",
            "marketProfile": "BYMA_LITE",
            "hasAdr": False,
            "cclTargetSymbol": None,
            "walkTheBook": {
                "sourceProvider": "DATA912_REST",
                "feedState": "HEALTHY",
                "bids": [],
                "asks": [],
            },
            "cclBasketPairs": clean_basket,
            "bymaLiteBars": bars_abstain,
        },
        "case7_bimonetaryBlockedInsufficientCclBasket": {
            "asOfUtcSec": as_of_sec,
            "symbol": "GGAL",
            "marketProfile": "BYMA_FULL",
            "hasAdr": True,
            "cclTargetSymbol": "GGAL",
            "walkTheBook": {
                "sourceProvider": "PRIMARY_XOMS_WS",
                "feedState": "HEALTHY",
                "bids": deep_eq_bids,
                "asks": deep_eq_asks,
                "equityTargetQty": 1000,
                "equityFeeBps": 5.0,
            },
            "cclBasketPairs": clean_basket[:3],
            "bymaLiteBars": bars_enabled,
        },
        "case8_allAbsentUnavailable": {
            "asOfUtcSec": -1,
            "symbol": "UNKNOWN",
            "marketProfile": "BYMA_LITE",
            "hasAdr": False,
            "cclTargetSymbol": None,
            "walkTheBook": None,
            "cclBasketPairs": [],
            "bymaLiteBars": [],
        },
    }

    evaluated: dict[str, Any] = {}
    for key, inp in raw_cases.items():
        evaluated[key] = {
            "input": inp,
            "expected": oracle_eval_guardrail(inp),
        }

    return {"guardrailCases": evaluated}


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate F2-7 Pre-Trade Guardrail reference fixture.")
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional output path (defaults to fixtures/pretrade_guardrail_reference.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = _parse_args(argv)
    repo_root = Path(__file__).resolve().parent.parent
    out_path = args.out if args.out is not None else (repo_root / "fixtures" / "pretrade_guardrail_reference.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    payload = build_cases()
    canonical_payload = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    payload_sha256 = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    document = {
        "schemaVersion": "pretrade-guardrail-reference-v1",
        "generator": "tools/gen_pretrade_guardrail_fixture.py",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }

    serialized = json.dumps(document, indent=2, sort_keys=True, allow_nan=False) + "\n"
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(serialized)
    print(f"Wrote {out_path} (sha256={payload_sha256}, cases={len(payload['guardrailCases'])})")


if __name__ == "__main__":
    main()
