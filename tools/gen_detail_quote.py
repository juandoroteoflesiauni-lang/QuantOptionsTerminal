"""Hand checked observations, independent of rendering or the runtime bridge."""
from pathlib import Path
import json

old = {"price": 630.25, "asOf": 1779824650, "change": -0.03}
recent = {"price": 631.50, "asOf": 1779824700, "change": 0.12, "extended": True}
close = {"price": 628.25, "asOf": 1779824701}
none = {"price": None, "asOf": 1779824702}
invalid = {"price": 0, "asOf": 1779824712}
ms = {"price": 600.45, "asOf": 1779824700000}
cases = [
    (old, recent, close, "snapshot", recent),
    (recent, old, close, "stream", recent),
    (old, none, close, "stream", old),
    (none, old, close, "snapshot", old),
    (invalid, none, close, "bars", close),
    (ms, old, close, "snapshot", old),
    (none, none, ms, "bars", {"price": 600.45, "asOf": None}),
    (recent, {**old, "asOf": recent["asOf"]}, close, "snapshot", {**old, "asOf": recent["asOf"]}),
    (invalid, none, none, None, {"price": None, "asOf": None}),
]
records = [{"stream": a, "snapshot": b, "bars": c, "source": src,
            "expected": {"change": None, "extended": False, **reading}}
           for a, b, c, src, reading in cases]
target = Path(__file__).resolve().parents[1] / "fixtures" / "detail_quote.json"
target.write_bytes((json.dumps(records, indent=2) + "\n").encode())
