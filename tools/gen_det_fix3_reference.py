"""DET-FIX-3. Independent exact geometry and high precision DR-7 examples."""
from decimal import Decimal as D, getcontext
from fractions import Fraction as Q
import json
from pathlib import Path

getcontext().prec = 50
categories = ("AMT_VOLUME_PROFILE", "MICROSTRUCTURE_FVG_FOB", "OPTIONS_DEALER")


def cluster(prices, weights, radius):
    # Predefined single clusters. Expand integral weights rather than a running centroid.
    sample = [Q(str(x)) for x, w in zip(prices, weights, strict=True) for _ in range(w)]
    center = sum(sample) / len(sample)
    extent = max(max(sample) - center, center - min(sample))
    radius_price = Q(str(radius)) * 2
    assert extent <= radius_price
    # Normalized shares 2/3 diversity, 2/9 compactness, 1/9 density.
    diversity, density = {2: (Q(2, 3), Q(1, 3)), 3: (1, Q(2, 3)), 4: (1, 1)}[len(prices)]
    score = 100 * (6 * diversity + 2 * (radius_price - extent) / radius_price + density) / 9
    levels = [dict(name=str(i), category=categories[i % 3], price=x, weight=weights[i])
              for i, x in enumerate(prices)]
    return dict(levels=levels, radius=radius, centroid=float(center), strength=float(score),
                expectedReaction="MAGNET_NEUTRAL", triggerAligned=False, triggerBonus=0)


def participation(x):
    # tanh from its exponential identity
    return float(1 - 2 / ((2 * x).exp() + 1))


def observation(kind, price, side):
    if kind == "avwap":
        f3 = dict(primaryAvwapPrice=price, primaryAvwapPolarity="LONG" if side > 0 else "SHORT")
    elif kind in ("poc", "vah", "val", "hvn"):
        f3 = dict(volumeProfile={"hvnPrices": [price]} if kind == "hvn" else {kind: price})
    else:
        f3 = dict(sessionLevels={kind: price})
    distance = D(str(price)) - 100
    # ATR=2, sigma=1.5 price units. F1 alone contributes a positive vote.
    return dict(kind=kind, f3=f3, strength=float((-distance**2 / D("4.5")).exp()),
                direction=0, bullish=1, bearish=0)


data = dict(
    clusters=[cluster([99, 99.4], [1, 3], .15), cluster([100, 100, 100, 100], [1]*4, .15),
              cluster([101, 101.1, 101.3], [1, 2, 1], .15), cluster([99.5, 100.5], [1, 1], .35)],
    observations=[observation(k, 100 + side * .75, side) for side in (-1, 1)
                  for k in ("pdh", "pdl", "pdc", "ibh", "ibl", "pmh", "pml", "poc", "vah", "val", "hvn", "avwap")],
    participation=[dict(rvolZ=2, strength=participation(D("0.8"))),
                   dict(rvolZ=-1, strength=0), dict(vwmaDeltaAtr=3, strength=participation(D("1.5")))],
)
target = Path(__file__).resolve().parents[1] / "fixtures/det_fix3_reference.json"
target.write_text(json.dumps(data, indent=2, allow_nan=False) + "\n", encoding="utf8", newline="\n")
