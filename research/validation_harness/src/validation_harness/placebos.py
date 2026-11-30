"""DR-7 Spatial Union Coverage, Matched Zone Placebos, and Synchronized Circular Shift Null.

Implements:
- ``compute_union_spatial_coverage``: exact interval union (no overlap double counting).
- ``generate_matched_zone_placebos``: matches width, distance to spot, and side with
  strict edge-to-edge separation ``>= 0.25 ATR`` outside the entire active union; NEVER
  silently relaxes tolerances, setting ``inconclusive = True`` when ``unmatched_rate > 0.15``.
- ``synchronized_circular_shift_null``: applies the identical circular shift across ALL
  assets simultaneously, excluding ``|s| < min_shift`` (modulo ``T``), and computes
  exact plus-one empirical p-value ``(1 + count) / (B + 1)``.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Callable, Literal, Mapping, Sequence

import numpy as np


@dataclass(frozen=True)
class SpatialZone:
    zone_id: str
    price_low: float
    price_high: float
    side: Literal["ABOVE", "BELOW"] | None = None

    def __post_init__(self) -> None:
        if not (math.isfinite(self.price_low) and math.isfinite(self.price_high)):
            raise ValueError(f"Zone {self.zone_id!r} prices must be finite")
        if self.price_low > self.price_high:
            raise ValueError(f"Zone {self.zone_id!r}: price_low ({self.price_low}) > price_high ({self.price_high})")

    @property
    def width(self) -> float:
        return self.price_high - self.price_low

    @property
    def center(self) -> float:
        return 0.5 * (self.price_low + self.price_high)


@dataclass(frozen=True)
class UnionSpatialCoverageResult:
    union_intervals: tuple[tuple[float, float], ...]
    union_width: float
    raw_width_sum: float
    overlap_ratio: float
    reference_range: tuple[float, float] | None
    coverage_fraction: float


@dataclass(frozen=True)
class MatchedPlaceboZone:
    source_zone_id: str
    placebo_id: str
    price_low: float
    price_high: float
    side: Literal["ABOVE", "BELOW"]
    width: float
    distance_to_spot_atr: float
    min_separation_from_active_union_atr: float


@dataclass(frozen=True)
class MatchedZonePlaceboResult:
    placebos: tuple[MatchedPlaceboZone, ...]
    matched_source_ids: tuple[str, ...]
    unmatched_source_ids: tuple[str, ...]
    total_zones: int
    matched_zones: int
    unmatched_zones: int
    unmatched_rate: float
    max_unmatched_rate: float
    inconclusive: bool
    verdict: Literal["EVALUATED", "INCONCLUSIVE", "NO_ZONES"]
    reason: str
    union_coverage: UnionSpatialCoverageResult
    seed: int


@dataclass(frozen=True)
class CircularShiftNullResult:
    observed_stat: float
    null_mean: float
    null_std: float
    p_value: float
    n_shifts: int
    min_shift: int
    valid_shift_pool_size: int
    shifts_used: tuple[int, ...]
    alternative: Literal["greater", "less", "two-sided"]
    seed: int


def _merge_intervals(intervals: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    if not intervals:
        return []
    ordered = sorted((float(lo), float(hi)) for lo, hi in intervals)
    merged: list[tuple[float, float]] = [ordered[0]]
    for lo, hi in ordered[1:]:
        prev_lo, prev_hi = merged[-1]
        if lo <= prev_hi:
            merged[-1] = (prev_lo, max(prev_hi, hi))
        else:
            merged.append((lo, hi))
    return merged


def _subtract_intervals(
    base: tuple[float, float],
    forbidden: Sequence[tuple[float, float]],
) -> list[tuple[float, float]]:
    """Return remaining sub-intervals of ``base`` after subtracting all ``forbidden`` intervals."""
    b_lo, b_hi = base
    if b_lo > b_hi:
        return []
    remaining: list[tuple[float, float]] = [(b_lo, b_hi)]
    for f_lo, f_hi in _merge_intervals(forbidden):
        next_rem: list[tuple[float, float]] = []
        for r_lo, r_hi in remaining:
            if f_hi <= r_lo or f_lo >= r_hi:
                next_rem.append((r_lo, r_hi))
            else:
                if f_lo > r_lo:
                    next_rem.append((r_lo, f_lo))
                if f_hi < r_hi:
                    next_rem.append((f_hi, r_hi))
        remaining = next_rem
        if not remaining:
            break
    return remaining


def compute_union_spatial_coverage(
    zones: Sequence[SpatialZone],
    price_range: tuple[float, float] | None = None,
    *,
    spot: float | None = None,
    atr: float | None = None,
    window_atr: float = 5.0,
) -> UnionSpatialCoverageResult:
    """Compute exact disjoint union intervals and coverage fraction without overlap inflation."""
    raw_intervals = [(z.price_low, z.price_high) for z in zones]
    raw_sum = math.fsum(hi - lo for lo, hi in raw_intervals)
    merged = _merge_intervals(raw_intervals)
    union_w = math.fsum(hi - lo for lo, hi in merged)
    overlap_ratio = (raw_sum / union_w) if union_w > 0.0 else (1.0 if raw_sum == 0.0 else math.nan)

    ref_range: tuple[float, float] | None = None
    if price_range is not None:
        r_lo, r_hi = float(price_range[0]), float(price_range[1])
        if not (math.isfinite(r_lo) and math.isfinite(r_hi) and r_hi > r_lo):
            raise ValueError(f"Invalid price_range: {price_range!r}")
        ref_range = (r_lo, r_hi)
    elif spot is not None and atr is not None and math.isfinite(spot) and math.isfinite(atr) and atr > 0.0:
        ref_range = (float(spot) - window_atr * float(atr), float(spot) + window_atr * float(atr))

    if ref_range is None:
        cov_frac = math.nan
    else:
        r_lo, r_hi = ref_range
        clipped_w = 0.0
        for lo, hi in merged:
            c_lo = max(lo, r_lo)
            c_hi = min(hi, r_hi)
            if c_hi > c_lo:
                clipped_w += c_hi - c_lo
        cov_frac = clipped_w / (r_hi - r_lo)

    return UnionSpatialCoverageResult(
        union_intervals=tuple(merged),
        union_width=union_w,
        raw_width_sum=raw_sum,
        overlap_ratio=overlap_ratio,
        reference_range=ref_range,
        coverage_fraction=cov_frac,
    )


def _edge_distance_to_union(
    p_lo: float,
    p_hi: float,
    union_intervals: Sequence[tuple[float, float]],
) -> float:
    if not union_intervals:
        return math.inf
    best = math.inf
    for u_lo, u_hi in union_intervals:
        if p_hi < u_lo:
            d = u_lo - p_hi
        elif p_lo > u_hi:
            d = p_lo - u_hi
        else:
            return 0.0
        if d < best:
            best = d
    return best


def generate_matched_zone_placebos(
    active_zones: Sequence[SpatialZone],
    *,
    spot: float,
    atr: float,
    search_bounds: tuple[float, float] | None = None,
    min_separation_atr: float = 0.25,
    distance_atr_tol: float = 0.50,
    max_unmatched_rate: float = 0.15,
    n_placebos_per_zone: int = 1,
    seed: int = 42,
) -> MatchedZonePlaceboResult:
    """Generate width-, distance-, and side-matched placebo zones >= ``min_separation_atr``
    outside the entire active zone union. Never relaxes tolerances silently."""
    if not (math.isfinite(spot) and spot > 0.0 and math.isfinite(atr) and atr > 0.0):
        raise ValueError(f"spot and atr must be finite > 0, got spot={spot!r}, atr={atr!r}")
    if not (math.isfinite(min_separation_atr) and min_separation_atr >= 0.0):
        raise ValueError(f"min_separation_atr must be >= 0, got {min_separation_atr!r}")
    if not (math.isfinite(distance_atr_tol) and distance_atr_tol >= 0.0):
        raise ValueError(f"distance_atr_tol must be >= 0, got {distance_atr_tol!r}")
    if n_placebos_per_zone < 1:
        raise ValueError("n_placebos_per_zone must be >= 1")

    union_cov = compute_union_spatial_coverage(active_zones, price_range=search_bounds, spot=spot, atr=atr)
    if len(active_zones) == 0:
        return MatchedZonePlaceboResult(
            placebos=(),
            matched_source_ids=(),
            unmatched_source_ids=(),
            total_zones=0,
            matched_zones=0,
            unmatched_zones=0,
            unmatched_rate=math.nan,
            max_unmatched_rate=max_unmatched_rate,
            inconclusive=False,
            verdict="NO_ZONES",
            reason="NO_ACTIVE_ZONES",
            union_coverage=union_cov,
            seed=seed,
        )

    min_sep_px = min_separation_atr * atr
    # Forbidden intervals expanded by min_separation_atr * atr around the ENTIRE active union
    forbidden_expanded = _merge_intervals(
        [(lo - min_sep_px, hi + min_sep_px) for lo, hi in union_cov.union_intervals]
    )

    if search_bounds is not None:
        sb_lo, sb_hi = float(search_bounds[0]), float(search_bounds[1])
        if not (math.isfinite(sb_lo) and math.isfinite(sb_hi) and sb_hi > sb_lo):
            raise ValueError(f"Invalid search_bounds={search_bounds!r}")
    else:
        max_dist = max((abs(z.center - spot) / atr for z in active_zones), default=2.0)
        span = max(6.0, max_dist + distance_atr_tol + 2.0) * atr
        sb_lo = max(1e-9, spot - span)
        sb_hi = spot + span

    rng = np.random.default_rng(np.random.PCG64(seed))
    placebos: list[MatchedPlaceboZone] = []
    matched_ids: list[str] = []
    unmatched_ids: list[str] = []

    for z in active_zones:
        w = z.width
        half_w = 0.5 * w
        side: Literal["ABOVE", "BELOW"] = z.side if z.side is not None else ("ABOVE" if z.center >= spot else "BELOW")
        dist_atr = abs(z.center - spot) / atr
        min_d_px = max(0.0, (dist_atr - distance_atr_tol)) * atr
        max_d_px = (dist_atr + distance_atr_tol) * atr

        if side == "ABOVE":
            # Enforce placebo center >= spot, distance in [min_d_px, max_d_px], and zone inside search_bounds
            c_lo = max(spot + min_d_px, sb_lo + half_w)
            if z.price_low >= spot:
                c_lo = max(c_lo, spot + half_w)
            c_hi = min(spot + max_d_px, sb_hi - half_w)
        else:
            c_lo = max(spot - max_d_px, sb_lo + half_w)
            c_hi = min(spot - min_d_px, sb_hi - half_w)
            if z.price_high <= spot:
                c_hi = min(c_hi, spot - half_w)

        if c_lo > c_hi:
            unmatched_ids.append(z.zone_id)
            continue

        # Any center c creates placebo [c - half_w, c + half_w]; must not intersect forbidden_expanded
        # -> center c cannot lie inside (f_lo - half_w, f_hi + half_w)
        center_forbid = [(f_lo - half_w, f_hi + half_w) for f_lo, f_hi in forbidden_expanded]
        feasible = _subtract_intervals((c_lo, c_hi), center_forbid)
        # Keep non-empty intervals (including single-point boundary solutions if exact clearance holds)
        lengths = [max(0.0, hi - lo) for lo, hi in feasible]
        total_len = math.fsum(lengths)

        if not feasible or (total_len == 0.0 and len(feasible) == 0):
            unmatched_ids.append(z.zone_id)
            continue

        matched_ids.append(z.zone_id)
        for p_idx in range(n_placebos_per_zone):
            if total_len > 0.0:
                u = float(rng.uniform(0.0, total_len))
                acc = 0.0
                chosen_c = feasible[-1][1]
                for (iv_lo, iv_hi), seg_len in zip(feasible, lengths):
                    if acc + seg_len >= u:
                        chosen_c = iv_lo + (u - acc)
                        break
                    acc += seg_len
            else:
                pick = int(rng.integers(0, len(feasible)))
                chosen_c = feasible[pick][0]

            p_lo = chosen_c - half_w
            p_hi = chosen_c + half_w
            sep_atr = _edge_distance_to_union(p_lo, p_hi, union_cov.union_intervals) / atr
            placebos.append(
                MatchedPlaceboZone(
                    source_zone_id=z.zone_id,
                    placebo_id=f"{z.zone_id}:placebo:{p_idx}",
                    price_low=p_lo,
                    price_high=p_hi,
                    side=side,
                    width=w,
                    distance_to_spot_atr=abs(chosen_c - spot) / atr,
                    min_separation_from_active_union_atr=sep_atr,
                )
            )

    total_z = len(active_zones)
    unmatched_n = len(unmatched_ids)
    unmatched_rate = float(unmatched_n) / float(total_z)
    is_inconclusive = unmatched_rate > max_unmatched_rate

    return MatchedZonePlaceboResult(
        placebos=tuple(placebos),
        matched_source_ids=tuple(matched_ids),
        unmatched_source_ids=tuple(unmatched_ids),
        total_zones=total_z,
        matched_zones=len(matched_ids),
        unmatched_zones=unmatched_n,
        unmatched_rate=unmatched_rate,
        max_unmatched_rate=max_unmatched_rate,
        inconclusive=is_inconclusive,
        verdict="INCONCLUSIVE" if is_inconclusive else "EVALUATED",
        reason="EXCESSIVE_UNMATCHED_PLACEBO_RATE" if is_inconclusive else "OK",
        union_coverage=union_cov,
        seed=seed,
    )


def _to_aligned_2d(data: Mapping[str, np.ndarray] | np.ndarray, keys: Sequence[str] | None = None) -> tuple[np.ndarray, tuple[str, ...]]:
    if isinstance(data, Mapping):
        ordered_keys = tuple(sorted(data.keys())) if keys is None else tuple(keys)
        if not ordered_keys:
            raise ValueError("Input mapping must be non-empty")
        cols = [np.asarray(data[k], dtype=np.float64) for k in ordered_keys]
        t_len = len(cols[0])
        for k, col in zip(ordered_keys, cols):
            if col.ndim != 1 or len(col) != t_len:
                raise ValueError(f"Asset {k!r} must be 1D array of common length {t_len}")
        return np.column_stack(cols), ordered_keys
    arr = np.asarray(data, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.ndim != 2 or arr.shape[0] == 0:
        raise ValueError("Array input must be non-empty 1D or 2D")
    return arr, tuple(f"asset_{i}" for i in range(arr.shape[1]))


def synchronized_circular_shift_null(
    signals_by_asset: Mapping[str, np.ndarray] | np.ndarray,
    outcomes_by_asset: Mapping[str, np.ndarray] | np.ndarray,
    stat_fn: Callable[[np.ndarray, np.ndarray], float],
    *,
    n_shifts: int = 1000,
    min_shift: int = 5,
    seed: int = 42,
    alternative: Literal["greater", "less", "two-sided"] = "greater",
) -> CircularShiftNullResult:
    """Apply identical circular time shift across ALL assets simultaneously.

    Excludes trivial/near-identity shifts with circular distance ``min(s, T - s) < min_shift``
    and computes exact plus-one empirical p-value ``(1 + count) / (B + 1)``.
    """
    if n_shifts < 1:
        raise ValueError(f"n_shifts must be >= 1, got {n_shifts}")
    if min_shift < 1:
        raise ValueError(f"min_shift must be >= 1, got {min_shift}")

    sig_mat, sig_keys = _to_aligned_2d(signals_by_asset)
    out_mat, _ = _to_aligned_2d(outcomes_by_asset, keys=sig_keys if isinstance(outcomes_by_asset, Mapping) else None)
    if sig_mat.shape != out_mat.shape:
        raise ValueError(f"Shape mismatch: signals {sig_mat.shape} vs outcomes {out_mat.shape}")

    t_len = sig_mat.shape[0]
    valid_shifts = np.arange(min_shift, t_len - min_shift + 1, dtype=np.int64)
    if len(valid_shifts) == 0:
        raise ValueError(
            f"Series length T={t_len} too short for min_shift={min_shift} (need T >= {2 * min_shift})"
        )

    obs_stat = float(stat_fn(sig_mat, out_mat))
    if not math.isfinite(obs_stat):
        raise ValueError(f"Observed statistic must be finite, got {obs_stat!r}")

    rng = np.random.default_rng(np.random.PCG64(seed))
    chosen_shifts = valid_shifts[rng.integers(0, len(valid_shifts), size=n_shifts)]
    null_stats = np.empty(n_shifts, dtype=np.float64)

    for b in range(n_shifts):
        s = int(chosen_shifts[b])
        # Single synchronized circular shift across ALL columns (assets) simultaneously
        shifted = np.roll(sig_mat, shift=s, axis=0)
        null_stats[b] = float(stat_fn(shifted, out_mat))

    valid_null = null_stats[np.isfinite(null_stats)]
    b_eff = len(valid_null)
    if b_eff == 0:
        return CircularShiftNullResult(
            observed_stat=obs_stat,
            null_mean=math.nan,
            null_std=math.nan,
            p_value=math.nan,
            n_shifts=n_shifts,
            min_shift=min_shift,
            valid_shift_pool_size=int(len(valid_shifts)),
            shifts_used=tuple(int(x) for x in chosen_shifts),
            alternative=alternative,
            seed=seed,
        )

    null_mean = float(np.mean(valid_null))
    null_std = float(np.std(valid_null, ddof=1)) if b_eff >= 2 else math.nan

    if alternative == "greater":
        count_ext = int(np.sum(valid_null >= obs_stat))
    elif alternative == "less":
        count_ext = int(np.sum(valid_null <= obs_stat))
    else:
        count_ext = int(np.sum(np.abs(valid_null - null_mean) >= abs(obs_stat - null_mean)))

    p_val = float((1 + count_ext) / float(b_eff + 1))

    return CircularShiftNullResult(
        observed_stat=obs_stat,
        null_mean=null_mean,
        null_std=null_std,
        p_value=p_val,
        n_shifts=n_shifts,
        min_shift=min_shift,
        valid_shift_pool_size=int(len(valid_shifts)),
        shifts_used=tuple(int(x) for x in chosen_shifts),
        alternative=alternative,
        seed=seed,
    )
