"""Independent contract cases for the chart's US volatility requests. Uses no provider data."""
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

start = datetime(2026, 5, 26, 16, tzinfo=timezone.utc)
ttl = timedelta(minutes=10)
timeline = []
for consumed in [0, 425_000]:
    stamp = start - timedelta(milliseconds=consumed)
    valid_until = stamp + ttl
    before = valid_until - timedelta(milliseconds=1)
    timeline.append(dict(age=consumed, start=int(start.timestamp() * 1000),
                         before=round(before.timestamp() * 1000), boundary=round(valid_until.timestamp() * 1000)))
fixture = dict(
    timeline=timeline,
    base=dict(asOfUtcSec=int(start.timestamp()), status="OK", feedMode="EOD_CIERRE",
              marketContext=dict(unifiedQuotes=[]), envelope=dict(snapshot=dict(metrics=dict(spot=592.25)))),
    surface=dict(status="OK", asOfUtcSec=int(start.timestamp()), cacheState="MISS", stale=False,
                 surface=dict(status="OPERATIONAL",source="ORATS_DELAYED_CORE",iv30d=0.212)),
    routes=[
        ["/api/us/vol-surface?symbol=SPY", "/api/snapshot?symbol=SPY&timeframe=5m&prefetch=0"],
        ["/api/us/vol-surface?symbol=GGAL", "/api/snapshot?symbol=GGAL&timeframe=5m&prefetch=0"],
    ],
    excluded=["AR:GGAL","AR:NVDA","GGAL",""],
    failedSnapshots=[dict(status=200, symbol="QQQ"), dict(status=503, symbol="SPY")],
    failures=[["NO_DATA","UNAVAILABLE",False],["PARTIAL","STALE",True]],
)
path = Path(__file__).resolve().parents[1] / "fixtures/detail_volatility.json"
path.write_bytes((json.dumps(fixture, ensure_ascii=False, indent=2) + "\n").encode())
