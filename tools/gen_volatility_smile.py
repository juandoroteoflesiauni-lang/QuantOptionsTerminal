"""Pre-sorted contract ledger and independent Decimal interpolation of chart anchors."""
from decimal import Decimal as D
from pathlib import Path
import json
import sys


def scale(a, b, ticks, observations, digits):
    # Tabulated endpoints include padding already for the single-valued series.
    lo, hi = D(ticks[0]), D(ticks[-1])
    positions = []
    for text in observations:
        v = D(text)
        left, right = hi - v, v - lo
        positions.append((left * a + right * b) / (left + right))
    return dict(positions=positions, ticks=[D(t) for t in ticks], digits=digits)


ledger = {
    "smiles": {
        "MONEYNESS": [[88, -12, 29.1], [93, -7, 22], [100, 0, None], [104, 4, 19.3], [107, 7, 20]],
        "STRIKE": [[88, 88, 29.1], [93, 93, 22], [100, 100, None], [104, 104, 19.3], [107, 107, 20]],
        "DELTA": [[93, -.21, 22], [100, 0, None], [107, .17, 20]],
    },
    "scales": {
        "moneyness": scale(56, 756, ["-12", "-7", "-2", "3", "8"], ["0", "-12", "7"], 1),
        "iv": scale(192, 12, ["18", "21", "24", "27", "30"], ["19.3", "22", "29.1"], 1),
        "flat": scale(40, 240, ["27", "29", "31"], ["29"], 1),
        "delta": scale(50, 550, ["-0.21", "-0.115", "-0.02", "0.075", "0.17"], ["-0.21", "0", "0.17"], 2),
        "strike": scale(50, 625, ["5000", "5000.025", "5000.05"], ["5000.01", "5000.04"], 3),
    },
}
blob = (json.dumps(ledger, default=float, allow_nan=False, indent=2) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(blob)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "volatility_smile.json").write_bytes(blob)
