"""Identical causal detectors for real and placebo zones, plus forward resolution."""

from collections.abc import Sequence
from dataclasses import dataclass
from math import isfinite, nan, sqrt

from .levels import SessionLevels, Zone
from .pit import BAR_S, REGULAR_BUCKETS, Bar, Session
from .wsd import wsd_horizon_scale


HORIZONS = (3, 6, 12)


@dataclass(frozen=True, slots=True)
class Touch:
    bucket: int
    entry_price: float
    direction: int
    zone: Zone


@dataclass(frozen=True, slots=True)
class BarrierOutcome:
    value: float
    is_ambiguous: bool | None


@dataclass(frozen=True, slots=True)
class EventOutcome:
    r_bounce_wsd: float
    r_bounce_net_2bps: float
    r_bounce_net_4bps: float
    atr: BarrierOutcome
    wsd: BarrierOutcome


UNRESOLVED = BarrierOutcome(nan, None)
UNRESOLVED_EVENT = EventOutcome(nan, nan, nan, UNRESOLVED, UNRESOLVED)


def detect_touches(session: Session, levels: SessionLevels, H: int) -> tuple[Touch, ...]:
    """Greedy non-overlap per family. Same-bar ties take the nearest edge, then name."""
    if H not in HORIZONS or not levels.belongs_to(session):
        raise ValueError("unsupported horizon or levels/session mismatch")
    result = []
    blocked: dict[str, int] = {}
    for prev, bar in zip(session.bars, session.bars[1:]):
        t = bar.bucket_id
        if (prev.bucket_id + 1 != t or prev.time + BAR_S != bar.time
                or not all(isfinite(x) for x in (prev.close, bar.low, bar.high, bar.close))):
            continue
        selected: dict[str, tuple[float, str, Touch]] = {}
        for zone in levels.by_bucket[t]:
            if t <= blocked.get(zone.family, -1) or not (zone.lower <= bar.high and bar.low <= zone.upper):
                continue
            if prev.close > zone.upper:
                distance, direction = prev.close - zone.upper, 1
            elif prev.close < zone.lower:
                distance, direction = zone.lower - prev.close, -1
            else:
                continue
            pick = (distance, zone.name, Touch(t, bar.close, direction, zone))
            best = selected.get(zone.family)
            if best is None or pick[:2] < best[:2]:
                selected[zone.family] = pick
        for family in sorted(selected):
            result.append(selected[family][2])
            blocked[family] = t + H
    return tuple(result)


def _first_hit(window: Sequence[Bar], entry: float, side: int, distance: float) -> BarrierOutcome:
    if not isfinite(distance) or distance <= 0 or not isfinite(entry) or entry <= 0:
        return UNRESOLVED
    upper, lower = entry + distance, entry - distance
    if not isfinite(upper) or lower >= entry or upper <= entry:
        return UNRESOLVED
    for bar in window:
        if not isfinite(bar.high) or not isfinite(bar.low):
            return UNRESOLVED
        hit_upper, hit_lower = bar.high >= upper, bar.low <= lower
        if hit_upper and hit_lower:
            return BarrierOutcome(-1.0, True)
        if hit_upper:
            return BarrierOutcome(float(side), False)
        if hit_lower:
            return BarrierOutcome(float(-side), False)
    return BarrierOutcome(0.0, False)


def evaluate_events(
    session: Session, touches: Sequence[Touch], H: int, wsd: Sequence[float], atr_1d: float,
) -> tuple[EventOutcome, ...]:
    """Require all H future bars even if an observed early bar crossed a barrier."""
    if H not in HORIZONS:
        raise ValueError("unsupported horizon")
    bars = {bar.bucket_id: bar for bar in session.bars}
    results = []
    for touch in touches:
        t, entry, side = touch.bucket, touch.entry_price, touch.direction
        origin = bars.get(t)
        if origin is None or t + H >= session.expected_bars:
            results.append(UNRESOLVED_EVENT)
            continue
        if side not in (-1, 1) or not isfinite(entry) or entry <= 0 or entry != origin.close:
            raise ValueError("invalid event entry or direction")
        window = []
        for offset in range(1, H + 1):
            bar = bars.get(t + offset)
            if bar is None or bar.time != origin.time + BAR_S * offset:
                break
            window.append(bar)
        if len(window) != H:
            results.append(UNRESOLVED_EVENT)
            continue
        scale = wsd_horizon_scale(wsd, t, H)
        rates = (nan, nan, nan)
        if isfinite(scale) and scale > 0 and isfinite(window[-1].close):
            raw_return = side * (window[-1].close - entry) / entry
            rates = tuple((raw_return - cost) / scale for cost in (0, 2e-4, 4e-4))
        atr_distance = 0.75 * atr_1d / sqrt(REGULAR_BUCKETS) if session.safe else nan
        wsd_distance = 1.5 * entry * wsd[t] if 0 <= t < len(wsd) else nan
        results.append(EventOutcome(*rates, _first_hit(window, entry, side, atr_distance),
                                    _first_hit(window, entry, side, wsd_distance)))
    return tuple(results)
