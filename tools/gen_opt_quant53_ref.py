"""Offline Q reference: exact rational quadrature and high-precision call derivatives."""
import argparse
import json
from decimal import Decimal as D, localcontext
from fractions import Fraction as Q
from pathlib import Path


def grid(knots, values, repaired):
    # Integrate linear interpolants by Simpson panels split at every root.
    def moments(y):
        pos = neg = moment = Q(0)
        for l, r, u, v in zip(knots, knots[1:], y, y[1:]):
            def f(x):
                return ((r-x)*u + (x-l)*v)/(r-l)
            cuts = [l, (l*v-r*u)/(v-u), r] if u*v < 0 else [l, r]
            for a, b in zip(cuts, cuts[1:]):
                for x, weight in [(a, 1), ((a+b)/2, 4), (b, 1)]:
                    term = (b-a)*weight*f(x)/6
                    pos += max(term, 0)
                    neg -= min(term, 0)
                    moment += x*term
        return pos, neg, moment

    x, y, z = [list(map(Q, seq)) for seq in (knots, values, repaired)]
    knots = x
    p, n, m = moments(y)
    a, b, _ = moments([v-u for u, v in zip(y, z)])
    return dict(strikes=list(map(float, x)), signed=list(map(float, y)), repaired=list(map(float, z)),
                positiveMass=float(p), negativeMass=float(n), firstMoment=float(m), repairL1=float(a+b))


def normal(x):
    # Integral of the exponential series on [0,x] for these bounded test strikes.
    pi = D("3.141592653589793238462643383279502884197169399375105820974944592307816406286208998628")
    t = s = x
    for i in range(1, 160):
        t *= -x*x/(2*i)
        s += t/(2*i+1)
    return D(".5") + s/(2*pi).sqrt()


def svi_case(a, b, rho, m, sigma):
    f = D(100)
    def call(k):
        x = (k/f).ln()-m
        sd = (a+b*(rho*x+(x*x+sigma*sigma).sqrt())).sqrt()
        d = (f/k).ln()/sd
        return f*normal(d+sd/2)-k*normal(d-sd/2)

    strikes = [75, 90, 100, 105, 130]
    signed = []
    h = D("1e-20")
    for k in map(D, strikes):
        signed.append(float((call(k+h)-2*call(k)+call(k-h))/(h*h)))
    def above(k):
        prob = (call(k-h)-call(k+h))/(2*h)
        return prob, call(k)+k*prob
    lo, hi = above(D(strikes[0])), above(D(strikes[-1]))
    return dict(grid=grid(strikes, signed, signed), leftMass=float(1-lo[0]),
                rightMass=float(hi[0]), leftMoment=float(f-lo[1]), rightMoment=float(hi[1]))


def build():
    return dict(grids=[grid([70, 74, 90, 100], [-.25, .125, -.125, 0], [0, .125, 0, 0]),
                       grid([80, 100, 130], [0, .04, 0], [.01, .02, .01]),
                       grid([10, 25, 38], [-1, -2, -3], [0, 0, 0])],
                skew=svi_case(D(".02"), D(".06"), D("-.25"), D(0), D(".18")),
                flat=svi_case(D(".01"), D(0), D(0), D(0), D(1)))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1]
                        / "fixtures/opt_quant53_reference.json")
    with localcontext() as ctx:
        ctx.prec = 90
        parser.parse_args().out.write_text(json.dumps(build(), allow_nan=False, indent=2)+"\n",
                                          encoding="utf-8", newline="\n")
