"""Independent SVI sign witnesses and analytic sufficient bounds. No market data."""
import argparse
import json
from decimal import Decimal as D, localcontext
from math import inf, nextafter
from pathlib import Path


def smile(a=.04, b=.03, m=0., rho=0., sigma=.04):
    return dict(a=a, b=b, m=m, rho=rho, sigma=sigma)


def values(s, k):
    # Decimal(float) preserves the *actual* binary64 inputs, including adjacent floats.
    a, b, m, rho, sigma = map(D, (s[x] for x in ("a", "b", "m", "rho", "sigma")))
    z = D(k) - m
    radius = (z*z + sigma*sigma).sqrt()
    w = a + b*(rho*z + radius)
    first = b*(rho + z/radius)
    second = b*sigma*sigma / radius**3
    g = (1-D(k)*first/(2*w))**2 - first**2*(1/w+D(".25"))/4 + second/2
    return w, g


def fixtures():
    n = smile()
    near = smile(a=.125, b=.125, sigma=.5)
    tangent = smile(a=.0625, b=.25, sigma=.5)
    cases = []
    for name, s, t, k in [
        ("underflow", smile(b=.06, sigma=1e-170), smile(b=0., sigma=1.), 1),
        ("one ulp", n, smile(b=nextafter(.03, 0.)), 1),
        ("left wing", n, smile(a=10., rho=.1), -10000),
        ("right wing", n, smile(a=10., rho=-.1), 10000),
        ("inside", near, {**tangent, "a": nextafter(.0625, 0.)}, 0),
        ("shifted trough", n, smile(m=.5), .5),
        ("same asymptotic slope", smile(sigma=.5), smile(sigma=.25), 0),
    ]:
        diff = values(t, k)[0] - values(s, k)[0]
        assert diff < 0
        cases.append(dict(name=name, near=s, far=t, expected=False, k=k, delta=str(diff)))

    # Reverse triangle inequality bounds changes of the Euclidean radius globally.
    # For equal centres the smallest radius is sigma, attained at the centre.
    for name, s, t in [
        ("identity", n, n),
        ("parallel", n, smile(a=.05)),
        ("one ulp higher", n, smile(b=nextafter(.03, inf))),
        ("tangent", near, tangent),
        ("wider", n, smile(sigma=.05)),
        ("shift covered", n, smile(m=.125, a=.06)),
        ("skew covered", n, smile(b=.0625, rho=-.5)),
    ]:
        a, b, m, r, v = map(D, s.values())
        A, B, M, R, V = map(D, t.values())
        assert r == 0 and V >= v
        margin = B*(1-abs(R))-b
        assert margin >= 0 and A-a + margin*V >= b*abs(M-m)
        cases.append(dict(name=name, near=s, far=t, expected=True))

    butterflies = []
    for s in [n, near, smile(b=0.), smile(b=.03, sigma=1e-170), smile(a=1., b=.25)]:
        # For symmetric centred smiles 0 <= k*w'/w <= 1, w'' >= 0.
        assert s["rho"] == s["m"] == 0 and D(s["b"])**2*(1/D(s["a"])+D(".25")) < 1
        butterflies.append(dict(s=s, expected=True))
    for s, k in [(smile(b=1.4, sigma=.01), .1), (smile(b=.8, rho=-.4, m=.2), -.25),
                 (smile(a=.001, b=.5, sigma=1e-170), -.01)]:
        g = values(s, k)[1]
        assert g < 0
        butterflies.append(dict(s=s, expected=False, k=k, g=str(g)))
    return dict(calendar=cases, butterfly=butterflies)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[1]
                        / "fixtures/opt_quant52_reference.json")
    with localcontext() as ctx:
        ctx.prec = 400
        parser.parse_args().out.write_text(
            json.dumps(fixtures(), indent=2, allow_nan=False)+"\n", encoding="utf-8", newline="\n")
