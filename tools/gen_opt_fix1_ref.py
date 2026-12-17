"""OPT-FIX-1. Independent continuous-carry, lattice and calendar references."""
import argparse
import hashlib
import json
import math
from datetime import datetime
from decimal import Decimal as D, localcontext
from functools import cache
from pathlib import Path

OUT = Path(__file__).resolve().parents[1] / "fixtures/opt_fix1_reference.json"


def higher(yield_rate):
    # Differentiate the density-based gamma and vega in extended precision.
    with localcontext() as ctx:
        ctx.prec = 60
        s, k, t, v, r, q = map(D, ("103", "97", ".65", ".27", ".04", yield_rate))
        pi = D("3.14159265358979323846264338327950288419716939937510")

        def sensitivities(x=s, time=t, vol=v):
            width = vol * time.sqrt()
            z = ((x / k).ln() + (r - q) * time) / width + width / 2
            density = (-q * time - z * z / 2).exp() / (2 * pi).sqrt()
            return density / (x * width), density * x * time.sqrt()

        h = D("1e-16")
        def derivative(key, center, component=0):
            return float(sum(i * sensitivities(**{key: center + i*h})[component]
                             for i in (-1, 1)) / (2*h))

        return dict(vomma=derivative("vol", v, 1), speed=derivative("x", s),
                    zomma=derivative("vol", v), color=-derivative("time", t))


def lattice(s, t, r, v, cash):
    # Recursive optimal stopping with discounted Arrow-Debreu state prices.
    n, q, side = (12, 0, 1) if cash else (200, -.02, -1)
    dt = t / n
    m = v * math.sqrt(dt)
    up = (math.exp(-q*dt) - math.exp(-r*dt-m)) / (2*math.sinh(m))
    down = math.exp(-r*dt) - up
    prepaid = s - sum(d["amount"] * math.exp(-r*d["time"]) for d in cash)

    @cache
    def value(i, height):
        remaining = sum(d["amount"] * math.exp(r*(i*dt-d["time"]))
                        for d in cash if d["time"] > i*dt)
        exercise = side * (prepaid * math.exp(m*height) + remaining - 100)
        if i == n:
            return max(0, exercise)
        return max(exercise, up*value(i+1, height+1) + down*value(i+1, height-1))

    result = value(0, 0)
    value.cache_clear()
    return result


def tree_greeks(cash):
    # Tensor products of one-dimensional central derivative operators.
    point = (100, .5, .04, .25)
    steps = (2, .01, .01, .05)
    weights = {1: [(-1, -.5), (1, .5)], 2: [(-1, 1), (0, -2), (1, 1)],
               3: [(-2, -.5), (-1, 1), (1, -1), (2, .5)]}

    @cache
    def diff(orders, x=point):
        if not orders:
            return lattice(*x, cash)
        axis, order = orders[0]
        h = steps[axis]
        return math.fsum(w*diff(orders[1:], x[:axis]+(x[axis]+i*h,)+x[axis+1:])
                         for i, w in weights[order]) / h**order

    ds, dt, dr, dv, gamma = (0, 1), (1, 1), (2, 1), (3, 1), (0, 2)
    return dict(price=diff(()), delta=diff((ds,)), gamma=diff((gamma,)),
                theta=-diff((dt,)), rho=diff((dr,)), vega=diff((dv,)),
                vanna=diff((ds, dv)), charm=-diff((ds, dt)), vomma=diff(((3, 2),)),
                speed=diff(((0, 3),)), zomma=diff((gamma, dv)), color=-diff((gamma, dt)))


def reference():
    cash = [{"time": .19, "amount": 3}, {"time": .38, "amount": 1.5}]
    forwards = []
    for t in (.5, 1/365):
        f = 102 * math.exp(.03*t)
        put = 7
        forwards.append(dict(t=t, forward=f, call=put+(f-105)*math.exp(-.05*t), put=put))
    def epoch(iso):
        return int(datetime.fromisoformat(iso).timestamp())
    times = [epoch("2025-01-17T09:30-05:00"), epoch("2025-04-16T09:00-04:00"),
             epoch("2025-04-16T16:00-04:00"), epoch("2025-07-03T13:00-04:00"),
             epoch("2025-04-16T10:39-04:00")]
    factor = math.exp(.25 * math.sqrt(.5 / 200))
    h = 50 * (factor**2 - factor**-2)
    mesh_gamma = math.fsum(w*lattice(100+i*h, .5, .04, .25, [])
                           for i, w in [(-1, 1), (0, -2), (1, 1)]) / h**2
    return dict(meshGamma=mesh_gamma, forwards=forwards, bsm=higher(".013"), black=higher(".04"),
                put=tree_greeks([]), cash=tree_greeks(cash), dividends=cash, times=times,
                moves=[100*.4*math.sqrt(hours/8760) for hours in (5.35, 4, 1)],
                continuation=dict(delta=math.exp(-.012*.0005),
                                  rho=.0005*580*math.exp(-.043*.0005),
                                  theta=.012*600*math.exp(-.012*.0005)-.043*580*math.exp(-.043*.0005),
                                  charm=.012*math.exp(-.012*.0005)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    check = parser.parse_args().check
    raw = (json.dumps(reference(), indent=2, allow_nan=False) + "\n").encode()
    if check:
        if OUT.read_bytes() != raw:
            raise SystemExit("FAIL: fixture differs")
    else:
        OUT.write_bytes(raw)
    print("OK", OUT.name, "SHA-256", hashlib.sha256(raw).hexdigest())
