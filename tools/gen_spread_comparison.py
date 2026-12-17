"""Independent payoff oracle using capped verticals, in decimal monetary units."""
from decimal import Decimal
import json
from pathlib import Path
import sys
from math import log, sqrt
from statistics import NormalDist


def clipped(price_difference, width):
    return max(Decimal(0), min(Decimal(width), price_difference))


def payoff(symbol, spot):
    """Closed forms for complete spreads, independent of leg-by-leg valuation."""
    if symbol == "A":  # 95/105 bull call
        return clipped(spot - 95, 10) - Decimal("5.50")
    if symbol == "B":  # 105/100 bear put
        return clipped(105 - spot, 5) - Decimal("2.50")
    if symbol == "C":  # 90/95 bull put
        return Decimal("1.25") - clipped(95 - spot, 5)
    if symbol == "D":  # 110/120 bear call
        return 4 - clipped(spot - 110, 10)
    if symbol == "E":  # asymmetric condor, maximum risk is the wider put wing
        return 3 - clipped(95 - spot, 10) - clipped(spot - 105, 5)
    raise ValueError(symbol)


# Each output row fixes the expected quoted premium, risk/gain per lot, monetary
# expectation, equilibrium levels, probabilities in percentage points and signed sizes.
rows = {
    "A": ["CALL|95|105|2", "Bull Call 95/105", 5.5, 550, 450, None, [100.5], 48.2, 4, [1, -1]],
    "B": ["PUT|105|100|1", "Bear Put 105/100", 2.5, 250, 250, None, [102.5], 47, 3.4, [1, -1]],
    "C": ["BULL_PUT_90_95", "Bull Put 90/95", 1.25, 375, 125, -3.5, [93.75], 75, 5, [1, -1]],
    "D": ["BEAR_CALL_110_120", "Bear Call 110/120", 4, 600, 400, 24.75, [114], 81, 3, [-1, 1]],
    "E": ["IRON_CONDOR_85_95_105_110", "Iron Condor 85/95 · 105/110", 3, 700, 300, 0, [92, 108], 72.5, 3,
          [1, -1, -1, 1]],
}
columns = "id label premium risk gain ev breakevens probPct bidAskPct quantities".split()
# Independently charge 20 bp on the sum of absolute executed premiums.
turnover = {"C": "4.25", "D": "6.50", "E": "15.50"}
reference = {
    "netCredits": {rows[key][0]: float(Decimal(str(rows[key][2])) - Decimal(amount) * Decimal(".002"))
                   for key, amount in turnover.items()},
    "rows": {key: dict(zip(columns, row), rewardRisk=float(Decimal(row[4]) / row[3]))
             for key, row in rows.items()},
    "ranking": {"liquidity": "DEBAC", "risk": "BCADE", "return": "BADEC",
                "probability": "DCEAB", "ev": "DECAB"},
    "pins": [["", "A", "A"], ["A", "D", "AD"], ["AD", "B", "AD"], ["AD", "A", "D"]],
    "comparisons": [["B", "AE", "BAE"], ["D", "DE", "DE"], ["C", "AZ", "CA"],
                    ["A", "DDE", "AD"], ["B", "EAC", "BEA"], ["", "AC", "AC"]],
    "charts": [],
}

# Explicit knots include spot, all strikes, break-evens and padded limits.
for symbols, lot, spot, prices in [
    ("ABE", 100, 101.125, [81.875, 85, 92, 95, 100, 100.5, 101.125, 102.5, 105, 108, 110, 113.125]),
    ("CDE", 100, 101.125, [80.625, 85, 90, 92, 93.75, 95, 101.125, 105, 108, 110, 114, 120, 124.375]),
    ("B", 10, 100, [99.375, 100, 102.5, 105, 105.625]),
    ("DE", 1, 8, [0, 8, 85, 92, 95, 105, 108, 110, 114, 120, 134]),
]:
    values = [[float(lot * payoff(symbol, Decimal(str(price)))) for price in prices] for symbol in symbols]
    reference["charts"].append(dict(symbols=symbols, lot=lot, spot=spot, prices=prices, payouts=values,
                                     low=min(map(min, values)), high=max(map(max, values))))

# A 610/620 short body with a 10 and a 20 point wing. Specify the true
# profitable regions directly, independent of the optimizer's root logic.
terminal_log = NormalDist(log(615) + (0.04 - 0.25**2/2) * 30/365, 0.25 * sqrt(30/365))
reference["asymmetry"] = []
for put, call, credit, low, high in [
    (600, 640, 10.17, None, 630.17),
    (590, 630, 10.17, 599.83, None),
    (600, 640, 10.00, 600, 630),
    (590, 630, 10.00, 600, 630),
    (600, 640, 9.99, 600.01, 629.99),
]:
    log_lo = terminal_log.cdf(log(low)) if low is not None else 0
    log_hi = terminal_log.cdf(log(high)) if high is not None else 1
    uniform_lo = low if low is not None else 550
    uniform_hi = high if high is not None else 680
    reference["asymmetry"].append(dict(
        put=put, call=call, credit=credit, roots=[n for n in (low, high) if n is not None],
        lognormal=log_hi-log_lo, uniform=(uniform_hi-uniform_lo)/130,
    ))

out = (json.dumps(reference, ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode("utf-8")
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(out)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "spread_comparison.json").write_bytes(out)
