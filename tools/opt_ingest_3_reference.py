"""Offline oracle using explicit exchange sessions and event instants."""
from datetime import UTC, date, datetime
from itertools import product
import json
from pathlib import Path


def seconds(day, hour):
    return int(datetime.fromisoformat(day).replace(hour=hour, tzinfo=UTC).timestamp())


friday = "2026-03-06"
monday = "2026-03-09"
expiry = seconds(monday, 20)
# Explicit sessions across the US DST change and the US Memorial Day holiday.
cases = [
    (friday, monday, "US", [monday]),
    (friday, monday, "AR", [monday]),
    (friday, friday, "US", []),
    ("2026-05-22", "2026-05-26", "US", ["2026-05-26"]),
    ("2026-03-23", "2026-03-25", "AR", ["2026-03-25"]),
]
pairs = list(product(range(68, 133), ("call", "put")))
fixture = {
    "asOf": seconds(friday, 18),
    "date": monday,
    "expiry": expiry,
    "sessions": [
        {"asOf": seconds(start, 18), "date": end, "market": market,
         "count": len(sessions), "calendar": (date.fromisoformat(end) - date.fromisoformat(start)).days}
        for start, end, market, sessions in cases
    ],
    "earnings": [
        {"time": label, "inside": seconds(monday, hour) <= expiry}
        for label, hour in (("bmo", 12), ("dmh", 16), ("amc", 21))
    ],
    "strikes": sorted(set(k for k, _ in pairs)),
    "preview": sorted(set(k for k, _ in pairs if 88 <= k < 112)),
    "fullCount": len(pairs),
    "missing": "N/D",
}
out = Path(__file__).resolve().parents[1] / "fixtures" / "opt_ingest_3.json"
out.write_text(json.dumps(fixture, allow_nan=False, sort_keys=True, indent=2) + "\n", encoding="utf8", newline="\n")
