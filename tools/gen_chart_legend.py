"""Independent es-AR decimal reference, with example values in the instrument's own units."""
import json
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path

examples = [
    ("719.392920", 2), ("728.028533", 2), ("748.919900", 2), ("735.336850", 2),
    ("4942.500000", 2), ("0.98571", 4), ("0.0023217", 6), ("0", 2), ("1.005", 2),
    ("0.01000", 4), ("1.0", 2), ("2499555.125", 2),
]
cases = []
for raw, precision in examples:
    amount = Decimal(raw).quantize(Decimal(1).scaleb(-precision), rounding=ROUND_HALF_UP)
    displayed = format(amount, ",f").translate(str.maketrans({".": ",", ",": "."}))
    cases.append({"value": float(raw), "display": displayed})
cases.append({"value": None, "display": "—"})
fixture = {"prices": cases, "colors": ["#38BDF8", "#8B7CF6", "#F5B544", "#FF5468"]}
target = Path(__file__).resolve().parents[1] / "fixtures" / "chart_legend.json"
target.write_bytes((json.dumps(fixture, ensure_ascii=False, indent=2) + "\n").encode("utf8"))
