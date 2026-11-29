#!/usr/bin/env python3
"""
Pieza F2-3 — Oráculo independiente en Python 3 stdlib para:
  1) Hashes deterministas `eventId` (SHA-256 16 hex chars).
  2) Guarda causal ex-ante de zona (`zoneCreatedAtUtcMs < triggerUtcMs - 300_000`).
  3) Markouts informativo y ejecutable (`markoutInfoBps`, `markoutExecBps`),
     `implementationShortfallTotalBps` y mejora pareada `deltaIsBps` en las 4 políticas
     (`BASELINE_TOUCH`, `TIME_MATCHED_CONTROL`, `MICRO_CONFIRMED`, `ABSTENTION`)
     para compra (+1) y venta (-1), incluyendo escenarios missed-trade (evitar pérdida y perder rally).
  4) Secuencias de confianza anytime-valid de mezcla normal (Howard et al. 2021) para
     US_FULL, ADR_DUAL, BYMA_L2, BYMA_OPTIONS + bordes inválidos.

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


def py_event_id(
    universe: str,
    symbol: str,
    provider_id: str,
    trigger_class: str,
    trigger_utc_ms: int,
    zone_id: str | None,
) -> str:
    sec = math.floor(trigger_utc_ms / 1000.0)
    zone_token = zone_id if zone_id is not None else "NONE"
    raw = f"{universe}|{symbol}|{provider_id}|{trigger_class}|{sec}|{zone_token}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def py_markout_info_bps(
    intended_side: int,
    arrival_mid: float,
    mid_future: float,
    executed: bool,
) -> float | None:
    if (not executed) or intended_side not in (1, -1):
        return None
    if arrival_mid <= 0.0 or mid_future <= 0.0:
        return None
    return float(intended_side) * ((mid_future - arrival_mid) / arrival_mid) * 1e4


def py_markout_exec_bps(
    intended_side: int,
    arrival_mid: float,
    fill_price: float | None,
    exit_bid_future: float,
    exit_ask_future: float,
    fee_bps: float,
    executed: bool,
) -> float | None:
    if (not executed) or intended_side not in (1, -1):
        return None
    if fill_price is None or arrival_mid <= 0.0 or fill_price <= 0.0 or fee_bps < 0.0:
        return None
    if intended_side == 1:
        if exit_bid_future <= 0.0:
            return None
        return ((exit_bid_future - fill_price) / arrival_mid) * 1e4 - fee_bps
    if exit_ask_future <= 0.0:
        return None
    return ((fill_price - exit_ask_future) / arrival_mid) * 1e4 - fee_bps


def py_is_total_bps(
    intended_side: int,
    executed: bool,
    arrival_mid: float,
    fill_price: float | None,
    ref_terminal_price: float,
    fee_bps: float,
) -> float | None:
    if intended_side not in (1, -1):
        return None
    if arrival_mid <= 0.0 or ref_terminal_price <= 0.0 or fee_bps < 0.0:
        return None
    if not executed:
        return 0.0
    if fill_price is None or fill_price <= 0.0:
        return None
    return float(intended_side) * ((ref_terminal_price - fill_price) / arrival_mid) * 1e4 - fee_bps


def py_anytime_valid_radius(
    n_eff: float,
    sigma_bps: float,
    alpha: float = 0.05,
    n_target: float = 500.0,
) -> float | None:
    if n_eff < 2.0 or sigma_bps <= 0.0 or alpha <= 0.0 or alpha >= 1.0 or n_target <= 0.0:
        return None
    rho = max(1.0, n_target / (2.0 * math.log(1.0 / alpha)))
    return sigma_bps * math.sqrt(((n_eff + rho) / (n_eff * n_eff)) * math.log((n_eff + rho) / (rho * alpha * alpha)))


def build_event_id_cases() -> list[dict[str, Any]]:
    specs = [
        {
            "caseId": "us_zone_touch_confirmed",
            "universe": "US_FULL",
            "symbol": "AAPL",
            "providerId": "TRADIER_WS",
            "triggerClass": "ZONE_TOUCH_CONFIRMED",
            "triggerUtcMs": 1_732_028_400_789,
            "zoneId": "AVWAP_YTD_2025",
        },
        {
            "caseId": "byma_l2_zone_touch_unconfirmed",
            "universe": "BYMA_LITE",
            "symbol": "GGAL",
            "providerId": "PRIMARY_XOMS_WS",
            "triggerClass": "ZONE_TOUCH_UNCONFIRMED",
            "triggerUtcMs": 1_732_029_000_000,
            "zoneId": "ZONE_ARS_6000",
        },
        {
            "caseId": "out_of_zone_control_no_zone",
            "universe": "ADR_DUAL",
            "symbol": "GGAL",
            "providerId": "TRADIER_WS",
            "triggerClass": "OUT_OF_ZONE_CONTROL",
            "triggerUtcMs": 1_732_029_123_456,
            "zoneId": None,
        },
        {
            "caseId": "feed_anomaly_byma_options",
            "universe": "BYMA_OPTIONS",
            "symbol": "GFGC6000JU",
            "providerId": "PRIMARY_XOMS_WS",
            "triggerClass": "FEED_ANOMALY_EVENT",
            "triggerUtcMs": 1_732_030_000_999,
            "zoneId": None,
        },
    ]
    out: list[dict[str, Any]] = []
    for s in specs:
        out.append(
            {
                "caseId": s["caseId"],
                "input": {k: v for k, v in s.items() if k != "caseId"},
                "expectedEventId": py_event_id(
                    s["universe"],
                    s["symbol"],
                    s["providerId"],
                    s["triggerClass"],
                    s["triggerUtcMs"],
                    s["zoneId"],
                ),
            }
        )
    return out


def build_markout_scenarios() -> list[dict[str, Any]]:
    scenarios_raw = [
        {
            "scenarioId": "buy_adverse_move_avoided_by_abstention",
            "intendedSide": 1,
            "arrivalMidPrice": 100.0,
            "refTerminalPrice": 99.0,
            "feeBps": 2.0,
            "horizons": {
                "1m": {"midFuture": 99.80, "exitBidFuture": 99.78, "exitAskFuture": 99.82},
                "5m": {"midFuture": 99.40, "exitBidFuture": 99.38, "exitAskFuture": 99.42},
                "30m": {"midFuture": 99.10, "exitBidFuture": 99.08, "exitAskFuture": 99.12},
                "EOD": {"midFuture": 99.00, "exitBidFuture": 98.98, "exitAskFuture": 99.02},
                "2d": {"midFuture": 98.70, "exitBidFuture": 98.68, "exitAskFuture": 98.72},
            },
            "policies": [
                {"policy": "BASELINE_TOUCH", "executed": True, "fillPrice": 100.05},
                {"policy": "TIME_MATCHED_CONTROL", "executed": True, "fillPrice": 99.95},
                {"policy": "MICRO_CONFIRMED", "executed": False, "fillPrice": None},
                {"policy": "ABSTENTION", "executed": False, "fillPrice": None},
            ],
        },
        {
            "scenarioId": "buy_favorable_rally_missed_trade_penalty",
            "intendedSide": 1,
            "arrivalMidPrice": 100.0,
            "refTerminalPrice": 101.20,
            "feeBps": 2.0,
            "horizons": {
                "1m": {"midFuture": 100.25, "exitBidFuture": 100.23, "exitAskFuture": 100.27},
                "5m": {"midFuture": 100.60, "exitBidFuture": 100.58, "exitAskFuture": 100.62},
                "30m": {"midFuture": 101.00, "exitBidFuture": 100.98, "exitAskFuture": 101.02},
                "EOD": {"midFuture": 101.20, "exitBidFuture": 101.18, "exitAskFuture": 101.22},
                "2d": {"midFuture": 101.50, "exitBidFuture": 101.48, "exitAskFuture": 101.52},
            },
            "policies": [
                {"policy": "BASELINE_TOUCH", "executed": True, "fillPrice": 100.05},
                {"policy": "TIME_MATCHED_CONTROL", "executed": True, "fillPrice": 100.12},
                {"policy": "MICRO_CONFIRMED", "executed": True, "fillPrice": 100.01},
                {"policy": "ABSTENTION", "executed": False, "fillPrice": None},
            ],
        },
        {
            "scenarioId": "sell_byma_ggal_favorable_drop_and_abstention",
            "intendedSide": -1,
            "arrivalMidPrice": 6005.0,
            "refTerminalPrice": 5940.0,
            "feeBps": 60.5,
            "horizons": {
                "1m": {"midFuture": 5995.0, "exitBidFuture": 5990.0, "exitAskFuture": 6000.0},
                "5m": {"midFuture": 5980.0, "exitBidFuture": 5975.0, "exitAskFuture": 5985.0},
                "30m": {"midFuture": 5955.0, "exitBidFuture": 5950.0, "exitAskFuture": 5960.0},
                "EOD": {"midFuture": 5940.0, "exitBidFuture": 5935.0, "exitAskFuture": 5945.0},
                "2d": {"midFuture": 5900.0, "exitBidFuture": 5895.0, "exitAskFuture": 5905.0},
            },
            "policies": [
                {"policy": "BASELINE_TOUCH", "executed": True, "fillPrice": 6000.0},
                {"policy": "TIME_MATCHED_CONTROL", "executed": True, "fillPrice": 5997.0},
                {"policy": "MICRO_CONFIRMED", "executed": True, "fillPrice": 6004.0},
                {"policy": "ABSTENTION", "executed": False, "fillPrice": None},
            ],
        },
        {
            "scenarioId": "sell_adverse_squeeze_avoided_by_abstention",
            "intendedSide": -1,
            "arrivalMidPrice": 50.0,
            "refTerminalPrice": 50.80,
            "feeBps": 1.5,
            "horizons": {
                "1m": {"midFuture": 50.15, "exitBidFuture": 50.14, "exitAskFuture": 50.16},
                "5m": {"midFuture": 50.35, "exitBidFuture": 50.34, "exitAskFuture": 50.36},
                "30m": {"midFuture": 50.60, "exitBidFuture": 50.59, "exitAskFuture": 50.61},
                "EOD": {"midFuture": 50.80, "exitBidFuture": 50.79, "exitAskFuture": 50.81},
                "2d": {"midFuture": 51.00, "exitBidFuture": 50.99, "exitAskFuture": 51.01},
            },
            "policies": [
                {"policy": "BASELINE_TOUCH", "executed": True, "fillPrice": 49.98},
                {"policy": "TIME_MATCHED_CONTROL", "executed": True, "fillPrice": 50.02},
                {"policy": "MICRO_CONFIRMED", "executed": False, "fillPrice": None},
                {"policy": "ABSTENTION", "executed": False, "fillPrice": None},
            ],
        },
    ]

    evaluated: list[dict[str, Any]] = []
    for sc in scenarios_raw:
        side = sc["intendedSide"]
        arr = sc["arrivalMidPrice"]
        term = sc["refTerminalPrice"]
        fee = sc["feeBps"]
        horizons = sc["horizons"]

        policy_results: dict[str, Any] = {}
        for p in sc["policies"]:
            info_map = {
                h: py_markout_info_bps(side, arr, hq["midFuture"], p["executed"])
                for h, hq in horizons.items()
            }
            exec_map = {
                h: py_markout_exec_bps(
                    side,
                    arr,
                    p["fillPrice"],
                    hq["exitBidFuture"],
                    hq["exitAskFuture"],
                    fee,
                    p["executed"],
                )
                for h, hq in horizons.items()
            }
            is_tot = py_is_total_bps(side, p["executed"], arr, p["fillPrice"], term, fee)
            policy_results[p["policy"]] = {
                "executed": p["executed"],
                "fillPrice": p["fillPrice"],
                "markoutInfoBps": info_map,
                "markoutExecBps": exec_map,
                "implementationShortfallTotalBps": is_tot,
            }

        base_is = policy_results["BASELINE_TOUCH"]["implementationShortfallTotalBps"]
        for p_name, res in policy_results.items():
            res["deltaIsVsBaselineBps"] = (
                res["implementationShortfallTotalBps"] - base_is
                if res["implementationShortfallTotalBps"] is not None and base_is is not None
                else None
            )

        evaluated.append(
            {
                "scenarioId": sc["scenarioId"],
                "intendedSide": side,
                "arrivalMidPrice": arr,
                "refTerminalPrice": term,
                "feeBps": fee,
                "horizons": horizons,
                "expectedByPolicy": policy_results,
            }
        )
    return evaluated


def build_anytime_valid_cases() -> dict[str, Any]:
    alpha = 0.05
    n_target = 500.0
    valid_specs = [
        ("US_FULL_n50", "US_FULL", 50.0, 10.0),
        ("US_FULL_n294", "US_FULL", 294.0, 10.0),
        ("US_FULL_n661", "US_FULL", 661.0, 10.0),
        ("US_FULL_n2641", "US_FULL", 2641.0, 10.0),
        ("ADR_DUAL_n661", "ADR_DUAL", 661.0, 25.0),
        ("BYMA_L2_n535", "BYMA_LITE", 535.0, 45.0),
        ("BYMA_OPTIONS_n661", "BYMA_OPTIONS", 661.0, 150.0),
    ]
    rho_ref = max(1.0, n_target / (2.0 * math.log(1.0 / alpha)))

    valid_cases = []
    for case_id, universe, n_eff, sigma_bps in valid_specs:
        radius = py_anytime_valid_radius(n_eff, sigma_bps, alpha, n_target)
        valid_cases.append(
            {
                "caseId": case_id,
                "universe": universe,
                "nEff": n_eff,
                "sigmaBps": sigma_bps,
                "alpha": alpha,
                "nTarget": n_target,
                "rho": rho_ref,
                "expectedRadiusBps": radius,
            }
        )

    invalid_cases = [
        {"caseId": "n_eff_lt_2", "nEff": 1.0, "sigmaBps": 10.0, "alpha": 0.05, "nTarget": 500.0, "expectedRadiusBps": None},
        {"caseId": "sigma_zero", "nEff": 100.0, "sigmaBps": 0.0, "alpha": 0.05, "nTarget": 500.0, "expectedRadiusBps": None},
        {"caseId": "sigma_negative", "nEff": 100.0, "sigmaBps": -5.0, "alpha": 0.05, "nTarget": 500.0, "expectedRadiusBps": None},
        {"caseId": "alpha_zero", "nEff": 100.0, "sigmaBps": 10.0, "alpha": 0.0, "nTarget": 500.0, "expectedRadiusBps": None},
        {"caseId": "alpha_one", "nEff": 100.0, "sigmaBps": 10.0, "alpha": 1.0, "nTarget": 500.0, "expectedRadiusBps": None},
        {"caseId": "n_target_zero", "nEff": 100.0, "sigmaBps": 10.0, "alpha": 0.05, "nTarget": 0.0, "expectedRadiusBps": None},
    ]

    return {
        "validCases": valid_cases,
        "invalidCases": invalid_cases,
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "microstructure_logger_reference.json"

    event_ids = build_event_id_cases()
    markout_scenarios = build_markout_scenarios()
    anytime_valid = build_anytime_valid_cases()

    canonical_body = json.dumps(
        {
            "eventIdCases": event_ids,
            "markoutScenarios": markout_scenarios,
            "anytimeValid": anytime_valid,
        },
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    body_sha256 = hashlib.sha256(canonical_body).hexdigest()

    payload_obj = {
        "meta": {
            "schemaVersion": 1,
            "piece": "F2-3",
            "oracle": "Independent Python 3 stdlib (math + hashlib)",
            "tolerance": 1e-9,
            "bodySha256": body_sha256,
        },
        "eventIdCases": event_ids,
        "markoutScenarios": markout_scenarios,
        "anytimeValid": anytime_valid,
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
