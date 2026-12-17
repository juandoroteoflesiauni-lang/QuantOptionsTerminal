"""Independent references via integration of the normal density and root finding."""
import json
import math
from datetime import datetime
from pathlib import Path

from scipy.integrate import quad
from scipy.optimize import brentq
from scipy.stats import norm


def call(spot, strike, variance):
    sd = math.sqrt(variance)
    cutoff = math.log(strike / spot) / sd + sd / 2
    return quad(lambda z: (spot * math.exp(sd * z - variance / 2) - strike)
                * math.exp(-z*z/2) / math.sqrt(2*math.pi), cutoff, 14,
                epsabs=1e-13, epsrel=1e-13)[0]


def session(opened, closed):
    now, end = map(datetime.fromisoformat, (opened, closed))
    return dict(asOf=int(now.timestamp()), days=(end-now).total_seconds()/86400)


regular = session("2026-03-20T17:00:00+00:00", "2026-03-20T20:00:00+00:00")
early = session("2025-11-28T16:00:00+00:00", "2025-11-28T18:00:00+00:00")
t = regular["days"]/365
front = 30/365
back = 90/365
v = .2**2 * front
far = .3**2 * back
fwd = brentq(lambda x: v+(back-front)*x*x-far, 0, 3, xtol=1e-15)
fee = .02+.02
cost = 10*2+fee
ev = 10*call(100,100,v)-cost
pop = norm.sf((math.log1p(cost/1000) + v/2)/math.sqrt(v))
def utility(weight):
    odds = math.exp(2*ev/cost)
    return weight*pop+(1-weight)*(odds-1)/(odds+1)


calendar_ev = 10*(call(100,100,far)-call(100,100,v)-.05)-2*fee-.00279-19.5*20.6e-6
data = dict(skew=25-20, calendarEv=calendar_ev, regular=regular, early=early, forward=fwd, cal=call(100,100,far-v),
            diagonal=call(100,105,far-v), buy=fee, sell=fee+.00279+20*20.6e-6,
            ar=20*.002*1.21, ev=ev, pop=pop, risk=cost, utility=utility(.55),
            price=call(100,100,.2**2*t), atm=call(100,100,.3**2*t),
            theta=-100*.2*norm.pdf(.1*math.sqrt(t))/(2*math.sqrt(t)*365),
            move=100*.2*math.sqrt(t), stress=100.25*1.04, extrinsic=2.5-1.25)
path = Path(__file__).resolve().parents[1]/"fixtures"/"opt_planning_reference.json"
path.write_text(json.dumps(data, indent=2, allow_nan=False)+"\n", encoding="utf8", newline="\n")
