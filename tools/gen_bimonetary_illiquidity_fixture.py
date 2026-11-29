#!/usr/bin/env python3
"""
Pieza F2-2 — Oráculo independiente en Python 3 stdlib para:
  - GV-06: Econometría bimonetaria Leave-One-Out (CCL mediana ponderada, cotas ejecutables,
           banda MAD, outliers, tope de concentración, shock de retornos y varianza log).
  - GV-07: Compuerta de iliquidez BYMA_LITE y estimadores EOD: Yang-Zhang (2000),
           Amihud (2002) en USD CCL, Abdi & Ranaldo (2017) 2-day, Corwin & Schultz (2012)
           con ajuste overnight, EDGE (Ardia, Guidotti & Kroencke 2024), FHT (2017)
           y volatilidad insesgada escalada por tiempo entre trades (sigmaTimeScaled).

Restricciones estrictas:
  - Solo librería estándar de Python (`hashlib`, `json`, `math`, `pathlib`, `statistics`).
  - Cero red, cero reloj actual, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import statistics
from typing import Any

MAD_SCALE = 1.4826
TRADING_DAYS_PER_YEAR = 252.0
NORMAL_DIST = statistics.NormalDist()


def py_weighted_median(entries: list[tuple[float, float, str]]) -> float:
    total_w = sum(w for _, w, _ in entries)
    ordered = sorted(entries, key=lambda x: (x[0], x[2]))
    cw = 0.0
    for val, w, _ in ordered:
        cw += w / total_w
        if cw >= 0.5 - 1e-15:
            return val
    return ordered[-1][0]


def py_cap_weights(raw_weights: list[float], max_share: float | None) -> list[float]:
    total = sum(raw_weights)
    w = [x / total for x in raw_weights]
    if max_share is None:
        return w
    n = len(w)
    pinned = [False] * n
    for _ in range(n):
        changed = False
        for i in range(n):
            if not pinned[i] and w[i] > max_share + 1e-15:
                pinned[i] = True
                w[i] = max_share
                changed = True
        if not changed:
            break
        pinned_cnt = sum(1 for p in pinned if p)
        free_raw = sum(raw_weights[i] for i in range(n) if not pinned[i])
        rem = max(0.0, 1.0 - pinned_cnt * max_share)
        if free_raw <= 0.0:
            break
        for i in range(n):
            if not pinned[i]:
                w[i] = (raw_weights[i] / free_raw) * rem
    return w


def py_mad(values: list[float]) -> float:
    med = statistics.median(values)
    return float(statistics.median([abs(v - med) for v in values]))


def make_pair(
    symbol: str,
    ccl_target: float,
    weight: float,
    conversion_ratio: float,
    usd_mid: float,
    ars_mid_override: float | None = None,
    half_spread_bps_leg: float = 20.0,
    sync_lag_ms: float = 800.0,
    feed_healthy: bool = True,
    is_ex_corp: bool = False,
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
        "feedHealthy": feed_healthy,
        "isExCorporateAction": is_ex_corp,
    }


def oracle_eval_ccl(
    pairs: list[dict[str, Any]],
    target_symbol: str | None,
    max_sync_lag_ms: float = 15_000.0,
    max_combined_spread_bps: float = 150.0,
    max_weight_share: float | None = None,
) -> dict[str, Any]:
    candidates = [p for p in pairs if target_symbol is None or p["symbol"] != target_symbol]
    valid: list[dict[str, Any]] = []
    for p in candidates:
        if not p["feedHealthy"] or p["isExCorporateAction"]:
            continue
        if p["syncLagMs"] < 0.0 or p["syncLagMs"] > max_sync_lag_ms:
            continue
        if (
            p["priceArsMid"] <= 0.0
            or p["priceUsdMid"] <= 0.0
            or p["conversionRatio"] <= 0.0
            or p["weight"] <= 0.0
        ):
            continue
        if (
            p["priceArsBid"] <= 0.0
            or p["priceArsAsk"] <= p["priceArsBid"]
            or p["priceUsdBid"] <= 0.0
            or p["priceUsdAsk"] <= p["priceUsdBid"]
        ):
            continue
        sp_ars = ((p["priceArsAsk"] - p["priceArsBid"]) / p["priceArsMid"]) * 1e4
        sp_usd = ((p["priceUsdAsk"] - p["priceUsdBid"]) / p["priceUsdMid"]) * 1e4
        if sp_ars + sp_usd > max_combined_spread_bps + 1e-12:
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
        return {
            "status": "INVALID",
            "basketSizeEligible": len(candidates),
            "basketSizeValid": len(valid),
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
        }

    capped_w = py_cap_weights([x["weight"] for x in valid], max_weight_share)
    wmed_mid = py_weighted_median([(valid[i]["cclMid"], capped_w[i], valid[i]["symbol"]) for i in range(len(valid))])
    wmed_buy = py_weighted_median([(valid[i]["cclExecBuyUsd"], capped_w[i], valid[i]["symbol"]) for i in range(len(valid))])
    wmed_sell = py_weighted_median([(valid[i]["cclExecSellUsd"], capped_w[i], valid[i]["symbol"]) for i in range(len(valid))])
    mad = py_mad([x["cclMid"] for x in valid])
    rob_sigma = MAD_SCALE * mad
    max_lag = max(x["syncLagMs"] for x in valid)
    outliers = sorted(
        [x["symbol"] for x in valid if rob_sigma > 0.0 and abs(x["cclMid"] - wmed_mid) > 3.0 * rob_sigma]
    )

    target_ccl: float | None = None
    target_basis_bps: float | None = None
    target_is_outlier = False
    if target_symbol is not None:
        matched = [p for p in pairs if p["symbol"] == target_symbol]
        if matched and matched[0]["feedHealthy"] and not matched[0]["isExCorporateAction"]:
            tp = matched[0]
            target_ccl = (tp["priceArsMid"] * tp["conversionRatio"]) / tp["priceUsdMid"]
            target_basis_bps = math.log(target_ccl / wmed_mid) * 1e4
            target_is_outlier = rob_sigma > 0.0 and abs(target_ccl - wmed_mid) > 3.0 * rob_sigma

    status = "VALID" if len(valid) >= 4 else "DEGRADED"
    return {
        "status": status,
        "basketSizeEligible": len(candidates),
        "basketSizeValid": len(valid),
        "weightedMedianCclMid": wmed_mid,
        "cclExecutableBuyUsd": wmed_buy,
        "cclExecutableSellUsd": wmed_sell,
        "madArs": mad,
        "robustSigmaArs": rob_sigma,
        "maxPairSyncLagMs": max_lag,
        "outlierSymbolsExcluded": outliers,
        "targetImpliedCcl": target_ccl,
        "targetLogBasisBps": target_basis_bps,
        "targetIsOutlier": target_is_outlier,
        "cappedWeights": capped_w,
    }


def build_gv06() -> dict[str, Any]:
    basket = [
        make_pair("GGAL", 1210.0, 10.0, 10.0, 50.0, sync_lag_ms=400.0),
        make_pair("YPFD", 1205.0, 8.0, 1.0, 30.0, sync_lag_ms=600.0),
        make_pair("PAMP", 1200.0, 5.0, 25.0, 60.0, sync_lag_ms=900.0),
        make_pair("BMA", 1220.0, 4.0, 10.0, 70.0, sync_lag_ms=1100.0),
        make_pair("BBAR", 1110.0, 2.0, 3.0, 12.0, sync_lag_ms=1200.0),
        make_pair("SUPV", 1229.166667, 1.5, 5.0, 12.0, ars_mid_override=2950.0, sync_lag_ms=1400.0),
    ]

    degraded_4_pairs = basket[:4]  # Excluding GGAL -> 3 valid pairs -> DEGRADED
    invalid_3_pairs = basket[:3]   # Excluding GGAL -> 2 valid pairs -> INVALID

    # Bimonetary shock decomposition
    r_usd, r_ccl, r_basis = -0.10, 0.15, -0.02
    exact_ret = (1.0 + r_usd) * (1.0 + r_ccl) * (1.0 + r_basis) - 1.0
    linear_ret = r_usd + r_ccl + r_basis
    cross_err = r_usd * r_ccl + r_usd * r_basis + r_ccl * r_basis + r_usd * r_ccl * r_basis

    # Log variance decomposition
    s_usd, s_ccl, s_bas = 0.032, 0.018, 0.008
    rho_uc, rho_ub, rho_cb = -0.60, 0.0, 0.0
    naive_var = s_usd**2 + s_ccl**2 + s_bas**2
    cov_uc = rho_uc * s_usd * s_ccl
    exact_var = naive_var + 2.0 * cov_uc
    exact_sig = math.sqrt(exact_var)
    naive_sig = math.sqrt(naive_var)

    # Full 3-correlation case
    rho_ub2, rho_cb2 = -0.25, 0.30
    cov_ub2 = rho_ub2 * s_usd * s_bas
    cov_cb2 = rho_cb2 * s_ccl * s_bas
    exact_var2 = naive_var + 2.0 * (cov_uc + cov_ub2 + cov_cb2)
    exact_sig2 = math.sqrt(exact_var2)

    # Projected zone ARS decomposition example
    zone_usd_0, zone_usd_1 = 50.0, 45.0
    ccl_0, ccl_1 = 1200.0, 1380.0
    basis_0, basis_1 = 0.0, -0.02
    ratio = 10.0
    proj_0 = (zone_usd_0 / ratio) * ccl_0 * (1.0 + basis_0)
    proj_1 = (zone_usd_1 / ratio) * ccl_1 * (1.0 + basis_1)
    zr_usd = zone_usd_1 / zone_usd_0 - 1.0
    zr_ccl = ccl_1 / ccl_0 - 1.0
    zr_bas = (1.0 + basis_1) / (1.0 + basis_0) - 1.0
    z_exact = (1.0 + zr_usd) * (1.0 + zr_ccl) * (1.0 + zr_bas) - 1.0
    z_resid = zr_usd * zr_ccl + zr_usd * zr_bas + zr_ccl * zr_bas + zr_usd * zr_ccl * zr_bas

    return {
        "asOfUtcMs": 1_732_000_000_000,
        "basket": basket,
        "looGgal": oracle_eval_ccl(basket, "GGAL"),
        "globalFull": oracle_eval_ccl(basket, None),
        "looBbar": oracle_eval_ccl(basket, "BBAR"),
        "globalCappedMax030": oracle_eval_ccl(basket, None, max_weight_share=0.30),
        "degraded3ValidLooGgal": {
            "pairs": degraded_4_pairs,
            "expected": oracle_eval_ccl(degraded_4_pairs, "GGAL"),
        },
        "invalid2ValidLooGgal": {
            "pairs": invalid_3_pairs,
            "expected": oracle_eval_ccl(invalid_3_pairs, "GGAL"),
        },
        "bimonetaryReturnShock": {
            "input": {"rUsd": r_usd, "rCcl": r_ccl, "rBasis": r_basis},
            "expected": {
                "exactReturn": exact_ret,
                "linearApproximation": linear_ret,
                "crossTermsError": cross_err,
                "crossTermsErrorBps": cross_err * 1e4,
            },
        },
        "bimonetaryLogVariance": {
            "baseCase": {
                "input": {
                    "sigmaUsd": s_usd,
                    "sigmaCcl": s_ccl,
                    "sigmaBasis": s_bas,
                    "rhoUsdCcl": rho_uc,
                    "rhoUsdBasis": rho_ub,
                    "rhoCclBasis": rho_cb,
                },
                "expected": {
                    "exactVariance": exact_var,
                    "naiveVariance": naive_var,
                    "exactSigma": exact_sig,
                    "naiveSigma": naive_sig,
                    "covUsdCcl": cov_uc,
                    "varianceOverestimationPct": ((naive_var - exact_var) / exact_var) * 100.0,
                    "sigmaOverestimationPct": ((naive_sig - exact_sig) / exact_sig) * 100.0,
                },
            },
            "threeCorrCase": {
                "input": {
                    "sigmaUsd": s_usd,
                    "sigmaCcl": s_ccl,
                    "sigmaBasis": s_bas,
                    "rhoUsdCcl": rho_uc,
                    "rhoUsdBasis": rho_ub2,
                    "rhoCclBasis": rho_cb2,
                },
                "expected": {
                    "exactVariance": exact_var2,
                    "naiveVariance": naive_var,
                    "exactSigma": exact_sig2,
                    "naiveSigma": naive_sig,
                    "varianceOverestimationPct": ((naive_var - exact_var2) / exact_var2) * 100.0,
                    "sigmaOverestimationPct": ((naive_sig - exact_sig2) / exact_sig2) * 100.0,
                },
            },
        },
        "zoneProjectionExample": {
            "input": {
                "zoneUsdAtCreation": zone_usd_0,
                "zoneUsdCurrent": zone_usd_1,
                "cclAtCreation": ccl_0,
                "cclCurrent": ccl_1,
                "basisAtCreation": basis_0,
                "basisCurrent": basis_1,
                "conversionRatio": ratio,
            },
            "expected": {
                "projectedZoneArsAtCreation": proj_0,
                "projectedZoneArsCurrent": proj_1,
                "deltaArsTotalPct": z_exact * 100.0,
                "deltaFromUsdPct": zr_usd * 100.0,
                "deltaFromCclPct": zr_ccl * 100.0,
                "deltaFromBasisPct": zr_bas * 100.0,
                "interactionResidualPct": z_resid * 100.0,
            },
        },
    }


def oracle_yang_zhang(bars: list[dict[str, float]]) -> dict[str, float]:
    n = len(bars) - 1
    o = [math.log(bars[i]["open"] / bars[i - 1]["close"]) for i in range(1, len(bars))]
    c = [math.log(bars[i]["close"] / bars[i]["open"]) for i in range(1, len(bars))]
    rs = [
        math.log(bars[i]["high"] / bars[i]["close"]) * math.log(bars[i]["high"] / bars[i]["open"])
        + math.log(bars[i]["low"] / bars[i]["close"]) * math.log(bars[i]["low"] / bars[i]["open"])
        for i in range(1, len(bars))
    ]
    var_o = statistics.variance(o)
    var_c = statistics.variance(c)
    var_rs = sum(rs) / n
    k = 0.34 / (1.34 + (n + 1.0) / (n - 1.0))
    yz_var = var_o + k * var_c + (1.0 - k) * var_rs
    yz_daily = math.sqrt(yz_var)
    return {
        "observationCount": n,
        "kWeight": k,
        "sigmaOvernightSq": var_o,
        "sigmaOpenCloseSq": var_c,
        "sigmaRogersSatchellSq": var_rs,
        "yangZhangDaily": yz_daily,
        "yangZhangAnnual": yz_daily * math.sqrt(TRADING_DAYS_PER_YEAR),
    }


def oracle_amihud(bars: list[dict[str, Any]]) -> float:
    official = [b for b in bars if b["isOfficialTradingDay"]]
    ratios: list[float] = []
    prev_close: float | None = None
    for b in official:
        if b["isMissingBar"] or b["close"] <= 0.0:
            prev_close = None
            continue
        if prev_close is not None and b["notionalVolumeArs"] > 0.0 and b["cclRate"] > 0.0:
            vol_usd_m = (b["notionalVolumeArs"] / b["cclRate"]) / 1e6
            ratios.append(abs(b["close"] / prev_close - 1.0) / vol_usd_m)
        prev_close = b["close"]
    return float(statistics.mean(ratios))


def oracle_abdi_ranaldo(bars: list[dict[str, float]]) -> float:
    m = [0.5 * (math.log(b["high"]) + math.log(b["low"])) for b in bars]
    c = [math.log(b["close"]) for b in bars]
    spreads = []
    for t in range(len(bars) - 1):
        eta = (c[t] - m[t]) * (c[t] - m[t + 1])
        spreads.append(2.0 * math.sqrt(max(0.0, eta)))
    return float(statistics.mean(spreads))


def oracle_corwin_schultz(bars: list[dict[str, float]]) -> float:
    denom = 3.0 - 2.0 * math.sqrt(2.0)
    spreads = []
    for i in range(1, len(bars)):
        h0, l0, c0 = bars[i - 1]["high"], bars[i - 1]["low"], bars[i - 1]["close"]
        h1, l1 = bars[i]["high"], bars[i]["low"]
        if c0 < l1:
            shift = l1 - c0
            h1 -= shift
            l1 -= shift
        elif c0 > h1:
            shift = c0 - h1
            h1 += shift
            l1 += shift
        beta = math.log(h0 / l0) ** 2 + math.log(h1 / l1) ** 2
        gamma = math.log(max(h0, h1) / min(l0, l1)) ** 2
        alpha = (math.sqrt(2.0 * beta) - math.sqrt(beta)) / denom - math.sqrt(gamma / denom)
        ea = math.exp(alpha)
        s = (2.0 * (ea - 1.0)) / (1.0 + ea)
        spreads.append(max(0.0, s))
    return float(statistics.mean(spreads))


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
    m1 = sum(r1) / k
    m3 = sum(r3) / k
    m5 = sum(r5) / k
    d1 = [r1[j] - (m1 / pt) * tau[j] for j in range(k)]
    d3 = [r3[j] - (m3 / pt) * tau[j] for j in range(k)]
    d5 = [r5[j] - (m5 / pt) * tau[j] for j in range(k)]
    x1 = [d1[j] * r2[j] + d3[j] * r4[j] for j in range(k)]
    x2 = [d1[j] * r5[j] + d5[j] * r4[j] for j in range(k)]
    e1 = sum(x1) / k
    e2 = sum(x2) / k
    v1 = sum((x - e1) ** 2 for x in x1) / k
    v2 = sum((x - e2) ** 2 for x in x2) / k
    w1 = v2 / (v1 + v2) if (v1 + v2) > 0.0 else 0.5
    w2 = v1 / (v1 + v2) if (v1 + v2) > 0.0 else 0.5
    s2 = (-8.0 / (po + pc)) * (w1 * e1 + w2 * e2)
    return math.sqrt(max(0.0, s2))


def oracle_time_scaled_vol(bars: list[dict[str, Any]]) -> dict[str, float]:
    official = [b for b in bars if b["isOfficialTradingDay"]]
    traded = [
        (idx, b["close"])
        for idx, b in enumerate(official)
        if not b["isMissingBar"] and b["notionalVolumeArs"] > 0.0
    ]
    rets = [math.log(traded[k][1] / traded[k - 1][1]) for k in range(1, len(traded))]
    dts = [traded[k][0] - traded[k - 1][0] for k in range(1, len(traded))]
    m = len(rets)
    total_dt = sum(dts)
    mu_hat = sum(rets) / total_dt
    var_dt = sum(((rets[k] - mu_hat * dts[k]) ** 2) / dts[k] for k in range(m)) / (m - 1)
    sigma_d = math.sqrt(var_dt)

    # Diagnóstico: borrado ingenuo sin dividir por dt_k (sesgado al alza)
    naive_sd = statistics.stdev(rets)
    return {
        "observationCount": m,
        "totalElapsedSessions": total_dt,
        "meanReturnPerDay": mu_hat,
        "sigmaTimeScaledDaily": sigma_d,
        "sigmaTimeScaledAnnual": sigma_d * math.sqrt(TRADING_DAYS_PER_YEAR),
        "biasedNaiveDeletionDaily": naive_sd,
    }


def make_synthetic_60_bars(mode: str) -> list[dict[str, Any]]:
    """Construye una serie determinista de 60 ruedas oficiales BYMA para probar ENABLED/DEGRADED/ABSTAIN."""
    bars: list[dict[str, Any]] = []
    # Retornos diarios deterministas realistas (~2% vol diaria)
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
            # 60/60 negociados, ADV20 = 200k USD, 0 barras faltantes, z = 0 (FHT = 0 <= 150 bps)
            o_px = price * (1.0 + 0.25 * ret)
            c_px = price * math.exp(ret)
            h_px = max(o_px, c_px) * 1.012
            l_px = min(o_px, c_px) * 0.988
            vol_ars = 240_000_000.0  # 200k USD
            bars.append(
                {
                    "dateIso": date_iso,
                    "open": round(o_px, 6),
                    "high": round(h_px, 6),
                    "low": round(l_px, 6),
                    "close": round(c_px, 6),
                    "notionalVolumeArs": vol_ars,
                    "cclRate": ccl,
                    "isOfficialTradingDay": True,
                    "isMissingBar": False,
                }
            )
            price = round(c_px, 6)
        elif mode == "DEGRADED_75PCT":
            # 45/60 negociados (75% -> DEGRADED), 15 días v=0 (stale flat), ADV20 ~ 60k USD, 0 faltantes
            is_stale = (i % 4) == 2  # 15 días de 60 sin negociación
            if is_stale:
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
                vol_ars = 96_000_000.0  # 80k USD en días negociados -> ADV20 = 60k USD
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": round(o_px, 6),
                        "high": round(h_px, 6),
                        "low": round(l_px, 6),
                        "close": round(c_px, 6),
                        "notionalVolumeArs": vol_ars,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
                price = round(c_px, 6)
        elif mode == "ABSTAIN_ILLIQUID":
            # 30/60 negociados (50% < 60% -> ABSTAIN), ADV20 ~ 12k USD (< 25k), varios retornos cero
            is_stale = (i % 2) == 1
            if is_stale:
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
                vol_ars = 28_800_000.0  # 24k USD en días negociados -> ADV20 = 12k USD
                bars.append(
                    {
                        "dateIso": date_iso,
                        "open": round(o_px, 6),
                        "high": round(h_px, 6),
                        "low": round(l_px, 6),
                        "close": c_px,
                        "notionalVolumeArs": vol_ars,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
                price = c_px
        else:
            # 40% zero-volume days (36 traded / 60 official sessions) para demostrar sigmaTimeScaled
            is_stale = (i % 5) in (1, 3)  # exactamente 2 de cada 5 = 40% sin negociación
            if is_stale:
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
                # Simula difusión escalada por dt: si el día anterior fue stale (dt=2), paso sqrt(2)*ret
                dt_eff = 2.0 if (i > 0 and bars[-1]["notionalVolumeArs"] == 0.0) else 1.0
                c_px = round(price * math.exp(ret * math.sqrt(dt_eff)), 6)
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
                        "notionalVolumeArs": 120_000_000.0,
                        "cclRate": ccl,
                        "isOfficialTradingDay": True,
                        "isMissingBar": False,
                    }
                )
                price = c_px
    return bars


def build_gv07() -> dict[str, Any]:
    O = [100.0, 102.0, 101.0, 105.0, 104.0, 108.0]
    H = [103.0, 105.0, 106.0, 108.0, 107.0, 111.0]
    L = [99.0, 100.0, 100.0, 103.0, 102.0, 106.0]
    C = [101.0, 103.0, 104.0, 105.0, 106.0, 109.0]
    V = [50e6, 40e6, 60e6, 35e6, 45e6, 55e6]
    ccl = 1200.0

    gv07_bars = [
        {
            "dateIso": f"2025-01-{i + 2:02d}",
            "open": O[i],
            "high": H[i],
            "low": L[i],
            "close": C[i],
            "notionalVolumeArs": V[i],
            "cclRate": ccl,
            "isOfficialTradingDay": True,
            "isMissingBar": False,
        }
        for i in range(6)
    ]

    # Barras con gap overnight explícito para verificar ajuste Corwin-Schultz Sección II.C
    cs_gap_bars = [
        {"open": 100.0, "high": 102.0, "low": 98.0, "close": 100.0},
        {"open": 108.0, "high": 110.0, "low": 106.0, "close": 109.0},  # gap alcista: C0=100 < L1=106
        {"open": 100.0, "high": 102.0, "low": 97.0, "close": 99.0},    # gap bajista: C1=109 > H2=102
    ]

    # FHT vectors para sigma_nz = 0.02 y sigma_nz = 0.025 (el segundo reproduce 31.35/126.67/262.20/420.81 bps)
    z_grid = [0.05, 0.20, 0.40, 0.60]
    fht_sigma_002 = [
        {"sigmaNonZero": 0.02, "z": z, "fhtSpreadBps": 2.0 * 0.02 * NORMAL_DIST.inv_cdf((1.0 + z) / 2.0) * 1e4}
        for z in z_grid
    ]
    fht_sigma_0025 = [
        {"sigmaNonZero": 0.025, "z": z, "fhtSpreadBps": 2.0 * 0.025 * NORMAL_DIST.inv_cdf((1.0 + z) / 2.0) * 1e4}
        for z in z_grid
    ]

    inv_cdf_grid = [1e-6, 0.001, 0.02425, 0.1, 0.25, 0.5, 0.75, 0.9, 0.97575, 0.999, 1.0 - 1e-6]
    inv_cdf_ref = [{"p": p, "invNormCdf": NORMAL_DIST.inv_cdf(p)} for p in inv_cdf_grid]

    # Escenario 40% días v=0 para sigmaTimeScaled
    sparse_40_bars = make_synthetic_60_bars("SPARSE_40PCT")
    sparse_40_expected = oracle_time_scaled_vol(sparse_40_bars)

    # Escenarios completos de compuerta BYMA_LITE (60 ruedas)
    enabled_bars = make_synthetic_60_bars("ENABLED")
    degraded_bars = make_synthetic_60_bars("DEGRADED_75PCT")
    abstain_bars = make_synthetic_60_bars("ABSTAIN_ILLIQUID")

    return {
        "bars": gv07_bars,
        "expected": {
            "yangZhang": oracle_yang_zhang(gv07_bars),
            "amihudUsdPer1M": oracle_amihud(gv07_bars),
            "abdiRanaldoSpread": oracle_abdi_ranaldo(gv07_bars),
            "corwinSchultzSpread": oracle_corwin_schultz(gv07_bars),
            "edgeSpread": oracle_edge(gv07_bars),
            "timeScaledVolatility": oracle_time_scaled_vol(gv07_bars),
        },
        "corwinSchultzOvernightGap": {
            "bars": cs_gap_bars,
            "expectedSpread": oracle_corwin_schultz(cs_gap_bars),
        },
        "fhtVectors": {
            "sigma002": fht_sigma_002,
            "sigma0025": fht_sigma_0025,
        },
        "invNormCdfReference": inv_cdf_ref,
        "timeScaledSparse40Pct": {
            "bars": sparse_40_bars,
            "expected": sparse_40_expected,
        },
        "gateScenarios60Sessions": {
            "enabled": {
                "bars": enabled_bars,
                "expectedGateStatus": "ENABLED",
                "expectedYangZhangEligible": True,
                "expectedYangZhang": oracle_yang_zhang(enabled_bars),
                "expectedTimeScaled": oracle_time_scaled_vol(enabled_bars),
                "expectedEdgeSpread": oracle_edge(enabled_bars),
                "expectedAbdiRanaldoSpread": oracle_abdi_ranaldo(enabled_bars),
                "expectedCorwinSchultzSpread": oracle_corwin_schultz(enabled_bars),
                "expectedAmihudUsdPer1M": oracle_amihud(enabled_bars),
            },
            "degraded75Pct": {
                "bars": degraded_bars,
                "expectedGateStatus": "DEGRADED",
                "expectedYangZhangEligible": False,
                "expectedTradedDaysCount": 45,
                "expectedTradedDaysFraction": 0.75,
                "expectedTimeScaled": oracle_time_scaled_vol(degraded_bars),
            },
            "abstainIlliquid": {
                "bars": abstain_bars,
                "expectedGateStatus": "ABSTAIN",
                "expectedYangZhangEligible": False,
                "expectedTradedDaysCount": 30,
                "expectedTradedDaysFraction": 0.5,
            },
        },
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "bimonetary_illiquidity_reference.json"

    gv06 = build_gv06()
    gv07 = build_gv07()

    canonical_body = json.dumps(
        {"gv06": gv06, "gv07": gv07},
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    body_sha256 = hashlib.sha256(canonical_body).hexdigest()

    payload_obj = {
        "meta": {
            "schemaVersion": 1,
            "piece": "F2-2",
            "oracle": "Independent Python 3 stdlib (math + statistics + hashlib)",
            "tolerance": 1e-9,
            "goldenVectors": ["GV-06", "GV-07"],
            "bodySha256": body_sha256,
        },
        "gv06": gv06,
        "gv07": gv07,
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
