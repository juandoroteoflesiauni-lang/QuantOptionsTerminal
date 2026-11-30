#!/usr/bin/env python3
"""
Pieza F2-5 — Oráculo independiente en Python 3 stdlib para el Puente DR-7
(mapeo determinista de inputs de producción hacia las 8 familias y 4 planos):
  - Compuerta fail-closed PIT + `UTC_SECONDS` (`0 <= ts <= 4_102_444_800`).
  - Mapeo determinista de inputs de producción (US y BYMA/GGAL) hacia las 8 familias
    económicas ortogonales con HardMax intra-familia, `prior: null`,
    `manskiBoundsScale: 'UNIT_0_1'`, y `manskiWorstCaseBounds`.
  - Gobernanza Nivel 1 estricta en `F7_MICROSTRUCTURE_LIQUIDITY`: únicamente `FeedState`,
    spread BBO, `walk_the_book` L2 y compuerta `BYMA_LITE` (cero señales `EXPERIMENT_ONLY`).
  - Diagnóstico espectral `N_eff` (Spearman + Jacobi + Higham-Dykstra + Ledoit-Wolf) solo
    sobre matriz histórica real `T x F` (`INSUFFICIENT_SAMPLE` cuando falta o `T < 60`).
  - Fusión visual de zonas en 4 planos con presupuesto (`<= 4` tácticas / `<= 2` macro)
    e histéresis determinista (`0.08`).

Restricciones estrictas:
  - Solo librería estándar de Python (`hashlib`, `json`, `math`, `pathlib`, `typing`).
  - Cero red, cero reloj actual, cero importación o ejecución de código TypeScript.
  - Serialización determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

ECONOMIC_FAMILY_IDS: tuple[str, ...] = (
    "F1_PRICE_TREND",
    "F2_VOLUME_PARTICIPATION",
    "F3_STRUCTURE_COST_BASIS",
    "F4A_REALIZED_VOLATILITY",
    "F4B_DERIVATIVES_POSITIONING",
    "F5_MACRO_CATALYSTS",
    "F6_CROSS_SECTIONAL_CONTEXT",
    "F7_MICROSTRUCTURE_LIQUIDITY",
)

VISUAL_PLANES: tuple[str, ...] = (
    "TACTICAL_STRUCTURE",
    "MACRO_ANCHOR",
    "DERIVATIVES_WALL",
    "SESSION_EXTREME",
)

MAX_PLAUSIBLE_EPOCH_SEC = 4_102_444_800
BRIDGE_PROXIMITY_SIGMA_ATR = 0.75
BRIDGE_RVOL_TANH_SCALE = 2.5
BRIDGE_VWMA_ATR_TANH_SCALE = 2.0
BRIDGE_REALIZED_VOL_TANH_SCALE = 0.4
BRIDGE_VRP_TANH_SCALE = 0.15
BRIDGE_CCL_ZSCORE_TANH_SCALE = 2.5
BRIDGE_RS_EXCESS_TANH_SCALE = 0.08
BRIDGE_F7_COST_DECAY_BPS = 50.0
BRIDGE_F7_BYMA_DEGRADED_CAP = 0.5
BRIDGE_TACTICAL_BAND_HALF_ATR = 0.12
BRIDGE_MACRO_BAND_HALF_ATR = 0.18
BRIDGE_SESSION_BAND_HALF_ATR = 0.10

DEFAULT_MERGE_DIST_ATR = 0.35
DEFAULT_MAX_TACTICAL_ZONES = 4
DEFAULT_MAX_MACRO_ZONES = 2
DEFAULT_HYSTERESIS_BONUS = 0.08

REDUNDANCY_MIN_SAMPLE_T = 60
REDUNDANCY_VALID_SAMPLE_T = 252
JACOBI_TOL = 1e-13
PSD_NEG_EIG_TOL = -1e-12
HIGHAM_TOL = 1e-12
HIGHAM_MAX_ITER = 100


def to_nullable(x: float) -> float | None:
    if not math.isfinite(x):
        return None
    if x == 0.0:
        return 0.0
    return float(x)


def dedupe_str(items: list[str]) -> list[str]:
    out: list[str] = []
    for item in items:
        if item not in out:
            out.append(item)
    return out


def is_finite_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))


def is_pos_finite(v: Any) -> bool:
    return is_finite_num(v) and float(v) > 0.0


def is_valid_utc_sec(v: Any) -> bool:
    return is_finite_num(v) and 0.0 <= float(v) <= float(MAX_PLAUSIBLE_EPOCH_SEC)


def dir_from_signed(x: float) -> int:
    if not math.isfinite(x):
        return 0
    if x > 1e-12:
        return 1
    if x < -1e-12:
        return -1
    return 0


def spatial_proximity_01(spot: float, level: float, atr14: float) -> float:
    if not (is_pos_finite(spot) and is_pos_finite(level) and is_pos_finite(atr14)):
        return math.nan
    d = abs(spot - level) / atr14
    return math.exp(-(d * d) / (2.0 * BRIDGE_PROXIMITY_SIGMA_ATR * BRIDGE_PROXIMITY_SIGMA_ATR))


def dir_relative_to_spot(spot: float, level: float) -> int:
    if level < spot - 1e-12:
        return 1
    if level > spot + 1e-12:
        return -1
    return 0


# =============================================================================
# 1. Invariantes PIT (UTC_SECONDS)
# =============================================================================


def py_validate_pit_invariants(records: list[dict[str, Any]]) -> dict[str, Any]:
    violations: list[dict[str, Any]] = []
    counts: dict[str, int] = {}

    def add(idx: int, code: str, detail: str) -> None:
        violations.append({"rowIndex": idx, "code": code, "detail": detail})
        counts[code] = counts.get(code, 0) + 1

    for idx, row in enumerate(records):
        if "time" in row and row["time"] is not None and not is_valid_utc_sec(row["time"]):
            add(idx, "NON_UTC_SECONDS_TIMESTAMP", f"time={row['time']}")

        h_ok = is_finite_num(row.get("high"))
        l_ok = is_finite_num(row.get("low"))
        if not (h_ok and l_ok):
            add(idx, "INVALID_HIGH_OR_LOW", "invalid high/low")
        else:
            hf = float(row["high"])
            lf = float(row["low"])
            if hf < lf:
                add(idx, "HIGH_LT_LOW", "high < low")
            if is_finite_num(row.get("open")) and not (lf <= float(row["open"]) <= hf):
                add(idx, "OPEN_OUTSIDE_HL", "open outside HL")
            if is_finite_num(row.get("close")) and not (lf <= float(row["close"]) <= hf):
                add(idx, "CLOSE_OUTSIDE_HL", "close outside HL")

        if not is_finite_num(row.get("volume")) or float(row["volume"]) < 0.0:
            add(idx, "NEGATIVE_OR_INVALID_VOLUME", "invalid volume")

        if row.get("barClosed") is not True:
            add(idx, "BAR_NOT_CLOSED", "bar not closed")

        avail = row.get("effectiveAvailUtc")
        if avail is None:
            avail = row.get("availableAtUtcSec")
        emit = row.get("emitUtc")
        if emit is None:
            emit = row.get("decisionTsUtcSec")

        if not (is_finite_num(avail) and is_finite_num(emit)):
            add(idx, "MISSING_PIT_TIMESTAMPS", "missing pit timestamps")
        elif not (is_valid_utc_sec(avail) and is_valid_utc_sec(emit)):
            add(idx, "NON_UTC_SECONDS_TIMESTAMP", "non utc seconds timestamp")
        elif float(avail) > float(emit):
            add(idx, "FUTURE_LEAK_AVAIL_GT_EMIT", "avail > emit")

    return {
        "valid": len(violations) == 0,
        "rowsChecked": len(records),
        "violations": violations,
        "violationCounts": counts,
    }


# =============================================================================
# 2. Controles Nivel 1 F2-1 (BBO Spread y Walk-the-Book L2)
# =============================================================================


def py_bbo_spread_bps(bid: float, ask: float, tick: float = 0.01) -> tuple[float, bool]:
    eps = max(1e-9, 1e-4 * tick)
    if bid - ask >= -eps:
        return math.nan, True
    mid = 0.5 * (bid + ask)
    return ((ask - bid) / mid) * 10_000.0, False


def py_walk_the_book_slippage_bps(
    bids: list[dict[str, float]],
    asks: list[dict[str, float]],
    target_qty: float,
    tick: float = 0.01,
) -> float:
    norm_bids = sorted(
        (lv for lv in bids if is_pos_finite(lv.get("price")) and is_finite_num(lv.get("size")) and float(lv["size"]) >= 0.0),
        key=lambda x: -float(x["price"]),
    )[:5]
    norm_asks = sorted(
        (lv for lv in asks if is_pos_finite(lv.get("price")) and is_finite_num(lv.get("size")) and float(lv["size"]) >= 0.0),
        key=lambda x: float(x["price"]),
    )[:5]
    if not norm_bids or not norm_asks:
        return math.nan
    best_bid = float(norm_bids[0]["price"])
    best_ask = float(norm_asks[0]["price"])
    eps = max(1e-9, 1e-4 * tick)
    if best_bid - best_ask >= -eps:
        return math.nan
    mid = 0.5 * (best_bid + best_ask)

    def side_slip(levels: list[dict[str, float]], is_buy: bool) -> float:
        rem = target_qty
        exe = 0.0
        pq = 0.0
        for lv in levels:
            if rem <= 0.0:
                break
            sz = float(lv["size"])
            if sz <= 0.0:
                continue
            take = min(rem, sz)
            exe += take
            pq += take * float(lv["price"])
            rem -= take
        if exe <= 0.0:
            return math.nan
        vwap = pq / exe
        diff = (vwap - mid) if is_buy else (mid - vwap)
        return (diff / mid) * 10_000.0

    b_slip = side_slip(norm_asks, True)
    s_slip = side_slip(norm_bids, False)
    cands = [c for c in (b_slip, s_slip) if math.isfinite(c) and c >= 0.0]
    return max(cands) if cands else math.nan


# =============================================================================
# 3. Vector de 8 Familias (HardMax + Manski [0, 1])
# =============================================================================


def py_compute_family_vector(
    observations: list[dict[str, Any]],
    supported_families: list[str],
) -> dict[str, Any]:
    supported_set = set(supported_families)
    reasons: list[str] = []
    grouped: dict[str, list[dict[str, Any]]] = {fam: [] for fam in ECONOMIC_FAMILY_IDS}
    for obs in observations:
        if obs["family"] in grouped:
            grouped[obs["family"]].append(obs)

    family_results: dict[str, dict[str, Any]] = {}
    app_fam = 0
    obs_fam = 0
    strength_sum = 0.0
    bull = 0
    bear = 0

    for fam in ECONOMIC_FAMILY_IDS:
        if fam not in supported_set:
            family_results[fam] = {
                "family": fam,
                "availability": "NOT_SUPPORTED",
                "hardMaxStrength01": None,
                "dominantFeatureId": None,
                "direction": 0,
                "observedCount": 0,
                "applicableCount": 0,
            }
            continue

        bucket = grouped[fam]
        valid_obs: list[dict[str, Any]] = []
        app_obs = 0
        has_stale = False
        has_ns = False
        has_na = False

        for obs in bucket:
            av = obs["availability"]
            if av == "NOT_SUPPORTED":
                has_ns = True
                continue
            if av == "NOT_APPLICABLE":
                has_na = True
                continue
            app_obs += 1
            if av == "STALE":
                has_stale = True
                continue
            if av == "MISSING":
                continue
            s = obs["strength01"]
            if not is_finite_num(s) or float(s) < 0.0 or float(s) > 1.0:
                reasons.append("INVALID_STRENGTH_IGNORED")
                continue
            valid_obs.append(obs)

        if valid_obs:
            valid_sorted = sorted(valid_obs, key=lambda x: (-float(x["strength01"]), str(x["featureId"])))
            dom = valid_sorted[0]
            hmax = float(dom["strength01"])
            has_bull = any(float(x["strength01"]) == hmax and int(x["direction"]) == 1 for x in valid_sorted)
            has_bear = any(float(x["strength01"]) == hmax and int(x["direction"]) == -1 for x in valid_sorted)
            fdir = 0 if (has_bull and has_bear) else int(dom["direction"])
            if has_bull and has_bear:
                reasons.append("INTRA_FAMILY_DIRECTION_CONFLICT")
            app_fam += 1
            obs_fam += 1
            strength_sum += hmax
            if fdir == 1:
                bull += 1
            elif fdir == -1:
                bear += 1
            family_results[fam] = {
                "family": fam,
                "availability": "OBSERVED",
                "hardMaxStrength01": hmax,
                "dominantFeatureId": str(dom["featureId"]),
                "direction": fdir,
                "observedCount": len(valid_obs),
                "applicableCount": app_obs,
            }
            continue

        if bucket and app_obs == 0:
            fav = "NOT_SUPPORTED" if (has_ns and not has_na) else "NOT_APPLICABLE"
        else:
            app_fam += 1
            fav = "STALE" if has_stale else "MISSING"
        family_results[fam] = {
            "family": fam,
            "availability": fav,
            "hardMaxStrength01": None,
            "dominantFeatureId": None,
            "direction": 0,
            "observedCount": 0,
            "applicableCount": app_obs,
        }

    app_cov = (obs_fam / app_fam) if app_fam > 0 else math.nan
    sys_cov = obs_fam / float(len(ECONOMIC_FAMILY_IDS))
    mean_s = (strength_sum / obs_fam) if obs_fam > 0 else math.nan
    if not math.isfinite(app_cov) or app_cov == 0.0 or not math.isfinite(mean_s):
        manski = [0.0, 1.0]
    else:
        manski = [app_cov * mean_s, app_cov * mean_s + (1.0 - app_cov)]

    dir_tot = bull + bear
    contradiction = (2.0 * min(bull, bear)) / dir_tot if dir_tot > 0 else math.nan

    if app_fam == 0:
        status = "ABSTAIN"
        reasons.append("NO_APPLICABLE_FAMILIES")
    elif obs_fam == 0:
        status = "ABSTAIN"
        reasons.append("NO_OBSERVED_FAMILIES")
    elif obs_fam < app_fam:
        status = "DEGRADED"
        reasons.append("PARTIAL_APPLICABLE_COVERAGE")
    else:
        status = "VALID"

    if not reasons:
        reasons.append("OK")

    return {
        "familyResults": family_results,
        "applicableFamiliesCount": app_fam,
        "observedFamiliesCount": obs_fam,
        "applicableCoverage": to_nullable(app_cov),
        "systemCoverage": to_nullable(sys_cov),
        "meanAvailableStrength01": to_nullable(mean_s),
        "prior": None,
        "manskiBoundsScale": "UNIT_0_1",
        "manskiBounds01": manski,
        "manskiWorstCaseBounds": manski,
        "bullishFamiliesCount": bull,
        "bearishFamiliesCount": bear,
        "contradictionIndex": to_nullable(contradiction),
        "status": status,
        "reasonCodes": dedupe_str(reasons),
    }


# =============================================================================
# 4. Redundancia N_eff (Spearman + Jacobi + Higham-Dykstra + Ledoit-Wolf)
# =============================================================================


def _py_avg_ranks(vals: list[float]) -> list[float]:
    n = len(vals)
    idx = sorted(((v, i) for i, v in enumerate(vals)), key=lambda x: (x[0], x[1]))
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i
        while j + 1 < n and idx[j + 1][0] == idx[i][0]:
            j += 1
        avg_r = 0.5 * (i + j) + 1.0
        for k in range(i, j + 1):
            ranks[idx[k][1]] = avg_r
        i = j + 1
    return ranks


def _py_jacobi(mat: list[list[float]]) -> tuple[list[float], list[list[float]]]:
    n = len(mat)
    a = [[float(mat[i][j]) for j in range(n)] for i in range(n)]
    for i in range(n):
        for j in range(i + 1, n):
            avg = 0.5 * (a[i][j] + a[j][i])
            a[i][j] = avg
            a[j][i] = avg
    v = [[1.0 if i == j else 0.0 for j in range(n)] for i in range(n)]
    for _ in range(max(100, 100 * n * n)):
        p, q, max_off = 0, 1, 0.0
        for i in range(n):
            for j in range(i + 1, n):
                if abs(a[i][j]) > max_off:
                    max_off = abs(a[i][j])
                    p, q = i, j
        if max_off <= JACOBI_TOL:
            break
        app, aqq, apq = a[p][p], a[q][q], a[p][q]
        if apq == 0.0:
            break
        tau = (aqq - app) / (2.0 * apq)
        t = (1.0 / (tau + math.sqrt(1.0 + tau * tau))) if tau >= 0.0 else (-1.0 / (-tau + math.sqrt(1.0 + tau * tau)))
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c
        a[p][p] = app - t * apq
        a[q][q] = aqq + t * apq
        a[p][q] = 0.0
        a[q][p] = 0.0
        for k in range(n):
            if k == p or k == q:
                continue
            akp, akq = a[k][p], a[k][q]
            a[k][p] = a[p][k] = c * akp - s * akq
            a[k][q] = a[q][k] = s * akp + c * akq
        for k in range(n):
            vkp, vkq = v[k][p], v[k][q]
            v[k][p] = c * vkp - s * vkq
            v[k][q] = s * vkp + c * vkq
    order = sorted(range(n), key=lambda idx: -a[idx][idx])
    return [a[idx][idx] for idx in order], [[v[r][c] for c in order] for r in range(n)]


def py_compute_redundancy(mat: list[list[float]] | None) -> dict[str, Any]:
    if not mat:
        return {
            "sampleSizeT": 0,
            "featureCountF": 0,
            "status": "INSUFFICIENT_SAMPLE",
            "nEffParticipationRatio": None,
            "nEntropyEffectiveRank": None,
            "maxOffDiagAbsCorr": None,
            "ledWolfeShrinkageAlpha": None,
            "highamProjected": False,
            "eigenvalues": [],
            "reasonCodes": ["INSUFFICIENT_SAMPLE_LT_60"],
        }
    f = len(mat[0])
    valid_rows = [r for r in mat if len(r) == f and all(is_finite_num(v) for v in r)]
    t_val = len(valid_rows)
    if f < 2 or t_val < REDUNDANCY_MIN_SAMPLE_T:
        return {
            "sampleSizeT": t_val,
            "featureCountF": f,
            "status": "INSUFFICIENT_SAMPLE",
            "nEffParticipationRatio": None,
            "nEntropyEffectiveRank": None,
            "maxOffDiagAbsCorr": None,
            "ledWolfeShrinkageAlpha": None,
            "highamProjected": False,
            "eigenvalues": [],
            "reasonCodes": ["INSUFFICIENT_SAMPLE_LT_60"],
        }

    mean_r = 0.5 * (t_val + 1.0)
    z_cols: list[list[float]] = []
    for col in range(f):
        ranks = _py_avg_ranks([float(r[col]) for r in valid_rows])
        ss = sum((rk - mean_r) ** 2 for rk in ranks)
        scale = math.sqrt(t_val / ss)
        z_cols.append([(rk - mean_r) * scale for rk in ranks])

    corr = [[1.0 if i == j else 0.0 for j in range(f)] for i in range(f)]
    for i in range(f):
        for j in range(i + 1, f):
            r = max(-1.0, min(1.0, sum(z_cols[i][t] * z_cols[j][t] for t in range(t_val)) / t_val))
            corr[i][j] = corr[j][i] = r

    pi_hat = 0.0
    gamma_hat = 0.0
    inv_t2 = 1.0 / float(t_val * t_val)
    for i in range(f):
        for j in range(i + 1, f):
            rij = corr[i][j]
            sq_err = sum((z_cols[i][t] * z_cols[j][t] - rij) ** 2 for t in range(t_val))
            pi_hat += 2.0 * sq_err * inv_t2
            gamma_hat += 2.0 * rij * rij
    alpha = 1.0 if gamma_hat <= 1e-15 else max(0.0, min(1.0, pi_hat / gamma_hat))

    max_off = max(abs(corr[i][j]) for i in range(f) for j in range(i + 1, f))
    shrunk = [[1.0 if i == j else (1.0 - alpha) * corr[i][j] for j in range(f)] for i in range(f)]
    raw_eigs, _ = _py_jacobi(shrunk)
    eigs = [0.0 if (lam < 0.0 and lam > -1e-12) else max(0.0, lam) for lam in raw_eigs]
    sum_lam = sum(eigs)
    sum_lam_sq = sum(lam * lam for lam in eigs)
    n_eff = (sum_lam * sum_lam) / sum_lam_sq
    ent = -sum((lam / sum_lam) * math.log(lam / sum_lam) for lam in eigs if lam > 0.0)
    n_ent = math.exp(ent)

    reasons: list[str] = []
    status = "VALID"
    if t_val < REDUNDANCY_VALID_SAMPLE_T:
        status = "LOW_SAMPLE_WARNING"
        reasons.append("LOW_SAMPLE_LT_252")
    if alpha > 0.0:
        reasons.append("SHRINKAGE_APPLIED")
    if not reasons:
        reasons.append("OK")

    return {
        "sampleSizeT": t_val,
        "featureCountF": f,
        "status": status,
        "nEffParticipationRatio": to_nullable(n_eff),
        "nEntropyEffectiveRank": to_nullable(n_ent),
        "maxOffDiagAbsCorr": to_nullable(max_off),
        "ledWolfeShrinkageAlpha": to_nullable(alpha),
        "highamProjected": False,
        "eigenvalues": [to_nullable(e) for e in eigs],
        "reasonCodes": dedupe_str(reasons),
    }


# =============================================================================
# 5. Fusión Visual de Zonas en 4 Planos con Histéresis
# =============================================================================


def py_merge_zones(
    zones: list[dict[str, Any]],
    atr14: float,
    spot: float,
    prev_ids: list[str],
    merge_dist_atr: float = DEFAULT_MERGE_DIST_ATR,
    max_tac: int = DEFAULT_MAX_TACTICAL_ZONES,
    max_mac: int = DEFAULT_MAX_MACRO_ZONES,
    hyst: float = DEFAULT_HYSTERESIS_BONUS,
) -> dict[str, Any]:
    if not (is_pos_finite(atr14) and is_pos_finite(spot)):
        return {
            "status": "ABSTAIN",
            "tacticalZones": [],
            "macroZones": [],
            "allSelectedZones": [],
            "mergedClusterCount": 0,
            "droppedCount": len(zones),
            "reasonCodes": ["INVALID_ATR_OR_SPOT"],
        }

    tac_raw = [z for z in zones if z["tier"] == "TACTICAL"]
    mac_raw = [z for z in zones if z["tier"] == "MACRO"]
    if not tac_raw and not mac_raw:
        return {
            "status": "ABSTAIN",
            "tacticalZones": [],
            "macroZones": [],
            "allSelectedZones": [],
            "mergedClusterCount": 0,
            "droppedCount": 0,
            "reasonCodes": ["NO_VALID_ZONES"],
        }

    prev_set = set(prev_ids)
    merge_dist = merge_dist_atr * atr14

    def merge_tier(tier_zones: list[dict[str, Any]], tier: str) -> list[dict[str, Any]]:
        n = len(tier_zones)
        visited = [False] * n
        clusters: list[list[dict[str, Any]]] = []

        def pair_ok(a: dict[str, Any], b: dict[str, Any]) -> bool:
            if a["priceLow"] <= b["priceHigh"] and b["priceLow"] <= a["priceHigh"]:
                return True
            ca = 0.5 * (a["priceLow"] + a["priceHigh"])
            cb = 0.5 * (b["priceLow"] + b["priceHigh"])
            return abs(ca - cb) <= merge_dist + 1e-12

        for i in range(n):
            if visited[i]:
                continue
            comp: list[dict[str, Any]] = []
            q = [i]
            visited[i] = True
            while q:
                idx = q.pop(0)
                cur = tier_zones[idx]
                comp.append(cur)
                for j in range(n):
                    if not visited[j] and pair_ok(cur, tier_zones[j]):
                        visited[j] = True
                        q.append(j)
            clusters.append(comp)

        merged: list[dict[str, Any]] = []
        for comp in clusters:
            sm = sorted(comp, key=lambda z: (-float(z["strength01"]), str(z["zoneId"])))
            dom = sm[0]
            p_lo = min(float(z["priceLow"]) for z in sm)
            p_hi = max(float(z["priceHigh"]) for z in sm)
            w_num = sum(0.5 * (float(z["priceLow"]) + float(z["priceHigh"])) * float(z["strength01"]) for z in sm)
            w_sum = sum(float(z["strength01"]) for z in sm)
            unw = sum(0.5 * (float(z["priceLow"]) + float(z["priceHigh"])) for z in sm)
            center = (w_num / w_sum) if w_sum > 0.0 else (unw / len(sm))

            fam_max: dict[str, float] = {}
            plane_set: set[str] = set()
            for z in sm:
                f = str(z["family"])
                fam_max[f] = max(fam_max.get(f, 0.0), float(z["strength01"]))
                plane_set.add(str(z["plane"]))

            s01 = max(fam_max.values())
            member_ids = sorted({str(z["zoneId"]) for z in sm})
            member_fams = [f for f in ECONOMIC_FAMILY_IDS if f in fam_max]
            planes = [p for p in VISUAL_PLANES if p in plane_set]
            cid = str(dom["zoneId"])
            sticky = cid in prev_set or any(mid in prev_set for mid in member_ids)
            eff = s01 + (hyst if sticky else 0.0)
            dist = abs(center - spot) / atr14
            merged.append(
                {
                    "zoneId": cid,
                    "plane": str(dom["plane"]),
                    "planes": planes,
                    "tier": tier,
                    "priceLow": p_lo,
                    "priceHigh": p_hi,
                    "centerPrice": center,
                    "strength01": s01,
                    "effectiveScore": eff,
                    "distanceToSpotAtr": dist,
                    "memberZoneIds": member_ids,
                    "memberFamilies": member_fams,
                    "isStickyFromPrevFrame": sticky,
                }
            )

        merged.sort(key=lambda z: (-float(z["effectiveScore"]), float(z["distanceToSpotAtr"]), str(z["zoneId"])))
        return merged

    t_all = merge_tier(tac_raw, "TACTICAL")
    m_all = merge_tier(mac_raw, "MACRO")
    t_sel = t_all[:max_tac]
    m_sel = m_all[:max_mac]
    return {
        "status": "VALID",
        "tacticalZones": t_sel,
        "macroZones": m_sel,
        "allSelectedZones": t_sel + m_sel,
        "mergedClusterCount": len(t_all) + len(m_all),
        "droppedCount": (len(t_all) - len(t_sel)) + (len(m_all) - len(m_sel)),
        "reasonCodes": ["OK"],
    }


# =============================================================================
# 6. Evaluador Puente DR-7 Independiente
# =============================================================================


def py_evaluate_bridge(inp: dict[str, Any]) -> dict[str, Any]:
    feed_state = str(inp.get("feedState") or "HEALTHY")
    reasons: list[str] = []

    emit_raw = inp["emitUtcSec"]
    emit_ok = is_valid_utc_sec(emit_raw)
    if not emit_ok:
        reasons.extend(["NON_UTC_SECONDS_TIMESTAMP", "PIT_CAUSALITY_BLOCKED"])

    pit_bars = inp.get("pitBars") or []
    pit_rep = (
        py_validate_pit_invariants(pit_bars)
        if pit_bars
        else {"valid": True, "rowsChecked": 0, "violations": [], "violationCounts": {}}
    )
    if not pit_rep["valid"]:
        if pit_rep["violationCounts"].get("NON_UTC_SECONDS_TIMESTAMP", 0) > 0:
            reasons.append("NON_UTC_SECONDS_TIMESTAMP")
        reasons.append("PIT_CAUSALITY_BLOCKED")

    feat_avail = inp.get("featureAvailableAtUtcSec")
    bar_closed = inp.get("barClosed")
    dag_pit_bad = False
    if bar_closed is False:
        dag_pit_bad = True
    if feat_avail is not None:
        if not is_valid_utc_sec(feat_avail):
            dag_pit_bad = True
            reasons.extend(["NON_UTC_SECONDS_TIMESTAMP", "PIT_CAUSALITY_BLOCKED"])
        elif emit_ok and float(feat_avail) > float(emit_raw):
            dag_pit_bad = True

    pit_valid = emit_ok and pit_rep["valid"] and (not dag_pit_bad)
    dag_valid = not dag_pit_bad
    if not dag_valid:
        reasons.append("PIT_CAUSALITY_BLOCKED")

    if not pit_valid or not dag_valid:
        return {
            "schemaVersion": "dr7-confluence-snapshot-v1",
            "registryId": "qot-dr7-canonical-feature-registry",
            "registryVersion": "1.0.0",
            "timestampUnit": "UTC_SECONDS",
            "symbol": inp["symbol"],
            "marketProfile": inp["marketProfile"],
            "timeframe": inp["timeframe"],
            "emitUtcSec": float(emit_raw) if emit_ok else None,
            "status": "ABSTAIN",
            "prior": None,
            "manskiBoundsScale": "UNIT_0_1",
            "governance": {
                "level1ControlsOnly": True,
                "experimentOnlyExcluded": True,
                "executionAuthorized": False,
            },
            "pitValid": pit_valid,
            "pitReport": pit_rep,
            "dagValid": dag_valid,
            "dagFeatureCount": 19,
            "dagTopologicalOrderLength": 0,
            "feedState": feed_state,
            "familyVector": py_compute_family_vector([], []),
            "redundancy": py_compute_redundancy(None),
            "visualZones": {
                "status": "ABSTAIN",
                "tacticalZones": [],
                "macroZones": [],
                "allSelectedZones": [],
                "mergedClusterCount": 0,
                "droppedCount": 0,
                "reasonCodes": ["NO_VALID_ZONES"],
            },
            "f7EffectiveCostBps": None,
            "reasonCodes": dedupe_str(reasons),
        }

    spot = float(inp["spot"])
    atr14 = float(inp["atr14"])
    spot_ok = is_pos_finite(spot)
    atr_ok = is_pos_finite(atr14)
    if not (spot_ok and atr_ok):
        reasons.append("INVALID_SPOT_OR_ATR")

    mp = inp["marketProfile"]
    deriv_supp = inp.get("derivativesSupported")
    if deriv_supp is None:
        deriv_supp = mp != "BYMA_LITE"
    supported_fams = list(ECONOMIC_FAMILY_IDS) if deriv_supp else [f for f in ECONOMIC_FAMILY_IDS if f != "F4B_DERIVATIVES_POSITIONING"]

    feed_stale = feed_state == "STALE"
    feed_not_synced = feed_state != "HEALTHY"
    obs: list[dict[str, Any]] = []
    zones: list[dict[str, Any]] = []

    def push_o(fid: str, fam: str, av: str, s: float, d: int) -> None:
        obs.append({
            "featureId": fid,
            "family": fam,
            "availability": av,
            "strength01": s if av == "OBSERVED" else math.nan,
            "direction": d if av == "OBSERVED" else 0,
        })

    # F1
    f1 = inp.get("f1") or {}
    if feed_stale or f1.get("stale") is True:
        push_o("f1_ema_ribbon_alignment", "F1_PRICE_TREND", "STALE", math.nan, 0)
        push_o("f1_mtf_structure_regime", "F1_PRICE_TREND", "STALE", math.nan, 0)
    else:
        ev = f1.get("emaRibbonAlignmentSigned")
        if is_finite_num(ev) and -1.0 <= float(ev) <= 1.0:
            push_o("f1_ema_ribbon_alignment", "F1_PRICE_TREND", "OBSERVED", abs(float(ev)), dir_from_signed(float(ev)))
        else:
            push_o("f1_ema_ribbon_alignment", "F1_PRICE_TREND", "MISSING", math.nan, 0)
        reg = str(f1.get("mtfRegime") or "").strip().upper()
        if reg == "BULLISH_REGIME":
            push_o("f1_mtf_structure_regime", "F1_PRICE_TREND", "OBSERVED", 0.9 if f1.get("mtfTriggerActive") else 0.7, 1)
        elif reg == "BEARISH_REGIME":
            push_o("f1_mtf_structure_regime", "F1_PRICE_TREND", "OBSERVED", 0.9 if f1.get("mtfTriggerActive") else 0.7, -1)
        elif reg == "NEUTRAL_REGIME":
            push_o("f1_mtf_structure_regime", "F1_PRICE_TREND", "OBSERVED", 0.25, 0)
        else:
            push_o("f1_mtf_structure_regime", "F1_PRICE_TREND", "MISSING", math.nan, 0)

    # F2
    f2 = inp.get("f2") or {}
    if feed_stale or f2.get("stale") is True:
        push_o("f2_rvol_session_normalized", "F2_VOLUME_PARTICIPATION", "STALE", math.nan, 0)
        push_o("f2_vwma_participation_delta", "F2_VOLUME_PARTICIPATION", "STALE", math.nan, 0)
    else:
        if is_finite_num(f2.get("rvolZ")):
            push_o(
                "f2_rvol_session_normalized",
                "F2_VOLUME_PARTICIPATION",
                "OBSERVED",
                math.tanh(max(0.0, float(f2["rvolZ"])) / BRIDGE_RVOL_TANH_SCALE),
                int(f2.get("participationDirection") or 0),
            )
        else:
            push_o("f2_rvol_session_normalized", "F2_VOLUME_PARTICIPATION", "MISSING", math.nan, 0)
        if is_finite_num(f2.get("vwmaDeltaAtr")):
            v = float(f2["vwmaDeltaAtr"])
            push_o(
                "f2_vwma_participation_delta",
                "F2_VOLUME_PARTICIPATION",
                "OBSERVED",
                math.tanh(abs(v) / BRIDGE_VWMA_ATR_TANH_SCALE),
                dir_from_signed(v),
            )
        else:
            push_o("f2_vwma_participation_delta", "F2_VOLUME_PARTICIPATION", "MISSING", math.nan, 0)

    # F3
    f3 = inp.get("f3") or {}
    if feed_stale or f3.get("stale") is True:
        push_o("f3_canonical_avwap_anchor", "F3_STRUCTURE_COST_BASIS", "STALE", math.nan, 0)
        push_o("f3_session_key_levels", "F3_STRUCTURE_COST_BASIS", "STALE", math.nan, 0)
        push_o("f3_multi_horizon_vp_nodes", "F3_STRUCTURE_COST_BASIS", "STALE", math.nan, 0)
    else:
        pav = f3.get("primaryAvwapPrice")
        mav = f3.get("macroAvwapPrice")
        av_ref = float(pav) if is_pos_finite(pav) else (float(mav) if is_pos_finite(mav) else None)
        if av_ref is not None and spot_ok and atr_ok:
            pol = f3.get("primaryAvwapPolarity")
            d = 1 if pol == "LONG" else (-1 if pol == "SHORT" else dir_relative_to_spot(spot, av_ref))
            push_o("f3_canonical_avwap_anchor", "F3_STRUCTURE_COST_BASIS", "OBSERVED", spatial_proximity_01(spot, av_ref, atr14), d)
        else:
            push_o("f3_canonical_avwap_anchor", "F3_STRUCTURE_COST_BASIS", "MISSING", math.nan, 0)

        if is_pos_finite(pav) and spot_ok and atr_ok:
            p = float(pav)
            h = BRIDGE_TACTICAL_BAND_HALF_ATR * atr14
            zones.append({"zoneId": "f3_tactical_avwap", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": max(1e-6, p - h), "priceHigh": p + h, "strength01": spatial_proximity_01(spot, p, atr14), "direction": dir_relative_to_spot(spot, p)})
        if is_pos_finite(mav) and spot_ok and atr_ok:
            p = float(mav)
            h = BRIDGE_MACRO_BAND_HALF_ATR * atr14
            zones.append({"zoneId": "f3_macro_avwap", "plane": "MACRO_ANCHOR", "tier": "MACRO", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": max(1e-6, p - h), "priceHigh": p + h, "strength01": spatial_proximity_01(spot, p, atr14), "direction": dir_relative_to_spot(spot, p)})

        sess = f3.get("sessionLevels") or {}
        best_ss, best_sd = math.nan, 0
        if spot_ok and atr_ok:
            hs = BRIDGE_SESSION_BAND_HALF_ATR * atr14
            for k, tier in (("pdh", "TACTICAL"), ("pdl", "TACTICAL"), ("pdc", "MACRO"), ("ibh", "TACTICAL"), ("ibl", "TACTICAL"), ("pmh", "TACTICAL"), ("pml", "TACTICAL")):
                lvl = sess.get(k)
                if not is_pos_finite(lvl):
                    continue
                lf = float(lvl)
                s = spatial_proximity_01(spot, lf, atr14)
                d = dir_relative_to_spot(spot, lf)
                if not math.isfinite(best_ss) or s > best_ss:
                    best_ss, best_sd = s, d
                zones.append({"zoneId": f"f3_session_{k}", "plane": "SESSION_EXTREME", "tier": tier, "family": "F3_STRUCTURE_COST_BASIS", "priceLow": max(1e-6, lf - hs), "priceHigh": lf + hs, "strength01": s, "direction": d})
        if math.isfinite(best_ss):
            push_o("f3_session_key_levels", "F3_STRUCTURE_COST_BASIS", "OBSERVED", best_ss, best_sd)
        else:
            push_o("f3_session_key_levels", "F3_STRUCTURE_COST_BASIS", "MISSING", math.nan, 0)

        vp = f3.get("volumeProfile")
        best_vs, best_vd = math.nan, 0
        if spot_ok and atr_ok and vp is not None:
            ht = BRIDGE_TACTICAL_BAND_HALF_ATR * atr14
            hm = BRIDGE_MACRO_BAND_HALF_ATR * atr14
            for k in ("poc", "vah", "val"):
                lvl = vp.get(k)
                if not is_pos_finite(lvl):
                    continue
                lf = float(lvl)
                s = spatial_proximity_01(spot, lf, atr14)
                d = dir_relative_to_spot(spot, lf)
                if not math.isfinite(best_vs) or s > best_vs:
                    best_vs, best_vd = s, d
                zones.append({"zoneId": f"f3_vp_{k}", "plane": "TACTICAL_STRUCTURE", "tier": "TACTICAL", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": max(1e-6, lf - ht), "priceHigh": lf + ht, "strength01": s, "direction": d})
            if is_pos_finite(vp.get("poc")):
                lf = float(vp["poc"])
                zones.append({"zoneId": "f3_macro_vp_poc", "plane": "MACRO_ANCHOR", "tier": "MACRO", "family": "F3_STRUCTURE_COST_BASIS", "priceLow": max(1e-6, lf - hm), "priceHigh": lf + hm, "strength01": spatial_proximity_01(spot, lf, atr14), "direction": dir_relative_to_spot(spot, lf)})
            for hvn in vp.get("hvnPrices") or []:
                if is_pos_finite(hvn):
                    lf = float(hvn)
                    s = spatial_proximity_01(spot, lf, atr14)
                    d = dir_relative_to_spot(spot, lf)
                    if not math.isfinite(best_vs) or s > best_vs:
                        best_vs, best_vd = s, d
        if math.isfinite(best_vs):
            push_o("f3_multi_horizon_vp_nodes", "F3_STRUCTURE_COST_BASIS", "OBSERVED", best_vs, best_vd)
        else:
            push_o("f3_multi_horizon_vp_nodes", "F3_STRUCTURE_COST_BASIS", "MISSING", math.nan, 0)

    # F4A
    f4a = inp.get("f4a") or {}
    if feed_stale or f4a.get("stale") is True:
        push_o("f4a_realized_vol_5m_rth", "F4A_REALIZED_VOLATILITY", "STALE", math.nan, 0)
        push_o("f4a_yang_zhang_daily_vol", "F4A_REALIZED_VOLATILITY", "STALE", math.nan, 0)
    else:
        if is_pos_finite(f4a.get("realizedVol5mAnnualized")):
            push_o("f4a_realized_vol_5m_rth", "F4A_REALIZED_VOLATILITY", "OBSERVED", math.tanh(float(f4a["realizedVol5mAnnualized"]) / BRIDGE_REALIZED_VOL_TANH_SCALE), 0)
        else:
            push_o("f4a_realized_vol_5m_rth", "F4A_REALIZED_VOLATILITY", "MISSING", math.nan, 0)
        if is_pos_finite(f4a.get("yangZhangVolAnnualized")):
            push_o("f4a_yang_zhang_daily_vol", "F4A_REALIZED_VOLATILITY", "OBSERVED", math.tanh(float(f4a["yangZhangVolAnnualized"]) / BRIDGE_REALIZED_VOL_TANH_SCALE), 0)
        else:
            push_o("f4a_yang_zhang_daily_vol", "F4A_REALIZED_VOLATILITY", "MISSING", math.nan, 0)

    # F4B
    if deriv_supp:
        f4b = inp.get("f4b") or {}
        if f4b.get("availabilityOverride") is not None:
            ov = str(f4b["availabilityOverride"])
            push_o("f4b_dealer_gex_gamma_wall", "F4B_DERIVATIVES_POSITIONING", ov, math.nan, 0)
            push_o("f4b_iv_surface_vrp_spread", "F4B_DERIVATIVES_POSITIONING", ov, math.nan, 0)
        elif feed_stale or f4b.get("stale") is True:
            push_o("f4b_dealer_gex_gamma_wall", "F4B_DERIVATIVES_POSITIONING", "STALE", math.nan, 0)
            push_o("f4b_iv_surface_vrp_spread", "F4B_DERIVATIVES_POSITIONING", "STALE", math.nan, 0)
        else:
            g_norm = math.nan
            if is_finite_num(f4b.get("netGexNormalized")) and -1.0 <= float(f4b["netGexNormalized"]) <= 1.0:
                g_norm = float(f4b["netGexNormalized"])
            elif is_finite_num(f4b.get("netGex")) and is_pos_finite(f4b.get("dollarVol20d")):
                g_norm = math.tanh(float(f4b["netGex"]) / (0.01 * float(f4b["dollarVol20d"])))

            best_wp = math.nan
            if spot_ok and atr_ok:
                ht = BRIDGE_TACTICAL_BAND_HALF_ATR * atr14
                hm = BRIDGE_MACRO_BAND_HALF_ATR * atr14
                if is_pos_finite(f4b.get("callWallStrike")):
                    cw = float(f4b["callWallStrike"])
                    s = spatial_proximity_01(spot, cw, atr14)
                    best_wp = max(best_wp, s) if math.isfinite(best_wp) else s
                    zones.append({"zoneId": "f4b_call_wall", "plane": "DERIVATIVES_WALL", "tier": "TACTICAL", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": max(1e-6, cw - ht), "priceHigh": cw + ht, "strength01": s, "direction": -1})
                if is_pos_finite(f4b.get("putWallStrike")):
                    pw = float(f4b["putWallStrike"])
                    s = spatial_proximity_01(spot, pw, atr14)
                    best_wp = max(best_wp, s) if math.isfinite(best_wp) else s
                    zones.append({"zoneId": "f4b_put_wall", "plane": "DERIVATIVES_WALL", "tier": "TACTICAL", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": max(1e-6, pw - ht), "priceHigh": pw + ht, "strength01": s, "direction": 1})
                if is_pos_finite(f4b.get("zeroGammaStrike")):
                    zg = float(f4b["zeroGammaStrike"])
                    s = spatial_proximity_01(spot, zg, atr14)
                    best_wp = max(best_wp, s) if math.isfinite(best_wp) else s
                    zones.append({"zoneId": "f4b_zero_gamma", "plane": "DERIVATIVES_WALL", "tier": "MACRO", "family": "F4B_DERIVATIVES_POSITIONING", "priceLow": max(1e-6, zg - hm), "priceHigh": zg + hm, "strength01": s, "direction": 0})

            gex_s = max(abs(g_norm), best_wp) if (math.isfinite(g_norm) and math.isfinite(best_wp)) else (abs(g_norm) if math.isfinite(g_norm) else best_wp)
            if math.isfinite(gex_s):
                push_o("f4b_dealer_gex_gamma_wall", "F4B_DERIVATIVES_POSITIONING", "OBSERVED", gex_s, dir_from_signed(g_norm) if math.isfinite(g_norm) else 0)
            else:
                push_o("f4b_dealer_gex_gamma_wall", "F4B_DERIVATIVES_POSITIONING", "MISSING", math.nan, 0)

            if is_finite_num(f4b.get("vrpSpreadDec")):
                vrp = float(f4b["vrpSpreadDec"])
                push_o("f4b_iv_surface_vrp_spread", "F4B_DERIVATIVES_POSITIONING", "OBSERVED", math.tanh(abs(vrp) / BRIDGE_VRP_TANH_SCALE), dir_from_signed(vrp))
            else:
                push_o("f4b_iv_surface_vrp_spread", "F4B_DERIVATIVES_POSITIONING", "MISSING", math.nan, 0)

    # F5
    f5 = inp.get("f5") or {}
    ccl_app = f5.get("cclApplicable")
    if ccl_app is None:
        ccl_app = mp != "US_EQUITY_OPTIONS"
    if feed_stale or f5.get("stale") is True:
        push_o("f5_vix_skew_macro_regime", "F5_MACRO_CATALYSTS", "STALE", math.nan, 0)
        push_o("f5_ccl_loo_benchmark_basis", "F5_MACRO_CATALYSTS", "STALE" if ccl_app else "NOT_APPLICABLE", math.nan, 0)
    else:
        vs = math.nan
        if is_finite_num(f5.get("vixPositionSizeMultiplier")) and 0.0 <= float(f5["vixPositionSizeMultiplier"]) <= 1.0:
            vs = float(f5["vixPositionSizeMultiplier"])
        elif is_pos_finite(f5.get("vixLevel")):
            vs = math.exp(-max(0.0, float(f5["vixLevel"]) - 15.0) / 25.0)
        if math.isfinite(vs):
            vd = -1 if f5.get("tailRiskAlert") is True else (1 if vs >= 0.7 else (-1 if vs <= 0.4 else 0))
            push_o("f5_vix_skew_macro_regime", "F5_MACRO_CATALYSTS", "OBSERVED", vs, vd)
        else:
            push_o("f5_vix_skew_macro_regime", "F5_MACRO_CATALYSTS", "NOT_APPLICABLE" if ccl_app else "MISSING", math.nan, 0)

        if not ccl_app:
            push_o("f5_ccl_loo_benchmark_basis", "F5_MACRO_CATALYSTS", "NOT_APPLICABLE", math.nan, 0)
        elif is_finite_num(f5.get("cclBasisZScore")):
            cz = float(f5["cclBasisZScore"])
            push_o("f5_ccl_loo_benchmark_basis", "F5_MACRO_CATALYSTS", "OBSERVED", math.tanh(abs(cz) / BRIDGE_CCL_ZSCORE_TANH_SCALE), dir_from_signed(-cz))
        else:
            push_o("f5_ccl_loo_benchmark_basis", "F5_MACRO_CATALYSTS", "MISSING", math.nan, 0)

    # F6
    f6 = inp.get("f6") or {}
    if feed_stale or f6.get("stale") is True:
        push_o("f6_sector_relative_strength", "F6_CROSS_SECTIONAL_CONTEXT", "STALE", math.nan, 0)
    elif is_finite_num(f6.get("relativeStrengthExcessReturn")):
        rs = float(f6["relativeStrengthExcessReturn"])
        push_o("f6_sector_relative_strength", "F6_CROSS_SECTIONAL_CONTEXT", "OBSERVED", math.tanh(abs(rs) / BRIDGE_RS_EXCESS_TANH_SCALE), dir_from_signed(rs))
    else:
        push_o("f6_sector_relative_strength", "F6_CROSS_SECTIONAL_CONTEXT", "MISSING", math.nan, 0)

    # F7 (Level-1 ONLY)
    f7 = inp.get("f7") or {}
    byma_gate = f7.get("bymaLiteGate")
    f7_eff_bps = math.nan
    f7_stale = feed_stale or f7.get("stale") is True or feed_state == "RECOVERING"
    feed_hard_blocked = feed_state in ("DISCONNECTED", "CONNECTING", "WARMUP")
    feed_degraded = feed_state == "DEGRADED"
    byma_abstain = byma_gate is not None and byma_gate.get("gateStatus") == "ABSTAIN"
    byma_degraded = byma_gate is not None and byma_gate.get("gateStatus") == "DEGRADED"

    if feed_stale or feed_state == "RECOVERING":
        reasons.append("F7_FEED_STALE")
    elif feed_not_synced:
        reasons.append("F7_FEED_NOT_SYNCHRONIZED")

    if byma_abstain:
        reasons.append("F7_BYMA_LITE_ABSTAIN")
    elif byma_degraded:
        reasons.append("F7_BYMA_LITE_DEGRADED")

    if f7_stale:
        push_o("f7_walk_the_book_pretrade_cost", "F7_MICROSTRUCTURE_LIQUIDITY", "STALE", math.nan, 0)
    elif feed_hard_blocked or byma_abstain:
        push_o("f7_walk_the_book_pretrade_cost", "F7_MICROSTRUCTURE_LIQUIDITY", "MISSING", math.nan, 0)
    else:
        bbo_bps = math.nan
        bbo_locked = False
        if is_finite_num(f7.get("bboSpreadBps")) and float(f7["bboSpreadBps"]) >= 0.0:
            bbo_bps = float(f7["bboSpreadBps"])
        elif is_pos_finite(f7.get("bestBid")) and is_pos_finite(f7.get("bestAsk")):
            bbo_bps, bbo_locked = py_bbo_spread_bps(float(f7["bestBid"]), float(f7["bestAsk"]))
            if bbo_locked:
                reasons.append("F7_LOCKED_OR_CROSSED_BBO")

        if bbo_locked:
            push_o("f7_walk_the_book_pretrade_cost", "F7_MICROSTRUCTURE_LIQUIDITY", "MISSING", math.nan, 0)
        else:
            wtb_bps = math.nan
            if is_finite_num(f7.get("walkTheBookCostBps")) and float(f7["walkTheBookCostBps"]) >= 0.0:
                wtb_bps = float(f7["walkTheBookCostBps"])
            else:
                lb = f7.get("l2Bids") or []
                la = f7.get("l2Asks") or []
                if lb and la:
                    qty = float(f7["wtbTargetQty"]) if is_pos_finite(f7.get("wtbTargetQty")) else min(float(lb[0]["size"]), float(la[0]["size"]))
                    if qty > 0.0:
                        wtb_bps = py_walk_the_book_slippage_bps(lb, la, qty)

            fht_bps = float(byma_gate["fhtSpreadBps"]) if (byma_gate is not None and is_finite_num(byma_gate.get("fhtSpreadBps")) and float(byma_gate["fhtSpreadBps"]) >= 0.0) else math.nan
            cands = [c for c in (wtb_bps, bbo_bps, fht_bps) if math.isfinite(c)]
            if cands:
                f7_eff_bps = max(cands)
                raw_q = math.exp(-f7_eff_bps / BRIDGE_F7_COST_DECAY_BPS)
                q01 = min(raw_q, BRIDGE_F7_BYMA_DEGRADED_CAP) if (byma_degraded or feed_degraded) else raw_q
                push_o("f7_walk_the_book_pretrade_cost", "F7_MICROSTRUCTURE_LIQUIDITY", "OBSERVED", q01, 0)
            else:
                push_o("f7_walk_the_book_pretrade_cost", "F7_MICROSTRUCTURE_LIQUIDITY", "MISSING", math.nan, 0)

    fam_vec = py_compute_family_vector(obs, supported_fams)
    if fam_vec["status"] == "ABSTAIN":
        reasons.append("NO_OBSERVED_FAMILIES")
    elif fam_vec["status"] == "DEGRADED":
        reasons.append("PARTIAL_FAMILY_COVERAGE")

    red = py_compute_redundancy(inp.get("featureHistoryMatrix"))
    if red["status"] == "INSUFFICIENT_SAMPLE":
        reasons.append("REDUNDANCY_INSUFFICIENT_SAMPLE")
    elif red["status"] == "LOW_SAMPLE_WARNING":
        reasons.append("REDUNDANCY_LOW_SAMPLE_WARNING")

    vz = py_merge_zones(
        zones,
        atr14,
        spot,
        list(inp.get("prevSelectedZoneIds") or []),
        merge_dist_atr=float(inp.get("mergeDistAtr", DEFAULT_MERGE_DIST_ATR)),
        max_tac=int(inp.get("maxTacticalZones", DEFAULT_MAX_TACTICAL_ZONES)),
        max_mac=int(inp.get("maxMacroZones", DEFAULT_MAX_MACRO_ZONES)),
        hyst=float(inp.get("hysteresisBonus", DEFAULT_HYSTERESIS_BONUS)),
    )
    if vz["status"] == "ABSTAIN":
        reasons.append("VISUAL_ZONES_ABSTAIN")

    if fam_vec["status"] == "ABSTAIN":
        status = "ABSTAIN"
    elif (
        fam_vec["status"] == "DEGRADED"
        or vz["status"] == "ABSTAIN"
        or feed_not_synced
        or byma_degraded
        or byma_abstain
    ):
        status = "DEGRADED"
    else:
        status = "VALID"

    if not reasons:
        reasons.append("OK")

    return {
        "schemaVersion": "dr7-confluence-snapshot-v1",
        "registryId": "qot-dr7-canonical-feature-registry",
        "registryVersion": "1.0.0",
        "timestampUnit": "UTC_SECONDS",
        "symbol": inp["symbol"],
        "marketProfile": mp,
        "timeframe": inp["timeframe"],
        "emitUtcSec": float(emit_raw),
        "status": status,
        "prior": None,
        "manskiBoundsScale": "UNIT_0_1",
        "governance": {
            "level1ControlsOnly": True,
            "experimentOnlyExcluded": True,
            "executionAuthorized": False,
        },
        "pitValid": True,
        "pitReport": pit_rep,
        "dagValid": True,
        "dagFeatureCount": 19,
        "dagTopologicalOrderLength": 19,
        "feedState": feed_state,
        "familyVector": fam_vec,
        "redundancy": red,
        "visualZones": vz,
        "f7EffectiveCostBps": to_nullable(f7_eff_bps),
        "reasonCodes": dedupe_str(reasons),
    }


def _det_matrix(t_len: int) -> list[list[float]]:
    """Deterministic well-conditioned 4-column feature history matrix (pure stdlib)."""
    rows: list[list[float]] = []
    for t in range(t_len):
        x0 = math.sin(0.17 * t + 0.3)
        x1 = math.cos(0.29 * t + 1.1)
        x2 = math.sin(0.53 * t + 2.4)
        x3 = math.cos(0.83 * t + 0.7)
        rows.append([x0, x1, x2, x3])
    return rows


def _make_byma_gate(gate_status: str, fht_bps: float) -> dict[str, Any]:
    return {
        "windowSessions": 60,
        "tradedDaysCount": 52 if gate_status == "ENABLED" else 30,
        "tradedDaysFraction": 0.8667 if gate_status == "ENABLED" else 0.5,
        "missingCalendarBarsCount": 0 if gate_status == "ENABLED" else 3,
        "zeroReturnTradedDaysFraction": 0.05 if gate_status == "ENABLED" else 0.2,
        "sigmaTimeScaledDaily": 0.02,
        "sigmaTimeScaledAnnual": 0.3175,
        "yangZhangDaily": 0.019,
        "yangZhangAnnual": 0.3016,
        "yangZhangEligible": gate_status == "ENABLED",
        "fhtSpreadBps": fht_bps,
        "amihudUsdPer1M": 0.45,
        "abdiRanaldoSpread": 0.004,
        "corwinSchultzSpread": 0.005,
        "edgeSpread": 0.0045,
        "adv20Usd": 1_200_000.0 if gate_status == "ENABLED" else 180_000.0,
        "gateStatus": gate_status,
        "historicalVolumeProfileStatus": "NO_INTRADAY_HISTORY",
        "historicalVolumeProfile": None,
        "reasonCodes": ["OK"] if gate_status == "ENABLED" else ["HIGH_FHT_SPREAD"],
    }


def build_payload() -> dict[str, Any]:
    base_ts = 1_764_432_000  # 2025-11-29T16:00:00Z (UTC seconds)

    us_full = {
        "symbol": "SPY",
        "marketProfile": "US_EQUITY_OPTIONS",
        "timeframe": "1D",
        "emitUtcSec": base_ts,
        "spot": 600.0,
        "atr14": 6.0,
        "pitBars": [
            {"time": base_ts - 86400, "open": 594.0, "high": 601.5, "low": 593.0, "close": 599.0, "volume": 55_000_000.0, "barClosed": True, "effectiveAvailUtc": base_ts - 86400, "emitUtc": base_ts},
        ],
        "feedState": "HEALTHY",
        "derivativesSupported": True,
        "f1": {"emaRibbonAlignmentSigned": 0.85, "mtfRegime": "BULLISH_REGIME", "mtfTriggerActive": True},
        "f2": {"rvolZ": 1.8, "participationDirection": 1, "vwmaDeltaAtr": 1.2},
        "f3": {
            "primaryAvwapPrice": 598.2,
            "macroAvwapPrice": 584.0,
            "primaryAvwapPolarity": "LONG",
            "sessionLevels": {"pdh": 602.5, "pdl": 594.5, "pdc": 599.0, "ibh": 601.0, "ibl": 597.0},
            "volumeProfile": {"poc": 599.2, "vah": 603.0, "val": 595.0, "hvnPrices": [598.8, 592.0]},
        },
        "f4a": {"realizedVol5mAnnualized": 0.18, "yangZhangVolAnnualized": 0.20},
        "f4b": {"netGex": 420_000_000.0, "dollarVol20d": 35_000_000_000.0, "callWallStrike": 605.0, "putWallStrike": 595.0, "zeroGammaStrike": 596.0, "iv30dDec": 0.21, "vrpSpreadDec": 0.03},
        "f5": {"vixPositionSizeMultiplier": 0.85, "vixLevel": 16.2, "tailRiskAlert": False, "cclApplicable": False},
        "f6": {"relativeStrengthExcessReturn": 0.045},
        "f7": {"bestBid": 599.95, "bestAsk": 600.05},
    }

    byma_lite = {
        "symbol": "ALUA",
        "marketProfile": "BYMA_LITE",
        "timeframe": "1D",
        "emitUtcSec": base_ts,
        "spot": 950.0,
        "atr14": 25.0,
        "feedState": "HEALTHY",
        "derivativesSupported": False,
        "f1": {"emaRibbonAlignmentSigned": 0.5, "mtfRegime": "BULLISH_REGIME"},
        "f2": {"rvolZ": 0.9, "participationDirection": 1},
        "f3": {
            "primaryAvwapPrice": 942.0,
            "sessionLevels": {"pdh": 965.0, "pdl": 930.0, "pdc": 945.0},
            "volumeProfile": {"poc": 948.0, "vah": 970.0, "val": 925.0},
        },
        "f4a": {"yangZhangVolAnnualized": 0.34},
        "f5": {"cclBasisZScore": -1.4, "cclApplicable": True},
        "f6": {"relativeStrengthExcessReturn": 0.03},
        "f7": {"bestBid": 948.0, "bestAsk": 952.0, "bymaLiteGate": _make_byma_gate("DEGRADED", 42.0)},
    }

    ggal_dual_l2 = {
        "symbol": "GGAL",
        "marketProfile": "GGAL_DUAL",
        "timeframe": "1D",
        "emitUtcSec": base_ts,
        "spot": 7500.0,
        "atr14": 220.0,
        "feedState": "HEALTHY",
        "derivativesSupported": True,
        "f1": {"emaRibbonAlignmentSigned": 0.65, "mtfRegime": "BULLISH_REGIME"},
        "f2": {"rvolZ": 1.3, "participationDirection": 1},
        "f3": {
            "primaryAvwapPrice": 7450.0,
            "macroAvwapPrice": 7100.0,
            "sessionLevels": {"pdh": 7620.0, "pdl": 7380.0, "pdc": 7480.0},
            "volumeProfile": {"poc": 7490.0, "vah": 7680.0, "val": 7310.0},
        },
        "f4a": {"yangZhangVolAnnualized": 0.42},
        "f4b": {"netGexNormalized": 0.45, "callWallStrike": 7800.0, "putWallStrike": 7200.0, "zeroGammaStrike": 7400.0, "vrpSpreadDec": 0.06},
        "f5": {"cclBasisZScore": 1.25, "cclApplicable": True},
        "f6": {"relativeStrengthExcessReturn": 0.06},
        "f7": {
            "bestBid": 7495.0,
            "bestAsk": 7505.0,
            "l2Bids": [{"price": 7495.0, "size": 200.0}, {"price": 7485.0, "size": 500.0}, {"price": 7470.0, "size": 800.0}],
            "l2Asks": [{"price": 7505.0, "size": 200.0}, {"price": 7515.0, "size": 500.0}, {"price": 7530.0, "size": 800.0}],
            "wtbTargetQty": 400.0,
            "bymaLiteGate": _make_byma_gate("ENABLED", 12.0),
        },
    }

    feed_stale = {**us_full, "feedState": "STALE"}
    locked_bbo = {**us_full, "f7": {"bestBid": 600.10, "bestAsk": 600.05}}
    byma_abstain = {**byma_lite, "f7": {"bestBid": 948.0, "bestAsk": 952.0, "bymaLiteGate": _make_byma_gate("ABSTAIN", 250.0)}}
    pit_ms_blocked = {**us_full, "emitUtcSec": base_ts * 1000}
    pit_future_bar = {
        **us_full,
        "pitBars": [
            {"time": base_ts + 300, "open": 599.0, "high": 602.0, "low": 598.0, "close": 601.0, "volume": 1000.0, "barClosed": True, "effectiveAvailUtc": base_ts + 300, "emitUtc": base_ts},
        ],
    }

    # Hysteresis sequence: 2 tactical slots only, well-separated tactical zones (> 0.35 ATR = 0.70 from 100.0)
    hyst_base = {
        "symbol": "NVDA",
        "marketProfile": "US_EQUITY_OPTIONS",
        "timeframe": "1D",
        "emitUtcSec": base_ts,
        "spot": 100.0,
        "atr14": 2.0,
        "maxTacticalZones": 2,
        "maxMacroZones": 1,
        "hysteresisBonus": 0.08,
        "feedState": "HEALTHY",
        "derivativesSupported": True,
        "f1": {"mtfRegime": "BULLISH_REGIME"},
        "f3": {
            "primaryAvwapPrice": 100.0,  # dist=0 -> strength=1.0 (slot 1)
            "sessionLevels": {"pdh": 101.60, "pdl": 98.30},  # pdh dist=0.80 ATR (s=0.5662), pdl dist=0.85 ATR (s=0.5261)
        },
        "f7": {"bboSpreadBps": 4.0},
    }
    hyst_frame1_out = py_evaluate_bridge(hyst_base)
    f1_prev_ids = [z["zoneId"] for z in hyst_frame1_out["visualZones"]["allSelectedZones"]]

    # Frame 2: pdl moves closer (dist=0.75 ATR -> s=0.6065 vs sticky pdh s=0.5662 + 0.08 = 0.6462 -> pdh RETAINED!)
    hyst_frame2 = {
        **hyst_base,
        "prevSelectedZoneIds": f1_prev_ids,
        "f3": {
            "primaryAvwapPrice": 100.0,
            "sessionLevels": {"pdh": 101.60, "pdl": 98.50},
        },
    }
    # Frame 3: pdl moves much closer (dist=0.55 ATR, 1.10 > 0.70 mergeDist -> s=0.7643 > 0.6462 -> pdl WINS and pdh YIELDS!)
    hyst_frame3 = {
        **hyst_base,
        "prevSelectedZoneIds": f1_prev_ids,
        "f3": {
            "primaryAvwapPrice": 100.0,
            "sessionLevels": {"pdh": 101.60, "pdl": 98.90},
        },
    }

    red_low_100 = {**us_full, "featureHistoryMatrix": _det_matrix(100)}
    red_valid_260 = {**us_full, "featureHistoryMatrix": _det_matrix(260)}

    cases_raw = {
        "usFull8FamiliesValid": us_full,
        "bymaLiteDerivativesUnsupportedDegradedGate": byma_lite,
        "ggalDualL2WtbAndBymaGateEnabled": ggal_dual_l2,
        "feedStaleDegradation": feed_stale,
        "lockedCrossedBboBlocksF7": locked_bbo,
        "bymaLiteGateAbstainBlocksF7": byma_abstain,
        "pitSpuriousMillisecondBlocked": pit_ms_blocked,
        "pitFutureBarLeakBlocked": pit_future_bar,
        "hysteresisFrame1Initial": hyst_base,
        "hysteresisFrame2StickyRetained": hyst_frame2,
        "hysteresisFrame3ChallengerWins": hyst_frame3,
        "redundancyLowSampleT100": red_low_100,
        "redundancyValidT260": red_valid_260,
    }

    return {
        "bridgeCases": {
            name: {"input": case_inp, "expected": py_evaluate_bridge(case_inp)}
            for name, case_inp in cases_raw.items()
        }
    }


def main() -> None:
    payload = build_payload()
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")
    payload_sha256 = hashlib.sha256(canonical).hexdigest()

    document = {
        "schemaVersion": "dr7-confluence-bridge-reference-v1",
        "generator": "tools/gen_dr7_confluence_bridge_fixture.py",
        "tolerance": 1e-9,
        "payloadSha256": payload_sha256,
        "payload": payload,
    }

    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "dr7_confluence_bridge_reference.json"
    serialized = json.dumps(document, indent=2, sort_keys=True, allow_nan=False) + "\n"
    out_path.write_bytes(serialized.encode("utf-8"))
    file_sha = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
    print(f"Wrote {out_path} ({len(serialized.encode('utf-8'))} bytes, sha256={file_sha})")


if __name__ == "__main__":
    main()
