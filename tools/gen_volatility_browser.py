"""Ground truth for UI checks, derived from independent offline option chains."""
from decimal import Decimal as D
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parents[1] / "fixtures"
chains = json.loads((root / "planning_browser.json").read_text("utf8"), parse_float=D)


def expected(market, index, rv, shift):
    chain = chains[market]
    term = chain["expirations"][index]
    spot = chain["spot"]
    quotes = term["quotes"]
    strikes = [q["strike"] for q in quotes]
    atm = strikes.index(spot)
    # Rates enter the service in decimals. Market premium is a difference in pp.
    variance = (chain["iv"] + shift)**2
    level = variance.sqrt()
    premium = (level - rv) * 100
    horizon = D(term["days"]) / 365
    upper_factor = (variance * horizon).sqrt().exp()
    # The fixture uses a symmetric ATM point on each side and a tilted put wing.
    step = (strikes[atm + 1] - spot) / D(spot)
    wing = 100 * (level + step / 4 + step**2)
    # Buy one ATM call, sell one call two strikes higher. Unit premium.
    cost = quotes[atm]["call"]["ask"] - quotes[atm + 2]["call"]["bid"]
    return {
        "date": term["date"], "spot": spot, "days": term["days"],
        "metrics": {"atmIvPct": 100 * level, "rvPct": 100 * rv, "vrpPp": premium},
        "upper": spot * upper_factor, "lower": D(spot) / upper_factor,
        "putWing": {"strike": strikes[atm - 1], "iv": wing},
        "pointCount": len(strikes), "otmCalls": len(strikes) - atm,
        "otmPuts": atm + 1, "cost": cost,
        # A lower-strike short put caps the gain of a purchased ATM put.
        "bearPut": [{"type": "Put", "side": side, "strike": strike, "qty": 1}
                    for side, strike in (("Venta", strikes[atm - 1]), ("Compra", spot))],
    }


# Both signs and an exact zero, with a distinct, selectable second maturity.
data = {
    "ar": [expected("ar", 0, D(".41"), 0), expected("ar", 1, D(".41"), D(".025"))],
    "us": [expected("us", 0, D(".22"), 0), expected("us", 1, D(".22"), D("-.035"))],
}
result = (json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2, default=float) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(result)
else:
    (root / "volatility_browser.json").write_bytes(result)
