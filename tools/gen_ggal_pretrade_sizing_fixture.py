#!/usr/bin/env python3
"""
Pieza F3-2 — Oraculo independiente en Python 3 stdlib para el Overlay Determinista
de Sizing y Estres de Margen en GGAL Specialist (Motor 6/7 + PreTradeGuardrail F2-7 + DR-7 F2-5).

Restricciones estrictas:
  - Solo libreria estandar de Python (`argparse`, `hashlib`, `json`, `math`, `pathlib`, `typing`).
  - Cero red, cero reloj del sistema, cero invocacion de codigo TypeScript.
  - Gobernanza estricta Nivel 1 (`LEVEL_1_PRE_TRADE`, `executionAuthorized=False`,
    `containsExperimentalSignals=False`); cero senales experimentales de Nivel 3.
  - Desambiguacion estricta: `conversionRatio` en pares bimonetarios.
  - Serializacion determinista UTF-8, LF, `allow_nan=False`, `sort_keys=True`, `indent=2`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from typing import Any

MAX_PLAUSIBLE_UTC_SEC = 4_102_444_800

DEFAULT_PARAMS: dict[str, float] = {
    "maxOptionSlippageBps": 150.0,
    "depthParticipationFull": 0.80,
    "depthParticipationConcentratedOrPartial": 0.50,
    "unverifiedL2Haircut": 0.50,
    "cclOutlierHaircut": 0.50,
    "cclDegradedHaircut": 0.75,
    "cclStressSigmaMult": 3.0,
    "dr7ContradictionThreshold": 0.60,
    "dr7ContradictionHaircut": 0.65,
    "dr7ManskiWidthThreshold": 0.50,
    "dr7ManskiUncertaintyHaircut": 0.75,
}

LEVEL_1_GOVERNANCE: dict[str, Any] = {
    "level": "LEVEL_1_PRE_TRADE",
    "executionAuthorized": False,
    "containsExperimentalSignals": False,
}


def dedupe_codes(seq: list[str]) -> list[str]:
    seen: set[str] = set()
    ordered: list[str] = []
    for code in seq:
        if code not in seen:
            seen.add(code)
            ordered.append(code)
    return ordered


def is_finite_num(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def is_valid_utc_sec(val: Any) -> bool:
    return (
        isinstance(val, int)
        and not isinstance(val, bool)
        and 0 <= val <= MAX_PLAUSIBLE_UTC_SEC
    )


def to_dto_nullable(val: float) -> float | int | None:
    if not math.isfinite(val):
        return None
    if val == 0.0:
        return 0
    if float(val).is_integer() and abs(val) < 1e15:
        # Preserve integer representation when exact
        return int(val) if isinstance(val, int) else float(val)
    return float(val)


def make_wtb_side_dto(
    target_qty: float | None,
    executed_qty: float | None,
    visible_slippage_bps: float | None,
    total_cost_bps: float | None,
    *,
    is_partial: bool = False,
    l1_conc_ratio: float | None = 0.45,
    l1_conc_alert: bool = False,
    arrival_mid: float | None = 414.0,
    multiplier: float = 100.0,
    side: str = "BUY",
) -> dict[str, Any]:
    if (
        target_qty is None
        or executed_qty is None
        or visible_slippage_bps is None
        or arrival_mid is None
    ):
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
    coverage = executed_qty / target_qty if target_qty > 0 else 0.0
    sign = 1.0 if side == "BUY" else -1.0
    vwap = arrival_mid * (1.0 + sign * (visible_slippage_bps / 10_000.0))
    notional = vwap * executed_qty * multiplier
    return {
        "targetQty": target_qty,
        "executedQty": executed_qty,
        "coverage": coverage,
        "executableFull": not is_partial and executed_qty >= target_qty,
        "isPartialLowerBound": is_partial,
        "vwapPrice": round(vwap, 6),
        "arrivalMidPrice": arrival_mid,
        "notionalValue": round(notional, 6),
        "visibleSlippageBps": visible_slippage_bps,
        "totalCostBps": total_cost_bps,
        "level1ConcentrationRatio": l1_conc_ratio,
        "level1ConcentrationAlert": l1_conc_alert,
    }


def make_guardrail_dto(
    *,
    as_of_utc_sec: int,
    overall_status: str = "CLEAR",
    overall_reasons: list[str] | None = None,
    wtb_status: str = "VALID",
    wtb_source: str = "PRIMARY_XOMS_WS",
    wtb_feed_state: str = "HEALTHY",
    option_symbol: str | None = "GFGC7500DI",
    option_buy: dict[str, Any] | None = None,
    option_sell: dict[str, Any] | None = None,
    ccl_status: str = "VALID",
    ccl_median: float | None = 1250.0,
    ccl_robust_sigma: float | None = 12.5,
    ccl_target_outlier: bool = False,
    ccl_reasons: list[str] | None = None,
    byma_gate_status: str = "ENABLED",
) -> dict[str, Any]:
    eq_buy = make_wtb_side_dto(
        1000.0,
        1000.0,
        12.0,
        17.0,
        arrival_mid=7500.0,
        multiplier=1.0,
        side="BUY",
    )
    eq_sell = make_wtb_side_dto(
        1000.0,
        1000.0,
        12.0,
        17.0,
        arrival_mid=7500.0,
        multiplier=1.0,
        side="SELL",
    )
    emit_wtb = wtb_status in ("VALID", "DEGRADED")
    empty_side = make_wtb_side_dto(None, None, None, None)

    return {
        "asOfUtcSec": as_of_utc_sec,
        "timestampUnit": "UTC_SECONDS",
        "symbol": "GGAL",
        "marketProfile": "GGAL_SPECIALIST",
        "hasAdr": True,
        "overallStatus": overall_status,
        "reasonCodes": overall_reasons if overall_reasons is not None else ["OK"],
        "walkTheBook": {
            "available": emit_wtb,
            "sourceProvider": wtb_source,
            "feedState": wtb_feed_state,
            "status": wtb_status,
            "equityTargetQty": 1000 if emit_wtb else None,
            "equityFeeBps": 5.0 if emit_wtb else None,
            "buy": eq_buy if emit_wtb else empty_side,
            "sell": eq_sell if emit_wtb else empty_side,
            "optionContractSymbol": option_symbol,
            "optionTargetLots": 20 if (emit_wtb and option_symbol is not None) else None,
            "optionFeeBps": 24.2 if (emit_wtb and option_symbol is not None) else None,
            "optionContractMultiplier": 100 if (emit_wtb and option_symbol is not None) else None,
            "optionBuy": option_buy if emit_wtb else None,
            "optionSell": option_sell if emit_wtb else None,
            "reasonCodes": ["OK"] if emit_wtb else ["POLLING_OR_DELAYED_SOURCE"],
        },
        "cclLoo": {
            "asOfUtcMs": as_of_utc_sec * 1000,
            "targetSymbolExcluded": "GGAL",
            "basketSizeEligible": 5,
            "basketSizeValid": 4 if ccl_status != "INVALID" else 1,
            "status": ccl_status,
            "weightedMedianCclMid": ccl_median,
            "cclExecutableBuyUsd": (ccl_median + 2.5) if ccl_median is not None else None,
            "cclExecutableSellUsd": (ccl_median - 2.5) if ccl_median is not None else None,
            "madArs": (ccl_robust_sigma / 1.4826) if ccl_robust_sigma is not None else None,
            "robustSigmaArs": ccl_robust_sigma,
            "maxPairSyncLagMs": 1200,
            "outlierSymbolsExcluded": [],
            "targetImpliedCcl": 1310.0 if ccl_target_outlier else ccl_median,
            "targetLogBasisBps": 468.8 if ccl_target_outlier else 4.0,
            "targetIsOutlier": ccl_target_outlier,
            "reasonCodes": ccl_reasons if ccl_reasons is not None else ["OK"],
        },
        "bymaLiteGate": {
            "windowSessions": 60,
            "tradedDaysCount": 60,
            "tradedDaysFraction": 1.0,
            "missingCalendarBarsCount": 0,
            "zeroReturnTradedDaysFraction": 0.0,
            "sigmaTimeScaledDaily": 0.024,
            "sigmaTimeScaledAnnual": 0.381,
            "yangZhangDaily": 0.025,
            "yangZhangAnnual": 0.397,
            "yangZhangEligible": True,
            "fhtSpreadBps": 14.0,
            "amihudUsdPer1M": 0.012,
            "abdiRanaldoSpread": 0.0018,
            "corwinSchultzSpread": 0.0016,
            "edgeSpread": 0.0017,
            "adv20Usd": 18_500_000.0,
            "gateStatus": byma_gate_status,
            "historicalVolumeProfileStatus": "NO_INTRADAY_HISTORY",
            "historicalVolumeProfile": None,
            "reasonCodes": ["OK"],
        },
        "governance": dict(LEVEL_1_GOVERNANCE),
    }


def make_dr7_dto(
    *,
    emit_utc_sec: int,
    status: str = "VALID",
    contradiction_index: float | None = 0.20,
    applicable_coverage: float | None = 0.875,
    manski_lower: float | None = 0.52,
    manski_upper: float | None = 0.72,
    feed_state: str = "HEALTHY",
) -> dict[str, Any]:
    families = [
        "F1_PRICE_TREND",
        "F2_VOLUME_PARTICIPATION",
        "F3_STRUCTURE_COST_BASIS",
        "F4A_REALIZED_VOLATILITY",
        "F4B_DERIVATIVES_POSITIONING",
        "F5_MACRO_CATALYSTS",
        "F6_CROSS_SECTIONAL_CONTEXT",
        "F7_MICROSTRUCTURE_LIQUIDITY",
    ]
    family_results: dict[str, Any] = {}
    for fam in families:
        family_results[fam] = {
            "family": fam,
            "availability": "OBSERVED" if status != "ABSTAIN" else "MISSING",
            "hardMaxStrength01": 0.65 if status != "ABSTAIN" else None,
            "dominantFeatureId": f"{fam.lower()}_ref" if status != "ABSTAIN" else None,
            "direction": 1 if status != "ABSTAIN" else 0,
            "observedCount": 1 if status != "ABSTAIN" else 0,
            "applicableCount": 1,
        }
    return {
        "schemaVersion": "dr7-confluence-snapshot-v1",
        "registryId": "qot-dr7-canonical-registry",
        "registryVersion": "1.0.0",
        "timestampUnit": "UTC_SECONDS",
        "symbol": "GGAL",
        "marketProfile": "GGAL_DUAL",
        "timeframe": "1D",
        "emitUtcSec": emit_utc_sec,
        "status": status,
        "prior": None,
        "manskiBoundsScale": "UNIT_0_1",
        "governance": {
            "level": "LEVEL_1_CONTEXT_AND_GUARDRAILS",
            "executionAuthorized": False,
            "containsExperimentalF7Signals": False,
        },
        "pitValid": True,
        "pitReport": {
            "valid": True,
            "rowsChecked": 5,
            "violations": [],
            "violationCounts": {},
        },
        "dagValid": True,
        "dagFeatureCount": 18,
        "dagTopologicalOrderLength": 18,
        "feedState": feed_state,
        "familyVector": {
            "familyResults": family_results,
            "applicableFamiliesCount": 8,
            "observedFamiliesCount": 7 if status != "ABSTAIN" else 0,
            "applicableCoverage": applicable_coverage,
            "systemCoverage": applicable_coverage,
            "meanAvailableStrength01": 0.64 if status != "ABSTAIN" else None,
            "prior": None,
            "manskiBoundsScale": "UNIT_0_1",
            "manskiBounds01": [manski_lower, manski_upper],
            "manskiWorstCaseBounds": [manski_lower, manski_upper],
            "bullishFamiliesCount": 5 if status != "ABSTAIN" else 0,
            "bearishFamiliesCount": 1 if status != "ABSTAIN" else 0,
            "contradictionIndex": contradiction_index,
            "status": status,
            "reasonCodes": ["OK"] if status == "VALID" else ["NO_OBSERVED_FAMILIES"],
        },
        "redundancy": {
            "sampleSizeT": 0,
            "featureCountF": 0,
            "validFeatureCount": 0,
            "droppedZeroVarianceIndices": [],
            "shrinkageIntensityLambda": None,
            "eigenvaluesDesc": [],
            "effectiveNumberOfBetsNeff": None,
            "redundancyRatio": None,
            "status": "INSUFFICIENT_SAMPLE",
            "reasonCodes": ["INSUFFICIENT_SAMPLE_LT_60"],
        },
        "visualZones": {
            "status": "VALID",
            "spot": 7500.0,
            "atr14": 210.0,
            "zones": [],
            "droppedCount": 0,
            "mergedClustersCount": 0,
            "reasonCodes": ["OK"],
        },
        "f7EffectiveCostBps": 17.0,
        "reasonCodes": ["OK"] if status == "VALID" else ["NO_OBSERVED_FAMILIES"],
    }


def oracle_evaluate_sizing_overlay(raw_in: dict[str, Any]) -> dict[str, Any]:
    as_of = raw_in.get("asOfUtcSec")
    contract_symbol = raw_in.get("contractSymbol")
    side = raw_in.get("side")
    base_lots = raw_in.get("baseLots")
    raw_mult = raw_in.get("contractMultiplier", 100)
    raw_opt_mid = raw_in.get("optionMidArs")
    raw_margin_per_lot = raw_in.get("marginPerLotArs")
    guardrail = raw_in.get("preTradeGuardrail")
    dr7 = raw_in.get("dr7Confluence")

    cfg = dict(DEFAULT_PARAMS)
    for k in DEFAULT_PARAMS:
        if k in raw_in and raw_in[k] is not None:
            cfg[k] = float(raw_in[k])

    valid_as_of = is_valid_utc_sec(as_of)
    valid_side = side in ("BUY", "SELL")
    valid_base_lots = (
        isinstance(base_lots, int)
        and not isinstance(base_lots, bool)
        and base_lots >= 0
    )
    valid_mult = is_finite_num(raw_mult) and float(raw_mult) > 0.0

    unavailable_reasons: list[str] = []
    if not (valid_as_of and valid_side and valid_base_lots and valid_mult):
        unavailable_reasons.append("INVALID_SIZING_INPUT")

    if guardrail is None or guardrail.get("overallStatus") == "UNAVAILABLE":
        unavailable_reasons.append("PRETRADE_GUARDRAIL_UNAVAILABLE")

    if unavailable_reasons:
        return {
            "asOfUtcSec": int(as_of) if valid_as_of else None,
            "timestampUnit": "UTC_SECONDS",
            "contractSymbol": contract_symbol if isinstance(contract_symbol, str) else None,
            "side": side if valid_side else "BUY",
            "baseLots": int(base_lots) if valid_base_lots else None,
            "contractMultiplier": to_dto_nullable(float(raw_mult)) if valid_mult else None,
            "sizingStatus": "UNAVAILABLE",
            "blocked": False,
            "liquidityHaircut": None,
            "cclHaircut": None,
            "dr7Haircut": None,
            "combinedHaircut": None,
            "depthParticipation": None,
            "depthCappedLots": None,
            "rawHaircutLots": None,
            "adjustedLots": None,
            "lotReductionRatio": None,
            "optionMidArs": None,
            "marginPerLotArs": None,
            "baseMarginArs": None,
            "adjustedMarginArs": None,
            "cclDispersionBufferPct": None,
            "marginCclStressBufferArs": None,
            "totalStressedMarginArs": None,
            "visibleOptionSlippageBps": None,
            "effectiveTotalCostBps": None,
            "estimatedExecutionCostArs": None,
            "dr7ContradictionIndex": None,
            "dr7ManskiWidth": None,
            "reasonCodes": dedupe_codes(unavailable_reasons),
            "governance": dict(LEVEL_1_GOVERNANCE),
        }

    assert isinstance(base_lots, int)
    assert isinstance(as_of, int)
    mult = float(raw_mult)
    reasons: list[str] = []

    # 2. Option L2 Walk-the-Book gate
    wtb = guardrail["walkTheBook"]
    wtb_status = wtb["status"]
    opt_side = wtb["optionBuy"] if side == "BUY" else wtb["optionSell"]

    has_verified_opt_l2 = (
        wtb_status in ("VALID", "DEGRADED")
        and opt_side is not None
        and is_finite_num(opt_side.get("executedQty"))
        and is_finite_num(opt_side.get("visibleSlippageBps"))
    )

    if has_verified_opt_l2:
        exec_qty = float(opt_side["executedQty"])
        vis_slip = float(opt_side["visibleSlippageBps"])
        l1_alert = bool(opt_side.get("level1ConcentrationAlert", False))
        is_partial = bool(opt_side.get("isPartialLowerBound", False))

        depth_participation = (
            cfg["depthParticipationConcentratedOrPartial"]
            if (l1_alert or is_partial)
            else cfg["depthParticipationFull"]
        )
        depth_capped_lots = float(math.floor(max(0.0, exec_qty) * depth_participation))

        if l1_alert:
            reasons.append("OPTION_L1_CONCENTRATION_DEPTH_CAP")
        if is_partial:
            reasons.append("OPTION_PARTIAL_FILL_DEPTH_CAP")

        half_max_slip = 0.5 * cfg["maxOptionSlippageBps"]
        if vis_slip <= half_max_slip:
            liquidity_haircut = 1.0
        elif vis_slip <= cfg["maxOptionSlippageBps"]:
            liquidity_haircut = 1.0 - 0.50 * ((vis_slip - half_max_slip) / half_max_slip)
            reasons.append("OPTION_WTB_SLIPPAGE_HAIRCUT")
        else:
            liquidity_haircut = 0.0
            reasons.append("EXCESSIVE_OPTION_WTB_SLIPPAGE")

        visible_option_slippage_bps = vis_slip
        raw_tot_cost = opt_side.get("totalCostBps")
        effective_total_cost_bps = float(raw_tot_cost) if is_finite_num(raw_tot_cost) else math.nan
    else:
        depth_participation = math.nan
        depth_capped_lots = math.nan
        liquidity_haircut = cfg["unverifiedL2Haircut"]
        visible_option_slippage_bps = math.nan
        effective_total_cost_bps = math.nan
        reasons.append("UNVERIFIED_OPTION_L2_DEPTH")

    # 3. Bimonetary CCL Leave-One-Out gate
    ccl_loo = guardrail["cclLoo"]
    ccl_status = ccl_loo["status"]
    if ccl_status == "INVALID":
        ccl_haircut = 0.0
        ccl_dispersion_buffer_pct = math.nan
        reasons.append("INVALID_CCL_BENCHMARK")
    else:
        if bool(ccl_loo.get("targetIsOutlier", False)):
            ccl_haircut = cfg["cclOutlierHaircut"]
            reasons.append("CCL_LOO_OUTLIER_HAIRCUT")
        elif ccl_status == "DEGRADED":
            ccl_haircut = cfg["cclDegradedHaircut"]
            reasons.append("DEGRADED_CCL_BASKET_HAIRCUT")
        else:
            ccl_haircut = 1.0

        med_ccl = ccl_loo.get("weightedMedianCclMid")
        rob_sig = ccl_loo.get("robustSigmaArs")
        if (
            is_finite_num(med_ccl)
            and float(med_ccl) > 0.0
            and is_finite_num(rob_sig)
            and float(rob_sig) >= 0.0
        ):
            ccl_dispersion_buffer_pct = float(rob_sig) / float(med_ccl)
        else:
            ccl_dispersion_buffer_pct = math.nan

    # 4. Structural Context DR-7 gate ([0, 1] scale)
    if dr7 is None:
        dr7_contradiction = math.nan
        dr7_manski_width = math.nan
        dr7_haircut = 1.0
        reasons.append("DR7_CONTEXT_ABSENT")
    else:
        fv = dr7["familyVector"]
        raw_contra = fv.get("contradictionIndex")
        dr7_contradiction = float(raw_contra) if is_finite_num(raw_contra) else math.nan
        bounds = fv.get("manskiWorstCaseBounds", [None, None])
        m_low = bounds[0] if isinstance(bounds, list) and len(bounds) == 2 else None
        m_high = bounds[1] if isinstance(bounds, list) and len(bounds) == 2 else None
        dr7_manski_width = (
            float(m_high) - float(m_low)
            if (is_finite_num(m_low) and is_finite_num(m_high))
            else math.nan
        )

        if dr7.get("status") == "ABSTAIN":
            dr7_haircut = 0.0
            reasons.append("DR7_ABSTAIN_BLOCK")
        else:
            if math.isfinite(dr7_contradiction) and dr7_contradiction > cfg["dr7ContradictionThreshold"]:
                contra_factor = cfg["dr7ContradictionHaircut"]
                reasons.append("HIGH_DR7_FAMILY_CONTRADICTION")
            else:
                contra_factor = 1.0

            if math.isfinite(dr7_manski_width) and dr7_manski_width > cfg["dr7ManskiWidthThreshold"]:
                uncert_factor = cfg["dr7ManskiUncertaintyHaircut"]
                reasons.append("WIDE_MANSKI_UNCERTAINTY_BAND")
            else:
                uncert_factor = 1.0

            dr7_haircut = contra_factor * uncert_factor

    # 5. Fail-closed kill-switches
    guardrail_blocked = guardrail.get("overallStatus") == "BLOCKED"
    if guardrail_blocked:
        reasons.append("PRETRADE_GUARDRAIL_BLOCKED")

    valid_margin = is_finite_num(raw_margin_per_lot) and float(raw_margin_per_lot) > 0.0
    if not valid_margin:
        reasons.append("MISSING_MARGIN_REQUIREMENT")

    kill_switch_blocked = (
        guardrail_blocked
        or (not valid_margin)
        or liquidity_haircut == 0.0
        or ccl_haircut == 0.0
        or dr7_haircut == 0.0
    )

    # 6. Final lots, stressed margin & execution cost
    combined_haircut = liquidity_haircut * ccl_haircut * dr7_haircut
    raw_haircut_lots = math.floor(base_lots * combined_haircut)

    if kill_switch_blocked:
        adjusted_lots = 0
    elif math.isfinite(depth_capped_lots):
        adjusted_lots = min(raw_haircut_lots, int(depth_capped_lots))
        if int(depth_capped_lots) < raw_haircut_lots:
            reasons.append("OPTION_VISIBLE_DEPTH_CAP")
    else:
        adjusted_lots = raw_haircut_lots

    effective_blocked = kill_switch_blocked or (base_lots > 0 and adjusted_lots == 0)
    lot_reduction_ratio = (1.0 - (adjusted_lots / base_lots)) if base_lots > 0 else 0.0

    valid_opt_mid = is_finite_num(raw_opt_mid) and float(raw_opt_mid) > 0.0
    opt_mid_ars = float(raw_opt_mid) if valid_opt_mid else math.nan
    margin_per_lot_ars = float(raw_margin_per_lot) if valid_margin else math.nan

    base_margin_ars = base_lots * margin_per_lot_ars if valid_margin else math.nan
    adjusted_margin_ars = adjusted_lots * margin_per_lot_ars if valid_margin else math.nan

    if math.isfinite(adjusted_margin_ars) and math.isfinite(ccl_dispersion_buffer_pct):
        margin_ccl_stress_buffer_ars = adjusted_margin_ars * (
            cfg["cclStressSigmaMult"] * ccl_dispersion_buffer_pct
        )
        total_stressed_margin_ars = adjusted_margin_ars + margin_ccl_stress_buffer_ars
    else:
        margin_ccl_stress_buffer_ars = math.nan
        total_stressed_margin_ars = math.nan

    if valid_opt_mid and math.isfinite(effective_total_cost_bps):
        estimated_execution_cost_ars = (
            adjusted_lots * mult * opt_mid_ars * (effective_total_cost_bps / 10_000.0)
        )
    else:
        estimated_execution_cost_ars = math.nan

    if effective_blocked:
        sizing_status = "BLOCKED"
    elif base_lots == 0:
        sizing_status = "UNCONSTRAINED"
    elif adjusted_lots < base_lots:
        sizing_status = "CAPPED"
    else:
        sizing_status = "UNCONSTRAINED"

    if sizing_status == "UNCONSTRAINED" and len(reasons) == 0:
        reasons.append("OK")

    return {
        "asOfUtcSec": as_of,
        "timestampUnit": "UTC_SECONDS",
        "contractSymbol": contract_symbol if isinstance(contract_symbol, str) else None,
        "side": side,
        "baseLots": base_lots,
        "contractMultiplier": int(mult) if mult.is_integer() else mult,
        "sizingStatus": sizing_status,
        "blocked": effective_blocked,
        "liquidityHaircut": to_dto_nullable(liquidity_haircut),
        "cclHaircut": to_dto_nullable(ccl_haircut),
        "dr7Haircut": to_dto_nullable(dr7_haircut),
        "combinedHaircut": to_dto_nullable(combined_haircut),
        "depthParticipation": to_dto_nullable(depth_participation),
        "depthCappedLots": int(depth_capped_lots) if math.isfinite(depth_capped_lots) else None,
        "rawHaircutLots": raw_haircut_lots,
        "adjustedLots": adjusted_lots,
        "lotReductionRatio": to_dto_nullable(lot_reduction_ratio),
        "optionMidArs": to_dto_nullable(opt_mid_ars),
        "marginPerLotArs": to_dto_nullable(margin_per_lot_ars),
        "baseMarginArs": to_dto_nullable(base_margin_ars),
        "adjustedMarginArs": to_dto_nullable(adjusted_margin_ars),
        "cclDispersionBufferPct": to_dto_nullable(ccl_dispersion_buffer_pct),
        "marginCclStressBufferArs": to_dto_nullable(margin_ccl_stress_buffer_ars),
        "totalStressedMarginArs": to_dto_nullable(total_stressed_margin_ars),
        "visibleOptionSlippageBps": to_dto_nullable(visible_option_slippage_bps),
        "effectiveTotalCostBps": to_dto_nullable(effective_total_cost_bps),
        "estimatedExecutionCostArs": to_dto_nullable(estimated_execution_cost_ars),
        "dr7ContradictionIndex": to_dto_nullable(dr7_contradiction),
        "dr7ManskiWidth": to_dto_nullable(dr7_manski_width),
        "reasonCodes": dedupe_codes(reasons),
        "governance": dict(LEVEL_1_GOVERNANCE),
    }


def build_reference_cases() -> list[dict[str, Any]]:
    ts = 1_792_078_200  # 2026-10-15T15:30:00Z (UTC seconds)

    # Caso 1: UNCONSTRAINED (L2 completo mult=100, slippage bajo, CCL LOO VALID, DR-7 VALID)
    c1_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 12,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 22_500.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CLEAR",
            option_buy=make_wtb_side_dto(
                20.0,
                20.0,
                32.0,
                56.2,
                is_partial=False,
                l1_conc_ratio=0.45,
                l1_conc_alert=False,
                arrival_mid=414.0,
                side="BUY",
            ),
            option_sell=make_wtb_side_dto(
                20.0,
                20.0,
                30.0,
                54.2,
                is_partial=False,
                l1_conc_ratio=0.42,
                l1_conc_alert=False,
                arrival_mid=414.0,
                side="SELL",
            ),
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=10.0,
            ccl_target_outlier=False,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.20,
            applicable_coverage=0.875,
            manski_lower=0.55,
            manski_upper=0.75,
        ),
    }

    # Caso 2: CAPPED por concentracion L1 > 70 % (depthParticipation = 0.50) + slippage lineal 112.5 bps -> haircut 0.75
    c2_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 20,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 22_500.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CAUTION",
            overall_reasons=["WTB_LEVEL1_CONCENTRATION_GT_70PCT"],
            option_buy=make_wtb_side_dto(
                20.0,
                22.0,
                112.5,
                136.7,
                is_partial=False,
                l1_conc_ratio=0.82,
                l1_conc_alert=True,
                arrival_mid=414.0,
                side="BUY",
            ),
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=12.5,
            ccl_target_outlier=False,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.25,
            applicable_coverage=0.875,
            manski_lower=0.50,
            manski_upper=0.70,
        ),
    }

    # Caso 3: BLOCKED por slippage excesivo (> 150 bps)
    c3_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGV7200DI",
        "side": "SELL",
        "baseLots": 20,
        "contractMultiplier": 100,
        "optionMidArs": 310.0,
        "marginPerLotArs": 28_000.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CAUTION",
            overall_reasons=["WTB_PARTIAL_LOWER_BOUND"],
            option_symbol="GFGV7200DI",
            option_sell=make_wtb_side_dto(
                20.0,
                14.0,
                185.0,
                209.2,
                is_partial=True,
                l1_conc_ratio=0.60,
                l1_conc_alert=False,
                arrival_mid=310.0,
                side="SELL",
            ),
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=12.5,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.30,
            applicable_coverage=0.875,
            manski_lower=0.45,
            manski_upper=0.70,
        ),
    }

    # Caso 4: CAPPED por L2 de opcion ausente (DATA912_REST / L1_ONLY -> unverifiedL2Haircut = 0.50, depthCappedLots = null)
    c4_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "SELL",
        "baseLots": 20,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 25_000.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CAUTION",
            overall_reasons=["WTB_DEGRADED_OR_UNSUPPORTED"],
            wtb_status="DISABLED_UNSUPPORTED",
            wtb_source="DATA912_REST",
            wtb_feed_state="HEALTHY",
            option_symbol="GFGC7500DI",
            option_buy=None,
            option_sell=None,
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=15.0,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.15,
            applicable_coverage=0.875,
            manski_lower=0.50,
            manski_upper=0.72,
        ),
    }

    # Caso 5: CAPPED por CCL LOO outlier > 3 sigma MAD (cclHaircut = 0.50) + marginCclStressBufferArs & totalStressedMarginArs
    c5_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 16,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 30_000.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CAUTION",
            overall_reasons=["CCL_TARGET_OUTLIER_GT_3SIGMA"],
            option_buy=make_wtb_side_dto(
                16.0,
                20.0,
                40.0,
                64.2,
                is_partial=False,
                l1_conc_ratio=0.40,
                l1_conc_alert=False,
                arrival_mid=414.0,
                side="BUY",
            ),
            ccl_status="VALID",
            ccl_median=1200.0,
            ccl_robust_sigma=18.0,
            ccl_target_outlier=True,
            ccl_reasons=["TARGET_OUTLIER_DETECTED"],
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.18,
            applicable_coverage=0.875,
            manski_lower=0.58,
            manski_upper=0.78,
        ),
    }

    # Caso 6: CAPPED por alta contradiccion DR-7 (0.75 > 0.60) + banda Manski ancha (0.60 > 0.50) -> dr7Haircut = 0.4875
    c6_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 20,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 20_000.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CLEAR",
            option_buy=make_wtb_side_dto(
                20.0,
                30.0,
                25.0,
                49.2,
                is_partial=False,
                l1_conc_ratio=0.35,
                l1_conc_alert=False,
                arrival_mid=414.0,
                side="BUY",
            ),
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=10.0,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="DEGRADED",
            contradiction_index=0.75,
            applicable_coverage=0.50,
            manski_lower=0.20,
            manski_upper=0.80,
        ),
    }

    # Caso 7: BLOCKED fail-closed por STALE_DATA_LOCK y dr7Confluence.status === 'ABSTAIN'
    c7_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 15,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 22_500.0,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="BLOCKED",
            overall_reasons=["FEED_STALE_OR_DISCONNECTED"],
            wtb_status="ABSTAIN",
            wtb_source="PRIMARY_XOMS_WS",
            wtb_feed_state="STALE",
            option_symbol="GFGC7500DI",
            option_buy=None,
            option_sell=None,
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=12.5,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="ABSTAIN",
            contradiction_index=None,
            applicable_coverage=0.0,
            manski_lower=0.0,
            manski_upper=1.0,
            feed_state="STALE",
        ),
    }

    # Caso 8: BLOCKED fail-closed por MISSING_MARGIN_REQUIREMENT (marginPerLotArs = None / NaN en TS)
    c8_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7800DI",
        "side": "SELL",
        "baseLots": 10,
        "contractMultiplier": 100,
        "optionMidArs": 265.0,
        "marginPerLotArs": None,
        "preTradeGuardrail": make_guardrail_dto(
            as_of_utc_sec=ts,
            overall_status="CLEAR",
            option_symbol="GFGC7800DI",
            option_sell=make_wtb_side_dto(
                10.0,
                20.0,
                28.0,
                52.2,
                is_partial=False,
                l1_conc_ratio=0.38,
                l1_conc_alert=False,
                arrival_mid=265.0,
                side="SELL",
            ),
            ccl_status="VALID",
            ccl_median=1250.0,
            ccl_robust_sigma=12.5,
        ),
        "dr7Confluence": make_dr7_dto(
            emit_utc_sec=ts,
            status="VALID",
            contradiction_index=0.12,
            applicable_coverage=0.875,
            manski_lower=0.56,
            manski_upper=0.74,
        ),
    }

    # Caso 9: UNAVAILABLE cuando preTradeGuardrail === null
    c9_in: dict[str, Any] = {
        "asOfUtcSec": ts,
        "contractSymbol": "GFGC7500DI",
        "side": "BUY",
        "baseLots": 10,
        "contractMultiplier": 100,
        "optionMidArs": 414.0,
        "marginPerLotArs": 22_500.0,
        "preTradeGuardrail": None,
        "dr7Confluence": None,
    }

    named_inputs = [
        ("case_1_unconstrained_full_l2", c1_in),
        ("case_2_capped_l1_concentration_and_linear_slippage", c2_in),
        ("case_3_blocked_excessive_wtb_slippage", c3_in),
        ("case_4_capped_unverified_option_l2_depth", c4_in),
        ("case_5_capped_ccl_loo_outlier_and_stress_buffer", c5_in),
        ("case_6_capped_dr7_contradiction_and_manski_width", c6_in),
        ("case_7_blocked_stale_data_lock_and_dr7_abstain", c7_in),
        ("case_8_blocked_missing_margin_requirement", c8_in),
        ("case_9_unavailable_guardrail_null", c9_in),
    ]

    cases: list[dict[str, Any]] = []
    for case_id, inp in named_inputs:
        expected_dto = oracle_evaluate_sizing_overlay(inp)
        cases.append(
            {
                "caseId": case_id,
                "input": inp,
                "expectedDto": expected_dto,
            }
        )
    return cases


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate F3-2 GGAL Pre-Trade Sizing reference fixture.")
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Optional output path (defaults to fixtures/ggal_pretrade_sizing_reference.json).",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = _parse_args(argv)
    repo_root = Path(__file__).resolve().parent.parent
    out_path = args.out if args.out is not None else (repo_root / "fixtures" / "ggal_pretrade_sizing_reference.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    cases = build_reference_cases()
    canonical_cases_json = json.dumps(
        cases,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    cases_sha256 = hashlib.sha256(canonical_cases_json.encode("utf-8")).hexdigest()

    payload: dict[str, Any] = {
        "schemaVersion": "f32-ggal-pretrade-sizing-reference-v1",
        "generator": "tools/gen_ggal_pretrade_sizing_fixture.py",
        "tolerance": 1e-9,
        "defaultParams": DEFAULT_PARAMS,
        "governance": LEVEL_1_GOVERNANCE,
        "casesCount": len(cases),
        "casesSha256": cases_sha256,
        "cases": cases,
    }

    serialized = json.dumps(payload, allow_nan=False, sort_keys=True, indent=2) + "\n"
    with out_path.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(serialized)
    display_path = out_path.relative_to(repo_root).as_posix() if out_path.is_relative_to(repo_root) else str(out_path)
    print(
        f"[F3-2 Oracle] Generated {display_path} "
        f"({len(cases)} cases, sha256={cases_sha256[:16]}..., bytes={len(serialized.encode('utf-8'))})"
    )


if __name__ == "__main__":
    main()
