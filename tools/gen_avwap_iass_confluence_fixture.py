#!/usr/bin/env python3
"""Independent mathematical oracle for Pieza P0-3 (AVWAP IASS, Manski Bounds & Spatial Confluence).

Pure Python standard library implementation derived strictly from the mathematical
specification of P0-3:
  - No imports, execution, or transcription of TypeScript modules.
  - Emits strict RFC 8259 JSON (`allow_nan=False`), serializing non-finite values as `null`
    alongside explicit numeric state classifications (`FINITE` vs `NAN`).
  - Deterministic across runs (no wall-clock timestamps, host paths, or RNG).
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

PILLAR_WEIGHTS: dict[str, float] = {
    "M": 0.30,
    "D": 0.30,
    "F": 0.20,
    "S": 0.20,
}

M_SUBWEIGHTS: dict[str, float] = {
    "M_rvol": 0.50,
    "M_float": 0.30,
    "M_auction": 0.20,
}

D_SUBWEIGHTS: dict[str, float] = {
    "D_move": 0.45,
    "D_shock": 0.25,
    "D_iv": 0.20,
    "D_term": 0.10,
}

S_SUBWEIGHTS: dict[str, float] = {
    "S_gap": 0.50,
    "S_disp": 0.50,
}

FAMILY_PRIORS: dict[str, float] = {
    "IPO_DIRECT": 0.90,
    "INDEX_REBAL": 0.80,
    "SECONDARY_OFFERING": 0.75,
    "EARNINGS_BLOWOUT": 0.70,
    "EARNINGS_INLINE": 0.70,
    "POST_OPEX": 0.65,
    "CALENDAR_YTD": 0.65,
    "CALENDAR_QTD": 0.65,
    "MACRO_EVENT": 0.60,
    "MACRO_SHOCK": 0.60,
    "CALENDAR_MTD": 0.40,
    "CALENDAR_WTD": 0.40,
    "STRUCTURAL": 0.25,
    "VOLUME_CLIMAX": 0.25,
    "BREAKAWAY_GAP": 0.25,
    "SWING_CAUSAL": 0.25,
    "SWING_NO_RVOL": 0.25,
    "OPTIONS_FLOW_SHOCK": 0.35,
    "EX_DIVIDEND_REGULAR": 0.15,
}

BOUNCE_WEIGHTS: dict[str, float] = {
    "walls": 0.40,
    "vp_hard_max": 0.35,
    "cvd_absorption": 0.25,
}

BREAKOUT_WEIGHTS: dict[str, float] = {
    "zero_gamma": 0.35,
    "vp_lvn": 0.25,
    "rvol": 0.25,
    "cvd_directional": 0.15,
}

TIER_1_MIN = 70.0
TIER_2_MIN = 45.0
LEGACY_PRIOR_FIXED = 35.0
KERNEL_SIGMA_ATR = 0.35
MEAN_REV_BAND_THRESHOLD_ATR = 0.25


def norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def inv_norm_cdf(p: float) -> float:
    if p <= 0.0:
        return -12.0
    if p >= 1.0:
        return 12.0
    lo, hi = -12.0, 12.0
    for _ in range(100):
        mid = 0.5 * (lo + hi)
        if norm_cdf(mid) < p:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def inv_float_turnover(target_score: float, scale: float = 0.03) -> float:
    if target_score <= 0.0:
        return 0.0
    if target_score >= 1.0:
        return 3.0
    return -scale * math.log(1.0 - target_score)


def inv_d_move_ratio(target_score: float, k: float = 2.5) -> float:
    if target_score >= 1.0:
        return 30.0
    if target_score <= 0.0:
        return 0.0
    return 1.0 - math.log((1.0 / target_score) - 1.0) / k


def inv_exp_decay(target_score: float, scale: float = 2.0) -> float:
    if target_score <= 0.0:
        return 0.0
    if target_score >= 1.0:
        return 200.0
    return -scale * math.log(1.0 - target_score)


def inv_abs_tanh(target_score: float, scale: float) -> float:
    if target_score <= 0.0:
        return 0.0
    if target_score >= 1.0:
        return 30.0 * scale
    return scale * math.atanh(target_score)


def json_num(val: float) -> float | None:
    return val if math.isfinite(val) else None


def num_state(val: float) -> str:
    return "FINITE" if math.isfinite(val) else "NAN"


def clean_unit(num: float, den: float) -> float:
    if not (math.isfinite(num) and math.isfinite(den) and den > 0.0):
        return math.nan
    raw = num / den
    if -1e-12 <= raw < 0.0:
        return 0.0
    if 1.0 < raw <= 1.0 + 1e-12:
        return 1.0
    return raw


def clean_score_100(val: float) -> float:
    if not math.isfinite(val):
        return math.nan
    if -1e-12 <= val < 0.0:
        return 0.0
    if 100.0 < val <= 100.0 + 1e-12:
        return 100.0
    return val


def is_valid_finite(val: Any) -> bool:
    if val is None or isinstance(val, bool):
        return False
    return math.isfinite(float(val))


def eval_subpillar(values: dict[str, float | None], weights: dict[str, float]) -> tuple[float | None, float]:
    total_w = math.fsum(weights.values())
    obs_w = 0.0
    obs_q = 0.0
    for k, w in weights.items():
        v = values.get(k)
        if v is not None and math.isfinite(v) and w > 0.0:
            obs_w += w
            obs_q += w * v
    if obs_w <= 0.0 or total_w <= 0.0:
        return None, 0.0
    score = max(0.0, min(1.0, obs_q / obs_w))
    cov = clean_unit(obs_w, total_w)
    return score, cov


def oracle_compute_iass(features: dict[str, Any]) -> dict[str, Any]:
    family = str(features["family"])
    polarity = str(features.get("polarity", "NEUTRAL"))
    asof = int(features.get("featureAsof", 1_700_000_000))
    market_profile = features.get("marketProfile")
    derivs_supported_flag = features.get("derivativesSupported")
    explicit_app: dict[str, str] = dict(features.get("pillarApplicability") or {})
    freshness: dict[str, str] = dict(features.get("pillarFreshness") or {})

    default_d_app = "APPLICABLE"
    if derivs_supported_flag is False or market_profile == "BYMA_LITE":
        default_d_app = "NOT_SUPPORTED"

    app_state: dict[str, str] = {
        "M": explicit_app.get("M", "APPLICABLE"),
        "D": explicit_app.get("D", default_d_app),
        "F": explicit_app.get("F", "APPLICABLE"),
        "S": explicit_app.get("S", "APPLICABLE"),
    }

    reasons: list[str] = []
    comp_scores: dict[str, float | None] = {
        "M_rvol": None,
        "M_float": None,
        "M_auction": None,
        "D_move": None,
        "D_shock": None,
        "D_iv": None,
        "D_term": None,
        "F_prior": None,
        "F_surprise": None,
        "S_gap": None,
        "S_disp": None,
    }
    pillar_scores: dict[str, float | None] = {"M": None, "D": None, "F": None, "S": None}
    comp_cov: dict[str, float] = {"M": 0.0, "D": 0.0, "F": 0.0, "S": 0.0}
    pillar_availability: dict[str, str] = {}

    # Pillar M
    if app_state["M"] != "APPLICABLE":
        pillar_availability["M"] = app_state["M"]
    elif freshness.get("M") == "STALE":
        pillar_availability["M"] = "STALE"
        reasons.append("PILLAR_M_STALE")
    else:
        m_rvol = norm_cdf(float(features["rvolZ"])) if is_valid_finite(features.get("rvolZ")) else None
        m_float = None
        if is_valid_finite(features.get("floatTurnoverPct")) and float(features["floatTurnoverPct"]) >= 0.0:
            ft = float(features["floatTurnoverPct"])
            pit_ok = bool(features.get("floatIsPit", False)) and (
                features.get("floatAsofUtcS") is None or int(features["floatAsofUtcS"]) <= asof
            )
            if pit_ok:
                m_float = 1.0 - math.exp(-ft / 0.03)
            elif bool(features.get("allowNonPitFloatSensitivity", False)):
                reasons.extend(["FLOAT_NON_PIT_SNAPSHOT", "FLOAT_NON_PIT_SENSITIVITY_ENABLED"])
                m_float = 1.0 - math.exp(-ft / 0.03)
            else:
                reasons.append("FLOAT_NON_PIT_SNAPSHOT")
        m_auction = norm_cdf(float(features["auctionRatioZ"])) if is_valid_finite(features.get("auctionRatioZ")) else None
        comp_scores["M_rvol"] = m_rvol
        comp_scores["M_float"] = m_float
        comp_scores["M_auction"] = m_auction
        s_m, cov_m = eval_subpillar({"M_rvol": m_rvol, "M_float": m_float, "M_auction": m_auction}, M_SUBWEIGHTS)
        pillar_scores["M"] = s_m
        comp_cov["M"] = cov_m
        pillar_availability["M"] = (
            "MISSING" if (s_m is None or cov_m <= 0.0) else ("OBSERVED_COMPLETE" if cov_m >= 1.0 - 1e-12 else "OBSERVED_PARTIAL")
        )

    # Pillar D
    if app_state["D"] != "APPLICABLE":
        pillar_availability["D"] = app_state["D"]
    elif freshness.get("D") == "STALE":
        pillar_availability["D"] = "STALE"
        reasons.append("PILLAR_D_STALE")
    elif not bool(features.get("oratsOpraCovered", True)):
        pillar_availability["D"] = "MISSING"
        reasons.append("MISSING_ORATS_OPRA_COVERAGE")
    else:
        if features.get("oiSource") == "MASSIVE_FALLBACK":
            reasons.append("ORATS_OI_FALLBACK_MASSIVE")
        d_move = None
        if (
            is_valid_finite(features.get("realizedReturn"))
            and is_valid_finite(features.get("impliedMoveDec"))
            and float(features["impliedMoveDec"]) > 0.0
        ):
            imp_avail = features.get("impliedMoveAvailableAtUtcS")
            ret_start = features.get("realizedReturnStartTsUtcS")
            if imp_avail is not None and ret_start is not None and int(imp_avail) > int(ret_start):
                reasons.append("IMPLIED_MOVE_NOT_EX_ANTE_EXCLUDED")
            elif imp_avail is not None and int(imp_avail) > asof:
                reasons.append("IMPLIED_MOVE_FUTURE_EXCLUDED")
            else:
                ratio = abs(float(features["realizedReturn"])) / float(features["impliedMoveDec"])
                exp_arg = max(-60.0, min(60.0, -2.5 * (ratio - 1.0)))
                d_move = 1.0 / (1.0 + math.exp(exp_arg))
        d_shock = (
            1.0 - math.exp(-max(0.0, float(features["oiGexShock"])) / 2.0)
            if is_valid_finite(features.get("oiGexShock"))
            else None
        )
        d_iv = norm_cdf(float(features["ivChangeZ"])) if is_valid_finite(features.get("ivChangeZ")) else None
        d_term = None
        if is_valid_finite(features.get("termTransitionScore")):
            vt = float(features["termTransitionScore"])
            if 0.0 <= vt <= 1.0:
                d_term = vt
            else:
                reasons.append("INVALID_D_TERM_OUT_OF_UNIT_RANGE")
        comp_scores["D_move"] = d_move
        comp_scores["D_shock"] = d_shock
        comp_scores["D_iv"] = d_iv
        comp_scores["D_term"] = d_term
        s_d, cov_d = eval_subpillar(
            {"D_move": d_move, "D_shock": d_shock, "D_iv": d_iv, "D_term": d_term},
            D_SUBWEIGHTS,
        )
        if s_d is None:
            reasons.append("PILLAR_D_NO_VALID_SUBCOMPONENTS")
        pillar_scores["D"] = s_d
        comp_cov["D"] = cov_d
        pillar_availability["D"] = (
            "MISSING" if (s_d is None or cov_d <= 0.0) else ("OBSERVED_COMPLETE" if cov_d >= 1.0 - 1e-12 else "OBSERVED_PARTIAL")
        )

    # Pillar F
    if app_state["F"] != "APPLICABLE":
        pillar_availability["F"] = app_state["F"]
    elif freshness.get("F") == "STALE":
        pillar_availability["F"] = "STALE"
        reasons.append("PILLAR_F_STALE")
    elif not bool(features.get("catalystDataAvailable", True)):
        pillar_availability["F"] = "MISSING"
        reasons.append("CATALYST_DATA_UNAVAILABLE")
    else:
        fam_key = family.strip().upper()
        f_prior = FAMILY_PRIORS.get(fam_key)
        f_surprise = None
        if f_prior is None:
            reasons.append(f"UNREGISTERED_FAMILY_PRIOR:{fam_key}")
            pillar_availability["F"] = "MISSING"
        else:
            s_f = f_prior
            if is_valid_finite(features.get("actualValue")) and is_valid_finite(features.get("estimatedValue")):
                pit_ok = bool(features.get("surpriseIsPitVerified", False)) and (
                    features.get("surpriseAvailableAtUtcS") is None
                    or int(features["surpriseAvailableAtUtcS"]) <= asof
                )
                if pit_ok:
                    denom = max(abs(float(features["estimatedValue"])), 0.05)
                    raw_surp = abs(float(features["actualValue"]) - float(features["estimatedValue"])) / denom
                    f_surprise = math.tanh(raw_surp / 0.50)
                    s_f = 0.80 * f_prior + 0.20 * f_surprise
                else:
                    reasons.append("SURPRISE_EXCLUDED_NON_PIT")
            comp_scores["F_prior"] = f_prior
            comp_scores["F_surprise"] = f_surprise
            pillar_scores["F"] = s_f
            comp_cov["F"] = 1.0
            pillar_availability["F"] = "OBSERVED_COMPLETE"

    # Pillar S
    if app_state["S"] != "APPLICABLE":
        pillar_availability["S"] = app_state["S"]
    elif freshness.get("S") == "STALE":
        pillar_availability["S"] = "STALE"
        reasons.append("PILLAR_S_STALE")
    else:
        atr_ok = bool(features.get("atrValid", True)) and (
            features.get("atrAvailableAtUtcS") is None or int(features["atrAvailableAtUtcS"]) <= asof
        )
        if not atr_ok:
            reasons.append("ATR_UNAVAILABLE_OR_NON_CAUSAL")
            pillar_availability["S"] = "MISSING"
        else:
            s_gap = (
                math.tanh(abs(float(features["gapAtr"])) / 1.5)
                if is_valid_finite(features.get("gapAtr"))
                else None
            )
            s_disp = (
                math.tanh(abs(float(features["closeDispAtr"])) / 2.0)
                if is_valid_finite(features.get("closeDispAtr"))
                else None
            )
            comp_scores["S_gap"] = s_gap
            comp_scores["S_disp"] = s_disp
            s_s, cov_s = eval_subpillar({"S_gap": s_gap, "S_disp": s_disp}, S_SUBWEIGHTS)
            pillar_scores["S"] = s_s
            comp_cov["S"] = cov_s
            pillar_availability["S"] = (
                "MISSING"
                if (s_s is None or cov_s <= 0.0)
                else ("OBSERVED_COMPLETE" if cov_s >= 1.0 - 1e-12 else "OBSERVED_PARTIAL")
            )

    w_system = math.fsum(PILLAR_WEIGHTS.values())
    w_applicable = 0.0
    w_observed = 0.0
    q_observed = 0.0
    effective_weights: dict[str, float] = {}
    weighted_contributions: dict[str, float] = {}

    for p in ("M", "D", "F", "S"):
        w_j = PILLAR_WEIGHTS[p]
        a_j = 1.0 if app_state[p] == "APPLICABLE" else 0.0
        w_applicable += a_j * w_j
        s_j = pillar_scores[p]
        cov_j = comp_cov[p]
        if a_j == 1.0 and cov_j > 0.0 and s_j is not None and math.isfinite(s_j):
            e_j = w_j * cov_j
            c_j = e_j * s_j
        else:
            e_j = 0.0
            c_j = 0.0
        effective_weights[p] = e_j
        weighted_contributions[p] = c_j
        w_observed += e_j
        q_observed += c_j

    if w_applicable <= 0.0:
        applicable_cov = math.nan
        system_cov = 0.0 if w_system > 0.0 else math.nan
        score_available = math.nan
        manski_lo, manski_hi = 0.0, 100.0
        score_conservative = 0.0
        tier = "INSUFFICIENT_DATA"
        status = "INSUFFICIENT_DATA"
        reasons.append("NO_APPLICABLE_PILLARS")
    elif w_observed <= 0.0:
        applicable_cov = 0.0
        system_cov = 0.0
        score_available = math.nan
        manski_lo, manski_hi = 0.0, 100.0
        score_conservative = 0.0
        tier = "INSUFFICIENT_DATA"
        status = "INSUFFICIENT_DATA"
        reasons.append("ZERO_DATA_COVERAGE")
    else:
        applicable_cov = clean_unit(w_observed, w_applicable)
        system_cov = clean_unit(w_observed, w_system)
        score_available = clean_score_100(100.0 * q_observed / w_observed)
        manski_lo = clean_score_100(100.0 * q_observed / w_applicable)
        manski_hi = clean_score_100(manski_lo + 100.0 * max(0.0, w_applicable - w_observed) / w_applicable)
        score_conservative = manski_lo
        if not (math.isfinite(applicable_cov) and applicable_cov > 0.0 and math.isfinite(score_available)):
            tier = "INSUFFICIENT_DATA"
        elif score_conservative >= TIER_1_MIN:
            tier = "TIER_1"
        elif score_conservative >= TIER_2_MIN:
            tier = "TIER_2"
        else:
            tier = "NOISE"
        status = "OK" if applicable_cov >= 1.0 - 1e-12 else "PARTIAL_COVERAGE"

    dedup_reasons = list(dict.fromkeys(reasons))
    return {
        "w_system": w_system,
        "w_applicable": w_applicable,
        "w_observed": w_observed,
        "q_observed": q_observed,
        "effective_weights": effective_weights,
        "weighted_contributions": weighted_contributions,
        "applicable_coverage": json_num(applicable_cov),
        "applicable_coverage_state": num_state(applicable_cov),
        "system_coverage": json_num(system_cov),
        "system_coverage_state": num_state(system_cov),
        "data_coverage": json_num(system_cov),
        "score_available": json_num(score_available),
        "score_available_state": num_state(score_available),
        "score_renormalized": json_num(score_available),
        "score_conservative": score_conservative,
        "manski_worst_case_bounds": [manski_lo, manski_hi],
        "manski_width": manski_hi - manski_lo,
        "tier": tier,
        "status": status,
        "pillar_scores": pillar_scores,
        "component_scores": comp_scores,
        "component_coverage": comp_cov,
        "pillar_availability": pillar_availability,
        "degradation_reasons": dedup_reasons,
    }


def atr_kernel(avwap: float, level: float | None, atr14: float) -> float:
    if not (math.isfinite(avwap) and avwap > 0.0 and math.isfinite(atr14) and atr14 > 0.0):
        return math.nan
    if level is None or not (math.isfinite(level) and level > 0.0):
        return 0.0
    delta = abs(avwap - level) / atr14
    return math.exp(-(delta * delta) / (2.0 * KERNEL_SIGMA_ATR * KERNEL_SIGMA_ATR))


def oracle_compute_confluence(inp: dict[str, Any]) -> dict[str, Any]:
    avwap = inp.get("avwapPrice")
    atr14 = inp.get("atr14")
    avwap_f = float(avwap) if is_valid_finite(avwap) else math.nan
    atr_f = float(atr14) if is_valid_finite(atr14) else math.nan
    derivs_supported = inp.get("derivativesSupported", True) is not False
    polarity = str(inp["polarity"]) if inp.get("polarity") is not None else "NEUTRAL"
    has_eligible_anchor = inp.get("hasEligibleAnchor", True) is not False

    spy_iv = inp.get("spyIv30dDec")
    if is_valid_finite(spy_iv) and float(spy_iv) > 0.0:
        iv = float(spy_iv)
        vol_regime = "LOW_VOL_CHOP" if iv < 0.15 else ("MID_VOL" if iv <= 0.25 else "HIGH_VOL_TREND")
    else:
        vol_regime = "UNKNOWN"

    w_sys_b = math.fsum(BOUNCE_WEIGHTS.values())
    w_sys_bo = math.fsum(BREAKOUT_WEIGHTS.values())
    w_app_b = w_sys_b - (0.0 if derivs_supported else BOUNCE_WEIGHTS["walls"])
    w_app_bo = w_sys_bo - (0.0 if derivs_supported else BREAKOUT_WEIGHTS["zero_gamma"])

    if not (math.isfinite(avwap_f) and avwap_f > 0.0 and math.isfinite(atr_f) and atr_f > 0.0):
        return {
            "polarity_resolved": polarity,
            "derivatives_supported": derivs_supported,
            "w_system_bounce": w_sys_b,
            "w_applicable_bounce": w_app_b,
            "w_observed_bounce": 0.0,
            "w_system_breakout": w_sys_bo,
            "w_applicable_breakout": w_app_bo,
            "w_observed_breakout": 0.0,
            "bounce_applicable_coverage": None,
            "bounce_applicable_coverage_state": "NAN",
            "bounce_system_coverage": None,
            "bounce_system_coverage_state": "NAN",
            "breakout_applicable_coverage": None,
            "breakout_applicable_coverage_state": "NAN",
            "breakout_system_coverage": None,
            "breakout_system_coverage_state": "NAN",
            "bounce_score_unit": None,
            "breakout_score_unit": None,
            "bounce_confluence_score": None,
            "bounce_confluence_score_state": "NAN",
            "breakout_confluence_score": None,
            "breakout_confluence_score_state": "NAN",
            "gamma_regime": "UNKNOWN",
            "vol_regime": vol_regime,
            "mean_reversion_context_active": False,
            "spatial_kernels": {
                "callWall": None,
                "putWall": None,
                "zeroGamma": None,
                "vpPoc": None,
                "vpVah": None,
                "vpVal": None,
                "vpHvnMax": None,
                "vpLvnMax": None,
            },
        }

    cw_raw = inp.get("callWall") if derivs_supported else None
    pw_raw = inp.get("putWall") if derivs_supported else None
    zg_raw = inp.get("zeroGamma") if derivs_supported else None

    has_cw = is_valid_finite(cw_raw) and float(cw_raw) > 0.0
    has_pw = is_valid_finite(pw_raw) and float(pw_raw) > 0.0
    has_zg = is_valid_finite(zg_raw) and float(zg_raw) > 0.0

    k_cw = atr_kernel(avwap_f, float(cw_raw) if has_cw else None, atr_f)
    k_pw = atr_kernel(avwap_f, float(pw_raw) if has_pw else None, atr_f)
    k_zg = atr_kernel(avwap_f, float(zg_raw) if has_zg else None, atr_f)

    walls_observed = derivs_supported and (has_cw or has_pw)
    k_wall = 0.0
    if walls_observed:
        valid_wall_kernels: list[float] = []
        if has_cw:
            valid_wall_kernels.append(k_cw)
        if has_pw:
            valid_wall_kernels.append(k_pw)
        if polarity == "LONG" and has_pw and k_pw > 0.0:
            k_wall = max(k_pw, 0.85 * (k_cw if has_cw else 0.0))
        elif polarity == "SHORT" and has_cw and k_cw > 0.0:
            k_wall = max(k_cw, 0.85 * (k_pw if has_pw else 0.0))
        else:
            k_wall = max(valid_wall_kernels)

    vp_poc = float(inp["vpPoc"]) if is_valid_finite(inp.get("vpPoc")) and float(inp["vpPoc"]) > 0.0 else None
    vp_vah = float(inp["vpVah"]) if is_valid_finite(inp.get("vpVah")) and float(inp["vpVah"]) > 0.0 else None
    vp_val = float(inp["vpVal"]) if is_valid_finite(inp.get("vpVal")) and float(inp["vpVal"]) > 0.0 else None
    hvns = [float(x) for x in (inp.get("vpHvns") or []) if is_valid_finite(x) and float(x) > 0.0]
    lvns = [float(x) for x in (inp.get("vpLvns") or []) if is_valid_finite(x) and float(x) > 0.0]

    k_poc = atr_kernel(avwap_f, vp_poc, atr_f)
    k_vah = atr_kernel(avwap_f, vp_vah, atr_f)
    k_val = atr_kernel(avwap_f, vp_val, atr_f)
    k_hvn = max((atr_kernel(avwap_f, lv, atr_f) for lv in hvns), default=0.0)
    k_lvn = max((atr_kernel(avwap_f, lv, atr_f) for lv in lvns), default=0.0)
    k_vp_bounce = max(k_poc, k_vah, k_val, k_hvn)

    vp_bounce_obs = (vp_poc is not None) or (vp_vah is not None) or (vp_val is not None) or (len(hvns) > 0)
    vp_lvn_obs = len(lvns) > 0

    cvd_abs_obs = is_valid_finite(inp.get("cvdAbsorptionScore"))
    cvd_abs = max(0.0, min(1.0, float(inp["cvdAbsorptionScore"]))) if cvd_abs_obs else 0.0

    rvol_obs = is_valid_finite(inp.get("bucketRvolZ"))
    rvol_norm = max(0.0, min(1.0, max(0.0, float(inp["bucketRvolZ"])) / 3.0)) if rvol_obs else 0.0

    cvd_dir_obs = is_valid_finite(inp.get("cvdDirectionalAlignment"))
    cvd_dir = max(0.0, min(1.0, float(inp["cvdDirectionalAlignment"]))) if cvd_dir_obs else 0.0

    w_obs_b = 0.0
    num_b = 0.0
    if walls_observed:
        w_obs_b += BOUNCE_WEIGHTS["walls"]
        num_b += BOUNCE_WEIGHTS["walls"] * k_wall
    if vp_bounce_obs:
        w_obs_b += BOUNCE_WEIGHTS["vp_hard_max"]
        num_b += BOUNCE_WEIGHTS["vp_hard_max"] * k_vp_bounce
    if cvd_abs_obs:
        w_obs_b += BOUNCE_WEIGHTS["cvd_absorption"]
        num_b += BOUNCE_WEIGHTS["cvd_absorption"] * cvd_abs

    w_obs_bo = 0.0
    num_bo = 0.0
    if derivs_supported and has_zg:
        w_obs_bo += BREAKOUT_WEIGHTS["zero_gamma"]
        num_bo += BREAKOUT_WEIGHTS["zero_gamma"] * k_zg
    if vp_lvn_obs:
        w_obs_bo += BREAKOUT_WEIGHTS["vp_lvn"]
        num_bo += BREAKOUT_WEIGHTS["vp_lvn"] * k_lvn
    if rvol_obs:
        w_obs_bo += BREAKOUT_WEIGHTS["rvol"]
        num_bo += BREAKOUT_WEIGHTS["rvol"] * rvol_norm
    if cvd_dir_obs:
        w_obs_bo += BREAKOUT_WEIGHTS["cvd_directional"]
        num_bo += BREAKOUT_WEIGHTS["cvd_directional"] * cvd_dir

    base_b_unit = num_b / w_app_b if w_app_b > 0.0 else math.nan
    base_bo_unit = num_bo / w_app_bo if w_app_bo > 0.0 else math.nan

    dvol = inp.get("dollarVol20d")
    net_gex = inp.get("netGex") if derivs_supported else None
    if is_valid_finite(dvol) and float(dvol) > 0.0 and is_valid_finite(net_gex):
        g0 = 0.01 * float(dvol)
        g = math.tanh(float(net_gex) / g0)
    else:
        g = math.nan

    if not math.isfinite(g):
        gamma_regime = "UNKNOWN"
    elif g > 1e-9:
        gamma_regime = "POSITIVE_GAMMA"
    elif g < -1e-9:
        gamma_regime = "NEGATIVE_GAMMA"
    else:
        gamma_regime = "NEUTRAL"

    contango_val = inp.get("contango") if derivs_supported else None
    contango_pos = is_valid_finite(contango_val) and float(contango_val) > 0.0

    if math.isfinite(g):
        if g >= 0.0:
            b_mult = 1.0 + 0.25 * g + (0.05 if (g > 0.0 and contango_pos) else 0.0)
            bo_mult = max(0.50, 1.0 - 0.25 * g)
        else:
            b_mult = max(0.35, 1.0 - 0.45 * (-g))
            bo_mult = 1.0 + 0.30 * (-g)
    else:
        b_mult = 1.0
        bo_mult = 1.0

    bounce_score = clean_score_100(max(0.0, min(100.0, 100.0 * base_b_unit * b_mult))) if math.isfinite(base_b_unit) else math.nan
    breakout_score = clean_score_100(max(0.0, min(100.0, 100.0 * base_bo_unit * bo_mult))) if math.isfinite(base_bo_unit) else math.nan

    b_app_cov = clean_unit(w_obs_b, w_app_b)
    b_sys_cov = clean_unit(w_obs_b, w_sys_b)
    bo_app_cov = clean_unit(w_obs_bo, w_app_bo)
    bo_sys_cov = clean_unit(w_obs_bo, w_sys_bo)

    mean_rev_active = False
    if has_eligible_anchor and gamma_regime == "POSITIVE_GAMMA" and contango_pos:
        ref_prices = [avwap_f]
        sh_raw = inp.get("sigmaHybrid")
        if is_valid_finite(sh_raw) and float(sh_raw) > 0.0:
            sh = float(sh_raw)
            ref_prices.extend([
                avwap_f + 2.0 * sh,
                avwap_f - 2.0 * sh,
                avwap_f + 2.5 * sh,
                avwap_f - 2.5 * sh,
            ])
        targets: list[float] = []
        if has_cw:
            targets.append(float(cw_raw))  # type: ignore[arg-type]
        if has_pw:
            targets.append(float(pw_raw))  # type: ignore[arg-type]
        if vp_vah is not None:
            targets.append(vp_vah)
        if vp_val is not None:
            targets.append(vp_val)
        thresh = MEAN_REV_BAND_THRESHOLD_ATR * atr_f
        for rp in ref_prices:
            for lv in targets:
                if abs(lv - rp) <= thresh:
                    mean_rev_active = True
                    break
            if mean_rev_active:
                break

    return {
        "polarity_resolved": polarity,
        "derivatives_supported": derivs_supported,
        "w_system_bounce": w_sys_b,
        "w_applicable_bounce": w_app_b,
        "w_observed_bounce": w_obs_b,
        "observed_numerator_bounce": num_b,
        "w_system_breakout": w_sys_bo,
        "w_applicable_breakout": w_app_bo,
        "w_observed_breakout": w_obs_bo,
        "observed_numerator_breakout": num_bo,
        "bounce_applicable_coverage": json_num(b_app_cov),
        "bounce_applicable_coverage_state": num_state(b_app_cov),
        "bounce_system_coverage": json_num(b_sys_cov),
        "bounce_system_coverage_state": num_state(b_sys_cov),
        "breakout_applicable_coverage": json_num(bo_app_cov),
        "breakout_applicable_coverage_state": num_state(bo_app_cov),
        "breakout_system_coverage": json_num(bo_sys_cov),
        "breakout_system_coverage_state": num_state(bo_sys_cov),
        "bounce_score_unit": json_num(base_b_unit * b_mult if math.isfinite(base_b_unit) else math.nan),
        "breakout_score_unit": json_num(base_bo_unit * bo_mult if math.isfinite(base_bo_unit) else math.nan),
        "bounce_confluence_score": json_num(bounce_score),
        "bounce_confluence_score_state": num_state(bounce_score),
        "breakout_confluence_score": json_num(breakout_score),
        "breakout_confluence_score_state": num_state(breakout_score),
        "gamma_regime": gamma_regime,
        "vol_regime": vol_regime,
        "mean_reversion_context_active": mean_rev_active,
        "k_wall_resolved": k_wall if walls_observed else None,
        "spatial_kernels": {
            "callWall": k_cw,
            "putWall": k_pw,
            "zeroGamma": k_zg,
            "vpPoc": k_poc,
            "vpVah": k_vah,
            "vpVal": k_val,
            "vpHvnMax": k_hvn,
            "vpLvnMax": k_lvn,
        },
    }


def make_mds_features_for_target(s_unit: float, cov_key: str) -> dict[str, Any]:
    """Construct exact IASS feature inputs under DEFAULT_IASS_CONFIG achieving target coverages
    and target scores S in {0, 20, 25, 35, 50, 80, 100} from real subcomponent transforms.
    Note: for S = 0, D_move has minimum 1/(1+exp(2.5)) > 0 at ratio=0, so D is marked NOT_SUPPORTED
    (`W_applicable = 0.50` over M=0.30 + S=0.20) to realize exact S = 0 across coverages."""
    if s_unit == 0.0:
        base_zero: dict[str, Any] = {
            "family": "STRUCTURAL",
            "polarity": "NEUTRAL",
            "featureAsof": 1_700_000_000,
            "pillarApplicability": {"D": "NOT_SUPPORTED", "F": "NOT_APPLICABLE"},
            "oratsOpraCovered": False,
            "catalystDataAvailable": False,
            "atrValid": False,
        }
        if cov_key == "0.00":
            return base_zero
        if cov_key == "0.30":
            # M_rvol (0.15) / 0.50 = 0.30
            base_zero.update({"rvolZ": -12.0})
            return base_zero
        if cov_key == "0.50":
            # (M_rvol 0.15 + S_gap 0.10 = 0.25) / 0.50 = 0.50
            base_zero.update({"rvolZ": -12.0, "atrValid": True, "gapAtr": 0.0})
            return base_zero
        if cov_key == "0.80":
            # (M complete 0.30 + S_gap 0.10 = 0.40) / 0.50 = 0.80
            base_zero.update({
                "rvolZ": -12.0,
                "floatTurnoverPct": 0.0,
                "floatIsPit": True,
                "auctionRatioZ": -12.0,
                "atrValid": True,
                "gapAtr": 0.0,
            })
            return base_zero
        if cov_key == "1.00":
            # (M complete 0.30 + S complete 0.20 = 0.50) / 0.50 = 1.00
            base_zero.update({
                "rvolZ": -12.0,
                "floatTurnoverPct": 0.0,
                "floatIsPit": True,
                "auctionRatioZ": -12.0,
                "atrValid": True,
                "gapAtr": 0.0,
                "closeDispAtr": 0.0,
            })
            return base_zero
        raise ValueError(f"Unsupported zero-score cov_key: {cov_key}")

    base: dict[str, Any] = {
        "family": "STRUCTURAL",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "pillarApplicability": {"F": "NOT_APPLICABLE"},
        "oratsOpraCovered": False,
        "catalystDataAvailable": False,
        "atrValid": False,
    }
    rz = inv_norm_cdf(s_unit)
    ft = inv_float_turnover(s_unit)
    ratio = inv_d_move_ratio(s_unit)
    shock = inv_exp_decay(s_unit)
    gap = inv_abs_tanh(s_unit, 1.5)
    disp = inv_abs_tanh(s_unit, 2.0)

    if cov_key == "0.00":
        return base
    if cov_key == "0.30":
        # M_rvol (0.50) + M_float (0.30) => cov_M = 0.80 => e_M = 0.24 => 0.24 / 0.80 = 0.30
        base.update({
            "rvolZ": rz,
            "floatTurnoverPct": ft,
            "floatIsPit": True,
        })
        return base
    if cov_key == "0.50":
        # M complete (0.30) + S_gap only (0.10) => W_obs = 0.40 => 0.40 / 0.80 = 0.50
        base.update({
            "rvolZ": rz,
            "floatTurnoverPct": ft,
            "floatIsPit": True,
            "auctionRatioZ": rz,
            "atrValid": True,
            "gapAtr": gap,
        })
        return base
    if cov_key == "0.75":
        # M complete (0.30) + D complete (0.30) => W_obs = 0.60 => 0.60 / 0.80 = 0.75
        base.update({
            "rvolZ": rz,
            "floatTurnoverPct": ft,
            "floatIsPit": True,
            "auctionRatioZ": rz,
            "oratsOpraCovered": True,
            "realizedReturn": 0.05 * ratio,
            "impliedMoveDec": 0.05,
            "oiGexShock": shock,
            "ivChangeZ": rz,
            "termTransitionScore": s_unit,
        })
        return base
    if cov_key == "1.00":
        # M (0.30) + D (0.30) + S (0.20) = 0.80 => 0.80 / 0.80 = 1.00
        base.update({
            "rvolZ": rz,
            "floatTurnoverPct": ft,
            "floatIsPit": True,
            "auctionRatioZ": rz,
            "oratsOpraCovered": True,
            "realizedReturn": 0.05 * ratio,
            "impliedMoveDec": 0.05,
            "oiGexShock": shock,
            "ivChangeZ": rz,
            "termTransitionScore": s_unit,
            "atrValid": True,
            "gapAtr": gap,
            "closeDispAtr": disp,
        })
        return base
    raise ValueError(f"Unsupported cov_key: {cov_key}")


def build_fixture() -> dict[str, Any]:
    # 6.2 Fixed-prior paradox: Asset A (S=20, c=0.30) vs Asset B (S=25, c=1.00)
    asset_a_features: dict[str, Any] = {
        "family": "STRUCTURAL",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.20),
        "floatTurnoverPct": inv_float_turnover(0.20),
        "floatIsPit": True,
        "auctionRatioZ": inv_norm_cdf(0.20),
        "oratsOpraCovered": False,
        "catalystDataAvailable": False,
        "atrValid": False,
    }
    asset_b_features: dict[str, Any] = {
        "family": "STRUCTURAL",  # F_prior = 0.25
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.25),
        "floatTurnoverPct": inv_float_turnover(0.25),
        "floatIsPit": True,
        "auctionRatioZ": inv_norm_cdf(0.25),
        "oratsOpraCovered": True,
        "realizedReturn": 0.05 * inv_d_move_ratio(0.25),
        "impliedMoveDec": 0.05,
        "oiGexShock": inv_exp_decay(0.25),
        "ivChangeZ": inv_norm_cdf(0.25),
        "termTransitionScore": 0.25,
        "catalystDataAvailable": True,
        "atrValid": True,
        "gapAtr": inv_abs_tanh(0.25, 1.5),
        "closeDispAtr": inv_abs_tanh(0.25, 2.0),
    }
    res_a = oracle_compute_iass(asset_a_features)
    res_b = oracle_compute_iass(asset_b_features)
    old_a = 0.30 * 20.0 + 0.70 * LEGACY_PRIOR_FIXED
    old_b = 1.00 * 25.0 + 0.00 * LEGACY_PRIOR_FIXED

    # 6.3 Coverage sensitivity
    s_values = [20.0, 0.0, 25.0, 35.0, 50.0, 80.0, 100.0]
    sensitivity_rows: list[dict[str, Any]] = []
    for s_val in s_values:
        c_keys = ["0.00", "0.30", "0.50", "0.80", "1.00"] if s_val == 0.0 else ["0.00", "0.30", "0.50", "0.75", "1.00"]
        for ck in c_keys:
            c_num = float(ck)
            feats = make_mds_features_for_target(s_val / 100.0, ck)
            out = oracle_compute_iass(feats)
            theo_lo = c_num * s_val
            theo_hi = theo_lo + (1.0 - c_num) * 100.0
            sensitivity_rows.append({
                "theoretical_s_param": s_val,
                "target_coverage": c_num,
                "theoretical_manski_bounds": [theo_lo, theo_hi],
                "theoretical_width": theo_hi - theo_lo,
                "features": feats,
                "expected": out,
            })

    # 6.4 Intra-pillar coverage
    intra_single_features: dict[str, Any] = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.80),
        "oratsOpraCovered": False,
        "catalystDataAvailable": False,
        "atrValid": False,
    }
    intra_two_pillar_features: dict[str, Any] = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.80),
        "oratsOpraCovered": False,
        "catalystDataAvailable": False,
        "atrValid": True,
        "gapAtr": inv_abs_tanh(0.40, 1.5),
        "closeDispAtr": inv_abs_tanh(0.40, 2.0),
    }
    intra_unequal_subweights_features: dict[str, Any] = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "auctionRatioZ": inv_norm_cdf(0.75),  # M_auction weight = 0.20 -> e_M = 0.06
        "oratsOpraCovered": True,
        "realizedReturn": 0.05 * inv_d_move_ratio(0.60),  # D_move weight = 0.45
        "impliedMoveDec": 0.05,
        "termTransitionScore": 0.90,  # D_term weight = 0.10 -> cov_D = 0.55 -> e_D = 0.165
        "catalystDataAvailable": False,
        "atrValid": False,
    }

    # 6.5 BYMA_LITE vs D = MISSING
    shared_mfs = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.85),
        "floatTurnoverPct": inv_float_turnover(0.75),
        "floatIsPit": True,
        "auctionRatioZ": inv_norm_cdf(0.80),
        "catalystDataAvailable": True,
        "atrValid": True,
        "gapAtr": inv_abs_tanh(0.70, 1.5),
        "closeDispAtr": inv_abs_tanh(0.65, 2.0),
    }
    byma_lite_features = {
        **shared_mfs,
        "marketProfile": "BYMA_LITE",
        "derivativesSupported": False,
        "oratsOpraCovered": False,
    }
    d_missing_features = {
        **shared_mfs,
        "marketProfile": "BYMA_DERIVATIVES",
        "derivativesSupported": True,
        "oratsOpraCovered": False,
    }

    # 6.6 Negative control EX_DIVIDEND_REGULAR progressive evidence removal
    ex_div_base = {
        "family": "EX_DIVIDEND_REGULAR",  # F_prior = 0.15
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": inv_norm_cdf(0.22),
        "floatTurnoverPct": inv_float_turnover(0.18),
        "floatIsPit": True,
        "auctionRatioZ": inv_norm_cdf(0.20),
        "oratsOpraCovered": True,
        "realizedReturn": 0.04 * inv_d_move_ratio(0.16),
        "impliedMoveDec": 0.04,
        "oiGexShock": inv_exp_decay(0.20),
        "ivChangeZ": inv_norm_cdf(0.25),
        "termTransitionScore": 0.10,
        "catalystDataAvailable": True,
        "atrValid": True,
        "gapAtr": inv_abs_tanh(0.15, 1.5),
        "closeDispAtr": inv_abs_tanh(0.18, 2.0),
    }
    ex_div_steps_raw = [
        ("step0_full_evidence", dict(ex_div_base)),
        ("step1_drop_m_auction_subcomponent", {k: v for k, v in ex_div_base.items() if k != "auctionRatioZ"}),
        ("step2_drop_d_term_subcomponent", {k: v for k, v in ex_div_base.items() if k not in ("auctionRatioZ", "termTransitionScore")}),
        ("step3_drop_pillar_d_complete", {**{k: v for k, v in ex_div_base.items() if k not in ("auctionRatioZ", "termTransitionScore", "realizedReturn", "impliedMoveDec", "oiGexShock", "ivChangeZ")}, "oratsOpraCovered": False}),
        ("step4_drop_s_gap_subcomponent", {**{k: v for k, v in ex_div_base.items() if k not in ("auctionRatioZ", "termTransitionScore", "realizedReturn", "impliedMoveDec", "oiGexShock", "ivChangeZ", "gapAtr")}, "oratsOpraCovered": False}),
        ("step5_drop_pillars_m_and_s", {"family": "EX_DIVIDEND_REGULAR", "polarity": "NEUTRAL", "featureAsof": 1_700_000_000, "oratsOpraCovered": False, "catalystDataAvailable": True, "atrValid": False}),
        ("step6_zero_coverage", {"family": "EX_DIVIDEND_REGULAR", "polarity": "NEUTRAL", "featureAsof": 1_700_000_000, "oratsOpraCovered": False, "catalystDataAvailable": False, "atrValid": False}),
    ]
    ex_div_progression = []
    for step_id, step_feats in ex_div_steps_raw:
        ex_div_progression.append({
            "step_id": step_id,
            "features": step_feats,
            "expected": oracle_compute_iass(step_feats),
        })

    # 6.7 sigmaHybrid activation & score invariance
    sigma_base_input: dict[str, Any] = {
        "avwapPrice": 100.0,
        "spotPrice": 100.0,
        "atr14": 2.0,
        "dollarVol20d": 1_000_000.0,
        "netGex": 10_000.0,
        "contango": 0.10,
        "cvdAbsorptionScore": 0.60,
        "cvdDirectionalAlignment": 0.55,
        "bucketRvolZ": 1.2,
        "vpLvns": [98.0],
    }
    sigma_cases_raw: list[tuple[str, dict[str, Any]]] = [
        ("exact_plus_2sigma_call_wall", {**sigma_base_input, "sigmaHybrid": 2.0, "callWall": 104.0}),
        ("exact_minus_2sigma_put_wall", {**sigma_base_input, "sigmaHybrid": 2.0, "putWall": 96.0}),
        ("exact_plus_2_5sigma_call_wall", {**sigma_base_input, "sigmaHybrid": 2.0, "callWall": 105.0}),
        ("exact_minus_2_5sigma_put_wall", {**sigma_base_input, "sigmaHybrid": 2.0, "putWall": 95.0}),
        ("via_vah_plus_2sigma", {**sigma_base_input, "sigmaHybrid": 2.0, "vpVah": 104.2}),
        ("via_val_minus_2_5sigma", {**sigma_base_input, "sigmaHybrid": 2.0, "vpVal": 95.3}),
        ("exact_threshold_0_5_from_plus_2sigma", {**sigma_base_input, "sigmaHybrid": 2.0, "callWall": 104.5}),
        ("outside_threshold_0_6_all_bands", {**sigma_base_input, "sigmaHybrid": 2.0, "callWall": 105.6}),
        ("sigma_hybrid_absent", {**sigma_base_input, "callWall": 104.0}),
        ("sigma_hybrid_zero", {**sigma_base_input, "sigmaHybrid": 0.0, "callWall": 104.0}),
        ("sigma_hybrid_negative", {**sigma_base_input, "sigmaHybrid": -2.0, "callWall": 104.0}),
        ("sigma_hybrid_non_finite_tag", {**sigma_base_input, "sigmaHybrid": None, "sigmaHybridNonFinite": "NaN", "callWall": 104.0}),
    ]
    sigma_cases = []
    for cid, cinp in sigma_cases_raw:
        clean_inp = {k: v for k, v in cinp.items() if k != "sigmaHybridNonFinite"}
        if cinp.get("sigmaHybridNonFinite") == "NaN":
            eval_inp = {**clean_inp, "sigmaHybrid": math.nan}
        else:
            eval_inp = clean_inp
        sigma_cases.append({
            "case_id": cid,
            "input": clean_inp,
            "sigma_hybrid_non_finite": cinp.get("sigmaHybridNonFinite"),
            "expected": oracle_compute_confluence(eval_inp),
        })

    # 6.8 Confluence denominators (exact 0.30 bounce / 0.325 breakout + regime modulated spatial case)
    half_kernel_offset = 2.0 * KERNEL_SIGMA_ATR * math.sqrt(2.0 * math.log(2.0))  # K(delta) == 0.5 exactly
    denom_shared_non_deriv = {
        "avwapPrice": 100.0,
        "spotPrice": 100.0,
        "atr14": 2.0,
        "dollarVol20d": 1_000_000.0,
        "vpPoc": 100.0 + half_kernel_offset,  # k_poc = 0.5 -> 0.35 * 0.5 = 0.175
        "cvdAbsorptionScore": 0.50,           # 0.25 * 0.5 = 0.125 -> sum = 0.30
        "vpLvns": [100.0 - half_kernel_offset],  # k_lvn = 0.5 -> 0.25 * 0.5 = 0.125
        "bucketRvolZ": 1.50,                  # rvol_norm = 0.5 -> 0.25 * 0.5 = 0.125
        "cvdDirectionalAlignment": 0.50,      # 0.15 * 0.5 = 0.075 -> sum = 0.325
    }
    denom_not_supported_inp = {**denom_shared_non_deriv, "derivativesSupported": False}
    denom_supported_missing_inp = {**denom_shared_non_deriv, "derivativesSupported": True}

    spatial_regime_inp = {
        "avwapPrice": 250.0,
        "spotPrice": 251.2,
        "atr14": 5.0,
        "dollarVol20d": 50_000_000.0,
        "netGex": 400_000.0,
        "contango": 0.12,
        "spyIv30dDec": 0.21,
        "vpPoc": 249.5,
        "vpVah": 253.0,
        "vpVal": 247.0,
        "vpHvns": [250.2],
        "vpLvns": [251.0],
        "cvdAbsorptionScore": 0.68,
        "bucketRvolZ": 1.8,
        "cvdDirectionalAlignment": 0.62,
    }

    # 6.9 Neutral polarity symmetry & explicit LONG/SHORT asymmetry
    pol_base = {
        "avwapPrice": 100.0,
        "spotPrice": 100.0,
        "atr14": 2.0,
        "dollarVol20d": 1_000_000.0,
        "vpPoc": 100.0,
        "cvdAbsorptionScore": 0.50,
        "vpLvns": [100.0],
        "bucketRvolZ": 1.50,
        "cvdDirectionalAlignment": 0.50,
    }
    pol_omitted_inp = {**pol_base, "callWall": 100.0, "putWall": 101.0}
    pol_neutral_inp = {**pol_base, "polarity": "NEUTRAL", "callWall": 100.0, "putWall": 101.0}
    pol_swapped_inp = {**pol_base, "polarity": "NEUTRAL", "callWall": 101.0, "putWall": 100.0}
    pol_only_call_inp = {**pol_base, "polarity": "NEUTRAL", "callWall": 100.4}
    pol_only_put_inp = {**pol_base, "polarity": "NEUTRAL", "putWall": 99.6}
    pol_both_absent_inp = {**pol_base, "polarity": "NEUTRAL"}
    pol_explicit_long_inp = {**pol_base, "polarity": "LONG", "callWall": 100.0, "putWall": 101.0}
    pol_explicit_short_inp = {**pol_base, "polarity": "SHORT", "callWall": 101.0, "putWall": 100.0}

    # 6.10 Invalid & edge cases
    iass_case_a_all_missing = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "oratsOpraCovered": False,
        "catalystDataAvailable": False,
        "atrValid": False,
    }
    iass_case_b_none_applicable = {
        "family": "CALENDAR_YTD",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "pillarApplicability": {
            "M": "NOT_APPLICABLE",
            "D": "NOT_SUPPORTED",
            "F": "NOT_APPLICABLE",
            "S": "NOT_APPLICABLE",
        },
    }
    iass_genuine_zero_features = {
        "family": "STRUCTURAL",
        "polarity": "NEUTRAL",
        "featureAsof": 1_700_000_000,
        "rvolZ": 0.0,
        "floatTurnoverPct": 0.0,
        "floatIsPit": True,
        "auctionRatioZ": 0.0,
        "oratsOpraCovered": True,
        "realizedReturn": 0.0,
        "impliedMoveDec": 0.05,
        "oiGexShock": 0.0,
        "ivChangeZ": 0.0,
        "termTransitionScore": 0.0,
        "catalystDataAvailable": True,
        "actualValue": 2.0,
        "estimatedValue": 2.0,
        "surpriseIsPitVerified": True,
        "atrValid": True,
        "gapAtr": 0.0,
        "closeDispAtr": 0.0,
    }
    iass_stale_d_features = {
        **shared_mfs,
        "oratsOpraCovered": True,
        "pillarFreshness": {"D": "STALE"},
        "realizedReturn": 0.25,
        "impliedMoveDec": 0.05,
        "oiGexShock": 6.0,
        "ivChangeZ": 3.0,
        "termTransitionScore": 0.95,
    }
    iass_not_supported_residual_cache_features = {
        **shared_mfs,
        "marketProfile": "BYMA_LITE",
        "derivativesSupported": False,
        "oratsOpraCovered": True,
        "realizedReturn": 0.30,
        "impliedMoveDec": 0.05,
        "oiGexShock": 8.0,
        "ivChangeZ": 4.0,
        "termTransitionScore": 1.0,
    }
    conf_not_supported_residual_cache_inp = {
        **denom_shared_non_deriv,
        "derivativesSupported": False,
        "callWall": 100.0,
        "putWall": 100.0,
        "zeroGamma": 100.0,
        "netGex": 50_000.0,
        "contango": 0.25,
        "sigmaHybrid": 2.0,
    }
    conf_genuine_zero_inp = {
        "avwapPrice": 100.0,
        "spotPrice": 100.0,
        "atr14": 2.0,
        "dollarVol20d": 1_000_000.0,
        "callWall": 500.0,   # distant valid wall -> kernel ~ 0, still observed
        "zeroGamma": 500.0,  # distant valid zeroGamma -> kernel ~ 0, still observed
        "vpPoc": 500.0,      # distant valid POC -> kernel ~ 0, still observed
        "vpLvns": [500.0],   # distant valid LVN -> kernel ~ 0, still observed
        "cvdAbsorptionScore": 0.0,
        "bucketRvolZ": 0.0,
        "cvdDirectionalAlignment": 0.0,
    }

    return {
        "meta": {
            "fixture_id": "avwap_iass_confluence_p0_3_reference_v1",
            "generator": "tools/gen_avwap_iass_confluence_fixture.py",
            "numeric_tolerance_abs": 1e-9,
            "pillar_weights": PILLAR_WEIGHTS,
            "subweights": {
                "M": M_SUBWEIGHTS,
                "D": D_SUBWEIGHTS,
                "S": S_SUBWEIGHTS,
            },
            "confluence_weights": {
                "bounce": BOUNCE_WEIGHTS,
                "breakout": BREAKOUT_WEIGHTS,
            },
            "manski_note": (
                "Deterministic worst-case partial-identification bounds over [0, 100]; "
                "never confidence intervals, credible intervals, or hit probabilities."
            ),
        },
        "gv_6_2_fixed_prior_paradox": {
            "asset_a": {
                "features": asset_a_features,
                "legacy_diagnostic": {
                    "degradation_prior": LEGACY_PRIOR_FIXED,
                    "score_old": old_a,
                },
                "expected": res_a,
            },
            "asset_b": {
                "features": asset_b_features,
                "legacy_diagnostic": {
                    "degradation_prior": LEGACY_PRIOR_FIXED,
                    "score_old": old_b,
                },
                "expected": res_b,
            },
            "ranking_check": {
                "legacy_inverted_a_gt_b": old_a > old_b,
                "p0_3_corrected_a_lt_b": res_a["score_conservative"] < res_b["score_conservative"],
            },
        },
        "gv_6_3_coverage_sensitivity": {
            "rows": sensitivity_rows,
        },
        "gv_6_4_intra_pillar_coverage": {
            "single_partial_m": {
                "features": intra_single_features,
                "expected": oracle_compute_iass(intra_single_features),
            },
            "two_pillars_partial_m_complete_s": {
                "features": intra_two_pillar_features,
                "expected": oracle_compute_iass(intra_two_pillar_features),
            },
            "unequal_subweights_m_and_d": {
                "features": intra_unequal_subweights_features,
                "expected": oracle_compute_iass(intra_unequal_subweights_features),
            },
        },
        "gv_6_5_byma_lite_vs_d_missing": {
            "byma_lite_not_supported": {
                "features": byma_lite_features,
                "expected": oracle_compute_iass(byma_lite_features),
            },
            "derivatives_applicable_missing": {
                "features": d_missing_features,
                "expected": oracle_compute_iass(d_missing_features),
            },
        },
        "gv_6_6_ex_dividend_regular_negative_control": {
            "progression": ex_div_progression,
        },
        "gv_6_7_sigma_hybrid_activation": {
            "cases": sigma_cases,
        },
        "gv_6_8_confluence_denominators": {
            "derivatives_not_supported": {
                "input": denom_not_supported_inp,
                "expected": oracle_compute_confluence(denom_not_supported_inp),
            },
            "derivatives_supported_missing": {
                "input": denom_supported_missing_inp,
                "expected": oracle_compute_confluence(denom_supported_missing_inp),
            },
            "spatial_regime_not_supported": {
                "input": {**spatial_regime_inp, "derivativesSupported": False},
                "expected": oracle_compute_confluence({**spatial_regime_inp, "derivativesSupported": False}),
            },
            "spatial_regime_supported_missing": {
                "input": {**spatial_regime_inp, "derivativesSupported": True},
                "expected": oracle_compute_confluence({**spatial_regime_inp, "derivativesSupported": True}),
            },
        },
        "gv_6_9_neutral_polarity": {
            "omitted": {
                "input": pol_omitted_inp,
                "expected": oracle_compute_confluence(pol_omitted_inp),
            },
            "explicit_neutral": {
                "input": pol_neutral_inp,
                "expected": oracle_compute_confluence(pol_neutral_inp),
            },
            "swapped_walls_neutral": {
                "input": pol_swapped_inp,
                "expected": oracle_compute_confluence(pol_swapped_inp),
            },
            "only_call_wall": {
                "input": pol_only_call_inp,
                "expected": oracle_compute_confluence(pol_only_call_inp),
            },
            "only_put_wall": {
                "input": pol_only_put_inp,
                "expected": oracle_compute_confluence(pol_only_put_inp),
            },
            "both_walls_absent": {
                "input": pol_both_absent_inp,
                "expected": oracle_compute_confluence(pol_both_absent_inp),
            },
            "explicit_long": {
                "input": pol_explicit_long_inp,
                "expected": oracle_compute_confluence(pol_explicit_long_inp),
            },
            "explicit_short": {
                "input": pol_explicit_short_inp,
                "expected": oracle_compute_confluence(pol_explicit_short_inp),
            },
        },
        "gv_6_10_invalid_and_edge_cases": {
            "confluence_invalid_guards": [
                {
                    "case_id": "atr14_zero",
                    "input": {"avwapPrice": 100.0, "spotPrice": 100.0, "atr14": 0.0},
                    "expected": oracle_compute_confluence({"avwapPrice": 100.0, "spotPrice": 100.0, "atr14": 0.0}),
                },
                {
                    "case_id": "atr14_negative",
                    "input": {"avwapPrice": 100.0, "spotPrice": 100.0, "atr14": -1.5},
                    "expected": oracle_compute_confluence({"avwapPrice": 100.0, "spotPrice": 100.0, "atr14": -1.5}),
                },
                {
                    "case_id": "atr14_nan",
                    "non_finite_field": "atr14",
                    "input": {"avwapPrice": 100.0, "spotPrice": 100.0},
                    "expected": oracle_compute_confluence({"avwapPrice": 100.0, "spotPrice": 100.0, "atr14": math.nan}),
                },
                {
                    "case_id": "avwap_zero",
                    "input": {"avwapPrice": 0.0, "spotPrice": 100.0, "atr14": 2.0},
                    "expected": oracle_compute_confluence({"avwapPrice": 0.0, "spotPrice": 100.0, "atr14": 2.0}),
                },
                {
                    "case_id": "avwap_negative",
                    "input": {"avwapPrice": -50.0, "spotPrice": 100.0, "atr14": 2.0},
                    "expected": oracle_compute_confluence({"avwapPrice": -50.0, "spotPrice": 100.0, "atr14": 2.0}),
                },
                {
                    "case_id": "avwap_nan",
                    "non_finite_field": "avwapPrice",
                    "input": {"spotPrice": 100.0, "atr14": 2.0},
                    "expected": oracle_compute_confluence({"avwapPrice": math.nan, "spotPrice": 100.0, "atr14": 2.0}),
                },
            ],
            "iass_case_a_all_applicable_missing": {
                "features": iass_case_a_all_missing,
                "expected": oracle_compute_iass(iass_case_a_all_missing),
            },
            "iass_case_b_none_applicable": {
                "features": iass_case_b_none_applicable,
                "expected": oracle_compute_iass(iass_case_b_none_applicable),
            },
            "iass_genuine_zero_observations": {
                "features": iass_genuine_zero_features,
                "expected": oracle_compute_iass(iass_genuine_zero_features),
            },
            "iass_stale_pillar_d": {
                "features": iass_stale_d_features,
                "expected": oracle_compute_iass(iass_stale_d_features),
            },
            "iass_not_supported_ignores_residual_cache": {
                "features": iass_not_supported_residual_cache_features,
                "expected": oracle_compute_iass(iass_not_supported_residual_cache_features),
            },
            "confluence_not_supported_ignores_residual_cache": {
                "input": conf_not_supported_residual_cache_inp,
                "expected": oracle_compute_confluence(conf_not_supported_residual_cache_inp),
            },
            "confluence_genuine_zero_observations": {
                "input": conf_genuine_zero_inp,
                "expected": oracle_compute_confluence(conf_genuine_zero_inp),
            },
        },
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "avwap_iass_confluence_reference.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = build_fixture()
    serialized = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
    out_path.write_text(serialized, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
