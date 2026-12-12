"""Direct arithmetic reference for the first structural approach in a fixed stream."""
from datetime import datetime
from math import log, sqrt
from pathlib import Path
from zoneinfo import ZoneInfo
import json

root = Path(__file__).resolve().parents[1]
ny = ZoneInfo("America/New_York")
cases = []
for day in (datetime(2025, 1, 3, 9, 30, tzinfo=ny), datetime(2025, 7, 3, 9, 30, tzinfo=ny)):
    origin = int(day.timestamp())
    prices = [100 + 0.25 * (i % 2) for i in range(14)] + [100.12]
    bars = [dict(time=origin + i*60, open=p, high=p+.05, low=p-.05, close=p, volume=100, vw=p)
            for i,p in enumerate(prices)]
    raw_returns = [log(right / left) for left, right in zip(prices[-6:], prices[-5:])]
    sigma = sqrt(sum(item**2 for item in raw_returns))
    vwap = sum(prices) / len(prices)
    true_ranges = [max(p+.05, prior) - min(p-.05, prior) for prior,p in zip(prices, prices[1:])]
    atr = sum(true_ranges) / len(true_ranges)
    expected = dict(tradeDate=day.date().isoformat(), decisionTime=origin+15*60,
                    entry=prices[-1], side=(1 if prices[-2] > vwap else -1), level=vwap,
                    vwapDistance=(prices[-1]-vwap)/(prices[-1]*sigma),
                    atrRatio=atr/prices[-1], volatility=sigma,
                    sessionClose=int(day.replace(hour=13 if day.month == 7 else 16, minute=0).timestamp()))
    cases.append(dict(bars=bars, expected=expected))
target = root / "fixtures/iqce_structural_replay_reference.json"
target.write_text(json.dumps(cases, indent=2, allow_nan=False)+"\n", encoding="utf-8", newline="\n")
