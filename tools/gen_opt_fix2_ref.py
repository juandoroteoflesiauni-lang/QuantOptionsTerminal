"""Independent OPT-FIX-2 checks. Only standard library, deterministic LF JSON."""
import json
from math import ceil, comb, exp, fsum, log, sqrt
from pathlib import Path
from statistics import NormalDist, quantiles

normal = NormalDist()
t = 30 / 365
r, q = 0.05, 0.02
forward = 100 * exp((r - q) * t)


def present_value(k, iv, side, *, tenor=t, rate=r, fwd=forward):
    """Integrate terminal intrinsic against the Gaussian shock, split at exercise."""
    sigma = iv * sqrt(tenor)
    z = (log(k / fwd) + sigma**2 / 2) / sigma
    a, b = (z, 12) if side == 1 else (-12, z)
    n = 4096
    step = (b - a) / n

    def integrand(x):
        terminal = fwd * exp(sigma * (x - sigma / 2))
        return side * (terminal - k) * normal.pdf(x)

    total = fsum((4 if i % 2 else 2) * integrand(a + i * step) for i in range(1, n))
    return exp(-rate * tenor) * step * (total + integrand(a) + integrand(b)) / 3


def delta(vol):
    time = 90 / 365
    return exp(-q * time) * normal.cdf((r - q + vol**2 / 2) * sqrt(time) / vol)


def vertical_edge(spot, rate, years, iv, long_k, short_k, debit):
    """Composite Simpson quadrature of the discounted digital, including puts."""
    lo, hi = sorted((long_k, short_k))
    distribution = NormalDist(log(spot) + (rate - iv**2 / 2) * years, iv * sqrt(years))
    n = 2048
    step = (hi - lo) / n
    integral = fsum((1 if j in (0, n) else 2 if j % 2 == 0 else 4)
                    * distribution.cdf(log(lo + j * step)) for j in range(n + 1)) * step / 3
    payout = integral if long_k > short_k else hi - lo - integral
    return (exp(-rate * years) * payout - debit) * 100 / (hi - lo)


def complete_density(core, raw_area, spot, rate, dividend, years):
    """Fit the forward by Newton on integrated linear basis functions."""
    fwd = spot * exp((rate - dividend) * years)
    discount = exp(-rate * years)
    nodes = [dict(node) for node in core]
    if raw_area < .995:
        for wing, sign in [(core[0], -1), (core[-1], 1)]:
            vol = wing["iv"] * sqrt(years)
            law = NormalDist(log(fwd) - vol**2 / 2, vol)
            start = (log(wing["strike"]) - law.mean) / vol
            span = max(1, 9 + vol - sign * start)
            count = min(512, ceil(16 * span))
            for j in range(1, count + 1):
                z = start + sign * span * j / count
                k = exp(law.mean + law.stdev * z)
                density = law.pdf(log(k)) / k
                tail = normal.cdf(-z)
                nodes.append(dict(strike=k, iv=wing["iv"], rawDensityQ=density,
                                  dCdK=-discount * tail, d2CdK2=discount * density,
                                  callPrice=discount * (fwd * normal.cdf(vol - z) - k * tail)))
        nodes.sort(key=lambda node: node["strike"])

    strikes = [node["strike"] for node in nodes]
    logs = [log(x / fwd) for x in strikes]

    def basis(order, center):
        # Integrate (K-center)^order against each triangular hat by binomial expansion.
        weights = [0.] * len(nodes)
        for i, (a, b) in enumerate(zip(strikes, strikes[1:])):
            for j in range(order + 1):
                term = comb(order, j) * (a - center)**(order - j) * (b - a)**(j + 1)
                weights[i] += term / ((j + 1) * (j + 2))
                weights[i + 1] += term / (j + 2)
        return weights

    residual = basis(1, fwd)
    alpha = 0.
    for _ in range(32):
        values = [node["rawDensityQ"] * exp(alpha * x) for node, x in zip(nodes, logs)]
        terms = [a * b for a, b in zip(values, residual)]
        update = fsum(terms) / fsum(a * b for a, b in zip(terms, logs))
        if abs(update) < 1e-14:
            break
        alpha -= update
    else:
        raise ArithmeticError("forward constraint failed")

    def moment(order, center):
        return fsum(y * w for y, w in zip(values, basis(order, center)))

    area = moment(0, 0)
    mean = moment(1, 0) / area
    variance = moment(2, mean) / area
    std = sqrt(variance)
    cdf = 0.
    for i, node in enumerate(nodes):
        node["densityQ"] = values[i] / area
        if i:
            cdf += (values[i-1] + values[i]) * (strikes[i] - strikes[i-1]) / (2 * area)
        node["probAboveQ"] = max(0., 1 - cdf)
    return dict(status="OK", rawArea=raw_area, normalizedArea=1., meanQ=mean,
                varianceQ=variance, stdDevQ=std, skewnessQ=moment(3, mean) / area / std**3,
                excessKurtosisQ=moment(4, mean) / area / std**4 - 3, nodes=nodes)


if __name__ == "__main__":
    h = 0.0001
    vanna = (delta(.2 - 2*h) - 8*delta(.2 - h) + 8*delta(.2 + h) - delta(.2 + 2*h)) / (12*h)
    ratios = [log(x) for x in [1, 1, 1, 2, 10]]
    quartiles = quantiles(ratios, method="inclusive")
    put_pv = present_value(90, .28, -1) - present_value(95, .23, -1)
    values = {
        # Immediate exercise is a lower bound for the American premium over European PV.
        "exerciseAdvantage": 40 - present_value(140, .2, -1, rate=.1, fwd=100 * exp(.1*t)),
        "flow": (50000 - 1) / 50001,
        "forwardPin": min([99, 102], key=lambda strike: abs(strike - 102)),
        "pin": max([99, 102], key=lambda k: normal.pdf((k - 100) / (20 * sqrt(5 / 365)))),
        "vex": -vanna * 100 * 10 * exp(-.4 * log(3)),
        "pain": min([90, 110], key=lambda s: 10 * (s - 90) + 100 * (110 - s)),
        "flip": min([85, 101], key=lambda k: abs(k - 100)),
        "score": (ratios[-1] - quartiles[1]) * 2 * normal.inv_cdf(.75) / (quartiles[2] - quartiles[0]),
        "return": log(103 / 100) - r * 4 / 365,
        "mass": normal.cdf(12) - normal.cdf(-12),
        "forward": forward,
        "rr": 28 - 23,
        "dual": 25 - 19,
        "callEdge": 20 * (present_value(100, .20, 1) - present_value(105, .20, 1) - 1.5),
        "skewEdge": 20 * (present_value(100, .20, 1) - present_value(105, .22, 1) - 1.5),
        "putEdge": 20 * (-put_pv - 1.5),
        "ratio": max(100 * (2*max(90-s, 0) - max(95-s, 0) + 2 - 2*.7) for s in range(151)),
        "mtf": [3/4, 4/4],
    }
    for market, vat in [("US", 0), ("AR", .21)]:
        credit = 1.9 - .8 - (1.9 + .8) * .002 * (1 + vat)
        values[market] = credit + put_pv
        be = 95 - credit
        sigma = (.23 + credit * .01) * sqrt(t)
        values[market + "Pop"] = 1 - normal.cdf((log(be / forward) + sigma**2 / 2) / sigma)

    path = Path(__file__).resolve().parents[1] / "fixtures" / "opt_fix2_reference.json"
    path.write_text(json.dumps(values, allow_nan=False, sort_keys=True, indent=2) + "\n",
                    encoding="utf-8", newline="\n")
