"""Independent acceptance matrix for planning drafts (stdlib, no market access)."""
import json
from decimal import Decimal
from pathlib import Path

# The contracts are an explicit record of a ratio calendar: each unit pays two
# near calls and sells one deferred call. All amounts are provided per share.
legs = [
    dict(side=1, type="C", K=100, ratio=2, premium=3.125, iv=.2875, code="C1",
         delta=.41, thetaDay=-.025, expiryCode="MAR", expiryLabel="20 mar", days=18),
    dict(side=-1, type="C", K=105, ratio=1, premium=2.625, iv=.301, code="C2",
         delta=.36, thetaDay=-.016, expiryCode="APR", expiryLabel="17 abr", days=46),
]
reference = {
    "units": 7, "legs": legs,
    "editor": [
        dict(side="Compra", type="Call", strike=100, qty=14, premium=3.125,
             iv=float(Decimal("28.75")), delta=.41, theta=-.025, expiryCode="MAR", expiryLabel="20 mar", days=18),
        dict(side="Venta", type="Call", strike=105, qty=7, premium=2.625,
             iv=float(Decimal("30.1")), delta=.36, theta=-.016, expiryCode="APR", expiryLabel="17 abr", days=46),
    ],
    "scopes": [
        ["AR:GGAL", "MAR", 250000], ["US:GGAL", "MAR", 2500],
        ["AR:GGAL", "APR", 250000], ["US:SPY", "MAR", 2500],
    ],
    # Expected outcomes enumerated independently of the reducer.
    "capital": [
        ["1000", 1000, 1000], ["100", 1000, None], ["50,00", 50, None],
        ["50", 50, 50], ["2e3", 1000, None], ["", 50, None], ["-75", 50, None],
        ["9007199254740992", 50, None], ["50.00", 50, None],
    ],
    "hedge": [
        [700, 50, 14], [-9, 1, 9], [0, 1, None], [None, 10, None], [1, None, None],
        [128.2, 1, 128], [8, 0, None], [1, 40, None], [12, -1, None],
    ],
    "paths": [
        ["offer", 14, False, False],
        ["offer edit offer", 9, True, True],
        ["edit offer keep", 9, True, False],
        ["edit offer replace", 14, False, False],
        ["edit replace", 9, True, False],
        ["edit offer delete offer", 14, False, False],
        ["edit offer edit", 9, True, False],
        ["edit offer empty", 9, True, True],
        ["edit delete", None, False, False],
    ],
}
target = Path(__file__).resolve().parents[1] / "fixtures" / "planning_draft.json"
target.write_bytes((json.dumps(reference, indent=2, ensure_ascii=False, allow_nan=False) + "\n").encode())
