"""Civil time labels derived from IANA clocks, independent of QOT calendar code."""
import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")
AR = ZoneInfo("America/Argentina/Buenos_Aires")

# Exchange opening and closing times belong to the local schedule on each example date.
samples = [
    ("2025-01-08T15:27:00Z", 11, 0, 17),
    ("2025-09-15T18:21:30Z", 10, 30, 17),
    ("2026-03-06T14:30:00Z", 10, 30, 17),
    ("2026-03-09T13:30:00Z", 10, 30, 17),
    ("2026-05-26T19:45:00Z", 10, 30, 17),
    ("2026-05-27T00:01:00Z", 10, 30, 17),
]
rows = []
for iso, opening_hour, opening_minute, closing_hour in samples:
    instant = datetime.fromisoformat(iso)
    ny = instant.astimezone(NY)
    ar = instant.astimezone(AR)
    opening = ar.replace(hour=opening_hour, minute=opening_minute).astimezone(NY)
    closing = ar.replace(hour=closing_hour, minute=0).astimezone(NY)
    pin = ar.replace(hour=15, minute=30).astimezone(NY)
    rows.append({
        "time": int(instant.timestamp()),
        "cursor": ny.strftime("%d/%m %H:%M ET"),
        "ticks": [ny.strftime(code) for code in ("%Y", "%m/%y", "%d/%m", "%H:%M", "%H:%M:%S")],
        "pin": pin.strftime("%H:%M ET"),
        "session": opening.strftime("%H:%M") + "–" + closing.strftime("%H:%M ET"),
    })

target = Path(__file__).resolve().parents[1] / "fixtures" / "chart_time_et_reference.json"
target.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
