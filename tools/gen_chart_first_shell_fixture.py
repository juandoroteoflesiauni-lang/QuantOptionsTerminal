"""Independent layout targets and deterministic local-only bars for Playwright."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal
import json
from pathlib import Path
from zoneinfo import ZoneInfo
import sys


def make_bars(start, step, count):
    bars = []
    price = Decimal("7410")
    for index in range(count):
        # A bounded path with both colors, so Canvas paint is observable in the browser.
        move = Decimal((index * 19) % 43 - 19)
        close = price + move
        when = start + index * step
        bars.append({
            "time": int(when.timestamp()),
            "date": when.date().isoformat(),
            "open": float(price),
            "high": float(max(price, close) + 9),
            "low": float(min(price, close) - 7),
            "close": float(close),
            "closeDeflatedUsd": None,
            "volume": 2000 + index * 61,
            "dailyReturnPct": None,
        })
        price = close
    return bars


def viewport(width, height, rail, pixel_ratio=1):
    return {
        "width": width, "height": height, "deviceScaleFactor": pixel_ratio,
        "marketHeader": 44, "rail": rail,
        "chartWidth": width - rail, "chartHeight": height - 44,
    }


stamp = datetime(2026, 5, 26, 19, 45, tzinfo=timezone.utc)
fixture = {
    "viewports": [
        viewport(1280, 800, 56),
        viewport(1440, 900, 56),
        viewport(1920, 1080, 56),
        viewport(720, 450, 56, 2),
        viewport(390, 844, 42),
    ],
    "asOfUtcSec": int(stamp.timestamp()),
    "utcTime": stamp.strftime("%H:%M:%S UTC"),
    "marketTime": stamp.astimezone(ZoneInfo("America/New_York")).strftime("%H:%M:%S ET"),
    "daily": make_bars(datetime(2026, 1, 5, 13, tzinfo=timezone.utc), timedelta(days=1), 100),
    "intraday": make_bars(datetime(2026, 5, 26, 14, tzinfo=timezone.utc), timedelta(minutes=5), 65),
}
data = json.dumps(fixture, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
if len(sys.argv) > 1 and sys.argv[1] == "--stdout":
    sys.stdout.buffer.write(data.encode("utf-8"))
else:
    path = Path(__file__).resolve().parents[1] / "fixtures/chart_first_shell_reference.json"
    path.write_text(data, encoding="utf-8", newline="\n")
