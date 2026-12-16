#!/usr/bin/env python3
"""Independent stdlib Python reference oracle for EXEC-V2-P6 shadow calibration metrics.

Generates `fixtures/exec_v2_shadow_reference.json` with deterministic UTF-8 LF output
and `allow_nan=False` (non-finite metrics encoded explicitly as JSON `null`).
"""

from __future__ import annotations

from fractions import Fraction
import hashlib
import json
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
FIXTURE_PATH = REPO_ROOT / "fixtures" / "exec_v2_shadow_reference.json"

TICK_MICROS = 10_000
MICROS_PER_DOLLAR = 1_000_000


def round_half_up_div(num: int, den: int) -> int:
    assert den > 0
    neg = num < 0
    abs_num = -num if neg else num
    q = (abs_num * 2 + den) // (2 * den)
    return -q if neg else q


def oracle_shadow_report(case: dict[str, Any]) -> dict[str, Any]:
    samples: list[dict[str, Any]] = case["samples"]
    venue_filter: str = case.get("venueFilter", "ALL")
    thresholds_in: dict[str, float] = case.get("thresholds", {})
    max_fill_pp = Fraction(str(thresholds_in.get("maxFillRateErrorPp", 8.0)))
    max_slip_ticks = Fraction(str(thresholds_in.get("maxSlippageErrorTicks", 1.0)))
    max_fee_usd = Fraction(str(thresholds_in.get("maxFeeErrorUsd", 0.15)))

    filtered = [
        s for s in samples if venue_filter == "ALL" or s["venue"] == venue_filter
    ]
    n = len(filtered)
    real_filled_count = 0
    sim_filled_count = 0
    k = 0
    f = 0
    sum_slip_micros = 0
    sum_abs_fee_micros = 0
    ttf_diffs: list[Fraction] = []

    for s in filtered:
        rf = int(s["realFilledQty"]) > 0
        sf = int(s["simFilledQty"]) > 0
        if rf:
            real_filled_count += 1
        if sf:
            sim_filled_count += 1
        if rf and sf and s["realAvgFillNetDebitMicros"] is not None and s["simAvgFillNetDebitMicros"] is not None:
            sum_slip_micros += int(s["simAvgFillNetDebitMicros"]) - int(s["realAvgFillNetDebitMicros"])
            k += 1
        if rf and sf and s["realTotalFeeMicros"] is not None and s["simTotalFeeMicros"] is not None:
            sum_abs_fee_micros += abs(int(s["simTotalFeeMicros"]) - int(s["realTotalFeeMicros"]))
            f += 1
        if rf and sf and s["realTtfMs"] is not None and s["simTtfMs"] is not None:
            rt = Fraction(str(s["realTtfMs"]))
            st = Fraction(str(s["simTtfMs"]))
            if rt >= 0 and st >= 0:
                ttf_diffs.append(st - rt)

    fill_rate_real_frac = Fraction(real_filled_count, n) if n > 0 else None
    fill_rate_sim_frac = Fraction(sim_filled_count, n) if n > 0 else None
    fill_rate_err_pp_frac = (
        Fraction(abs(sim_filled_count - real_filled_count) * 100, n) if n > 0 else None
    )
    mean_slip_ticks_frac = (
        Fraction(sum_slip_micros, k * TICK_MICROS) if k > 0 else None
    )
    mean_abs_fee_usd_frac = (
        Fraction(sum_abs_fee_micros, f * MICROS_PER_DOLLAR) if f > 0 else None
    )
    mean_abs_fee_micros = round_half_up_div(sum_abs_fee_micros, f) if f > 0 else None

    t = len(ttf_diffs)
    median_ttf_frac: Fraction | None = None
    if t > 0:
        ttf_diffs.sort()
        mid = t // 2
        if t % 2 == 1:
            median_ttf_frac = ttf_diffs[mid]
        else:
            median_ttf_frac = (ttf_diffs[mid - 1] + ttf_diffs[mid]) / 2

    breached: list[str] = []
    if fill_rate_err_pp_frac is not None and fill_rate_err_pp_frac > max_fill_pp:
        breached.append("FILL_RATE")
    if mean_slip_ticks_frac is not None and abs(mean_slip_ticks_frac) > max_slip_ticks:
        breached.append("SLIPPAGE_TICKS")
    if mean_abs_fee_usd_frac is not None and mean_abs_fee_usd_frac > max_fee_usd:
        breached.append("IBKR_FEES")

    if breached:
        status = "DRIFT_DETECTED"
    elif n == 0 or k == 0 or f == 0:
        status = "INSUFFICIENT_DATA"
    else:
        status = "CALIBRATED"

    return {
        "id": case["id"],
        "status": status,
        "breachedMetrics": breached,
        "ordersTotal": n,
        "realFilledCount": real_filled_count,
        "simFilledCount": sim_filled_count,
        "pairedSlippageCount": k,
        "pairedFeeCount": f,
        "pairedTtfCount": t,
        "fillRateReal": float(fill_rate_real_frac) if fill_rate_real_frac is not None else None,
        "fillRateSim": float(fill_rate_sim_frac) if fill_rate_sim_frac is not None else None,
        "fillRateErrorPp": float(fill_rate_err_pp_frac) if fill_rate_err_pp_frac is not None else None,
        "sumSlippageDiffMicros": sum_slip_micros,
        "meanSlippageErrorTicks": float(mean_slip_ticks_frac) if mean_slip_ticks_frac is not None else None,
        "sumAbsFeeErrorMicros": sum_abs_fee_micros,
        "meanAbsFeeErrorMicros": mean_abs_fee_micros,
        "meanAbsFeeErrorUsd": float(mean_abs_fee_usd_frac) if mean_abs_fee_usd_frac is not None else None,
        "medianTtfErrorMs": float(median_ttf_frac) if median_ttf_frac is not None else None,
    }


def make_sample(
    cid: str,
    venue: str = "IBKR_PAPER",
    real_state: str = "FILLED",
    sim_state: str = "FILLED",
    real_qty: int = 1,
    sim_qty: int = 1,
    real_fill: int | None = -1_250_000,
    sim_fill: int | None = -1_250_000,
    real_fee: int | None = 2_050_000,
    sim_fee: int | None = 2_050_000,
    real_ttf: float | None = 420.0,
    sim_ttf: float | None = 450.0,
) -> dict[str, Any]:
    return {
        "comparisonId": cid,
        "venue": venue,
        "realState": real_state,
        "simState": sim_state,
        "realFilledQty": real_qty,
        "simFilledQty": sim_qty,
        "realAvgFillNetDebitMicros": real_fill,
        "simAvgFillNetDebitMicros": sim_fill,
        "realTotalFeeMicros": real_fee,
        "simTotalFeeMicros": sim_fee,
        "realTtfMs": real_ttf,
        "simTtfMs": sim_ttf,
    }


def main() -> None:
    # Build 25-order exact boundary case: 20/25 vs 22/25 -> 8.0 pp exact;
    # paired fills (20) have +1.0 tick exact and $0.15 fee diff exact.
    boundary_samples: list[dict[str, Any]] = []
    for i in range(20):
        boundary_samples.append(
            make_sample(
                f"b_{i}",
                real_fill=-1_200_000,
                sim_fill=-1_190_000,  # +10_000 micros = +1.0 tick exact
                real_fee=2_000_000,
                sim_fee=2_150_000 if i % 2 == 0 else 1_850_000,  # abs diff 150_000 = $0.15 exact
                real_ttf=300.0 + i * 10.0,
                sim_ttf=350.0 + i * 10.0,
            )
        )
    for i in range(2):
        boundary_samples.append(
            make_sample(
                f"b_sim_only_{i}",
                real_state="CANCELED",
                sim_state="FILLED",
                real_qty=0,
                sim_qty=1,
                real_fill=None,
                sim_fill=-1_200_000,
                real_fee=None,
                sim_fee=2_000_000,
                real_ttf=None,
                sim_ttf=500.0,
            )
        )
    for i in range(3):
        boundary_samples.append(
            make_sample(
                f"b_none_{i}",
                real_state="CANCELED",
                sim_state="CANCELED",
                real_qty=0,
                sim_qty=0,
                real_fill=None,
                sim_fill=None,
                real_fee=None,
                sim_fee=None,
                real_ttf=None,
                sim_ttf=None,
            )
        )

    # 10 orders where real fills 9 and sim fills 0 -> K=0, F=0, fillRateErrorPp=90.0 -> DRIFT_DETECTED!
    drift_zero_paired = [
        make_sample(
            f"dz_{i}",
            real_state="FILLED" if i < 9 else "CANCELED",
            sim_state="CANCELED",
            real_qty=1 if i < 9 else 0,
            sim_qty=0,
            real_fill=-850_000 if i < 9 else None,
            sim_fill=None,
            real_fee=2_040_000 if i < 9 else None,
            sim_fee=None,
            real_ttf=250.0 if i < 9 else None,
            sim_ttf=None,
        )
        for i in range(10)
    ]

    cases: list[dict[str, Any]] = [
        {
            "id": "shadow_01_empty_insufficient",
            "venueFilter": "ALL",
            "samples": [],
        },
        {
            "id": "shadow_02_exact_boundary_calibrated",
            "venueFilter": "ALL",
            "samples": boundary_samples,
        },
        {
            "id": "shadow_03_drift_fill_rate_even_when_zero_paired_fills",
            "venueFilter": "IBKR_PAPER",
            "samples": drift_zero_paired,
        },
        {
            "id": "shadow_04_both_unfilled_insufficient_not_calibrated",
            "venueFilter": "ALL",
            "samples": [
                make_sample(
                    f"u_{i}",
                    real_state="CANCELED",
                    sim_state="CANCELED",
                    real_qty=0,
                    sim_qty=0,
                    real_fill=None,
                    sim_fill=None,
                    real_fee=None,
                    sim_fee=None,
                    real_ttf=None,
                    sim_ttf=None,
                )
                for i in range(5)
            ],
        },
        {
            "id": "shadow_05_slippage_drift_negative_credit_and_even_median",
            "venueFilter": "ALL",
            "samples": [
                make_sample("s5_1", real_fill=-1_500_000, sim_fill=-1_515_000, real_fee=2_100_000, sim_fee=2_050_000, real_ttf=500.0, sim_ttf=400.0),
                make_sample("s5_2", real_fill=-1_500_000, sim_fill=-1_520_000, real_fee=2_100_000, sim_fee=2_150_000, real_ttf=500.0, sim_ttf=600.0),
                make_sample("s5_3", real_fill=2_400_000, sim_fill=2_395_000, real_fee=2_100_000, sim_fee=2_120_000, real_ttf=300.0, sim_ttf=310.0),
                make_sample("s5_4", real_fill=2_400_000, sim_fill=2_385_000, real_fee=2_100_000, sim_fee=2_090_000, real_ttf=300.0, sim_ttf=230.0),
            ],
        },
        {
            "id": "shadow_06_fee_drift_and_odd_median",
            "venueFilter": "IBKR_LIVE",
            "samples": [
                make_sample("s6_1", venue="IBKR_LIVE", real_fill=1_000_000, sim_fill=1_005_000, real_fee=2_000_000, sim_fee=2_250_000, real_ttf=200.0, sim_ttf=180.0),
                make_sample("s6_2", venue="IBKR_LIVE", real_fill=1_000_000, sim_fill=995_000, real_fee=2_000_000, sim_fee=1_750_000, real_ttf=200.0, sim_ttf=290.0),
                make_sample("s6_3", venue="IBKR_LIVE", real_fill=-900_000, sim_fill=-900_000, real_fee=2_000_000, sim_fee=2_100_000, real_ttf=200.0, sim_ttf=215.0),
                # IBKR_PAPER noise row that must be excluded by venueFilter=IBKR_LIVE
                make_sample("s6_paper_ignored", venue="IBKR_PAPER", real_qty=1, sim_qty=0, real_fill=500_000, sim_fill=None, real_fee=9_999_999, sim_fee=None, real_ttf=10.0, sim_ttf=None),
            ],
        },
        {
            "id": "shadow_07_multi_breach_all_three",
            "venueFilter": "ALL",
            "samples": [
                make_sample("s7_1", real_fill=3_000_000, sim_fill=3_025_000, real_fee=2_000_000, sim_fee=2_350_000, real_ttf=100.0, sim_ttf=450.0),
                make_sample("s7_2", real_fill=3_000_000, sim_fill=3_030_000, real_fee=2_000_000, sim_fee=2_400_000, real_ttf=100.0, sim_ttf=500.0),
                make_sample("s7_3", real_state="FILLED", sim_state="CANCELED", real_qty=1, sim_qty=0, real_fill=3_000_000, sim_fill=None, real_fee=2_000_000, sim_fee=None, real_ttf=100.0, sim_ttf=None),
            ],
        },
        {
            "id": "shadow_08_missing_commission_only_insufficient_when_within_bounds",
            "venueFilter": "ALL",
            "samples": [
                make_sample("s8_1", real_fill=-1_100_000, sim_fill=-1_095_000, real_fee=None, sim_fee=2_050_000, real_ttf=150.0, sim_ttf=175.0),
            ],
        },
    ]

    out = {
        "schemaVersion": "exec-v2-p6-shadow-ref-v1",
        "cases": [{"input": c, "expected": oracle_shadow_report(c)} for c in cases],
    }

    serialized = json.dumps(out, indent=2, sort_keys=False, allow_nan=False) + "\n"
    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_bytes(serialized.encode("utf-8"))
    sha = hashlib.sha256(FIXTURE_PATH.read_bytes()).hexdigest()
    print(f"Wrote {FIXTURE_PATH.name} ({len(serialized)} bytes), sha256={sha}")


if __name__ == "__main__":
    main()
