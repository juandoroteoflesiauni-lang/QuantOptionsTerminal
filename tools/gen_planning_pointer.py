"""Project known SVG points forward using exact rational arithmetic."""
import json
from fractions import Fraction as F
from pathlib import Path

samples = []
for name, frame, transform, point in [
    ("desktop", (7, 25, 1024, 430), (1, 0, 0, 1, 19, 25), (642, 182)),
    ("nested_scroll", (-87, -115, 774, "322.5"), (".75", 0, 0, ".75", -75, -115), (725, 290)),
    ("zoom_dpr2", (121, 42, 1270, "537.5"), ("1.25", 0, 0, "1.25", 131, 42), ("323.36", 14)),
    ("phone", (9, 200, 372, "154.8"), (".36", 0, 0, ".36", 15, 200), (884, 388)),
    ("folded_panel", (18, 90, 1480, 620), ("1.4", 0, 0, "1.4", 58, 99), ("631.25", "58.125")),
    ("shear", (0, 0, 1000, 650), (".84", ".1", "-.025", ".95", 52, 95), (770, 312)),
    ("quarter_turn", (8, 12, 444, 1024), (0, 1, -1, 0, 445, 24), (578, 269)),
]:
    left, top, width, height = map(F, frame)
    a, b, c, d, e, f = map(F, transform)
    x, y = map(F, point)
    screen_x = a * x + c * y + e
    screen_y = b * x + d * y + f
    samples.append({
        "name": name,
        "frame": dict(zip(("left", "top", "width", "height"), map(float, frame))),
        "matrix": dict(zip("abcdef", map(float, transform))),
        "clientX": float(screen_x), "clientY": float(screen_y),
        "x": float(x), "y": float(y),
        "anchorX": float((screen_x - left) / width),
        "anchorY": float((screen_y - top) / height),
    })

# Explicit examples from the existing map's price grid and day selection.
pricing = [
    ("AR", 4942.5, 7096, 7, 1.4, False, 10, 7100, 7),
    ("AR", 4942.5, 5095, 7, 3.5, True, 10, 5100, 4),
    ("AR", 999, 1019.2, 15, 0, True, 1, 1019, 1),
    ("AR", 1000, 999, 30, 32, True, 10, 1000, 30),
    ("US", 705.29, 678.4, 5, 0.5, False, 1, 678, 5),
    ("US", 1425.2, 1433.9, 31, 12.25, True, 1, 1434, 12),
    ("US", 49, 50.25, 1, 0.1, True, 0.5, 50.5, 1),
    ("US", 50, 49.75, 7, 5.8, True, 1, 50, 6),
]
columns = ("market", "spot", "price", "days", "elapsed", "before", "step", "target", "day")
fixture = {"geometry": samples, "pricing": [dict(zip(columns, row)) for row in pricing]}
target = Path(__file__).resolve().parents[1] / "fixtures" / "planning_pointer.json"
target.write_bytes((json.dumps(fixture, indent=2, allow_nan=False) + "\n").encode("utf8"))
