"""Independent Python stdlib oracle for EXEC-V2-P0 (clockSkew, OPRA ONE_SIDED_ZERO_BID, subscription planner).

Uses Decimal / Fraction arithmetic and independent state tracking (without importing or copying TS code).
Generates fixtures/exec_v2_p0_reference.json deterministically with LF line endings and allow_nan=False.
"""
from __future__ import annotations

import hashlib
import json
import math
from decimal import Decimal, getcontext
from fractions import Fraction
from pathlib import Path
from typing import Any

getcontext().prec = 50

ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = ROOT / "fixtures" / "exec_v2_p0_reference.json"

MAX_CLOCK_SAMPLES = 15
MAX_REST_RTT_MS = Decimal(2_500)
DEFAULT_PROPAGATION_FLOOR_MS = Decimal(120)
MAX_SLEW_MS_PER_SEC = Decimal(10)
MAX_FUTURE_JITTER_MS = Decimal(250)

OPRA_HARD_CAP = 1_000
OPRA_OPERATIONAL_BUDGET = 960
OPRA_PINNED_SOFT_THRESHOLD = 200
OPRA_PINNED_HARD_CAP = 950


def encode_num(val: float | Decimal | None) -> Any:
    if val is None:
        return None
    f = float(val)
    if math.isnan(f):
        return "NaN"
    return f


def oracle_rest_offset(provider_ms: Any, req_start_ms: Any, resp_end_ms: Any) -> Any:
    vals = [provider_ms, req_start_ms, resp_end_ms]
    if any(v is None or isinstance(v, str) or not math.isfinite(float(v)) or float(v) <= 0 for v in vals):
        return "NaN"
    p = Decimal(str(provider_ms))
    s = Decimal(str(req_start_ms))
    e = Decimal(str(resp_end_ms))
    rtt = e - s
    if rtt < 0 or rtt > MAX_REST_RTT_MS:
        return "NaN"
    return float(p - (e - rtt / Decimal(2)))


def oracle_ws_anchor(diffs: list[Any], floor_ms: Any = 120) -> Any:
    if floor_ms is None or isinstance(floor_ms, str) or not math.isfinite(float(floor_ms)) or float(floor_ms) < 0:
        return "NaN"
    clean: list[Decimal] = []
    for item in diffs:
        if isinstance(item, dict):
            p = item.get("providerEventUtcMs")
            r = item.get("localRecvWallMs")
            if p is None or r is None or isinstance(p, str) or isinstance(r, str):
                continue
            if math.isfinite(float(p)) and math.isfinite(float(r)) and float(p) > 0 and float(r) > 0:
                clean.append(Decimal(str(p)) - Decimal(str(r)))
        elif item is not None and not isinstance(item, str) and math.isfinite(float(item)):
            clean.append(Decimal(str(item)))
    if not clean:
        return "NaN"
    clean.sort()
    n = len(clean)
    pos = Fraction(19, 20) * (n - 1)
    lo = int(pos)
    hi = lo if pos == lo else lo + 1
    frac = Decimal(pos.numerator - lo * pos.denominator) / Decimal(pos.denominator)
    p95 = clean[lo] + frac * (clean[hi] - clean[lo])
    floor_dec = Decimal(str(floor_ms))
    est = p95 + floor_dec

    # Verify algebraic identity: p95(q.t - localRecv) + floor === floor - p05(localRecv - q.t)
    neg_sorted = sorted(-x for x in clean)
    neg_pos = Fraction(1, 20) * (n - 1)
    n_lo = int(neg_pos)
    n_hi = n_lo if neg_pos == n_lo else n_lo + 1
    n_frac = Decimal(neg_pos.numerator - n_lo * neg_pos.denominator) / Decimal(neg_pos.denominator)
    p05_neg = neg_sorted[n_lo] + n_frac * (neg_sorted[n_hi] - neg_sorted[n_lo])
    alt = floor_dec - p05_neg
    assert abs(float(est) - float(alt)) <= 1e-12
    return float(est)


def oracle_median(values: list[Decimal]) -> Decimal | None:
    if not values:
        return None
    s = sorted(values)
    n = len(s)
    mid = n // 2
    if n % 2 == 1:
        return s[mid]
    return (s[mid - 1] + s[mid]) / Decimal(2)


def oracle_quote_age(now_ms: Any, event_ms: Any) -> dict[str, Any]:
    if (
        now_ms is None
        or event_ms is None
        or isinstance(now_ms, str)
        or isinstance(event_ms, str)
        or not math.isfinite(float(now_ms))
        or not math.isfinite(float(event_ms))
        or float(now_ms) <= 0
        or float(event_ms) <= 0
    ):
        return {"ageMs": "NaN", "status": "INVALID_TIMESTAMP"}
    diff = Decimal(str(now_ms)) - Decimal(str(event_ms))
    if diff >= 0:
        return {"ageMs": float(diff), "status": "VALID"}
    if -diff <= MAX_FUTURE_JITTER_MS:
        return {"ageMs": 0.0, "status": "CLAMPED_JITTER"}
    return {"ageMs": "NaN", "status": "FUTURE_TIMESTAMP_ANOMALY"}


def build_clock_skew_vectors() -> dict[str, Any]:
    base_wall = 1_794_580_680_000
    rest_cases = [
        ("rest_zero_rtt", base_wall + 50, base_wall, base_wall),
        ("rest_typical_24ms", base_wall + 312, base_wall + 100, base_wall + 124),
        ("rest_negative_skew", base_wall - 420, base_wall + 50, base_wall + 90),
        ("rest_boundary_2500ms", base_wall + 1_300, base_wall, base_wall + 2_500),
        ("rest_reject_2501ms", base_wall + 1_300, base_wall, base_wall + 2_501),
        ("rest_reject_negative_rtt", base_wall + 100, base_wall + 500, base_wall + 499),
        ("rest_reject_non_positive", 0, base_wall, base_wall + 10),
        ("rest_reject_nan", "NaN", base_wall, base_wall + 10),
    ]
    rest_vectors = [
        {
            "id": name,
            "providerEventUtcMs": p,
            "localReqStartWallMs": s,
            "localRespEndWallMs": e,
            "expectedOffsetMs": oracle_rest_offset(p, s, e),
        }
        for name, p, s, e in rest_cases
    ]

    ws_latencies_21 = [120, 120, 125, 130, 145, 160, 185, 210, 240, 290, 340, 410, 500, 620, 740, 880, 1_020, 1_150, 1_280, 1_400, 1_500]
    ws_cases: list[tuple[str, list[Any], Any]] = [
        ("ws_single_sample", [-80.0], 120),
        (
            "ws_20_ticks_p95_plus_120",
            [-500.0, -210.0, -140.0] + [float(-130 + i * 2) for i in range(17)],
            120,
        ),
        (
            "ws_21_exact_idx19",
            [-600.0, -110.0] + [float(-100 + i) for i in range(19)],
            120,
        ),
        (
            "ws_windows_behind_521ms_heavy_tail",
            [
                {
                    "providerEventUtcMs": base_wall + i * 25 + 521,
                    "localRecvWallMs": base_wall + i * 25 + lat,
                }
                for i, lat in enumerate(ws_latencies_21)
            ],
            120,
        ),
        (
            "ws_custom_floor_85",
            [
                {"providerEventUtcMs": base_wall + i * 10, "localRecvWallMs": base_wall + i * 10 + 95}
                for i in range(21)
            ],
            85,
        ),
        ("ws_empty_nan", [], 120),
        ("ws_negative_floor_nan", [-50.0], -1),
    ]
    ws_vectors = [
        {
            "id": name,
            "samples": samples,
            "propagationFloorMs": floor_ms,
            "expectedOffsetMs": oracle_ws_anchor(samples, floor_ms),
        }
        for name, samples, floor_ms in ws_cases
    ]

    # Monotonic skewed clock simulation across 14 steps
    raw_steps: list[dict[str, Any]] = [
        {"id": "clk_00_init_no_samples", "hrtimeNs": 10_000_000_000, "rawWallMs": base_wall, "samples": []},
        {"id": "clk_01_slew_up_1", "hrtimeNs": 11_000_000_000, "rawWallMs": base_wall + 1_000, "samples": [35.0]},
        {"id": "clk_02_slew_up_2", "hrtimeNs": 12_000_000_000, "rawWallMs": base_wall + 2_000, "samples": [35.0]},
        {"id": "clk_03_slew_up_3", "hrtimeNs": 13_000_000_000, "rawWallMs": base_wall + 3_000, "samples": [35.0]},
        {"id": "clk_04_slew_up_settle", "hrtimeNs": 14_000_000_000, "rawWallMs": base_wall + 4_000, "samples": [35.0]},
        {"id": "clk_05_steady", "hrtimeNs": 15_000_000_000, "rawWallMs": base_wall + 5_000, "samples": [35.0]},
        # Windows NTP steps wall clock backward by -400 ms while true time moves +1000 ms
        {"id": "clk_06_windows_jump_back_400ms", "hrtimeNs": 16_000_000_000, "rawWallMs": base_wall + 5_600, "samples": []},
        # New samples measured against post-jump wall clock (+435 ms) push median up as window rolls past 15
        {"id": "clk_07_post_jump_samples_batch1", "hrtimeNs": 17_000_000_000, "rawWallMs": base_wall + 6_600, "samples": [435.0] * 5},
        {"id": "clk_08_post_jump_samples_batch2", "hrtimeNs": 18_000_000_000, "rawWallMs": base_wall + 7_600, "samples": [435.0] * 5},
        {"id": "clk_09_window_evicts_old_to_15", "hrtimeNs": 19_000_000_000, "rawWallMs": base_wall + 8_600, "samples": [435.0] * 3},
        {"id": "clk_10_slew_after_median_flip", "hrtimeNs": 20_000_000_000, "rawWallMs": base_wall + 9_600, "samples": [435.0]},
        # Huge backward wall-clock jump (-2000 ms) over tiny 5ms hrtime delta: strictly monotonic!
        {"id": "clk_11_tiny_dt_huge_back_jump", "hrtimeNs": 20_005_000_000, "rawWallMs": base_wall + 7_605, "samples": [435.0]},
        # Non-monotonic hrtime guard
        {"id": "clk_12_hrtime_guard", "hrtimeNs": 20_001_000_000, "rawWallMs": base_wall + 7_600, "samples": []},
        # Filter NaN sample cleanly and maintain window <= 15
        {"id": "clk_13_ignore_nan_sample", "hrtimeNs": 21_005_000_000, "rawWallMs": base_wall + 8_605, "samples": ["NaN", 435.0]},
    ]

    clock_vectors: list[dict[str, Any]] = []
    window: list[Decimal] = []
    prev_now: Decimal | None = None
    prev_hr: int | None = None

    for step in raw_steps:
        hr = int(step["hrtimeNs"])
        wall = Decimal(str(step["rawWallMs"]))
        for smp in step["samples"]:
            if isinstance(smp, (int, float)) and math.isfinite(float(smp)):
                window.append(Decimal(str(smp)))
        if len(window) > MAX_CLOCK_SAMPLES:
            window = window[-MAX_CLOCK_SAMPLES:]
        med = oracle_median(window)
        if prev_now is None or prev_hr is None:
            init_off = med if med is not None else Decimal(0)
            next_now = wall + init_off
            next_hr = hr
        else:
            delta_ns = max(0, hr - prev_hr)
            next_hr = max(prev_hr, hr)
            dt_ms = Decimal(delta_ns) / Decimal(1_000_000)
            base_adv = prev_now + dt_ms
            if med is not None:
                desired = wall + med
                max_slew = MAX_SLEW_MS_PER_SEC * (dt_ms / Decimal(1_000))
                err = desired - base_adv
                slew = max(-max_slew, min(max_slew, err))
                next_now = max(prev_now, base_adv + slew)
            else:
                next_now = max(prev_now, base_adv)
        assert prev_now is None or next_now >= prev_now
        prev_now = next_now
        prev_hr = next_hr
        clock_vectors.append(
            {
                "id": step["id"],
                "hrtimeNs": str(hr),
                "rawWallMs": float(wall),
                "candidateSamples": step["samples"],
                "expected": {
                    "nowUtcMs": float(next_now),
                    "targetOffsetMs": encode_num(med) if med is not None else "NaN",
                    "appliedOffsetMs": float(next_now - wall),
                    "windowSize": len(window),
                },
            }
        )

    age_cases = [
        ("age_positive", base_wall + 125.5, base_wall),
        ("age_exact_zero", base_wall, base_wall),
        ("age_future_1ms_clamp", base_wall, base_wall + 1),
        ("age_future_250ms_boundary_clamp", base_wall, base_wall + 250),
        ("age_future_251ms_anomaly", base_wall, base_wall + 251),
        ("age_future_10s_anomaly", base_wall, base_wall + 10_000),
        ("age_zero_event_invalid", base_wall, 0),
        ("age_nan_now_invalid", "NaN", base_wall),
    ]
    age_vectors = [
        {
            "id": name,
            "nowUtcMs": now_v,
            "eventUtcMs": ev_v,
            "expected": oracle_quote_age(now_v, ev_v),
        }
        for name, now_v, ev_v in age_cases
    ]

    return {
        "restAnchorVectors": rest_vectors,
        "wsAnchorVectors": ws_vectors,
        "monotonicClockSteps": clock_vectors,
        "quoteAgeVectors": age_vectors,
    }


def build_opra_vectors() -> dict[str, Any]:
    base_ms = 1_794_580_680_000
    sym = "O:SPY261120C00600000"

    ws_norm_cases = [
        ("ws_stock_zero_bid_rejected", None, {"ev": "Q", "sym": "SPY", "bp": 0, "ap": 500.1, "bs": 0, "as": 10, "t": base_ms}, False, "invalidPrice"),
        ("ws_stock_positive_accepted", "stocks", {"ev": "Q", "sym": "AAPL", "bp": 185.1, "ap": 185.2, "bs": 5, "as": 5, "t": base_ms}, True, None),
        ("ws_opra_zero_bid_accepted", None, {"ev": "Q", "sym": sym, "bp": 0, "ap": 0.05, "bs": 0, "as": 40, "t": base_ms}, True, None),
        ("ws_opra_zero_bid_pos_bs_rejected", None, {"ev": "Q", "sym": sym, "bp": 0, "ap": 0.05, "bs": 5, "as": 40, "t": base_ms}, False, "invalidPrice"),
        ("ws_opra_neg_bid_rejected", None, {"ev": "Q", "sym": sym, "bp": -0.01, "ap": 0.05, "bs": 0, "as": 40, "t": base_ms}, False, "invalidPrice"),
        ("ws_opra_zero_ask_rejected", None, {"ev": "Q", "sym": sym, "bp": 0.05, "ap": 0, "bs": 5, "as": 0, "t": base_ms}, False, "invalidPrice"),
        ("ws_opra_neg_size_rejected", None, {"ev": "Q", "sym": sym, "bp": 0.05, "ap": 0.1, "bs": -1, "as": 5, "t": base_ms}, False, "invalidVolume"),
        ("ws_options_cluster_zero_bid_accepted", "options", {"ev": "Q", "sym": "SPY261120C00600000", "bp": 0, "ap": 0.1, "bs": 0, "as": 10, "t": base_ms}, True, None),
    ]
    ws_normalization_vectors = [
        {
            "id": cid,
            "cluster": cluster,
            "raw": raw,
            "expectedAccepted": ok,
            "expectedDiscardCause": cause,
        }
        for cid, cluster, raw, ok, cause in ws_norm_cases
    ]

    # 16 sequential OPRA state transitions with independent Decimal tracking
    def q_ev(ms_off: int, bp: float, ap: float, bs: int, az: int, seq: int | None = None) -> dict[str, Any]:
        ev: dict[str, Any] = {"ev": "Q", "sym": sym, "t": base_ms + ms_off, "bp": bp, "ap": ap, "bs": bs, "as": az}
        if seq is not None:
            ev["q"] = seq
        return ev

    def t_ev(ms_off: int, p: float, s: int, seq: int | None = None, tid: str | None = None) -> dict[str, Any]:
        ev: dict[str, Any] = {"ev": "T", "sym": sym, "t": base_ms + ms_off, "p": p, "s": s}
        if seq is not None:
            ev["q"] = seq
        if tid is not None:
            ev["i"] = tid
        return ev

    raw_transitions: list[tuple[str, dict[str, Any], str | None]] = [
        ("opra_01_valid_two_sided", q_ev(0, 0.20, 0.25, 10, 15, 100), None),
        ("opra_02_trade_print_1", t_ev(1_000, 0.22, 5, 101, "TR-1"), None),
        ("opra_03_drop_to_one_sided_zero_bid", q_ev(2_000, 0, 0.05, 0, 80, 102), None),
        ("opra_04_reject_stale_seq_on_zero_bid", q_ev(2_000, 0.05, 0.10, 3, 10, 101), "STALE_QUOTE_SEQ"),
        ("opra_05_reject_stale_ts", q_ev(1_500, 0.05, 0.10, 3, 10, 103), "STALE_QUOTE"),
        ("opra_06_reject_dup_zero_bid", q_ev(2_000, 0, 0.05, 0, 80, 102), "DUPLICATE_QUOTE"),
        ("opra_07_tighten_ask_zero_bid", q_ev(3_000, 0, 0.03, 0, 120, 104), None),
        ("opra_08_crossed_book_preserves_zero_bid", q_ev(4_000, 0.15, 0.10, 5, 5, 105), "CROSSED_BOOK"),
        ("opra_09_recover_two_sided", q_ev(5_000, 0.05, 0.10, 12, 18, 106), None),
        ("opra_10_locked_quote", q_ev(6_000, 0.10, 0.10, 20, 30, 107), None),
        ("opra_11_crossed_preserves_locked", q_ev(7_000, 0.12, 0.10, 5, 5, 108), "CROSSED_BOOK"),
        ("opra_12_trade_print_2", t_ev(8_000, 0.10, 4, 109, "TR-2"), None),
        ("opra_13_invalid_zero_bid_pos_bs", q_ev(9_000, 0, 0.10, 1, 10, 110), "INVALID_QUOTE"),
        ("opra_14_invalid_neg_bid", q_ev(9_000, -0.01, 0.10, 0, 10, 111), "INVALID_QUOTE"),
        ("opra_15_invalid_zero_ask", q_ev(9_000, 0, 0, 0, 10, 112), "INVALID_QUOTE"),
        ("opra_16_reopen_two_sided", q_ev(10_000, 0.11, 0.15, 8, 14, 113), None),
    ]

    snap: dict[str, Any] = {
        "bid": None,
        "ask": None,
        "mid": None,
        "bidSize": None,
        "askSize": None,
        "quoteTimestampMs": None,
        "quoteSeq": None,
        "quoteQuality": "NO_QUOTE",
        "last": None,
        "tradeTimestampMs": None,
        "tradeVolume": 0,
        "tradeCount": 0,
    }
    opra_vectors: list[dict[str, Any]] = []

    for tid, ev, reason in raw_transitions:
        if reason is None:
            if ev["ev"] == "Q":
                bp = Decimal(str(ev["bp"]))
                ap = Decimal(str(ev["ap"]))
                if bp == 0:
                    qq = "ONE_SIDED_ZERO_BID"
                    mid = None
                elif bp == ap:
                    qq = "LOCKED_QUOTE"
                    mid = float(bp)
                else:
                    qq = "VALID_TWO_SIDED"
                    mid = float((bp + ap) / Decimal(2))
                snap = {
                    **snap,
                    "bid": float(bp),
                    "ask": float(ap),
                    "mid": mid,
                    "bidSize": ev["bs"],
                    "askSize": ev["as"],
                    "quoteTimestampMs": ev["t"],
                    "quoteSeq": ev.get("q"),
                    "quoteQuality": qq,
                }
            else:
                snap = {
                    **snap,
                    "last": float(ev["p"]),
                    "tradeTimestampMs": ev["t"],
                    "tradeVolume": snap["tradeVolume"] + ev["s"],
                    "tradeCount": snap["tradeCount"] + 1,
                }
        opra_vectors.append(
            {
                "id": tid,
                "event": ev,
                "expectedReason": reason,
                "expectedSnapshot": dict(snap),
            }
        )

    return {
        "wsNormalizationVectors": ws_normalization_vectors,
        "opraStateTransitionVectors": opra_vectors,
    }


def build_subscription_planner_scenarios() -> list[dict[str, Any]]:
    """Independent reference implementation of 2-level OPRA subscription planner."""
    pinned: dict[str, set[str]] = {}
    ui_lru: list[str] = []
    scenarios: list[dict[str, Any]] = []

    def pin(sid: str, owner: str, contracts: list[str]) -> None:
        new_pins = [c for c in dict.fromkeys(contracts) if c not in pinned]
        if len(pinned) + len(new_pins) > OPRA_PINNED_HARD_CAP:
            scenarios.append(
                {
                    "id": sid,
                    "op": "pin",
                    "ownerKey": owner,
                    "contracts": contracts,
                    "expected": {
                        "accepted": False,
                        "blocked": True,
                        "blockReason": "PINNED_HARD_CAP_EXCEEDED",
                        "softAlert": len(pinned) > OPRA_PINNED_SOFT_THRESHOLD,
                        "pinnedCount": len(pinned),
                        "uiLruCount": len(ui_lru),
                        "totalSubscribedCount": len(pinned) + len(ui_lru),
                        "toSubscribe": [],
                        "toUnsubscribe": [],
                    },
                }
            )
            return
        to_sub: list[str] = []
        ui_set = set(ui_lru)
        for c in dict.fromkeys(contracts):
            if c in pinned:
                pinned[c].add(owner)
            else:
                pinned[c] = {owner}
                if c in ui_set:
                    ui_lru.remove(c)
                    ui_set.remove(c)
                else:
                    to_sub.append(c)
        avail = max(0, OPRA_OPERATIONAL_BUDGET - len(pinned))
        to_unsub: list[str] = []
        if len(ui_lru) > avail:
            excess = len(ui_lru) - avail
            to_unsub = ui_lru[:excess]
            del ui_lru[:excess]
        scenarios.append(
            {
                "id": sid,
                "op": "pin",
                "ownerKey": owner,
                "contracts": contracts,
                "expected": {
                    "accepted": True,
                    "blocked": False,
                    "blockReason": None,
                    "softAlert": len(pinned) > OPRA_PINNED_SOFT_THRESHOLD,
                    "pinnedCount": len(pinned),
                    "uiLruCount": len(ui_lru),
                    "totalSubscribedCount": len(pinned) + len(ui_lru),
                    "toSubscribe": to_sub,
                    "toUnsubscribe": to_unsub,
                },
            }
        )

    def unpin(sid: str, owner: str, contracts: list[str] | None = None) -> None:
        filt = set(contracts) if contracts is not None else None
        demoted: list[str] = []
        for c in list(pinned.keys()):
            if filt is not None and c not in filt:
                continue
            if owner in pinned[c]:
                pinned[c].remove(owner)
                if not pinned[c]:
                    del pinned[c]
                    demoted.append(c)
        for c in demoted:
            if c not in ui_lru:
                ui_lru.append(c)
        avail = max(0, OPRA_OPERATIONAL_BUDGET - len(pinned))
        to_unsub: list[str] = []
        if len(ui_lru) > avail:
            excess = len(ui_lru) - avail
            to_unsub = ui_lru[:excess]
            del ui_lru[:excess]
        scenarios.append(
            {
                "id": sid,
                "op": "unpin",
                "ownerKey": owner,
                "contracts": contracts,
                "expected": {
                    "accepted": True,
                    "blocked": False,
                    "blockReason": None,
                    "softAlert": len(pinned) > OPRA_PINNED_SOFT_THRESHOLD,
                    "pinnedCount": len(pinned),
                    "uiLruCount": len(ui_lru),
                    "totalSubscribedCount": len(pinned) + len(ui_lru),
                    "toSubscribe": [],
                    "toUnsubscribe": to_unsub,
                },
            }
        )

    def ui_load(sid: str, requested: list[str]) -> None:
        uniq = list(dict.fromkeys(requested))
        req_set = set(uniq)
        ui_set = set(ui_lru)
        kept = [c for c in ui_lru if c not in req_set]
        refreshed = [c for c in uniq if c in ui_set]
        reordered = kept + refreshed
        candidates = [c for c in uniq if c not in pinned and c not in ui_set]
        avail = max(0, OPRA_OPERATIONAL_BUDGET - len(pinned))
        needed = len(reordered) + len(candidates) - avail
        to_unsub: list[str] = []
        if needed > 0:
            surviving: list[str] = []
            for c in reordered:
                if len(to_unsub) < needed and c not in req_set:
                    to_unsub.append(c)
                else:
                    surviving.append(c)
            if len(surviving) > avail:
                extra = len(surviving) - avail
                to_unsub.extend(surviving[:extra])
                surviving = surviving[extra:]
            reordered = surviving
            rem = max(0, avail - len(reordered))
            candidates = candidates[:rem]
        ui_lru[:] = reordered + candidates
        # Verify zero pinned contracts were evicted
        assert not (set(to_unsub) & set(pinned.keys()))
        assert len(pinned) + len(ui_lru) <= OPRA_OPERATIONAL_BUDGET <= OPRA_HARD_CAP
        scenarios.append(
            {
                "id": sid,
                "op": "ui",
                "requested": requested,
                "expected": {
                    "softAlert": len(pinned) > OPRA_PINNED_SOFT_THRESHOLD,
                    "pinnedCount": len(pinned),
                    "uiLruCount": len(ui_lru),
                    "totalSubscribedCount": len(pinned) + len(ui_lru),
                    "availableUiSlots": avail,
                    "toSubscribeCount": len(candidates),
                    "toUnsubscribeCount": len(to_unsub),
                    "toSubscribe": candidates,
                    "toUnsubscribe": to_unsub,
                },
            }
        )

    pos1_contracts = [f"O:SPY261218C{500 + i:05d}000" for i in range(60)]
    ord1_contracts = pos1_contracts[:20] + [f"O:SPY261218P{500 + i:05d}000" for i in range(60)]
    ui_1500 = [f"O:QQQ261218C{400 + i:05d}000" for i in range(1_500)]
    ui_200 = [f"O:QQQ261218P{400 + i:05d}000" for i in range(200)]

    ui_load("plan_01_empty_init", [])
    pin("plan_02_pin_pos1_60", "POS:ic-1", pos1_contracts)
    pin("plan_03_pin_ord1_overlap20_plus60", "ORD:ord-77", ord1_contracts)
    ui_load("plan_04_load_1500_ui_under_120_pinned", ui_1500)
    ui_load(
        "plan_04b_full_840_ui_plus_160_new_no_evict",
        ui_1500[:840] + [f"O:IWM261218P{200 + i:05d}000" for i in range(160)],
    )
    ui_load("plan_05_load_200_more_ui_evicts_oldest_ui_only", ui_200)
    unpin("plan_06_partial_unpin_ord1_first30", "ORD:ord-77", ord1_contracts[:30])
    unpin("plan_07_total_unpin_ord1", "ORD:ord-77", None)
    ui_load("plan_08_lru_touch_ui0200_and_add_1", [ui_1500[200], "O:IWM261218C00220000"])
    rule_90 = [f"O:NVDA261218C{100 + i:05d}000" for i in range(90)]
    pin("plan_09_pin_rule_90_total_150", "RULE:roll-1", rule_90)
    walk_51 = [f"O:AAPL261218C{150 + i:05d}000" for i in range(51)]
    pin("plan_10_pin_walk_51_soft_alert_201", "WALK:lim-9", walk_51)
    ui_load("plan_11_800_ui_evicts_unpinned_never_201_pinned", [f"O:MSFT261218C{300 + i:05d}000" for i in range(800)])
    scale_749 = [f"O:TLT261218C{80 + i:05d}000" for i in range(749)]
    pin("plan_12_pin_up_to_950_exact", "POS:scale-749", scale_749)
    pin("plan_13_hard_block_951", "ORD:overflow", ["O:GLD261218C00250000"])
    pin("plan_14_shared_owner_allowed_at_950", "WALK:shared-ok", [pos1_contracts[0]])
    unpin("plan_15_unpin_scale_749", "POS:scale-749", None)
    unpin("plan_16_unpin_all_remaining_1", "POS:ic-1", None)
    unpin("plan_17_unpin_all_remaining_2", "RULE:roll-1", None)
    unpin("plan_18_unpin_all_remaining_3", "WALK:lim-9", None)
    unpin("plan_19_unpin_all_remaining_4", "WALK:shared-ok", None)
    ui_load("plan_20_evict_formerly_pinned_after_unpin", [f"O:DIA261218C{350 + i:05d}000" for i in range(960)])

    shared_pair = ["O:SPY261218C00550000", "O:SPY261218P00550000"]
    pin("plan_21_shared_100pct_pin_pos", "POS:shared-1", shared_pair)
    pin("plan_22_shared_100pct_pin_ord", "ORD:shared-2", shared_pair)
    unpin("plan_23_shared_100pct_unpin_ord_no_demote", "ORD:shared-2", None)
    unpin("plan_24_shared_100pct_unpin_pos_demotes", "POS:shared-1", None)
    ui_load("plan_25_evict_shared_after_full_unpin", [f"O:XLF261218C{40 + i:05d}000" for i in range(960)])

    return scenarios


def main() -> None:
    payload = {
        "meta": {
            "piece": "EXEC-V2-P0",
            "generator": "tools/gen_exec_v2_p0_reference.py",
            "tolerance": 1e-9,
            "nanEncoding": "NaN",
            "nullEncoding": None,
        },
        "clockSkew": build_clock_skew_vectors(),
        "opraTransitions": build_opra_vectors(),
        "subscriptionPlanner": build_subscription_planner_scenarios(),
    }
    text = json.dumps(payload, indent=2, sort_keys=True, allow_nan=False) + "\n"
    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_text(text, encoding="utf-8", newline="\n")
    digest = hashlib.sha256(FIXTURE_PATH.read_bytes()).hexdigest()
    print(f"Wrote {FIXTURE_PATH.relative_to(ROOT)} sha256={digest}")


if __name__ == "__main__":
    main()
