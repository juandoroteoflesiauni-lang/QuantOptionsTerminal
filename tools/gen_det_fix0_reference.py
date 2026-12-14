"""DET-FIX-0. Oráculo independiente, solo stdlib y ejemplos deterministas anteriores al corte."""
import json
import math
from bisect import bisect_left, bisect_right
from datetime import datetime, timedelta, timezone
from fractions import Fraction
from pathlib import Path
from statistics import mean, pstdev


def utc(day, clock="00:00"):
    return int(datetime.fromisoformat(f"{day}T{clock}+00:00").timestamp())


def bar(t, lo, hi, close, volume, vw=None):
    row = dict(time=t, open=(hi + lo) / 2, high=hi, low=lo, close=close, volume=volume)
    if vw is not None:
        row["vw"] = vw
    return row


def rank(xs, x):
    ordered = sorted(xs)
    return 50 * (bisect_left(ordered, x) + bisect_right(ordered, x)) / len(xs)


def range_z(window, target):
    widths = [b["high"] - b["low"] for b in window]
    sigma = pstdev(widths)
    if sigma == 0:
        return None
    return (target["high"] - target["low"] - mean(widths)) / sigma


def nearest(x, tick):
    return math.floor(Fraction(str(x)) / Fraction(str(tick)) + Fraction(1, 2))


def distribution(b, tick, hybrid):
    """Normalización directa de pesos racionales. No usa la suma cerrada del motor."""
    a, z = (nearest(b[k], tick) for k in ("low", "high"))
    prices = range(a, z + 1)
    center = b.get("vw", mean([b["low"], b["high"], b["close"]]))
    peak = min(prices, key=lambda i: abs(i - nearest(center, tick)))
    triangle = {i: min(Fraction(i - a + 1, peak - a + 1), Fraction(z - i + 1, z - peak + 1))
                for i in prices}
    area = sum(triangle.values())
    flat = Fraction(b["volume"], len(prices))
    return {i: (flat + b["volume"] * v / area) / 2 if hybrid else flat
            for i, v in triangle.items()}


def profile(bars, tick, hybrid=True):
    rows = [distribution(b, tick, hybrid) for b in bars]
    indices = set().union(*rows)
    bins = [sum(r.get(i, 0) for r in rows) for i in range(min(indices), max(indices) + 1)]
    total = sum(b["volume"] for b in bars)
    assert sum(bins) == total
    vwap = sum(Fraction(str(b.get("vw", mean([b["low"], b["high"], b["close"]])))) * b["volume"]
               for b in bars) / total
    poc = min(indices, key=lambda i: (-bins[i - min(indices)], abs(i * Fraction(str(tick)) - vwap), i))
    return dict(bins=list(map(float, bins)), totalVolume=total, poc=poc * tick)


def fvg_reference():
    # Tres velas pequeñas, desplazamiento y hueco. Incluye repeticiones y empates.
    rows = []
    start = utc("2026-02-04", "14:30")
    for j, p in enumerate((100, 112, 100, 112, 124, 112, 100, 88, 100)):
        sign = 1 if j in (0, 2, 3, 7, 8) else -1
        for width in (1, 2, 3):
            rows.append((p - width, p + width, p, 30 * (2 * width + 1)))
        rows.append((p - 8, p + 8, p + 8 * sign, 170 * (j + 1)))
        q = p + 12 * sign
        rows.append((q - 1, q + 1, q, 90))
    bars = [bar(start + i * 300, *r) for i, r in enumerate(rows)]
    gaps = []
    for i in range(4, len(bars)):
        left, mid, right = bars[i-2:i+1]
        z = range_z(bars[i-4:i-1], mid)
        if z is None or z <= 1:
            continue
        lo = min(left["high"], right["high"])
        hi = max(left["low"], right["low"])
        if hi <= lo or (right["low"] > left["high"]) != (mid["close"] > mid["open"]):
            continue
        # Fuerza bruta O(N²): recalcular cada prefijo desde cero.
        full = profile(bars[:i+1], 1, False)
        origin = min(b["low"] for b in bars[:i+1])
        avg = mean(full["bins"][lo-origin:hi-origin+1])
        active = [x for x in full["bins"] if x > 0]
        gaps.append(dict(formedAtTime=right["time"], rangeZScore=z, gapLow=lo, gapHigh=hi,
                         averageGapBinVolume=avg, lvnPercentile=rank(active, avg)))
    assert len(gaps) == 9
    return dict(bars=bars, gaps=gaps)


def fob_reference():
    dates = [datetime(2026, 3, 5, tzinfo=timezone.utc) - timedelta(days=i) for i in range(50)]
    days = [int(d.timestamp()) for d in dates if d.weekday() < 5 and d.day != 16][:21][::-1]
    bars = [bar(t, 103, 105 + i % 3, 104, 100 + i) for i, t in enumerate(days[:-2])]
    bars += [bar(days[-2], 103, 106, 104, 1000), bar(days[-1], 103, 119, 118, 2000)]
    base = bars[-2]
    return dict(bars=bars, displacementZScore=range_z(bars[:-1], bars[-1]),
                baseVolumePercentile=rank([b["volume"] for b in bars[:-1]], base["volume"]),
                anchorPrice=mean([base["high"], base["low"], base["close"]]),
                darkPoolShare=None, darkPoolVolume=None, reportedShare=250 / base["volume"])


def intraday_reference():
    # Aperturas NY verificables en UTC a ambos lados de DST. El 28/11 cierra a las 18 UTC.
    days = ["2025-11-28", "2026-03-06", "2026-03-09", "2026-03-10", "2026-03-11"]
    opens = [utc(d, "14:30" if i < 2 else "13:30") for i, d in enumerate(days)]
    closes = [t + (210 if i == 0 else 390) * 60 for i, t in enumerate(opens)]
    bars = []
    for i, t in enumerate(opens[:-1]):
        p = 102 + 3 * i
        bars.extend([bar(t-300, 90, 130, 90, 100000),
                     bar(t, p, p+1, p+0.5, 1200, p+0.2),
                     bar(t+300, p, p+1, p+0.5, 120),
                     bar(closes[i], 90, 130, 90, 100000)])
    now = opens[-1] + 600
    bars += [bar(now-600, 105.3, 105.4, 105.3, 300), bar(now-300, 115, 116, 115, 900),
             bar(now, 100, 112, 110, 2000)]
    sessions = [[b for b in bars if t <= b["time"] and b["time"] + 300 <= min(now, c)]
                for t, c in zip(opens, closes)]
    expected = []
    for i, session in enumerate(sessions[:-1]):
        hist = profile(session, 0.1)
        poc = round(hist["poc"], 1)
        touches = [b["time"] for later in sessions[i+1:] for b in later
                   if Fraction(str(b["low"])) - Fraction(1, 10) <= Fraction(str(poc))
                   <= Fraction(str(b["high"])) + Fraction(1, 10)]
        expected.append(dict(sessionDate=days[i], sessionPoc=poc, sessionVolume=hist["totalVolume"],
                             testedAtTime=min(touches, default=None)))
    assert expected[1]["testedAtTime"] == now-600
    return dict(bars=bars, asOfUtcSec=now, sessions=expected, active=[e["sessionPoc"] for e in expected
                if e["testedAtTime"] is None], rthBars=sum(map(len, sessions)),
                recentTotal=sum(b["volume"] for s in sessions[1:] for b in s),
                rthToday=profile(sessions[-1], 0.1), tickSize=0.1)


def generate():
    t = utc("2026-02-04", "14:30")
    bars = [bar(t, 101, 105, 104, 1237, 102), bar(t+60, 101, 105, 104, 71),
            bar(t+120, 104, 104, 104, 29), bar(t+180, 100, 102, 100, 143, 100)]
    allocation = dict(bars=bars, hybrid=profile(bars, 1), uniform=profile(bars, 1, False),
                      prefixes=[profile(bars[:n], 1) for n in range(1, len(bars)+1)],
                      revised=profile([{**bars[0], "vw": 105}, *bars[1:]], 1))
    values = [0, 0.21, -0.4, 10**6, -(10**6), 10**6+1, -(10**6+1), 3.4028234663852886e40, None]
    contango = [dict(summary=x, cores=0.7, expected=x if x is not None and -10**6 <= x <= 10**6 else None)
                for x in values]
    return dict(fvg=fvg_reference(), fob=fob_reference(), intraday=intraday_reference(),
                allocation=allocation, contango=contango)


if __name__ == "__main__":
    out = Path(__file__).resolve().parents[1] / "fixtures" / "det_fix0_reference.json"
    out.write_text(json.dumps(generate(), indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
