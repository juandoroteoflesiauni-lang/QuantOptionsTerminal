"""Build the expected identities and a small exhaustive search oracle offline."""
import json
from pathlib import Path
import re
import sys
import unicodedata

root = Path(__file__).resolve().parents[1]
ar = (root / "src/server/argentinaMarketLoader.ts").read_text(encoding="utf-8")
us = (root / "src/server/marketRuntime.ts").read_text(encoding="utf-8")
web = (root / "web/src/data/marketData.ts").read_text(encoding="utf-8")
a = ar[ar.index("const AR_STOCK_META:"):ar.index("const STOCK_META_MAP")]
c = ar[ar.index("const CEDEAR_RATIOS:"):ar.index("const BYMA_OPTION_UNDERLYINGS:")]
u = us[us.index("export const US_EQUITY_UNIVERSE:"):us.index("const US_INDEX_ETF_SYMBOLS")]
e = us[us.index("const OPTIONS_ONLY_US_EXTENSIONS:"):us.index("export const OPTIONS_UNDERLYING_UNIVERSE:")]
domestic = set(re.findall(r"ticker: '(.+?)'", a))
domestic.update(re.findall(r"^\s+(\w+): \{ usTicker:", c, re.MULTILINE))
domestic.update(re.findall(r"makeSkeletonStock\('(\w+)'", web))
foreign = set(re.findall(r"(?:adrTicker|usTicker|symbol): '([\w.]+)'", a + c + u + e))
foreign.update(re.findall(r"makeGeneralUsEquityMeta\('([\w.]+)'", u))
foreign.update(re.findall(r"makeSkeletonUsStock\('([\w.]+)'", web))

# Independently compare market-qualified keys from the logo inventory.
logos = json.loads((root / "fixtures/company_logo_reference.json").read_text(encoding="utf-8"))
ar_logos = set(logos["byma"]) | set(logos["cedears"])
us_logos = set(logos["us"])
extra_funds = ["EEM", "HYG", "LQD", "TLT", "VIXY"]
assert set(extra_funds) <= us_logos and logos["cedears"]["IBIT"] == "IBIT"
domestic.add("IBIT")
foreign.update(extra_funds)
assert domestic == ar_logos and foreign == us_logos

# Fixed hit lists on a bounded catalog. Rank is an explicit expectation, independent
# of the TypeScript text scorer and locale sorting implementation.
rows = [
    ("ggal", ["US:GGAL", "AR:GGAL"]),
    ("AR:GGAL", ["AR:GGAL"]),
    ("us: ggal", ["US:GGAL"]),
    ("NVDA", ["AR:NVDA", "US:NVDA"]),
    ("nvda cedear", ["AR:NVDA"]),
    ("nvidia usd", ["US:NVDA"]),
    ("bancos galicia", ["AR:GGAL"]),
    ("AR:energia", ["AR:PAMP", "AR:YPFD"]),
    ("us:ypfd", ["US:YPF"]),
    ("ar:pam", ["AR:PAMP"]),
    ("brk.b", ["AR:BRKB", "US:BRK.B"]),
    ("google", ["US:GOOGL"]),
    (" US: SPY ", ["US:SPY"]),
    ("S&P 500", ["US:SPY"]),
    ("US:fondox", ["US:FONDOX"]),
    ("ar:fondoX", []),
    ("no hay coincidencia", []),
]
rows.append((unicodedata.normalize("NFD", "energía") + " YPFD", ["AR:YPFD", "US:YPF"]))
# Both spellings exist on the feed. They refer to one domestic instrument.
assert {"VIST", "VISTA"} <= domestic and "VIST" in foreign
raw_keys = sorted(["AR:" + s for s in domestic] + ["US:" + s for s in foreign])
vista = {"ticker": "VIST", "name": "Vista", "sector": "CEDEAR", "last": 10, "deltaPct": 2}
alias = {**vista, "ticker": "VISTA", "last": 12, "deltaPct": -1}
fixture = {
    "rawKeys": raw_keys,
    "funds": [{"key": "US:" + s, "kind": "ETF", "category": "etf", "currency": "USD"}
              for s in extra_funds + ["IBIT"]] + [
        {"key": "AR:IBIT", "kind": "CEDEAR", "category": "cedear", "currency": "ARS"}
    ],
    "keys": [key for key in raw_keys if key != "AR:VISTA"],
    "aliases": [
        {"rows": source, "expected": {"key": "AR:VIST", "symbol": chosen["ticker"],
                                       "price": chosen["last"], "changePct": chosen["deltaPct"]}}
        for source, chosen in [
            ([alias], alias), ([vista], vista), ([alias, vista], vista), ([vista, alias], vista),
            ([alias, {**vista, "last": None}], alias), ([{**vista, "last": None}, alias], alias),
        ]
    ],
    "subset": sorted(set(item for _, hits in rows for item in hits)),
    "favorites": ["US:GGAL", "AR:NVDA"],
    "examples": [{"query": query, "keys": keys} for query, keys in rows],
    "metadata": [
        {"market": "US", "symbol": "FONDOX", "name": "Fondo exterior", "kind": "ETF", "exchange": "NYSE ARCA"},
        {"market": "US", "symbol": "NVDA", "name": "NVIDIA", "exchange": "NASDAQ"},
    ],
    "snapshot": {
        "mervalStocks": [
            {"ticker": "GGAL", "name": "Grupo Financiero Galicia", "sector": "Bancos", "last": 0,
             "deltaPct": 0, "adrRatio": 10, "cclImplicit": None},
        ],
        "generalPanelStocks": [],
        "cedears": [
            {"ticker": "NVDA", "name": "NVIDIA", "sector": "CEDEAR", "last": None,
             "deltaPct": None, "adrRatio": 24, "cclImplicit": 1025},
        ],
    },
}
payload = (json.dumps(fixture, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(payload)
else:
    (root / "fixtures/instrumentCatalog.json").write_bytes(payload)
