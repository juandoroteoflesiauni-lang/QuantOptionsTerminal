"""Independent, offline venue and provider examples for the search UI."""
import json
from pathlib import Path

venues = [
    ("GGAL", "AR", "BYMA", "ARS", "Grupo Financiero Galicia"),
    ("US:GGAL", "US", "OPRA", "USD", "Grupo Financiero Galicia ADR"),
    ("SPY", "US", "OPRA", "USD", "SPDR S&P 500 ETF"),
]
universe = [
    dict(key=k, symbol=k.split(":")[-1], market=m, venue=v, currency=c,
         name=n, sector="Finanzas", color="#0099bb")
    for k, m, v, c, n in venues
]
cases = {
    "universe": {"status": "OK", "asOfUtcSec": 1779824700, "underlyings": universe},
    "results": {
        "QTEST": {"market": "US", "symbol": "QTEST", "name": "Test Equity", "exchange": "NYSE"},
        "AR:PRUE": {"market": "AR", "symbol": "PRUE", "name": "Prueba local", "exchange": "BYMA"},
    },
    # Prices intentionally different from the server fixture for GGAL.
    "spyDaily": {
        "asOfUtcSec": 1779824700, "symbol": "SPY", "timeframe": "1D", "barSeconds": 86400,
        "status": "OK", "visibleStartIndex": 0, "rthOnly": False, "formingBar": None,
        "bars": [
            dict(time=1779321600, open=624, high=627, low=621, close=625, volume=90000),
            dict(time=1779408000, open=625, high=629, low=624, close=628.25, volume=96000),
        ],
        "overlays": dict(ema21=[], sma50=[], sma200=[], hma55=[], sessionVwap=[], avwap=[], sessionVwapSupported=False),
        "subPanes": dict(rsi14=[], sessionCvd=[], deltaMode=None),
    },
    "spyClose": "628,25",
    "sameSymbol": {"AR:NVDA": "ARS", "US:NVDA": "USD"},
}
target = Path(__file__).resolve().parents[1] / "fixtures/instrument_search_ui.json"
target.write_bytes((json.dumps(cases, indent=2, ensure_ascii=False) + "\n").encode())
