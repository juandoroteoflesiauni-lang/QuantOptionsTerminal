"""Causal adaptive-bandwidth Gaussian KDE and exact spatial union accounting."""
from __future__ import annotations

import math
from typing import Mapping, Sequence

import numpy as np
from validation_harness.placebos import SpatialZone, compute_union_spatial_coverage

from structural_context.structural_zones import CandidateLevel, PILLARS, ZoneInterval, valid_scale


def build_kde_confluence_zones(
    candidates: Sequence[Sequence[CandidateLevel]], vol_scale: Sequence[float], *,
    bw_mult: float = 0.25, eps: float = 1e-12,
    pillar_weights: Mapping[str, float] | None = None,
    exclude_distant_anchors: bool = True, pillars: Sequence[str] | None = None,
) -> list[list[ZoneInterval]]:
    if len(candidates) != len(vol_scale):
        raise ValueError("candidates/vol_scale length mismatch")
    if not math.isfinite(bw_mult) or bw_mult <= 0 or not math.isfinite(eps) or eps <= 0:
        raise ValueError("Invalid KDE bandwidth")
    weights = {p: 1.0 for p in PILLARS}
    if pillar_weights is not None:
        if not set(pillar_weights).issubset(PILLARS):
            raise ValueError("Unknown pillar")
        weights.update(pillar_weights)
    if any(not math.isfinite(w) or w < 0 for w in weights.values()):
        raise ValueError("Invalid pillar weight")
    allowed = set(PILLARS if pillars is None else pillars)
    if not allowed.issubset(PILLARS):
        raise ValueError("Unknown ablation pillar")
    result = []
    for t, row in enumerate(candidates):
        active = [c for c in row if c.confirmed_at_idx <= t and c.pillar in allowed
                  and not (exclude_distant_anchors and c.is_distant_anchor)
                  and weights[c.pillar] * c.strength > 0]
        if not active or not valid_scale(vol_scale[t]):
            result.append([])
            continue
        bw = max(bw_mult * vol_scale[t], eps)
        # Sort before reduction: input ordering must not change the geometry.
        active.sort(key=lambda c: (c.price, c.pillar, c.kind, c.confirmed_at_idx, c.strength))
        prices = np.array([c.price for c in active])
        w = np.array([weights[c.pillar] * c.strength for c in active])
        # Empty deserts must not allocate O(price_span / bandwidth) memory.
        # A Gaussian-mixture local maximum lies within bw of some candidate:
        # otherwise every kernel has positive second derivative there. Panels
        # padded by 4*bw therefore retain every possible mode. Evaluate the FULL
        # mixture on every panel; kernels are never truncated or approximated.
        panels: list[tuple[float, float]] = []
        for price in prices:
            lo, hi = float(price - 4 * bw), float(price + 4 * bw)
            if panels and lo <= panels[-1][1]:
                panels[-1] = (panels[-1][0], max(hi, panels[-1][1]))
            else:
                panels.append((lo, hi))
        grid = np.concatenate([np.linspace(lo, hi, int(math.ceil((hi - lo) / (bw / 16))) + 1)
                               for lo, hi in panels])
        count = len(grid)
        density = np.zeros(count)
        for price, weight in zip(prices, w):
            density += weight * np.exp(-0.5 * ((grid - price) / bw) ** 2)
        density /= math.sqrt(2 * math.pi) * bw * float(w.sum())
        peaks = []
        i = 1
        while i < count - 1:
            end = i
            while end + 1 < count and density[end + 1] == density[i]:
                end += 1
            if end < count - 1 and density[i] > density[i - 1] and density[end] > density[end + 1]:
                peaks.append(((grid[i] + grid[end]) / 2, float(density[i])))
            i = end + 1
        intervals: list[tuple[float, float, float, float]] = []
        for peak, value in peaks:
            low, high = float(peak - bw), float(peak + bw)
            if intervals and low <= intervals[-1][1]:
                prev_low, prev_high, center, old_value = intervals[-1]
                if value > old_value:
                    center, old_value = float(peak), value
                intervals[-1] = (prev_low, max(prev_high, high), center, old_value)
            else:
                intervals.append((low, high, float(peak), value))
        zones = []
        for low, high, center, value in intervals:
            contributors = [c for c in active if low - bw <= c.price <= high + bw]
            present = tuple(sorted({c.pillar for c in contributors}))
            score = math.fsum(weights[p] * max(c.strength for c in contributors if c.pillar == p)
                              for p in present)
            zones.append(ZoneInterval(low, high, center, value, present, score, t))
        result.append(zones)
    return result


def compute_union_coverage(
    zones: Sequence[ZoneInterval], reference_range: tuple[float, float], *,
    pillars: Sequence[str] | None = None,
) -> float:
    """Label filtering is descriptive; statistical ablations must rebuild KDE."""
    allowed = None if pillars is None else set(pillars)
    if allowed is not None and not allowed.issubset(PILLARS):
        raise ValueError("Unknown coverage pillar")
    spatial = [SpatialZone(str(i), z.low, z.high) for i, z in enumerate(zones)
               if allowed is None or allowed.intersection(z.pillars_present)]
    return compute_union_spatial_coverage(spatial, price_range=reference_range).coverage_fraction
