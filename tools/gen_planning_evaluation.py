"""Closed-form portfolios and a European calendar oracle. No network or market fixtures."""
import json
import sys
from datetime import date, datetime, timedelta, timezone
from math import exp, log, log1p, sqrt
from pathlib import Path
from statistics import NormalDist

N = NormalDist()
RATE = log1p(.05)
Q = .01
SPOT = 100
DAYS = 30
SHIFT = 2
HIST = .17
TARGET = 107


def chance_below(price, vol, carry):
    years = DAYS / 365
    return N.cdf((log(price / SPOT) - (carry - vol**2/2) * years) / (vol * sqrt(years)))


def euro(spot, strike, days, vol, is_put=False, rate=RATE):
    years = days / 365
    asset = spot * exp(-Q * years)
    bond = strike * exp(-rate * years)
    width = vol * sqrt(years)
    d2 = log(asset / bond) / width - width / 2
    call = asset * N.cdf(d2 + width) - bond * N.cdf(d2)
    return call - asset + bond if is_put else call


def leg(kind, side, qty, strike, premium, iv, **expiry):
    return dict(type=kind, side=side, qty=qty, strike=strike, premium=premium, iv=iv, **expiry)


def fixed(name, legs, cash, fee, bounds, threshold, wins_above, sigma, gain):
    def probability(vol, drift):
        lower = chance_below(threshold, vol, drift)
        return 1 - lower if wins_above else lower
    return dict(name=name, legs=legs, elapsed=DAYS, gain=gain, cash=cash, commission=fee,
                maxGain=bounds[0], maxLoss=bounds[1], breakeven=threshold, winsAbove=wins_above,
                expectedMoveAbs=SPOT * sigma * sqrt(DAYS / 365),
                pop=probability(sigma, RATE - Q), popHist=probability(HIST, 0))


# Compute entry cash and extrema directly from each portfolio's economics.
call = leg("Call", "Compra", 2, 100, 8, 22)
cap = leg("Call", "Venta", 2, 111, 3.25, 18)
debit = 2 * (800 - 325)
debit_fee = 2 * (800 + 325) * .00242
paid = debit + debit_fee
bull = fixed("bull spread", [call, cap], -debit, debit_fee, [2200 - paid, paid],
             100 + paid/200, True, .26, 1400 - paid)

stock = leg("Subyacente", "Compra", 100, 97.5, 97.5, 0)
sold = leg("Call", "Venta", 1, 110, 3.9, 24)
covered_fee = 9750 * .000968 + 390 * .00242
cost = 9360 + covered_fee
covered = fixed("covered call", [stock, sold], -9360, covered_fee, [11000-cost, cost],
                cost/100, True, .26, 10700 - cost)

put = leg("Put", "Compra", 1, 105, 6.3, 23)
outlay = 630 * 1.00242
long_put = fixed("long put", [put], -630, 630 * .00242, [10500-outlay, outlay],
                 105-outlay/100, False, .26, -outlay)

short = leg("Subyacente", "Venta", 42, 102, 102, 0)
credit = 42 * 102
received = credit * (1 - .000968)
short_shares = fixed("short shares", [short], credit, credit * .000968, [received, None],
                     received / 42, False, .24 + .02, received-42*107)

near = leg("Call", "Venta", 1, 100, 2.9, 20, expiryCode="FRONT", days=30)
far = leg("Call", "Compra", 1, 100, 5.8, 23, expiryCode="BACK", days=75)
net_cost = 290 + 870 * .00242
# Remaining standard deviation after stripping the first 30 days of ATM variance.
forward = sqrt((75 * .25**2 - 30 * .26**2) / 45)
calendar = dict(name="calendar", legs=[near, far], elapsed=30,
                gain=100*(euro(TARGET, 100, 45, forward)-7)-net_cost,
                cash=-290, commission=870 * .00242,
                atSpot=100*euro(SPOT, 100, 45, forward)-net_cost,
                earlier=100*(euro(TARGET, 100, 60, .25)-euro(TARGET, 100, 15, .22))-net_cost,
                atSpotEarlier=100*(euro(SPOT, 100, 60, .25)-euro(SPOT, 100, 15, .22))-net_cost)

before = dict(name="put before expiry", legs=[put], elapsed=15, cash=-630, commission=630*.00242,
              gain=100*euro(TARGET, 105, 15, .25, True)-outlay)

# Civil expiry dates are independent of the workstation's timezone.
months = "ene feb mar abr may jun jul ago sep oct nov dic".split()
as_of = int(datetime(2026, 1, 1, 2, tzinfo=timezone.utc).timestamp())  # Dec 31 in New York
dates = []
for label, code, expiry, remaining in [
    ("2026-03-20", "FRONT", date(2026, 3, 20), 0),
    ("2026-03-20 (30 DTE)", "FRONT", date(2026, 3, 20), 13),
    ("2024-03-01", "FRONT", date(2024, 3, 1), 1),
    ("2025-11-04", "FRONT", date(2025, 11, 4), 3),
    ("2 ene", "FRONT", date(2026, 1, 2), 3),
    ("31 dic", "FRONT", date(2025, 12, 31), 0),
    ("20 mar 2026", "FRONT", date(2026, 3, 20), 2),
    ("20 mar", "2025-03-20", date(2025, 3, 20), 5),
]:
    point = expiry - timedelta(days=remaining)
    dates.append(dict(label=label, code=code, asOf=as_of, iso=expiry.isoformat(),
                      elapsed=DAYS-remaining, expected=f"{point.day} {months[point.month-1]}"))

# One spread per unit. Two rates make cross-scenario cache reuse observable.
us_debit = 475 + .04 + .04 + .00279 + 325 * .0000206
rankings = []
for rate in (RATE, 0.12):
    value = euro(TARGET, 100, 15, .22, rate=rate) - euro(TARGET, 111, 15, .18, rate=rate)
    rankings.append(dict(rate=rate, gain=100 * value - us_debit, expiryGain=700 - us_debit))

fixture = dict(usPut=dict(maxGain=10500-630.04, maxLoss=630.04), rankings=rankings, dates=dates, spot=SPOT, days=DAYS, ratePct=5, yieldDec=Q, target=TARGET, ivShift=SHIFT,
               historical=HIST, atm=.24, fixed=[bull, covered, long_put, short_shares],
               calendar=calendar, before=before)
result = (json.dumps(fixture, indent=2, allow_nan=False) + "\n").encode("utf8")
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(result)
else:
    (Path(__file__).resolve().parents[1] / "fixtures/planning_evaluation.json").write_bytes(result)
