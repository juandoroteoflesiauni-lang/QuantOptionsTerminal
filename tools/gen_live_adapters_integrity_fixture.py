#!/usr/bin/env python3
"""
Independent reference generator for P0-1 Live Adapters Integrity.

Implements explicit specification rules from scratch (without copying TypeScript
implementation details) to produce deterministic expected outcomes in
`fixtures/live_adapters_integrity_reference.json`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

MIN_EPOCH_SEC = 946_684_800
MAX_EPOCH_SEC = 4_102_444_800
MIN_EPOCH_MS = MIN_EPOCH_SEC * 1_000
MAX_EPOCH_MS = MAX_EPOCH_SEC * 1_000


def parse_valid_non_neg_number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        f = float(value)
        return f if math.isfinite(f) and f >= 0.0 else None
    if isinstance(value, str):
        s = value.strip()
        if s == "":
            return None
        try:
            f = float(s)
        except ValueError:
            return None
        return f if math.isfinite(f) and f >= 0.0 else None
    return None


def parse_positive_number(value: Any) -> float | None:
    v = parse_valid_non_neg_number(value)
    return v if v is not None and v > 0.0 else None


def parse_epoch_ms(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        n = value
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            return None
        n = int(value)
    elif isinstance(value, str):
        s = value.strip()
        if not s.isdigit():
            return None
        n = int(s)
    else:
        return None

    if n < MIN_EPOCH_SEC or n > MAX_EPOCH_MS:
        return None
    if n <= MAX_EPOCH_SEC:
        return n * 1_000
    if n < MIN_EPOCH_MS:
        return None
    return n


def build_tradier_cases() -> dict[str, Any]:
    t0_sec = 1_795_185_000
    # TR-01: monotonic cvol sequence -> exact cumulativeVolume and dV
    tr01_events = [
        {"event": "trade", "date": t0_sec, "price": 52.10, "size": 10, "cvol": 1_000},
        {"event": "trade", "date": t0_sec + 1, "price": 52.20, "size": 25, "cvol": 1_025},
        {"event": "trade", "date": t0_sec + 2, "price": 52.20, "size": 0, "cvol": 1_025},
        {"event": "timesale", "date": (t0_sec + 3) * 1_000 + 250, "price": 52.35, "size": 75, "cvol": 1_100},
    ]
    tr01_expected = []
    prev_cvol: float | None = None
    for ev in tr01_events:
        cur = parse_valid_non_neg_number(ev.get("cvol"))
        assert cur is not None
        dv = None if prev_cvol is None else (cur - prev_cvol if cur >= prev_cvol else None)
        tr01_expected.append({"cumulativeVolume": cur, "dV": dv, "observed": True})
        prev_cvol = cur

    # TR-02 & TR-03: priority cvol > cumvol > cumsize among valid values
    alias_priority_samples = [
        {"id": "TR-02a", "payload": {"cvol": 5_000, "cumvol": 4_000, "cumsize": 3_000}, "expected": 5_000, "source": "cvol"},
        {"id": "TR-02b", "payload": {"cvol": 0, "cumvol": 4_000, "cumsize": 3_000}, "expected": 0, "source": "cvol"},
        {"id": "TR-03a", "payload": {"cvol": -10, "cumvol": 4_200, "cumsize": 3_000}, "expected": 4_200, "source": "cumvol"},
        {"id": "TR-03b", "payload": {"cvol": "N/A", "cumvol": None, "cumsize": 3_150}, "expected": 3_150, "source": "cumsize"},
        {"id": "TR-04a", "payload": {"cvol": -1, "cumvol": "bad", "cumsize": None, "size": 80}, "expected": None, "source": None},
    ]
    for sample in alias_priority_samples:
        picked = None
        picked_src = None
        for key in ("cvol", "cumvol", "cumsize"):
            val = parse_valid_non_neg_number(sample["payload"].get(key))
            if val is not None:
                picked = val
                picked_src = key
                break
        assert picked == sample["expected"]
        assert picked_src == sample["source"]

    # Quote timestamps: max of valid side dates
    quote_ts_cases = [
        {
            "id": "TR-08",
            "biddate": (t0_sec + 10) * 1_000,
            "askdate": (t0_sec + 14) * 1_000 + 500,
            "expectedEventTimeMs": (t0_sec + 14) * 1_000 + 500,
            "expectedAsOfUtcSec": t0_sec + 14,
        },
        {
            "id": "TR-09-bid-only",
            "biddate": (t0_sec + 20) * 1_000,
            "askdate": "invalid",
            "expectedEventTimeMs": (t0_sec + 20) * 1_000,
            "expectedAsOfUtcSec": t0_sec + 20,
        },
        {
            "id": "TR-09-ask-only",
            "biddate": None,
            "askdate": (t0_sec + 22) * 1_000,
            "expectedEventTimeMs": (t0_sec + 22) * 1_000,
            "expectedAsOfUtcSec": t0_sec + 22,
        },
        {
            "id": "TR-10",
            "biddate": "not-a-timestamp",
            "askdate": 0,
            "expectedEventTimeMs": None,
            "expectedAsOfUtcSec": None,
        },
    ]
    for qc in quote_ts_cases:
        bm = parse_epoch_ms(qc["biddate"])
        am = parse_epoch_ms(qc["askdate"])
        candidates = [x for x in (bm, am) if x is not None]
        ms = max(candidates) if candidates else None
        sec = (ms // 1_000) if ms is not None else None
        assert ms == qc["expectedEventTimeMs"]
        assert sec == qc["expectedAsOfUtcSec"]

    return {
        "baseUtcSec": t0_sec,
        "tr01": {"events": tr01_events, "expected": tr01_expected},
        "aliasPriority": alias_priority_samples,
        "quoteTimestamps": quote_ts_cases,
    }


def classify_bbo(bids: list[dict[str, float]], asks: list[dict[str, float]]) -> dict[str, Any]:
    best_bid = bids[0]["price"] if bids else None
    best_ask = asks[0]["price"] if asks else None
    if best_bid is not None and best_ask is not None:
        if best_bid < best_ask:
            state = "NORMAL"
        elif best_bid == best_ask:
            state = "LOCKED"
        else:
            state = "CROSSED"
    elif best_bid is not None:
        state = "ONE_SIDED_BID"
    elif best_ask is not None:
        state = "ONE_SIDED_ASK"
    else:
        state = "EMPTY"
    flags: list[str] = []
    if state == "LOCKED":
        flags.append("LOCKED_BOOK")
    elif state == "CROSSED":
        flags.append("CROSSED_BOOK")
    return {
        "bboState": state,
        "isLocked": state == "LOCKED",
        "isCrossed": state == "CROSSED",
        "integrityFlags": flags,
    }


def build_xoms_cases() -> dict[str, Any]:
    initial_bids = [{"price": 6395.0, "size": 200.0}, {"price": 6390.0, "size": 500.0}]
    initial_asks = [{"price": 6405.0, "size": 150.0}, {"price": 6410.0, "size": 300.0}]
    return {
        "initialBids": initial_bids,
        "initialAsks": initial_asks,
        "bboCases": [
            {"id": "XM-NORMAL", "bids": initial_bids, "asks": initial_asks, "expected": classify_bbo(initial_bids, initial_asks)},
            {"id": "XM-05-LOCKED", "bids": [{"price": 6400.0, "size": 100.0}], "asks": [{"price": 6400.0, "size": 80.0}], "expected": classify_bbo([{"price": 6400.0, "size": 100.0}], [{"price": 6400.0, "size": 80.0}])},
            {"id": "XM-06-CROSSED", "bids": [{"price": 6410.0, "size": 100.0}], "asks": [{"price": 6400.0, "size": 80.0}], "expected": classify_bbo([{"price": 6410.0, "size": 100.0}], [{"price": 6400.0, "size": 80.0}])},
            {"id": "XM-07-BID-ONLY", "bids": [{"price": 6395.0, "size": 100.0}], "asks": [], "expected": classify_bbo([{"price": 6395.0, "size": 100.0}], [])},
            {"id": "XM-07-ASK-ONLY", "bids": [], "asks": [{"price": 6405.0, "size": 80.0}], "expected": classify_bbo([], [{"price": 6405.0, "size": 80.0}])},
            {"id": "XM-EMPTY", "bids": [], "asks": [], "expected": classify_bbo([], [])},
        ],
    }


def build_data912_and_bmb_cases() -> dict[str, Any]:
    now_sec = 1_792_087_800  # 2026-10-15T15:30:00Z (OVERLAP)
    base_d912_row = {
        "symbol": "GFGC6400DI",
        "last": 400.0,
        "bid": 395.0,
        "bidSize": 10.0,
        "ask": 405.0,
        "askSize": 12.0,
        "nominalVol": 250.0,
        "openInterest": 1_500,
        "quoteSource": "DATA912",
        "quoteAsOfUtcSec": now_sec - 15,
    }
    bmb_cases = [
        {
            "id": "BM-01",
            "bmbQuote": {
                "symbol": "GFGC6400DI",
                "underlying": "GGAL",
                "bid": 410.0,
                "bidSize": 25.0,
                "ask": None,
                "askSize": None,
                "last": 408.0,
                "volume": 300.0,
                "turnover": 122_400.0,
                "varPct": 2.0,
                "asOfUtcSec": now_sec - 2,
            },
            "expected": {
                "bid": 410.0,
                "bidSize": 25.0,
                "ask": None,
                "askSize": None,
                "mark": 408.0,
                "quoteSource": "BMB_HOMEBROKER_BRIDGE",
                "quoteAsOfUtcSec": now_sec - 2,
                "provenanceBidSource": "BMB_HOMEBROKER_BRIDGE",
                "provenanceAskSource": "NONE",
            },
        },
        {
            "id": "BM-02",
            "bmbQuote": {
                "symbol": "GFGC6400DI",
                "underlying": "GGAL",
                "bid": None,
                "bidSize": None,
                "ask": 390.0,
                "askSize": 18.0,
                "last": 392.0,
                "volume": 310.0,
                "turnover": 121_520.0,
                "varPct": -2.0,
                "asOfUtcSec": now_sec - 1,
            },
            "expected": {
                "bid": None,
                "bidSize": None,
                "ask": 390.0,
                "askSize": 18.0,
                "mark": 392.0,
                "quoteSource": "BMB_HOMEBROKER_BRIDGE",
                "quoteAsOfUtcSec": now_sec - 1,
                "provenanceBidSource": "NONE",
                "provenanceAskSource": "BMB_HOMEBROKER_BRIDGE",
            },
        },
        {
            "id": "BM-03",
            "bmbQuote": {
                "symbol": "GFGC6400DI",
                "underlying": "GGAL",
                "bid": 412.0,
                "bidSize": 20.0,
                "ask": 418.0,
                "askSize": 30.0,
                "last": 415.0,
                "volume": 320.0,
                "turnover": 132_800.0,
                "varPct": 3.75,
                "asOfUtcSec": now_sec - 1,
            },
            "expected": {
                "bid": 412.0,
                "bidSize": 20.0,
                "ask": 418.0,
                "askSize": 30.0,
                "mark": 0.5 * (412.0 + 418.0),
                "quoteSource": "BMB_HOMEBROKER_BRIDGE",
                "quoteAsOfUtcSec": now_sec - 1,
                "provenanceBidSource": "BMB_HOMEBROKER_BRIDGE",
                "provenanceAskSource": "BMB_HOMEBROKER_BRIDGE",
            },
        },
    ]
    return {
        "nowUtcSec": now_sec,
        "baseData912OptionRow": base_d912_row,
        "bmbIsolationCases": bmb_cases,
        "ohlcvRows": [
            {"date": "2026-10-12", "o": 6200.0, "h": 6350.0, "l": 6180.0, "c": 6300.0, "v": 1_200_000.0, "valid": True, "reason": None},
            {"date": "2026-10-13", "h": 6420.0, "l": 6280.0, "c": 6400.0, "v": 950_000.0, "valid": False, "reason": "MISSING_OPEN"},
            {"date": "2026-10-14", "o": 6400.0, "h": 6480.0, "l": 6360.0, "c": 6450.0, "q_op": 350.0, "valid": False, "reason": "MISSING_VOLUME"},
            {"date": "2026-10-15", "o": 6450.0, "h": 6500.0, "l": 6410.0, "c": 6480.0, "v": 0.0, "valid": True, "reason": None},
        ],
    }


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "live_adapters_integrity_reference.json"
    payload = {
        "schemaVersion": 1,
        "tradier": build_tradier_cases(),
        "xoms": build_xoms_cases(),
        "data912AndBmb": build_data912_and_bmb_cases(),
    }
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {out_path}")


if __name__ == "__main__":
    main()
