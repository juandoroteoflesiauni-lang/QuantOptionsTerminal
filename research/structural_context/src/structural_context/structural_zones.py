"""Offline F3-12 structural candidates. Every output row is a closed-bar snapshot.

Inputs use UTC seconds, never milliseconds. No function mutates caller-owned data.
Missing volatility/volume produces no candidates, rather than a fabricated price.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any, Mapping, Sequence

PILLARS = ("VOLUME_PROFILE", "AVWAP", "PRICE_STRUCTURE", "DERIVATIVES")
Bar = Mapping[str, Any]


@dataclass(frozen=True)
class CandidateLevel:
    price: float
    pillar: str
    kind: str
    strength: float
    confirmed_at_idx: int
    is_distant_anchor: bool = False
    metadata: Mapping[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if (not math.isfinite(self.price) or not math.isfinite(self.strength)
                or self.strength < 0 or self.pillar not in PILLARS
                or not isinstance(self.confirmed_at_idx, int) or self.confirmed_at_idx < 0):
            raise ValueError("Invalid candidate")
        object.__setattr__(self, "metadata", dict(self.metadata))


@dataclass(frozen=True)
class ZoneInterval:
    low: float
    high: float
    center: float
    peak_density: float
    pillars_present: tuple[str, ...]
    confluence_score: float
    bar_idx: int

    def __post_init__(self) -> None:
        if (not all(math.isfinite(x) for x in
                    (self.low, self.high, self.center, self.peak_density, self.confluence_score))
                or not self.low <= self.center <= self.high
                or self.peak_density < 0 or self.confluence_score < 0
                or self.bar_idx < 0 or not set(self.pillars_present).issubset(PILLARS)):
            raise ValueError("Invalid zone")
        object.__setattr__(self, "pillars_present", tuple(sorted(set(self.pillars_present))))

    @property
    def n_pillars(self) -> int:
        return len(self.pillars_present)


@dataclass(frozen=True)
class DerivativesWallSnapshot:
    """Already PIT-shifted snapshot, attached to its delivery bar in the input slot.

    source_idx is at most t-1; effective_idx and available_idx are at most t.
    Optional trade dates add a session-level t-1 check for intraday bars.
    """
    source_idx: int
    effective_idx: int
    available_idx: int
    call_wall: float | None = None
    put_wall: float | None = None
    zero_gamma: float | None = None
    vanna_node: float | None = None
    source_trade_date: str | None = None
    effective_trade_date: str | None = None


def validate_inputs(bars: Sequence[Bar], vol_scale: Sequence[float]) -> None:
    if len(bars) != len(vol_scale):
        raise ValueError("bars/vol_scale length mismatch")
    previous = -math.inf
    for b in bars:
        ts = b["time"]
        if (not isinstance(ts, (int, float)) or not math.isfinite(ts)
                or int(ts) != ts or abs(ts) >= 100_000_000_000 or ts <= previous):
            raise ValueError("time must be increasing integer UTC seconds")
        previous = ts
        o, h, l, c, v = (float(b[k]) for k in ("open", "high", "low", "close", "volume"))
        if (not all(math.isfinite(x) for x in (o, h, l, c, v)) or v < 0
                or l > min(o, c) or h < max(o, c) or h < l):
            raise ValueError("Invalid OHLCV")


def valid_scale(value: float) -> bool:
    return math.isfinite(value) and value > 0


def _trade_date(bar: Bar) -> date:
    if "trade_date" in bar:
        return date.fromisoformat(bar["trade_date"])
    return datetime.fromtimestamp(bar["time"], timezone.utc).date()


def compute_causal_volume_profile_levels(
    bars: Sequence[Bar], vol_scale: Sequence[float], *, window: int = 20,
    n_bins: int = 32, value_area_fraction: float = 0.70,
) -> list[list[CandidateLevel]]:
    """OHLCV_UNIFORM_BIN proxy, not a trade-level volume-at-price estimate.

    A partial rolling window is explicitly reported by window_start. Equal-sized
    bins intersecting [L,H] share volume equally; the upper endpoint belongs to
    its containing bin (the last bin is closed). Plateaus choose the lower bin.
    """
    validate_inputs(bars, vol_scale)
    if window < 1 or n_bins < 1 or not 0 < value_area_fraction <= 1:
        raise ValueError("Invalid profile configuration")
    result: list[list[CandidateLevel]] = []
    for t in range(len(bars)):
        start = max(0, t - window + 1)
        rows = bars[start:t + 1]
        lo, hi = min(b["low"] for b in rows), max(b["high"] for b in rows)
        width = (hi - lo) / n_bins
        volumes = [0.0] * (n_bins if width > 0 else 1)
        for b in rows:
            left = min(len(volumes) - 1, int((b["low"] - lo) / width)) if width > 0 else 0
            right = min(len(volumes) - 1, int((b["high"] - lo) / width)) if width > 0 else 0
            share = b["volume"] / (right - left + 1)
            for j in range(left, right + 1):
                volumes[j] += share
        total = math.fsum(volumes)
        if total == 0 or not valid_scale(vol_scale[t]):
            result.append([])
            continue
        poc = max(range(len(volumes)), key=lambda j: (volumes[j], -j))
        left = right = poc
        accumulated = volumes[poc]
        while accumulated < value_area_fraction * total and (left > 0 or right < len(volumes) - 1):
            if right == len(volumes) - 1 or (left > 0 and volumes[left - 1] >= volumes[right + 1]):
                left -= 1
                accumulated += volumes[left]
            else:
                right += 1
                accumulated += volumes[right]
        entries = [("POC", poc, lo + (poc + 0.5) * width),
                   ("VAL", left, lo + left * width),
                   ("VAH", right, lo + (right + 1) * width)]
        nonzero = [j for j, v in enumerate(volumes) if v > 0]
        support_lo, support_hi = nonzero[0], nonzero[-1]
        j = support_lo + 1
        while j < support_hi:
            end = j
            while end + 1 <= support_hi and volumes[end + 1] == volumes[j]:
                end += 1
            if end < support_hi:
                if volumes[j] > max(volumes[j - 1], volumes[end + 1]):
                    entries.append(("HVN", j, lo + (j + 0.5) * width))
                elif volumes[j] < min(volumes[j - 1], volumes[end + 1]):
                    entries.append(("LVN", j, lo + (j + 0.5) * width))
            j = end + 1
        result.append([CandidateLevel(
            price, "VOLUME_PROFILE", kind,
            (1 - volumes[idx] / volumes[poc]) if kind == "LVN" else volumes[idx] / volumes[poc],
            t, metadata={"window_start": start, "bin_idx": idx, "total_volume": total,
                         "bin_volume": volumes[idx], "methodology": "OHLCV_UNIFORM_BIN"},
        ) for kind, idx, price in entries])
    return result


def compute_causal_avwap_levels(
    bars: Sequence[Bar], vol_scale: Sequence[float], *, anchor_indices: Sequence[int] = (),
    max_atr_distance: float = 3.0,
) -> list[list[CandidateLevel]]:
    validate_inputs(bars, vol_scale)
    if not math.isfinite(max_atr_distance) or max_atr_distance < 0:
        raise ValueError("Invalid anchor distance")
    if any(not isinstance(a, int) or a < 0 or a >= len(bars) for a in anchor_indices):
        raise ValueError("Invalid explicit anchor")
    anchors = set(anchor_indices)
    states: dict[str, tuple[int, float, float, float]] = {}
    result: list[list[CandidateLevel]] = []
    year = None
    for t, b in enumerate(bars):
        current_year = _trade_date(b).year
        if current_year != year:
            states["YTD"] = (t, 0.0, 0.0, 0.0)
            year = current_year
        if t in anchors:
            states[f"ANCHOR_{t}"] = (t, 0.0, 0.0, 0.0)
        row = []
        price, volume = (b["high"] + b["low"] + b["close"]) / 3, b["volume"]
        for key, (anchor, weight, mean, m2) in list(states.items()):
            if volume > 0:
                if weight == 0:
                    weight, mean, m2 = volume, price, 0.0
                else:
                    delta = price - mean
                    increment = delta * volume / (weight + volume)
                    m2 += weight * delta * increment
                    weight += volume
                    mean += increment
                states[key] = (anchor, weight, mean, m2)
            if weight == 0 or not valid_scale(vol_scale[t]):
                continue
            sigma = math.sqrt(max(0.0, m2 / weight))
            for multiple in (0, -1, 1, -2, 2):
                level = mean + multiple * sigma
                row.append(CandidateLevel(
                    level, "AVWAP", f"{key}_{multiple:+d}SIGMA", 1.0, t,
                    abs(level - b["close"]) > max_atr_distance * vol_scale[t],
                    {"anchor_idx": anchor, "sigma": sigma, "sigma_multiple": multiple,
                     "weight": weight, "anchor_kind": key},
                ))
        result.append(row)
    return result


def compute_causal_price_structure_levels(
    bars: Sequence[Bar], vol_scale: Sequence[float], *, k: int = 2,
) -> list[list[CandidateLevel]]:
    validate_inputs(bars, vol_scale)
    if not isinstance(k, int) or k < 1:
        raise ValueError("k must be a positive integer")
    swings: list[CandidateLevel] = []
    swept: set[tuple[int, str]] = set()
    gaps: list[tuple[int, str, float, float]] = []
    result = []
    for t, b in enumerate(bars):
        emitted = []
        # Sweeps only reference a pivot confirmed BEFORE this bar.
        for swing in swings:
            key = (swing.metadata["pivot_idx"], swing.kind)
            high_sweep = swing.kind == "SWING_HIGH" and b["high"] > swing.price > b["close"]
            low_sweep = swing.kind == "SWING_LOW" and b["low"] < swing.price < b["close"]
            if key not in swept and (high_sweep or low_sweep):
                swept.add(key)
                emitted.append(CandidateLevel(swing.price, "PRICE_STRUCTURE", "SWEEP_HIGH" if high_sweep
                                              else "SWEEP_LOW", 1.0, t, metadata={"pivot_idx": key[0]}))
        p = t - k
        if p >= k:
            neighborhood = [j for j in range(p - k, p + k + 1) if j != p]
            for column, kind, comparator in (("high", "SWING_HIGH", max), ("low", "SWING_LOW", min)):
                value = bars[p][column]
                edge = comparator(bars[j][column] for j in neighborhood)
                if (column == "high" and value > edge) or (column == "low" and value < edge):
                    swings.append(CandidateLevel(value, "PRICE_STRUCTURE", kind, 1.0, t,
                                                 metadata={"pivot_idx": p}))
        remaining = []
        for created, direction, low, high in gaps:
            if direction == "BULL":
                high = min(high, b["low"])
            else:
                low = max(low, b["high"])
            if high > low:
                remaining.append((created, direction, low, high))
        gaps = remaining
        if t >= 2:
            if b["low"] > bars[t - 2]["high"]:
                gaps.append((t, "BULL", bars[t - 2]["high"], b["low"]))
            if b["high"] < bars[t - 2]["low"]:
                gaps.append((t, "BEAR", b["high"], bars[t - 2]["low"]))
        for created, direction, low, high in gaps:
            for suffix, price in (("LOW", low), ("CENTER", (low + high) / 2), ("HIGH", high)):
                emitted.append(CandidateLevel(price, "PRICE_STRUCTURE", f"FVG_{direction}_{suffix}",
                                              1.0, created, metadata={"low": low, "high": high,
                                                                       "created_idx": created}))
        result.append(list(swings) + emitted if valid_scale(vol_scale[t]) else [])
    return result


def adapt_derivatives_wall_levels(
    bars: Sequence[Bar], vol_scale: Sequence[float],
    snapshots: Sequence[DerivativesWallSnapshot | None] | None = None,
) -> list[list[CandidateLevel]]:
    validate_inputs(bars, vol_scale)
    if snapshots is not None and len(snapshots) != len(bars):
        raise ValueError("derivatives slot length mismatch")
    result: list[list[CandidateLevel]] = [[] for _ in bars]
    if snapshots is None:
        return result
    for t, snapshot in enumerate(snapshots):
        if snapshot is None:
            continue
        indices = (snapshot.source_idx, snapshot.effective_idx, snapshot.available_idx)
        if (any(not isinstance(i, int) or i < 0 for i in indices)
                or snapshot.source_idx >= t or snapshot.effective_idx > t
                or snapshot.available_idx > t or snapshot.available_idx < snapshot.source_idx
                or snapshot.effective_idx < snapshot.source_idx):
            raise ValueError("DERIVATIVES_PIT_VIOLATION")
        if snapshot.source_trade_date is not None:
            if date.fromisoformat(snapshot.source_trade_date) >= _trade_date(bars[t]):
                raise ValueError("DERIVATIVES_REQUIRES_PREVIOUS_SESSION")
        if snapshot.effective_trade_date is not None:
            if date.fromisoformat(snapshot.effective_trade_date) > _trade_date(bars[t]):
                raise ValueError("DERIVATIVES_FUTURE_EFFECTIVE_DATE")
        for kind in ("call_wall", "put_wall", "zero_gamma", "vanna_node"):
            price = getattr(snapshot, kind)
            if price is None:
                continue
            if not math.isfinite(price):
                raise ValueError("Invalid derivatives price")
            if valid_scale(vol_scale[t]):
                result[t].append(CandidateLevel(price, "DERIVATIVES", kind.upper(), 1.0,
                                                max(snapshot.effective_idx, snapshot.available_idx),
                                                metadata={"source_idx": snapshot.source_idx,
                                                          "effective_idx": snapshot.effective_idx,
                                                          "available_idx": snapshot.available_idx}))
    return result
