"""Independent OPT-QUANT-5.5 oracle. Python stdlib, ACT/365, prices per share."""
from functools import cache
import json
from math import erfc, exp, log, sqrt
from pathlib import Path

cut = 1736197200
year = 365 * 86400
r = .05
T = 30 / 365


def normal(x):
    return erfc(-x / sqrt(2)) / 2


def delta(s, k, vol, t):
    return normal((log(s / k) + (r + vol**2 / 2) * t) / (vol * sqrt(t)))


def call(s, k, vol, t):
    z = (log(s / k) + (r - vol**2 / 2) * t) / (vol * sqrt(t))
    return s * normal(z + vol * sqrt(t)) - k * exp(-r * t) * normal(z)


def shifted_smile():
    # Invert the delta equation by bracketing the shifted volatility.
    lo, hi = .22, .24
    a, b = delta(100, 100, .20, T), delta(100, 90, .22, T)
    for _ in range(70):
        v = (hi + lo) / 2
        d = delta(102, 100, v, 27 / 365)
        if v > .22 + .02 * (d - a) / (b - a):
            hi = v
        else:
            lo = v
    return call(102, 100, v, 27 / 365)


def american_put(elapsed):
    # Recursive Snell envelope over up-count, with prepaid forward stripped of cash.
    n = 200
    dt = (30 * 86400 - elapsed) / year / n
    ex = (960001 - elapsed) / year
    u = exp(.2 * sqrt(dt))
    p = (exp(r * dt) * u - 1) / (u*u - 1)

    def cash(i):
        return 2 * exp(r * (i * dt - ex)) if i * dt < ex else 0

    @cache
    def node(i, j):
        spot = (100 - cash(0)) * u**j / u**(i-j) + cash(i)
        exercise = max(100 - spot, 0)
        if i == n:
            return exercise
        return max(exercise, (node(i+1, j) * (1-p) + node(i+1, j+1) * p) / exp(r * dt))

    return node(0, 0)


data = dict(floors={k: max(100-k*exp(-r*T), 0) for k in (90, 100, 110)},
            cut=cut, expiry=cut+30*86400, ex=cut+960001,
            cash=[american_put(t) for t in (0, 960000, 960001)],
            early=100-50, europeanPut=call(50, 100, .2, T)+100*exp(-r*T)-50,
            base=call(100, 100, .20, T), shifted=shifted_smile(),
            fixed=call(102, 100, .22, 27/365),
            calendar=call(102, 100, .30, (86400-361)/year)-2,
            front=call(100, 100, .20, 361/year),
            grid=[[100*(call(100+i, 100, .2+j/100, 27/365)-2)
                   for i in (-2, -1.33, -.67, 0, .67, 1.33, 2)]
                  for j in range(-15, 16, 5)])
path = Path(__file__).resolve().parents[1] / "fixtures/opt_quant55_reference.json"
path.write_text(json.dumps(data, indent=2, allow_nan=False)+"\n", encoding="utf8", newline="\n")
