#!/usr/bin/env python3
"""
Independent reference generator for BYMA XOMS probe product selection.

Computes BYMA third-Friday expiry dates, strike parsing, discovered spot marketId
preservation, and ATM/wing option ranking independently in Python without copying
the TypeScript code, outputting `fixtures/probe_byma_selection_reference.json`.
"""

from __future__ import annotations

import datetime as dt
import json
import re
from pathlib import Path
from typing import Any

SPOT_SYMBOL = "MERV - XMEV - GGAL - 24hs"

MONTH_CODE_MAP = {
    "EN": 1, "E": 1,
    "FE": 2, "F": 2,
    "MA": 3, "MR": 3, "M": 3,
    "AB": 4, "A": 4,
    "MY": 5, "Y": 5,
    "JU": 6, "JN": 6, "J": 6,
    "JL": 7, "L": 7,
    "AG": 8, "G": 8,
    "SE": 9, "S": 9,
    "OC": 10, "O": 10,
    "NO": 11, "N": 11,
    "DI": 12, "D": 12,
}

MERV_RE = re.compile(r"^MERV\s*-\s*XMEV\s*-\s*([A-Z0-9.]+)\s*-\s*(24hs|T1|CI|48hs|SPOT)$", re.IGNORECASE)
OPT_RE = re.compile(r"^GFG[CV](\d+(?:\.\d+)?)([A-Z]{1,2})$", re.IGNORECASE)


def third_friday(year: int, month: int) -> dt.date:
    first_day = dt.date(year, month, 1)
    # weekday(): Monday=0 .. Friday=4
    offset = (4 - first_day.weekday()) % 7
    first_friday = first_day + dt.timedelta(days=offset)
    return first_friday + dt.timedelta(days=14)


def resolve_expiry_iso(as_of_utc_sec: int, month_code: str) -> str:
    month_num = MONTH_CODE_MAP[month_code.upper()]
    as_of_date = dt.datetime.fromtimestamp(as_of_utc_sec, tz=dt.timezone.utc).date()
    cand = third_friday(as_of_date.year, month_num)
    if cand < as_of_date:
        cand = third_friday(as_of_date.year + 1, month_num)
    return cand.isoformat()


def reference_select_probe_byma_products(
    catalog: list[dict[str, Any]],
    as_of_utc_sec: int,
    spot_price_ref: float | None,
) -> dict[str, Any]:
    spot_market_id: str | None = None
    spot_sym = SPOT_SYMBOL
    candidates: list[dict[str, Any]] = []

    for item in catalog:
        node = item.get("instrumentId") if isinstance(item.get("instrumentId"), dict) else item
        sym = str(node.get("symbol", "")).strip()
        if not sym:
            continue
        raw_mkt = str(node.get("marketId", "")).strip()
        mkt = raw_mkt if raw_mkt else "MERV"

        if spot_market_id is None and sym.upper() == SPOT_SYMBOL.upper():
            spot_market_id = mkt
            spot_sym = sym

        m_merv = MERV_RE.match(sym)
        if not m_merv or m_merv.group(2).lower() != "24hs":
            continue
        ticker = m_merv.group(1).upper()
        m_opt = OPT_RE.match(ticker)
        if not m_opt:
            continue
        strike = float(m_opt.group(1))
        if strike <= 0.0:
            continue
        expiry = resolve_expiry_iso(as_of_utc_sec, m_opt.group(2))
        candidates.append({
            "marketId": mkt,
            "symbol": sym,
            "expiry": expiry,
            "strike": strike,
        })

    spot_product = {
        "marketId": spot_market_id if spot_market_id is not None else "MERV",
        "symbol": spot_sym,
    }

    if not candidates:
        return {
            "spotProduct": spot_product,
            "optionProducts": [],
            "products": [spot_product],
            "discoverySource": "SPOT_ONLY_FALLBACK",
            "totalCatalogEntries": len(catalog),
        }

    candidates.sort(key=lambda c: (c["expiry"], c["strike"], c["symbol"]))
    front_expiry = candidates[0]["expiry"]
    front_series = [c for c in candidates if c["expiry"] == front_expiry]

    if len(front_series) <= 5:
        picked = list(front_series)
    elif spot_price_ref is not None and spot_price_ref > 0:
        ranked = sorted(
            enumerate(front_series),
            key=lambda pair: (abs(pair[1]["strike"] - spot_price_ref), pair[1]["strike"], pair[1]["symbol"]),
        )
        chosen_idx = {idx for idx, _ in ranked[:3]}
        chosen_idx.add(0)
        chosen_idx.add(len(front_series) - 1)
        for idx, _ in ranked:
            if len(chosen_idx) >= 5:
                break
            chosen_idx.add(idx)
        picked = [front_series[idx] for idx in sorted(chosen_idx)[:5]]
    else:
        mid = len(front_series) // 2
        chosen_idx = {0, max(0, mid - 1), mid, min(len(front_series) - 1, mid + 1), len(front_series) - 1}
        picked = [front_series[idx] for idx in sorted(chosen_idx)[:5]]

    option_products = [{"marketId": c["marketId"], "symbol": c["symbol"]} for c in picked]
    return {
        "spotProduct": spot_product,
        "optionProducts": option_products,
        "products": [spot_product, *option_products],
        "discoverySource": "CATALOG_DISCOVERED",
        "totalCatalogEntries": len(catalog),
    }


def main() -> None:
    as_of_utc_sec = 1_796_331_600  # 2026-12-03T21:00:00Z
    rofx_catalog = [
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GGAL - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGV2400DI - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGC4400DI - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGC4600DI - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGV4600DI - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGC5800DI - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGC11100D - 24hs"}},
        {"instrumentId": {"marketId": "ROFX", "symbol": "MERV - XMEV - GFGC4600FE - 24hs"}},
    ]

    cases = [
        {
            "id": "SEL-01-ROFX-ATM",
            "asOfUtcSec": as_of_utc_sec,
            "spotPriceRef": 4625.0,
            "catalog": rofx_catalog,
            "expected": reference_select_probe_byma_products(rofx_catalog, as_of_utc_sec, 4625.0),
        },
        {
            "id": "SEL-02-ROFX-NO-SPOT-REF",
            "asOfUtcSec": as_of_utc_sec,
            "spotPriceRef": None,
            "catalog": rofx_catalog,
            "expected": reference_select_probe_byma_products(rofx_catalog, as_of_utc_sec, None),
        },
        {
            "id": "SEL-03-MERV-SPOT-ONLY",
            "asOfUtcSec": as_of_utc_sec,
            "spotPriceRef": None,
            "catalog": [{"marketId": "MERV", "symbol": "MERV - XMEV - GGAL - 24hs"}],
            "expected": reference_select_probe_byma_products(
                [{"marketId": "MERV", "symbol": "MERV - XMEV - GGAL - 24hs"}], as_of_utc_sec, None
            ),
        },
        {
            "id": "SEL-04-EMPTY-CATALOG",
            "asOfUtcSec": as_of_utc_sec,
            "spotPriceRef": 4625.0,
            "catalog": [],
            "expected": reference_select_probe_byma_products([], as_of_utc_sec, 4625.0),
        },
    ]

    repo_root = Path(__file__).resolve().parent.parent
    out_path = repo_root / "fixtures" / "probe_byma_selection_reference.json"
    out_path.write_text(
        json.dumps({"schemaVersion": 1, "cases": cases}, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {out_path}")


if __name__ == "__main__":
    main()
