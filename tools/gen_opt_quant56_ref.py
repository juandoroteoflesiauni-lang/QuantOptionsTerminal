"""Offline P&L explain oracle. Differentiate the whole marked book in scenario
coordinates (spot, parallel IV points, calendar days) at 60 decimal digits.
American cases use the no-dividend call identity and a put in the exercise region.
"""
import json
from pathlib import Path
from mpmath import mp

mp.dps = 60
D = mp.mpf


def scenario(name, model, legs, days, move, shift, carry=0, grid=False):
    # Each tuple contains sign/ratio, call or put, strike, decimal IV, days, premium.
    book = [(n, side, k, D(str(v)), D(str(t)), D(str(p))) for n, side, k, v, t, p in legs]
    q = D(str(carry))
    rate = D(".05")

    def pnl(ds, pts, dt):
        s = 100 + ds
        total = 0
        for n, side, k, vol, expiry, premium in book:
            sign = 1 if side == 'call' else -1
            t = (expiry - dt) / 365
            if t <= 0 or (side == 'put' and model == 'american'):
                value = max(sign * (s-k), 0)
            else:
                width = max(vol + pts / 100, D(".005")) * mp.sqrt(t)
                asset, strike = s*mp.exp(-q*t), k*mp.exp(-rate*t)
                x = mp.log(asset/strike)/width
                value = sign * (asset*mp.ncdf(sign*(x+width/2)) - strike*mp.ncdf(sign*(x-width/2)))
            total += n * (value - premium)
        return total * 200

    origin = (D(0),)*3
    terms = dict(delta=(1,0,0), gamma=(2,0,0), theta=(0,0,1), vega=(0,1,0),
                 vanna=(1,1,0), vomma=(0,2,0), charm=(1,0,1))
    elapsed = D(str(days))
    target = (D(str(move)), D(str(shift)), elapsed)
    parts = {}
    for key, powers in terms.items():
        coefficient = mp.diff(pnl, origin, powers)
        parts[key+'Pnl'] = coefficient * mp.fprod(
            x**n / mp.factorial(n) for x, n in zip(target, powers))
    base = pnl(*origin)
    value = pnl(*target)
    explained = mp.fsum(parts.values())
    expected = dict(**parts, basePositionPnl=base, totalPositionPnl=value,
                    totalBsmPnl=value-base, explainedPnl=explained,
                    extendedResidualPnl=value-base-explained)
    case = dict(name=name, model=model, legs=legs, elapsedDays=days,
                targetSpot=100+move, targetIvShiftPts=shift, dividendYield=carry,
                expected={key: float(x) for key, x in expected.items()})
    if grid:
        case['changes'] = [[float(pnl(D(str(dx)), D(dv), elapsed)-base)
                            for dx in (-2,-1.33,-.67,0,.67,1.33,2)]
                           for dv in range(-15,16,5)]
    return case


cases = [
    scenario("spread", "european", [(-2,"put",100,.23,37,4),(1,"put",96,.28,37,2)],
             4,-3,-5,.017,True),
    scenario("early exercise", "american", [(1,"put",200,.2,30,99),(-1,"call",102,.25,30,3)],
             2,2,4),
    scenario("calendar at front expiry", "american",
             [(-1,"call",100,.24,7,2),(1,"call",100,.29,35,3)],7,3,2),
    scenario("0DTE", "european", [(1,"call",100,.18,.125,.25)],.0625,.25,-2),
    scenario("IV floor", "european", [(1,"put",101,.12,14,1)],1,-1,-15),
    scenario("no shock", "american", [(1,"call",100,.2,28,1)],0,0,0),
]
path = Path(__file__).resolve().parents[1] / "fixtures/opt_quant56_reference.json"
path.write_text(json.dumps(cases, indent=2, allow_nan=False)+"\n", encoding="utf8", newline="\n")
