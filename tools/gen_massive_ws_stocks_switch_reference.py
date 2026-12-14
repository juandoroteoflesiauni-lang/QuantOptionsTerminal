#!/usr/bin/env python3
"""
Independent standard-library oracle for Pieza WS-MASSIVE-STOCKS-1.

Computes expected US equity session classifications, scalar return/mid metrics,
NaN guards for invalid or millisecond-contaminated inputs, and deterministic
regular/extended quote precedence across MASSIVE_WS, TRADIER_WS,
FMP_ENTERPRISE_REST, and MASSIVE_BATCH without sharing TypeScript logic.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

REPO_ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PATH = REPO_ROOT / "fixtures" / "massive_ws_stocks_switch_reference.json"
NY_TZ = ZoneInfo("America/New_York")
MAX_TIME_SECONDS = 100_000_000_000

SOURCE_RANKS: dict[str, int] = {
    "MASSIVE_WS": 4,
    "MASSIVE_WS_QUOTE": 4,
    "TRADIER_WS": 3,
    "FMP_ENTERPRISE_REST": 2,
    "MASSIVE_BATCH": 1,
    "MASSIVE_PANEL": 0,
}

CANONICAL_SOURCES: dict[str, str] = {
    "MASSIVE_WS": "MASSIVE_WS",
    "MASSIVE_WS_QUOTE": "MASSIVE_WS",
    "TRADIER_WS": "TRADIER_WS",
    "FMP_ENTERPRISE_REST": "FMP_ENTERPRISE_REST",
    "MASSIVE_BATCH": "MASSIVE_BATCH",
}


def et_to_utc_sec(date_time_str: str) -> int:
    dt = datetime.strptime(date_time_str, "%Y-%m-%d %H:%M:%S").replace(tzinfo=NY_TZ)
    return int(dt.timestamp())


def classify_us_session(utc_sec: int) -> str:
    dt_ny = datetime.fromtimestamp(utc_sec, tz=NY_TZ)
    if dt_ny.isoweekday() > 5:
        return "CLOSED"
    minutes = dt_ny.hour * 60 + dt_ny.minute
    if 240 <= minutes < 570:
        return "PRE_MARKET"
    if 570 <= minutes < 960:
        return "RTH"
    if 960 <= minutes < 1200:
        return "AFTER_HOURS"
    return "CLOSED"


def is_valid_utc_sec(val: Any) -> bool:
    if isinstance(val, bool) or not isinstance(val, int):
        return False
    return 0 < val <= MAX_TIME_SECONDS


def is_finite_pos(val: Any) -> bool:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return False
    return math.isfinite(val) and float(val) > 0.0


def decode_scalar(val: Any) -> float:
    if val == "NaN":
        return float("nan")
    if val == "Infinity":
        return float("inf")
    if val == "-Infinity":
        return float("-inf")
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val)
    return float("nan")


def encode_scalar_or_nan(val: float) -> float | str:
    if not math.isfinite(val):
        return "NaN"
    return float(val)


def oracle_extended_change_pct(
    price: float,
    regular_close: float,
    previous_close: float,
    phase: str,
) -> float:
    if not (math.isfinite(price) and price > 0.0):
        return float("nan")
    if phase == "RTH":
        return float("nan")
    has_reg = math.isfinite(regular_close) and regular_close > 0.0
    has_prev = math.isfinite(previous_close) and previous_close > 0.0
    if phase == "PRE_MARKET":
        ref = previous_close if has_prev else (regular_close if has_reg else float("nan"))
    else:
        ref = regular_close if has_reg else (previous_close if has_prev else float("nan"))
    if not (math.isfinite(ref) and ref > 0.0):
        return float("nan")
    return ((price - ref) / ref) * 100.0


def oracle_regular_change_pct(price: float, previous_close: float) -> float:
    if not (math.isfinite(price) and price > 0.0):
        return float("nan")
    if not (math.isfinite(previous_close) and previous_close > 0.0):
        return float("nan")
    return ((price - previous_close) / previous_close) * 100.0


def oracle_quote_mid(bid: float, ask: float) -> float:
    if not (math.isfinite(bid) and math.isfinite(ask)):
        return float("nan")
    if bid <= 0.0 or ask < bid:
        return float("nan")
    return 0.5 * (bid + ask)


def oracle_validate_ts(val: Any) -> int | str:
    if isinstance(val, str):
        return "NaN"
    if isinstance(val, bool):
        return "NaN"
    if isinstance(val, int) and 0 < val <= MAX_TIME_SECONDS:
        return val
    return "NaN"


def _candidate_rank_key(cand: dict[str, Any]) -> tuple[int, int, int, int]:
    ts = cand["asOfUtcSec"]
    has_ts = 1 if ts is not None else 0
    ts_val = ts if ts is not None else -1
    src_rank = SOURCE_RANKS.get(str(cand["source"]), 0)
    # Earlier array index breaks identical source+timestamp ties deterministically.
    order_tie = -int(cand["_idx"])
    return (has_ts, ts_val, src_rank, order_tie)


def _filter_valid_candidates(raw_list: list[dict[str, Any]]) -> list[dict[str, Any]]:
    valid: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_list):
        if not is_finite_pos(item.get("price")):
            continue
        ts = item.get("asOfUtcSec")
        if ts is not None and not is_valid_utc_sec(ts):
            continue
        copy = {**item, "_idx": idx}
        valid.append(copy)
    return valid


def _resolve_bucket(raw_list: list[dict[str, Any]]) -> dict[str, Any] | None:
    candidates = _filter_valid_candidates(raw_list)
    if not candidates:
        return None
    ranked = sorted(candidates, key=_candidate_rank_key, reverse=True)
    winner = ranked[0]
    peers = ranked[1:]

    def first_valid_pos(field: str) -> float | None:
        w = winner.get(field)
        if is_finite_pos(w):
            return float(w)
        for p in peers:
            pv = p.get(field)
            if is_finite_pos(pv):
                return float(pv)
        return None

    def first_valid_nonneg(field: str) -> float | None:
        w = winner.get(field)
        if isinstance(w, (int, float)) and not isinstance(w, bool) and math.isfinite(w) and w >= 0.0:
            return float(w)
        for p in peers:
            pv = p.get(field)
            if isinstance(pv, (int, float)) and not isinstance(pv, bool) and math.isfinite(pv) and pv >= 0.0:
                return float(pv)
        return None

    def first_str(field: str) -> str | None:
        w = winner.get(field)
        if isinstance(w, str) and w.strip() != "":
            return w
        for p in peers:
            pv = p.get(field)
            if isinstance(pv, str) and pv.strip() != "":
                return pv
        return None

    prev_close = first_valid_pos("previousClose")
    reg_close = first_valid_pos("regularClose")
    lows = [float(c["dayLow"]) for c in ranked if is_finite_pos(c.get("dayLow"))]
    highs = [float(c["dayHigh"]) for c in ranked if is_finite_pos(c.get("dayHigh"))]
    day_low = min(lows) if lows else None
    day_high = max(highs) if highs else None

    price = float(winner["price"])
    reg_chg = oracle_regular_change_pct(price, prev_close if prev_close is not None else float("nan"))
    if math.isfinite(reg_chg):
        change_pct: float | None = reg_chg
    elif isinstance(winner.get("changePct"), (int, float)) and not isinstance(winner.get("changePct"), bool) and math.isfinite(winner["changePct"]):
        change_pct = float(winner["changePct"])
    else:
        change_pct = None

    canon_src = CANONICAL_SOURCES.get(str(winner["source"]), str(winner["source"]))
    bid_val = winner.get("bid")
    ask_val = winner.get("ask")
    has_nbbo = is_finite_pos(bid_val) and is_finite_pos(ask_val) and float(ask_val) >= float(bid_val)

    return {
        "symbol": str(winner["symbol"]).upper(),
        "price": price,
        "previousClose": prev_close,
        "changePct": change_pct,
        "dayLow": day_low,
        "dayHigh": day_high,
        "volume": first_valid_nonneg("volume"),
        "turnover": first_valid_nonneg("turnover"),
        "asOfUtcSec": winner["asOfUtcSec"],
        "source": canon_src,
        "exchange": first_str("exchange"),
        "regularClose": reg_close,
        "bid": float(bid_val) if has_nbbo else None,
        "ask": float(ask_val) if has_nbbo else None,
    }


def oracle_resolve_quote_precedence(
    regular_candidates: list[dict[str, Any]],
    extended_candidates: list[dict[str, Any]],
    session_phase: str,
) -> dict[str, Any] | None:
    regular = _resolve_bucket(regular_candidates)
    extended = _resolve_bucket(extended_candidates)
    if regular is None and extended is None:
        return None

    previous_close = (
        regular["previousClose"]
        if regular is not None and regular["previousClose"] is not None
        else (extended["previousClose"] if extended is not None else None)
    )

    if session_phase == "PRE_MARKET":
        regular_close = (
            regular["previousClose"]
            if regular is not None and regular["previousClose"] is not None
            else (
                regular["regularClose"]
                if regular is not None and regular["regularClose"] is not None
                else (
                    regular["price"]
                    if regular is not None
                    else (extended["regularClose"] if extended is not None else None)
                )
            )
        )
    elif session_phase == "RTH":
        regular_close = (
            regular["regularClose"]
            if regular is not None and regular["regularClose"] is not None
            else previous_close
        )
    else:
        regular_close = (
            regular["regularClose"]
            if regular is not None and regular["regularClose"] is not None
            else (
                regular["price"]
                if regular is not None
                else (extended["regularClose"] if extended is not None else previous_close)
            )
        )

    is_ext = session_phase in ("PRE_MARKET", "AFTER_HOURS")
    if is_ext and extended is not None and is_finite_pos(extended["price"]):
        ext_pct_num = oracle_extended_change_pct(
            extended["price"],
            regular_close if regular_close is not None else float("nan"),
            previous_close if previous_close is not None else float("nan"),
            session_phase,
        )
        ext_pct: float | None = ext_pct_num if math.isfinite(ext_pct_num) else extended["changePct"]
        merged_chg = (
            (ext_pct if ext_pct is not None else (regular["changePct"] if regular is not None else None))
            if session_phase == "PRE_MARKET"
            else ((regular["changePct"] if regular is not None else None) if (regular is not None and regular["changePct"] is not None) else ext_pct)
        )
        return {
            "symbol": extended["symbol"],
            "price": extended["price"],
            "previousClose": previous_close,
            "changePct": merged_chg,
            "dayLow": regular["dayLow"] if regular is not None and regular["dayLow"] is not None else extended["dayLow"],
            "dayHigh": regular["dayHigh"] if regular is not None and regular["dayHigh"] is not None else extended["dayHigh"],
            "volume": extended["volume"] if extended["volume"] is not None else (regular["volume"] if regular is not None else None),
            "turnover": regular["turnover"] if regular is not None and regular["turnover"] is not None else extended["turnover"],
            "asOfUtcSec": extended["asOfUtcSec"] if extended["asOfUtcSec"] is not None else (regular["asOfUtcSec"] if regular is not None else None),
            "source": extended["source"],
            "exchange": regular["exchange"] if regular is not None and regular["exchange"] is not None else extended["exchange"],
            "regularClose": regular_close,
            "extendedPrice": extended["price"],
            "extendedChangePct": ext_pct,
            "sessionPhase": session_phase,
            "bid": extended["bid"] if extended["bid"] is not None else (regular["bid"] if regular is not None else None),
            "ask": extended["ask"] if extended["ask"] is not None else (regular["ask"] if regular is not None else None),
        }

    base = regular if regular is not None else extended
    assert base is not None
    if session_phase == "CLOSED":
        ext_price = extended["price"] if extended is not None and is_finite_pos(extended["price"]) else None
        ext_pct_num = (
            oracle_extended_change_pct(
                ext_price,
                regular_close if regular_close is not None else float("nan"),
                previous_close if previous_close is not None else float("nan"),
                "CLOSED",
            )
            if ext_price is not None
            else float("nan")
        )
        ext_pct_closed = ext_pct_num if math.isfinite(ext_pct_num) else (extended["changePct"] if extended is not None else None)
        return {
            **base,
            "previousClose": previous_close,
            "regularClose": regular_close,
            "extendedPrice": ext_price,
            "extendedChangePct": ext_pct_closed if ext_price is not None else None,
            "sessionPhase": "CLOSED",
        }

    return {
        **base,
        "previousClose": previous_close,
        "regularClose": regular_close,
        "extendedPrice": None,
        "extendedChangePct": None,
        "sessionPhase": "RTH",
    }


def build_reference() -> dict[str, Any]:
    rth_sec = et_to_utc_sec("2026-01-14 10:30:00")
    pre_sec = et_to_utc_sec("2026-07-15 08:30:00")
    ah_sec = et_to_utc_sec("2026-07-15 18:30:00")
    closed_sec = et_to_utc_sec("2026-07-15 21:00:00")

    session_cases = [
        {"label": "PRE_MARKET_EST", "utcSec": et_to_utc_sec("2026-01-14 08:15:00"), "expected": classify_us_session(et_to_utc_sec("2026-01-14 08:15:00"))},
        {"label": "RTH_EST", "utcSec": rth_sec, "expected": classify_us_session(rth_sec)},
        {"label": "AFTER_HOURS_EDT", "utcSec": ah_sec, "expected": classify_us_session(ah_sec)},
        {"label": "PRE_MARKET_EDT", "utcSec": pre_sec, "expected": classify_us_session(pre_sec)},
        {"label": "CLOSED_EDT", "utcSec": closed_sec, "expected": classify_us_session(closed_sec)},
        {"label": "CLOSED_WEEKEND", "utcSec": et_to_utc_sec("2026-01-17 12:00:00"), "expected": classify_us_session(et_to_utc_sec("2026-01-17 12:00:00"))},
    ]

    ext_pct_raw = [
        {"price": 355.4, "regularClose": 349.21, "previousClose": 352.45, "sessionPhase": "AFTER_HOURS"},
        {"price": 214.2, "regularClose": 210.0, "previousClose": 210.0, "sessionPhase": "PRE_MARKET"},
        {"price": 355.4, "regularClose": 349.21, "previousClose": 352.45, "sessionPhase": "CLOSED"},
        {"price": 350.0, "regularClose": 349.21, "previousClose": 352.45, "sessionPhase": "RTH"},
        {"price": "NaN", "regularClose": 349.21, "previousClose": 352.45, "sessionPhase": "AFTER_HOURS"},
        {"price": 355.4, "regularClose": 0.0, "previousClose": 0.0, "sessionPhase": "AFTER_HOURS"},
        {"price": -10.0, "regularClose": 349.21, "previousClose": 352.45, "sessionPhase": "PRE_MARKET"},
    ]
    extended_change_cases = [
        {
            **case,
            "expected": encode_scalar_or_nan(
                oracle_extended_change_pct(
                    decode_scalar(case["price"]),
                    decode_scalar(case["regularClose"]),
                    decode_scalar(case["previousClose"]),
                    str(case["sessionPhase"]),
                )
            ),
        }
        for case in ext_pct_raw
    ]

    mid_raw = [
        {"bid": 182.40, "ask": 182.46},
        {"bid": 100.0, "ask": 100.0},
        {"bid": 182.50, "ask": 182.40},
        {"bid": 0.0, "ask": 182.46},
        {"bid": "NaN", "ask": 182.46},
    ]
    quote_mid_cases = [
        {
            **case,
            "expected": encode_scalar_or_nan(
                oracle_quote_mid(decode_scalar(case["bid"]), decode_scalar(case["ask"]))
            ),
        }
        for case in mid_raw
    ]

    ts_raw = [rth_sec, rth_sec * 1000, 1770000000.5, 0, -50, "NaN"]
    timestamp_cases = [
        {"input": val, "expected": oracle_validate_ts(val)}
        for val in ts_raw
    ]

    precedence_specs = [
        {
            "id": "rth_fresher_massive_ws_beats_fmp",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "AAPL", "price": 184.90, "previousClose": 182.00, "dayLow": 181.50, "dayHigh": 185.10, "volume": 12000000, "asOfUtcSec": rth_sec + 2, "source": "FMP_ENTERPRISE_REST", "exchange": "NASDAQ"},
                {"symbol": "AAPL", "price": 185.40, "previousClose": None, "dayLow": None, "dayHigh": 185.40, "volume": None, "asOfUtcSec": rth_sec + 10, "source": "MASSIVE_WS", "bid": 185.39, "ask": 185.41},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "rth_fresher_fmp_beats_older_massive_ws",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "AAPL", "price": 184.90, "previousClose": 182.00, "asOfUtcSec": rth_sec + 2, "source": "MASSIVE_WS"},
                {"symbol": "AAPL", "price": 186.10, "previousClose": 182.00, "asOfUtcSec": rth_sec + 12, "source": "FMP_ENTERPRISE_REST", "exchange": "NASDAQ"},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "rth_tie_breaker_massive_over_tradier_fmp_batch",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "NVDA", "price": 129.80, "previousClose": 128.00, "asOfUtcSec": rth_sec + 5, "source": "MASSIVE_BATCH"},
                {"symbol": "NVDA", "price": 129.90, "previousClose": 128.00, "asOfUtcSec": rth_sec + 5, "source": "FMP_ENTERPRISE_REST"},
                {"symbol": "NVDA", "price": 129.95, "previousClose": 128.00, "asOfUtcSec": rth_sec + 5, "source": "TRADIER_WS"},
                {"symbol": "NVDA", "price": 130.00, "previousClose": 128.00, "asOfUtcSec": rth_sec + 5, "source": "MASSIVE_WS"},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "rth_tie_breaker_tradier_over_fmp_batch",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "MSFT", "price": 410.10, "previousClose": 408.00, "asOfUtcSec": rth_sec + 5, "source": "FMP_ENTERPRISE_REST"},
                {"symbol": "MSFT", "price": 410.25, "previousClose": 408.00, "asOfUtcSec": rth_sec + 5, "source": "TRADIER_WS"},
                {"symbol": "MSFT", "price": 409.90, "previousClose": 408.00, "asOfUtcSec": rth_sec + 5, "source": "MASSIVE_BATCH"},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "rth_ms_timestamp_rejected_never_beats_seconds",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "SPY", "price": 599.10, "previousClose": 595.00, "asOfUtcSec": (rth_sec + 1) * 1000, "source": "FMP_ENTERPRISE_REST"},
                {"symbol": "SPY", "price": 601.20, "previousClose": 595.00, "asOfUtcSec": rth_sec + 5, "source": "MASSIVE_WS"},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "rth_missing_fields_stay_null_no_zero_substitution",
            "sessionPhase": "RTH",
            "regularCandidates": [
                {"symbol": "TSLA", "price": 250.00, "previousClose": None, "dayLow": None, "dayHigh": None, "volume": None, "turnover": None, "asOfUtcSec": rth_sec + 1, "source": "MASSIVE_WS"},
            ],
            "extendedCandidates": [],
        },
        {
            "id": "pre_market_massive_ws_isolated_from_regular",
            "sessionPhase": "PRE_MARKET",
            "regularCandidates": [
                {"symbol": "AAPL", "price": 210.00, "previousClose": 210.00, "asOfUtcSec": pre_sec - 36000, "source": "FMP_ENTERPRISE_REST", "exchange": "NASDAQ"},
            ],
            "extendedCandidates": [
                {"symbol": "AAPL", "price": 213.80, "asOfUtcSec": pre_sec + 5, "source": "TRADIER_WS"},
                {"symbol": "AAPL", "price": 214.20, "asOfUtcSec": pre_sec + 15, "source": "MASSIVE_WS", "bid": 214.15, "ask": 214.25},
            ],
        },
        {
            "id": "after_hours_frozen_fmp_batch_timestamp_cannot_override_massive_ws_ah",
            "sessionPhase": "AFTER_HOURS",
            "regularCandidates": [
                {"symbol": "AAPL", "price": 349.00, "previousClose": 352.45, "asOfUtcSec": ah_sec - 10, "source": "MASSIVE_BATCH"},
                {"symbol": "AAPL", "price": 349.21, "previousClose": 352.45, "dayLow": 346.47, "dayHigh": 355.28, "volume": 40000000, "asOfUtcSec": ah_sec + 120, "source": "FMP_ENTERPRISE_REST", "exchange": "NASDAQ"},
            ],
            "extendedCandidates": [
                {"symbol": "AAPL", "price": 354.90, "asOfUtcSec": ah_sec + 10, "source": "FMP_ENTERPRISE_REST"},
                {"symbol": "AAPL", "price": 355.40, "asOfUtcSec": ah_sec + 30, "source": "MASSIVE_WS", "bid": 355.35, "ask": 355.45},
            ],
        },
        {
            "id": "closed_preserves_rth_regular_close_and_ah_extended",
            "sessionPhase": "CLOSED",
            "regularCandidates": [
                {"symbol": "AAPL", "price": 349.21, "previousClose": 352.45, "asOfUtcSec": closed_sec - 18000, "source": "FMP_ENTERPRISE_REST"},
            ],
            "extendedCandidates": [
                {"symbol": "AAPL", "price": 355.40, "asOfUtcSec": closed_sec - 3600, "source": "MASSIVE_WS"},
            ],
        },
    ]

    precedence_cases = [
        {
            **spec,
            "expected": oracle_resolve_quote_precedence(
                spec["regularCandidates"],
                spec["extendedCandidates"],
                spec["sessionPhase"],
            ),
        }
        for spec in precedence_specs
    ]

    return {
        "version": 1,
        "piece": "WS-MASSIVE-STOCKS-1",
        "sourcePriorityOrder": ["MASSIVE_WS", "TRADIER_WS", "FMP_ENTERPRISE_REST", "MASSIVE_BATCH"],
        "sessionCases": session_cases,
        "extendedChangeCases": extended_change_cases,
        "quoteMidCases": quote_mid_cases,
        "timestampValidationCases": timestamp_cases,
        "precedenceCases": precedence_cases,
    }


def render_fixture(data: dict[str, Any]) -> bytes:
    return (json.dumps(data, sort_keys=True, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode("utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Verify byte-exact LF fixture reproducibility")
    args = parser.parse_args()

    rendered = render_fixture(build_reference())
    digest = hashlib.sha256(rendered).hexdigest()

    if args.check:
        if not FIXTURE_PATH.is_file():
            parser.exit(1, f"Missing fixture: {FIXTURE_PATH}\n")
        existing = FIXTURE_PATH.read_bytes()
        if b"\r" in existing or existing != rendered:
            parser.exit(1, f"Fixture mismatch or CRLF detected in {FIXTURE_PATH.name}\n")
        print(f"Verified {FIXTURE_PATH.name} (LF exact, {len(rendered)} bytes, sha256={digest})")
        return

    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_bytes(rendered)
    print(f"Generated {FIXTURE_PATH.name} ({len(rendered)} bytes, sha256={digest})")


if __name__ == "__main__":
    main()
