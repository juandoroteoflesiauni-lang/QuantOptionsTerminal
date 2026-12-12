"""Causal levels on closed 5-minute RTH observations in common price units."""

from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from math import erf, floor, fsum, isfinite, sqrt

from .moments import Moments, add_bar, merge_moments
from .pit import Session, ordered_sessions


_LIMIT = 5 / sqrt(2)
_ERF_SPAN = 2 * erf(_LIMIT)

VP = "VP_GAUSS_5M"
AVWAP = "VWAP_AVWAP"
PD = "PDH_PDL"
ORB = "ORB"
GAP = "OVERNIGHT_GAP"
FAMILIES = (VP, AVWAP, PD, ORB, GAP)
HISTORY = (1, 5, 20)
_SQRT_2 = sqrt(2)


@dataclass(frozen=True, slots=True)
class Zone:
    family: str
    name: str
    lower: float
    upper: float


@dataclass(frozen=True, slots=True)
class SessionLevels:
    symbol: str
    trade_date: date
    market_index: int
    by_bucket: tuple[tuple[Zone, ...], ...]

    def belongs_to(self, session: Session) -> bool:
        return (
            self.symbol == session.symbol and self.trade_date == session.trade_date
            and self.market_index == session.market_index and len(self.by_bucket) == session.expected_bars
        )


@dataclass(frozen=True, slots=True)
class Profile:
    bins: tuple[tuple[int, float], ...]
    volume: float
    poc: float
    vah: float
    val: float
    hvn: tuple[float, ...]
    lvn: tuple[float, ...]


def _histogram(groups: Sequence[tuple[float, float, float]], width: float) -> dict[int, float]:
    histogram: dict[int, float] = {}
    for mean, volume, m2 in groups:
        if not all(isfinite(x) for x in (mean, volume, m2)) or volume <= 0 or m2 < 0:
            raise ValueError("invalid Gaussian volume profile moments")
        if m2 == 0:
            k = floor(mean / width)
            histogram[k] = histogram.get(k, 0.0) + volume
            continue
        sigma = sqrt(m2) / sqrt(volume)
        lo, hi = mean - 5 * sigma, mean + 5 * sigma
        # Check adjacent bins even if mean +/- 5 sigma rounded to the same edge.
        first, last = floor(lo / width) - 1, floor(hi / width) + 1
        denominator = sigma * _SQRT_2
        cdf = [-erf(_LIMIT)]
        cdf.extend(erf(max(-_LIMIT, min(_LIMIT, (k * width - mean) / denominator)))
                   for k in range(first + 1, last + 1))
        cdf.append(erf(_LIMIT))
        scale = volume / _ERF_SPAN
        for k, a, b in zip(range(first, last + 1), cdf[:-1], cdf[1:], strict=True):
            if b > a:
                histogram[k] = histogram.get(k, 0.0) + (b - a) * scale
    return histogram


def _reflected(values: list[float], i: int) -> float:
    span = len(values) - 1
    if span == 0:
        return values[0]
    reflected = i % (2 * span)
    return values[min(reflected, 2 * span - reflected)]


def _prominent_nodes(smooth: list[float], threshold: float, sign: int) -> tuple[int, ...]:
    """Midpoint of each interior plateau with topographic prominence above threshold."""
    values = [sign * v for v in smooth]
    n = len(values)
    result = []
    left = 0
    while left < n:
        right = left
        height = values[left]
        while right + 1 < n and values[right + 1] == height:
            right += 1
        if left > 0 and right + 1 < n and values[left - 1] < height and values[right + 1] < height:
            bases = []
            for edge, step in ((left, -1), (right, 1)):
                base = height
                j = edge + step
                while 0 <= j < n and values[j] <= height:
                    base = min(base, values[j])
                    j += step
                bases.append(base)
            if height - max(bases) >= threshold:
                result.append((left + right) // 2)
        left = right + 1
    return tuple(result)


def _profile(histograms: Sequence[dict[int, float]], width: float) -> Profile | None:
    combined: dict[int, float] = {}
    for hist in histograms:
        for k, volume in hist.items():
            combined[k] = combined.get(k, 0.0) + volume
    if not combined:
        return None
    lo, hi = min(combined), max(combined)
    values = [combined.get(k, 0.0) for k in range(lo, hi + 1)]
    volume = fsum(values)
    poc = max(range(len(values)), key=values.__getitem__)
    l = r = poc
    area = values[poc]
    while area < 0.70 * volume:
        left = values[l - 1] if l > 0 else -1
        right = values[r + 1] if r + 1 < len(values) else -1
        if left >= right:
            l -= 1
            area += left
        else:
            r += 1
            area += right
    weights = (1, 2, 3, 2, 1)
    smoothed = [fsum(_reflected(values, i + d) * w for d, w in enumerate(weights, -2)) / 9
                for i in range(len(values))]
    prominence = 0.15 * smoothed[poc]
    hvn = tuple((lo + k + 0.5) * width for k in _prominent_nodes(smoothed, prominence, 1))
    lvn = tuple((lo + k + 0.5) * width for k in _prominent_nodes(smoothed, prominence, -1))
    return Profile(tuple((k, values[k - lo]) for k in range(lo, hi + 1)), volume,
                   (lo + poc + 0.5) * width, (lo + r + 1) * width, (lo + l) * width, hvn, lvn)


def gaussian_volume_profile(groups: Sequence[tuple[float, float, float]], width: float) -> Profile | None:
    """Gaussian mixture of (VW, volume, centered M2), with a zero-anchored fixed grid."""
    if not isfinite(width) or width <= 0:
        raise ValueError("volume profile grid width must be finite and positive")
    profile = _profile((_histogram(groups, width),), width)
    total = fsum(volume for _, volume, _ in groups)
    if profile is not None and abs(profile.volume - total) > 1e-9 * max(1, total):
        raise ArithmeticError("Gaussian profile lost volume")
    return profile


def _point(family: str, name: str, value: float) -> Zone:
    return Zone(family, name, value, value)


def _vp_levels(history: deque[dict[int, float]], width: float) -> tuple[Zone, ...]:
    recent = tuple(history)
    levels = []
    for n in HISTORY:
        if len(recent) < n:
            continue
        profile = _profile(recent[-n:], width)
        if profile is None:
            continue
        points = [("POC", profile.poc), ("VAH", profile.vah), ("VAL", profile.val)]
        points.extend((f"HVN_{i+1}", v) for i, v in enumerate(profile.hvn))
        points.extend((f"LVN_{i+1}", v) for i, v in enumerate(profile.lvn))
        levels.extend(_point(VP, f"{n}D_{name}", price) for name, price in points)
    return tuple(levels)


def _with_prefix(base: Moments | None, prefix: Moments | None) -> Moments | None:
    if base is None or prefix is None:
        return base if prefix is None else prefix
    return merge_moments(base.volume, base.mean, base.m2, prefix.volume, prefix.mean, prefix.m2)


def build_levels(sessions: Sequence[Session], atr_by_session: Sequence[float]) -> tuple[SessionLevels, ...]:
    """Build zones available before each bucket; inputs are already split-forward scaled."""
    if len(sessions) != len(atr_by_session):
        raise ValueError("ATR and sessions must align")
    results = []
    history: deque[dict[int, float]] = deque(maxlen=max(HISTORY))
    width = None
    weekly = monthly = previous_moments = None
    week_known = month_known = False
    for (prior, session), atr in zip(ordered_sessions(sessions), atr_by_session, strict=True):
        if session.price_split_factor != 1.0:
            raise ValueError("levels require split-forward common price units")
        connected = prior is not None and prior.safe and prior.complete and session.safe
        if not connected:
            history.clear()
            width = None
            weekly = monthly = previous_moments = None
            week_known = month_known = False
        if session.week_start:
            week_known, weekly = session.safe, None
        if session.month_start:
            month_known, monthly = session.safe, None
        prior_levels = ()
        if connected:
            hi = max(b.high for b in prior.bars)
            lo = min(b.low for b in prior.bars)
            prior_levels = (_point(PD, "PDH", hi), _point(PD, "PDL", lo))
        if history and width is not None:
            prior_levels += _vp_levels(history, width)
        bars = {b.bucket_id: b for b in session.bars}
        prefix, prefix_complete = None, True
        opened = False
        orb5 = orb15 = gap = ()
        by_bucket = []
        for t in range(session.expected_bars):
            zones = []
            if opened:
                zones.extend(prior_levels)
            zones.extend(orb5)
            zones.extend(orb15)
            zones.extend(gap)
            if prefix_complete and opened:
                states = (
                    ("SESSION_VWAP", prefix),
                    ("PRIOR_SESSION_AVWAP", _with_prefix(previous_moments, prefix) if connected else None),
                    ("WEEK_AVWAP", _with_prefix(weekly, prefix) if week_known else None),
                    ("MONTH_AVWAP", _with_prefix(monthly, prefix) if month_known else None),
                )
                zones.extend(_point(AVWAP, name, state.mean) for name, state in states
                             if state is not None and isfinite(state.mean))
            by_bucket.append(tuple(zones))
            current = bars.get(t)
            if current is None:
                prefix_complete = False
                continue
            opened = True
            if prefix_complete:
                prefix = add_bar(prefix, current)
            if t == 0:
                if session.safe and width is None:
                    width = 0.0005 * current.open
                orb5 = (_point(ORB, "ORB_5M_HIGH", current.high), _point(ORB, "ORB_5M_LOW", current.low))
                if connected and isfinite(atr) and atr > 0 and abs(current.open - prior.bars[-1].close) >= 0.375 * atr:
                    gap = (_point(GAP, "GAP_FILL", prior.bars[-1].close), _point(GAP, "GAP_EDGE", current.open))
            if t == 2 and prefix_complete:
                orb15 = (_point(ORB, "ORB_15M_HIGH", max(bars[k].high for k in range(3))),
                         _point(ORB, "ORB_15M_LOW", min(bars[k].low for k in range(3))))
        results.append(SessionLevels(session.symbol, session.trade_date, session.market_index, tuple(by_bucket)))
        if session.safe and prefix_complete and prefix is not None:
            previous_moments = prefix
            if week_known:
                weekly = _with_prefix(weekly, prefix)
            if month_known:
                monthly = _with_prefix(monthly, prefix)
            if width is not None:
                groups = [(b.vw, b.volume, b.m2_within) for b in session.bars]
                hist = _histogram(groups, width)
                total = fsum(b.volume for b in session.bars)
                if abs(fsum(hist.values()) - total) > 1e-9 * max(1, total):
                    raise ArithmeticError("Gaussian profile lost session volume")
                history.append(hist)
    return tuple(results)
