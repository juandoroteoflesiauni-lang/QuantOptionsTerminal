"""Independent interval cuts and hand-settled option examples for Cadena completa."""
from bisect import bisect_left, bisect_right
from decimal import Decimal as D
import json
from pathlib import Path
import sys

# Predetermined interval endpoints around 100 for a single five-point move.
# The extra strikes exercise the inclusive edges and the 1e-9 comparison guard.
strikes = list(map(D, "80 90 92.5 94.999999998 94.9999999995 95 98 102 105 105.0000000005 105.000000002 107.5 110 120".split()))
guard = D("1e-9")


def interval(low, high):
    first = bisect_left(strikes, D(low) - guard)
    end = bisect_right(strikes, D(high) + guard)
    return list(range(first, end))


all_indices = list(range(len(strikes)))
windows = {
    "all": [all_indices, 98, True],
    "one": [interval("95", "105"), 98, True],
    "oneHalf": [interval("92.5", "107.5"), 98, True],
    "two": [interval("90", "110"), 98, True],
    "emptyBand": [[], None, True],
    "unknownWidth": [all_indices, 102, False],
    "unknownSpot": [all_indices, None, False],
    "zeroSpot": [all_indices, None, False],
    "invalidBases": [[0, 1, 2, 3], 105, False],
    "emptyChain": [[], None, True],
}
# Intrinsic settlement and turnover percentages for individual trades.
sides = {
    "callITM": [D("14.25"), D(500)/3],
    "putITM": [D("5.75"), D(300)/7],
    "putOTM": [0, 0],
    "callOTM": [0, 100],
    "zeroOi": [0, None],
    "missingLots": [10, None],
    "invalidOi": [10, None],
    "negativeLots": [0, None],
    "unknownSpot": [None, 25],
    "invalidStrike": [None, 200],
}
blob = (json.dumps(dict(strikes=strikes, windows=windows, sides=sides, ratios=[0, D(20)/11, -5, None, None, None]), default=float, allow_nan=False, indent=2) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(blob)
else:
    (Path(__file__).resolve().parents[1] / "fixtures" / "chain_reading.json").write_bytes(blob)
