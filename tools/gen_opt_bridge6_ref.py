"""Independent payoff grid, portfolio matrix and normal-tail checks."""
from decimal import Decimal as D
from math import log, sqrt
from statistics import NormalDist
from pathlib import Path
import json


def risk(long_strike):
    # Enumerate the whole bounded portion of the call spread, cents per share.
    values = [max(0, s - long_strike * 100) - max(0, s - 10500) - 135
              for s in range(0, 13001)]
    assert values[-1] == values[-2]
    return -min(values)


def greeks(shares, front, back):
    # Independent rows per Greek, option sensitivities in contract units.
    rows = [(1, 40, 30), (0, 3, 2), (0, -5, -3), (0, 20, 25)]
    return [sum(x*y for x, y in zip(row, (shares, front, back))) for row in rows]


def touch(n):
    log_barrier = log(105) - log(100)
    shifted = log_barrier + 0.5825971579390107 * .02
    return 2 * NormalDist(0, .02 * sqrt(n)).cdf(-shifted)


dist = (D(105) - (D('104.4') + D('104.6')) / 2) / 4
output = dict(calendar=risk(105), diagonal=risk(110), current=greeks(20, -2, 3),
              combined=greeks(20, -3, 4), touch=[touch(2), touch(5)],
              bonus=float(10 - 40 * dist), distance=float(dist))
Path('fixtures/opt_bridge6_reference.json').write_text(
    json.dumps(output, indent=2, allow_nan=False) + '\n', encoding='utf-8', newline='\n')
