"""Independent high-precision prices, numerical derivatives and empirical laws."""
from bisect import bisect_left
from functools import cache
import json
from pathlib import Path

from mpmath import mp

mp.dps = 60
D = mp.mpf
F = D(100)
edges = [40, 70, 98, 100, 102, 145, 250]


def surface(T, b):
    # Generate exact quotes from a known smile. Recover Q directly by
    # differentiating call prices (no analytic g or polynomial certificates).
    def sd(k):
        return mp.sqrt(D(".02") + b * (mp.hypot(k, D(".18")) - k / 4))

    def call(K):
        v = sd(mp.log(K / F))
        d = mp.log(F / K) / v
        return F * mp.ncdf(d + v / 2) - K * mp.ncdf(d - v / 2)

    nodes = [dict(strike=float(F * mp.exp(i / D(10))),
                  ivDecimal=float(sd(i / D(10)) / mp.sqrt(T))) for i in range(-4, 5)]
    cdf = [0] + [1 + mp.diff(call, K) for K in edges] + [1]
    return dict(nodes=nodes, forwardPrice=100, timeToExpiryYears=float(T),
                iv=[float(sd(mp.log(K / F)) / mp.sqrt(T)) for K in edges],
                density=[float(mp.diff(call, K, 2)) for K in edges],
                masses=[float(y-x) for x, y in zip(cdf, cdf[1:])])


def event():
    # Solve the variance budget in trading-day units.
    total = D(".24")**2 * 30/365 - D(".30")**2 * 10/365
    excess = mp.findroot(lambda x: 13 * D(".12")**2/252 + x - total, 0)
    return dict(dw=float(total), variance=float(excess), move=float(100*mp.sqrt(excess)))


def physical(prices, h):
    # Intercept-only CLEAN calibration at the feature mean for 2D/5D.
    # HAR endpoints for 5D and 10D have daily variances .0001 and .000225.
    total = (D(".00016")*h if h <= 5 else
             ((10-h)*D(".0005") + (h-5)*D(".00225"))/5)
    logs = list(map(mp.log, prices))
    r = [b-a for a, b in zip(logs, logs[1:])]
    energy = [D(0)]
    for x in r:
        energy.append(energy[-1]+x*x)
    paths = []
    counts = [0]*(1+len(edges))
    for end in range(22+h, len(logs)):
        j = end-h
        scale = mp.sqrt(22*total / ((energy[j]-energy[j-22])*h))
        terminal = prices[-1] * mp.exp(scale*mp.fsum(r[j:end]))
        paths.append(float(terminal))
        counts[bisect_left(edges, terminal)] += 1
    return dict(h=h, sigma=float(mp.sqrt(total)), paths=paths,
                mass=[n/len(paths) for n in counts])


def tree():
    # Recursive optimal stopping, cash dividend at t=.07, put K=100.
    dt = D(".25")/12
    u = mp.exp(D(".25")*mp.sqrt(dt))
    growth = mp.exp(D(".04")*dt)
    p = (growth-1/u)/(u-1/u)
    ex = D(".07")
    prepaid = 103-2*mp.exp(-D(".04")*ex)

    @cache
    def value(n, index):
        cash = 2*mp.exp(D(".04")*(n*dt-ex)) if n*dt < ex else 0
        exercise = max(0, 100-prepaid*u**index-cash)
        if n == 12:
            return exercise
        return max(exercise, (p*value(n+1,index+1)+(1-p)*value(n+1,index-1))/growth)
    return float(value(0,0))


def payoff():
    def price(s, v, elapsed):
        t = D(".25")-elapsed
        pv = 100*mp.exp(-D(".04")*t)
        width = v*mp.sqrt(t)
        d = mp.log(s/pv)/width
        return s*mp.ncdf(d+width/2)-pv*mp.ncdf(d-width/2)

    point = (103, D(".25"), 0)
    shock = D(".03")
    root = mp.findroot(lambda v: v-D(".2")-D(".08")*mp.diff(price, (103,v,0), (1,0,0))-shock, D(".27"))
    return dict(call=float(price(*point)), sticky=float(price(103,root,0)),
                crr=tree(), expiry=float(100*(max(103-100,0)-5)),
                vomma=float(50*shock**2*mp.diff(price,point,(0,2,0))),
                vanna=float(100*4*shock*mp.diff(price,point,(1,1,0))),
                charm=float(100*4*D(3)/365*mp.diff(price,point,(1,0,1))))


if __name__ == "__main__":
    prices = [100+((i*17+i*i*3) % 47-23)/10 for i in range(45)]
    ref = dict(edges=edges, surfaces=[surface(D(".25"),D(".06")), surface(D(".5"),D(".09"))],
               event=event(), prices=prices, physical=[physical(prices,h) for h in (2,5,7,10)],
               payoff=payoff())
    target = Path(__file__).resolve().parents[1] / "fixtures/opt_quant5_reference.json"
    target.write_text(json.dumps(ref, indent=2, allow_nan=False, sort_keys=True)+"\n",
                      encoding="utf-8", newline="\n")
