"""Offline option chains for the planning browser test. No network or stored quotes."""
from datetime import datetime, timezone
import json
import math
from pathlib import Path
from statistics import NormalDist

AS_OF = datetime(2026, 3, 2, 19, 45, tzinfo=timezone.utc)
EXPIRIES = ("2026-03-20", "2026-04-17")
NORMAL = NormalDist()


def quote_pair(spot, strike, days, rate, iv):
    """Independent European reference only to seed coherent bid/ask quotes."""
    years = days / 365
    scaled = iv * math.sqrt(years)
    discounted = strike * math.exp(-rate * years)
    d1 = math.log(spot / discounted) / scaled + scaled / 2
    d2 = d1 - scaled
    prices = []
    for sign in (1, -1):
        price = sign * (spot * NORMAL.cdf(sign * d1) - discounted * NORMAL.cdf(sign * d2))
        mid = round(max(price, 0.02), 2)
        half = max(0.01, round(mid * 0.015, 2))
        prices.append(dict(bid=round(mid-half, 2), ask=round(mid+half, 2), mid=mid,
                           delta=round(sign * NORMAL.cdf(sign * d1), 8)))
    return dict(strike=strike, call=prices[0], put=prices[1],
                gamma=round(NORMAL.pdf(d1) / (spot * scaled), 9),
                vegaPer1Pct=round(spot * NORMAL.pdf(d1) * math.sqrt(years) / 100, 7))


def chain(symbol, spot, step, iv, rate):
    expirations = []
    for expiration in EXPIRIES:
        at = datetime.fromisoformat(expiration + 'T20:00:00+00:00')
        days = (at.date() - AS_OF.date()).days
        quotes = [quote_pair(spot, spot + offset * step, days, rate, iv)
                  for offset in range(-8, 9)]
        expirations.append(dict(date=expiration, days=days, at=int(at.timestamp()), quotes=quotes))
    history = [round(spot * (1 + 0.024 * math.sin(day * 0.53) - 0.001 * day), 2)
               for day in range(60, -1, -1)]
    return dict(symbol=symbol, spot=spot, iv=iv, rate=rate, expirations=expirations, history=history)


if __name__ == "__main__":
    data = dict(asOfUtcSec=int(AS_OF.timestamp()), ar=chain("GGAL", 5000, 200, 0.48, 0.25),
                us=chain("SPY", 620, 10, 0.22, 0.04))
    output = Path(__file__).resolve().parents[1] / "fixtures" / "planning_browser.json"
    output.write_bytes((json.dumps(data, indent=2, allow_nan=False) + "\n").encode("utf-8"))
