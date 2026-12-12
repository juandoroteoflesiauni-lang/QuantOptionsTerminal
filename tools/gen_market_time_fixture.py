"""Independent ET clock samples, with exchange states fixed at known schedule boundaries."""

from datetime import datetime
import json
from pathlib import Path
import sys
from zoneinfo import ZoneInfo


# UTC instants. Include both offsets, repeated local time, the shortened Friday
# after Thanksgiving and New York date rollover. No market data is queried.
CASES = (
    ("1970-01-01T00:00:00Z", "UNKNOWN"),
    ("2025-03-09T06:59:59Z", "CLOSED"),
    ("2025-03-09T07:00:00Z", "CLOSED"),
    ("2025-11-02T05:30:00Z", "CLOSED"),
    ("2025-11-02T06:30:00Z", "CLOSED"),
    ("2025-11-28T17:59:59Z", "RTH"),
    ("2025-11-28T18:00:00Z", "AFTER_HOURS"),
    ("2025-11-28T21:59:59Z", "AFTER_HOURS"),
    ("2025-11-28T22:00:00Z", "CLOSED"),
    ("2025-12-25T17:00:00Z", "CLOSED"),
    ("2026-03-06T14:30:00Z", "RTH"),
    ("2026-03-09T13:30:00Z", "RTH"),
    ("2026-05-25T16:00:00Z", "CLOSED"),
    ("2026-05-26T04:00:00Z", "CLOSED"),
    ("2026-05-26T07:59:59Z", "CLOSED"),
    ("2026-05-26T08:00:00Z", "PRE_MARKET"),
    ("2026-05-26T13:29:59Z", "PRE_MARKET"),
    ("2026-05-26T13:30:00Z", "RTH"),
    ("2026-05-26T19:45:00Z", "RTH"),
    ("2026-05-26T20:00:00Z", "AFTER_HOURS"),
    ("2026-05-26T23:59:59Z", "AFTER_HOURS"),
    ("2026-05-27T00:00:00Z", "CLOSED"),
    ("2029-01-03T15:30:00Z", "UNKNOWN"),
)

ny = ZoneInfo("America/New_York")
reference = []
for stamp, phase in CASES:
    instant = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    local = instant.astimezone(ny)
    reference.append({
        "utc": int(instant.timestamp()),
        "time": local.strftime("%H:%M:%S ET"),
        "datetime": local.strftime("%Y-%m-%d %H:%M:%S ET"),
        "phase": phase,
    })

data = (json.dumps(reference, indent=2) + "\n").encode()
if "--stdout" in sys.argv:
    sys.stdout.buffer.write(data)
else:
    (Path(__file__).resolve().parents[1] / "fixtures/market_time_reference.json").write_bytes(data)
