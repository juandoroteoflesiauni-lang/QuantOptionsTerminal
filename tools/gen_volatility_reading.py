"""Reconciled volatility readings, expiration isolation and signed structure tickets."""
from decimal import Decimal as D
from pathlib import Path
import json
import sys


def reading(iv, rv, sample, bucket):
    # Count observations below the selected IV directly. Extrema are the fixture's 10% and 50%.
    spread = D(iv) - D(rv) if iv and rv else None
    ranked = sample and spread is not None
    return dict(ivAtmActiveExpiryPct=iv, rvReferencePct=rv, vrpActiveExpiryPts=spread,
                ivRankActiveExpiry=(D(iv) - 10) * D('2.5') if ranked else None,
                ivPercentileActiveExpiry=20 * sum(x <= iv for x in [10, 20, 30, 40, 50]) if ranked else None,
                quintile=bucket)


# End prices in the fixture have asymmetric absolute changes. At each step,
# obtain the observation from the log-return interpolation.
curve = [[100 * ((D(end) / 100).ln() * (D(k) / 32).sqrt()).exp()
          for end in (80, 88, 114, 135)] for k in range(33)]
grid = [-3, -2, 0, 6, 7, 18]
queries = [-10, -3, -2.5, -1, 0.01, 3, 5, 6.5, 7, 10, 15, 60]
ledger = {
    "quotes": {
        "active": reading(30, 24, True, "HIGH"),
        "all": reading(12, 24, True, "VERY_LOW"),
        "absent": reading(40, 24, True, "EXTREME"),
        "flat": reading(24, 24, True, "NORMAL"),
        "empty": reading(None, None, False, None),
        "chainOnly": reading(35, 20, False, None),
        "noHistory": reading(35, None, False, None),
        "rv20": reading(35, 21, True, "HIGH"),
    },
    "curve": curve,
    "nearest": [[x, min(range(len(grid)), key=lambda i: abs(grid[i] - x))] for x in queries],
    # Market date, Q mean, implied rate, conversion edge, covered breakeven.
    # US refreshes only term-specific metrics. BYMA quotes a distinct distribution.
    "revalued": [((D(104).ln() + D(106).ln()) / 2).exp(), "ALL", 12],
    "scopes": [
        ["A", 100, D(".06"), 3, 95],
        ["A", 100, None, None, None],
        ["A", 100, D(".07"), None, None],
        ["A", 100, D(".07"), 0, 96],
        ["B", 102, D(".07"), 0, 96],
    ],
    "premiums": [D("4.5"), D("1.8")],
    "tickets": {
        "bull": [["C", 90, 1], ["C", 100, -1]],
        "bear": [["P", 100, 1], ["P", 90, -1]],
        "fly": [["C", 90, 1], ["C", 100, -2], ["C", 110, 1]],
        "ratio": [["P", 100, 1], ["P", 90, -2]],
    },
}
blob = (json.dumps(ledger, ensure_ascii=False, allow_nan=False, indent=2, default=float) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(blob)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "volatility_reading.json").write_bytes(blob)
