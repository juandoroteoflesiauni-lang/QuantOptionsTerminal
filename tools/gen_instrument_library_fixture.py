"""Ticker identities and an offline visit history. No broker or market data."""
import json
from pathlib import Path
import sys

visits = "AR:GGAL US:GGAL AR:NVDA US:NVDA US:SPY AR:YPFD US:YPF US:DIA US:QQQ AR:BMA US:BMA AR:PAMP US:BRK.B US:SPY US:QQQ".split()
last_visit = {key: idx for idx, key in enumerate(visits)}
recent = sorted(last_visit, key=last_visit.get, reverse=True)[:12]
stars = ["AR:GGAL", "US:GGAL", "AR:GGAL", "AR:NVDA", "US:NVDA", "US:NVDA"]
favorite_keys = [key for key in dict.fromkeys(reversed(stars)) if stars.count(key) % 2]
saved = {"market": "US", "symbol": "GGAL", "name": "Galicia ADR", "exchange": "NASDAQ", "currency": "USD"}
local = {"market": "AR", "symbol": "NVDA", "name": "NVIDIA", "kind": "CEDEAR", "currency": "ARS"}
bad_keys = ["", "AR:", "AAPL", "MX:SPY", "AR:US:SPY", "US:../", "US:abc", "AR: AAPL", "US:" + "A" * 25]
fixture = {
    "vista": {
        "saved": ["AR:VISTA", "US:VIST", "AR:VIST"],
        "identities": ["AR:VIST", "US:VIST"],
        "metadata": [{"market": "AR", "symbol": "VISTA", "name": "Vista"},
                     {"market": "US", "symbol": "VIST", "name": "Vista ADR"},
                     {"market": "AR", "symbol": "VIST", "name": "Vista"}],
    },
    "visits": visits,
    "stars": stars,
    "recent": recent,
    "favorites": favorite_keys,
    "badKeys": bad_keys,
    "storage": {
        "recent": recent[:1] + recent + visits + bad_keys,
        "favorites": [None, 12, {}, *bad_keys, *favorite_keys, *favorite_keys],
        "metadata": [
            {**saved, "price": 1, "changePct": 0, "asOfUtcSec": 1, "risk": "test"},
            {**saved, "name": "Old name"},
            {"market": "US", "symbol": "QQQ", "name": "", "exchange": False},
            {"market": "US", "symbol": "UNUSED", "name": "Not listed"},
            {**local, "last": 2, "ratio": 3},
        ],
    },
    "expectedMetadata": [saved, local],
    "validHits": [saved, local, {"market": "US", "symbol": "BRK.B", "name": "Berkshire Hathaway"}],
    "invalidHits": [
        None, {}, "AAPL", {**saved, "market": "USA"}, {**saved, "name": "  "}, {**saved, "symbol": "AA/PL"},
        {**saved, "sector": 4}, {**saved, "exchange": []}, {**saved, "currency": False}, {**saved, "kind": {}},
    ],
}
data = (json.dumps(fixture, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(data)
else:
    (Path(__file__).resolve().parents[1] / "fixtures/instrument_library.json").write_bytes(data)
