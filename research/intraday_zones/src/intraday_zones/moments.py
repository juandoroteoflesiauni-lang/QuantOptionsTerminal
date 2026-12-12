"""Causal split units and centered, volume-weighted sufficient statistics."""

from dataclasses import replace
from math import frexp, isfinite, ldexp, nan, sqrt
from typing import NamedTuple

from .pit import Bar, Session


class Moments(NamedTuple):
    volume: float
    mean: float
    m2: float
    sigma: float


MISSING_MOMENTS = Moments(nan, nan, nan, nan)


def merge_moments(v1: float, mu1: float, m2_1: float, v2: float, mu2: float, m2_2: float) -> Moments:
    """Merge two weighted populations. An empty population contributes zero mass."""
    weight = v1 + v2
    if not isfinite(weight) or weight <= 0 or min(v1, v2) < 0:
        return MISSING_MOMENTS
    if any(v > 0 and (not isfinite(mu) or not isfinite(m2) or m2 < 0)
           for v, mu, m2 in ((v1, mu1, m2_1), (v2, mu2, m2_2))):
        return MISSING_MOMENTS
    if v1 == 0:
        return Moments(v2, mu2, m2_2, sqrt(m2_2) / sqrt(v2))
    if v2 == 0:
        return Moments(v1, mu1, m2_1, sqrt(m2_1) / sqrt(v1))
    heavy, center, light, other = (v1, mu1, v2, mu2) if v1 >= v2 else (v2, mu2, v1, mu1)
    fraction = light / weight
    root_weight = sqrt(light) * sqrt(heavy / weight)
    delta = other - center
    if not isfinite(delta):
        mean = center * (heavy / weight) + other * fraction
        centered = other * root_weight - center * root_weight
    else:
        if fraction == 0:
            dm, de = frexp(delta)
            lm, le = frexp(light)
            wm, we = frexp(weight)
            shift = ldexp(dm * (lm / wm), de + le - we)
        else:
            shift = delta * fraction
        mean = center + shift
        centered = delta * root_weight
    m2 = m2_1 + m2_2 + centered * centered
    if not isfinite(mean) or not isfinite(m2):
        return MISSING_MOMENTS
    return Moments(weight, mean, m2, sqrt(m2) / sqrt(weight))


def add_bar(state: Moments | None, bar: Bar) -> Moments:
    if state is None:
        return merge_moments(0.0, nan, nan, bar.volume, bar.vw, bar.m2_within)
    return merge_moments(state.volume, state.mean, state.m2, bar.volume, bar.vw, bar.m2_within)


def previous_price_in_today(previous_raw: float, ratio: float, status: str) -> float:
    """Convert the previous raw price to the current session's raw units."""
    if status not in ("NO_SPLIT", "SAFE_VERIFIED") or not isfinite(ratio) or ratio <= 0:
        return nan
    return previous_raw / ratio if isfinite(previous_raw) and previous_raw > 0 else nan


def to_common_session(session: Session) -> Session:
    """Return a split-forward copy of a raw session, retaining split break markers."""
    f = session.price_split_factor
    if not isfinite(f) or f <= 0:
        raise ValueError("invalid price split factor")
    if f == 1:
        return session
    bars = tuple(
        replace(b, open=f*b.open, high=f*b.high, low=f*b.low, close=f*b.close,
                volume=b.volume/f, vw=f*b.vw, m2_within=f*b.m2_within)
        for b in session.bars
    )
    return replace(session, bars=bars, price_split_factor=1.0)
