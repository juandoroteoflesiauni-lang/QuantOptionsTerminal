"""Prefix-causal per-bucket RMS and split-continuous Wilder ATR."""

from collections.abc import Sequence
from math import fsum, hypot, isfinite, log, nan, sqrt

from .pit import REGULAR_BUCKETS, Session, ordered_sessions


def compute_causal_wsd(
    sessions: Sequence[Session], min_prior_sessions: int = 20
) -> tuple[tuple[float, ...], ...]:
    """Use each bucket's observed returns in strictly earlier sessions."""
    if min_prior_sessions < 1:
        raise ValueError("minimum prior observations must be positive")
    squares = [0.0] * REGULAR_BUCKETS
    counts = [0] * REGULAR_BUCKETS
    result = []
    for _, session in ordered_sessions(sessions):
        result.append(tuple(sqrt(ss / n) if n >= min_prior_sessions else nan
                            for ss, n in zip(squares, counts, strict=True)))
        previous = None
        for bar in session.bars:
            bucket = bar.bucket_id
            if not 0 <= bucket < REGULAR_BUCKETS:
                raise ValueError("bucket outside regular 5m session")
            ref = bar.open if bucket == 0 else nan
            if previous is not None and previous.bucket_id == bucket - 1:
                ref = previous.close
            if isfinite(ref) and ref > 0 and isfinite(bar.close) and bar.close > 0:
                ratio = bar.close / ref
                value = log(ratio) if 0 < ratio < float("inf") else log(bar.close) - log(ref)
                squares[bucket] += value * value
                counts[bucket] += 1
            previous = bar
    return tuple(result)


def wsd_horizon_scale(wsd_by_bucket: Sequence[float], start_bucket: int, H: int) -> float:
    end = start_bucket + H
    if H < 1 or start_bucket < 0 or end >= len(wsd_by_bucket):
        return nan
    values = wsd_by_bucket[start_bucket + 1:end + 1]
    if any(not isfinite(x) or x < 0 for x in values):
        return nan
    return hypot(*values)


def compute_causal_atr14_common(sessions: Sequence[Session], period: int = 14) -> tuple[float, ...]:
    """Wilder ATR strictly before today, with a fresh seed after a continuity break."""
    if period < 1:
        raise ValueError("ATR period must be positive")
    seed = []
    atr = nan
    result = []
    for prior, session in ordered_sessions(sessions):
        if session.price_split_factor != 1.0:
            raise ValueError("ATR requires split-forward common price units")
        continuous = prior is not None and prior.safe and prior.complete and session.safe
        if not continuous:
            seed.clear()
            atr = nan
        result.append(atr)
        if not session.safe or not session.complete:
            continue
        high = max(x.high for x in session.bars)
        low = min(x.low for x in session.bars)
        if continuous:
            previous_close = prior.bars[-1].close
            high = max(high, previous_close)
            low = min(low, previous_close)
        tr = high - low
        if len(seed) < period:
            seed.append(tr)
            if len(seed) == period:
                atr = fsum(seed) / period
        else:
            atr = ((period - 1) * atr + tr) / period
    return tuple(result)
